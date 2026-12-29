#!/usr/bin/env bash
# LAN smoke for Tempo: GET /healthz, validate JSON, and check the LAN bind address
# when ss can see the listener. Run from the host and from a second LAN device.
set -euo pipefail
IFS=$'\n\t'

CHESS_HOST="${CHESS_HOST:-192.168.100.204}"
CHESS_PORT="${CHESS_PORT:-8791}"
ALLOW_ANY_BIND=0
DRY_RUN=0

fails=0
warns=0
pass() { printf 'PASS  %s\n' "$*"; }
warn() { warns=$((warns + 1)); printf 'WARN  %s\n' "$*"; }
fail() { fails=$((fails + 1)); printf 'FAIL  %s\n' "$*"; }

usage() {
  cat <<'EOF'
Usage: tools/lan-smoke.sh [--host IP] [--port PORT] [--allow-any-bind] [--dry-run]

Probes http://HOST:PORT/healthz (default 192.168.100.204:8791), validates the
JSON (status ok, db ready, engine ok when reported), and on the host verifies
via ss that the listener is bound to the explicit LAN address rather than a
wildcard. Warnings do not fail the run; a failed probe or bind mismatch does.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --host) CHESS_HOST=${2:?--host requires an address}; shift 2 ;;
    --port) CHESS_PORT=${2:?--port requires a number}; shift 2 ;;
    --allow-any-bind) ALLOW_ANY_BIND=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "lan-smoke: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$CHESS_PORT" in
  ''|*[!0-9]*) echo "lan-smoke: --port must be numeric, got '$CHESS_PORT'" >&2; exit 2 ;;
esac
for tool in curl python3; do
  command -v "$tool" >/dev/null 2>&1 || { echo "lan-smoke: missing required tool: $tool" >&2; exit 2; }
done

url="http://${CHESS_HOST}:${CHESS_PORT}/healthz"
if [ "$DRY_RUN" -eq 1 ]; then
  printf 'would GET %s and require HTTP 200 JSON status=ok/db ready/engine ok (when present)\n' "$url"
  printf 'would check ss -ltn local listener matches %s:%s (wildcard requires --allow-any-bind)\n' "$CHESS_HOST" "$CHESS_PORT"
  exit 0
fi

tmp=$(mktemp -d "${TMPDIR:-/tmp}/tempo-smoke.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

meta=""
if ! meta=$(curl --noproxy '*' -sS --max-time 5 -o "$tmp/body" -w '%{http_code} %{time_total}' "$url" 2>"$tmp/curl.err"); then
  fail "HTTP GET $url failed: $(tr '\n' ' ' < "$tmp/curl.err")"
  exit 1
fi
code=${meta%% *}
time_total=${meta##* }
if [ "$code" != "200" ]; then
  fail "HTTP GET $url returned status $code (expected 200)"
  exit 1
fi

if ! details=$(python3 - "$tmp/body" 2>&1 <<'PY'
import json
import sys

try:
    payload = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception as exc:  # noqa: BLE001 - report malformed health payload
    print(f"invalid JSON: {exc}", file=sys.stderr)
    raise SystemExit(1)
if not isinstance(payload, dict):
    print("health payload is not a JSON object", file=sys.stderr)
    raise SystemExit(1)
if payload.get("status") != "ok":
    print(f"status={payload.get('status')!r} (expected 'ok')", file=sys.stderr)
    raise SystemExit(1)
db = payload.get("db")
if db in ("missing", "error", False, None):
    print(f"db={db!r} (expected ready/ok)", file=sys.stderr)
    raise SystemExit(1)
engine = payload.get("engine")
engine_state = "absent"
if isinstance(engine, dict) and "ok" in engine:
    if engine.get("ok") is not True:
        print(f"engine={engine!r} (expected ok=true)", file=sys.stderr)
        raise SystemExit(1)
    engine_state = "ok"
print(f"version={payload.get('version', 'unknown')} db={db} engine={engine_state}")
PY
); then
  fail "health payload invalid from $url: $details"
  exit 1
fi
latency_ms=$(python3 -c 'import sys; print(round(float(sys.argv[1]) * 1000))' "$time_total")
if [ "$latency_ms" -gt 100 ]; then
  warn "latency: /healthz took ${latency_ms}ms (quality bar <100ms)"
else
  pass "latency: /healthz ${latency_ms}ms"
fi

if command -v ss >/dev/null 2>&1; then
  listeners=$(ss -ltn 2>/dev/null | tail -n +2 | awk -v p=":$CHESS_PORT" '$4 ~ p "$" {print $4}' || true)
  if [ -z "$listeners" ]; then
    warn "bind: ss shows no listener for port $CHESS_PORT in this namespace (second device or sandbox); HTTP probe above is authoritative"
  else
    expected="${CHESS_HOST}:${CHESS_PORT}"
    case "$CHESS_HOST" in
      *:*) expected="[${CHESS_HOST}]:${CHESS_PORT}" ;;
    esac
    match=0
    wildcard=0
    addrs=""
    while IFS= read -r addr; do
      [ -n "$addr" ] || continue
      addrs="${addrs}${addrs:+, }${addr}"
      case "$addr" in
        "$expected") match=1 ;;
        0.0.0.0:"$CHESS_PORT"|"[::]:${CHESS_PORT}"|\*:"$CHESS_PORT") wildcard=1 ;;
      esac
    done <<< "$listeners"
    if [ "$match" -eq 1 ]; then
      pass "bind: listener $expected"
    elif [ "$wildcard" -eq 1 ] && [ "$ALLOW_ANY_BIND" -eq 1 ]; then
      pass "bind: wildcard listener allowed ($addrs)"
    elif [ "$wildcard" -eq 1 ]; then
      fail "bind: wildcard listener ($addrs); expected explicit $expected (use --allow-any-bind to accept)"
    else
      fail "bind: listener(s) $addrs do not match expected $expected"
    fi
  fi
else
  warn "bind: ss not found; skipped listener address check"
fi

if [ "$fails" -gt 0 ]; then
  printf '\nFAIL lan-smoke: %d failed, %d warnings\n' "$fails" "$warns"
  exit 1
fi
printf 'PASS lan-smoke: GET %s status=200 latency_ms=%s %s (%d warnings)\n' "$url" "$latency_ms" "$details" "$warns"
