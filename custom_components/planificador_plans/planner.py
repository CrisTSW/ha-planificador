"""Save plans, obtain conditions from HA and run scheduled actions."""

import asyncio
import logging
from copy import deepcopy
from datetime import timedelta
from math import isfinite
from uuid import uuid4
from zoneinfo import ZoneInfo

from homeassistant.components.weather.const import WeatherEntityFeature
from homeassistant.const import EntityCategory
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import device_registry, entity_registry
from homeassistant.helpers.storage import Store
from homeassistant.util import dt as dt_util

from .backup import make_backup, read_backup, restore_backup
from .const import DATA_VERSION, DOMAIN, LEGACY_STORAGE_KEYS, VERSION
from .logic import (
    ACTION_PARAMETERS,
    ACTIONS,
    FORECAST_FIELDS,
    action_service,
    candidates,
    clean_plan,
    clean_preset,
    evaluate,
    hourly_values,
    occurrences,
    source_key,
    source_values,
    timed_entries,
)

_LOGGER = logging.getLogger(__name__)
GRACE = timedelta(minutes=5)
MAINTENANCE_PROVIDERS = {"hassio", "backup"}
SELECTOR_HIDDEN_DOMAINS = {"update", "tts", "persistent_notification"}


class Planner:
    """Own and serialize changes to the planner's persistent state."""

    def __init__(self, hass):
        self.hass = hass
        self.store = Store(hass, DATA_VERSION, DOMAIN, atomic_writes=True)
        self.lock = asyncio.Lock()
        self.data = {"plans": {}, "presets": {}}

    @property
    def zone(self):
        return ZoneInfo(self.hass.config.time_zone)

    async def load(self):
        if (data := await self.store.async_load()) is not None:
            self.data = data

    async def save(self):
        await self.store.async_save(self.data)

    def backup(self):
        return make_backup(self.data, self.zone, VERSION)

    async def previous_backup(self):
        """Read a compatible local store from an earlier edition."""
        for storage_key in LEGACY_STORAGE_KEYS:
            if previous := self.hass.data.get(storage_key):
                async with previous.lock:
                    if previous.data["presets"] or previous.data["plans"]:
                        return make_backup(previous.data, previous.zone, "edició anterior")
                continue
            stored = await Store(self.hass, DATA_VERSION, storage_key, read_only=True).async_load()
            if stored and (stored["presets"] or stored["plans"]):
                return make_backup(stored, self.zone, "edició anterior")
        raise ValueError("No s’han trobat plans ni presets desats d’una edició anterior.")

    def preview_backup(self, document):
        checked = read_backup(document, self.zone)
        references = {
            row["entity"]
            for preset in checked["presets"].values()
            for section in ("rules", "readings", "start_actions", "timed_actions", "end_actions")
            for row in preset[section]
        }
        return {
            "presets": len(checked["presets"]),
            "plans": len(checked["plans"]),
            "missing": sorted(
                entity for entity in references if self.hass.states.get(entity) is None
            ),
            "timezone": document.get("timezone")
            if isinstance(document.get("timezone"), str)
            else None,
        }

    async def restore(self, document):
        checked = read_backup(document, self.zone)
        async with self.lock:
            data, added = restore_backup(self.data, checked, self.zone)
            await self.store.async_save(data)
            self.data = data
            return {**self.snapshot(), "backup_restored": added}

    async def update(self, operation, item_id, values):
        """Apply an operator's change and return the latest data."""
        async with self.lock:
            now = dt_util.utcnow()
            plans, presets = self.data["plans"], self.data["presets"]
            if operation == "save_preset":
                preset = clean_preset(values)
                key = item_id or uuid4().hex
                if item_id:
                    self.lookup(presets, key)
                for plan in plans.values():
                    if plan["preset_id"] == key:
                        self.require_timed_window(plan, preset, now)
                presets[key] = preset
                for plan in plans.values():
                    if plan["preset_id"] == key:
                        plan.pop("review", None)
                await self.save()
                for plan in plans.values():
                    if plan["preset_id"] == key and plan["enabled"]:
                        await self.review(plan, now)
            elif operation == "save_plan":
                plan = clean_plan(values, self.zone)
                preset = self.lookup(presets, plan["preset_id"])
                self.require_timed_window(plan, preset, now)
                key = item_id or uuid4().hex
                if item_id:
                    old = self.lookup(plans, key)
                    self.require_inactive(old)
                    if "execution" in old:
                        plan["execution"] = old["execution"]
                self.require_schedulable(plan, now)
                plans[key] = plan
                await self.save()
                await self.review(plan, now)
            elif operation == "delete_preset":
                self.lookup(presets, item_id)
                if any(plan["preset_id"] == item_id for plan in plans.values()):
                    raise ValueError("Aquest preset encara es fa servir en un pla.")
                del presets[item_id]
            elif operation == "delete_plan":
                plan = self.lookup(plans, item_id)
                self.require_inactive(plan)
                del plans[item_id]
            elif operation == "review":
                await self.review(self.lookup(plans, item_id), now)
            elif operation == "use_suggestion":
                plan = self.lookup(plans, item_id)
                self.require_inactive(plan)
                if plan["repeat"] != "once":
                    raise ValueError("Pots fixar una proposta per a un pla puntual.")
                await self.review(plan, now)
                suggested = plan["review"].get("alternative")
                if not suggested or suggested != values.get("time"):
                    await self.save()
                    result = self.snapshot()
                    result["warning"] = (
                        "La previsió ha canviat. Revisa la proposta actual abans d’aplicar-la."
                    )
                    return result
                plan["start"] = plan["latest"] = suggested
                await self.review(plan, now)
            else:
                raise ValueError("Operació desconeguda.")
            await self.save()
            return self.snapshot()

    def require_timed_window(self, plan, preset, now):
        timed_actions = preset.get("timed_actions", [])
        if not timed_actions:
            return
        slot = next(occurrences(plan, now, self.zone), None)
        if not slot:
            return
        _, start = slot
        steps = timed_entries(timed_actions, start, plan["duration"], self.zone)
        if outside := next((step["action"] for step in steps if not step["at"]), None):
            day = " de l’endemà" if outside["day"] == "next" else ""
            raise ValueError(
                f"L’acció de les {outside['time']}{day} queda fora de la franja del pla «{plan['name']}»."
            )

    def require_schedulable(self, plan, now):
        if not plan["enabled"] or plan["repeat"] != "once":
            return
        _, start = next(occurrences(plan, now, self.zone))
        if start < now - GRACE:
            # A completed plan can be kept for reference, including its action history.
            run = plan.get("execution") or {}
            if run.get("start_at") != start.isoformat():
                raise ValueError("El pla puntual ha de començar en el futur.")

    @staticmethod
    def lookup(collection, key):
        if key not in collection:
            raise ValueError("Aquest element ja no existeix.")
        return collection[key]

    @staticmethod
    def require_inactive(plan):
        run = plan.get("execution") or {}
        if run.get("needs_end"):
            raise ValueError("Espera que el pla acabi abans d'editar-lo o eliminar-lo.")

    def snapshot(self):
        devices, entities = (
            device_registry.async_get(self.hass),
            entity_registry.async_get(self.hass),
        )
        groups, entity_names = {}, {}
        hidden, no_hourly = [], []
        for state in self.hass.states.async_all():
            entry = entities.async_get(state.entity_id)
            if (
                state.domain in SELECTOR_HIDDEN_DOMAINS
                or entry
                and (
                    entry.platform in MAINTENANCE_PROVIDERS
                    or entry.entity_category == EntityCategory.CONFIG
                    or entry.hidden_by is not None
                )
            ):
                hidden.append(state.entity_id)
                continue
            if state.domain == "weather":
                features = state.attributes.get("supported_features")
                if (
                    isinstance(features, int)
                    and not features & WeatherEntityFeature.FORECAST_HOURLY
                ):
                    no_hourly.append(state.entity_id)
            if entry is None:
                continue
            if label := entry.name or entry.original_name:
                entity_names[state.entity_id] = label
            if entry.device_id and (device := devices.async_get(entry.device_id)):
                label = device.name_by_user or device.name or device.model or state.entity_id
                factory = {}
                for part in (device.manufacturer, device.model, device.name):
                    if part and part.strip().casefold() != label.strip().casefold():
                        factory.setdefault(part.strip().casefold(), part.strip())
                groups[state.entity_id] = {
                    "id": device.id,
                    "name": label,
                    "factory": " · ".join(factory.values()),
                }
        actions = {
            domain: [
                operation
                for operation in operations
                if self.hass.services.has_service(
                    domain, ACTION_PARAMETERS.get(operation, (operation,))[0]
                )
            ]
            for domain, operations in ACTIONS.items()
        }
        return {
            "timezone": self.hass.config.time_zone,
            **deepcopy(self.data),
            "devices": groups,
            "actions": actions,
            "forecast_fields": FORECAST_FIELDS,
            "entity_names": entity_names,
            "hidden_entities": hidden,
            "no_hourly_forecast": no_hourly,
        }

    def states_for(self, sources):
        values = {}
        for source in sources:
            if source["source"] == "forecast":
                continue
            entity, field = source_key(source)
            state = self.hass.states.get(entity)
            value = None
            if state is not None and state.state not in ("unknown", "unavailable"):
                value = state.attributes.get(field) if field else state.state
            if (
                not isinstance(value, (str, bool, int, float))
                or isinstance(value, float)
                and not isfinite(value)
            ):
                value = None
            values[(entity, field)] = value
        return values

    async def forecasts_for(self, rules, cache):
        async def fetch(entity):
            try:
                async with asyncio.timeout(12):
                    response = await self.hass.services.async_call(
                        "weather",
                        "get_forecasts",
                        {"entity_id": entity, "type": "hourly"},
                        blocking=True,
                        return_response=True,
                    )
                return hourly_values((response or {}).get(entity, {}).get("forecast") or [])
            except (HomeAssistantError, TimeoutError, ValueError):
                _LOGGER.debug("Hourly forecast unavailable for %s", entity, exc_info=True)
                return {}

        entities = {rule["entity"] for rule in rules if rule["source"] == "forecast"}
        new_entities = sorted(entities - cache.keys())
        if new_entities:
            results = await asyncio.gather(*(fetch(entity) for entity in new_entities))
            cache.update(zip(new_entities, results, strict=True))
        return cache

    async def review(self, plan, now, cache=None):
        """Update the forecast proposal and report live sensor readings separately."""
        preset = self.data["presets"][plan["preset_id"]]
        rules, readings = preset["rules"], preset.get("readings", [])
        weather_rules = [rule for rule in rules if rule["source"] == "forecast"]
        live_rules = [rule for rule in rules if rule["source"] != "forecast"]
        review = {"at": now.isoformat(), "status": "schedule", "checks": []}
        date_and_time = next(
            (
                (day, start)
                for day, start in occurrences(plan, now, self.zone)
                if start + timedelta(minutes=plan["duration"]) > now
            ),
            None,
        )
        if date_and_time is None:
            if plan.get("review", {}).get("status") == "expired":
                return
            review["status"] = "expired"
        else:
            day, start = date_and_time
            review["date"] = day.isoformat()
            live_values = self.states_for(live_rules + readings)
            review["current"] = evaluate(live_rules, start, 1, {}, live_values)["checks"]
            forecasts = await self.forecasts_for(
                weather_rules + readings, {} if cache is None else cache
            )
            review["readings"] = [
                {
                    "source": item,
                    "values": source_values(item, start, plan["duration"], forecasts, live_values),
                }
                for item in readings
            ]
            if weather_rules:
                requested = evaluate(weather_rules, start, plan["duration"], forecasts, {})
                review.update(requested)
                if requested["status"] != "pass":
                    for suggestion in candidates(plan, day, self.zone):
                        if suggestion <= max(start, now):
                            continue
                        if any(
                            not entry["at"]
                            for entry in timed_entries(
                                preset.get("timed_actions", []),
                                suggestion,
                                plan["duration"],
                                self.zone,
                            )
                        ):
                            continue
                        alternative = evaluate(
                            weather_rules, suggestion, plan["duration"], forecasts, {}
                        )
                        if alternative["status"] == "pass":
                            review["alternative"] = suggestion.astimezone(self.zone).strftime(
                                "%H:%M"
                            )
                            break
        plan["review"] = review

    async def async_tick(self, now):
        """Run due actions and review each enabled plan once per local day."""
        if self.lock.locked():
            return  # The minute tick retries after the current operation finishes.
        async with self.lock:
            forecast_cache = {}
            changed = False
            today = now.astimezone(self.zone).date()
            for plan in self.data["plans"].values():
                await self.run_due(plan, now, forecast_cache)
                last = dt_util.parse_datetime(plan.get("review", {}).get("at", ""))
                if plan["enabled"] and (last is None or last.astimezone(self.zone).date() != today):
                    previous = plan.get("review")
                    await self.review(plan, now, forecast_cache)
                    changed |= previous != plan.get("review")
            if changed:
                await self.save()

    async def run_due(self, plan, now, cache):
        """Dispatch a start once. Preserve the matching end actions across restarts."""
        run = plan.get("execution") or {}
        if run.get("needs_end"):
            await self.advance_run(run, now)
            return
        if not plan["enabled"]:
            return
        preset = self.data["presets"][plan["preset_id"]]
        if not (preset["start_actions"] or preset["end_actions"] or preset.get("timed_actions")):
            return
        slot = next(occurrences(plan, now - GRACE, self.zone), None)
        if slot is None:
            return
        _, start = slot
        end = start + timedelta(minutes=plan["duration"])
        if start > now or start.isoformat() == run.get("start_at"):
            return
        run = {"start_at": start.isoformat(), "end_at": end.isoformat(), "needs_end": False}
        plan["execution"] = run
        if now >= min(end, start + GRACE):
            run["start"] = {"status": "missed", "at": now.isoformat(), "errors": []}
            await self.save()
            return
        if plan["require_pass"]:
            conditions = evaluate(
                preset["rules"],
                start,
                plan["duration"],
                await self.forecasts_for(preset["rules"], cache),
                self.states_for(preset["rules"]),
            )
            if conditions["status"] != "pass":
                run["start"] = {
                    "status": "blocked",
                    "at": now.isoformat(),
                    "errors": [],
                    "checks": conditions["checks"],
                }
                await self.save()
                return
        run["end_actions"] = deepcopy(preset["end_actions"])
        run["timed"] = timed_entries(
            deepcopy(preset.get("timed_actions", [])), start, plan["duration"], self.zone
        )
        run["needs_end"] = bool(run["end_actions"] or run["timed"])
        await self.perform(run, "start", preset["start_actions"])
        if run["needs_end"]:
            await self.advance_run(run, now)

    async def advance_run(self, run, now):
        for step in run.get("timed", []):
            if "result" in step:
                continue
            scheduled = dt_util.parse_datetime(step["at"]) if step["at"] else None
            if scheduled and scheduled > now:
                continue
            if scheduled is None or now >= scheduled + GRACE and not step["action"]["recover"]:
                step["result"] = {"status": "missed", "at": now.isoformat(), "errors": []}
                await self.save()
            else:
                await self.perform(step, "result", [step["action"]])
        if now >= dt_util.parse_datetime(run["end_at"]):
            run["needs_end"] = False
            await self.perform(run, "end", run["end_actions"])

    async def perform(self, record, phase, actions):
        # Record intent before dispatch so a restart never repeats a script or scene.
        log = record[phase] = {
            "status": "dispatching",
            "at": dt_util.utcnow().isoformat(),
            "errors": [],
        }
        await self.save()
        for action in actions:
            target = action["entity"]
            domain = target.split(".")[0]
            service, data = action_service(action)
            try:
                async with asyncio.timeout(10):
                    await self.hass.services.async_call(domain, service, data, blocking=True)
            except (HomeAssistantError, TimeoutError, ValueError) as err:
                log["errors"].append(f"{target} · {service}: {err}")
        log["status"] = "error" if log["errors"] else "done"
        await self.save()
