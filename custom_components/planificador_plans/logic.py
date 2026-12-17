"""Validation, calendar calculations and rule evaluation independent of HA."""

import operator
import re
from datetime import UTC, date, datetime, time, timedelta
from math import isfinite

HOUR = timedelta(hours=1)
FORECAST_FIELDS = {
    "temperature": "Temperatura",
    "apparent_temperature": "Sensació tèrmica",
    "humidity": "Humitat (%)",
    "precipitation": "Precipitació",
    "precipitation_probability": "Probabilitat de pluja (%)",
    "wind_speed": "Velocitat del vent",
    "pressure": "Pressió",
    "cloud_coverage": "Nuvolositat (%)",
    "dew_point": "Punt de rosada",
    "wind_gust_speed": "Ratxes de vent",
    "uv_index": "Índex UV",
    "condition": "Estat del cel",
}
COMPARE = {
    "<": operator.lt,
    "<=": operator.le,
    "=": operator.eq,
    "≠": operator.ne,
    ">=": operator.ge,
    ">": operator.gt,
}
ACTIONS = {
    **dict.fromkeys(
        ("switch", "input_boolean", "automation"),
        ("turn_on", "turn_off"),
    ),
    "light": ("turn_on", "turn_off", "set_brightness"),
    "fan": ("turn_on", "turn_off", "set_percentage"),
    "climate": ("turn_on", "turn_off", "set_temperature", "set_hvac_mode"),
    "cover": ("open_cover", "close_cover", "stop_cover", "set_cover_position"),
    "scene": ("turn_on",),
    "script": ("turn_on",),
    "media_player": ("turn_on", "turn_off", "media_pause", "volume_set"),
    "input_number": ("set_value",),
    "number": ("set_value",),
    "input_select": ("select_option",),
    "select": ("select_option",),
    "button": ("press",),
    "input_button": ("press",),
}
ACTION_PARAMETERS = {
    "set_brightness": ("turn_on", "brightness_pct", "percent"),
    "set_percentage": ("set_percentage", "percentage", "percent"),
    "set_temperature": ("set_temperature", "temperature", "number"),
    "set_hvac_mode": ("set_hvac_mode", "hvac_mode", "text"),
    "set_cover_position": ("set_cover_position", "position", "percent"),
    "volume_set": ("volume_set", "volume_level", "volume"),
    "set_value": ("set_value", "value", "number"),
    "select_option": ("select_option", "option", "text"),
}


def entity_id(value, domains=None):
    if not isinstance(value, str) or not re.fullmatch(r"[a-z0-9_]+\.[a-z0-9_]+", value):
        raise ValueError("Selecciona una entitat vàlida de Home Assistant.")
    if domains is not None and value.split(".")[0] not in domains:
        raise ValueError(f"El tipus d'entitat de {value} no és compatible aquí.")
    return value


def number(value):
    if isinstance(value, bool):
        raise TypeError("Introdueix un número vàlid.")
    result = float(value)
    if not isfinite(result):
        raise ValueError("Introdueix un número finit.")
    return result


def name(value):
    if not isinstance(value, str) or not 1 <= len(value.strip()) <= 100:
        raise ValueError("El nom ha de tenir entre 1 i 100 caràcters.")
    return value.strip()


def items(data, key, limit=15):
    result = data.get(key, [])
    if not isinstance(result, list) or len(result) > limit:
        raise ValueError(f"El màxim de files per apartat és {limit}.")
    if any(not isinstance(item, dict) for item in result):
        raise ValueError("Hi ha una fila amb un format incorrecte.")
    return result


def clean_source(row, *, reading=False):
    """Select an entity state, one live attribute or an hourly forecast field."""
    source = row.get("source")
    if source not in {"number", "state", "forecast"}:
        raise ValueError("Selecciona un tipus de dada vàlid.")
    field = row.get("field", "")
    if source == "forecast" and field not in FORECAST_FIELDS:
        raise ValueError("Selecciona una dada de previsió vàlida.")
    if not isinstance(field, str) or len(field) > 160 or any(ord(char) < 32 for char in field):
        raise ValueError("Selecciona un atribut vàlid.")
    result = {
        "source": source,
        "entity": entity_id(row.get("entity"), {"weather"} if source == "forecast" else None),
    }
    if field:
        result["field"] = field
    if reading:
        result["label"] = name(row["label"]) if row.get("label") else ""
    return result


