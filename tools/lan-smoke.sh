#!/usr/bin/env bash
# LAN smoke for Tempo: GET /healthz, validate JSON/schema/engine, optionally
# probe deep API endpoints, and check the LAN bind address when ss can see the
# listener. Run from the host and from a second LAN device.
set -euo pipefail
IFS=$'\n\t'

CHESS_HOST="${CHESS_HOST:-192.168.100.204}"
CHESS_PORT="${CHESS_PORT:-8791}"
MIN_SCHEMA="${CHESS_MIN_SCHEMA:-3}"
ALLOW_NO_ENGINE=0
DEEP=0
DRY_RUN=0

fails=0
warns=0
pass() { printf 'PASS  %s\n' "$*"; }
warn() { warns=$((warns + 1)); printf 'WARN  %s\n' "$*"; }
fail() { fails=$((fails + 1)); printf 'FAIL  %s\n' "$*"; }

usage() {
  cat <<'EOF'
Usage: tools/lan-smoke.sh [--host ADDR_OR_NAME] [--port PORT] [--min-schema N]
                          [--allow-any-bind] [--allow-no-engine] [--deep] [--dry-run]

Probes http://HOST:PORT/healthz (default 192.168.100.204:8791), validates the
JSON (status ok, db ready at schema >= N, engine ok when reported, pool workers
alive), and on the host verifies via ss that the listener is either the exact
HOST:PORT bind or a wildcard listener on PORT (0.0.0.0:PORT, the host unit
bind so powerdesk, powerdesk.local and the LAN IP all work). --allow-any-bind
is accepted for compatibility; wildcard listeners are already accepted. --deep
additionally probes /api/toolbox/info, /api/games and /api/export/games for
offline/export and backup inventory checks. --allow-no-engine downgrades a
missing engine to a warning. Warnings do not fail the run; a failed probe or
bind mismatch does.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --host) CHESS_HOST=${2:?--host requires an address}; shift 2 ;;
    --port) CHESS_PORT=${2:?--port requires a number}; shift 2 ;;
    --min-schema) MIN_SCHEMA=${2:?--min-schema requires a number}; shift 2 ;;
    --allow-any-bind) shift ;;
    --allow-no-engine) ALLOW_NO_ENGINE=1; shift ;;
    --deep) DEEP=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "lan-smoke: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$CHESS_PORT" in
  ''|*[!0-9]*) echo "lan-smoke: --port must be numeric, got '$CHESS_PORT'" >&2; exit 2 ;;
esac
case "$MIN_SCHEMA" in
  ''|*[!0-9]*) echo "lan-smoke: --min-schema must be numeric, got '$MIN_SCHEMA'" >&2; exit 2 ;;
esac
case "$CHESS_HOST" in
  ''|*[[:space:]]*) echo "lan-smoke: --host must be a non-empty address" >&2; exit 2 ;;
esac
for tool in curl python3; do
  command -v "$tool" >/dev/null 2>&1 || { echo "lan-smoke: missing required tool: $tool" >&2; exit 2; }
done

url="http://${CHESS_HOST}:${CHESS_PORT}/healthz"
if [ "$DRY_RUN" -eq 1 ]; then
  printf 'would GET %s and require HTTP 200 JSON status=ok/db ready schema>=%s/engine ok (when present)/pool workers alive\n' "$url" "$MIN_SCHEMA"
  printf 'would check ss -ltn local listener matches %s:%s or is a wildcard listener on %s\n' "$CHESS_HOST" "$CHESS_PORT" "$CHESS_PORT"
  if [ "$DEEP" -eq 1 ]; then
    printf 'would GET /api/toolbox/info, /api/games, /api/export/games and /api/progress/export for deep checks\n'
  fi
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

details=""
if details=$(python3 - "$tmp/body" "$MIN_SCHEMA" "$ALLOW_NO_ENGINE" 2>&1 <<'PY'
import json
import sys

path, min_schema, allow_no_engine = sys.argv[1], int(sys.argv[2]), sys.argv[3] == "1"

try:
    payload = json.load(open(path, encoding="utf-8"))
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
db_detail = payload.get("db_detail") if isinstance(payload.get("db_detail"), dict) else {}
schema = db_detail.get("schema_version")
if schema is None:
    if min_schema > 0:
        print(f"schema_version missing from db_detail (expected >= {min_schema})", file=sys.stderr)
        raise SystemExit(1)
elif isinstance(schema, bool) or not isinstance(schema, int) or schema < min_schema:
    print(f"schema_version={schema!r} (expected >= {min_schema})", file=sys.stderr)
    raise SystemExit(1)

engine = payload.get("engine")
engine_state = "absent"
engine_rc = 0
if isinstance(engine, dict) and "ok" in engine:
    if engine.get("ok") is True:
        engine_state = "ok"
    elif allow_no_engine:
        engine_state = "absent"
        engine_rc = 3
    else:
        print(f"engine={engine!r} (expected ok=true; use --allow-no-engine to warn)", file=sys.stderr)
        raise SystemExit(1)
pools = engine.get("pools") if isinstance(engine, dict) else None
if isinstance(pools, dict):
    for pool_name, pool in pools.items():
        if not isinstance(pool, dict):
            continue
        if pool.get("worker_alive") is not True:
            print(f"engine pool {pool_name} worker is not alive", file=sys.stderr)
            raise SystemExit(1)
        pool_engine = pool.get("engine")
        if isinstance(pool_engine, dict) and pool_engine.get("alive") is not True:
            print(f"engine pool {pool_name} engine process is not alive", file=sys.stderr)
            raise SystemExit(1)
print(f"version={payload.get('version', 'unknown')} db={db} schema={schema} engine={engine_state}")
raise SystemExit(engine_rc)
PY
); then
  pass "health: $details"
