/* SKYLORD console frontend — vanilla JS, no CDN (lab can be offline). */
"use strict";
const $ = (id) => document.getElementById(id);
const api = async (path, opts = {}) => {
  const res = await fetch(path, opts.method ? {
    method: opts.method,
    headers: { "Content-Type": "application/json" },
    body: opts.body ? JSON.stringify(opts.body) : undefined
  } : undefined);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
};
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

/* ---------------- mission markdown <-> form model (pure, unit-testable) ---- */
const MISE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function markdownToMission(md, fallbackName = "") {
  const clean = String(md).replace(/<!--[\s\S]*?-->/g, ""); // strip template guidance comments
  const secs = {};
  let cur = null;
  for (const line of clean.split("\n")) {
    const h = line.match(/^##\s+(.+)/);
    if (h) { cur = h[1].trim().toLowerCase(); secs[cur] ??= []; continue; }
    if (cur) secs[cur].push(line);
  }
  const bullets = (sec) => (secs[sec] ?? [])
    .map((l) => l.trim())
    .filter((l) => l.startsWith("-"))
    .map((l) => l.replace(/^-\s*(\[[ xX]\]\s*)?/, "").replace(/^\[(?!\s|x|X\])(.*)\]$/, "$1").trim())
    .filter((l) => l && l !== "—");
  const kv = (sec, key) => {
    const l = (secs[sec] ?? []).find((x) => x.toLowerCase().includes(`**${key.toLowerCase()}:**`));
    return l ? l.slice(l.toLowerCase().indexOf(`**${key.toLowerCase()}:**`) + key.length + 5).trim() : "";
  };
  const splitList = (s) => s ? s.split(",").map((x) => x.trim()).filter(Boolean) : [];
  const name = (clean.match(/^#\s+Mission\s+[—-]\s+(.+)$/m)?.[1] ?? fallbackName).trim();
  const otherScope = bullets("scope").filter((l) => !/^\*\*(targets|excluded)/i.test(l));
  return {
    name,
    objective: bullets("objective").join(" "),
    criteria: bullets("success criteria"),
    targets: [...splitList(kv("scope", "Targets")), ...otherScope],
    excluded: splitList(kv("scope", "Excluded (do NOT touch)")),
    stealth: kv("constraints", "Stealth level") || "quiet",
    techniques: kv("constraints", "Allowed techniques"),
    timebox: kv("constraints", "Time box"),
    internet: kv("constraints", "Internet access from target") || "unknown",
    starting: bullets("starting information"),
    deliverables: bullets("deliverables"),
    notes: bullets("notes")
  };
}

function missionToMarkdown(m) {
  const items = (arr, prefix = "-") => (arr && arr.length ? arr.map((x) => `${prefix} ${x}`) : [prefix]).join("\n");
  return `# Mission — ${m.name}

## Objective
- ${m.objective || ""}

## Success Criteria
${items(m.criteria, "- [ ]")}

## Scope
- **Targets:** ${(m.targets ?? []).join(", ")}
- **Excluded (do NOT touch):** ${(m.excluded ?? []).join(", ")}

## Constraints
- **Stealth level:** ${m.stealth || "quiet"}
- **Allowed techniques:** ${m.techniques || ""}
- **Time box:** ${m.timebox || ""}
- **Internet access from target:** ${m.internet || "unknown"}

## Starting Information
${items(m.starting)}

## Deliverables
${items(m.deliverables)}

## Notes
${items(m.notes)}
`;
}

const state = { settings: null, tools: [], running: false, modelsCache: {} };

/* ---------------- stream rendering ---------------- */
function clearHint() { const h = document.querySelector(".empty-hint"); if (h) h.remove(); }
function addEvt(cls, title, body, tag = "", collapsible = false) {
  clearHint();
  const el = document.createElement("div");
  el.className = `evt ${cls}`;
  const inner = `<span>${esc(title)}</span>${tag ? `<span class="tag">${esc(tag)}</span>` : ""}`;
  el.innerHTML = collapsible
    ? `<details><summary>${inner}</summary><div class="evt-body">${esc(body)}</div></details>`
    : `<div class="evt-head">${inner}</div><div class="evt-body">${esc(body)}</div>`;
  $("stream").appendChild(el);
  el.scrollIntoView({ behavior: "smooth", block: "end" });
  return el;
}

function handleEvent(e) {
  switch (e.type) {
    case "run_started":
      state.running = true; syncRunButtons();
      addEvt("evt-task", "▶ RUN STARTED", e.task, `policy=${e.policy} · ${e.tools} tools`);
      break;
    case "model_selected":
      addEvt("evt-model", `⇄ MODEL → ${e.tier}`, `${e.provider}/${e.model}`, `reason: ${e.reason}`);
      $("pill-model").textContent = `${e.tier}: ${e.model}`;
      break;
    case "thought":
      addEvt("evt-thought", `THOUGHT`, e.text, e.tier ?? "");
      break;
    case "tool_call":
      addEvt("evt-toolcall", `⚙ ${e.tool}`, typeof e.args === "string" ? e.args : JSON.stringify(e.args, null, 2), "", true).querySelector("details").open = true;
      break;
    case "tool_result": {
      const cls = e.ok ? "evt-toolok" : "evt-toolerr";
      addEvt(cls, `${e.ok ? "✔" : "✖"} ${e.tool}`, e.text ?? "", e.ok ? "ok" : "error", true).querySelector("details").open = !e.ok;
      break;
    }
    case "brain_write":
      addEvt("evt-brain", "🧠 BRAIN UPDATED", `via ${e.tool}`);
      loadBrain();
      break;
    case "checkpoint":
      addEvt("evt-checkpoint", `⏸ CHECKPOINT ${e.n}`, "nudging the agent: brain_read → brain_write");
      break;
    case "notice":
      addEvt("evt-checkpoint", "NOTICE", e.text);
      break;
    case "run_finished": {
      state.running = false; syncRunButtons();
      const s = e.stats ?? {};
      const tag = `turns=${s.turns ?? 0} tools=${s.toolCalls ?? 0} brain-writes=${s.brainWrites ?? 0} switches=${s.modelSwitches ?? 0} tok=${(s.usage?.prompt ?? 0) + (s.usage?.completion ?? 0)}`;
      if (e.ok) {
        addEvt("evt-final", "■ RUN COMPLETE", `${e.final ?? ""}\n\n— ${tag}${e.brainTouched ? "" : "\n⚠ WARNING: brain was never written this run."}`);
      } else {
        addEvt("evt-error", "■ RUN ENDED", `${e.error ?? ""}\n\n— ${tag}`);
      }
      $("run-stats").textContent = tag;
      loadBrain();
      break;
    }
    case "log": {
      const d = document.createElement("div");
      d.className = e.level === "error" ? "err" : e.level === "warn" ? "warn" : "";
      d.textContent = `${e.ts?.slice(11, 19)} ${e.msg}`;
      $("logs").appendChild(d);
      $("logs").scrollTop = $("logs").scrollHeight;
      break;
    }
    case "mcp_exit":
    case "settings_changed":
      refreshStatus();
      break;
  }
}

/* ---------------- SSE + status ---------------- */
function connectEvents() {
  const es = new EventSource("/api/events");
  es.onmessage = (m) => { try { handleEvent(JSON.parse(m.data)); } catch { /* noop */ } };
  es.onerror = () => { es.close(); setTimeout(connectEvents, 3000); };
}

async function refreshStatus() {
  try {
    const s = await api("/api/status");
    const pm = $("pill-mcp");
    pm.textContent = s.mcp.connected ? `MCP ✔ ${s.mcp.tools} tools` : "MCP ✖ down";
    pm.className = `pill ${s.mcp.connected ? "ok" : "bad"}`;
    const or = s.providers?.openrouter ?? {};
    const pk = $("pill-key");
    pk.textContent = or.keySet ? `KEY ✔ (${or.keySource})` : "KEY ✖ unset";
    pk.className = `pill ${or.keySet ? "ok" : "bad"}`;
    const ps = $("pill-scope");
    ps.textContent = s.scope ? `scope: ${s.scope}` : "scope: UNSET (deny-all)";
    ps.className = `pill ${s.scope ? "ok" : "warn"}`;
    $("mcp-info").textContent = s.mcp.connected
      ? `${s.mcp.tools} tools · loot: ${s.lootDir}`
      : `MCP down${s.mcp.lastError ? `: ${s.mcp.lastError}` : ""} — check Settings → restart`;
    if (s.activeRun) state.running = s.activeRun.state === "running";
    syncRunButtons();
    if (!state.running && s.routing) {
      $("pill-model").textContent = s.routing.policy === "fixed"
        ? `${s.routing.fixedTier}: ${s.tiers[s.routing.fixedTier]?.model ?? ""}`
        : `routing: ${s.routing.policy}`;
    }
  } catch { /* backend starting */ }
}
function syncRunButtons() { $("btn-run").disabled = state.running; $("btn-stop").disabled = !state.running; }
/* ---------------- mission control ---------------- */
async function loadMissions() {
  try {
    const { missions } = await api("/api/missions");
    // TEMPLATE.mission.md is documentation, not a runnable/editable mission —
    // keep it out of both dropdowns (the server already blocks overwrite/delete).
    const usable = missions.filter((m) => m !== "TEMPLATE.mission.md");
    const sel = $("mission-select");
    const prev = sel.value;
    sel.innerHTML = `<option value="">— ad-hoc task —</option>` +
      usable.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join("");
    sel.value = prev;
    const ml = $("mise-load");
    const prevMl = ml.value;
    ml.innerHTML = `<option value="">— new mission —</option>` +
      usable.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join("");
    ml.value = prevMl;
  } catch { /* noop */ }
}

/* ---------------- mission builder tab ---------------- */
function missionFromForm() {
  const lines = (id) => $(id).value.split("\n").map((x) => x.trim()).filter(Boolean);
  return {
    name: $("mise-name").value.trim(),
    objective: $("mise-objective").value.trim(),
    criteria: lines("mise-criteria"),
    targets: lines("mise-targets"),
    excluded: lines("mise-excluded"),
    stealth: $("mise-stealth").value,
    techniques: $("mise-techniques").value.trim(),
    timebox: $("mise-timebox").value.trim(),
    internet: $("mise-internet").value,
    starting: lines("mise-starting"),
    deliverables: lines("mise-deliverables"),
    notes: lines("mise-notes")
  };
}

function missionToForm(m) {
  const setSel = (id, val, dflt) => {
    const sel = $(id);
    if (val && ![...sel.options].some((o) => o.value === val)) sel.add(new Option(val, val)); // preserve odd hand-written values
    sel.value = val || dflt;
  };
  $("mise-name").value = !m.name || /^<name>$/i.test(m.name) ? "" : m.name;
  $("mise-objective").value = m.objective ?? "";
  $("mise-criteria").value = (m.criteria ?? []).join("\n");
  $("mise-targets").value = (m.targets ?? []).join("\n");
  $("mise-excluded").value = (m.excluded ?? []).join("\n");
  setSel("mise-stealth", m.stealth, "quiet");
  $("mise-techniques").value = m.techniques ?? "";
  $("mise-timebox").value = m.timebox ?? "";
  setSel("mise-internet", m.internet, "unknown");
  $("mise-starting").value = (m.starting ?? []).join("\n");
  $("mise-deliverables").value = (m.deliverables ?? []).join("\n");
  $("mise-notes").value = (m.notes ?? []).join("\n");
}

function miseStatus(msg, bad = false) { const el = $("mise-status"); el.textContent = msg; el.style.color = bad ? "var(--red)" : ""; }

async function loadMissionIntoForm(file) {
  if (!file) { missionToForm({}); miseStatus("new mission — fill the form, Save writes brain/missions/<name>.mission.md"); return; }
  try {
    const { content } = await api(`/api/missions/file?name=${encodeURIComponent(file)}`);
    const m = markdownToMission(content, file.replace(/\.mission\.md$/, ""));
    if (!m.name || /^<name>$/i.test(m.name)) m.name = file.replace(/\.mission\.md$/, "");
    missionToForm(m);
    miseStatus(`loaded ${file}`);
  } catch (e) { miseStatus(`load failed: ${e.message}`, true); }
}

async function saveMission() {
  const m = missionFromForm();
  if (!MISE_NAME_RE.test(m.name)) { miseStatus("bad name — [A-Za-z0-9._-] only, no spaces", true); return; }
  const file = `${m.name}.mission.md`;
  try {
    const md = missionToMarkdown(m);
    await api("/api/missions/save", { method: "POST", body: { name: file, content: md } });
    await loadMissions();
    $("mission-select").value = file;
    $("mise-load").value = file;
    $("task-input").value = "";
    miseStatus(`saved ${file} — selected in Mission Control`);
    addEvt("evt-model", "MISSION SAVED", `${file} → brain/missions/ (${md.length}B) and armed for the next run`);
  } catch (e) { miseStatus(`save failed: ${e.message}`, true); }
}

async function deleteMission() {
  const file = $("mise-load").value;
  if (!file) { miseStatus("pick a mission in 'Load existing' first", true); return; }
  if (!confirm(`Delete ${file} from brain/missions/?`)) return;
  try {
    await api("/api/missions/delete", { method: "POST", body: { name: file } });
    await loadMissions();
    loadMissionIntoForm("");
    miseStatus(`deleted ${file}`);
  } catch (e) { miseStatus(`delete failed: ${e.message}`, true); }
}

async function startRun() {
  const missionFile = $("mission-select").value || null;
  const task = $("task-input").value.trim();
  if (!missionFile && !task) { addEvt("evt-error", "NO TASK", "Enter a task or pick a mission file."); return; }
  // Optimistically lock the buttons — run_started arrives over SSE asynchronously,
  // and a fast double-click would otherwise fire a second POST that the server
  // refuses with a confusing "a run is already active" error.
  state.running = true; syncRunButtons();
  // persist routing choice so the backend router uses it
  await api("/api/settings", { method: "PUT", body: { routing: { policy: $("policy-select").value, fixedTier: $("tier-select").value } } }).catch(() => {});
  try {
    await api("/api/run", { method: "POST", body: missionFile ? { missionFile } : { task } });
  } catch (e) {
    state.running = false; syncRunButtons();
    addEvt("evt-error", "RUN REFUSED", e.message);
    refreshStatus(); // ground-truth re-sync (covers "already active" refusals)
  }
}

async function applyMcpEnv() {
  const env = {
    COBRA_ALLOWED_SCOPE: $("scope-input").value.trim(),
    COBRA_ALLOW_INTERNET: $("gate-internet").checked ? "1" : "0",
    COBRA_ENABLE_TUNNELS: $("gate-tunnels").checked ? "1" : "0",
    COBRA_ENABLE_SHELL: $("gate-shell").checked ? "1" : "0",
    COBRA_ENABLE_PROXY: $("gate-proxy").checked ? "1" : "0"
  };
  try {
    await api("/api/settings", { method: "PUT", body: { server: { env } } });
    const r = await api("/api/mcp/restart", { method: "POST" });
    addEvt("evt-model", "MCP RESTARTED", `${r.tools} tools registered`);
    loadTools(); refreshStatus();
  } catch (e) { addEvt("evt-error", "MCP RESTART FAILED", e.message); }
}

async function runDoctor() {
  // CLI `cobra doctor` parity — on-demand preflight (never on the 10s poll).
  addEvt("evt-model", "⚕ DOCTOR", "running preflight…");
  try {
    const d = await api("/api/doctor");
    const lines = [
      `key:    ${d.openrouterKey.set ? `✔ (${d.openrouterKey.source})` : "✖ unset — agent runs will refuse (Settings)"}`,
      `mcp:    ${d.mcp.connected ? `✔ ${d.mcp.tools} tools` : `✖ down${d.mcp.lastError ? `: ${d.mcp.lastError}` : ""}`}`
    ];
    if (d.target) lines.push(`target: ${d.target}`);
    if (d.tor) {
      lines.push(d.tor.error
        ? `tor:    ⚠ ${d.tor.error}`
        : `tor:    gate ${d.tor.gate} · SOCKS ${d.tor.socks} · control ${d.tor.control} — ${d.tor.ready ? "ready for .onion work" : "not tor-ready (playbook: tor-onion)"}`);
    }
    addEvt("evt-model", "⚕ DOCTOR", lines.join("\n"));
    if (d.mcp.connected && d.tor && !d.tor.error)
      $("mcp-info").textContent = `${d.mcp.tools} tools · tor: gate ${d.tor.gate} · SOCKS ${d.tor.socks} · control ${d.tor.control}`;
  } catch (e) { addEvt("evt-error", "DOCTOR FAILED", e.message); }
}

/* ---------------- right tabs ---------------- */
function initTabs() {
  document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((x) => x.classList.remove("active"));
    document.querySelectorAll(".tabpane").forEach((x) => x.classList.remove("active"));
    t.classList.add("active");
    $(`tab-${t.dataset.tab}`).classList.add("active");
    if (t.dataset.tab === "brain") loadBrain();
    if (t.dataset.tab === "loot") loadLoot("");
    if (t.dataset.tab === "tools") loadTools();
  }));
}

