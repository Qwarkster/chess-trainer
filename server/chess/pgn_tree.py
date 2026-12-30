"""Annotated PGN tree (comments, NAGs, recursive variations) parse and export.

Pure rules code: every SAN/UCI move is validated through :class:`Board`. The
annotation model matches ``game_annotations``: each annotation is keyed by the
mainline ``ply`` it belongs to (0 = initial position/root, N = mainline move N).
An annotation's ``variations`` are alternative lines to the move played at that
ply (starting from the position before that move); each variation is
``{"moves": [{"uci", "san", "comment", "nags", "variations"}]}`` with nested
variations attached to each variation move.
"""

from __future__ import annotations

from .board import Board
from .pgn import (
    MAX_HEADER_VALUE,
    MAX_PLIES_PER_GAME,
    RESULT_TOKENS,
    STANDARD_HEADER_ORDER,
    ParsedGame,
    PgnParseError,
)
from .types import START_FEN, IllegalMove, InvalidFen

MAX_NESTING = 24
GLYPH_NAGS = {
    "!": 1,
    "?": 2,
    "!!": 3,
    "??": 4,
    "!?": 5,
    "?!": 6,
}


def _escape_header(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"')


def _clean_comment(text: str) -> str:
    return text.replace("{", "(").replace("}", ")").replace("\r", " ").replace("\n", " ").strip()


def _tokenize(movetext: str) -> list[tuple[str, object]]:
    tokens: list[tuple[str, object]] = []
    i = 0
    n = len(movetext)
    while i < n:
        ch = movetext[i]
        if ch == "{":
            end = movetext.find("}", i + 1)
            if end == -1:
                raise PgnParseError("unterminated comment")
            tokens.append(("comment", _clean_comment(movetext[i + 1 : end])))
            i = end + 1
        elif ch == ";":
            end = movetext.find("\n", i)
            if end == -1:
                end = n
            tokens.append(("comment", _clean_comment(movetext[i + 1 : end])))
            i = end + 1
        elif ch == "(":
            tokens.append(("open", None))
            i += 1
        elif ch == ")":
            tokens.append(("close", None))
            i += 1
        elif ch.isspace():
            i += 1
        else:
            j = i
            while j < n and not movetext[j].isspace() and movetext[j] not in "{}();":
                j += 1
            token = movetext[i:j]
            i = j
            if token.startswith("$"):
                if not token[1:].isdigit():
                    raise PgnParseError(f"invalid NAG: {token!r}")
                nag = int(token[1:])
                if nag < 1 or nag > 255:
                    raise PgnParseError(f"NAG out of range: {nag}")
                tokens.append(("nag", nag))
            else:
                tokens.append(("word", token))
    return tokens


def _movetext(text: str) -> str:
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    movetext_lines: list[str] = []
    in_movetext = False
    for line in lines:
        stripped = line.strip()
        if not stripped:
            if in_movetext:
                movetext_lines.append(line)
            continue
        if stripped.startswith("%"):
            continue
        if not in_movetext and stripped.startswith("["):
            continue
        in_movetext = True
        movetext_lines.append(line)
    return "\n".join(movetext_lines)


def _strip_node(node: dict) -> dict:
    return {
        "uci": node["uci"],
        "san": node["san"],
        "comment": node.get("comment"),
        "nags": list(node.get("nags") or []),
        "variations": [_strip_variation(v) for v in node.get("variations", [])],
    }


def _strip_variation(variation: dict) -> dict:
    result = {"moves": [_strip_node(n) for n in variation.get("moves", [])]}
    if variation.get("comment"):
        result["comment"] = variation["comment"]
    return result


def _parse_line(
    tokens: list[tuple[str, object]], index: int, board_start: Board, *, depth: int
) -> tuple[dict, int]:
    if depth > MAX_NESTING:
        raise PgnParseError("variations nested too deeply")
    board = board_start.copy()
    nodes: list[dict] = []
    root_variations: list[dict] = []
    root_nags: list[int] = []
    leading_comment: str | None = None
    last_node: dict | None = None
    last_pos_before: Board | None = None
    while index < len(tokens):
        kind, value = tokens[index]
        if kind == "close":
            if depth == 0:
                raise PgnParseError("unbalanced variation parenthesis")
            return (
                {
                    "moves": nodes,
                    "leading_comment": leading_comment,
                    "root_nags": root_nags,
                    "root_variations": root_variations,
                },
                index + 1,
            )
        if kind == "comment":
            if last_node is not None:
                last_node["comment"] = value
            elif leading_comment is None:
                leading_comment = str(value)
            else:
                leading_comment = leading_comment + " " + str(value)
            index += 1
            continue
        if kind == "nag":
            if last_node is not None:
                last_node["nags"].append(int(value))
            else:
                root_nags.append(int(value))
            index += 1
            continue
        if kind == "open":
            start = last_pos_before if last_node is not None and last_pos_before is not None else board_start
            parsed, index = _parse_line(tokens, index + 1, start, depth=depth + 1)
            variation = _strip_variation(parsed)
            if not variation["moves"]:
                raise PgnParseError("empty variation")
            if last_node is not None:
                last_node["variations"].append(variation)
            else:
                root_variations.append(variation)
            continue
        token = str(value)
        if token in RESULT_TOKENS:
            index += 1
            continue
        glyph_nag = None
        for glyph in ("!!", "??", "!?", "?!", "!", "?"):
            if token.endswith(glyph):
                glyph_nag = GLYPH_NAGS[glyph]
                token = token[: -len(glyph)]
                break
        stripped = token
        while stripped and stripped[0].isdigit():
            stripped = stripped[1:]
        while stripped.startswith("."):
            stripped = stripped[1:]
        if not stripped:
            index += 1
            continue
        if stripped in RESULT_TOKENS:
            index += 1
            continue
        position_before = board.copy()
        try:
            move = board.parse_san(stripped)
            canonical_san = board.san(move)
        except IllegalMove as exc:
            raise PgnParseError(f"illegal variation move: {stripped!r}") from exc
        board.push(move)
        node = {
            "uci": move.uci,
            "san": canonical_san,
            "comment": None,
            "nags": [glyph_nag] if glyph_nag is not None else [],
            "variations": [],
        }
        nodes.append(node)
        last_node = node
        last_pos_before = position_before
        index += 1
    if depth > 0:
        raise PgnParseError("unterminated variation")
    return (
        {
            "moves": nodes,
            "leading_comment": leading_comment,
            "root_nags": root_nags,
            "root_variations": root_variations,
        },
        index,
    )


def parse_annotations(text: str, game: ParsedGame | None = None) -> list[dict]:
    """Parse comments/NAGs/recursive variations from one annotated PGN game.

    Returns annotations sorted by ply. When ``game`` is supplied the mainline is
    checked against it; otherwise the mainline is taken from the PGN itself.
    Raises :class:`PgnParseError` for illegal moves or malformed variations.
    """
    if not isinstance(text, str):
        raise PgnParseError("game text must be a string")
    tokens = _tokenize(_movetext(text))
    if not tokens:
        return []
    start_fen = game.initial_fen if game is not None else START_FEN
    parsed, _ = _parse_line(tokens, 0, Board(start_fen), depth=0)
    mainline_nodes = parsed["moves"]
    if game is not None:
        if len(mainline_nodes) != len(game.moves):
            raise PgnParseError("annotated PGN mainline length differs from parsed game")
        for index, (node, expected) in enumerate(zip(mainline_nodes, game.moves), start=1):
            if node["uci"] != expected.uci:
                raise PgnParseError(f"annotated PGN mainline diverges at ply {index}")

    annotations: dict[int, dict] = {}
    if (
        parsed["leading_comment"]
        or parsed["root_nags"]
        or parsed["root_variations"]
    ):
        annotations[0] = {
            "ply": 0,
            "comment": parsed["leading_comment"],
            "nags": list(parsed["root_nags"]),
            "variations": parsed["root_variations"],
        }
    for ply, node in enumerate(mainline_nodes, start=1):
        if node["comment"] or node["nags"] or node["variations"]:
            annotations[ply] = {
                "ply": ply,
                "comment": node["comment"],
                "nags": list(node["nags"]),
                "variations": node["variations"],
            }
    # Root annotations with no content should only exist when explicitly present.
    if 0 in annotations and not (
        annotations[0]["comment"]
        or annotations[0]["nags"]
        or annotations[0]["variations"]
    ):
        del annotations[0]
    return [annotations[ply] for ply in sorted(annotations)]


def _move_number_prefix(board: Board) -> str:
    if board.turn > 0:
        return f"{board.fullmove}."
    return f"{board.fullmove}..."


def _render_suffix(nags, comment) -> str:
    parts: list[str] = []
    for nag in nags or []:
        parts.append(f"${int(nag)}")
    if comment:
        parts.append("{" + _clean_comment(str(comment)) + "}")
    return " ".join(parts)


def _render_variation(variation: dict, board: Board, depth: int = 0) -> str:
    if depth > MAX_NESTING:
        raise PgnParseError("variations nested too deeply")
    moves = variation.get("moves") if isinstance(variation, dict) else None
    if not moves:
        raise PgnParseError("empty variation")
    local = board.copy()
    parts: list[str] = []
    if variation.get("comment"):
        parts.append("{" + _clean_comment(str(variation["comment"])) + "}")
    for i, node in enumerate(moves):
        if not isinstance(node, dict):
            raise PgnParseError("invalid variation node")
        uci = node.get("uci")
        if not isinstance(uci, str):
            raise PgnParseError("variation move missing uci")
        try:
            move = local.parse_uci(uci)
            san = local.san(move)
        except IllegalMove as exc:
            raise PgnParseError(f"illegal variation move {uci!r}") from exc
        parts.append(_move_number_prefix(local))
        position_before = local.copy()
        local.push(move)
        parts.append(san)
        suffix = _render_suffix(node.get("nags"), node.get("comment"))
        if suffix:
            parts.append(suffix)
        for nested in node.get("variations") or []:
            parts.append("(" + _render_variation(nested, position_before, depth + 1) + ")")
    return " ".join(p for p in parts if p)


def export_annotated_pgn(
    headers: dict[str, str] | None,
    moves,
    *,
    initial_fen: str | None = None,
    result: str | None = None,
    annotations: list[dict] | None = None,
) -> str:
    """Serialize a game with comments, NAGs and recursive variations."""
    header_dict = dict(headers or {})
    if result is not None:
        header_dict["Result"] = result
    result_value = header_dict.get("Result", "*")
    if result_value not in RESULT_TOKENS:
        raise PgnParseError(f"invalid result: {result_value!r}")
    start_fen = initial_fen or header_dict.get("FEN") or START_FEN
    try:
        board = Board.from_fen(start_fen)
    except InvalidFen as exc:
        raise PgnParseError(f"invalid FEN: {exc}") from exc
    if start_fen.strip() != Board().fen():
        header_dict.setdefault("SetUp", "1")
        header_dict["FEN"] = board.fen()

    ordered_keys: list[str] = []
    for key in STANDARD_HEADER_ORDER:
        if key in header_dict:
            ordered_keys.append(key)
    for key in sorted(header_dict):
        if key not in ordered_keys:
            ordered_keys.append(key)
    lines = []
    for key in ordered_keys:
        value = str(header_dict[key]).replace("\n", " ").replace("\r", " ")
        if len(value) > MAX_HEADER_VALUE:
            raise PgnParseError(f"header value too long: {key}")
        lines.append(f'[{key} "{_escape_header(value)}"]')
    header_text = "\n".join(lines)

    ann_by_ply: dict[int, dict] = {}
    for ann in annotations or []:
        if not isinstance(ann, dict):
            continue
        ply = ann.get("ply")
        if isinstance(ply, bool) or not isinstance(ply, int) or ply < 0 or ply > MAX_PLIES_PER_GAME:
            raise PgnParseError(f"invalid annotation ply: {ply!r}")
        ann_by_ply[ply] = ann

    parts: list[str] = []
    root = ann_by_ply.get(0)
    if root:
        if root.get("comment"):
            parts.append("{" + _clean_comment(str(root["comment"])) + "}")
        for variation in root.get("variations") or []:
            parts.append("(" + _render_variation(variation, board) + ")")
        suffix = _render_suffix(root.get("nags"), None)
        if suffix:
            parts.append(suffix)

    move_list = list(moves)
    if len(move_list) > MAX_PLIES_PER_GAME:
        raise PgnParseError(f"game exceeds {MAX_PLIES_PER_GAME} plies")
    previous_had_variations = False
    for idx, move in enumerate(move_list):
        if isinstance(move, ParsedGame):
            uci = move.uci
        elif isinstance(move, dict):
            uci = move.get("uci") or move.get("move")
        else:
            uci = getattr(move, "uci", None)
        if not isinstance(uci, str):
            raise PgnParseError(f"move {idx + 1} missing uci")
        try:
            parsed_move = board.parse_uci(uci)
            san = board.san(parsed_move)
        except IllegalMove as exc:
            raise PgnParseError(f"ply {idx + 1}: {exc}") from exc
        plain_ply = idx + 1
        if board.turn > 0:
            parts.append(f"{board.fullmove}.")
        elif idx == 0 or previous_had_variations:
            parts.append(f"{board.fullmove}...")
        position_before = board.copy()
        board.push(parsed_move)
        parts.append(san)
        ann = ann_by_ply.get(plain_ply)
        previous_had_variations = bool(ann and ann.get("variations"))
        if ann:
            suffix = _render_suffix(ann.get("nags"), ann.get("comment"))
            if suffix:
                parts.append(suffix)
            for variation in ann.get("variations") or []:
                parts.append("(" + _render_variation(variation, position_before) + ")")
    parts.append(result_value)
    movetext = " ".join(p for p in parts if p)
    if header_text:
        return header_text + "\n\n" + movetext + "\n"
    return movetext + "\n"