else
  rc=$?
  if [ "$rc" -eq 3 ]; then
    warn "health: $details (engine not available; allowed by --allow-no-engine)"
  else
    fail "health payload invalid from $url: $details"
    exit 1
  fi
fi
latency_ms=$(python3 -c 'import sys; print(round(float(sys.argv[1]) * 1000))' "$time_total")
if [ "$latency_ms" -gt 100 ]; then
  warn "latency: /healthz took ${latency_ms}ms (quality bar <100ms)"
else
  pass "latency: /healthz ${latency_ms}ms"
fi

if [ "$DEEP" -eq 1 ]; then
  base="http://${CHESS_HOST}:${CHESS_PORT}"
  deep_probe() {
    label=$1
    path=$2
    validator=$3
    out="$tmp/deep-$label.json"
    meta_deep=""
    if ! meta_deep=$(curl --noproxy '*' -sS --max-time 10 -o "$out" -w '%{http_code}' "$base$path" 2>"$tmp/deep.err"); then
      fail "deep $label: GET $path failed: $(tr '\n' ' ' < "$tmp/deep.err")"
      return
    fi
    if [ "$meta_deep" != "200" ]; then
      fail "deep $label: GET $path returned status $meta_deep (expected 200)"
      return
    fi
    deep_details=""
    if deep_details=$(python3 - "$out" "$validator" "$MIN_SCHEMA" 2>&1 <<'PY'
import json
import sys

path, validator, min_schema = sys.argv[1], sys.argv[2], int(sys.argv[3])
try:
    data = json.load(open(path, encoding="utf-8"))
except Exception as exc:  # noqa: BLE001
    print(f"invalid JSON: {exc}", file=sys.stderr)
    raise SystemExit(1)

if validator == "toolbox":
    if not isinstance(data, dict):
        raise SystemExit("toolbox payload is not an object")
    app = data.get("app") or {}
    if app.get("name") != "Tempo" or not app.get("version"):
        raise SystemExit("app name/version missing")
    info = data.get("data") or {}
    schema = info.get("schema_version")
    if not isinstance(schema, int) or schema < min_schema:
        raise SystemExit(f"toolbox schema_version={schema!r} (expected >= {min_schema})")
    if str(info.get("journal_mode", "")).lower() != "wal":
        raise SystemExit(f"journal_mode={info.get('journal_mode')!r} (expected wal)")
    backups = info.get("backups")
    if not isinstance(backups, dict) or "snapshots" not in backups or "dir" not in backups:
        raise SystemExit("backup inventory missing")
    if not isinstance(backups.get("migration_history"), list):
        raise SystemExit("migration_history missing")
    print(f"version={app.get('version')} schema={schema} backups={len(backups.get('snapshots') or [])}")
elif validator == "games":
    if not isinstance(data, dict) or not isinstance(data.get("games"), list) or not isinstance(data.get("total"), int):
        raise SystemExit("games listing shape invalid")
    print(f"total={data['total']} returned={len(data['games'])}")
elif validator == "games-export":
    if not isinstance(data, dict) or data.get("schema") != "tempo.games.v1" or not isinstance(data.get("games"), list):
        raise SystemExit("games export shape invalid")
    print(f"schema={data['schema']} count={data.get('count')}")
elif validator == "progress-export":
    if not isinstance(data, dict) or data.get("schema") != "tempo.progress.v1" or not isinstance(data.get("data"), dict):
        raise SystemExit("progress export shape invalid")
    print(f"schema={data['schema']} empty={data['data'].get('empty')}")
else:
    raise SystemExit(f"unknown validator: {validator}")
PY
); then
      pass "deep $label: $deep_details"
    else
      fail "deep $label: $deep_details"
    fi
  }
  deep_probe toolbox /api/toolbox/info toolbox
  deep_probe games '/api/games?limit=1' games
  deep_probe games_export '/api/export/games?format=json&limit=1' games-export
  deep_probe progress_export '/api/progress/export?format=json' progress-export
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
    elif [ "$wildcard" -eq 1 ]; then
      pass "bind: wildcard listener ($addrs) accepts $CHESS_HOST:$CHESS_PORT"
    else
      fail "bind: listener(s) $addrs do not match expected $expected or a wildcard on $CHESS_PORT"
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
