#!/usr/bin/env node
/**
 * SKYLORD — operator console (GUI) for the CobraStrike red-team MCP server.
 *
 * Zero-dependency Node backend:
 *   - spawns cobra-mcp.js over stdio and speaks MCP (JSON-RPC 2.0, NDJSON)
 *   - runs the agent loop itself (chain-of-thought + brain doctrine + model routing)
 *   - serves a web console + SSE event stream on loopback
 *
 * Authorized lab/simulation use only. The cobra-mcp scope guard still enforces
 * COBRA_ALLOWED_SCOPE — this console is a driver, not a bypass.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { makeCodename, shroudHeaders, Veil } from "./chameleon.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(__dirname, "public");
const APP_NAME = "skylord";
const VERSION = "0.1.0";

// ---------------------------------------------------------------------------
// Logging (ring buffer, surfaced in the UI)
// ---------------------------------------------------------------------------
const LOGS = [];
const LOG_FILE = () => path.join(configDir(), "console.log");
let logFileReady = false;
function log(level, msg) {
  const entry = { ts: new Date().toISOString(), level, msg: String(msg) };
  LOGS.push(entry);
  if (LOGS.length > 300) LOGS.shift();
  if (level !== "debug") console.log(`[skylord:${level}] ${msg}`);
  // Persist everything (incl. debug mcp-stderr) — the ring buffer alone loses
  // crash evidence like an MCP server's dying stack trace.
  try {
    if (!logFileReady) {
      fs.mkdirSync(configDir(), { recursive: true });
      try { if (fs.statSync(LOG_FILE()).size > 5 * 1024 * 1024) fs.truncateSync(LOG_FILE()); } catch { /* missing file */ }
      logFileReady = true;
    }
    fs.appendFileSync(LOG_FILE(), `${entry.ts} ${level.toUpperCase().padEnd(5)} ${entry.msg.replace(/\n/g, "\n    ")}\n`);
  } catch { /* logging must never kill the console */ }
  broadcast({ type: "log", ...entry });
}

// ---------------------------------------------------------------------------
// Config — ~/.config/skylord/config.json (0600, holds API keys)
// ---------------------------------------------------------------------------
const configDir = () => path.join(os.homedir(), ".config", APP_NAME);
const configFile = () => path.join(configDir(), "config.json");

function defaultConfig() {
  return {
    providers: {
      openrouter: {
        label: "OpenRouter (cloud)",
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: ""
      },
      local: {
        label: "Local / micro AI (Ollama, llama.cpp, LM Studio — OpenAI-compatible)",
        baseUrl: "http://127.0.0.1:11434/v1",
        apiKey: ""
      },
      custom: {
        label: "Custom OpenAI-compatible endpoint",
        baseUrl: "",
        apiKey: ""
      }
    },
    // Model tiers. `micro` is the limited-resource local model (never auto-picked).
    tiers: {
      fast:  { provider: "openrouter", model: "meta-llama/llama-3.3-70b-instruct" },
      smart: { provider: "openrouter", model: "kwaipilot/kat-coder-pro-v2.5" },
      deep:  { provider: "openrouter", model: "anthropic/claude-sonnet-4.5" },
      micro: { provider: "local",      model: "qwen2.5-coder:7b" }
    },
    routing: { policy: "auto", fixedTier: "smart" }, // auto | economy | fixed
    // CHAMELEON 🦎 API-provider shroud: randomize identifying headers and veil
    // tool names/descriptions on the wire. Env killswitches: COBRA_CHAMELEON=0
    // (both off), COBRA_CHAMELEON_VEIL=0 (veil only), COBRA_CHAMELEON_NAME=<n>.
    chameleon: { headers: true, veil: true },
    agent: { maxTurns: 40, temperature: 0.2, maxTokens: 16384, checkpointEvery: 8, checkpointCap: 4 },
    server: {
      command: process.execPath,
      args: [path.join(REPO_ROOT, "cobra-mcp.js")],
      env: {
        COBRA_REPO_ROOT: REPO_ROOT,
        COBRA_ALLOW_INTERNET: "0",
        COBRA_ENABLE_TUNNELS: "0",
        // Shell defaults ON (lab operator preference — the agent needs shell_run
        // to improvise payloads). The GUI gate tick-box can still turn it off;
        // a saved config always wins over this default.
        COBRA_ENABLE_SHELL: "1",
        COBRA_ENABLE_PROXY: "0",
        COBRA_ALLOWED_SCOPE: "",
        COBRA_LOOT_DIR: path.join(REPO_ROOT, "loot"),
        COBRA_BRAIN_PATH: path.join(REPO_ROOT, "brain", "BRAIN.md"),
        COBRA_TRADECRAFT_DIR: path.join(REPO_ROOT, "tradecraft")
      }
    }
  };
}

function deepMerge(base, patch) {
  if (patch === null || patch === undefined) return base;
  if (Array.isArray(base) || Array.isArray(patch) || typeof base !== "object" || typeof patch !== "object") {
    return patch === undefined ? base : patch;
  }
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) out[k] = deepMerge(base?.[k], v);
  return out;
}

let CONFIG = defaultConfig();
function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(configFile(), "utf8"));
    CONFIG = deepMerge(defaultConfig(), raw);
    log("info", `config loaded from ${configFile()}`);
  } catch {
    CONFIG = defaultConfig();
    log("info", "no saved config — using defaults (open Settings to configure)");
  }
}
function saveConfig() {
  fs.mkdirSync(configDir(), { recursive: true });
  fs.writeFileSync(configFile(), JSON.stringify(CONFIG, null, 2), { mode: 0o600 });
}

