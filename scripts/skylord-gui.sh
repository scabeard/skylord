#!/usr/bin/env bash
# SKYLORD console launcher — serves the GUI on loopback and opens a browser.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${SKYLORD_PORT:-7737}"
HOST="${SKYLORD_HOST:-127.0.0.1}"

echo "[skylord] starting console on http://${HOST}:${PORT} (Ctrl-C to stop)"
( sleep 1.2; command -v xdg-open >/dev/null && xdg-open "http://${HOST}:${PORT}" >/dev/null 2>&1 || true ) &
exec node "$ROOT/gui/server.mjs" --host "$HOST" --port "$PORT"
