"""Offline CC0 chess-openings EPD index (exact position + transposition lookup)."""

from __future__ import annotations

import gzip
import json
import os
from pathlib import Path

from server.chess import Board, START_FEN, parse_game
from server.chess.types import IllegalMove, InvalidFen
from server.chess.pgn import PgnParseError

SOURCE = "chess-openings-cc0"
REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OPENINGS_DIR = REPO_ROOT / "data" / "openings"


class OpeningError(ValueError):
    """Raised for malformed opening lookup input."""


def epd_key_from_board(board: Board) -> str:
    fields = board.fen().split()
    placement, side, castling, ep = fields[:4]
    if ep != "-":
        target = (int(ep[1]) - 1) * 8 + "abcdefgh".index(ep[0])
        has_ep_capture = False
        for move in board.legal_moves():
            piece = board.squares[move.from_sq]
            if abs(piece) == 1 and move.to_sq == target:
                has_ep_capture = True
                break
        if not has_ep_capture:
            ep = "-"
    return f"{placement} {side} {castling} {ep}"


def epd_key(fen: str) -> str:
    return epd_key_from_board(Board.from_fen(fen))


def _read_rows(path: Path) -> list[dict]:
    try:
        if path.suffix.lower() == ".gz":
            text = gzip.decompress(path.read_bytes()).decode("utf-8", errors="replace")
        else:
            text = path.read_text(encoding="utf-8", errors="replace")
    except (OSError, gzip.BadGzipFile, UnicodeDecodeError):
        return []
    if path.name.lower().endswith(".json"):
        try:
            payload = json.loads(text)
        except json.JSONDecodeError:
            return []
        if isinstance(payload, dict):
            for key in ("entries", "openings", "rows"):
                candidate = payload.get(key)
                if isinstance(candidate, list):
                    payload = candidate
                    break
            else:
                payload = []
        if not isinstance(payload, list):
            return []
        return [row for row in payload if isinstance(row, dict)]
    rows: list[dict] = []
    lines = text.splitlines()
    if not lines:
        return rows
    header = [h.strip() for h in lines[0].split("\t")]
    if "eco" in [h.lower() for h in header]:
        index = {h.lower(): i for i, h in enumerate(header)}
        for line in lines[1:]:
            if not line.strip():
                continue
            parts = line.split("\t")
            row = {}
            for key, i in index.items():
                row[key] = parts[i] if i < len(parts) else ""
            rows.append(row)
    else:
        for line in lines:
            if not line.strip():
                continue
            parts = line.split("\t")
            if len(parts) >= 3:
                rows.append({"eco": parts[0], "name": parts[1], "pgn": parts[2]})
    return rows