let brainEditing = false;
async function loadBrain() {
  if (brainEditing) return; // never clobber an in-progress operator edit (e.g. on brain_write events)
  try { const b = await api("/api/brain"); $("brain-view").textContent = b.content; }
  catch (e) { $("brain-view").textContent = `error: ${e.message}`; }
}
function setBrainEdit(on) {
  brainEditing = on;
  $("brain-view").classList.toggle("hidden", on);
  $("brain-edit").classList.toggle("hidden", !on);
  $("brain-hint").classList.toggle("hidden", !on);
  $("btn-brain-edit").classList.toggle("hidden", on);
  $("btn-brain-save").classList.toggle("hidden", !on);
  $("btn-brain-cancel").classList.toggle("hidden", !on);
}
async function openBrainEdit() {
  try {
    const b = await api("/api/brain");
    $("brain-edit").value = b.content;
    setBrainEdit(true);
  } catch (e) { alert(`brain load failed: ${e.message}`); }
}
async function saveBrainEdit() {
  try {
    await api("/api/brain", { method: "PUT", body: { content: $("brain-edit").value } });
    setBrainEdit(false);
    loadBrain();
    addEvt("evt-brain", "🧠 BRAIN SAVED", "updated via console editor");
  } catch (e) { alert(`brain save failed: ${e.message}`); }
}

