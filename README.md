# 🐍 SKYLORD / CobraStrike

Authorized red-team **lab** tooling: an MCP server that wraps the standard
pentest toolchain behind hard scope gates, plus a headless CLI and a web
console that drive it.

> **Authorized use only.** Every network-touching tool is scope-checked in
> server code (`COBRA_ALLOWED_SCOPE`); an empty scope denies everything. The
> GUI and CLI are just clients — they cannot bypass the server's gates.

## Components

| Piece | What it is |
|---|---|
| `cobra-mcp.js` | The MCP server — **65 tools** (recon, web, creds, payloads, capture, lateral, C2, stealth, ops, brain/mission memory, tradecraft/playbook knowledge). Speaks stdio JSON-RPC; zero npm deps, Node ≥ 18. |
| `cobra.js` | Headless CLI client (`run` / `mission` / `chat` / `models` / `setup` / `tools` / `doctor`). |
| `gui/` | Zero-dependency web console (chain-of-thought stream, model routing, mission builder, brain editor, loot browser, tool playground). See `gui/README.md`. |
| `brain/` | Engagement memory: `BRAIN.md` (living document), `missions/*.mission.md` (objectives/scope/ROE), `playbooks/` (procedure guides). |
| `tradecraft/` | Technique guides the agent consults via `tradecraft_read` (`01-recon` … `11-evasion`); `vendor/` holds local copies of sourced scripts (ghostip.sh). |
| `loot/` | All tool output lands here, timestamped. `loot/keys/` holds engagement keypairs + C2 keyfiles (0700/0600); `loot/brain-archive/` holds brains archived on mission switch. |
| `scripts/` | `install.sh` (toolchain installer), `skylord-gui.sh` (console launcher), `mkegg.sh` (self-extracting implant builder used by `payload_egg_build`). |

## Quick start (Parrot / Debian)

```bash
scripts/install.sh            # core toolchain the server probes for (idempotent)
scripts/install.sh --all      # + wireless / AD / metasploit / webplus profiles

# API key for the agent's model (GUI Settings also works):
mkdir -p ~/.config/cobra && echo 'OPENROUTER_API_KEY=sk-or-…' > ~/.config/cobra/credentials && chmod 600 ~/.config/cobra/credentials

scripts/skylord-gui.sh        # console on http://127.0.0.1:7737
# …or headless:
node cobra.js setup --save-key
node cobra.js doctor
node cobra.js mission brain/missions/hunter.mission.md
```

## Scope & gates (server env)

Set via the GUI's MCP panel (scope + the four gates), `~/.config/skylord/config.json`
(`server.env`), or env. Note: both clients spawn the server with a **whitelisted
env** — shell env only reaches `cobra-mcp.js` when you run it directly, so knobs
without a GUI field (e.g. the tor control pair) must go in `config.json → server.env`.

| Knob | Meaning |
|---|---|
| `COBRA_ALLOWED_SCOPE` | CIDRs/hosts the tools may touch. **Empty = deny-all.** `.onion` targets also require `tor=1` per call. |
| `COBRA_ALLOW_INTERNET` | Egress beyond scope (whois, public GSRN relay, tool fetch). |
| `COBRA_ENABLE_TUNNELS` | SSH SOCKS tunnels + gsocket C2. |
| `COBRA_ENABLE_SHELL` | `shell_run` on the operator box (GUI defaults this ON). |
| `COBRA_ENABLE_PROXY` | tor routing for recon/web/creds/C2 tools. |
| `COBRA_TOR_CONTROL` / `COBRA_TOR_CONTROL_PASSWORD` | tor control port (`tor_new_circuit`). Needs `ControlPort` + `HashedControlPassword` in torrc — see `brain/playbooks/tor-onion.md`. |
| `COBRA_LOOT_DIR` / `COBRA_BRAIN_PATH` | Where loot and the brain live (default `loot/`, `brain/BRAIN.md`). |
| `COBRA_SEAL_PASSPHRASE` | Passphrase source for `loot_seal` (preferred over the tool arg). |
| `GS_HOST` / `GS_PORT` | Self-hosted gsocket relay inside scope (else public GSRN + internet gate). |

## Tor / .onion targets

1. Add `.onion` to `COBRA_ALLOWED_SCOPE`, set `COBRA_ENABLE_PROXY=1`, ensure the
   tor daemon is up (`systemctl start tor` — SOCKS on `127.0.0.1:9050`).
2. Every network tool takes `tor=1` — **required** for `.onion` (refused
   otherwise; `.onion` is not directly routable).
3. Start with `tor_status` (optional `probe=<url>`) — it separates "tor down"
   from "target down" from "tool flags wrong".
4. `web_fetch url=http://<v3>.onion/ tor=1` is the cheap first look (native
   socks5h, remote DNS). Then `recon_*` / `web_*` as usual — routed scans
   auto-switch nmap to `-sT -T3 --proxies` and bump per-request timeouts.
5. Everything suddenly failing mid-test? `tor_new_circuit` (needs the control
   port, see below), then retry.
6. Hand-rolled shell? `shell_run` refuses unrouted `.onion` commands — use
   `web_fetch`, or route it yourself (`torsocks`, `proxychains4`,
   `curl --proxy socks5h://127.0.0.1:9050`).

Full symptom→cause matrix and per-tool recipes: `playbook_read tor-onion`
(`brain/playbooks/tor-onion.md`), including the one-time ControlPort setup for
`tor_new_circuit`.


## Missions & the brain

