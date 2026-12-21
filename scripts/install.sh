#!/usr/bin/env bash
# SKYLORD installer — prepares any Parrot OS (Debian-based) box to run the
# CobraStrike MCP server + SKYLORD console. Idempotent: safe to re-run.
#
#   scripts/install.sh              # core toolchain (what the 62 tools probe for)
#   scripts/install.sh --wireless   # + wireless profile binaries
#   scripts/install.sh --ad         # + Active Directory profile binaries
#   scripts/install.sh --exploit    # + metasploit-framework (BIG)
#   scripts/install.sh --webplus    # + wpscan, mitmproxy
#   scripts/install.sh --all        # everything above
#
# Package names mirror TOOL_MAP in cobra-mcp.js — keep them in sync.
set -uo pipefail

RED=$'\033[31m'; GRN=$'\033[32m'; YLW=$'\033[33m'; BLU=$'\033[34m'; RST=$'\033[0m'
info() { echo "${BLU}[*]${RST} $*"; }
ok()   { echo "${GRN}[+]${RST} $*"; }
warn() { echo "${YLW}[!]${RST} $*"; }
err()  { echo "${RED}[-]${RST} $*"; }

CORE_PKGS=(
  nmap dnsutils whois ffuf gobuster nikto sqlmap hydra john hashcat
  exploitdb tcpdump tshark netcat-openbsd socat
  openssh-client openssh-server sshpass proxychains4 tor gsocket
  python3 curl wget perl git peass gnupg
)
WIRELESS_PKGS=(bettercap hcxdumptool reaver bully kismet aircrack-ng)
AD_PKGS=(python3-impacket impacket-scripts responder netexec bloodhound.py)
EXPLOIT_PKGS=(metasploit-framework)
WEBPLUS_PKGS=(wpscan mitmproxy)

WANT=()
for arg in "$@"; do
  case "$arg" in
    --wireless) WANT+=(wireless) ;;
    --ad)       WANT+=(ad) ;;
    --exploit)  WANT+=(exploit) ;;
    --webplus)  WANT+=(webplus) ;;
    --all)      WANT+=(wireless ad exploit webplus) ;;
    -h|--help)  sed -n '2,13p' "$0"; exit 0 ;;
    *) warn "unknown flag: $arg (ignored)" ;;
  esac
done

PKGS=("${CORE_PKGS[@]}")
for w in "${WANT[@]:-}"; do
  [ -n "$w" ] || continue
  case "$w" in
    wireless) PKGS+=("${WIRELESS_PKGS[@]}") ;;
    ad)       PKGS+=("${AD_PKGS[@]}") ;;
    exploit)  PKGS+=("${EXPLOIT_PKGS[@]}") ;;
    webplus)  PKGS+=("${WEBPLUS_PKGS[@]}") ;;
  esac
done

# --- sudo -------------------------------------------------------------------
if [ "$(id -u)" -ne 0 ]; then
  SUDO=sudo
  sudo -v || { err "sudo required for apt"; exit 1; }
else
  SUDO=""
fi

# --- apt --------------------------------------------------------------------
info "updating apt indexes…"
$SUDO env DEBIAN_FRONTEND=noninteractive apt-get update -qq || warn "apt update failed — continuing with cached indexes"

declare -a FAILED=()
info "installing ${#PKGS[@]} packages (per-package, failures don't abort)…"
for pkg in "${PKGS[@]}"; do
  if dpkg -s "$pkg" >/dev/null 2>&1; then
    ok "$pkg (already installed)"
  elif $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$pkg" >/dev/null 2>&1; then
    ok "$pkg"
  else
    warn "$pkg — install failed (not fatal; cobra-mcp will mark related tools MISSING)"
    FAILED+=("$pkg")
  fi
done

# --- node.js >= 18 ----------------------------------------------------------
node_ok() { command -v node >/dev/null 2>&1 && [ "$(node -e 'process.stdout.write(String(process.versions.node.split(".")[0]))')" -ge 18 ]; }
if node_ok; then
  ok "node $(node --version)"
else
  warn "node >= 18 missing — installing nodejs from apt…"
  $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs >/dev/null 2>&1 || true
  if node_ok; then ok "node $(node --version)"; else err "node >= 18 still unavailable — the console will NOT run"; FAILED+=("nodejs"); fi
fi

# --- verification table (mirrors the cobra-mcp capability probe) ------------
echo
info "capability check (what cobra-mcp will see):"
BINS=(nmap dig whois ffuf gobuster nikto sqlmap hydra john hashcat searchsploit
      tcpdump tshark nc socat ssh sshpass proxychains4 tor gs-netcat python3
      curl wget perl git linpeas gpg node)
MISSING=()
for b in "${BINS[@]}"; do
  if command -v "$b" >/dev/null 2>&1; then
    printf "  ${GRN}✓${RST} %-14s %s\n" "$b" "$(command -v "$b")"
  else
    printf "  ${RED}✗${RST} %-14s %s\n" "$b" "missing"
    MISSING+=("$b")
  fi
done

# --- summary + next steps ----------------------------------------------------
echo
if [ "${#FAILED[@]}" -eq 0 ] && [ "${#MISSING[@]}" -eq 0 ]; then
  ok "this box is fully prepped for SKYLORD"
else
  [ "${#FAILED[@]}" -gt 0 ]   && warn "packages that failed: ${FAILED[*]}"
  [ "${#MISSING[@]}" -gt 0 ]  && warn "binaries missing:     ${MISSING[*]}"
  info "missing pieces are non-fatal — cobra-mcp degrades per-tool and reports them in the console's capabilities view"
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cat <<EOF

${GRN}Next steps${RST}
  1. Add an OpenRouter key:  GUI → Settings, or
     mkdir -p ~/.config/cobra && echo 'OPENROUTER_API_KEY=sk-or-…' > ~/.config/cobra/credentials && chmod 600 ~/.config/cobra/credentials
  2. Launch the console:     ${ROOT}/scripts/skylord-gui.sh
  3. Set the scope + gates in the MCP panel (loopback dry-run: 127.0.0.1/32)
  4. Optional loopback test target: sudo systemctl start ssh
     then dry-run with: node ${ROOT}/gui/test/mock-fullchain.mjs
EOF

