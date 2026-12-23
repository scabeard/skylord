# Playbook — Tor / .onion testing

Working against v3 onion services from the operator box: what routes where, why
it "seems to fail", and the exact recipes that work. Everything here applies to
**authorized, in-scope** targets — `.onion` must be a scope token and every
network call needs `tor=1`.

## Gates (all must hold)

1. `COBRA_ENABLE_PROXY=1` on the server — the tor gate (own axis, independent of
   `COBRA_ALLOW_INTERNET`).
2. `.onion` in `COBRA_ALLOWED_SCOPE` — one token covers all onion hosts.
3. A running tor daemon: `systemctl start tor` → SOCKS on `127.0.0.1:9050`
   (override with `COBRA_PROXY=socks5h://host:port`).
4. `tor=1` per call — `.onion` without it is refused (not directly routable).

## Flow

1. **Diagnose first** — `tor_status`. Passive: gate state, SOCKS listener probe,
   tor version, control-port state. Active: `tor_status probe=http://<v3>.onion/`
   fetches through the SOCKS port. This one call separates the three failure
   families (daemon / circuit / target) before you burn time.
2. **Cheap first look** — `web_fetch url=http://<v3>.onion/ tor=1` → status line,
   headers, `<title>`, full response in loot. Native `socks5h` (curl resolves
   *through* tor). Default max-time is 120s over tor — rendezvous alone can take
   30–60s on a cold circuit.
3. **Recon** — `recon_fast_scan target=<v3>.onion tor=1`, then
   `recon_service_scan ports=... tor=1`. Routed nmap auto-switches to
   `-sT -T3 --max-retries 2 --proxies socks4://…` (see "Why it fails" #2).
   Expect minutes, not seconds. UDP can't ride tor — `recon_udp_scan` refuses.
4. **Web** — `web_dir_brute` (ffuf `-x`, `-timeout 30`, 20 threads),
   `web_vuln_scan` (nikto `-timeout 30` via proxychains), `web_sql_inject`
   (sqlmap native `--proxy socks5h://`, `--timeout 30 --retries 2`).
5. **Creds** — `creds_brute ... tor=1` (hydra via proxychains, throttled to
   `-t 2 -w 30` — one circuit is the bottleneck, more tasks = more timeouts).
6. **Mid-test collapse** — everything tor-routed suddenly failing while
   `tor_status` (passive) is green → bad circuit. `tor_new_circuit`, wait ~10s
   (tor rate-limits NEWNYM), retry. Needs the ControlPort setup below.

## Why it fails — symptom → cause

| Symptom | Cause | Fix |
|---|---|---|
| `Could not resolve host` (shell_run curl) | curl resolved `.onion` via system DNS — no tor routing at all, or `-x socks5://` (local DNS) instead of `socks5h://` | `web_fetch tor=1`; or `curl --proxy socks5h://127.0.0.1:9050`. shell_run now refuses unrouted `.onion` commands |
| nmap: every port `filtered` / host down, instantly | `-sS` (root default) uses raw sockets → **bypasses** the SOCKS proxy entirely; packets egress directly and die | Fixed in-tool: routed scans force `-sT`. Hand-rolled: `nmap -sT -Pn --proxies socks4://127.0.0.1:9050` |
| nmap: ports flap open↔filtered between runs | `-T4` retransmit storms on a 3-hop circuit | Fixed in-tool: routed scans use `-T3 --max-retries 2` |
| ffuf/nikto/gobuster: zero hits, but site is up | default per-request timeout (10s) < circuit latency | Fixed in-tool (30s when tor=1). Hand-rolled: `ffuf -timeout 30`, `gobuster --timeout 30s`, `nikto -timeout 30` |
| Everything times out, including tor_status probe | tor bootstrap stuck (clock skew! censored network) or daemon down | `timedatectl` (sync clock), `systemctl restart tor`, re-run `tor_status` |
| Worked, then suddenly 100% failures | stale/bad exit or rendezvous circuit | `tor_new_circuit` → wait 10s → retry |
| `ONION ROUTING REQUIRED` / scope refusal | missing `tor=1`, or `.onion` not in `COBRA_ALLOWED_SCOPE`, or `COBRA_ENABLE_PROXY=0` | gates section above |

## Hand-rolled recipes (shell_run, when you must)

```bash
# curl — the ONLY correct form (socks5h = tor resolves the name):
curl --proxy socks5h://127.0.0.1:9050 --max-time 120 -sS -i http://<v3>.onion/

# anything without native proxy support:
torsocks curl -sS http://<v3>.onion/            # LD_PRELOAD hook
proxychains4 -q nikto -h http://<v3>.onion/     # /etc/proxychains4.conf → socks5 9050

# nmap by hand (NEVER plain proxychains nmap as root — see matrix):
nmap -sT -Pn -T3 --max-retries 2 --proxies socks4://127.0.0.1:9050 -p 80,443 <v3>.onion
```

Without a routing keyword (`socks5h`/`torsocks`/`proxychains`) `shell_run`
refuses bare `.onion` commands — that refusal is the guard working, not a bug.

## ControlPort setup (one-time, enables tor_new_circuit)

```bash
PW=$(head -c 24 /dev/urandom | base64)          # pick a password
echo "COBRA_TOR_CONTROL_PASSWORD=$PW" | sudo tee -a ~/.config/cobra/credentials
sudo sh -c "cat >> /etc/tor/torrc" <<EOF
ControlPort 9051
HashedControlPassword $(tor --hash-password "$PW" | tail -1)
EOF
sudo systemctl reload tor
```

Server env: `COBRA_TOR_CONTROL=127.0.0.1:9051` (default) +
`COBRA_TOR_CONTROL_PASSWORD`. Password auth is used (hex-encoded on the wire) —
cookie auth would require the server to read root-only
`/run/tor/control.authcookie`.

## OPSEC notes

- Exit-node egress for *clearnet* hosts via `tor=1` satisfies the egress gate —
  it is still traffic leaving the lab. Keep targets in scope; prefer onion
  services over scanning clearnet through exits.
- tor circuits are shared per-process: parallel tools share guard/exit. Heavy
  ffuf + nikto at once degrades both — serialize noisy tools over tor.
- `.onion` v3 addresses are self-authenticating; TLS warnings on `https://`
  onions are common (self-signed) — `web_fetch insecure=1` when appropriate.