def clean_preset(data):
    preset = {
        "name": name(data.get("name")),
        "rules": [],
        "readings": [],
        "start_actions": [],
        "end_actions": [],
    }
    for row in items(data, "rules"):
        rule = clean_source(row)
        op = row.get("op")
        textual = rule["source"] == "state" or (
            rule["source"] == "forecast" and rule.get("field") == "condition"
        )
        if op not in COMPARE or (textual and op not in {"=", "≠"}):
            raise ValueError("Tria un operador compatible amb aquest criteri.")
        value = row.get("value")
        if textual:
            if not isinstance(value, str) or len(value) > 160 or not value.strip():
                raise ValueError("Introdueix l'estat o text que vols comparar.")
            value = value.strip()
        else:
            value = number(value)
        preset["rules"].append({**rule, "op": op, "value": value})
    preset["readings"] = [clean_source(row, reading=True) for row in items(data, "readings")]
    for phase in ("start_actions", "timed_actions", "end_actions"):
        preset[phase] = []
        for row in items(data, phase, limit=10):
            target = entity_id(row.get("entity"), ACTIONS)
            operation = row.get("operation")
            if operation not in ACTIONS[target.split(".")[0]]:
                raise ValueError(f"L'acció no és compatible amb {target}.")
            action = {"entity": target, "operation": operation}
            if operation in ACTION_PARAMETERS:
                _, _, kind = ACTION_PARAMETERS[operation]
                value = name(row.get("value")) if kind == "text" else number(row.get("value"))
                if kind in {"percent", "volume"} and (not 0 <= value <= 100 or value != int(value)):
                    raise ValueError("Introdueix un percentatge enter entre 0 i 100.")
                action["value"] = value
            if phase == "timed_actions":
                clock = time.fromisoformat(row.get("time", ""))
                day = row.get("day")
                if clock.tzinfo or clock.second or clock.microsecond or day not in ("same", "next"):
                    raise ValueError("Tria el dia i una hora local amb precisió de minuts.")
                action.update(
                    time=clock.strftime("%H:%M"), day=day, recover=row.get("recover") is True
                )
            preset[phase].append(action)
    if not any(
        preset[key]
        for key in ("rules", "readings", "start_actions", "timed_actions", "end_actions")
    ):
        raise ValueError("Afegeix almenys un criteri, una dada per mostrar o una acció.")
    return preset


def timed_entries(actions, start, duration, zone):
    """Resolve preset wall-clock actions inside the selected occurrence."""
    date_of_plan = start.astimezone(zone).date()
    end = start + timedelta(minutes=duration)
    steps = []
    for action in actions:
        day = date_of_plan + timedelta(days=int(action["day"] == "next"))
        moment = wall_time(day, time.fromisoformat(action["time"]), zone)
        if moment and start <= moment <= end:
            steps.append({"at": moment.isoformat(), "action": action})
        else:
            steps.append({"at": None, "action": action})
    return sorted(steps, key=lambda step: step["at"] or "")


def action_service(action):
    operation = action["operation"]
    data = {"entity_id": action["entity"]}
    if operation in ACTION_PARAMETERS:
        service, parameter, kind = ACTION_PARAMETERS[operation]
        value = action["value"]
        data[parameter] = (
            value / 100 if kind == "volume" else int(value) if kind == "percent" else value
        )
        return service, data
    return operation, data


def clean_plan(data, zone):
    plan_date = date.fromisoformat(data["date"])
    if plan_date < date(2000, 1, 1) or plan_date > date(2100, 12, 31):
        raise ValueError("Tria una data entre els anys 2000 i 2100.")
    start, latest = (time.fromisoformat(data[key]) for key in ("start", "latest"))
    if (
        start.tzinfo
        or latest.tzinfo
        or start.second
        or latest.second
        or start.microsecond
        or latest.microsecond
    ):
        raise ValueError("Introdueix hores amb precisió de minuts.")
    if latest < start:
        raise ValueError("L'última hora d'inici ha de ser igual o posterior a la preferida.")
    duration = number(data["duration"])
    if duration != int(duration) or not 1 <= duration <= 1440:
        raise ValueError("La durada ha de ser d'entre 1 i 1.440 minuts.")
    repeat = data.get("repeat")
    if repeat not in {"once", "weekly", "yearly"}:
        raise ValueError("Selecciona la repetició del pla.")
    if wall_time(plan_date, start, zone) is None:
        raise ValueError("Aquesta hora local no existeix el dia indicat.")
    return {
        "name": name(data.get("name")),
        "preset_id": name(data.get("preset_id")),
        "date": plan_date.isoformat(),
        "start": start.isoformat(timespec="minutes"),
        "latest": latest.isoformat(timespec="minutes"),
        "duration": int(duration),
        "repeat": repeat,
        "enabled": data.get("enabled") is True,
        "require_pass": data.get("require_pass") is True,
    }


