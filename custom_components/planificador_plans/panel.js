const sources = { number: "Comparació numèrica", state: "Comparació de text o estat", forecast: "Previsió horària" };
const repeated = { once: "Puntual", weekly: "Setmanal", yearly: "Anual" };
const operations = {
  turn_on: "Activa", turn_off: "Desactiva", set_temperature: "Fixa la temperatura",
  open_cover: "Obre", close_cover: "Tanca", stop_cover: "Atura", media_pause: "Posa en pausa",
  set_brightness: "Fixa la brillantor", set_percentage: "Fixa la velocitat",
  set_hvac_mode: "Canvia el mode", set_cover_position: "Fixa la posició",
  volume_set: "Fixa el volum", set_value: "Fixa el valor", select_option: "Tria una opció", press: "Prem el botó",
};
const parameters = {
  set_brightness: ["Brillantor (%)", "percent"], set_percentage: ["Velocitat (%)", "percent"],
  set_temperature: ["Temperatura", "number"], set_hvac_mode: ["Mode", "hvac_modes"],
  set_cover_position: ["Posició (%)", "percent"], volume_set: ["Volum (%)", "percent"],
  set_value: ["Valor", "number"], select_option: ["Opció", "options"],
};
const attributes = {
  current_temperature: "Temperatura actual", temperature: "Temperatura", humidity: "Humitat",
  current_humidity: "Humitat actual", pressure: "Pressió", battery_level: "Nivell de bateria",
  brightness: "Brillantor", current_position: "Posició actual", hvac_action: "Funcionament de la climatització",
  wind_speed: "Velocitat del vent", volume_level: "Volum",
  elevation: "Elevació solar", azimuth: "Azimut solar", rising: "El sol està pujant",
  next_rising: "Propera sortida del sol", next_setting: "Propera posta del sol",
};
const attributeMetadata = new Set([
  "friendly_name", "icon", "entity_picture", "attribution", "unit_of_measurement",
  "device_class", "state_class", "supported_features", "assumed_state",
]);

function isNumeric(value) {
  return ["number", "string"].includes(typeof value) && String(value).trim() !== "" && Number.isFinite(Number(value));
}

function liveSourceFields(entity, numeric) {
  const options = Object.create(null);
  if (!entity) return options;
  const details = entity.attributes;
  const numericSensor = entity.entity_id?.startsWith("sensor.") && (details.unit_of_measurement || details.state_class);
  if (!numeric || isNumeric(entity.state) || (numericSensor && ["unknown", "unavailable"].includes(entity.state))) {
    options[""] = "Estat de l’entitat";
  }
  for (const [key, value] of Object.entries(details).sort()) {
    if (attributeMetadata.has(key) || key.startsWith("supported_")) continue;
    if (numeric ? isNumeric(value) : ["string", "boolean", "number"].includes(typeof value)) {
      options[key] = attributes[key] || key;
    }
  }
  return options;
}

const statuses = {
  pass: "Favorable", fail: "Desfavorable", pending: "Previsió incompleta", schedule: "Programat",
  expired: "Data passada", paused: "Pausat", unchecked: "Pendent de revisar",
  missed: "Fora de termini", blocked: "Bloquejat pels criteris", done: "Executat",
  dispatching: "Iniciat · resultat pendent", error: "Hi ha hagut errors",
};

