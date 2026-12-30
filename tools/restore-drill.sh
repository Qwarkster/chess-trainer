#!/usr/bin/env bash
# Restore drill for Tempo: restore the newest snapshot to a scratch dir,
# PRAGMA integrity_check, boot the server on an alternate port against it, and
# smoke /healthz, games, opening lookup, progress record and engine analysis.
set -euo pipefail
IFS=$'\n\t'
umask 077

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/.." && pwd)

DATA_DIR="${CHESS_DATA_DIR:-$HOME/.local/share/chess-trainer}"
BACKUP_DIR_ARG="${CHESS_BACKUP_DIR:-}"
SNAPSHOT=""
PORT="${CHESS_RESTORE_PORT:-8792}"
APP_DIR="$REPO_ROOT"
KEEP_SCRATCH=0
DRY_RUN=0
EXPECT_GAME_ID=""
EXPECT_PROGRESS_KIND=""
EXPECT_PROGRESS_MARKER=""
OPENINGS_DIR_ARG=""
ENGINE_DEPTH="${CHESS_RESTORE_ENGINE_DEPTH:-6}"
scratch=""
server_pid=""

usage() {
  cat <<'EOF'
Usage: tools/restore-drill.sh [--backup-dir DIR] [--snapshot FILE] [--port 8792]
                              [--app-dir DIR] [--data-dir DIR]
                              [--expect-game-id ID] [--expect-progress-kind KIND]
                              [--expect-progress-marker MARKER]
                              [--openings-dir DIR] [--engine-depth N]
                              [--keep-scratch] [--dry-run]

Copies the newest backups/chess-YYYY-MM-DD.db snapshot (or --snapshot) into a
scratch dir, runs PRAGMA integrity_check, starts `python3 -m server.app` on an
alternate port with CHESS_DATA_DIR pointed at the scratch copy, waits for
/healthz, then requires GET /api/games, GET /api/openings/lookup, a progress
event probe and a Stockfish analysis search (POST /api/engine/analyze -> bestmove).
Optional expectations verify a seeded game id and a seeded progress event kind/
payload marker. --openings-dir sets CHESS_OPENINGS_DIR for the scratch server;
--engine-depth sets the analysis depth (default 6). The scratch dir is removed
unless --keep-scratch is given.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --backup-dir) BACKUP_DIR_ARG=${2:?--backup-dir requires a directory}; shift 2 ;;
    --snapshot) SNAPSHOT=${2:?--snapshot requires a file}; shift 2 ;;
    --port) PORT=${2:?--port requires a number}; shift 2 ;;
    --app-dir) APP_DIR=${2:?--app-dir requires a directory}; shift 2 ;;
    --data-dir) DATA_DIR=${2:?--data-dir requires a directory}; shift 2 ;;
    --expect-game-id) EXPECT_GAME_ID=${2:?--expect-game-id requires an id}; shift 2 ;;
    --expect-progress-kind) EXPECT_PROGRESS_KIND=${2:?--expect-progress-kind requires a kind}; shift 2 ;;
    --expect-progress-marker) EXPECT_PROGRESS_MARKER=${2:?--expect-progress-marker requires a marker}; shift 2 ;;
    --openings-dir) OPENINGS_DIR_ARG=${2:?--openings-dir requires a directory}; shift 2 ;;
    --engine-depth) ENGINE_DEPTH=${2:?--engine-depth requires a number}; shift 2 ;;
    --keep-scratch) KEEP_SCRATCH=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "restore-drill: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

BACKUP_DIR="${BACKUP_DIR_ARG:-$DATA_DIR/backups}"

cleanup() {
  local rc=$?
  if [ -n "$server_pid" ] && kill -0 "$server_pid" 2>/dev/null; then
    kill "$server_pid" 2>/dev/null || true
    for ((i = 1; i <= 10; i++)); do
      if ! kill -0 "$server_pid" 2>/dev/null; then break; fi
      sleep 0.2
    done
    if kill -0 "$server_pid" 2>/dev/null; then
      kill -9 "$server_pid" 2>/dev/null || true
    fi
    wait "$server_pid" 2>/dev/null || true
  fi
  if [ -n "$scratch" ]; then
    if [ "$KEEP_SCRATCH" -eq 1 ]; then
      printf 'restore-drill: scratch kept: %s\n' "$scratch"
    else
      rm -rf "$scratch"
    fi
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

for tool in python3 curl; do
  command -v "$tool" >/dev/null 2>&1 || { echo "restore-drill: missing required tool: $tool" >&2; exit 2; }
done
case "$PORT" in
  ''|*[!0-9]*) echo "restore-drill: --port must be numeric, got '$PORT'" >&2; exit 2 ;;
esac
if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  echo "restore-drill: --port out of range: $PORT" >&2
  exit 2
