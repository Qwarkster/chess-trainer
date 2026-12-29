#!/usr/bin/env bash
# Probe host readiness for Tempo: python3/node/chromium cache/port/engine/linger.
set -euo pipefail
IFS=$'\n\t'

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/.." && pwd)

CHESS_HOST="${CHESS_HOST:-192.168.100.204}"
PORT_FIXED=0
if [ -n "${CHESS_PORT:-}" ]; then PORT_FIXED=1; fi
CHESS_PORT="${CHESS_PORT:-8791}"
PORT_MIN=8791
PORT_MAX=8799
CHESS_DATA_DIR="${CHESS_DATA_DIR:-$HOME/.local/share/chess-trainer}"
CHESS_ENGINE_PATH="${CHESS_ENGINE_PATH:-$REPO_ROOT/vendor/stockfish/stockfish}"
SF_BINARY_SHA256="0f83d24cc46d2c66c60f16001af5444873bc112b7d028594513426894c12da19"
PLAYWRIGHT_CACHE="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"

passes=0
warns=0
fails=0
pass() { passes=$((passes + 1)); printf 'PASS  %s\n' "$*"; }
warn() { warns=$((warns + 1)); printf 'WARN  %s\n' "$*"; }
fail() { fails=$((fails + 1)); printf 'FAIL  %s\n' "$*"; }
info() { printf 'INFO  %s\n' "$*"; }

case "$CHESS_PORT" in
  ''|*[!0-9]*)
    fail "port: CHESS_PORT is not numeric: $CHESS_PORT"
    CHESS_PORT=8791
    PORT_FIXED=0
    ;;
esac

if command -v python3 >/dev/null 2>&1; then
  pybin=$(command -v python3)
  pyver=$(python3 -c 'import sys; print(".".join(map(str, sys.version_info[:3])))')
  if python3 -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 12) else 1)'; then
    sqlitever=$(python3 -c 'import sqlite3; print(sqlite3.sqlite_version)')
    pass "python3: $pyver ($pybin), sqlite $sqlitever"
  else
    fail "python3: $pyver ($pybin) is older than 3.12"
  fi
else
  fail "python3: not found on PATH"
fi

if command -v node >/dev/null 2>&1; then
  nodever=$(node --version 2>/dev/null || printf 'unknown')
  major=${nodever#v}
  major=${major%%.*}
  case "$major" in
    ''|*[!0-9]*) fail "node: unreadable version ($nodever)" ;;
    *)
      if [ "$major" -ge 18 ]; then
        pass "node: $nodever ($(command -v node))"
      else
        fail "node: $nodever is older than 18"
      fi
      ;;
  esac
else
  fail "node: not found on PATH"
fi

shopt -s nullglob
chromium_bins=("$PLAYWRIGHT_CACHE"/chromium_headless_shell-*/chrome-linux/headless_shell)
shopt -u nullglob
found_chromium=""
for bin in "${chromium_bins[@]}"; do
  if [ -x "$bin" ]; then
    found_chromium="$bin"
    break
  fi
done
if [ -n "$found_chromium" ]; then
  cver=$("$found_chromium" --version 2>/dev/null | head -n 1 || true)
  pass "chromium: cached headless shell present: $found_chromium (${cver:-version output unavailable})"
else
  fail "chromium: no cached headless_shell under $PLAYWRIGHT_CACHE/chromium_headless_shell-*/chrome-linux/headless_shell"
fi

listeners=""
if command -v ss >/dev/null 2>&1; then
  listeners=$(ss -ltn 2>/dev/null | tail -n +2 || true)
  if [ -z "$listeners" ] && command -v systemd-run >/dev/null 2>&1; then
    host_listeners=$(systemd-run --user --wait --pipe --collect ss -ltn 2>/dev/null | grep -E '^LISTEN' || true)
    if [ -n "$host_listeners" ]; then
      listeners="$host_listeners"
      info "port: direct ss saw no listeners; using host-namespace ss via systemd-run"
    fi
  fi
else
  warn "port: ss not found; using loopback bind probe only"
fi
visible=$(printf '%s\n' "$listeners" | grep -c . || true)

port_busy() {
  local p=$1
  if printf '%s\n' "$listeners" | grep -Eq "[:.]${p}([[:space:]]|$)"; then
    return 0
  fi
  if python3 - "$p" <<'PY'
import socket
import sys

port = int(sys.argv[1])
sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
try:
    sock.bind(("127.0.0.1", port))
except OSError:
    raise SystemExit(0)
finally:
    sock.close()
raise SystemExit(1)
PY
  then
    return 0
  fi
  return 1
}

selected=""
if [ "$PORT_FIXED" -eq 1 ]; then
  if port_busy "$CHESS_PORT"; then
    fail "port: CHESS_PORT=$CHESS_PORT is busy (candidates $PORT_MIN-$PORT_MAX)"
    selected="$CHESS_PORT"
  else
    selected="$CHESS_PORT"
    pass "port: $selected free (listeners visible to ss: $visible; range $PORT_MIN-$PORT_MAX)"
  fi
