#!/usr/bin/env bash
# Daily SQLite snapshot for Tempo: WAL checkpoint -> VACUUM INTO -> integrity_check
# -> retention (7 daily / 4 weekly / 3 monthly) -> verified second copy.
set -euo pipefail
IFS=$'\n\t'
umask 077

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/.." && pwd)

DATA_DIR="${CHESS_DATA_DIR:-$HOME/.local/share/chess-trainer}"
DB_PATH_ARG="${CHESS_DB_PATH:-}"
BACKUP_DIR_ARG="${CHESS_BACKUP_DIR:-}"
SECOND_DIR_ARG="${CHESS_BACKUP_SECOND_DIR:-}"
KEEP_DAILY="${CHESS_BACKUP_KEEP_DAILY:-7}"
KEEP_WEEKLY="${CHESS_BACKUP_KEEP_WEEKLY:-4}"
KEEP_MONTHLY="${CHESS_BACKUP_KEEP_MONTHLY:-3}"
LOG_FILE="${CHESS_BACKUP_LOG:-}"
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: tools/backup.sh [--data-dir DIR] [--db FILE] [--backup-dir DIR]
                       [--second-dir DIR] [--keep-daily N] [--keep-weekly N]
                       [--keep-monthly N] [--log-file FILE] [--dry-run]

Creates backups/chess-YYYY-MM-DD.db via VACUUM INTO after a WAL checkpoint,
runs PRAGMA integrity_check on the snapshot, prunes old snapshots (daily/weekly/
monthly retention), and copies the snapshot to a second directory with a
sha256 + integrity check. Env overrides: CHESS_DATA_DIR, CHESS_DB_PATH,
CHESS_BACKUP_DIR, CHESS_BACKUP_SECOND_DIR, CHESS_BACKUP_KEEP_*.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --data-dir) DATA_DIR=${2:?--data-dir requires a directory}; shift 2 ;;
    --db) DB_PATH_ARG=${2:?--db requires a file}; shift 2 ;;
    --backup-dir) BACKUP_DIR_ARG=${2:?--backup-dir requires a directory}; shift 2 ;;
    --second-dir) SECOND_DIR_ARG=${2:?--second-dir requires a directory}; shift 2 ;;
    --keep-daily) KEEP_DAILY=${2:?--keep-daily requires a number}; shift 2 ;;
    --keep-weekly) KEEP_WEEKLY=${2:?--keep-weekly requires a number}; shift 2 ;;
    --keep-monthly) KEEP_MONTHLY=${2:?--keep-monthly requires a number}; shift 2 ;;
    --log-file) LOG_FILE=${2:?--log-file requires a file}; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "backup: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

DB_PATH="${DB_PATH_ARG:-$DATA_DIR/chess.db}"
BACKUP_DIR="${BACKUP_DIR_ARG:-$DATA_DIR/backups}"
SECOND_DIR="${SECOND_DIR_ARG:-$HOME/backups/chess-trainer}"
run_stamp=$(date -u +%Y-%m-%dT%H:%M:%SZ)

log_line() {
  local msg=$1
  printf '%s backup: %s\n' "$run_stamp" "$msg"
  if [ -n "$LOG_FILE" ]; then
    mkdir -p "$(dirname "$LOG_FILE")"
    printf '%s backup: %s\n' "$run_stamp" "$msg" >> "$LOG_FILE"
  fi
}

fail() {
  local msg=$1 code=${2:-1}
  log_line "FAILED: $msg" >&2
  exit "$code"
}

for tool in python3 sha256sum; do
  command -v "$tool" >/dev/null 2>&1 || fail "missing required tool: $tool" 2
done
[ -f "$DB_PATH" ] || fail "database not found: $DB_PATH" 2
for pair in "daily:$KEEP_DAILY" "weekly:$KEEP_WEEKLY" "monthly:$KEEP_MONTHLY"; do
  label=${pair%%:*}
  value=${pair##*:}
  case "$value" in
    ''|*[!0-9]*) fail "--keep-$label must be a non-negative integer, got '$value'" 2 ;;
  esac
done

