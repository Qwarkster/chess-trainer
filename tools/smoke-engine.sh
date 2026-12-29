#!/bin/sh
# Real-engine smoke for the Stockfish UCI sidecar.
# Usage: tools/smoke-engine.sh  (CHESS_ENGINE_PATH overrides vendor/stockfish/stockfish)
# Skips cleanly (exit 0) when no engine binary is installed.
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
cd "$ROOT"

BINARY="${CHESS_ENGINE_PATH:-}"
if [ -z "$BINARY" ] && [ -x "vendor/stockfish/stockfish" ]; then
    BINARY="$ROOT/vendor/stockfish/stockfish"
fi
if [ -z "$BINARY" ]; then
    if command -v stockfish >/dev/null 2>&1; then
        BINARY=$(command -v stockfish)
    fi
fi
if [ -z "$BINARY" ]; then
    echo "SKIP: Stockfish binary not found (set CHESS_ENGINE_PATH or install vendor/stockfish/stockfish)"
    exit 0
fi
if [ ! -x "$BINARY" ]; then
    echo "ERROR: engine binary is not executable: $BINARY" >&2
    exit 1
fi

python3 - "$BINARY" <<'PY'
import os
import sys

from server.chess import Board
from server.engine import UCIEngine

binary = sys.argv[1]
engine = UCIEngine(
    binary,
    defaults={"Threads": 2, "Hash": 128, "UCI_ShowWDL": True, "Move Overhead": 0},
    handshake_timeout=10.0,
    go_timeout=60.0,
)
try:
    engine.start()
    print(f"engine: {engine.name}")
    proc = engine._proc

    engine.set_options({"UCI_LimitStrength": False, "Skill Level": 8, "MultiPV": 1})
    engine.isready()
    board = engine.position(None, [])
    play = engine.search({"depth": 10})
    if not play.bestmove:
        raise SystemExit("play search returned no bestmove")
    try:
        move = board.parse_uci(play.bestmove)
    except Exception as exc:  # noqa: BLE001
        raise SystemExit(f"play bestmove illegal: {play.bestmove!r}: {exc}")
    print(f"play: bestmove {move.uci} depth={play.last_info.get('depth') if play.last_info else None}")

    engine.set_options({"MultiPV": 1, "UCI_ShowWDL": True, "UCI_LimitStrength": False, "Skill Level": 20})
    engine.isready()
    board = engine.position(None, ["e2e4", "e7e5"])
    analysis = engine.search({"depth": 10})
    if not analysis.bestmove:
        raise SystemExit("analysis search returned no bestmove")
    try:
        board.parse_uci(analysis.bestmove)
    except Exception as exc:  # noqa: BLE001
        raise SystemExit(f"analysis bestmove illegal: {analysis.bestmove!r}: {exc}")
    if not analysis.last_info or analysis.last_info.get("depth", 0) < 10:
        raise SystemExit("analysis did not reach depth 10")
    print(
        f"analysis: bestmove {analysis.bestmove} depth={analysis.last_info.get('depth')} "
        f"info_lines={len(analysis.infos)}"
    )
finally:
    proc = engine._proc
    engine.quit()

if proc is not None:
    proc.poll()
    if proc.poll() is None:
        raise SystemExit(f"orphan engine process still running: pid {proc.pid}")
    try:
        os.kill(proc.pid, 0)
    except ProcessLookupError:
        pass
    else:
        raise SystemExit(f"orphan engine process still exists: pid {proc.pid}")
    print(f"no orphan process: pid {proc.pid} exited")
print("SMOKE OK")
PY
