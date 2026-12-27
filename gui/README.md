# SKYLORD Console — GUI for the CobraStrike MCP server

> Authorized lab / simulation use only. The console **drives** `cobra-mcp.js`; the
> server's scope guard and gates still enforce everything. This is not a bypass.

Zero-dependency (Node ≥ 18, no npm install, no CDN — works on an offline lab box).

## Install on any Parrot box

The repo is self-locating (everything resolves from `REPO_ROOT`), so copy/clone
the folder anywhere and:

```bash
scripts/install.sh            # core toolchain (idempotent; mirrors cobra-mcp's probe)
scripts/install.sh --all      # + wireless / AD / metasploit / webplus profile binaries
scripts/skylord-gui.sh        # serves http://127.0.0.1:7737 and opens a browser
# or: node gui/server.mjs --host 127.0.0.1 --port 7737
```

The installer checks Node ≥ 18, installs every binary the MCP server probes for
(incl. `gsocket` for C2 and `openssh-server` for the loopback dry-run target),
prints a capability table, and never aborts on a single package failure —
missing tools degrade per-tool in the capabilities view.

## What you get

- **Chain-of-thought stream** — every turn renders `THOUGHT / PLAN / ACTION`, tool
  calls with args, collapsible results, errors in red, checkpoint nudges, and the
  final report with stats (turns, tool calls, brain writes, tokens).
- **Model tiers + routing** — `fast / smart / deep / micro`, each mapped to any
  provider+model in Settings:
  - `auto` — smart everywhere, **escalates to deep** on repeated tool errors or truncation
  - `economy` — fast-first, smart for planning/checkpoint turns, deep on hard failures
  - `fixed` — one tier for the whole run (use `micro` for the local model)
  - Live `⇄ MODEL` events show every switch and why.
- **API key location** — Settings → stored in `~/.config/skylord/config.json` (**0600**).
  Fallbacks picked up automatically: `$OPENROUTER_API_KEY`, then the cobra CLI
  keyfile `~/.config/cobra/credentials`. Keys are never sent back to the browser
  (masked with last-4 hint only).
- **Future micro AI** — the `local` provider points at any OpenAI-compatible
  endpoint (Ollama `http://127.0.0.1:11434/v1`, llama.cpp `:8080/v1`, LM Studio).
  Map the `micro` tier to a small local model (e.g. `qwen2.5-coder:7b`) for
  limited-hardware runs. Auto-routing never picks `micro` — it's manual/fixed only.
- **MCP control panel** — set `COBRA_ALLOWED_SCOPE`, toggle the four gates
  (internet / tunnels / shell / tor), apply & restart the server. Empty scope =
  deny-all, shown as a warning pill. The **shell gate defaults ON** (the agent
  needs `shell_run` to improvise payloads); untick to disable. Saved config
  always wins over defaults. The **⚕ Doctor** button runs the CLI `doctor`
  preflight on demand: key source, MCP health, active target, and tor readiness
  via `tor_status` (ungated/read-only — never on the 10s status poll).
- **Brain / Loot / Tools tabs** — live brain view (auto-refreshes on brain_write),
  loot file browser, and a tool playground that calls any of the 65 MCP tools
  directly (server gates still apply).
- **Mission builder** — the Mission tab is where engagements are born: a form for
  objective / success criteria / targets / exclusions / constraints (stealth,
  techniques, time box, target internet) / starting info / deliverables / notes.
  Save writes `brain/missions/<name>.mission.md` (the format `mission_begin` and
  the cobra CLI already understand — files remain the interchange), auto-arms it
  in Mission Control. Existing missions load back into the form for editing;
  `TEMPLATE.mission.md` is protected from overwrite/delete.
- **Brain editor** — the Brain tab is live (auto-refreshes on `brain_write`) and
  editable: ✎ edit → save writes the brain file directly. For between-run
  corrections; the agent owns the brain mid-run (editing is guarded against
  clobbering by background refreshes).
- **Missions at runtime** — pick any `brain/missions/*.mission.md`; the console
  seeds it via the server's `mission_begin` tool (Phase-9 parity with the CLI).

## Architecture

```
browser (public/) ──SSE──► gui/server.mjs ──stdio/JSON-RPC──► cobra-mcp.js ──► nmap/hydra/…
                              │  agent loop: CoT, checkpoints, brain doctrine
                              └─/chat/completions─► OpenRouter / Ollama / mock
```

The backend speaks MCP directly (NDJSON JSON-RPC) — no SDK needed — and keeps the
same env-whitelist discipline as the cobra CLI: only `PATH/HOME/…` + the explicit
`COBRA_*` knobs cross into the server process.

## Dry-run without an API key

```bash
node gui/test/mock-llm.mjs        # http://127.0.0.1:9911/v1 — 4-call smoke test
node gui/test/mock-fullchain.mjs  # same port — FULL engagement chain
```

Settings → point a tier's provider at `http://127.0.0.1:9911/v1` (any model id),
then run. The mock drives `target_set → recon_fast_scan → brain_write → report`,
exercising the full loop (MCP handshake, tools, brain, SSE) with zero API spend.
Keep the scope empty to also demo the deny-all guard, or set a lab CIDR.

`mock-fullchain.mjs` goes further — a 14-call scripted engagement
(recon → exploit_search → SSH foothold → sudo privesc → gsocket C2 deploy +
tasking → canary exfil → brain → report) executed **for real** against a
loopback stand-in. Prep: `sudo systemctl start ssh`, a key in
`~/.ssh/id_ed25519` + `authorized_keys`, scope `127.0.0.1/32`, gates
internet+tunnels+shell on, and point `COBRA_BRAIN_PATH` at a throwaway brain
(Settings or `~/.config/skylord/config.json`) so the real brain isn't clobbered.

Both mocks are CHAMELEON-veil-aware: they answer with aliased tool names when
the request's tools are veiled, so dry-runs exercise the de-alias round-trip.
Two more checks (also keyless):

```bash
node gui/test/chameleon-check.mjs  # veil table coverage, live tools/list denylist, cobra.js sync
node gui/test/chameleon-e2e.mjs    # captures the real provider wire in both modes, asserts shroud+veil
```

## Security notes

- Binds **127.0.0.1** by default; there is no auth. Don't expose it; SSH port-forward
  instead: `ssh -L 7737:127.0.0.1:7737 lab-box`.
- The tool playground and agent both go through the scope guard; out-of-scope
  targets are refused by cobra-mcp, not by the UI.
- Config file (with keys) is written 0600 under `~/.config/skylord/`.