if [ "$DRY_RUN" -eq 1 ]; then
  if ! python3 - "$DB_PATH" "$BACKUP_DIR" "$SECOND_DIR" "$KEEP_DAILY" "$KEEP_WEEKLY" "$KEEP_MONTHLY" --dry-run <<'PY'
import datetime
import re
import sys
from pathlib import Path

db = Path(sys.argv[1])
backup_dir = Path(sys.argv[2])
second_dir = Path(sys.argv[3])
keep_daily, keep_weekly, keep_monthly = (int(x) for x in sys.argv[4:7])


def retention_plan(directory, protect_name):
    files = []
    if directory.is_dir():
        for path in directory.iterdir():
            match = re.fullmatch(r"chess-(\d{4}-\d{2}-\d{2})\.db", path.name)
            if match and path.is_file():
                files.append((datetime.date.fromisoformat(match.group(1)), path))
    files.sort()
    keep = {protect_name} if protect_name else set()
    daily = files[-keep_daily:] if keep_daily > 0 else []
    for _, path in daily:
        keep.add(path.name)
    weeks = {}
    for day, path in files:
        iso = day.isocalendar()
        weeks[(iso.year, iso.week)] = path
    for key in (sorted(weeks)[-keep_weekly:] if keep_weekly > 0 else []):
        keep.add(weeks[key].name)
    months = {}
    for day, path in files:
        months[(day.year, day.month)] = path
    for key in (sorted(months)[-keep_monthly:] if keep_monthly > 0 else []):
        keep.add(months[key].name)
    delete = [path for _, path in files if path.name not in keep]
    return sorted(keep), delete, len(files)


today = datetime.date.today().isoformat()
target = backup_dir / f"chess-{today}.db"
print(f"would checkpoint: PRAGMA wal_checkpoint(TRUNCATE) on {db}")
print(f"would snapshot: VACUUM INTO {backup_dir}/.chess-{today}.db.tmp.<pid> -> {target}")
print(f"would verify: PRAGMA integrity_check on {target}")
print(f"would copy: {target} -> {second_dir}/{target.name} (verify sha256 + integrity_check)")
for directory in (backup_dir, second_dir):
    keep, delete, total = retention_plan(directory, target.name)
    names = ", ".join(path.name for path in delete) or "none"
    print(f"would retain in {directory}: {len(keep)} of {total + 1} after snapshot; would delete: {names}")
PY
  then
    fail "dry-run planning failed"
  fi
  log_line "dry-run complete (no changes)"
  exit 0
fi

rc=0
result=$(python3 - "$DB_PATH" "$BACKUP_DIR" "$SECOND_DIR" "$KEEP_DAILY" "$KEEP_WEEKLY" "$KEEP_MONTHLY" <<'PY'
import datetime
import hashlib
import os
import re
import shutil
import sqlite3
import sys
from pathlib import Path

db = Path(sys.argv[1])
backup_dir = Path(sys.argv[2])
second_dir = Path(sys.argv[3])
keep_daily, keep_weekly, keep_monthly = (int(x) for x in sys.argv[4:7])


def sha256_file(path):
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def integrity_ok(path):
    try:
        conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=30)
        try:
            rows = conn.execute("PRAGMA integrity_check").fetchall()
        finally:
            conn.close()
    except sqlite3.Error as exc:
        print(f"backup: integrity_check error on {path}: {exc}", file=sys.stderr)
        return False
    return rows == [("ok",)]


def retention_plan(directory, protect_name):
    files = []
    if directory.is_dir():
        for path in directory.iterdir():
            match = re.fullmatch(r"chess-(\d{4}-\d{2}-\d{2})\.db", path.name)
            if match and path.is_file():
                files.append((datetime.date.fromisoformat(match.group(1)), path))
    files.sort()
    keep = {protect_name} if protect_name else set()
    daily = files[-keep_daily:] if keep_daily > 0 else []
    for _, path in daily:
        keep.add(path.name)
    weeks = {}
    for day, path in files:
        iso = day.isocalendar()
        weeks[(iso.year, iso.week)] = path
    for key in (sorted(weeks)[-keep_weekly:] if keep_weekly > 0 else []):
        keep.add(weeks[key].name)
    months = {}
    for day, path in files:
        months[(day.year, day.month)] = path
    for key in (sorted(months)[-keep_monthly:] if keep_monthly > 0 else []):
        keep.add(months[key].name)
    delete = [path for _, path in files if path.name not in keep]
    return sorted(keep), delete, len(files)


