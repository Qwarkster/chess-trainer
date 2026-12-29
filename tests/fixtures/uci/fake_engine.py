#!/usr/bin/env python3
"""Recorded-UCI fake engine for unit/integration tests (no Stockfish needed).

Replays Stockfish-19-shaped UCI handshake and analysis lines from the
``transcripts/`` directory, computes legal best moves with ``server.chess``, and
supports env-controlled failure modes:

- ``FAKE_UCI_LOG``: append every received command line to this file.
- ``FAKE_UCI_HANG_HANDSHAKE=1``: never answer ``uci`` with ``uciok``.
- ``FAKE_UCI_HANG_GO_ONCE_FILE``: first ``go`` hangs (ignores ``stop``) forever.
- ``FAKE_UCI_CRASH_ONCE_FILE``: first ``go`` prints CRITICAL ERROR and exits 1.
- ``FAKE_UCI_SLOW_FIRST_GO=1``: first ``go`` waits for ``stop`` before bestmove.
- ``FAKE_UCI_BESTMOVE``: override the reported bestmove (e.g. illegal move test).
"""

from __future__ import annotations

import os
import re
import select
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from server.chess import Board  # noqa: E402
from server.chess.types import IllegalMove, InvalidFen  # noqa: E402

TRANSCRIPTS = HERE / "transcripts"
_LOG_PATH = os.environ.get("FAKE_UCI_LOG", "")


def log_line(line: str) -> None:
    if not _LOG_PATH:
        return
    with open(_LOG_PATH, "a", encoding="utf-8") as handle:
        handle.write(line + "\n")
        handle.flush()


def emit(line: str) -> None:
    sys.stdout.write(line + "\n")
    sys.stdout.flush()


def read_transcript(name: str) -> list[str]:
    path = TRANSCRIPTS / name
    if not path.is_file():
        return []
    lines = []
    for line in path.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if stripped and not stripped.startswith("#"):
            lines.append(stripped)
    return lines


def pick_bestmove(board: Board) -> str:
    override = os.environ.get("FAKE_UCI_BESTMOVE")
    if override is not None:
        return override
    legal = sorted(move.uci for move in board.legal_moves())
    if not legal:
        return "(none)"
    for preferred in ("e2e4", "d2d4", "g1f3"):
        if preferred in legal:
            return preferred
    return legal[0]


def parse_position(command: str) -> Board:
    tokens = command.split()
    try:
        if len(tokens) >= 2 and tokens[1] == "startpos":
            board = Board()
            rest = tokens[2:]
        elif len(tokens) >= 2 and tokens[1] == "fen":
            moves_index = tokens.index("moves") if "moves" in tokens else len(tokens)
            fen_tokens = tokens[2:moves_index]
            board = Board(" ".join(fen_tokens))
            rest = tokens[moves_index:]
        else:
            raise InvalidFen("unsupported position command")
        if rest:
            if rest[0] != "moves":
                raise InvalidFen("unexpected position token")
            for uci in rest[1:]:
                board.push(board.parse_uci(uci))
        return board
    except (InvalidFen, IllegalMove, ValueError) as exc:
        emit(f"info string CRITICAL ERROR: {exc}")
        sys.exit(1)


def emit_analysis_lines(go_tokens: list[str]) -> None:
    depth_cap = None
    if "depth" in go_tokens:
        try:
            depth_cap = int(go_tokens[go_tokens.index("depth") + 1])
        except (IndexError, ValueError):
            depth_cap = None
    for line in read_transcript("analysis_info.txt"):
        if depth_cap is not None:
            match = re.search(r"\bdepth (\d+)", line)
            if match and int(match.group(1)) > depth_cap:
                continue
        emit(line)


def handle_go(board: Board, command: str, state: dict) -> Board:
    tokens = command.split()
    hang_once = os.environ.get("FAKE_UCI_HANG_GO_ONCE_FILE", "")
    if hang_once and not os.path.exists(hang_once):
        Path(hang_once).write_text("hung\n", encoding="utf-8")
        emit("info depth 1 seldepth 1 nodes 10 nps 100 time 1 pv e2e4")
        while True:
            time.sleep(1.0)
    crash_once = os.environ.get("FAKE_UCI_CRASH_ONCE_FILE", "")
    if crash_once and not os.path.exists(crash_once):
        Path(crash_once).write_text("crashed\n", encoding="utf-8")
        emit("info string CRITICAL ERROR: simulated engine crash")
        sys.exit(1)
    if os.environ.get("FAKE_UCI_SLOW_FIRST_GO") == "1" and not state.get("slow_done"):
        state["slow_done"] = True
        emit("info depth 1 seldepth 1 multipv 1 score cp 12 nodes 20 nps 200 time 1 pv e2e4")
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            ready, _, _ = select.select([sys.stdin], [], [], 0.05)
            if ready:
                incoming = sys.stdin.readline()
                if not incoming:
                    break
                incoming = incoming.rstrip("\r\n")
                log_line(incoming)
                if incoming == "stop":
                    break
                if incoming == "quit":
                    sys.exit(0)
        best = pick_bestmove(board)
        emit(f"bestmove {best}")
        return board
    emit_analysis_lines(tokens)
    best = pick_bestmove(board)
    emit(f"bestmove {best}")
    return board


def main() -> int:
    board = Board()
    state: dict = {}
    hang_handshake = os.environ.get("FAKE_UCI_HANG_HANDSHAKE") == "1"
    for raw in sys.stdin:
        command = raw.rstrip("\r\n")
        if not command:
            continue
        log_line(command)
        if command == "uci":
            if hang_handshake:
                continue
            for line in read_transcript("uci_handshake.txt"):
                emit(line)
        elif command == "isready":
            emit("readyok")
        elif command.startswith("setoption "):
            continue
        elif command == "ucinewgame":
            board = Board()
        elif command.startswith("position "):
            board = parse_position(command)
        elif command.startswith("go"):
            board = handle_go(board, command, state)
        elif command == "stop":
            continue
        elif command == "quit":
            break
        else:
            emit(f"info string unknown command: {command}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
