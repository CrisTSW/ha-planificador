"""Convert local presets to portable data and resolve placeholders on import."""

import json
import re
from collections import defaultdict

from .logic import ACTIONS, clean_preset, entity_id, items

FORMAT = "planificador-plans/preset"
FORMAT_VERSION = 1
MAX_BYTES = 65536
SECTIONS = ("rules", "readings", "start_actions", "timed_actions", "end_actions")


def export_preset(preset):
    """Replace stable local entity references with anonymous placeholders."""
    source = clean_preset(preset)
    target_by_entity = {}
    for section in SECTIONS:
        for row in source[section]:
            entity = row.pop("entity")
            if entity not in target_by_entity:
                target_by_entity[entity] = {
                    "id": f"slot_{len(target_by_entity) + 1}",
                    "domain": entity.split(".")[0],
                }
            row["target"] = target_by_entity[entity]["id"]
    document = {
        "format": FORMAT,
        "version": FORMAT_VERSION,
        "targets": list(target_by_entity.values()),
        "preset": source,
    }
    # Validate the resulting public contract before offering a download.
    inspect_preset(document)
    return document


def inspect_preset(document):
    """Validate a portable file and derive the constraints of every placeholder."""
    if not isinstance(document, dict):
        raise TypeError("Aquest fitxer no és un preset del Planificador.")
    if len(json.dumps(document, ensure_ascii=False).encode("utf-8")) > MAX_BYTES:
        raise ValueError("El fitxer supera el màxim de 64 KiB.")
    if document.get("format") != FORMAT or type(document.get("version")) is not int:
        raise ValueError("Aquest fitxer no és un preset del Planificador.")
    if document["version"] != FORMAT_VERSION:
        raise ValueError("Aquesta versió del format de preset no és compatible.")
    source = document.get("preset")
    if not isinstance(source, dict):
        raise TypeError("El fitxer no conté cap preset.")
    targets = {}
    for target in items(document, "targets", limit=60):
        ident, domain = target.get("id"), target.get("domain")
        if (
            not isinstance(ident, str)
            or not re.fullmatch(r"slot_[1-9][0-9]?", ident)
            or ident in targets
        ):
            raise ValueError("El fitxer conté un identificador de destinació no vàlid o repetit.")
        if not isinstance(domain, str) or not re.fullmatch(r"[a-z0-9_]{1,60}", domain):
            raise ValueError("El fitxer conté un tipus d’entitat no vàlid.")
        targets[ident] = {"id": ident, "domain": domain, "uses": []}

    candidate = {"name": source.get("name")}
    references = defaultdict(list)
    for section in SECTIONS:
        candidate[section] = []
        for row in items(source, section, limit=15 if section in ("rules", "readings") else 10):
            ident = row.get("target")
            if not isinstance(ident, str) or ident not in targets or "entity" in row:
                raise ValueError(
                    "Totes les dades i accions han d’apuntar a una destinació del fitxer."
                )
            target = targets[ident]
            candidate[section].append({**row, "entity": f"{target['domain']}.{ident}"})
            references[section].append(ident)

    preset = clean_preset(candidate)
    for section in SECTIONS:
        for ident, row in zip(references[section], preset[section], strict=True):
            row.pop("entity")
            row["target"] = ident
            targets[ident]["uses"].append({"section": section, **row})

    for target in targets.values():
        uses = target["uses"]
        if not uses:
            raise ValueError("El preset conté una destinació que no es fa servir.")
        operations = {use["operation"] for use in uses if "operation" in use}
        forecast = any(use.get("source") == "forecast" for use in uses)
        domains = (
            ["weather"]
            if forecast
            else [domain for domain, available in ACTIONS.items() if operations.issubset(available)]
            if operations
            else None
        )
        target["domains"] = domains
        target["fields"] = sorted(
            {use["field"] for use in uses if use.get("field") and use.get("source") != "forecast"}
        )
    return preset, list(targets.values())


def import_preset(document, assignments, get_state):
    """Resolve anonymous slots against current HA entities and validate again."""
    preset, targets = inspect_preset(document)
    if not isinstance(assignments, dict) or set(assignments) != {
        target["id"] for target in targets
    }:
        raise ValueError("Assigna una entitat local a cada destinació.")
    for target in targets:
        entity = entity_id(assignments[target["id"]], target["domains"])
        if (state := get_state(entity)) is None:
            raise ValueError(f"L’entitat {entity} ja no apareix a Home Assistant.")
        if missing := set(target["fields"]) - state.attributes.keys():
            raise ValueError(
                f"L’entitat {entity} no té els atributs necessaris: {', '.join(sorted(missing))}."
            )
    for section in SECTIONS:
        for row in preset[section]:
            row["entity"] = assignments[row.pop("target")]
    return clean_preset(preset)