if not db.is_file():
    print(f"backup: database not found: {db}", file=sys.stderr)
    sys.exit(2)

backup_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
second_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
if backup_dir.resolve() == second_dir.resolve():
    print(f"backup: second copy dir must differ from backup dir: {second_dir}", file=sys.stderr)
    sys.exit(2)

today = datetime.date.today()
name = f"chess-{today.isoformat()}.db"
target = backup_dir / name
tmp = backup_dir / f".{name}.tmp.{os.getpid()}"
second_target = second_dir / name
second_tmp = second_dir / f".{name}.tmp.{os.getpid()}"
for leftover in (tmp, second_tmp):
    if leftover.exists():
        leftover.unlink()

conn = sqlite3.connect(str(db), timeout=60)
try:
    conn.execute("PRAGMA busy_timeout=60000")
    checkpoint = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
    if checkpoint and checkpoint[0]:
        print(f"backup: warning: WAL checkpoint reported busy={checkpoint[0]}", file=sys.stderr)
    conn.execute("VACUUM INTO ?", (str(tmp),))
finally:
    conn.close()

if not tmp.is_file() or tmp.stat().st_size == 0:
    print(f"backup: snapshot missing or empty: {tmp}", file=sys.stderr)
    sys.exit(1)
if not integrity_ok(tmp):
    tmp.unlink(missing_ok=True)
    print(f"backup: integrity_check failed on snapshot: {tmp}", file=sys.stderr)
    sys.exit(1)
try:
    snap_conn = sqlite3.connect(f"file:{tmp}?mode=ro", uri=True, timeout=30)
    try:
        row = snap_conn.execute("SELECT value FROM meta WHERE key = 'schema_version'").fetchone()
    finally:
        snap_conn.close()
except sqlite3.Error as exc:
    tmp.unlink(missing_ok=True)
    print(f"backup: cannot read schema_version from snapshot: {exc}", file=sys.stderr)
    sys.exit(1)
if row is None:
    tmp.unlink(missing_ok=True)
    print("backup: snapshot has no meta.schema_version", file=sys.stderr)
    sys.exit(1)
schema_version = str(row[0])
os.chmod(tmp, 0o600)
os.replace(tmp, target)
snap_sha = sha256_file(target)

shutil.copyfile(target, second_tmp)
os.chmod(second_tmp, 0o600)
second_sha = sha256_file(second_tmp)
if second_sha != snap_sha:
    second_tmp.unlink(missing_ok=True)
    print(f"backup: second copy sha256 mismatch: {second_sha} != {snap_sha}", file=sys.stderr)
    sys.exit(1)
if not integrity_ok(second_tmp):
    second_tmp.unlink(missing_ok=True)
    print(f"backup: integrity_check failed on second copy: {second_tmp}", file=sys.stderr)
    sys.exit(1)
os.replace(second_tmp, second_target)

pruned = 0
kept = 0
for directory in (backup_dir, second_dir):
    keep, delete, _total = retention_plan(directory, name)
    kept = max(kept, len(keep))
    for path in delete:
        path.unlink()
        pruned += 1

size = target.stat().st_size
print(
    f"snapshot={target} size={size} sha256={snap_sha} integrity=ok schema_version={schema_version} "
    f"retention={keep_daily}d/{keep_weekly}w/{keep_monthly}m kept={kept} pruned={pruned} "
    f"second={second_target} second_sha256={second_sha} second_integrity=ok"
)
PY
) || rc=$?
if [ "$rc" -ne 0 ]; then
  printf '%s\n' "$result" >&2
  log_line "FAILED: snapshot failed (exit $rc)" >&2
  exit "$rc"
fi
log_line "$result"
