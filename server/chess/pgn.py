"""Mainline PGN parsing and serialization with per-game error isolation."""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field

from .board import Board
from .types import START_FEN, IllegalMove, InvalidFen

MAX_PGN_BYTES = 10 * 1024 * 1024
MAX_GAMES = 2000
MAX_PLIES_PER_GAME = 2000
MAX_HEADERS = 64
MAX_HEADER_VALUE = 4096

RESULT_TOKENS = ("1-0", "0-1", "1/2-1/2", "*")
STANDARD_HEADER_ORDER = ("Event", "Site", "Date", "Round", "White", "Black", "Result")

_HEADER_RE = re.compile(r'^\[([A-Za-z0-9_]+)\s+"((?:[^"\\]|\\.)*)"\]\s*$')
_MOVE_NUMBER_RE = re.compile(r"^\d+\.*")
_NAG_RE = re.compile(r"\$\d+")


class PgnParseError(ValueError):
    """Raised for a single malformed game."""


@dataclass
class ParsedMove:
    ply: int
    uci: str
    san: str
    fen_before: str
    fen_after: str


@dataclass
class ParsedGame:
    headers: dict[str, str]
    moves: list[ParsedMove]
    result: str
    initial_fen: str
    final_fen: str
    raw_pgn: str
    # Filled in when a game is imported: canonical-PGN sha256.
    sha256: str = field(default="")

    def move_sans(self) -> list[str]:
        return [m.san for m in self.moves]


@dataclass(frozen=True)
class PgnError:
    index: int
    message: str