fi
if [ ! -f "$APP_DIR/server/app.py" ]; then
  echo "restore-drill: server not found under --app-dir: $APP_DIR/server/app.py" >&2
  exit 2
fi
case "$ENGINE_DEPTH" in
  ''|*[!0-9]*) echo "restore-drill: --engine-depth must be numeric, got '$ENGINE_DEPTH'" >&2; exit 2 ;;
esac
if [ "$ENGINE_DEPTH" -lt 1 ] || [ "$ENGINE_DEPTH" -gt 40 ]; then
  echo "restore-drill: --engine-depth out of range 1..40: $ENGINE_DEPTH" >&2
  exit 2
fi
if [ -n "$EXPECT_PROGRESS_MARKER" ] && [ -z "$EXPECT_PROGRESS_KIND" ]; then
  echo "restore-drill: --expect-progress-marker requires --expect-progress-kind" >&2
  exit 2
fi
if [ -n "$OPENINGS_DIR_ARG" ] && [ ! -d "$OPENINGS_DIR_ARG" ]; then
  echo "restore-drill: --openings-dir not found: $OPENINGS_DIR_ARG" >&2
  exit 2
fi

if [ -n "$SNAPSHOT" ]; then
  [ -f "$SNAPSHOT" ] || { echo "restore-drill: snapshot not found: $SNAPSHOT" >&2; exit 2; }
else
  shopt -s nullglob
  snapshots=("$BACKUP_DIR"/chess-????-??-??.db)
  shopt -u nullglob
  if [ "${#snapshots[@]}" -eq 0 ]; then
    echo "restore-drill: no snapshots matching $BACKUP_DIR/chess-YYYY-MM-DD.db (run tools/backup.sh first)" >&2
    exit 2
  fi
  SNAPSHOT=$(printf '%s\n' "${snapshots[@]}" | LC_ALL=C sort | tail -n 1)
fi

if ! python3 - "$PORT" <<'PY'
import socket
import sys

port = int(sys.argv[1])
sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
try:
    sock.bind(("127.0.0.1", port))
except OSError as exc:
    print(f"restore-drill: port {port} is not free on 127.0.0.1: {exc}", file=sys.stderr)
    raise SystemExit(1)
finally:
    sock.close()
PY
then
  exit 1
fi

if [ "$DRY_RUN" -eq 1 ]; then
  cat <<EOF
would restore: $SNAPSHOT -> <scratch>/data/chess.db (mode 0600)
would verify: PRAGMA integrity_check on <scratch>/data/chess.db
would start: cd $APP_DIR && CHESS_DATA_DIR=<scratch>/data python3 -m server.app --host 127.0.0.1 --port $PORT
would smoke: GET http://127.0.0.1:$PORT/healthz (db ready, schema at latest, pre-migration backup when upgrading), /api/games, /api/openings/lookup, /api/progress/events and /api/engine/analyze depth=$ENGINE_DEPTH
would check: expect_game_id='${EXPECT_GAME_ID:-<any>}' expect_progress_kind='${EXPECT_PROGRESS_KIND:-<any>}' expect_progress_marker='${EXPECT_PROGRESS_MARKER:-<any>}' openings_dir='${OPENINGS_DIR_ARG:-<app data>}'
would clean up: scratch dir and server process
EOF
  exit 0
fi

scratch=$(mktemp -d "${TMPDIR:-/tmp}/tempo-restore.XXXXXX")
start_ns=$(date +%s%N)
mkdir -p "$scratch/data"
cp "$SNAPSHOT" "$scratch/data/chess.db"
chmod 0600 "$scratch/data/chess.db"
restored_size=$(stat -c '%s' "$scratch/data/chess.db" 2>/dev/null || stat -f '%z' "$scratch/data/chess.db")
printf 'restore-drill: snapshot=%s size=%s scratch_db=%s\n' "$SNAPSHOT" "$restored_size" "$scratch/data/chess.db"

snapshot_schema=$(python3 - "$scratch/data/chess.db" <<'PY'
import sqlite3
import sys

path = sys.argv[1]
conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=30)
try:
    rows = conn.execute("PRAGMA integrity_check").fetchall()
    tables = conn.execute("SELECT count(*) FROM sqlite_master WHERE type='table'").fetchone()[0]
    row = conn.execute("SELECT value FROM meta WHERE key = 'schema_version'").fetchone()
finally:
    conn.close()
if rows != [("ok",)]:
    print(f"restore-drill: integrity_check failed: {rows}", file=sys.stderr)
    raise SystemExit(1)
if row is None:
    print("restore-drill: snapshot has no meta.schema_version", file=sys.stderr)
    raise SystemExit(1)