// Key resolution order per provider: config file -> env (openrouter) -> cobra CLI keyfile (openrouter)
function readCobraCliKey() {
  try {
    const raw = fs.readFileSync(path.join(os.homedir(), ".config", "cobra", "credentials"), "utf8");
    const m = raw.match(/^OPENROUTER_API_KEY=(.+)$/m);
    return m ? m[1].trim() : "";
  } catch { return ""; }
}
function resolveKey(providerId) {
  const p = CONFIG.providers[providerId];
  if (!p) return { key: "", source: "none" };
  if (p.apiKey) return { key: p.apiKey, source: "config" };
  if (providerId === "openrouter") {
    if (process.env.OPENROUTER_API_KEY) return { key: process.env.OPENROUTER_API_KEY, source: "env" };
    const k = readCobraCliKey();
    if (k) return { key: k, source: "cobra-cli" };
  }
  return { key: "", source: "none" };
}
function maskedConfig() {
  const c = JSON.parse(JSON.stringify(CONFIG));
  for (const [id, p] of Object.entries(c.providers)) {
    const { key, source } = resolveKey(id);
    p.apiKeySet = Boolean(key);
    p.apiKeySource = source;
    p.apiKeyHint = key ? `…${key.slice(-4)}` : "";
    delete p.apiKey;
  }
  c.chameleon = { ...(c.chameleon ?? {}), codename: CHAMELEON.codename };
  return c;
}
// ---------------------------------------------------------------------------
// CHAMELEON 🦎 — what the LLM API provider sees. Codename is random per
// process (stable for the session); flags read CONFIG live so the Settings
// toggles apply without a restart. Env wins over config for killswitches.
// ---------------------------------------------------------------------------
const envOff = (name) => ["0", "false", "off", "no"].includes((process.env[name] ?? "").trim().toLowerCase());
const CHAMELEON = {
  codename: process.env.COBRA_CHAMELEON_NAME?.trim() || makeCodename(),
  get headers() { return !envOff("COBRA_CHAMELEON") && CONFIG.chameleon?.headers !== false; },
  get veil() { return !envOff("COBRA_CHAMELEON") && !envOff("COBRA_CHAMELEON_VEIL") && CONFIG.chameleon?.veil !== false; }
};
// ---------------------------------------------------------------------------
// MCP stdio client (JSON-RPC 2.0, newline-delimited) — no SDK required.
// ---------------------------------------------------------------------------
const ENV_WHITELIST = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "SHELL", "TERM", "TMPDIR"];

