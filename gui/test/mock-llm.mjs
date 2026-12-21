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

const PORT = Number(process.env.MOCK_PORT ?? 9911);
let callN = 0;

const tc = (name, args) => ({
  id: `call_mock_${++callN}`,
  type: "function",
  function: { name, arguments: JSON.stringify(args) }
});

function reply(messages) {
  const done = messages.filter((m) => m.role === "tool").map((m) => m.name);
  const userText = messages.filter((m) => m.role === "user").map((m) => m.content).join("\n");
  const ip = userText.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/)?.[0] ?? "192.168.56.101";

  if (!done.includes("target_set")) {
    return {
      content: `THOUGHT: fresh run, no memory of a target yet. The mission points at ${ip}.\nPLAN: 1) set target 2) fast recon 3) record to brain.\nACTION: target_set(${ip})`,
      tool_calls: [tc("target_set", { target: ip })]
    };
  }
  if (!done.includes("recon_fast_scan")) {
    return {
      content: `THOUGHT: target ${ip} registered and in scope. Need a surface map before anything else.\nPLAN: fast nmap scan, then triage open ports.\nACTION: recon_fast_scan(${ip})`,
      tool_calls: [tc("recon_fast_scan", { target: ip })]
    };
  }
  if (!done.includes("brain_write")) {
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
      const { messages = [], model = "mock-coder-1" } = JSON.parse(body || "{}");
      const r = reply(messages);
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
