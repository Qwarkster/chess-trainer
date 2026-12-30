#!/usr/bin/env bash
# Restore drill for Tempo: restore the newest snapshot to a scratch dir,
# PRAGMA integrity_check, boot the server on an alternate port against it, and
# smoke /healthz (plus optional game/opening API probes when implemented).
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
scratch=""
server_pid=""

usage() {
  cat <<'EOF'
Usage: tools/restore-drill.sh [--backup-dir DIR] [--snapshot FILE] [--port 8792]
                              [--app-dir DIR] [--data-dir DIR]
                              [--keep-scratch] [--dry-run]

Copies the newest backups/chess-YYYY-MM-DD.db snapshot (or --snapshot) into a
scratch dir, runs PRAGMA integrity_check, starts `python3 -m server.app` on an
alternate port with CHESS_DATA_DIR pointed at the scratch copy, waits for
/healthz, and probes optional game/opening endpoints when present. The scratch
dir is removed unless --keep-scratch is given.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --backup-dir) BACKUP_DIR_ARG=${2:?--backup-dir requires a directory}; shift 2 ;;
    --snapshot) SNAPSHOT=${2:?--snapshot requires a file}; shift 2 ;;
    --port) PORT=${2:?--port requires a number}; shift 2 ;;
    --app-dir) APP_DIR=${2:?--app-dir requires a directory}; shift 2 ;;
    --data-dir) DATA_DIR=${2:?--data-dir requires a directory}; shift 2 ;;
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
would smoke: GET http://127.0.0.1:$PORT/healthz (db ready, schema at latest, pre-migration backup when upgrading); /api/games and /api/openings/lookup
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
  CHESS_DATA_DIR="$scratch/data" \
  CHESS_ENGINE_PATH="${CHESS_ENGINE_PATH:-$APP_DIR/vendor/stockfish/stockfish}" \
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

python3 - "http://127.0.0.1:$PORT" <<'PY'
import sys
import urllib.error
import urllib.request

base = sys.argv[1]
probes = [
    ("games", "/api/games"),
    ("openings", "/api/openings/lookup?fen=rnbqkbnr%2Fpppppppp%2F8%2F8%2F8%2F8%2FPPPPPPPP%2FRNBQKBNR%20w%20KQkq%20-%200%201"),
]
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
failed = False
for label, path in probes:
    try:
        with opener.open(base + path, timeout=5) as resp:
            body = resp.read(200).decode("utf-8", "replace")
            print(f"restore-drill: api {label}=ok status={resp.status} body={body[:80]}")
    except urllib.error.HTTPError as exc:
        if exc.code in (404, 405, 501):
            print(f"restore-drill: api {label}=skipped (status {exc.code}; not implemented at this revision)")
        else:
            print(f"restore-drill: api {label}=FAIL status={exc.code}", file=sys.stderr)
            failed = True
    except Exception as exc:  # noqa: BLE001 - report probe failure
        print(f"restore-drill: api {label}=FAIL error={exc}", file=sys.stderr)
        failed = True
raise SystemExit(1 if failed else 0)
PY

end_ns=$(date +%s%N)
elapsed_ms=$(( (end_ns - start_ns) / 1000000 ))
printf 'PASS restore-drill: snapshot=%s snapshot_schema=%s migrated_to=%s integrity_check=ok healthz=ok elapsed_ms=%s port=%s\n' "$SNAPSHOT" "$snapshot_schema" "$expected_schema" "$elapsed_ms" "$PORT"