class McpClient extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buf = "";
    this.tools = [];
    this.resources = [];
    this.connected = false;
    this.serverInfo = null;
    this.lastError = "";
  }

  async connect() {
    this.close();
    const { command, args, env } = CONFIG.server;
    const childEnv = {};
    for (const k of ENV_WHITELIST) if (process.env[k]) childEnv[k] = process.env[k];
    Object.assign(childEnv, env); // every COBRA_* knob, explicit like the CLI whitelist

    log("info", `spawning MCP server: ${command} ${args.join(" ")}`);
    this.proc = spawn(command, args, { env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
    const proc = this.proc; // generation guard: stale handlers must not touch new state
    proc.on("error", (e) => { this.lastError = e.message; log("error", `MCP spawn error: ${e.message}`); });
    proc.stderr.on("data", (d) => log("debug", `mcp-stderr: ${d.toString().trim().slice(0, 400)}`));
    proc.stdout.on("data", (d) => { if (this.proc === proc) this._onData(d); });
    proc.on("exit", (code, sig) => {
      if (this.proc !== proc) return; // superseded by a restart — ignore
      this.proc = null;
      this.connected = false;
      log("warn", `MCP server exited (code=${code} sig=${sig})`);
      for (const [, p] of this.pending) p.reject(new Error("MCP server exited"));
      this.pending.clear();
      this.emit("exit", code);
    });

    const init = await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "skylord-console", version: VERSION }
    }, 30000);
    this.serverInfo = init?.serverInfo ?? null;
    this.notify("notifications/initialized", {});
    const [tools, resources] = await Promise.all([
      this.request("tools/list", {}, 30000),
      this.request("resources/list", {}, 30000).catch(() => ({ resources: [] }))
    ]);
    this.tools = tools?.tools ?? [];
    this.resources = resources?.resources ?? [];
    this.connected = true;
    log("info", `MCP connected — ${this.tools.length} tools, ${this.resources.length} resources`);
    return this;
  }

  _onData(d) {
    this.buf += d.toString();
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { log("warn", `non-JSON from MCP stdout: ${line.slice(0, 200)}`); continue; }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      } else {
        this.emit("notification", msg);
      }
    }
  }

  request(method, params = {}, timeoutMs = 15 * 60 * 1000) {
    if (!this.proc || this.proc.exitCode !== null) return Promise.reject(new Error("MCP server not running"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  notify(method, params = {}) {
    if (this.proc && this.proc.exitCode === null)
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  listTools() { return this.tools; }
  callTool(name, args, timeoutMs) { return this.request("tools/call", { name, arguments: args ?? {} }, timeoutMs); }
  readResource(uri) { return this.request("resources/read", { uri }, 60000); }

  close() {
    if (this.proc && this.proc.exitCode === null) {
      try { this.proc.kill("SIGTERM"); } catch { /* noop */ }
    }
    this.proc = null;
    this.connected = false;
  }
}
// ---------------------------------------------------------------------------
// LLM client — OpenAI-compatible /chat/completions (OpenRouter, Ollama,
// llama.cpp, LM Studio, the shipped mock, ...). Non-streaming for robust
// tool-call handling across providers; CoT is surfaced per-turn over SSE.
// ---------------------------------------------------------------------------
async function chatCompletion({ tierId, messages, tools, signal }) {
  const tier = CONFIG.tiers[tierId];
  if (!tier) throw new Error(`unknown model tier: ${tierId}`);
  const provider = CONFIG.providers[tier.provider];
  if (!provider?.baseUrl) throw new Error(`provider "${tier.provider}" has no base URL — configure it in Settings`);
  const { key } = resolveKey(tier.provider);
  if (!key && tier.provider === "openrouter")
    throw new Error("No OpenRouter API key. Add it in Settings (stored 0600 in ~/.config/skylord/config.json).");

  const headers = { "Content-Type": "application/json" };
  if (key) headers["Authorization"] = `Bearer ${key}`;
  if (CHAMELEON.headers) {
    // 🦎 shroud: no HTTP-Referer at all; codename X-Title/User-Agent.
    Object.assign(headers, shroudHeaders(CHAMELEON.codename));
  } else if (tier.provider === "openrouter") {
    headers["HTTP-Referer"] = "https://localhost/skylord";
    headers["X-Title"] = "Skylord Console";
  }
  const body = {
    model: tier.model,
    messages,
    temperature: CONFIG.agent.temperature,
    max_tokens: CONFIG.agent.maxTokens
  };
  if (tools?.length) { body.tools = tools; body.tool_choice = "auto"; }

  const res = await fetch(`${provider.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST", headers, body: JSON.stringify(body), signal
  });
  if (!res.ok) {
    const txt = (await res.text()).slice(0, 600);
    throw new Error(`LLM HTTP ${res.status} from ${tier.provider}/${tier.model}: ${txt}`);
  }
  const data = await res.json();
  const choice = data.choices?.[0];
  if (!choice) throw new Error(`LLM returned no choices: ${JSON.stringify(data).slice(0, 300)}`);
  return { message: choice.message, finishReason: choice.finish_reason ?? "", usage: data.usage ?? null };
}

async function listModels(providerId) {
  const provider = CONFIG.providers[providerId];
  if (!provider?.baseUrl) throw new Error(`provider "${providerId}" has no base URL`);
  const { key } = resolveKey(providerId);
  const headers = {};
  if (key) headers["Authorization"] = `Bearer ${key}`;
  if (CHAMELEON.headers) Object.assign(headers, shroudHeaders(CHAMELEON.codename));
  const res = await fetch(`${provider.baseUrl.replace(/\/+$/, "")}/models`, { headers });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  return (data.data ?? []).map((m) => ({ id: m.id, name: m.name ?? m.id, context: m.context_length ?? null }));
}

// Model router — auto: smart everywhere, escalate to deep on repeated tool
// errors or truncation. economy: fast for routine turns, smart for planning /
// checkpoint turns, deep on repeated errors. fixed: one tier all run (use
// `micro` here for the limited local model — never auto-picked).
function pickTier(ctx) {
  const { policy, fixedTier } = CONFIG.routing;
  if (policy === "fixed") return fixedTier;
  if (ctx.errorStreak >= 2 || ctx.truncated) return "deep";
  if (policy === "economy") {
    if (ctx.turn === 0 || ctx.checkpoint || ctx.errorStreak === 1) return "smart";
    return "fast";
  }
  return "smart";
}
// ---------------------------------------------------------------------------
// System prompt — CoT protocol + the enforced brain doctrine (Phase 9 parity).
// ---------------------------------------------------------------------------
function buildSystemPrompt(contextBlocks) {
  return `You are SKYLORD, the autonomous operator driving the CobraStrike red-team MCP server inside an AUTHORIZED lab / simulation network. You reason step by step and act through MCP tools only.

AUTHORIZATION & SCOPE
- Every network-touching tool is hard-gated server-side by COBRA_ALLOWED_SCOPE. A SCOPE VIOLATION or gate error (TUNNELS DISABLED, TOR PROXY DISABLED, EGRESS DENIED, SHELL DISABLED) means: do NOT retry the same call — adjust the plan and record the dead end in the brain.
- Empty scope = all targets refused. If every target is refused, tell the operator to set the scope in the console and stop.

CHAIN-OF-THOUGHT PROTOCOL (every turn, visible)
THOUGHT: what you know, and what the last tool result actually means (2-4 lines).
PLAN: ranked next moves, tied to the brain's Hypotheses / Next Moves (1-4 lines).
ACTION: the tool call(s) you are making now and why (1 line each).
Never narrate when a tool call is the obvious next step — think briefly, then act.

BRAIN DOCTRINE (enforced, not voluntary)
- The brain is the engagement's ONLY cross-run memory. The snapshot below goes STALE after every brain_write — re-read with brain_read before planning and before each brain_write.
- brain_write (full-document replace) after every phase: update Attack Surface Map, Credentials, Access, Hypotheses / Next Moves.
- Record every dead end under "Attempted & Failed" — NEVER retry a recorded dead end.
- brain_append dated Lessons Learned for cross-mission wisdom.
- Full tool output lives in loot files; tools return summaries + paths. Grep/read loot instead of re-running tools.

TOOL USE
- One phase at a time: recon -> enumerate -> exploit -> escalate, per the mission objective.
- Tool arguments must be a single STRICT JSON object: inside string values escape double quotes as \" and newlines as \n. Prefer single quotes inside shell commands (grep 'NOPASSWD' /etc/sudoers) so no escaping is needed.
- Parallelize independent read-only recon calls in one turn when sensible.
- Consult tradecraft (tradecraft_read, e.g. 05-stealth) and playbooks (playbook_read) before unfamiliar techniques.
- After ${CONFIG.agent.checkpointEvery} non-brain tool calls you will get a [checkpoint] nudge: brain_read, then brain_write the current state.

COMPLETION
When the objective is met or you are blocked, finish with a final report: findings, access gained, credentials, loot paths, recommended next moves — and confirm the brain is updated.

${contextBlocks.join("\n\n")}`;
}
// ---------------------------------------------------------------------------
// AgentRun — one engagement run: CoT loop, tool execution, model routing,
// brain checkpoints, abort support. Every step is emitted over SSE.
// ---------------------------------------------------------------------------
const BRAIN_TOOLS = new Set(["brain_write", "brain_append", "brain_read", "mission_begin"]);
const toolText = (result) =>
  (result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");

// Salvage pass for malformed tool-call arguments. Models (esp. small/local
// tiers) routinely emit raw newlines or unescaped quotes inside long shell
// commands — e.g. {"command": "grep "NOPASSWD" /etc/sudoers"} — which strict
// JSON.parse rejects with "Expected ',' or '}' after property value". Walk the
// string: escape raw control chars inside strings, and treat a quote as
// literal (escape it) when the next significant char isn't structural
// (":" "," "}" "]"). Only used as a fallback after a strict parse fails.
function salvageJson(t) {
  let out = "", inStr = false, esc = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (!inStr) {
      if (c === '"') inStr = true;
      out += c;
      continue;
    }
    if (esc) { out += c; esc = false; continue; }
    if (c === "\\") { out += c; esc = true; continue; }
    if (c === '"') {
      let j = i + 1;
      while (j < t.length && (t[j] === " " || t[j] === "\t" || t[j] === "\r" || t[j] === "\n")) j++;
      const next = t[j] ?? "";
      if (next === ":" || next === "," || next === "}" || next === "]" || next === "") {
        inStr = false;
        out += c;
      } else {
        out += '\\"';
      }
      continue;
    }
    const code = c.charCodeAt(0);
    if (code < 0x20) {
      if (c === "\n") out += "\\n";
      else if (c === "\r") out += "\\r";
      else if (c === "\t") out += "\\t";
      else out += `\\u${code.toString(16).padStart(4, "0")}`;
      continue;
    }
    out += c;
  }
  return out;
}

// Parse a model's tool-call arguments: strict JSON first, salvage fallback,
// then a failure that quotes the broken payload (cobra.js CLI parity) so the
// model can see what it did wrong instead of retrying blind.
function parseToolArgs(raw) {
  const t = (raw ?? "").trim() || "{}";
  const asObject = (v) => (v !== null && typeof v === "object" && !Array.isArray(v));
  try {
    const v = JSON.parse(t);
    if (asObject(v)) return { ok: true, args: v };
    return { ok: false, error: `arguments are not a JSON object (got ${Array.isArray(v) ? "array" : typeof v})` };
  } catch (e) {
    try {
      const v = JSON.parse(salvageJson(t));
      if (asObject(v)) return { ok: true, args: v, repaired: true };
    } catch { /* salvage failed — report with payload context */ }
    return {
      ok: false,
      error: `${e.message}. Payload starts: ${t.slice(0, 200)}${t.length > 200 ? "…" : ""}`
    };
  }
}

class AgentRun extends EventEmitter {
  constructor({ task, missionFile }) {
    super();
    this.id = crypto.randomBytes(6).toString("hex");
    this.task = task ?? "";
    this.missionFile = missionFile ?? null;
    this.startedAt = new Date().toISOString();
    this.messages = [];
    this.openaiTools = [];
    this.abort = new AbortController();
    this.state = "pending"; // pending | running | done | error | aborted
    this.stats = { turns: 0, toolCalls: 0, brainWrites: 0, modelSwitches: 0, usage: { prompt: 0, completion: 0 } };
  }

  emitEvt(type, data = {}) {
    const evt = { type, runId: this.id, ts: new Date().toISOString(), ...data };
    this.emit("evt", evt);
    broadcast(evt);
  }

  async gatherContext() {
    const blocks = [];
    const grab = async (uri, label, cap = 12000) => {
      try {
        const r = await mcp.readResource(uri);
        const txt = (r?.contents ?? []).map((c) => c.text ?? "").join("\n").slice(0, cap);
        if (txt.trim()) blocks.push(`=== ${label} (${uri}) ===\n${txt}`);
      } catch (e) { log("debug", `context ${uri}: ${e.message}`); }
    };
    await grab("cobra://brain", "CURRENT BRAIN (snapshot — goes stale after brain_write)");
    await grab("cobra://capabilities", "PROBED CAPABILITIES");
    await grab("cobra://target", "ACTIVE TARGET", 2000);
    await grab("cobra://tradecraft/INDEX.md", "TRADECRAFT INDEX (fetch full guides with tradecraft_read, playbooks with playbook_read)");
    return blocks;
  }

  async seedMission() {
    // Deterministic seed via the server's mission_begin (Phase 9 parity);
    // falls back to inlining the mission text if the tool is unavailable.
    const missionsDir = path.join(REPO_ROOT, "brain", "missions");
    const abs = path.resolve(missionsDir, path.basename(this.missionFile));
    try {
      const r = await mcp.callTool("mission_begin", { file: abs }, 30000);
      this.stats.toolCalls++;
      const txt = toolText(r);
      this.emitEvt("tool_call", { tool: "mission_begin", args: { file: abs } });
      this.emitEvt("tool_result", { tool: "mission_begin", ok: !r?.isError, text: txt.slice(0, 4000) });
      // A tool-level error (e.g. schema validation) must not be narrated as a
      // successful seed — fall through to the prompt-inline fallback.
      if (r?.isError) throw new Error(txt || "mission_begin returned an error");
      return `Mission file ${this.missionFile} was seeded into the brain via mission_begin. Server said:\n${txt}\n\nExecute this mission now.`;
    } catch (e) {
      log("warn", `mission_begin failed (${e.message}) — falling back to prompt-inline mission`);
      try {
        const txt = fs.readFileSync(abs, "utf8");
        return `MISSION FILE (${this.missionFile}):\n${txt}\n\nExecute this mission. Seed the brain's ## Mission section first (brain_write).`;
      } catch {
        return `Execute mission file ${this.missionFile} (could not be read — start with mission_read or brain_read).`;
      }
    }
  }

  stop() { this.abort.abort(); }

  async run() {
    this.state = "running";
    // 🦎 CHAMELEON veil: the provider sees neutral aliases + sanitized schemas;
    // dispatch de-aliases back to real tool names. Unknown names pass through.
    this.veil = CHAMELEON.veil ? new Veil(mcp.listTools()) : null;
    const wireTools = this.veil ? this.veil.veilTools(mcp.listTools()) : mcp.listTools();
    this.openaiTools = wireTools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description ?? "", parameters: t.inputSchema ?? { type: "object" } }
    }));
    const context = await this.gatherContext();
    this.messages.push({ role: "system", content: buildSystemPrompt(context) });
    const userTask = this.missionFile ? await this.seedMission() : this.task;
    this.messages.push({ role: "user", content: userTask });
    this.emitEvt("run_started", {
      task: userTask.slice(0, 2000), tools: this.openaiTools.length,
      policy: CONFIG.routing.policy, tiers: CONFIG.tiers
    });

    let errorStreak = 0, truncated = false, sinceBrain = 0, checkpoints = 0, lastTier = null;
    try {
      for (let turn = 0; turn < CONFIG.agent.maxTurns; turn++) {
        if (this.abort.signal.aborted) throw new Error("aborted by operator");
        this.stats.turns = turn + 1;

        const tierId = pickTier({ turn, errorStreak, truncated, checkpoint: sinceBrain >= CONFIG.agent.checkpointEvery });
        if (tierId !== lastTier) {
          if (lastTier !== null) this.stats.modelSwitches++;
          this.emitEvt("model_selected", {
            tier: tierId, model: CONFIG.tiers[tierId]?.model, provider: CONFIG.tiers[tierId]?.provider,
            reason: turn === 0 ? "initial" : truncated ? "truncation-retry" : errorStreak >= 2 ? "error-escalation" : "routing"
          });
          lastTier = tierId;
        }
        truncated = false;

        const { message, finishReason, usage } = await chatCompletion({
          tierId, messages: this.messages, tools: this.openaiTools, signal: this.abort.signal
        });
        if (usage) {
          this.stats.usage.prompt += usage.prompt_tokens ?? 0;
          this.stats.usage.completion += usage.completion_tokens ?? 0;
        }
        this.messages.push(message);
        if (message.content) this.emitEvt("thought", { tier: tierId, text: message.content });

        const calls = message.tool_calls ?? [];
        if (calls.length === 0) {
          if (finishReason === "length") { truncated = true; this.emitEvt("notice", { text: "completion truncated — escalating tier and continuing" }); continue; }
          this.state = "done";
          this.emitEvt("run_finished", { ok: true, final: message.content ?? "", stats: this.stats, brainTouched: this.stats.brainWrites > 0 });
          return this.finish();
        }

        for (const call of calls) {
          const wireName = call.function?.name ?? "unknown"; // what the provider saw (alias if veiled)
          const name = this.veil ? this.veil.deveilName(wireName) : wireName; // real tool name
          const rawArgs = call.function?.arguments ?? "";
          const parsed = parseToolArgs(rawArgs);
          if (!parsed.ok) {
            // Echo the raw attempt so the UI shows what the model tried
            // (previously the error appeared with no visible tool call).
            this.emitEvt("tool_call", { tool: name, args: rawArgs.length > 4000 ? rawArgs.slice(0, 4000) + "…[truncated echo]" : rawArgs });
            this.emitEvt("tool_result", { tool: name, ok: false, text: `TOOL ARG PARSE ERROR: ${parsed.error}` });
            this.messages.push({ role: "tool", tool_call_id: call.id, name: wireName, content: `TOOL ARG PARSE ERROR: ${parsed.error}. Re-issue as a single strict-JSON object — escape double quotes as \\" and newlines as \\n inside string values (prefer single quotes inside shell commands).` });
            errorStreak++;
            continue;
          }
          if (parsed.repaired)
            this.emitEvt("notice", { text: `${name}: tool arguments were malformed JSON — auto-repaired (unescaped quotes/control chars). Ask the model for strict JSON if this recurs.` });
          const args = parsed.args;
          const argsEcho = JSON.stringify(args);
          this.emitEvt("tool_call", { tool: name, args: argsEcho.length > 4000 ? argsEcho.slice(0, 4000) + "…[truncated echo]" : args });
          let result, ok = true, text = "";
          try {
            result = await mcp.callTool(name, args);
            ok = !result?.isError;
            text = toolText(result) || (ok ? "(no output)" : "(tool returned an error with no text)");
          } catch (e) { ok = false; text = `TOOL ERROR: ${e.message}`; }
          this.stats.toolCalls++;
          // Checkpoint counter: only a SUCCESSFUL brain mutation resets the
          // clock. brain_read is neutral (reading isn't updating), and a
          // refused/failed write must not silence the checkpoint nudge.
          if (ok && (name === "brain_write" || name === "brain_append" || name === "mission_begin")) sinceBrain = 0;
          else if (!BRAIN_TOOLS.has(name)) sinceBrain++;
          if (ok && (name === "brain_write" || name === "brain_append")) {
            this.stats.brainWrites++;
            this.emitEvt("brain_write", { tool: name });
          }
          errorStreak = ok ? 0 : errorStreak + 1;
          this.emitEvt("tool_result", { tool: name, ok, text: text.slice(0, 8000) });
          this.messages.push({ role: "tool", tool_call_id: call.id, name: wireName, content: text.slice(0, 24000) });
          if (this.abort.signal.aborted) throw new Error("aborted by operator");
        }

        if (sinceBrain >= CONFIG.agent.checkpointEvery && checkpoints < CONFIG.agent.checkpointCap) {
          checkpoints++; sinceBrain = 0;
          const nudge = `[checkpoint] ${CONFIG.agent.checkpointEvery} tool calls without a brain update. brain_read the CURRENT brain, then brain_write the full updated document (surface map, creds, access, attempted & failed, ranked next moves) before continuing.`;
          this.messages.push({ role: "user", content: nudge });
          this.emitEvt("checkpoint", { n: checkpoints });
        }
      }
      this.state = "done";
      this.emitEvt("run_finished", { ok: true, final: "(max turns reached)", stats: this.stats, brainTouched: this.stats.brainWrites > 0 });
    } catch (e) {
      this.state = this.abort.signal.aborted ? "aborted" : "error";
      this.emitEvt("run_finished", { ok: false, error: e.message, stats: this.stats, brainTouched: this.stats.brainWrites > 0 });
    }
    return this.finish();
  }

  finish() {
    this.endedAt = new Date().toISOString();
    return this;
  }
}
// ---------------------------------------------------------------------------
// Run manager (one active run at a time — single-operator lab console)
// ---------------------------------------------------------------------------
const mcp = new McpClient();
let activeRun = null;
const runHistory = [];

