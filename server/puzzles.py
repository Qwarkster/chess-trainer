"""Local puzzle engine: Lichess CC0 puzzle loading, semantics, hints and rating."""

from __future__ import annotations

import csv
import gzip
import io
import json
import os
from pathlib import Path

from server.chess import Board, START_FEN
from server.chess.types import IllegalMove, InvalidFen

DEFAULT_PUZZLE_RATING = 1200.0
DEFAULT_K_FACTOR = 32.0
MIN_RATING = 400.0
MAX_RATING = 3500.0
MAX_PUZZLE_MOVES = 64
DEFAULT_BAND = 200

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DATA_DIR = REPO_ROOT / "data"


class PuzzleError(ValueError):
    """Raised for invalid puzzle data or move submissions."""


class PuzzleNotFound(PuzzleError):
    """Raised when no puzzle matches the request/filter."""


def _split_csv(value: str) -> list[str]:
    return [part.strip() for part in str(value or "").replace(",", " ").split() if part.strip()]


def _parse_puzzle_row(row: dict, source_name: str = "local") -> dict | None:
    puzzle_id = (row.get("PuzzleId") or row.get("puzzle_id") or row.get("id") or "").strip()
    fen = (row.get("FEN") or row.get("fen") or "").strip()
    moves_raw = row.get("Moves") or row.get("moves") or ""
    if isinstance(moves_raw, list):
        moves = [str(m).strip() for m in moves_raw if str(m).strip()]
    else:
        moves = [part for part in str(moves_raw).replace(",", " ").split() if part]
    if not puzzle_id or not fen or len(moves) < 2:
        return None
    try:
        rating = int(float(row.get("Rating") or row.get("rating") or 1500))
        rating_deviation = int(float(row.get("RatingDeviation") or row.get("rating_deviation") or 80))
        popularity = int(float(row.get("Popularity") or row.get("popularity") or 0))
        nb_plays = int(float(row.get("NbPlays") or row.get("nb_plays") or 0))
    except (TypeError, ValueError):
        return None
    themes_raw = row.get("Themes") or row.get("themes") or ""
    if isinstance(themes_raw, list):
        themes = [str(t).strip() for t in themes_raw if str(t).strip()]
    else:
        themes = _split_csv(themes_raw)
    opening_raw = row.get("OpeningTags") or row.get("opening_tags") or ""
    if isinstance(opening_raw, list):
        opening_tags = [str(t).strip() for t in opening_raw if str(t).strip()]
    else:
        opening_tags = _split_csv(opening_raw)
    return {
        "id": puzzle_id,
        "fen": fen,
        "moves": moves[:MAX_PUZZLE_MOVES],
        "rating": rating,
        "rating_deviation": rating_deviation,
        "popularity": popularity,
        "nb_plays": nb_plays,
        "themes": themes[:32],
        "game_url": row.get("GameUrl") or row.get("game_url") or None,
        "opening_tags": opening_tags[:16],
        "source": source_name,
    }


def _read_table(path: Path) -> list[dict]:
    suffix = path.name.lower()
    if suffix.endswith(".gz"):
        raw = gzip.decompress(path.read_bytes()).decode("utf-8", errors="replace")
    else:
        raw = path.read_text(encoding="utf-8", errors="replace")
    rows: list[dict] = []
    if ".csv" in suffix:
        reader = csv.DictReader(io.StringIO(raw))
        for row in reader:
            parsed = _parse_puzzle_row(row)
            if parsed is not None:
                rows.append(parsed)
    else:
        for line in raw.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(obj, dict):
                parsed = _parse_puzzle_row(obj)
                if parsed is not None:
                    rows.append(parsed)
    return rows


def discover_puzzle_files(root: Path | None = None) -> list[Path]:
    """Return puzzle data files from an explicit env path or the repo data dir."""
    env_path = os.environ.get("CHESS_PUZZLES_PATH")
    if env_path:
        candidate = Path(env_path).expanduser()
        if candidate.is_file():
            return [candidate]
        if candidate.is_dir():
            root = candidate
        else:
            return []
    if root is None:
        root = DEFAULT_DATA_DIR
    candidates = [
        root / "puzzles.csv.gz",
        root / "puzzles.csv",
        root / "puzzles" / "puzzles.csv.gz",
        root / "puzzles" / "puzzles.csv",
        root / "puzzles" / "puzzles.jsonl.gz",
        root / "puzzles" / "puzzles.jsonl",
    ]
    found: list[Path] = []
    for candidate in candidates:
        if candidate.is_file() and candidate not in found:
            found.append(candidate)
    return found