def wall_time(day, clock, zone):
    local = datetime.combine(day, clock, zone)
    round_trip = local.astimezone(UTC).astimezone(zone)
    return (
        local.astimezone(UTC)
        if round_trip.replace(tzinfo=None) == local.replace(tzinfo=None)
        else None
    )


def occurrences(plan, now, zone):
    """Yield the current scheduling day and the next possible occurrence."""
    anchor = date.fromisoformat(plan["date"])
    today = now.astimezone(zone).date()
    if plan["repeat"] == "once":
        dates = [anchor]
    elif plan["repeat"] == "weekly":
        first = max(today, anchor)
        first += timedelta(days=(anchor.weekday() - first.weekday()) % 7)
        dates = [first, first + timedelta(days=7), first + timedelta(days=14)]
    else:
        dates = []
        first_year = max(today.year, anchor.year)
        for year in range(first_year, first_year + 9):
            try:
                match = anchor.replace(year=year)
            except ValueError:  # February 29
                continue
            if match >= max(today, anchor):
                dates.append(match)
    start = time.fromisoformat(plan["start"])
    for day in dates:
        moment = wall_time(day, start, zone)
        if moment is not None:
            yield day, moment


def candidates(plan, day, zone):
    start = datetime.combine(day, time.fromisoformat(plan["start"]))
    latest = datetime.combine(day, time.fromisoformat(plan["latest"]))
    while start <= latest:
        if (moment := wall_time(day, start.time(), zone)) is not None:
            yield moment
        start += timedelta(minutes=30)
    # Include the exact latest start even if not on the 30-minute grid.
    if (
        start - timedelta(minutes=30) != latest
        and (moment := wall_time(day, latest.time(), zone)) is not None
    ):
        yield moment


def hourly_values(rows):
    by_hour = {}
    for row in rows:
        try:
            moment = datetime.fromisoformat(row["datetime"])
            if moment.tzinfo:
                by_hour[moment.astimezone(UTC)] = row
        except (ValueError, KeyError, TypeError):
            continue
    return by_hour


def source_key(source):
    return source["entity"], source.get("field", "")


def source_values(source, start, duration, forecasts, states):
    """Read the selected property from the requested forecast hours or the live entity."""
    entity, field = source_key(source)
    if source["source"] != "forecast":
        return [states.get((entity, field))]
    end = start + timedelta(minutes=duration)
    first_hour = start.replace(minute=0, second=0, microsecond=0)
    return [
        forecasts.get(entity, {}).get(first_hour + index * HOUR, {}).get(field)
        for index in range(25)
        if first_hour + index * HOUR < end
    ]


def evaluate(rules, start, duration, forecasts, states):
    """Every forecast hour touching the plan and all of its criteria must pass."""
    checks = []
    for rule in rules:
        op, target = rule["op"], rule["value"]
        raw = source_values(rule, start, duration, forecasts, states)
        values = []
        for value in raw:
            if value is None or value in ("unknown", "unavailable"):
                values.append(None)
            elif isinstance(target, str):
                values.append(str(value).lower() if isinstance(value, bool) else str(value))
            else:
                try:
                    values.append(number(value))
                except (ValueError, TypeError, OverflowError):
                    values.append(None)
        status = "pass"
        if any(value is not None and not COMPARE[op](value, target) for value in values):
            status = "fail"
        elif None in values:
            status = "pending"
        checks.append({"rule": rule, "status": status, "values": values})
    statuses = {check["status"] for check in checks}
    status = "fail" if "fail" in statuses else "pending" if "pending" in statuses else "pass"
    return {"status": status, "checks": checks}