class OpeningIndex:
    """Lazy EPD -> {eco, name} index over local CC0 openings TSV files."""

    def __init__(self, directory: Path | str | None = None) -> None:
        if directory is not None:
            self.directory = Path(directory).expanduser()
        else:
            override = os.environ.get("CHESS_OPENINGS_DIR")
            self.directory = Path(override).expanduser() if override else DEFAULT_OPENINGS_DIR
        self._index: dict[str, dict] | None = None
        self._lines = 0
        self._files: list[str] = []

    def _candidate_files(self) -> list[Path]:
        if not self.directory.is_dir():
            return []
        index_path = self.directory / "index.json"
        if index_path.is_file():
            return [index_path]
        files = []
        for path in sorted(self.directory.iterdir()):
            if not path.is_file():
                continue
            name = path.name.lower()
            if name.endswith(".tsv") or name.endswith(".tsv.gz"):
                files.append(path)
            elif name == "openings.json":
                files.append(path)
        return files

    def load(self) -> dict[str, dict]:
        if self._index is not None:
            return self._index
        index: dict[str, dict] = {}
        files = self._candidate_files()
        self._files = [path.name for path in files]
        lines = 0
        for path in files:
            for row in _read_rows(path):
                eco = str(row.get("eco") or row.get("ECO") or "").strip()
                name = str(row.get("name") or row.get("Name") or "").strip()
                pgn = str(row.get("pgn") or row.get("PGN") or "").strip()
                if not eco or not name or not pgn:
                    continue
                precomputed = str(row.get("epd") or "").strip()
                if precomputed:
                    lines += 1
                    try:
                        ply = max(1, int(row.get("plies") or 1))
                    except (TypeError, ValueError):
                        ply = 1
                    parts = precomputed.split()
                    if len(parts) >= 4 and parts[3] != "-":
                        try:
                            precomputed = epd_key_from_board(
                                Board(" ".join(parts[:4]) + " 0 1")
                            )
                        except InvalidFen:
                            continue
                    line_key = f"{eco}:{name}"
                    candidate = {
                        "eco": eco,
                        "name": name,
                        "ply": ply,
                        "line_len": ply,
                        "line": line_key,
                    }
                    current = index.get(precomputed)
                    current_rank = (
                        (current["ply"], current["line_len"], current["line"])
                        if current is not None
                        else None
                    )
                    rank = (candidate["ply"], candidate["line_len"], candidate["line"])
                    if current_rank is None or rank < current_rank:
                        index[precomputed] = candidate
                    continue
                try:
                    game = parse_game(pgn)
                except (PgnParseError, ValueError):
                    continue
                lines += 1
                board = Board(game.initial_fen)
                entries = []
                for ply, move in enumerate(game.moves, start=1):
                    try:
                        board.push(move.uci)
                    except IllegalMove:
                        entries = []
                        break
                    entries.append((epd_key_from_board(board), ply))
                line_key = f"{eco}:{name}"
                line_len = len(game.moves)
                for key, ply in entries:
                    current = index.get(key)
                    candidate = {
                        "eco": eco,
                        "name": name,
                        "ply": ply,
                        "line_len": line_len,
                        "line": line_key,
                    }
                    rank = (candidate["ply"], candidate["line_len"], candidate["line"])
                    current_rank = (
                        (current["ply"], current["line_len"], current["line"])
                        if current is not None
                        else None
                    )
                    if current_rank is None or rank < current_rank:
                        index[key] = candidate
        self._index = index
        self._lines = lines
        return index

    def reload(self) -> None:
        self._index = None

    def available(self) -> bool:
        return bool(self.load())

    def has_data(self) -> bool:
        return bool(self._candidate_files())

    def line_count(self) -> int:
        self.load()
        return self._lines

    def files(self) -> list[str]:
        self.load()
        return list(self._files)

    def lookup_fen(self, fen: str) -> dict:
        try:
            board = Board.from_fen(fen)
        except InvalidFen as exc:
            raise OpeningError(str(exc)) from exc
        key = epd_key_from_board(board)
        entry = self.load().get(key)
        if entry is None:
            return {"eco": None, "name": None, "matched": False, "source": SOURCE}
        return {
            "eco": entry["eco"],
            "name": entry["name"],
            "matched": True,
            "source": SOURCE,
            "ply": entry["ply"],
        }

    def lookup_play(self, play: str) -> dict:
        if not isinstance(play, str) or not play.strip():
            raise OpeningError("play must be a non-empty move list")
        tokens = [token for token in play.replace(",", " ").split() if token]
        if not tokens or len(tokens) > 200:
            raise OpeningError("play must contain 1..200 moves")
        board = Board(START_FEN)
        for index, token in enumerate(tokens, start=1):
            try:
                try:
                    move = board.parse_uci(token)
                except IllegalMove:
                    move = board.parse_san(token)
            except IllegalMove as exc:
                raise OpeningError(f"move {index} ({token!r}) is illegal: {exc}") from exc
            board.push(move)
        result = self.lookup_fen(board.fen())
        result["played_moves"] = tokens
        return result

    def find_for_moves(self, moves_uci: list[str]) -> dict | None:
        board = Board(START_FEN)
        try:
            for uci in moves_uci:
                board.push(board.parse_uci(uci))
        except (IllegalMove, ValueError):
            return None
        entry = self.load().get(epd_key_from_board(board))
        if entry is None:
            return None
        return {"eco": entry["eco"], "name": entry["name"], "ply": entry["ply"]}