def _unescape_header(value: str) -> str:
    out = []
    i = 0
    while i < len(value):
        ch = value[i]
        if ch == "\\" and i + 1 < len(value):
            out.append(value[i + 1])
            i += 2
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _escape_header(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"')


def _normalize_newlines(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


def split_pgn_games(text: str) -> list[str]:
    """Split a PGN text into per-game chunks (header-aware, no deep parsing)."""
    if not isinstance(text, str):
        raise PgnParseError("PGN text must be a string")
    lines = _normalize_newlines(text).split("\n")
    chunks: list[str] = []
    current: list[str] = []
    seen_headers = False
    seen_movetext = False

    def flush() -> None:
        nonlocal current, seen_headers, seen_movetext
        chunk = "\n".join(current).strip()
        if chunk:
            chunks.append(chunk)
        current = []
        seen_headers = False
        seen_movetext = False

    for line in lines:
        stripped = line.strip()
        if stripped.startswith("%"):
            continue
        if stripped.startswith("["):
            if seen_movetext:
                flush()
            current.append(line)
            seen_headers = True
        elif not stripped:
            # Blank lines belong to the current game (or separate games when followed
            # by headers; handled by the header branch above).
            if current:
                current.append(line)
        else:
            current.append(line)
            seen_movetext = True
    flush()
    return chunks


def _tokenize_movetext(movetext: str) -> list[str]:
    tokens: list[str] = []
    i = 0
    n = len(movetext)
    depth = 0
    while i < n:
        ch = movetext[i]
        if ch == "{":
            end = movetext.find("}", i + 1)
            if end == -1:
                raise PgnParseError("unterminated comment")
            i = end + 1
        elif ch == ";":
            end = movetext.find("\n", i)
            i = n if end == -1 else end + 1
        elif ch == "(":
            depth += 1
            i += 1
        elif ch == ")":
            if depth == 0:
                raise PgnParseError("unbalanced variation parenthesis")
            depth -= 1
            i += 1
        elif ch.isspace():
            i += 1
        else:
            j = i
            while j < n and not movetext[j].isspace() and movetext[j] not in "{}();":
                j += 1
            token = movetext[i:j]
            i = j
            if depth == 0:
                tokens.append(token)
    if depth != 0:
        raise PgnParseError("unterminated variation")
    return tokens


def _parse_movetext_tokens(tokens: list[str]) -> tuple[list[str], str | None]:
    sans: list[str] = []
    result: str | None = None
    for raw_token in tokens:
        token = raw_token
        if token in RESULT_TOKENS:
            if result is not None:
                raise PgnParseError("multiple result tokens in movetext")
            result = token
            continue
        if result is not None:
            raise PgnParseError(f"unexpected token after result: {token!r}")
        if token.startswith("$"):
            if not token[1:].isdigit():
                raise PgnParseError(f"invalid NAG: {token!r}")
            continue
        token = _NAG_RE.sub("", token)
        if not token:
            continue
        if token[0].isdigit():
            stripped = _MOVE_NUMBER_RE.sub("", token)
            if not stripped:
                continue
            if stripped in RESULT_TOKENS:
                if result is not None:
                    raise PgnParseError("multiple result tokens in movetext")
                result = stripped
                continue
            token = stripped
        sans.append(token)
    return sans, result


def parse_game(text: str, index: int = 0) -> ParsedGame:
    """Parse one mainline PGN game; raises PgnParseError on malformed input."""
    if not isinstance(text, str):
        raise PgnParseError("game text must be a string")
    raw_text = text.strip()
    if not raw_text:
        raise PgnParseError("empty game")
    lines = _normalize_newlines(raw_text).split("\n")
    headers: dict[str, str] = {}
    movetext_lines: list[str] = []
    in_movetext = False
    for line in lines:
        if line.strip().startswith("%"):
            continue
        if not in_movetext and line.strip().startswith("["):
            match = _HEADER_RE.match(line.strip())
            if not match:
                raise PgnParseError(f"malformed header line: {line.strip()[:80]!r}")
            key, value = match.group(1), _unescape_header(match.group(2))
            if len(value) > MAX_HEADER_VALUE:
                raise PgnParseError(f"header value too long: {key}")
            if key in headers:
                raise PgnParseError(f"duplicate header: {key}")
            if len(headers) >= MAX_HEADERS:
                raise PgnParseError("too many PGN headers")
            headers[key] = value
        else:
            in_movetext = True
            movetext_lines.append(line)

    movetext = "\n".join(movetext_lines)
    tokens = _tokenize_movetext(movetext)
    sans, movetext_result = _parse_movetext_tokens(tokens)

    header_result = headers.get("Result")
    if header_result is not None and header_result not in RESULT_TOKENS:
        raise PgnParseError(f"invalid header Result: {header_result!r}")
    if (
        movetext_result
        and header_result
        and header_result != "*"
        and movetext_result != "*"
        and header_result != movetext_result
    ):
        raise PgnParseError("header Result does not match movetext result")
    result = movetext_result or header_result or "*"
    if result not in RESULT_TOKENS:
        raise PgnParseError(f"invalid result: {result!r}")
    headers["Result"] = result

    initial_fen = headers.get("FEN", START_FEN).strip()
    try:
        board = Board.from_fen(initial_fen)
    except InvalidFen as exc:
        raise PgnParseError(f"invalid FEN header: {exc}") from exc
    initial_fen = board.fen()

    if len(sans) > MAX_PLIES_PER_GAME:
        raise PgnParseError(f"game exceeds {MAX_PLIES_PER_GAME} plies")

    moves: list[ParsedMove] = []
    for ply, san_text in enumerate(sans, start=1):
        fen_before = board.fen()
        try:
            move = board.parse_san(san_text)
            canonical_san = board.san(move)
            board.push(move)
        except IllegalMove as exc:
            raise PgnParseError(f"ply {ply}: {exc}") from exc
        moves.append(
            ParsedMove(
                ply=ply,
                uci=move.uci,
                san=canonical_san,
                fen_before=fen_before,
                fen_after=board.fen(),
            )
        )

    return ParsedGame(
        headers=headers,
        moves=moves,
        result=result,
        initial_fen=initial_fen,
        final_fen=board.fen(),
        raw_pgn=raw_text,
    )


def parse_pgn(text: str) -> tuple[list[ParsedGame], list[PgnError]]:
    """Parse a PGN batch; returns (games, errors) without aborting on bad games."""
    if not isinstance(text, str):
        raise PgnParseError("PGN text must be a string")
    if len(text.encode("utf-8", errors="replace")) > MAX_PGN_BYTES:
        raise PgnParseError(f"PGN exceeds {MAX_PGN_BYTES} bytes")
    chunks = split_pgn_games(text)
    games: list[ParsedGame] = []
    errors: list[PgnError] = []
    for index, chunk in enumerate(chunks):
        if index >= MAX_GAMES:
            errors.append(PgnError(index, f"too many games (limit {MAX_GAMES})"))
            break
        try:
            games.append(parse_game(chunk, index))
        except PgnParseError as exc:
            errors.append(PgnError(index, str(exc)))
    return games, errors


def canonical_pgn(game: ParsedGame) -> str:
    """Deterministic normalized PGN used for sha256 dedupe and round-trips."""
    return serialize_pgn(game.headers, game.moves, game.result, initial_fen=game.initial_fen)


def game_sha256(game: ParsedGame) -> str:
    return hashlib.sha256(canonical_pgn(game).encode("utf-8")).hexdigest()


def serialize_pgn(
    headers: dict[str, str] | None,
    moves,
    result: str | None = None,
    *,
    initial_fen: str | None = None,
) -> str:
    """Serialize headers and mainline moves (SAN strings, ParsedMove or Move list)."""
    headers = dict(headers or {})
    if result is not None:
        headers["Result"] = result
    result_value = headers.get("Result", "*")
    if result_value not in RESULT_TOKENS:
        raise PgnParseError(f"invalid result: {result_value!r}")

    ordered_keys: list[str] = []
    for key in STANDARD_HEADER_ORDER:
        if key in headers:
            ordered_keys.append(key)
    for key in sorted(headers):
        if key not in ordered_keys:
            ordered_keys.append(key)

    lines: list[str] = []
    for key in ordered_keys:
        value = str(headers[key]).replace("\n", " ").replace("\r", " ")
        if len(value) > MAX_HEADER_VALUE:
            raise PgnParseError(f"header value too long: {key}")
        lines.append(f'[{key} "{_escape_header(value)}"]')
    header_text = "\n".join(lines)

    start_white = True
    move_number = 1
    start_fen = initial_fen or headers.get("FEN")
    if start_fen:
        try:
            start_board = Board.from_fen(start_fen)
            start_white = start_board.turn > 0
            move_number = start_board.fullmove
        except InvalidFen:
            start_white = True
            move_number = 1

    tokens: list[str] = []
    white_to_move = start_white
    number = move_number
    for idx, move in enumerate(moves):
        if isinstance(move, ParsedMove):
            san_text = move.san
        elif isinstance(move, str):
            san_text = move
        else:
            san_text = getattr(move, "san", None)
            if san_text is None and hasattr(move, "uci"):
                san_text = move.uci
            if san_text is None:
                raise PgnParseError(f"unsupported move value: {move!r}")
        if white_to_move:
            tokens.append(f"{number}.")
        elif idx == 0:
            tokens.append(f"{number}...")
        tokens.append(san_text)
        if not white_to_move:
            number += 1
        white_to_move = not white_to_move
    tokens.append(result_value)
    movetext = " ".join(tokens)
    if header_text:
        return header_text + "\n\n" + movetext + "\n"
    return movetext + "\n"
