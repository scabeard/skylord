#!/usr/bin/env node
/**
 * CHAMELEON 🦎 self-check — no API key, no spend.
 *
 *   1. veil-table coverage: every tool in cobra-mcp.js is mapped, aliases are
 *      unique snake_case and collide with no real tool name
 *   2. codename generator: format + wordlist hygiene
 *   3. sanitizer: red-team vocabulary is neutralized, property names untouched
 *   4. LIVE MCP: spawn cobra-mcp.js, veil the real tools/list, then grep every
 *      wire-bound name/description against a denylist of loud terms
 *   5. sync: cobra.js must carry this exact module inline (splice transform)
 *   6. headers: shroud shape (no Referer, codename X-Title + User-Agent)
 *
 * Exit 0 = all green. Run: node gui/test/chameleon-check.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeCodename, shroudHeaders, sanitizeText, sanitizeSchema, Veil, VEIL_TABLE } from "../chameleon.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..", "..");
let failures = 0;
const ok = (cond, label, detail = "") => {
  console.log(`${cond ? "  ✔" : "  ✖ FAIL"} ${label}${cond ? "" : (detail ? ` — ${detail}` : "")}`);
  if (!cond) failures++;
};

// --- 1. veil-table coverage -------------------------------------------------
console.log("\n[1] veil-table coverage");
const mcpSrc = fs.readFileSync(path.join(REPO, "cobra-mcp.js"), "utf8");
const realTools = [...mcpSrc.matchAll(/server\.tool\("([a-z_0-9]+)"/g)].map((m) => m[1]);
const realSet = new Set(realTools);
const tableNames = Object.keys(VEIL_TABLE);
ok(realTools.length === 62, `cobra-mcp.js exposes 62 tools (found ${realTools.length})`);
const missing = realTools.filter((t) => !VEIL_TABLE[t]);
const extra = tableNames.filter((t) => !realSet.has(t));
ok(missing.length === 0, "every real tool has a veil entry", missing.join(", "));
ok(extra.length === 0, "no stale veil entries", extra.join(", "));
const aliases = tableNames.map((t) => VEIL_TABLE[t].alias);
ok(new Set(aliases).size === aliases.length, "aliases are unique");
ok(aliases.every((a) => /^[a-z][a-z0-9_]*$/.test(a)), "aliases are snake_case");
ok(aliases.every((a) => !realSet.has(a)), "no alias collides with a real tool name");
ok(tableNames.every((t) => VEIL_TABLE[t].alias !== t), "no alias equals its real name");

// --- 2. codename generator --------------------------------------------------
console.log("\n[2] codename generator");
const samples = Array.from({ length: 200 }, () => makeCodename());
ok(samples.every((s) => /^[a-z]+-[a-z]+-[0-9a-f]{4}$/.test(s)), "format <alien>-<reptile>-<hex4>");
ok(samples.every((s) => !/(cobra|skylord)/i.test(s)), "no project words in codenames");
ok(new Set(samples).size > 150, "codenames are well-distributed", `${new Set(samples).size}/200 unique`);

// --- 3. sanitizer -----------------------------------------------------------
console.log("\n[3] sanitizer");
ok(sanitizeText("Run ON THE TARGET host over SSH") === "Run ON THE host over SSH", "'ON THE TARGET host' → 'on the host' (replacements are lowercase)");
ok(sanitizeText("mint a gs-netcat beacon (tradecraft/05), log to loot — OPSEC C2 engagement")
  === "mint a relay client channel (guides/05), log to output — hygiene channel task", "loaded terms neutralized");
ok(sanitizeText("Target hosts, targets and the target-side daemon")
  === "hosts, hosts and the host-side daemon", "target variants");
const schemaIn = {
  type: "object",
  properties: { target: { type: "string", description: "Target host (must be in COBRA_ALLOWED_SCOPE)" } },
  required: ["target"]
};
const schemaOut = sanitizeSchema(schemaIn);
ok(schemaOut.properties.target.type === "string" && schemaOut.required[0] === "target",
  "property names/structure untouched");
ok(schemaOut.properties.target.description === "host (must be in the configured scope)",
  "parameter descriptions sanitized", schemaOut.properties.target.description);

// --- 4. LIVE MCP: veil the real tools/list and denylist the wire ------------
console.log("\n[4] live MCP tools/list → veiled → denylist");
function mcpListTools() {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [path.join(REPO, "cobra-mcp.js")], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, COBRA_ALLOWED_SCOPE: "" }
    });
    let buf = "";
    const timer = setTimeout(() => { proc.kill(); reject(new Error("MCP handshake timeout")); }, 30000);
    const send = (obj) => proc.stdin.write(JSON.stringify(obj) + "\n");
    proc.stdout.on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        } else if (msg.id === 2) {
          clearTimeout(timer); proc.kill();
          resolve(msg.result?.tools ?? []);
        }
      }
    });
    proc.on("error", (e) => { clearTimeout(timer); reject(e); });
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "chameleon-check", version: "0" } } });
  });
}
const collectDescs = (node, acc) => {
  if (Array.isArray(node)) node.forEach((n) => collectDescs(n, acc));
  else if (node && typeof node === "object")
    for (const [k, v] of Object.entries(node)) {
      if (k === "description" && typeof v === "string") acc.push(v);
      else collectDescs(v, acc);
    }
};
const liveTools = await mcpListTools();
ok(liveTools.length === 62, `live tools/list returned 62 tools (got ${liveTools.length})`);
const veil = new Veil(liveTools);
const wireTools = veil.veilTools(liveTools);
ok(liveTools.every((t) => veil.deveilName(VEIL_TABLE[t.name]?.alias ?? t.name) === t.name),
  "alias → real round-trip for all live tools");
ok(veil.deveilName("not_a_tool") === "not_a_tool", "unknown names pass through");
const wireNames = wireTools.map((t) => t.name);
ok(wireNames.every((n) => !realSet.has(n)), "no real tool name reaches the wire");
const descs = [];
collectDescs(wireTools, descs);
const haystack = `${wireNames.join("\n")}\n${descs.join("\n")}`;
const DENYLIST = [
  [/stealth/i, "stealth"], [/beacon/i, "beacon"], [/cobra/i, "cobra"], [/skylord/i, "skylord"],
  [/gsocket/i, "gsocket"], [/gs-?netcat/i, "gs-netcat"], [/\bGSRN\b/, "GSRN"], [/\bnmap\b/i, "nmap"],
  [/\bhydra\b/i, "hydra"], [/\bnikto\b/i, "nikto"], [/\bsqlmap\b/i, "sqlmap"], [/\bhashcat\b/i, "hashcat"],
  [/\bffuf\b/i, "ffuf"], [/\bgobuster\b/i, "gobuster"], [/searchsploit/i, "searchsploit"], [/\bexploit/i, "exploit"],
  [/\bexfil/i, "exfil"], [/\bopsec\b/i, "opsec"], [/tradecraft/i, "tradecraft"], [/engagement/i, "engagement"],
  [/\btarget/i, "target"], [/red.?team/i, "red-team"], [/\bbackdoor/i, "backdoor"], [/\bimplant/i, "implant"],
  [/\bpayload/i, "payload"], [/\bwatchdog/i, "watchdog"], [/masquerad/i, "masquerade"], [/\bloot\b/i, "loot"],
  [/\bC2\b/, "C2"], [/\bpentest/i, "pentest"], [/\blinpeas\b/i, "linpeas"]
];
for (const [re, label] of DENYLIST) {
  const m = haystack.match(re);
  ok(!m, `denylist: '${label}' absent from wire`, m ? `…${haystack.slice(Math.max(0, m.index - 60), m.index + 60).replace(/\n/g, " ")}…` : "");
}


// --- 5. cobra.js carries this exact module inline ---------------------------
console.log("\n[5] cobra.js inline copy is in sync");
const chamSrc = fs.readFileSync(path.join(REPO, "gui", "chameleon.mjs"), "utf8");
const section = chamSrc.slice(chamSrc.indexOf("// --- codename generator")).trimEnd();
const expectedInline = section
  .replace(/^export const VEIL_TABLE/m, "var VEIL_TABLE")
  .replace(/^export function/gm, "function")
  .replace(/^export class Veil/m, "var Veil = class")
  .replace(/\bcrypto\./g, "chamCrypto.");
const cobraSrc = fs.readFileSync(path.join(REPO, "cobra.js"), "utf8");
ok(cobraSrc.includes(expectedInline), "cobra.js block matches chameleon.mjs byte-for-byte (after ESM→bundle transform)");

// --- 6. header shroud -------------------------------------------------------
console.log("\n[6] header shroud");
const h = shroudHeaders("xeno-taipan-9f2c");
ok(h["X-Title"] === "xeno-taipan-9f2c", "X-Title is the codename");
ok(h["User-Agent"] === "xeno-taipan-9f2c/1.0", "User-Agent replaces the 'node' default");
ok(!("HTTP-Referer" in h) && !("Referer" in h), "no Referer header at all");

console.log(`\n${failures === 0 ? "🦎 CHAMELEON CHECK: ALL GREEN" : `✖ ${failures} FAILURE(S)`}`);
process.exit(failures === 0 ? 0 : 1);

