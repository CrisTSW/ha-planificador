"""Versioned backups of a user's presets and schedules."""

import json
from uuid import NAMESPACE_URL, uuid5

from .logic import clean_plan, clean_preset

FORMAT = "planificador-plans/backup"
VERSION = 1
MAX_BYTES = 1024 * 1024
MAX_ITEMS = 1000


def read_backup(document, zone):
    """Validate shape, supported version, referential integrity and planner data."""
    if not isinstance(document, dict) or document.get("format") != FORMAT:
        raise ValueError("Aquest fitxer no és una còpia del Planificador.")
    if type(document.get("version")) is not int or document["version"] != VERSION:
        raise ValueError("La versió d’aquesta còpia del Planificador no és compatible.")
    if len(json.dumps(document, ensure_ascii=False).encode("utf-8")) > MAX_BYTES:
        raise ValueError("La còpia supera el màxim d’1 MiB.")
    result = {}
    for key, validate in (
        ("presets", clean_preset),
        ("plans", lambda row: clean_plan(row, zone)),
    ):
        rows = document.get(key)
        if not isinstance(rows, dict) or len(rows) > MAX_ITEMS:
            raise ValueError(
                f"La còpia ha de contenir una col·lecció de {key} vàlida (màxim {MAX_ITEMS})."
            )
        if any(
            not isinstance(ident, str) or not ident or len(ident) > 100 or not isinstance(row, dict)
            for ident, row in rows.items()
        ):
            raise ValueError(f"La còpia conté una entrada de {key} no vàlida.")
        result[key] = {ident: validate(row) for ident, row in rows.items()}
    for plan in result["plans"].values():
        if plan["preset_id"] not in result["presets"]:
            raise ValueError(f"El pla «{plan['name']}» referencia un preset que falta a la còpia.")
    return result


def make_backup(data, zone, app_version):
    """Copy only editable configuration fields, excluding execution records."""
    configured_plans = {
        ident: {key: value for key, value in row.items() if key not in {"review", "execution"}}
        for ident, row in data["plans"].items()
    }
    document = {
        "format": FORMAT,
        "version": VERSION,
        "source_version": app_version,
        "timezone": str(zone),
        "presets": data["presets"],
        "plans": configured_plans,
    }
    return {**document, **read_backup(document, zone)}


def destination_id(entries, key, value, normalize):
    """Keep record identity and use a stable new ID only for a conflict."""
    if key not in entries or normalize(entries[key]) == value:
        return key
    fingerprint = json.dumps(value, ensure_ascii=False, sort_keys=True)
    identity = f"{FORMAT}:{key}:{fingerprint}"
    while True:
        candidate = uuid5(NAMESPACE_URL, identity).hex
        if candidate not in entries or normalize(entries[candidate]) == value:
            return candidate
        identity = candidate


def restore_backup(current, backup, zone):
    """Merge a validated backup without changing already-saved plans."""
    updated = {**current, "presets": dict(current["presets"]), "plans": dict(current["plans"])}
    mapped = {}
    for ident, preset in backup["presets"].items():
        key = destination_id(updated["presets"], ident, preset, clean_preset)
        updated["presets"].setdefault(key, preset)
        mapped[ident] = key

    def paused(plan):
        return {**clean_plan(plan, zone), "enabled": False}

    added = 0
    for ident, plan in backup["plans"].items():
        local = {**plan, "preset_id": mapped[plan["preset_id"]], "enabled": False}
        key = destination_id(updated["plans"], ident, local, paused)
        if key not in updated["plans"]:
            updated["plans"][key] = local
            added += 1
    return updated, added