- Missions are markdown files in `brain/missions/` (copy `TEMPLATE.mission.md`).
  The GUI mission builder writes the same format; files are the interchange.
- `mission_begin <file>` seeds the objective into the brain. **Switching to a
  different mission archives the old brain to `loot/brain-archive/` and resets
  the per-target sections** (Target Profile, Attack Surface, Credentials,
  Access, Attempted & Failed, Hypotheses, Loot Index, Cleanup Checklist) — only
  `Lessons Learned` carries over. Re-beginning the same mission continues the
  engagement; `mission_begin(file, reset=true)` forces a fresh brain.
- The agent updates the brain after every phase (`brain_read` → `brain_write` /
  `brain_append`). Raw output goes to loot files; the brain holds terse pointers.
- Engagement end: `opsec_cleanup` → `engagement_report` → `loot_seal`
  (gpg-encrypted bundle of loot + brain for handoff).

## Tool families (65)

- **Recon:** nmap fast/full/service/vuln/udp, dns, whois, smb enum
- **Web:** `web_fetch` (curl wrapper — status/headers/title; native socks5h over
  tor), ffuf/gobuster dir brute, nikto, sqlmap
- **Creds:** hydra (throttled), john, hashcat
- **Exploit/payload:** searchsploit, local privesc sweep, `payload_egg_build`
  (mkegg self-extractor — stages in /dev/shm on the target, self-cleans),
  `payload_serve`, `exfil_upserv_start`
- **Capture:** tcpdump/tshark/nc listener sessions
- **Lateral:** `exec_ssh`, `ssh_key_setup` (engagement keypairs in `loot/keys/`),
  SOCKS tunnels (`via=`), tor routing (`tor=1`, `tor_status`, `tor_new_circuit`)
- **C2 (gsocket):** `c2_gs_secret` / `c2_gs_deploy` (auto-deploy to target
  `/dev/shm`, masqueraded, self-restarting watchdog) / `c2_gs_shell` /
  `c2_gs_socks_start` / `c2_gs_list`
- **Stealth (target-side, over SSH):** `stealth_shred`, `stealth_logclean`
  (pattern scrub + mtime restore), `stealth_timestomp` (original mtime
  recorded for restoration), `stealth_hide_pid` (/proc over-mount) — all
  recorded in the brain Cleanup Checklist
- **Ops:** `engagement_report`, `loot_seal`, `opsec_cleanup`, sessions,
  profiles (`profile_list`/`profile_check`)
- **Memory:** `brain_read`/`brain_write`/`brain_append`,
  `mission_read`/`mission_begin`, targets, `loot_path`
- **Knowledge:** `tradecraft_read` (technique guides by number or name),
  `playbook_read` (engagement playbooks)

## Loopback dry-run (no real target, no API spend)

```bash
sudo systemctl start ssh              # loopback stand-in (key in ~/.ssh/id_ed25519)
node gui/test/mock-llm.mjs            # 4-call smoke test on :9911
node gui/test/mock-fullchain.mjs      # full chain: recon → foothold → root → C2 → exfil → cleanup
```

Point `COBRA_BRAIN_PATH` at a throwaway brain (e.g. `brain/BRAIN.dryrun.md`)
and scope at `127.0.0.1/32` so the real brain/scope stay untouched.

## Security notes

- GUI binds 127.0.0.1 with no auth — don't expose it; SSH-forward instead.
- Keys/secrets live only in `~/.config/*` (0600) and `loot/keys/`; tool state
  stores 4-char labels, never secrets.
- The scope guard is server-side: out-of-scope targets are refused by
  `cobra-mcp.js` no matter which client asks.

### 🦎 CHAMELEON — what the LLM API provider sees

Every agent turn sends your API key (unavoidable), HTTP headers, the tool
schemas, and the conversation to the model provider. CHAMELEON shrinks the
first and third of those; it is **on by default** in the GUI and CLI:

- **Header shroud** — no `HTTP-Referer` at all; `X-Title` and `User-Agent`
  carry a random per-session codename from reptile+alien wordlists
  (`xeno-taipan-9f2c`) instead of "Skylord Console" / "CobraStrike" / `node`.
- **Tool veil** — the provider sees neutral aliases (`stealth_shred` →
  `file_purge`, `c2_gs_deploy` → `channel_open`, `recon_fast_scan` →
  `survey_quick`) and sanitized schemas (`target`→host, `beacon`→channel,
  tool-brand names removed) instead of the red-team runbook. Tool calls are
  de-aliased on return (unknown names pass through, so nothing breaks); the
  operator UI, logs, brain and loot always show **real** names.

Knobs: GUI Settings → 🦎 CHAMELEON (shows your session codename), or config
`chameleon: { headers, veil }` (`~/.config/skylord/config.json` /
`~/.config/cobra/config.json`). Env: `COBRA_CHAMELEON=0` (all off),
`COBRA_CHAMELEON_VEIL=0` (veil only), `COBRA_CHAMELEON_NAME=<n>` (pin a name).

**Honest limit:** conversation *content* — mission text, brain, loot output —
still flows to the provider. For full privacy point the tiers at a local
model (Ollama / llama.cpp / LM Studio).

Verify: `node gui/test/chameleon-check.mjs` (coverage, denylist over a live
`tools/list`, cobra.js sync) and `node gui/test/chameleon-e2e.mjs` (captures
the real wire in both modes against the mock — no API key, no spend).

## License & responsible use

[MIT](LICENSE) — authorized lab use only. See [SECURITY.md](SECURITY.md) for
the use policy and how to report vulnerabilities privately.