else
  for ((p = PORT_MIN; p <= PORT_MAX; p++)); do
    if ! port_busy "$p"; then
      selected="$p"
      break
    fi
  done
  if [ -z "$selected" ]; then
    fail "port: no free port in $PORT_MIN-$PORT_MAX"
    selected="$CHESS_PORT"
  elif [ "$selected" = "$PORT_MIN" ]; then
    pass "port: $selected free (listeners visible to ss: $visible; range $PORT_MIN-$PORT_MAX)"
  else
    warn "port: $PORT_MIN busy; selected next free $selected (range $PORT_MIN-$PORT_MAX)"
  fi
fi
info "bind target for the unit: $CHESS_HOST:$selected"

probe_dir="$CHESS_DATA_DIR"
while [ ! -e "$probe_dir" ] && [ "$probe_dir" != "/" ]; do
  probe_dir=$(dirname "$probe_dir")
done
if [ -d "$probe_dir" ] && [ -w "$probe_dir" ]; then
  pass "state dir: $CHESS_DATA_DIR (nearest existing parent $probe_dir is writable)"
else
  fail "state dir: $CHESS_DATA_DIR is not writable (nearest existing parent $probe_dir)"
fi

if [ ! -f "$CHESS_ENGINE_PATH" ] || [ ! -x "$CHESS_ENGINE_PATH" ]; then
  fail "engine: missing or not executable: $CHESS_ENGINE_PATH (run tools/install-stockfish.sh)"
else
  esha=$(sha256sum "$CHESS_ENGINE_PATH" | awk '{print $1}')
  rc=0
  eout=$(printf 'uci\nisready\nquit\n' | timeout 15 "$CHESS_ENGINE_PATH" 2>&1) || rc=$?
  if [ "$rc" -ne 0 ]; then
    fail "engine: UCI handshake failed (exit $rc): $CHESS_ENGINE_PATH"
  else
    ever=$(printf '%s\n' "$eout" | head -n 1)
    if printf '%s\n' "$eout" | grep -qx 'uciok' && printf '%s\n' "$eout" | grep -qx 'readyok'; then
      pass "engine: $ever; uciok; readyok; $CHESS_ENGINE_PATH"
      if [ "$esha" = "$SF_BINARY_SHA256" ]; then
        pass "engine sha256: $esha (pinned Stockfish 19)"
      else
        warn "engine sha256: $esha (expected pinned $SF_BINARY_SHA256)"
      fi
    else
      fail "engine: missing uciok/readyok from $CHESS_ENGINE_PATH ($ever)"
    fi
  fi
fi

user_name="${USER:-$(id -un)}"
if command -v loginctl >/dev/null 2>&1; then
  lrc=0
  lout=$(loginctl show-user "$user_name" -p Linger 2>&1) || lrc=$?
  if [ "$lrc" -ne 0 ] && printf '%s' "$lout" | grep -qiE 'not been booted|Failed to connect to bus|No data available' && command -v systemd-run >/dev/null 2>&1; then
    lrc=0
    lout=$(systemd-run --user --wait --pipe --collect loginctl show-user "$user_name" -p Linger 2>&1) || lrc=$?
    if [ "$lrc" -eq 0 ]; then
      lout=$(printf '%s\n' "$lout" | grep -E 'Linger=(yes|no)' || true)
    fi
  fi
  if [ "$lrc" -eq 0 ]; then
    case "$lout" in
      *Linger=yes*) pass "linger: enabled for $user_name ($lout)" ;;
      *Linger=no*) fail "linger: disabled for $user_name; run: loginctl enable-linger $user_name" ;;
      *) warn "linger: unexpected output for $user_name: $lout" ;;
    esac
  elif printf '%s' "$lout" | grep -qiE 'not been booted|Failed to connect to bus|No data available'; then
    warn "linger: systemd user bus unavailable in this sandbox; on host run: loginctl show-user $user_name -p Linger (expect yes; if no: loginctl enable-linger $user_name)"
  else
    fail "linger: loginctl failed for $user_name: $lout"
  fi
else
  warn "linger: loginctl not found; on host run: loginctl show-user $user_name -p Linger"
fi

units_ok=1
for unit in \
  deploy/systemd/chess-trainer.service \
  deploy/systemd/chess-trainer-backup.service \
  deploy/systemd/chess-trainer-backup.timer; do
  if [ ! -f "$REPO_ROOT/$unit" ]; then units_ok=0; fi
done
if [ "$units_ok" -eq 1 ]; then
  pass "units: deploy/systemd/chess-trainer.service + backup service/timer present"
else
  warn "units: some deploy/systemd unit files missing under $REPO_ROOT"
fi

printf '\nsummary: %d pass, %d warn, %d fail; selected CHESS_PORT=%s\n' "$passes" "$warns" "$fails" "$selected"
if [ "$fails" -gt 0 ]; then
  exit 1
fi
exit 0
