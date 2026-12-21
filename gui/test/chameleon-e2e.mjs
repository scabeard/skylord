#!/usr/bin/env node
/**
 * CHAMELEON 🦎 end-to-end wire check — no API key, no spend.
 *
 * Drives the real GUI server + real MCP + the scripted mock LLM, capturing
 * exactly what the "provider" receives (MOCK_CAPTURE), twice:
 *
 *   RUN A (default):          shroud+veil ON  → codename headers, aliased tools
 *   RUN B (COBRA_CHAMELEON=0): legacy mode    → Skylord headers, real tool names
 *
 * Uses a throwaway HOME so no real config/brain/loot is touched.
 * Run: node gui/test/chameleon-e2e.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..", "..");
const TMP = "/tmp/chameleon-e2e";
const HOME_DIR = path.join(TMP, "home");
const CAPTURE = path.join(TMP, "capture.ndjson");
const MOCK_PORT = 9911;
const GUI_PORT = 7837;

let failures = 0;
const ok = (cond, label, detail = "") => {
  console.log(`${cond ? "  ✔" : "  ✖ FAIL"} ${label}${cond ? "" : (detail ? ` — ${detail}` : "")}`);
  if (!cond) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (p, opts = {}) => {
  const res = await fetch(`http://127.0.0.1:${GUI_PORT}${p}`, {
    method: opts.method ?? "GET",
    headers: { "Content-Type": "application/json" },
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${p} → HTTP ${res.status}: ${JSON.stringify(data).slice(0, 200)}`);
  return data;
};

fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(HOME_DIR, { recursive: true });
fs.mkdirSync(path.join(TMP, "loot"), { recursive: true });

const children = [];
function spawnBg(name, file, args, env) {
  const proc = spawn(file, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  proc.stdout.on("data", (d) => process.env.DEBUG_E2E && process.stdout.write(`[${name}] ${d}`));
  proc.stderr.on("data", (d) => process.stdout.write(`[${name}!] ${d}`));
  children.push(proc);
  return proc;
}
const cleanup = () => { for (const c of children) { try { c.kill("SIGKILL"); } catch {} } };
process.on("exit", cleanup);

console.log("▶ starting mock LLM (throwaway HOME)…");
spawnBg("mock", process.execPath, [path.join(__dirname, "mock-llm.mjs")], {
  HOME: HOME_DIR, MOCK_PORT: String(MOCK_PORT), MOCK_CAPTURE: CAPTURE
});

async function waitStatus(pred, label, timeoutMs = 40000) {
  const t0 = Date.now();
  for (;;) {
    try { const s = await api("/api/status"); if (pred(s)) return s; } catch { /* not up yet */ }
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await sleep(500);
  }
}

const readCapture = () =>
  fs.readFileSync(CAPTURE, "utf8").trim().split("\n").map((l) => JSON.parse(l));

async function driveRun(tag) {
  await waitStatus((s) => s.mcp?.connected, "MCP connect");
  await api("/api/settings", {
    method: "PUT",
    body: {
      // Point the OPENROUTER provider at the mock — that is the real-world code
      // path where the legacy attribution headers live. Dummy key: mock ignores it.
      providers: { openrouter: { label: "mock-openrouter", baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`, apiKey: "sk-mock-dryrun" } },
      tiers: { fast: { provider: "openrouter", model: "mock-coder-1" } },
      routing: { policy: "fixed", fixedTier: "fast" },
      server: { env: {
        COBRA_ALLOWED_SCOPE: "127.0.0.1/32",
        COBRA_LOOT_DIR: path.join(TMP, "loot"),
        COBRA_BRAIN_PATH: path.join(TMP, "BRAIN.md")
      } }
    }
  });
  await api("/api/mcp/restart", { method: "POST" });
  await waitStatus((s) => s.mcp?.connected && s.scope === "127.0.0.1/32", "MCP restart with test scope");
  const { runId } = await api("/api/run", { method: "POST", body: { task: "Dry-run against 127.0.0.1 — set the target, quick scan, record findings." } });
  const t0 = Date.now();
  for (;;) {
    const { runs } = await api("/api/runs");
    const run = runs.find((r) => r.id === runId);
    if (run && run.state !== "running" && run.state !== "pending") return run;
    if (Date.now() - t0 > 90000) throw new Error(`${tag}: run did not finish in 90s`);
    await sleep(1000);
  }
}

// ---------------- RUN A: shroud + veil ON (default) -------------------------
console.log("\n▶ RUN A — default config (CHAMELEON on)");
const guiA = spawnBg("guiA", process.execPath, [path.join(REPO, "gui", "server.mjs")], {
  HOME: HOME_DIR, SKYLORD_PORT: String(GUI_PORT)
});
const runA = await driveRun("A");
ok(runA.state === "done", `run A finished (state=${runA.state})`);
const capA = readCapture();
ok(capA.length >= 4, `captured ${capA.length} provider requests (expect ≥4)`);
const hA = capA[0].headers;
ok(typeof hA["x-title"] === "string" && /^[a-z]+-[a-z]+-[0-9a-f]{4}$/.test(hA["x-title"]),
  `X-Title is a codename (${hA["x-title"]})`);
ok(!("http-referer" in hA), "no HTTP-Referer on the wire");
ok(hA["user-agent"] === `${hA["x-title"]}/1.0`, `User-Agent = codename/1.0 (${hA["user-agent"]})`);
const namesA = new Set(capA.flatMap((c) => c.toolNames));
ok(namesA.has("scope_pin") && namesA.has("survey_quick") && namesA.has("notes_write"),
  "provider saw ALIASES (scope_pin, survey_quick, notes_write)");
ok(!namesA.has("target_set") && !namesA.has("recon_fast_scan") && !namesA.has("brain_write"),
  "provider saw NO real tool names");
ok(capA.every((c) => c.toolNames.length === 62), "all 62 veiled tools on every request");

// ---------------- RUN B: legacy mode (killswitch) ---------------------------
console.log("\n▶ RUN B — COBRA_CHAMELEON=0 (legacy)");
guiA.kill("SIGKILL"); // free the port before the legacy instance binds it
await sleep(1500);
fs.rmSync(CAPTURE, { force: true });
spawnBg("guiB", process.execPath, [path.join(REPO, "gui", "server.mjs")], {
  HOME: HOME_DIR, SKYLORD_PORT: String(GUI_PORT), COBRA_CHAMELEON: "0"
});
const runB = await driveRun("B");
ok(runB.state === "done", `run B finished (state=${runB.state})`);
const capB = readCapture();
const hB = capB[0].headers;
ok(hB["x-title"] === "Skylord Console", `legacy X-Title preserved (${hB["x-title"]})`);
ok(hB["http-referer"] === "https://localhost/skylord", "legacy HTTP-Referer present");
const namesB = new Set(capB.flatMap((c) => c.toolNames));
ok(namesB.has("target_set") && namesB.has("recon_fast_scan"), "legacy mode sends real tool names");

console.log(`\n${failures === 0 ? "🦎 CHAMELEON E2E: ALL GREEN" : `✖ ${failures} FAILURE(S)`}`);
process.exit(failures === 0 ? 0 : 1);