print(str(row[0]))
sys.stderr.write(f"restore-drill: integrity_check=ok tables={tables}\n")
PY
)
expected_schema=$(cd "$APP_DIR" && python3 -c 'from server.store import latest_version; print(latest_version())')
printf 'restore-drill: snapshot_schema=%s expected_schema=%s\n' "$snapshot_schema" "$expected_schema"

log="$scratch/server.log"
(
  cd "$APP_DIR"
  export CHESS_DATA_DIR="$scratch/data"
  export CHESS_ENGINE_PATH="${CHESS_ENGINE_PATH:-$APP_DIR/vendor/stockfish/stockfish}"
  if [ -n "$OPENINGS_DIR_ARG" ]; then
    export CHESS_OPENINGS_DIR="$OPENINGS_DIR_ARG"
  fi
  exec python3 -m server.app --host 127.0.0.1 --port "$PORT"
) >"$log" 2>&1 &
server_pid=$!

health=""
for ((i = 1; i <= 50; i++)); do
  if ! kill -0 "$server_pid" 2>/dev/null; then
    echo "restore-drill: server exited early; log follows:" >&2
    cat "$log" >&2
    exit 1
  fi
  if health=$(curl --noproxy '*' -fsS --max-time 2 "http://127.0.0.1:$PORT/healthz" 2>/dev/null); then
    break
  fi
  sleep 0.2
done
if [ -z "$health" ]; then
  echo "restore-drill: server did not answer /healthz on 127.0.0.1:$PORT; log follows:" >&2
  cat "$log" >&2
  exit 1
fi

python3 - "$health" "$expected_schema" <<'PY'
import json
import sys

payload = json.loads(sys.argv[1])
expected_schema = int(sys.argv[2])
if payload.get("status") != "ok":
    print(f"restore-drill: /healthz status != ok: {payload}", file=sys.stderr)
    raise SystemExit(1)
db = payload.get("db")
if db in ("missing", "error", False, None):
    print(f"restore-drill: /healthz db not ready: {payload}", file=sys.stderr)
    raise SystemExit(1)
detail = payload.get("db_detail") if isinstance(payload.get("db_detail"), dict) else {}
schema = detail.get("schema_version")
if schema != expected_schema:
    print(f"restore-drill: /healthz schema_version={schema!r} (expected {expected_schema})", file=sys.stderr)
    raise SystemExit(1)
engine = payload.get("engine")
if isinstance(engine, dict) and "ok" in engine and engine["ok"] is not True:
    print(f"restore-drill: /healthz engine not ok: {payload}", file=sys.stderr)
    raise SystemExit(1)
print(f"restore-drill: healthz=ok version={payload.get('version')} db={db} schema={schema} engine={'ok' if isinstance(engine, dict) and engine.get('ok') else 'n/a'}")
PY

if [ "$snapshot_schema" -lt "$expected_schema" ]; then
  shopt -s nullglob
  pre_backups=("$scratch/data/backups"/pre-migration-v"${snapshot_schema}"-*.db)
  shopt -u nullglob
  if [ "${#pre_backups[@]}" -eq 0 ]; then
    echo "restore-drill: expected a pre-migration backup in scratch/data/backups for v${snapshot_schema}" >&2
    exit 1
  fi
  python3 - "${pre_backups[0]}" "$snapshot_schema" <<'PY'
import sqlite3
import sys

path, expected = sys.argv[1], sys.argv[2]
conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=30)
try:
    rows = conn.execute("PRAGMA integrity_check").fetchall()
    schema = conn.execute("SELECT value FROM meta WHERE key = 'schema_version'").fetchone()[0]
finally:
    conn.close()
if rows != [("ok",)] or str(schema) != expected:
    print(f"restore-drill: pre-migration backup invalid: rows={rows} schema={schema}", file=sys.stderr)
    raise SystemExit(1)
print(f"restore-drill: migration_backup=ok path={path} schema={schema}")
PY
fi

python3 - "$health" "http://127.0.0.1:$PORT" "$EXPECT_GAME_ID" "$EXPECT_PROGRESS_KIND" "$EXPECT_PROGRESS_MARKER" "$ENGINE_DEPTH" <<'PY'
import json
import sys
import urllib.error
import urllib.parse
import urllib.request

health = json.loads(sys.argv[1])
base = sys.argv[2]
expect_game_id = sys.argv[3]
expect_kind = sys.argv[4]
expect_marker = sys.argv[5]
engine_depth = int(sys.argv[6])
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
failed = False


def get_json(path, *, data=None, timeout=60):
    headers = {"Accept": "application/json"}
    body = None
    if data is not None:
        body = json.dumps(data).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(base + path, data=body, headers=headers)
    return opener.open(req, timeout=timeout)


def fail(label, message):
    global failed
    print(f"restore-drill: api {label}=FAIL {message}", file=sys.stderr)
    failed = True