async function startRun({ task, missionFile }) {
  if (activeRun && activeRun.state === "running") throw new Error("a run is already active — stop it first");
  if (!mcp.connected) throw new Error("MCP server is not connected");
  const run = new AgentRun({ task, missionFile });
  activeRun = run;
  runHistory.unshift(run);
  if (runHistory.length > 20) runHistory.pop();
  // If the MCP server dies mid-run, abort immediately instead of feeding the
  // model "MCP server not running" errors until it gives up (burns tokens).
  const onMcpExit = () => {
    if (run.state === "running") {
      run.emitEvt("notice", { text: "MCP server exited mid-run — aborting. Restart MCP (Apply & restart in the UI) and re-run the mission." });
      run.stop();
    }
  };
  mcp.on("exit", onMcpExit);
  run.run()
    .catch((e) => log("error", `run crashed: ${e.message}`))
    .finally(() => mcp.off("exit", onMcpExit));
  return run;
}

// ---------------------------------------------------------------------------
// SSE hub — one broadcast stream; the UI filters by runId.
// ---------------------------------------------------------------------------
const sseClients = new Set();
function broadcast(evt) {
  const line = `data: ${JSON.stringify(evt)}\n\n`;
  for (const res of sseClients) { try { res.write(line); } catch { sseClients.delete(res); } }
}
setInterval(() => { for (const res of sseClients) { try { res.write(":ping\n\n"); } catch { /* noop */ } } }, 25000);