class PuzzleRepository:
    """In-memory index of local puzzles loaded lazily from committed/imported data."""

    def __init__(self, data_root: Path | str | None = None, *, path: Path | str | None = None) -> None:
        self.data_root = Path(data_root) if data_root is not None else DEFAULT_DATA_DIR
        self._explicit_path = Path(path).expanduser() if path is not None else None
        self._puzzles: dict[str, dict] | None = None
        self._files: list[Path] = []

    def _files_to_load(self) -> list[Path]:
        if self._explicit_path is not None:
            if self._explicit_path.is_file():
                return [self._explicit_path]
            if self._explicit_path.is_dir():
                return sorted(
                    p for p in self._explicit_path.iterdir()
                    if p.is_file() and (".csv" in p.name.lower() or ".jsonl" in p.name.lower())
                )
            return []
        return discover_puzzle_files(self.data_root)

    def _ensure_loaded(self) -> dict[str, dict]:
        if self._puzzles is not None:
            return self._puzzles
        puzzles: dict[str, dict] = {}
        files = self._files_to_load()
        self._files = files
        for path in files:
            try:
                rows = _read_table(path)
            except (OSError, gzip.BadGzipFile, UnicodeDecodeError):
                continue
            for row in rows:
                if row["id"] not in puzzles:
                    puzzles[row["id"]] = row
        self._puzzles = puzzles
        return puzzles

    def reload(self) -> None:
        self._puzzles = None

    def available(self) -> bool:
        return bool(self._ensure_loaded())

    def has_files(self) -> bool:
        return bool(self._files_to_load())

    def count(self) -> int:
        return len(self._ensure_loaded())

    def files(self) -> list[Path]:
        self._ensure_loaded()
        return list(self._files)

    def get(self, puzzle_id: str) -> dict | None:
        puzzle = self._ensure_loaded().get(puzzle_id)
        return dict(puzzle) if puzzle is not None else None

    def validate_all(self, limit: int | None = None) -> dict:
        puzzles = self._ensure_loaded()
        errors: list[dict] = []
        checked = 0
        for puzzle_id in sorted(puzzles):
            if limit is not None and checked >= limit:
                break
            checked += 1
            try:
                validate_puzzle(puzzles[puzzle_id])
            except PuzzleError as exc:
                errors.append({"id": puzzle_id, "error": str(exc)})
        return {"checked": checked, "errors": errors, "ok": not errors}

    def next_puzzle(
        self,
        *,
        rating: float | int | None = None,
        rating_band: int = DEFAULT_BAND,
        themes: list[str] | None = None,
        exclude: list[str] | None = None,
        seen_ids: set[str] | None = None,
    ) -> dict:
        puzzles = self._ensure_loaded()
        if not puzzles:
            raise PuzzleNotFound("no local puzzles are available")
        target = float(rating) if rating is not None else DEFAULT_PUZZLE_RATING
        excluded = set(exclude or []) | set(seen_ids or [])
        wanted_themes = {t.lower() for t in (themes or []) if t}
        candidates = []
        for puzzle in puzzles.values():
            if puzzle["id"] in excluded:
                continue
            if wanted_themes and not wanted_themes.intersection(t.lower() for t in puzzle["themes"]):
                continue
            candidates.append(puzzle)
        if not candidates and exclude:
            # Do not let excludes empty the pool; allow repeats.
            return self.next_puzzle(rating=rating, rating_band=rating_band, themes=themes)
        if not candidates:
            raise PuzzleNotFound("no puzzle matches the requested filters")
        in_band = [p for p in candidates if abs(p["rating"] - target) <= rating_band]
        pool = in_band or candidates
        pool.sort(key=lambda p: (abs(p["rating"] - target), p["id"]))
        return dict(pool[0])


def validate_puzzle(puzzle: dict) -> dict:
    """Validate FEN and full solution legality; returns the starting position info."""
    if not isinstance(puzzle, dict):
        raise PuzzleError("puzzle must be an object")
    fen = puzzle.get("fen")
    moves = puzzle.get("moves")
    if not isinstance(fen, str) or not fen:
        raise PuzzleError("puzzle fen is required")
    if not isinstance(moves, list) or len(moves) < 2:
        raise PuzzleError("puzzle moves must contain at least the opponent move and solution")
    if len(moves) > MAX_PUZZLE_MOVES:
        raise PuzzleError(f"puzzle has more than {MAX_PUZZLE_MOVES} moves")
    try:
        board = Board.from_fen(fen)
    except InvalidFen as exc:
        raise PuzzleError(f"invalid puzzle FEN: {exc}") from exc
    for index, uci in enumerate(moves):
        if not isinstance(uci, str) or not uci.strip():
            raise PuzzleError(f"puzzle move {index} is invalid")
        try:
            board.push(board.parse_uci(uci))
        except IllegalMove as exc:
            raise PuzzleError(f"puzzle move {index + 1} ({uci}) is illegal: {exc}") from exc
    return {"valid": True, "moves_count": len(moves), "final_fen": board.fen()}