async function loadLoot(rel) {
  try {
    const { entries, path } = await api(`/api/loot?path=${encodeURIComponent(rel)}`);
    $("loot-path").textContent = `/${path || ""}`;
    $("loot-view").textContent = ""; // clear stale file content when browsing directories
    const ul = $("loot-list");
    ul.innerHTML = "";
    if (path) {
      const up = document.createElement("li");
      up.textContent = "📁 ..";
      up.onclick = () => loadLoot(path.split("/").slice(0, -1).join("/"));
      ul.appendChild(up);
    }
    for (const e of entries) {
      const li = document.createElement("li");
      li.textContent = e.dir ? `📁 ${e.name}` : `📄 ${e.name} (${e.size}B)`;
      const child = path ? `${path}/${e.name}` : e.name;
      li.onclick = () => (e.dir ? loadLoot(child) : loadLootFile(child));
      ul.appendChild(li);
    }
  } catch (e) { $("loot-view").textContent = `error: ${e.message}`; }
}
async function loadLootFile(rel) {
  try {
    const f = await api(`/api/loot/file?path=${encodeURIComponent(rel)}`);
    $("loot-view").textContent = (f.truncated ? "[truncated at 512KB]\n" : "") + f.content;
  } catch (e) { $("loot-view").textContent = `error: ${e.message}`; }
}