function node(tag, className = "", text) {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function button(text, handler, className = "") {
  const element = node("button", className, text);
  element.type = "button";
  element.addEventListener("click", handler);
  return element;
}

function select(options, selected) {
  const element = node("select");
  for (const [value, label] of Object.entries(options)) element.add(new Option(label, value));
  element.value = selected;
  return element;
}

function input(type, value, options = {}) {
  const element = node("input");
  Object.assign(element, {type, value}, options);
  return element;
}

function labeled(text, field) {
  const label = node("label");
  field.setAttribute("aria-label", text);
  label.append(node("span", "", text), field);
  return label;
}

class PlannerPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({mode: "open"});
    this.shadowRoot.append(node("style", "", style));
    this.root = node("div", "shell");
    this.shadowRoot.append(this.root);
    this.tab = "plans";
  }

  connectedCallback() {
    this.render();
    this.refreshTimer = setInterval(() => {
      if (!this.editor && !this.busy && this.ha) this.request("list");
    }, 30000);
  }

  disconnectedCallback() {
    clearInterval(this.refreshTimer);
  }

  set hass(value) {
    this.ha = value;
    if (!this.requested) {
      this.requested = true;
      this.request("list");
    }
  }

  set narrow(value) {
    this.toggleAttribute("mobile", value);
  }

  async exportFile(id, name) {
    if (this.busy) return;
    this.busy = true;
    const backup = !id;
    try {
      const file = await this.ha.callWS({
        type: "planificador_plans/manage", operation: backup ? "backup" : "export_preset", item_id: id,
      });
      const blob = new Blob([JSON.stringify(file, null, backup ? 0 : 2) + "\n"], {type: "application/json"});
      const url = URL.createObjectURL(blob);
      const anchor = node("a");
      anchor.href = url;
      const filename = name.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      anchor.download = `${filename || "preset"}.json`;
      this.shadowRoot.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      this.error = "";
      this.feedback = backup ? "Còpia del planificador desada." : "Preset exportat.";
    } catch (error) {
      this.error = error.message || "No s’ha pogut exportar el fitxer.";
    } finally {
      this.busy = false;
      this.render();
    }
  }

  chooseFile(backup = false) {
    const field = input("file", "", {accept: ".json,application/json"});
    field.hidden = true;
    this.shadowRoot.append(field);
    field.addEventListener("cancel", () => field.remove(), {once: true});
    field.addEventListener("change", () => {
      const file = field.files[0];
      field.remove();
      if (file) backup ? this.previewBackup(file) : this.previewFile(file);
    }, {once: true});
    field.click();
  }

  async readJsonFile(file, maxBytes, limitLabel) {
    if (file.size > maxBytes) throw new Error(`El fitxer supera el màxim de ${limitLabel}.`);
    try {
      return JSON.parse((await file.text()).replace(/^\uFEFF/, ""));
    } catch {
      throw new Error("El fitxer seleccionat no conté JSON vàlid.");
    }
  }

  async previewFile(file) {
    if (this.busy) return;
    this.busy = true;
    try {
      const document = await this.readJsonFile(file, 64 * 1024, "64 KiB");
      const preview = await this.ha.callWS({
        type: "planificador_plans/manage", operation: "preview_preset", values: {document},
      });
      this.editor = {
        importing: true, document, name: preview.name, dirty: true,
        targets: preview.targets.map((target) => ({...target, entity: ""})),
      };
      this.error = "";
      this.feedback = "";
    } catch (error) {
      this.error = error.message || "No s’ha pogut obrir el preset.";
    } finally {
      this.busy = false;
      this.render();
    }
  }

  async previewBackup(file = null) {
    if (this.busy) return;
    this.busy = true;
    try {
      const document = file
        ? await this.readJsonFile(file, 1024 * 1024, "1 MiB")
        : await this.ha.callWS({type: "planificador_plans/manage", operation: "previous_backup"});
      const preview = await this.ha.callWS({
        type: "planificador_plans/manage", operation: "preview_backup", values: {document},
      });
      this.editor = {restoring: true, document, preview, dirty: true};
      this.error = "";
      this.feedback = "";
    } catch (error) {
      this.error = error.message || "No s’ha pogut obrir la còpia.";
    } finally {
      this.busy = false;
      this.render();
    }
  }

  recoveryPicker() {
    const card = node("section", "card");
    card.append(node("h3", "", "Recupera plans"));
    card.append(node("p", "muted", "Obre una còpia del Planificador o recupera les dades locals d’una edició anterior."));
    const actions = node("div", "actions");
    actions.append(
      button("Obre una còpia", () => this.chooseFile(true), "primary"),
      button("Recupera dades locals", () => this.previewBackup()),
      button("Cancel·la", () => {
        if (this.busy) return;
        this.editor = null;
        this.error = "";
        this.render();
      }),
    );
    card.append(actions);
    return card;
  }

  backupForm() {
    const {document, preview} = this.editor;
    const card = node("section", "card");
    card.append(node("h3", "", "Recupera presets i plans"));
    card.append(node("p", "", `${preview.presets} presets i ${preview.plans} plans a la còpia.`));
    card.append(node("p", "muted", "Els plans recuperats es desen pausats. Els presets i plans que ja tens es conserven."));
    if (preview.timezone && preview.timezone !== this.data.timezone) {
      card.append(node("p", "notice", `Fus de la còpia: ${preview.timezone}. Les hores es conservaran al fus local d’aquesta instància.`));
    }
    if (preview.missing.length) {
      const list = node("ul", "readings");
      for (const entity of preview.missing) list.append(node("li", "", entity));
      card.append(node("p", "notice", "Revisa aquestes entitats abans d’activar els plans. Ara mateix no apareixen a Home Assistant."), list);
    }
    const actions = node("div", "actions");
    actions.append(button("Recupera la còpia", () => this.request("restore_backup", "", {document}), "primary"));
    actions.append(button("Cancel·la", () => {
      this.editor = null;
      this.error = "";
      this.render();
    }));
    card.append(actions);
    return card;
  }

  importForm() {
    const draft = this.editor;
    const form = node("form", "card form");
    form.append(node("h3", "", draft.name));
    form.append(node("p", "muted", "Assigna cada destinació a una entitat de casa teva. En importar-lo només es desa el preset."));
    const phases = {start_actions: "A l’inici", timed_actions: "Hora programada", end_actions: "Al final"};
    for (const [index, target] of draft.targets.entries()) {
      const box = node("fieldset");
      box.append(node("legend", "", `Destinació ${index + 1} · ${target.domain}`));
      const list = node("ul", "readings");
      for (const use of target.uses) {
        const day = use.day === "next" ? " de l’endemà" : "";
        const when = use.time ? `${use.time}${day}` : phases[use.section];
        const field = use.source === "forecast" ? this.data.forecast_fields[use.field] : use.field || "Estat de l’entitat";
        const value = use.value === undefined ? "" : ` ${use.value}`;
        const text = use.operation ? `${when} · ${operations[use.operation]}${value}`
          : use.op ? `${field} ${use.op}${value}` : `Mostra ${use.label || field}`;
        list.append(node("li", "", text));
      }
      box.append(list);
      box.append(this.entityField(target, target.domains, () => this.render(), (id, state) =>
        target.fields.every((field) => Object.hasOwn(state.attributes, field))
        && target.uses.every((use) => !use.operation || this.actionsFor(id).includes(use.operation))
      ));
      form.append(box);
    }
    const bar = node("div", "actions");
    const submit = node("button", "primary", "Importa el preset");
    submit.type = "submit";
    submit.disabled = draft.targets.some((target) => !target.entity);
    bar.append(submit, button("Cancel·la", () => {
      if (!this.mayDiscard()) return;
      this.editor = null;
      this.error = "";
      this.render();
    }));
    form.append(bar);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      submit.disabled = true;
      const assignments = Object.fromEntries(draft.targets.map(({id, entity}) => [id, entity]));
      this.request("import_preset", "", {document: draft.document, assignments});
    });
    return form;
  }

  async request(operation, itemId = "", values = {}) {
    if (!this.ha || this.busy) return;
    this.busy = true;
    try {
      this.data = await this.ha.callWS({type: "planificador_plans/manage", operation, item_id: itemId, values});
      this.error = "";
      if (["save_preset", "save_plan", "import_preset", "restore_backup"].includes(operation)) this.editor = null;
      this.feedback = operation === "restore_backup"
        ? `Còpia recuperada. Plans nous i pausats: ${this.data.backup_restored}.`
        : this.data.warning || (operation === "review" ? "Revisió actualitzada." : operation === "list" ? "" : "Canvis desats.");
    } catch (error) {
      this.error = error.message || "No s’ha pogut connectar amb el planificador.";
    } finally {
      this.busy = false;
      this.render();
    }
  }

  render() {
    this.root.replaceChildren();
    const header = node("header");
    const menu = document.createElement("ha-icon-button");
    menu.setAttribute("label", "Obre el menú de Home Assistant");
    menu.setAttribute("path", "M3 6h18v2H3zm0 5h18v2H3zm0 5h18v2H3z");
    menu.className = "menu";
    menu.addEventListener("click", () => menu.dispatchEvent(new CustomEvent("hass-toggle-menu", {bubbles: true, composed: true})));
    const heading = node("div");
    heading.append(node("h1", "", "Planificador"), node("p", "muted", "Crea plans amb criteris, horaris i accions de Home Assistant."));
    header.append(menu, heading);
    this.root.append(header);

    const tabs = node("nav");
    for (const [key, title] of Object.entries({plans: "Plans", presets: "Presets"})) {
      const tab = button(title, () => {
        if (this.busy || !this.mayDiscard()) return;
        this.tab = key;
        this.editor = null;
        this.error = "";
        this.feedback = "";
        this.render();
      }, this.tab === key ? "active" : "");
      tab.setAttribute("aria-pressed", String(this.tab === key));
      tabs.append(tab);
    }
    this.root.append(tabs);
    if (this.error || this.feedback) {
      const notice = node("p", this.error ? "notice error" : "notice", this.error || this.feedback);
      notice.setAttribute("role", this.error ? "alert" : "status");
      this.root.append(notice);
    }
    if (!this.data) {
      this.root.append(this.error ? button("Torna-ho a provar", () => this.request("list")) : node("p", "muted", "Carregant…"));
      return;
    }

    const planTab = this.tab === "plans";
    const title = node("div", "section-title");
    title.append(node("h2", "", planTab ? "Els teus plans" : "Presets reutilitzables"));
    if (!this.editor) {
      const available = !!Object.keys(this.data.presets).length;
      const controls = node("div", "actions");
      if (planTab) {
        controls.append(button("Desa una còpia", () => this.exportFile(
          "", `planificador-copia-${new Date().toISOString().slice(0, 10)}`,
        )));
        controls.append(button("Recupera plans", () => {
          if (this.busy) return;
          this.editor = {recovering: true};
          this.error = "";
          this.feedback = "";
          this.render();
        }));
      } else {
        controls.append(button("Importa un fitxer", () => this.chooseFile()));
        const catalog = node("a", "catalog-link", "Catàleg comunitari");
        catalog.href = "https://github.com/CrisTSW/ha-planificador-presets";
        catalog.target = "_blank";
        catalog.rel = "noopener noreferrer";
        controls.append(catalog);
      }
      controls.append(button(planTab ? (available ? "Nou pla" : "Crea un preset") : "Nou preset", () => {
        if (planTab && !available) this.tab = "presets";
        this.edit("");
      }, "primary"));
      title.append(controls);
    }
    this.root.append(title);
    if (this.editor) {
      if (this.editor.recovering) this.root.append(this.recoveryPicker());
      else if (this.editor.restoring) this.root.append(this.backupForm());
      else this.root.append(this.editor.importing ? this.importForm() : this.form());
      return;
    }
    const grid = node("section", "grid");
    for (const [id, item] of Object.entries(this.data[this.tab])) {
      grid.append(planTab ? this.planCard(id, item) : this.presetCard(id, item));
    }
    if (!grid.children.length) {
      grid.append(node("p", "empty", planTab
        ? "Encara no tens plans. Per començar, tria o crea un preset."
        : "Encara no tens presets. Pots afegir criteris, accions a l’inici i accions al final."));
    }
    this.root.append(grid);
  }

  mayDiscard() {
    return !this.editor || !this.editor.dirty || confirm("Vols descartar els canvis del formulari?");
  }

  edit(id) {
    const saved = this.data[this.tab][id];
    const today = new Intl.DateTimeFormat("sv-SE", {timeZone: this.data.timezone}).format(new Date());
    const blank = this.tab === "plans"
      ? {name: "", preset_id: Object.keys(this.data.presets)[0], date: today, start: "19:00", latest: "",
        duration: 60, repeat: "once", enabled: true, require_pass: true}
      : {name: "", rules: [], readings: [], start_actions: [], timed_actions: [], end_actions: []};
    const values = structuredClone(saved || blank);
    if (this.tab === "plans" && values.latest === values.start) values.latest = "";
    if (this.tab === "presets") {
      values.readings ||= [];
      values.timed_actions ||= [];
    }
    this.editor = {id, values, dirty: false};
    this.error = "";
    this.feedback = "";
    this.render();
  }

  form() {
    const {id, values: data} = this.editor;
    const planTab = this.tab === "plans";
    const section = node("form", "card form");
    const title = id ? (planTab ? "Edita el pla" : "Edita el preset") : (planTab ? "Nou pla" : "Nou preset");
    section.append(node("h3", "", title));
    section.append(this.bind("Nom", input("text", data.name, {required: true, maxLength: 100}), data, "name"));
    if (planTab) this.planForm(section, data);
    else this.presetForm(section, data);
    const bar = node("div", "actions");
    const submit = node("button", "primary", "Desa");
    submit.type = "submit";
    bar.append(submit, button("Cancel·la", () => {
      if (!this.mayDiscard()) return;
      this.editor = null;
      this.error = "";
      this.render();
    }));
    section.append(bar);
    section.addEventListener("submit", (event) => {
      event.preventDefault();
      const values = {...data};
      if (planTab) values.latest ||= values.start;
      submit.disabled = true;
      this.request(planTab ? "save_plan" : "save_preset", id, values);
    });
    return section;
  }

  bind(label, control, data, key, refresh = false) {
    const eventType = control.tagName === "SELECT" || control.type === "checkbox" ? "change" : "input";
    control.addEventListener(eventType, () => {
      data[key] = control.type === "checkbox" ? control.checked : control.value;
      this.editor.dirty = true;
      if (refresh) this.render();
    });
    return labeled(label, control);
  }

  planForm(section, data) {
    const row = node("div", "fields");
    const presets = Object.fromEntries(Object.entries(this.data.presets).map(([id, preset]) => [id, preset.name]));
    row.append(this.bind("Preset", select(presets, data.preset_id), data, "preset_id"));
    row.append(this.bind("Repetició", select(repeated, data.repeat), data, "repeat"));
    row.append(this.bind("Primera data", input("date", data.date, {required: true}), data, "date"));
    row.append(this.bind("Hora programada", input("time", data.start, {required: true}), data, "start"));
    row.append(this.bind("Última hora per cercar alternatives", input("time", data.latest), data, "latest"));
    row.append(this.bind("Durada en minuts", input("number", data.duration, {min: 1, max: 1440, required: true}), data, "duration"));
    section.append(row);
    section.append(node("p", "muted", "Deixa l’última hora buida si vols una hora fixa. Les recomanacions es poden aplicar manualment als plans puntuals."));
    for (const [key, label] of Object.entries({
      enabled: "Pla actiu",
      require_pass: "Executa les accions només si es compleixen tots els criteris a l’inici",
    })) {
      const field = input("checkbox", "", {checked: data[key]});
      const line = this.bind(label, field, data, key);
      line.className = "check";
      section.append(line);
    }
  }

  presetForm(section, data) {
    const ruleBlock = node("fieldset");
    ruleBlock.append(node("legend", "", "Criteris"));
    ruleBlock.append(node("p", "muted", "Cal complir tots els criteris. La previsió es comprova per a tota la durada del pla i els sensors locals es llegeixen a l’hora d’executar-lo."));
    data.rules.forEach((rule, index) => {
      const row = node("div", "rule");
      this.sourceFields(row, rule, sources);
      const textual = this.isTextRule(rule);
      const signs = textual ? ["=", "≠"] : ["<", "≤", "=", "≠", "≥", ">"];
      const operator = Object.fromEntries(signs.map((sign) => [{ "≤": "<=", "≥": ">=" }[sign] || sign, sign]));
      row.append(this.bind("Operador", select(operator, rule.op), rule, "op"));
      const target = input(textual ? "text" : "number", rule.value, {required: true, step: "any"});
      if (textual) target.placeholder = "p. ex. on";
      row.append(this.bind("Valor", target, rule, "value"));
      row.append(this.removeRow(data.rules, index));
      ruleBlock.append(row);
    });
    ruleBlock.append(button("Afegeix un criteri", () => this.addRow(data.rules, {source: "number", entity: "", op: "<=", value: ""})));
    section.append(ruleBlock);

    const display = node("fieldset");
    display.append(node("legend", "", "Dades per mostrar"));
    display.append(node("p", "muted", "Apareixen al pla amb l’última revisió i no condicionen les accions."));
    data.readings.forEach((reading, index) => {
      const row = node("div", "rule");
      this.sourceFields(row, reading, {state: "Estat o atribut actual", forecast: "Previsió horària"});
      row.append(this.bind("Nom opcional", input("text", reading.label || "", {maxLength: 100}), reading, "label"));
      row.append(this.removeRow(data.readings, index));
      display.append(row);
    });
    display.append(button("Afegeix una dada", () => this.addRow(data.readings, {source: "state", entity: "", field: "", label: ""})));
    section.append(display);

    for (const [phase, label] of Object.entries({start_actions: "Accions a l’inici", timed_actions: "Accions a una hora concreta", end_actions: "Accions al final"})) {
      const block = node("fieldset");
      block.append(node("legend", "", label));
      const timed = phase === "timed_actions";
      if (timed) block.append(node("p", "muted", "L’hora és local i ha de caure dins la franja del pla. Tria «L’endemà» per a accions després de mitjanit."));
      data[phase].forEach((action, index) => {
        const row = node("div", "rule");
        const actionDomains = Object.keys(this.data.actions).filter((domain) => this.data.actions[domain].length);
        row.append(this.entityField(action, actionDomains, () => {
          const available = this.actionsFor(action.entity);
          if (!available.includes(action.operation)) {
            action.operation = available[0] || "";
            action.value = "";
          }
          this.render();
        }));
        const choices = {"": "Selecciona una acció"};
        for (const op of this.actionsFor(action.entity)) choices[op] = operations[op];
        if (action.operation && !(action.operation in choices)) choices[action.operation] = `${operations[action.operation]} · no disponible`;
        const selectAction = select(choices, action.operation);
        selectAction.required = true;
        row.append(this.bind("Acció", selectAction, action, "operation"));
        selectAction.addEventListener("change", () => { action.value = ""; this.render(); });
        if (parameters[action.operation]) row.append(this.actionParameter(action));
        if (timed) {
          row.append(this.bind("Dia", select({same: "Dia del pla", next: "L’endemà"}, action.day), action, "day"));
          row.append(this.bind("Hora", input("time", action.time, {required: true}), action, "time"));
          const recovery = this.bind("Recupera l’acció si Home Assistant estava aturat", input("checkbox", "", {checked: action.recover}), action, "recover");
          recovery.className = "check";
          row.append(recovery);
        }
        row.append(this.removeRow(data[phase], index));
        block.append(row);
      });
      block.append(button("Afegeix una acció", () => this.addRow(
        data[phase], timed ? {entity: "", operation: "", day: "same", time: "", recover: false} : {entity: "", operation: ""}, 10,
      )));
      section.append(block);
    }
  }

  isTextRule(rule) {
    return rule.source === "state" || rule.source === "forecast" && rule.field === "condition";
  }

  sourceFields(row, item, sourceOptions) {
    const source = select(sourceOptions, item.source);
    row.append(this.bind("Font", source, item, "source"));
    source.addEventListener("change", () => {
      item.entity = "";
      item.field = "";
      delete item.deviceChoice;
      if ("op" in item) {
        item.op = this.isTextRule(item) ? "=" : "<=";
        item.value = "";
      }
      this.render();
    });
    const forecast = item.source === "forecast";
    const numeric = item.source === "number";
    row.append(this.entityField(item, forecast ? ["weather"] : null, () => {
      const firstField = Object.keys(liveSourceFields(this.ha.states[item.entity], numeric))[0];
      item.field = forecast ? "temperature" : firstField ?? "";
      if ("op" in item) item.op = this.isTextRule(item) ? "=" : "<=";
      this.render();
    }, (id, state) => forecast
      ? !this.data.no_hourly_forecast.includes(id)
      : Object.keys(liveSourceFields(state, numeric)).length > 0
    ));
    if (!item.entity) return;
    const entity = this.ha.states[item.entity];
    const options = forecast ? {...this.data.forecast_fields} : liveSourceFields(entity, numeric);
    const currentField = item.field || (forecast ? "temperature" : "");
    if (!Object.hasOwn(options, currentField)) options[currentField] = `${currentField || "Estat de l’entitat"} · no disponible`;
    const field = select(options, currentField);
    row.append(this.bind(forecast ? "Dada de la previsió" : "Dada de l’entitat", field, item, "field"));
    field.addEventListener("change", () => {
      if ("op" in item && this.isTextRule(item) && !["=", "≠"].includes(item.op)) item.op = "=";
      this.render();
    });
    if (forecast || !entity) return;
    const current = item.field ? entity.attributes[item.field] : entity.state;
    const unit = item.field ? "" : entity.attributes.unit_of_measurement;
    row.append(node("small", "helper", `Ara mateix · ${current ?? "sense dada"}${unit ? " " + unit : ""}`));
  }

  actionsFor(entityId) {
    const actions = this.data.actions[entityId.split(".")[0]] || [];
    const state = this.ha.states[entityId];
    const modes = state?.attributes.supported_color_modes;
    if (entityId.startsWith("light.") && modes?.every((mode) => ["onoff", "unknown"].includes(mode))) {
      return actions.filter((action) => action !== "set_brightness");
    }
    return actions;
  }

  actionParameter(action) {
    const [label, kind] = parameters[action.operation];
    const entity = this.ha.states[action.entity];
    const options = entity?.attributes[kind];
    if (Array.isArray(options) && options.length) {
      const choices = Object.fromEntries(options.map((value) => [value, value]));
      const field = select({"": "Selecciona un valor", ...choices}, action.value || "");
      field.required = true;
      return this.bind(label, field, action, "value");
    }
    const percent = kind === "percent";
    const text = ["hvac_modes", "options"].includes(kind);
    const field = input(text ? "text" : "number", action.value ?? "", {
      required: true, step: percent ? 1 : "any", ...(percent ? {min: 0, max: 100} : {}),
    });
    return this.bind(label, field, action, "value");
  }

  entityField(item, allow, afterChange = () => this.render(), matches = () => true) {
    const groups = new Map();
    const hidden = new Set(this.data.hidden_entities);
    for (const [id, state] of Object.entries(this.ha.states)) {
      if (hidden.has(id) || (allow && !allow.includes(id.split(".")[0])) || !matches(id, state)) continue;
      const device = this.data.devices[id];
      const key = device?.id || "unlinked";
      if (!groups.has(key)) {
        groups.set(key, {
          id: key,
          name: device?.name || "Entitats sense aparell",
          factory: device?.factory || "",
          entries: [],
        });
      }
      const label = this.data.entity_names[id] || state.attributes.friendly_name || id;
      groups.get(key).entries.push({id, label});
    }
    const groupList = [...groups.values()].sort((a, b) => a.name.localeCompare(b.name, "ca"));
    const selectedKey = item.deviceChoice ?? (item.entity ? this.data.devices[item.entity]?.id || "unlinked" : "");
    const selected = groups.get(selectedKey);
    const entries = [...(selected?.entries ?? [])].sort((a, b) => a.label.localeCompare(b.label, "ca"));
    if (item.entity && !entries.some(({id}) => id === item.entity)) {
      entries.push({id: item.entity, label: this.data.entity_names[item.entity] || item.entity});
    }
    const block = node("div", "device-fields");
    block.append(this.deviceDropdown(
      "Aparell", "Tria un aparell", groupList, selectedKey, (id) => {
        if (id === selectedKey) return;
        item.deviceChoice = id;
        item.entity = "";
        this.editor.dirty = true;
        afterChange();
      },
    ));
    const display = selected || (item.entity ? {name: "Entitat desada", factory: ""} : null);
    if (display) {
      const functions = entries.map(({id, label}) => ({
        id,
        name: selectedKey === "unlinked" ? label : display.name,
        factory: display.factory,
        function: selectedKey === "unlinked" ? id : label,
      }));
      block.append(this.deviceDropdown(
        "Funció o dada", "Tria una funció o dada", functions, item.entity, (id) => {
          item.entity = id;
          this.editor.dirty = true;
          afterChange();
        },
      ));
    }
    return block;
  }

  deviceDropdown(label, placeholder, options, selected, pick) {
    const box = node("div", "picker");
    box.append(node("span", "picker-label", label));
    const details = node("details", "picker-details");
    const trigger = node("summary", "picker-trigger");
    trigger.setAttribute("aria-label", label);
    const chosen = options.find((option) => option.id === selected);
    this.pickerRow(trigger, chosen || {name: placeholder});
    details.append(trigger);
    const menu = node("div", "picker-menu");
    if (!options.length) menu.append(node("p", "muted", "Cap aparell compatible disponible."));
    for (const option of options) {
      const row = button("", () => {
        details.open = false;
        pick(option.id);
      }, "picker-option");
      row.setAttribute("aria-label", [option.name, option.function].filter(Boolean).join(" · "));
      row.setAttribute("aria-pressed", String(option.id === selected));
      row.title = [option.name, option.factory, option.function].filter(Boolean).join(" · ");
      this.pickerRow(row, option);
      menu.append(row);
    }
    details.append(menu);
    details.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && details.open) {
        details.open = false;
        trigger.focus();
      }
    });
    details.addEventListener("focusout", (event) => {
      if (event.relatedTarget && !details.contains(event.relatedTarget)) details.open = false;
    });
    box.append(details);
    return box;
  }

  pickerRow(row, option) {
    const device = node("span", "picker-description");
    device.append(node("span", "picker-name", option.name));
    if (option.factory) device.append(node("small", "picker-factory", option.factory));
    row.append(device);
    if (option.function) row.append(node("span", "picker-function", option.function));
  }

  addRow(rows, row, limit = 15) {
    if (rows.length >= limit) {
      this.error = `El màxim de files en aquest apartat és ${limit}.`;
    } else {
      this.error = "";
      rows.push(row);
      this.editor.dirty = true;
    }
    this.render();
  }

  removeRow(rows, index) {
    const element = button("Treu la fila", () => {
      rows.splice(index, 1);
      this.editor.dirty = true;
      this.error = "";
      this.render();
    }, "remove");
    return element;
  }

  presetCard(id, preset) {
    const card = node("article", "card");
    card.append(node("h3", "", preset.name));
    card.append(node("p", "muted", `${preset.rules.length} criteris · ${preset.readings?.length || 0} dades · ${preset.start_actions.length} accions a l’inici · ${preset.timed_actions?.length || 0} a una hora concreta · ${preset.end_actions.length} al final`));
    const actions = node("div", "actions");
    actions.append(button("Edita", () => this.edit(id)), button("Exporta", () => this.exportFile(id, preset.name)),
      this.deleteButton(id, "preset", preset.name));
    card.append(actions);
    return card;
  }

  planCard(id, plan) {
    const card = node("article", "card");
    const review = plan.review || {};
    const header = node("div", "card-title");
    const state = plan.enabled ? (review.status || "unchecked") : "paused";
    header.append(node("h3", "", plan.name), node("span", `badge ${state}`, statuses[state]));
    card.append(header);
    const date = review.date || plan.date;
    const day = new Intl.DateTimeFormat("ca", {dateStyle: "long", timeZone: "UTC"}).format(new Date(date + "T12:00Z"));
    card.append(node("p", "muted", `${day} · ${plan.start} · ${plan.duration} min · ${repeated[plan.repeat]}`));
    card.append(node("p", "preset-name", this.data.presets[plan.preset_id]?.name || ""));
    if (review.alternative) card.append(node("p", "notice", `Alternativa favorable a les ${review.alternative}.`));
    if (review.checks?.length) card.append(this.showChecks("Previsió per a l’hora programada", review.checks));
    if (review.current?.length) card.append(this.showChecks("Lectures locals en l’última revisió", review.current));
    if (review.readings?.length) {
      const readingList = node("ul", "readings");
      for (const reading of review.readings) {
        const label = reading.source.label || this.fieldLabel(reading.source);
        readingList.append(node("li", "", `${label} · ${reading.values.map((value) => value ?? "sense dada").join(" · ")}`));
      }
      card.append(readingList);
    }
    if (review.at) card.append(node("small", "muted", `Última revisió · ${this.showDate(review.at)}`));
    const scheduled = plan.execution?.timed || this.data.presets[plan.preset_id]?.timed_actions?.map((action) => ({action})) || [];
    if (scheduled.length) {
      const details = node("details");
      details.append(node("summary", "", "Accions a una hora concreta"));
      const list = node("ul");
      for (const step of scheduled) {
        const {action, result} = step;
        const label = this.ha.states[action.entity]?.attributes.friendly_name || action.entity;
        const day = action.day === "next" ? " · l’endemà" : "";
        const status = result ? ` · ${statuses[result.status]}` : "";
        list.append(node("li", "", `${action.time}${day} · ${operations[action.operation]} · ${label}${status}`));
        for (const error of result?.errors || []) list.append(node("li", "error", error));
      }
      details.append(list);
      card.append(details);
    }
    for (const phase of ["start", "end"]) {
      const log = plan.execution?.[phase];
      if (!log) continue;
      const title = phase === "start" ? "Inici" : "Final";
      card.append(node("p", "muted", `${title} · ${statuses[log.status]} · ${this.showDate(log.at)}`));
      if (log.checks) card.append(this.showChecks("Criteris a l’inici", log.checks));
      log.errors.forEach((message) => card.append(node("p", "notice error", message)));
    }
    const actions = node("div", "actions");
    actions.append(button("Revisa ara", () => this.request("review", id)));
    if (review.alternative && plan.repeat === "once" && !plan.execution?.needs_end) {
      actions.append(button("Aplica la proposta", () => {
        if (confirm(`Vols canviar l’hora programada a les ${review.alternative}?`)) {
          this.request("use_suggestion", id, {time: review.alternative});
        }
      }, "primary"));
    }
    if (!plan.execution?.needs_end) actions.append(button("Edita", () => this.edit(id)), this.deleteButton(id, "plan", plan.name));
    card.append(actions);
    return card;
  }

  fieldLabel(source) {
    if (source.source === "forecast") return this.data.forecast_fields[source.field] || source.field;
    const entityName = this.ha.states[source.entity]?.attributes.friendly_name || source.entity;
    return source.field ? `${entityName} · ${attributes[source.field] || source.field}` : entityName;
  }

  showChecks(title, checks) {
    const details = node("details");
    details.append(node("summary", "", title));
    const list = node("ul");
    for (const check of checks) {
      const rule = check.rule;
      const label = this.fieldLabel(rule);
      const marker = {pass: "Compleix", fail: "No compleix", pending: "Dades incompletes"}[check.status];
      const values = check.values.map((value) => value ?? "sense dada").join(" · ");
      list.append(node("li", "", `${marker} · ${label} ${rule.op} ${rule.value}. Valors: ${values}.`));
    }
    details.append(list);
    return details;
  }

  showDate(value) {
    return new Intl.DateTimeFormat("ca", {dateStyle: "short", timeStyle: "short", timeZone: this.data.timezone}).format(new Date(value));
  }

  deleteButton(id, type, name) {
    return button("Elimina", () => {
      if (confirm(`Vols eliminar «${name}»?`)) this.request(`delete_${type}`, id);
    }, "delete");
  }
}