try:
    with get_json("/api/games", timeout=5) as resp:
        games = json.loads(resp.read().decode("utf-8"))
    items = games.get("games") if isinstance(games, dict) else None
    if not isinstance(items, list):
        fail("games", "payload missing games[]")
    else:
        ids = [str(item.get("id")) for item in items if isinstance(item, dict)]
        if expect_game_id and expect_game_id not in ids:
            fail("games", f"expected game id {expect_game_id!r} not in restored games {ids}")
        else:
            print(f"restore-drill: api games=ok total={games.get('total', len(items))} expected_present={bool(expect_game_id)}")
except Exception as exc:  # noqa: BLE001 - report probe failure
    fail("games", f"error={exc}")

try:
    query = urllib.parse.urlencode({"play": "e2e4"})
    with get_json(f"/api/openings/lookup?{query}", timeout=60) as resp:
        opening = json.loads(resp.read().decode("utf-8"))
    has_openings = bool((health.get("data") or {}).get("openings"))
    matched = opening.get("matched") if isinstance(opening, dict) else None
    if not isinstance(matched, bool):
        fail("openings", f"payload missing matched boolean: {opening!r}")
    elif has_openings and not matched:
        fail("openings", f"matched=false with opening data present: {opening!r}")
    else:
        print(f"restore-drill: api openings=ok matched={str(matched).lower()} eco={opening.get('eco')} name={opening.get('name')!r}")
except Exception as exc:  # noqa: BLE001 - report probe failure
    fail("openings", f"error={exc}")

try:
    with get_json("/api/progress/events?limit=1", timeout=5) as resp:
        events = json.loads(resp.read().decode("utf-8"))
    listed = events.get("events") if isinstance(events, dict) else None
    if not isinstance(listed, list):
        fail("progress", "payload missing events[]")
    else:
        print(f"restore-drill: api progress=ok events_probe={len(listed)}")
    if expect_kind:
        query = urllib.parse.urlencode({"kind": expect_kind})
        with get_json(f"/api/progress/events?{query}", timeout=5) as resp:
            matching = json.loads(resp.read().decode("utf-8"))
        rows = matching.get("events") if isinstance(matching, dict) else None
        if not isinstance(rows, list) or not rows:
            fail("progress", f"expected kind {expect_kind!r} not found in restored progress_events")
        elif expect_marker and not any(
            isinstance(row, dict) and (row.get("payload") or {}).get("marker") == expect_marker
            for row in rows
        ):
            fail("progress", f"expected marker {expect_marker!r} not found for kind {expect_kind!r}")
        else:
            print(f"restore-drill: api progress_record=ok kind={expect_kind} count={len(rows)} marker={'present' if expect_marker else 'n/a'}")
except Exception as exc:  # noqa: BLE001 - report probe failure
    fail("progress", f"error={exc}")

engine = health.get("engine")
if not isinstance(engine, dict) or engine.get("ok") is not True:
    fail("engine", f"engine not ok in /healthz: {engine!r}")
else:
    try:
        with get_json(
            "/api/engine/analyze",
            data={"fen": None, "moves": [], "depth": engine_depth, "multipv": 1},
            timeout=30,
        ) as resp:
            started = json.loads(resp.read().decode("utf-8"))
        analysis_id = started.get("analysis_id")
        if not isinstance(analysis_id, str) or not analysis_id:
            fail("engine", f"analysis start missing analysis_id: {started!r}")
        else:
            with opener.open(f"{base}/api/engine/analyze/{analysis_id}/events", timeout=60) as resp:
                raw = resp.read().decode("utf-8", "replace")
            events = [json.loads(line) for line in raw.splitlines() if line.strip()]
            best = [event for event in events if event.get("type") == "bestmove"]
            infos = [event for event in events if event.get("type") == "info"]
            if not best or not best[-1].get("bestmove"):
                fail("engine", f"analysis {analysis_id} produced no bestmove event")
            else:
                print(
                    f"restore-drill: api engine=ok bestmove={best[-1]['bestmove']} "
                    f"depth={engine_depth} info_lines={len(infos)}"
                )
    except Exception as exc:  # noqa: BLE001 - report probe failure
        fail("engine", f"error={exc}")

raise SystemExit(1 if failed else 0)
PY

end_ns=$(date +%s%N)
elapsed_ms=$(( (end_ns - start_ns) / 1000000 ))
printf 'PASS restore-drill: snapshot=%s snapshot_schema=%s migrated_to=%s integrity_check=ok healthz=ok api_probes=games,openings,progress,engine elapsed_ms=%s port=%s\n' "$SNAPSHOT" "$snapshot_schema" "$expected_schema" "$elapsed_ms" "$PORT"