async function loadTools() {
  try {
    const { tools } = await api("/api/tools");
    state.tools = tools;
    renderToolList(tools);
  } catch { /* mcp down */ }
}
function renderToolList(tools) {
  const q = $("tool-filter").value.toLowerCase();
  const ul = $("tool-list");
  ul.innerHTML = "";
  for (const t of tools.filter((t) => !q || t.name.toLowerCase().includes(q))) {
    const li = document.createElement("li");
    li.textContent = t.name;
    li.title = t.description ?? "";
    li.onclick = () => openPlayground(t);
    ul.appendChild(li);
  }
}
function openPlayground(t) {
  $("playground").classList.remove("hidden");
  $("pg-name").textContent = t.name;
  $("pg-desc").textContent = t.description ?? "";
  const props = t.inputSchema?.properties ?? {};
  const skeleton = Object.fromEntries(Object.entries(props).slice(0, 3).map(([k, v]) => [k, v.type === "boolean" ? true : `<${v.type ?? "value"}>`]));
  $("pg-args").value = Object.keys(props).length ? JSON.stringify(skeleton, null, 2) : "{}";
  $("pg-result").textContent = "";
}
async function callPlayground() {
  let args = {};
  try { args = JSON.parse($("pg-args").value || "{}"); }
  catch (e) { $("pg-result").textContent = `bad JSON: ${e.message}`; return; }
  $("pg-result").textContent = "calling…";
  try {
    const r = await api("/api/tools/call", { method: "POST", body: { name: $("pg-name").textContent, arguments: args } });
    $("pg-result").textContent = (r.ok ? "" : "[ERROR] ") + r.text;
    if ($("pg-name").textContent.startsWith("brain_")) loadBrain();
  } catch (e) { $("pg-result").textContent = `error: ${e.message}`; }
}
/* ---------------- settings modal ---------------- */
async function openSettings() {
  state.settings = await api("/api/settings");
  const cfg = state.settings;

  $("providers-form").innerHTML = "";
  for (const [id, p] of Object.entries(cfg.providers)) {
    const row = document.createElement("div");
    row.className = "prov-row";
    row.innerHTML = `
      <div class="muted small">${esc(p.label ?? id)}</div>
      <div class="row"><input data-prov="${id}" data-f="baseUrl" value="${esc(p.baseUrl ?? "")}" placeholder="https://…/v1"></div>
      <div class="row">
        <input data-prov="${id}" data-f="apiKey" type="password" placeholder="${p.apiKeySet ? `saved ${esc(p.apiKeyHint)} (leave blank to keep)` : "API key (optional for local)"}">
        <span class="key-status ${p.apiKeySet ? "set" : ""}">${p.apiKeySet ? `✔ ${esc(p.apiKeySource)}` : "✖ unset"}</span>
      </div>`;
    $("providers-form").appendChild(row);
  }

  $("tiers-form").innerHTML = "";
  for (const [tierId, t] of Object.entries(cfg.tiers)) {
    const row = document.createElement("div");
    row.className = "tier-row";
    const provOpts = Object.keys(cfg.providers)
      .map((pid) => `<option value="${pid}" ${t.provider === pid ? "selected" : ""}>${pid}</option>`).join("");
    row.innerHTML = `
      <div class="row">
        <span class="key-status set" style="min-width:52px">${tierId}</span>
        <select data-tier="${tierId}" data-f="provider">${provOpts}</select>
        <input data-tier="${tierId}" data-f="model" value="${esc(t.model)}" placeholder="model id">
        <button class="ghost small-btn" data-fetch-models="${tierId}" title="fetch model list from provider">⇅</button>
      </div>
      <div class="row"><select class="hidden" data-tier="${tierId}" data-f="modelList"></select></div>`;
    $("tiers-form").appendChild(row);
  }
  document.querySelectorAll("[data-fetch-models]").forEach((b) => b.addEventListener("click", async () => {
    const tierId = b.dataset.fetchModels;
    const provider = document.querySelector(`[data-tier="${tierId}"][data-f="provider"]`).value;
    b.textContent = "…";
    try {
      if (!state.modelsCache[provider]) state.modelsCache[provider] = (await api(`/api/models?provider=${provider}`)).models;
      const dl = document.querySelector(`[data-tier="${tierId}"][data-f="modelList"]`);
      dl.classList.remove("hidden");
      dl.innerHTML = state.modelsCache[provider].map((m) => `<option value="${esc(m.id)}">${esc(m.id)}</option>`).join("");
      dl.onchange = () => { document.querySelector(`[data-tier="${tierId}"][data-f="model"]`).value = dl.value; };
    } catch (e) { alert(`model fetch failed: ${e.message}`); }
    b.textContent = "⇅";
  }));

  $("cfg-maxturns").value = cfg.agent.maxTurns;
  $("cfg-temperature").value = cfg.agent.temperature;
  $("cfg-maxtokens").value = cfg.agent.maxTokens;
  const cham = cfg.chameleon ?? {};
  $("cfg-cham-headers").checked = cham.headers !== false;
  $("cfg-cham-veil").checked = cham.veil !== false;
  $("cfg-cham-name").textContent = cham.codename ?? "—";
  $("settings-modal").classList.remove("hidden");
}

