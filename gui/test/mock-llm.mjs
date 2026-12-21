#!/usr/bin/env node
/**
 * Mock OpenAI-compatible LLM for SKYLORD dry-runs — no API key, no spend.
 * A scripted "agent" that drives: target_set -> recon_fast_scan -> brain_write -> report.
 *
 *   node gui/test/mock-llm.mjs            # listens on http://127.0.0.1:9911/v1
 *
 * Then in Settings: set a tier's provider base URL to http://127.0.0.1:9911/v1
 * (any model id works) and run a mission — the full CoT loop, MCP calls, brain
 * writes and SSE stream are exercised for real.
 */
import http from "node:http";
import fs from "node:fs";
import { VEIL_TABLE } from "../chameleon.mjs";

const PORT = Number(process.env.MOCK_PORT ?? 9911);
let callN = 0;

// CHAMELEON veil awareness: when the request's tool list carries aliases, a
// real model can only answer with those aliases — the mock does the same, so
// the dry-run exercises the full alias → de-alias → dispatch round-trip.
const ALIAS2REAL = Object.fromEntries(Object.entries(VEIL_TABLE).map(([real, v]) => [v.alias, real]));
const realName = (n) => ALIAS2REAL[n] ?? n;
let VEILED = false; // set per-request in reply()
const wireName = (real) => (VEILED ? VEIL_TABLE[real]?.alias ?? real : real);

const tc = (name, args) => ({
  id: `call_mock_${++callN}`,
  type: "function",
  function: { name: wireName(name), arguments: JSON.stringify(args) }
});

function reply(messages, tools = []) {
  VEILED = tools.some((t) => ALIAS2REAL[t?.function?.name]);
  const toolMsgs = messages.filter((m) => m.role === "tool");
  // GUI tool messages carry `name`; the headless CLI omits it. With names use
  // exact progress, else fall back to the (linear, deterministic) call count.
  const named = toolMsgs.some((m) => m.name);
  const done = named ? toolMsgs.map((m) => realName(m.name)) : null;
  const has = (name, step) => (named ? done.includes(name) : toolMsgs.length >= step);
  const userText = messages.filter((m) => m.role === "user").map((m) => m.content).join("\n");
  const ip = userText.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/)?.[0] ?? "192.168.56.101";

  if (!has("target_set", 1)) {
    return {
      content: `THOUGHT: fresh run, no memory of a target yet. The mission points at ${ip}.\nPLAN: 1) set target 2) fast recon 3) record to brain.\nACTION: target_set(${ip})`,
      tool_calls: [tc("target_set", { target: ip })]
    };
  }
  if (!has("recon_fast_scan", 2)) {
    return {
      content: `THOUGHT: target ${ip} registered and in scope. Need a surface map before anything else.\nPLAN: fast nmap scan, then triage open ports.\nACTION: recon_fast_scan(${ip})`,
      tool_calls: [tc("recon_fast_scan", { target: ip })]
    };
  }
  if (!has("brain_write", 3)) {
    return {
      content: "THOUGHT: recon results are in the loot. The brain is still stale — doctrine says write before continuing.\nPLAN: record surface map + hypotheses, then decide exploit path next turn.\nACTION: brain_write(full document)",
      tool_calls: [tc("brain_write", {
        content: `# Engagement Brain\n\n## Mission\nMock dry-run against ${ip}.\n\n## Target Profile\n- IP: ${ip} (scope-confirmed by target_set)\n\n## Attack Surface Map\n- see recon_fast_scan loot (mock run)\n\n## Credentials\n- none yet\n\n## Access\n- none yet\n\n## Attempted & Failed\n- none yet\n\n## Hypotheses / Next Moves\n1. Triage open ports from the fast scan\n2. Service scan on interesting ports\n\n## Lessons Learned\n- (mock) the loop works end-to-end without an API key\n`
      })]
    };
  }
  return {
    content: `FINAL REPORT (mock)\n- Target ${ip} set and fast-scanned; results in loot.\n- Brain updated (1 write).\n- Next: recon_service_scan on the interesting ports.\nThis was a DRY RUN with the mock LLM — wire a real provider/tier for live engagements.`,
    tool_calls: []
  };
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname.endsWith("/models")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ object: "list", data: [{ id: "mock-coder-1", object: "model" }] }));
  }
  if (url.pathname.endsWith("/chat/completions") && req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { messages = [], tools = [], model = "mock-coder-1" } = JSON.parse(body || "{}");
      // Wire capture for CHAMELEON validation (MOCK_CAPTURE=/path.ndjson):
      // records exactly what the "provider" saw — headers + tool names.
      if (process.env.MOCK_CAPTURE) {
        const rec = { ts: Date.now(), headers: req.headers, toolNames: tools.map((t) => t?.function?.name ?? "?") };
        fs.appendFileSync(process.env.MOCK_CAPTURE, JSON.stringify(rec) + "\n");
      }
      const r = reply(messages, tools);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: `chatcmpl-mock-${Date.now()}`, object: "chat.completion", model,
        choices: [{
          index: 0,
          message: { role: "assistant", content: r.content, ...(r.tool_calls.length ? { tool_calls: r.tool_calls } : {}) },
          finish_reason: r.tool_calls.length ? "tool_calls" : "stop"
        }],
        usage: { prompt_tokens: 1000, completion_tokens: 120, total_tokens: 1120 }
      }));
    });
    return;
  }
  res.writeHead(404); res.end("not found");
}).listen(PORT, "127.0.0.1", () => console.log(`[mock-llm] http://127.0.0.1:${PORT}/v1`));