const style = `
:host {
  display:block; min-height:100%; color:var(--primary-text-color,#202933);
  background:var(--primary-background-color,#f3f6f7); font-family:var(--paper-font-body1_-_font-family,system-ui,sans-serif);
  --line:var(--divider-color,#d6e0e5); --surface:var(--card-background-color,#fff);
  --accent:var(--primary-color,#007e79); --dim:var(--secondary-text-color,#536570);
}
*{box-sizing:border-box}
.shell{max-width:1160px;margin:auto;padding:clamp(16px,4vw,48px)}
header{display:flex;align-items:flex-start;gap:12px}
h1,h2,h3,p{margin:0} h1{font-size:clamp(1.9rem,5vw,3rem);letter-spacing:-.04em;margin-bottom:4px}
h2{font-size:1.28rem} h3{font-size:1.15rem;overflow-wrap:anywhere}
.muted{color:var(--dim)} .menu{display:none} :host([mobile]) .menu{display:inline-flex}
nav{display:flex;gap:8px;margin:26px 0 24px;border-bottom:1px solid var(--line);padding-bottom:10px}
button,input,select{font:inherit;color:inherit}
button{border:1px solid var(--line);border-radius:8px;padding:8px 13px;background:var(--surface);cursor:pointer}
 .catalog-link{display:inline-flex;align-items:center;color:var(--primary-text-color,#202933);border:1px solid var(--line);border-radius:8px;padding:8px 13px;background:var(--surface);text-decoration:none}
button:hover,.catalog-link:hover{border-color:var(--accent)} button:disabled{opacity:.55;cursor:wait}
.primary,.active{background:var(--accent);border-color:var(--accent);color:var(--text-primary-color,#fff)}
.section-title,.card-title{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.section-title{margin:0 0 14px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,360px),1fr));gap:16px;align-items:start}
.card,.empty{background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:18px}
.card{display:grid;gap:11px;min-width:0}
.badge{border-radius:20px;padding:4px 10px;background:var(--primary-background-color,#eef4f5);font-size:.84rem}
.badge.pass{color:#176442;background:#e5f6ea}
.badge.fail,.error{color:#9e292d;background:#fff0ee}
.badge.pending{color:#745313;background:#fff4d6}
.notice{border-radius:9px;padding:9px 12px;background:var(--secondary-background-color,#e4f3f3)}
.notice.error{background:#fff0ee}
.preset-name{font-weight:600}
.actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:3px}
.delete,.remove{color:var(--error-color,#a43131)}
.fields,.rule{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,175px),1fr));gap:12px;align-items:end}
.rule{margin:12px 0;padding:12px;border:1px solid var(--line);border-radius:8px}
.helper{color:var(--dim);align-self:center}
fieldset{min-width:0;border:1px solid var(--line);border-radius:10px;margin:0;padding:12px}
legend{font-weight:650} label{display:grid;min-width:0;gap:5px;font-weight:550}
.check{display:flex;flex-direction:row-reverse;justify-content:flex-end;align-items:center;gap:8px}
.check input{accent-color:var(--accent);width:18px;height:18px}
input:not([type=checkbox]),select{min-width:0;width:100%;border:1px solid var(--line);border-radius:7px;padding:8px;background:var(--surface)}
 .readings{margin:0;padding-left:1.25rem}
.device-fields{display:grid;grid-column:span 2;min-width:0;gap:8px}
.picker{min-width:0}
.picker-label{display:block;font-weight:550;margin-bottom:5px}
.picker-details{position:relative}
.picker-trigger,.picker-option{display:flex;align-items:center;gap:8px;width:100%;text-align:left}
.picker-trigger{border:1px solid var(--line);border-radius:7px;padding:8px;background:var(--surface);list-style:none}
.picker-trigger::-webkit-details-marker{display:none}
.picker-trigger::after{content:"▾";flex:none;margin-inline-start:auto}
.picker-menu{position:absolute;z-index:3;inset-inline:0;top:calc(100% + 3px);max-height:18rem;overflow:auto;background:var(--surface);border:1px solid var(--line);border-radius:8px;box-shadow:0 6px 16px #0002;padding:4px}
.picker-menu p{padding:7px}
.picker-option{border:0;border-radius:4px;padding:8px}
.picker-option:hover,.picker-option[aria-pressed="true"]{background:var(--secondary-background-color,#e4f3f3)}
.picker-description{display:grid;min-width:0;gap:2px;flex:1}
.picker-name,.picker-factory,.picker-function{overflow-wrap:anywhere}
.picker-factory{color:var(--dim);font-size:.77rem}
.picker-function{max-width:48%;text-align:right;color:var(--dim);font-size:.85rem}
@media(max-width:620px){.device-fields{grid-column:1 / -1}}

details{font-size:.92rem} summary{cursor:pointer} li{margin-top:5px;overflow-wrap:anywhere}
:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
`;

if (!customElements.get("planificador-plans-panel")) {
  customElements.define("planificador-plans-panel", PlannerPanel);
}