async function saveSettings() {
  // Blank/invalid numbers fall back instead of silently becoming 0 — Number("")
  // is 0, which previously turned an untouched temperature field into temp=0.
  const numOr = (id, fallback) => {
    const raw = $(id).value.trim();
    if (raw === "") return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? n : fallback;
  };
  const body = { providers: {}, tiers: {}, agent: {
    maxTurns: numOr("cfg-maxturns", 40),
    temperature: numOr("cfg-temperature", state.settings?.agent?.temperature ?? 0.2),
    maxTokens: numOr("cfg-maxtokens", 16384)
  }, chameleon: {
    headers: $("cfg-cham-headers").checked,
    veil: $("cfg-cham-veil").checked
  } };
  document.querySelectorAll("[data-prov]").forEach((i) => {
    body.providers[i.dataset.prov] ??= {};
    if (i.dataset.f === "apiKey" && !i.value) return; // blank = keep existing
    body.providers[i.dataset.prov][i.dataset.f] = i.value;
  });
  document.querySelectorAll("[data-tier][data-f='provider'], [data-tier][data-f='model']").forEach((i) => {
    body.tiers[i.dataset.tier] ??= {};
    body.tiers[i.dataset.tier][i.dataset.f] = i.value;
  });
  try {
    await api("/api/settings", { method: "PUT", body });
    $("settings-modal").classList.add("hidden");
    refreshStatus();
    addEvt("evt-model", "SETTINGS SAVED", "config written to ~/.config/skylord/config.json (0600)");
  } catch (e) { alert(`save failed: ${e.message}`); }
}