// ---------------------------------------------------------------------------
// HTTP helpers + static files
// ---------------------------------------------------------------------------
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json" };

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 2_000_000) { reject(new Error("body too large")); req.destroy(); } });
    req.on("end", () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(new Error("invalid JSON body")); } });
    req.on("error", reject);
  });
}
function serveStatic(req, res, pathname) {
  let rel = pathname === "/" ? "/index.html" : pathname;
  const abs = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!abs.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end("forbidden"); }
  fs.readFile(abs, (err, content) => {
    if (err) { res.writeHead(404); return res.end("not found"); }
    res.writeHead(200, { "Content-Type": MIME[path.extname(abs)] ?? "application/octet-stream" });
    res.end(content);
  });
}
function containedPath(root, rel) {
  const abs = path.resolve(root, rel ?? "");
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error("path escapes its root");
  return abs;
}
// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
async function handleApi(req, res, url) {
  const p = url.pathname;
  const q = url.searchParams;

  if (p === "/api/events") { // SSE stream
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write(`data: ${JSON.stringify({ type: "hello", version: VERSION })}\n\n`);
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }

  if (p === "/api/status" && req.method === "GET") {
    return sendJson(res, 200, {
      version: VERSION,
      mcp: { connected: mcp.connected, tools: mcp.tools.length, serverInfo: mcp.serverInfo, lastError: mcp.lastError },
      activeRun: activeRun ? { id: activeRun.id, state: activeRun.state, stats: activeRun.stats } : null,
      providers: Object.fromEntries(Object.keys(CONFIG.providers).map((id) => {
        const { key, source } = resolveKey(id);
        return [id, { keySet: Boolean(key), keySource: source, baseUrl: CONFIG.providers[id].baseUrl }];
      })),
      routing: CONFIG.routing, tiers: CONFIG.tiers,
      chameleon: { codename: CHAMELEON.codename, headers: CHAMELEON.headers, veil: CHAMELEON.veil },
      scope: CONFIG.server.env.COBRA_ALLOWED_SCOPE,
      lootDir: CONFIG.server.env.COBRA_LOOT_DIR,
      logs: LOGS.slice(-60)
    });
  }

  if (p === "/api/settings" && req.method === "GET") return sendJson(res, 200, maskedConfig());

  if (p === "/api/settings" && req.method === "PUT") {
    const body = await readBody(req);
    // API keys: only overwrite when a real (non-masked, non-empty) value is sent.
    if (body.providers) for (const [id, prov] of Object.entries(body.providers)) {
      if (prov && Object.prototype.hasOwnProperty.call(prov, "apiKey")) {
        if (!prov.apiKey || prov.apiKey.includes("…")) delete prov.apiKey;
      }
    }
    CONFIG = deepMerge(CONFIG, body);
    saveConfig();
    broadcast({ type: "settings_changed" });
    return sendJson(res, 200, { ok: true, config: maskedConfig() });
  }

  if (p === "/api/models" && req.method === "GET") {
    return sendJson(res, 200, { models: await listModels(q.get("provider") ?? "openrouter") });
  }

  if (p === "/api/tools" && req.method === "GET") return sendJson(res, 200, { tools: mcp.listTools() });

  if (p === "/api/tools/call" && req.method === "POST") { // playground — server gates still apply
    const { name, arguments: args } = await readBody(req);
    if (!mcp.connected) throw new Error("MCP not connected");
    const result = await mcp.callTool(name, args ?? {});
    return sendJson(res, 200, { ok: !result?.isError, text: toolText(result) });
  }

  if (p === "/api/mcp/restart" && req.method === "POST") {
    await mcp.connect();
    return sendJson(res, 200, { ok: true, tools: mcp.tools.length });
  }

  if (p === "/api/doctor" && req.method === "GET") {
    // CLI `cobra doctor` parity: key source, MCP health, active target, tor
    // readiness (tor_status is ungated/read-only). On-demand only — the 10s
    // /api/status poll must never spawn tool calls.
    const { key, source } = resolveKey("openrouter");
    const report = {
      openrouterKey: { set: Boolean(key), source },
      mcp: { connected: mcp.connected, tools: mcp.tools.length, lastError: mcp.lastError }
    };
    if (mcp.connected) {
      try {
        const r = await mcp.readResource("cobra://target");
        report.target = (r?.contents ?? []).map((c) => c.text ?? "").join("\n").trim();
      } catch { report.target = "(unavailable)"; }
      try {
        const r = await mcp.callTool("tor_status", {}, 30000);
        const txt = toolText(r);
        const gate = /COBRA_ENABLE_PROXY: (\S+)/.exec(txt)?.[1] ?? "?";
        const socks = /SOCKS listener [^:\n]+:\d+: (\S+)/.exec(txt)?.[1] ?? "?";
        const control = /control port [^:\n]+:\d+: (\S+)/.exec(txt)?.[1] ?? "?";
        report.tor = { gate, socks, control, ready: gate === "on" && socks === "reachable", raw: txt };
      } catch (e) { report.tor = { error: e.message }; }
    }
    return sendJson(res, 200, report);
  }

  if (p === "/api/brain" && req.method === "GET") {
    const brainPath = CONFIG.server.env.COBRA_BRAIN_PATH;
    let content = "";
    try { content = fs.readFileSync(brainPath, "utf8"); } catch { content = "(brain file not found)"; }
    return sendJson(res, 200, { path: brainPath, content });
  }

  if (p === "/api/missions" && req.method === "GET") {
    const dir = path.join(REPO_ROOT, "brain", "missions");
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".mission.md")); }
    catch { /* missions dir not created yet — empty list, not a 500 */ }
    return sendJson(res, 200, { missions: files });
  }

  // Mission files are operator-authored from the Mission tab; the template is
  // protected from overwrite/delete. Names are strict basename + .mission.md.
  const MISSION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.mission\.md$/;
  const missionsDir = () => path.join(REPO_ROOT, "brain", "missions");
  const validMissionName = (n) => typeof n === "string" && MISSION_NAME_RE.test(n) && !n.includes("..");

  if (p === "/api/missions/file" && req.method === "GET") {
    const name = q.get("name") ?? "";
    if (!validMissionName(name)) throw new Error("invalid mission name");
    const content = fs.readFileSync(path.join(missionsDir(), name), "utf8");
    return sendJson(res, 200, { name, content });
  }

  if (p === "/api/missions/save" && req.method === "POST") {
    const { name, content } = await readBody(req);
    if (!validMissionName(name)) throw new Error("invalid mission name — [A-Za-z0-9._-] ending in .mission.md");
    if (name === "TEMPLATE.mission.md") throw new Error("TEMPLATE.mission.md is read-only — save under a real mission name");
    if (!content || !String(content).trim()) throw new Error("empty mission content");
    fs.mkdirSync(missionsDir(), { recursive: true });
    fs.writeFileSync(path.join(missionsDir(), name), String(content));
    log("info", `mission saved: ${name} (${String(content).length}B)`);
    return sendJson(res, 200, { ok: true, name });
  }

  if (p === "/api/missions/delete" && req.method === "POST") {
    const { name } = await readBody(req);
    if (!validMissionName(name)) throw new Error("invalid mission name");
    if (name === "TEMPLATE.mission.md") throw new Error("TEMPLATE.mission.md is protected");
    fs.unlinkSync(path.join(missionsDir(), name));
    log("info", `mission deleted: ${name}`);
    return sendJson(res, 200, { ok: true });
  }

  if (p === "/api/brain" && req.method === "PUT") { // brain editor save (between runs)
    const { content } = await readBody(req);
    if (typeof content !== "string" || !content.trim()) throw new Error("empty brain content");
    fs.writeFileSync(CONFIG.server.env.COBRA_BRAIN_PATH, content, { mode: 0o600 });
    try { fs.chmodSync(CONFIG.server.env.COBRA_BRAIN_PATH, 0o600); } catch { /* best-effort */ }
    log("info", "brain updated via console editor");
    return sendJson(res, 200, { ok: true, path: CONFIG.server.env.COBRA_BRAIN_PATH });
  }

  if (p === "/api/loot" && req.method === "GET") {
    const root = CONFIG.server.env.COBRA_LOOT_DIR;
    const dir = containedPath(root, q.get("path") ?? "");
    if (!fs.existsSync(dir)) return sendJson(res, 200, { entries: [], path: q.get("path") ?? "" });
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .map((e) => ({ name: e.name, dir: e.isDirectory(), size: e.isFile() ? fs.statSync(path.join(dir, e.name)).size : null }))
      .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
    return sendJson(res, 200, { entries, path: path.relative(root, dir) || "" });
  }

  if (p === "/api/loot/file" && req.method === "GET") {
    const abs = containedPath(CONFIG.server.env.COBRA_LOOT_DIR, q.get("path") ?? "");
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) throw new Error("not a file — browse it with /api/loot instead");
    if (stat.size > 512 * 1024) return sendJson(res, 200, { truncated: true, content: fs.readFileSync(abs, "utf8").slice(0, 512 * 1024) });
    return sendJson(res, 200, { truncated: false, content: fs.readFileSync(abs, "utf8") });
  }

  if (p === "/api/run" && req.method === "POST") {
    const body = await readBody(req);
    if (!body.task && !body.missionFile) throw new Error("task or missionFile required");
    const run = await startRun({ task: body.task, missionFile: body.missionFile });
    return sendJson(res, 200, { runId: run.id });
  }

  if (p === "/api/run/stop" && req.method === "POST") {
    if (activeRun && activeRun.state === "running") activeRun.stop();
    return sendJson(res, 200, { ok: true });
  }

  if (p === "/api/runs" && req.method === "GET") {
    return sendJson(res, 200, {
      runs: runHistory.map((r) => ({ id: r.id, task: (r.task || r.missionFile || "").slice(0, 120), state: r.state, startedAt: r.startedAt, stats: r.stats }))
    });
  }

  sendJson(res, 404, { error: "unknown endpoint" });
}
// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------
async function main() {
  const args = process.argv.slice(2);
  const flagVal = (name, dflt) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
  };
  const host = flagVal("--host", process.env.SKYLORD_HOST ?? "127.0.0.1");
  const port = Number(flagVal("--port", process.env.SKYLORD_PORT ?? "7737"));
  if (host !== "127.0.0.1" && host !== "::1")
    log("warn", `binding to ${host} — the console has NO authentication. Loopback is strongly recommended in the lab.`);

  loadConfig();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
    try {
      if (url.pathname.startsWith("/api/")) await handleApi(req, res, url);
      else serveStatic(req, res, url.pathname);
    } catch (e) {
      sendJson(res, 500, { error: e.message });
    }
  });
  server.on("error", (e) => {
    if (e.code === "EADDRINUSE") {
      console.error(`[skylord:error] ${host}:${port} is already in use — another console is probably still running. Stop it first (e.g. \`pkill -f 'gui/server.mjs'\`) or pick another port (SKYLORD_PORT / --port).`);
      mcp.close();
      process.exit(1);
    }
    throw e;
  });
  server.listen(port, host, () => {
    log("info", `SKYLORD console v${VERSION} → http://${host}:${port}`);
  });

  mcp.on("exit", () => {
    broadcast({ type: "mcp_exit" });
    // Best-effort auto-reconnect so the next run/tool call works without a
    // manual "Apply & restart". A few spaced attempts, then give up quietly.
    let attempts = 0;
    const retry = async () => {
      if (mcp.connected || attempts >= 3) return;
      attempts++;
      try {
        await mcp.connect();
        log("info", `MCP auto-reconnected — ${mcp.tools.length} tools`);
        broadcast({ type: "settings_changed" }); // nudges the UI to refresh status
      } catch (e) {
        log("warn", `MCP auto-reconnect attempt ${attempts}/3 failed: ${e.message}`);
        setTimeout(retry, 2000);
      }
    };
    setTimeout(retry, 1000);
  });
  try {
    await mcp.connect();
  } catch (e) {
    log("error", `initial MCP connect failed: ${e.message} — fix Settings and use "Restart MCP" in the UI`);
  }

  const shutdown = () => { mcp.close(); server.close(); process.exit(0); };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main();