def puzzle_position_fen(puzzle: dict) -> str:
    """Position presented to the solver (after the opponent's ``moves[0]``)."""
    validate_puzzle(puzzle)
    board = Board.from_fen(puzzle["fen"])
    board.push(board.parse_uci(puzzle["moves"][0]))
    return board.fen()


def puzzle_detail(puzzle: dict, *, include_solution: bool = True) -> dict:
    board = Board.from_fen(puzzle["fen"])
    position_board = board.copy()
    position_board.push(position_board.parse_uci(puzzle["moves"][0]))
    out = {
        "id": puzzle["id"],
        "fen": puzzle["fen"],
        "position_fen": position_board.fen(),
        "moves": list(puzzle["moves"]),
        "opponent_first": puzzle["moves"][0],
        "solution": list(puzzle["moves"][1:]),
        "rating": puzzle["rating"],
        "rating_deviation": puzzle["rating_deviation"],
        "popularity": puzzle["popularity"],
        "nb_plays": puzzle["nb_plays"],
        "themes": list(puzzle["themes"]),
        "game_url": puzzle.get("game_url"),
        "opening_tags": list(puzzle.get("opening_tags") or []),
        "source": puzzle.get("source", "local"),
    }
    if not include_solution:
        out.pop("solution", None)
        out.pop("moves", None)
    return out


class PuzzleEngine:
    """Server-side puzzle state machine implementing Lichess puzzle semantics."""

    def __init__(self, puzzle: dict) -> None:
        validate_puzzle(puzzle)
        self.puzzle = dict(puzzle)
        self.moves: list[str] = list(puzzle["moves"])
        self.board = Board.from_fen(puzzle["fen"])
        self.board.push(self.board.parse_uci(self.moves[0]))
        self.expected_index = 1
        self.finished = False
        self.solved = False
        self.failed = False
        self.hints_used = 0
        self.wrong_attempts = 0

    @property
    def expected_uci(self) -> str | None:
        if self.expected_index < len(self.moves):
            return self.moves[self.expected_index]
        return None

    def position_fen(self) -> str:
        return self.board.fen()

    def _is_alternate_mate(self, uci: str) -> bool:
        expected = self.expected_uci
        if expected is None:
            return False
        expected_board = self.board.copy()
        expected_move = expected_board.parse_uci(expected)
        expected_board.push(expected_move)
        if expected_board.outcome() is None or expected_board.outcome().reason != "checkmate":
            return False
        try:
            alt_move = self.board.parse_uci(uci)
        except IllegalMove:
            return False
        alt_board = self.board.copy()
        alt_board.push(alt_move)
        return alt_board.outcome() is not None and alt_board.outcome().reason == "checkmate"

    def submit_move(self, uci: str) -> dict:
        if self.finished:
            return {
                "correct": False,
                "finished": True,
                "solved": self.solved,
                "expected_uci": None,
                "opponent_reply": None,
                "position_fen": self.position_fen(),
                "remaining_solution": [],
            }
        if not isinstance(uci, str) or not uci.strip():
            raise PuzzleError("uci move is required")
        text = uci.strip().lower()
        expected = self.expected_uci
        if expected is None:
            return self._finish(True)
        try:
            move = self.board.parse_uci(text)
        except IllegalMove as exc:
            raise PuzzleError(f"illegal move: {exc}") from exc

        correct = text == expected or self._is_alternate_mate(text)
        if not correct:
            self.wrong_attempts += 1
            return {
                "correct": False,
                "finished": False,
                "solved": False,
                "failed": False,
                "expected_uci": None,
                "opponent_reply": None,
                "position_fen": self.position_fen(),
                "remaining_solution": self.moves[self.expected_index :],
            }

        self.board.push(move)
        self.expected_index += 1
        opponent_reply = None
        if self.expected_index < len(self.moves):
            opponent_reply = self.moves[self.expected_index]
            self.board.push(self.board.parse_uci(opponent_reply))
            self.expected_index += 1
        if self.expected_index >= len(self.moves):
            self.finished = True
            self.solved = True
            return {
                "correct": True,
                "finished": True,
                "solved": True,
                "failed": False,
                "expected_uci": None,
                "opponent_reply": opponent_reply,
                "position_fen": self.position_fen(),
                "remaining_solution": [],
            }
        return {
            "correct": True,
            "finished": False,
            "solved": False,
            "failed": False,
            "expected_uci": None,
            "opponent_reply": opponent_reply,
            "position_fen": self.position_fen(),
            "remaining_solution": self.moves[self.expected_index :],
        }

    def _finish(self, solved: bool) -> dict:
        self.finished = True
        self.solved = solved
        return {
            "correct": solved,
            "finished": True,
            "solved": solved,
            "failed": not solved,
            "expected_uci": None,
            "opponent_reply": None,
            "position_fen": self.position_fen(),
            "remaining_solution": [],
        }

    def hint(self, level: int = 1) -> dict:
        if isinstance(level, bool) or not isinstance(level, int) or level < 1 or level > 3:
            raise PuzzleError("hint level must be 1, 2 or 3")
        self.hints_used += 1
        expected = self.expected_uci
        if expected is None:
            return {"level": level, "text": "Puzzle complete", "uci": None, "san": None}
        move = self.board.parse_uci(expected)
        san = self.board.san(move)
        from_name = "abcdefgh"[move.from_sq & 7] + str((move.from_sq >> 3) + 1)
        to_name = "abcdefgh"[move.to_sq & 7] + str((move.to_sq >> 3) + 1)
        piece = self.board.squares[move.from_sq]
        abs_piece = abs(piece)
        piece_letter = {1: "pawn", 2: "knight", 3: "bishop", 4: "rook", 5: "queen", 6: "king"}.get(
            abs_piece, "piece"
        )
        if level == 1:
            return {
                "level": 1,
                "text": f"Look at your {piece_letter}.",
                "piece": piece_letter,
                "uci": None,
                "san": None,
            }
        if level == 2:
            return {
                "level": 2,
                "text": f"Move the {piece_letter} starting on {from_name}.",
                "piece": piece_letter,
                "from": from_name,
                "uci": None,
                "san": None,
            }
        return {
            "level": 3,
            "text": f"Play {san} ({from_name}{to_name}).",
            "piece": piece_letter,
            "from": from_name,
            "to": to_name,
            "uci": move.uci,
            "san": san,
        }

    def reveal(self) -> dict:
        self.finished = True
        self.solved = False
        self.failed = True
        return {
            "finished": True,
            "solved": False,
            "failed": True,
            "solution": list(self.moves[1:]),
            "remaining_solution": self.moves[self.expected_index :],
        }