/* ---------------- init ---------------- */
function init() {
  connectEvents();
  initTabs();
  loadMissions();
  loadTools();
  loadBrain();
  refreshStatus();
  setInterval(refreshStatus, 10000);

  $("btn-run").addEventListener("click", startRun);
  $("btn-stop").addEventListener("click", async () => {
    // The abort only lands at the next turn boundary (an LLM call can take a
    // while) — acknowledge the click so Stop doesn't look dead. Button state
    // itself flips when the real run_finished event arrives.
    try {
      await api("/api/run/stop", { method: "POST" });
      addEvt("evt-checkpoint", "■ STOP REQUESTED", "abort lands at the next turn boundary — waiting for the agent loop…");
    } catch (e) { addEvt("evt-error", "STOP FAILED", e.message); }
  });
  $("btn-mcp-restart").addEventListener("click", applyMcpEnv);
  $("btn-doctor").addEventListener("click", runDoctor);
  $("btn-settings").addEventListener("click", openSettings);
  $("btn-save-settings").addEventListener("click", saveSettings);
  $("btn-close-settings").addEventListener("click", () => $("settings-modal").classList.add("hidden"));
  $("btn-brain-refresh").addEventListener("click", loadBrain);
  $("btn-brain-edit").addEventListener("click", openBrainEdit);
  $("btn-brain-save").addEventListener("click", saveBrainEdit);
  $("btn-brain-cancel").addEventListener("click", () => { setBrainEdit(false); loadBrain(); });
  $("mise-load").addEventListener("change", () => loadMissionIntoForm($("mise-load").value));
  $("btn-mise-new").addEventListener("click", () => { $("mise-load").value = ""; loadMissionIntoForm(""); });
  $("btn-mise-save").addEventListener("click", saveMission);
  $("btn-mise-del").addEventListener("click", deleteMission);
  $("tool-filter").addEventListener("input", () => renderToolList(state.tools));
  $("pg-run").addEventListener("click", callPlayground);
  $("mission-select").addEventListener("change", () => { if ($("mission-select").value) $("task-input").value = ""; });

  // reflect current scope/gates from settings
  api("/api/settings").then((cfg) => {
    const env = cfg.server.env;
    $("scope-input").value = env.COBRA_ALLOWED_SCOPE ?? "";
    $("gate-internet").checked = env.COBRA_ALLOW_INTERNET === "1";
    $("gate-tunnels").checked = env.COBRA_ENABLE_TUNNELS === "1";
    $("gate-shell").checked = env.COBRA_ENABLE_SHELL === "1";
    $("gate-proxy").checked = env.COBRA_ENABLE_PROXY === "1";
    $("policy-select").value = cfg.routing.policy;
    $("tier-select").value = cfg.routing.fixedTier;
  }).catch(() => {});
}
document.addEventListener("DOMContentLoaded", init);
