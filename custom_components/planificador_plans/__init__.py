"""Expose the Home Assistant plans sidebar and register its server-side scheduler."""

from datetime import timedelta
from pathlib import Path

import voluptuous as vol
from homeassistant.components import frontend, websocket_api
from homeassistant.components.http import StaticPathConfig
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.event import async_track_time_interval

from .const import DOMAIN, PANEL_URL, VERSION
from .exchange import export_preset, import_preset, inspect_preset
from .planner import Planner

CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)
PANEL_ASSET = f"/{PANEL_URL}/panel.js"


async def async_setup(hass, config):
    """Register routes once, including across config entry reloads."""
    await hass.http.async_register_static_paths(
        [StaticPathConfig(PANEL_ASSET, str(Path(__file__).with_name("panel.js")), False)]
    )
    websocket_api.async_register_command(hass, websocket_planner)
    return True


async def async_setup_entry(hass, entry):
    planner = Planner(hass)
    await planner.load()
    entry.runtime_data = planner
    hass.data[DOMAIN] = planner

    frontend.async_register_built_in_panel(
        hass,
        "custom",
        sidebar_title="Plans",
        sidebar_icon="mdi:calendar-check-outline",
        frontend_url_path=PANEL_URL,
        require_admin=True,
        config={
            "_panel_custom": {
                "name": "planificador-plans-panel",
                "module_url": f"{PANEL_ASSET}?v={VERSION}",
                "embed_iframe": False,
                "trust_external": False,
            }
        },
    )
    entry.async_on_unload(async_track_time_interval(hass, planner.async_tick, timedelta(minutes=1)))
    return True


async def async_unload_entry(hass, entry):
    frontend.async_remove_panel(hass, PANEL_URL)
    planner = hass.data.pop(DOMAIN)
    async with planner.lock:
        # Wait for an operation already underway before allowing a reload.
        pass
    return True


@websocket_api.require_admin
@websocket_api.async_response
@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/manage",
        vol.Required("operation"): str,
        vol.Optional("item_id", default=""): str,
        vol.Optional("values", default=dict): dict,
    }
)
async def websocket_planner(hass, connection, msg):
    planner = hass.data.get(DOMAIN)
    if planner is None:
        connection.send_error(msg["id"], "not_loaded", "El planificador no està instal·lat.")
        return
    try:
        operation, values = msg["operation"], msg["values"]
        if operation == "list":
            result = planner.snapshot()
        elif operation == "backup":
            result = planner.backup()
        elif operation == "previous_backup":
            result = await planner.previous_backup()
        elif operation == "preview_backup":
            result = planner.preview_backup(values["document"])
        elif operation == "restore_backup":
            result = await planner.restore(values["document"])
        elif operation == "export_preset":
            result = export_preset(planner.lookup(planner.data["presets"], msg["item_id"]))
        elif operation == "preview_preset":
            preset, targets = inspect_preset(values["document"])
            result = {"name": preset["name"], "targets": targets}
        elif operation == "import_preset":
            preset = import_preset(values["document"], values["assignments"], hass.states.get)
            result = await planner.update("save_preset", "", preset)
        else:
            result = await planner.update(operation, msg["item_id"], values)
    except (ValueError, KeyError, TypeError, OverflowError) as err:
        connection.send_error(msg["id"], "invalid_input", str(err))
    else:
        connection.send_result(msg["id"], result)