def replay_solution(puzzle: dict, moves_played: list[str]) -> dict:
    """Replay a client move list against a puzzle; returns solved/failure state."""
    engine = PuzzleEngine(puzzle)
    if not moves_played:
        return {"solved": False, "valid": False, "error": "no moves played"}
    for index, uci in enumerate(moves_played):
        if engine.finished:
            if not engine.solved:
                return {"solved": False, "valid": False, "error": "puzzle already failed"}
            break
        if not isinstance(uci, str):
            return {"solved": False, "valid": False, "error": f"move {index + 1} is invalid"}
        try:
            result = engine.submit_move(uci)
        except PuzzleError as exc:
            return {"solved": False, "valid": False, "error": str(exc)}
        if not result["correct"]:
            return {"solved": False, "valid": True, "failed_at": index + 1}
    return {"solved": engine.solved, "valid": True}


def expected_score(user_rating: float, puzzle_rating: float) -> float:
    return 1.0 / (1.0 + 10.0 ** ((float(puzzle_rating) - float(user_rating)) / 400.0))


def update_rating(
    user_rating: float,
    puzzle_rating: float,
    solved: bool,
    *,
    k_factor: float = DEFAULT_K_FACTOR,
) -> dict:
    before = max(MIN_RATING, min(MAX_RATING, float(user_rating)))
    expected = expected_score(before, float(puzzle_rating))
    score = 1.0 if solved else 0.0
    after = before + k_factor * (score - expected)
    after = max(MIN_RATING, min(MAX_RATING, after))
    after = round(after, 2)
    return {
        "rating_before": round(before, 2),
        "rating_after": after,
        "delta": round(after - round(before, 2), 2),
        "expected": round(expected, 4),
    }


def record_attempt(
    store,
    puzzle: dict,
    *,
    solved: bool,
    moves_played: list[str] | None = None,
    hints_used: int = 0,
    time_ms: int | None = None,
    occurred_at: str | None = None,
) -> dict:
    profile = store.get_profile()
    user_rating = profile.get("puzzle_rating")
    if user_rating is None:
        user_rating = DEFAULT_PUZZLE_RATING
    rating = update_rating(user_rating, puzzle.get("rating", 1500), solved)
    attempt = store.record_puzzle_attempt(
        puzzle["id"],
        solved=solved,
        hints_used=hints_used,
        time_ms=time_ms,
        played=list(moves_played or []),
        rating_before=rating["rating_before"],
        rating_after=rating["rating_after"],
        occurred_at=occurred_at,
    )
    attempt.update(
        {
            "rating_before": rating["rating_before"],
            "rating_after": rating["rating_after"],
            "delta": rating["delta"],
            "expected": rating["expected"],
            "stats": store.get_puzzle_stats(puzzle["id"]),
        }
    )
    return attempt
