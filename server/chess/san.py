"""Standard Algebraic Notation (SAN) generation and parsing."""

from __future__ import annotations

import re

from .types import (
    BISHOP,
    KING,
    KNIGHT,
    PAWN,
    PIECE_LETTERS,
    PROMOTION_LETTERS,
    QUEEN,
    ROOK,
    AmbiguousSan,
    IllegalMove,
    Move,
    decode_move,
    encode_move,
    parse_square,
    sq_name,
)

_PIECE_BY_LETTER = {"N": KNIGHT, "B": BISHOP, "R": ROOK, "Q": QUEEN, "K": KING}
_LETTER_BY_PIECE = {v: k for k, v in _PIECE_BY_LETTER.items()}
_PROMO_BY_LETTER = {"Q": QUEEN, "R": ROOK, "B": BISHOP, "N": KNIGHT}

_SAN_RE = re.compile(
    r"^(?P<piece>[KQRBN])?(?P<file>[a-h])?(?P<rank>[1-8])?x?"
    r"(?P<dest>[a-h][1-8])(?:=?(?P<promo>[QRBNqrbn]))?$"
)


def _clean_san(text: str) -> str:
    if not isinstance(text, str):
        raise IllegalMove(f"invalid SAN: {text!r}")
    s = text.strip()
    if not s:
        raise IllegalMove("empty SAN")
    while s and s[-1] in "!?":
        s = s[:-1]
    if s.startswith("0"):
        s = s.replace("0", "O")
    while s and s[-1] in "+#":
        s = s[:-1]
    if s.endswith("e.p."):
        s = s[:-4]
    return s


def san_for_move(board, move: Move) -> str:
    """Return SAN for a legal move in ``board``."""
    raw = encode_move(move.from_sq, move.to_sq, move.promotion or 0)
    legal = board._legal_raw()
    if raw not in legal:
        raise IllegalMove(f"illegal move: {move.uci}")
    return _san_for_legal_raw(board, raw, legal)


def _san_for_legal_raw(board, raw: int, legal: list[int]) -> str:
    from_sq, to_sq, promo = decode_move(raw)
    piece = board.squares[from_sq]
    abs_piece = piece if piece > 0 else -piece
    target = board.squares[to_sq]
    from_file = from_sq & 7
    to_file = to_sq & 7

    if abs_piece == KING and abs(to_sq - from_sq) == 2:
        base = "O-O" if to_file == 6 else "O-O-O"
    elif abs_piece == PAWN:
        if from_file != to_file:
            base = "abcdefgh"[from_file] + "x" + sq_name(to_sq)
        else:
            base = sq_name(to_sq)
        if promo:
            base += "=" + PIECE_LETTERS[promo]
    else:
        letter = _LETTER_BY_PIECE[abs_piece]
        disambiguation = ""
        alternatives = []
        for other_raw in legal:
            if other_raw == raw:
                continue
            o_from, o_to, o_promo = decode_move(other_raw)
            if o_to != to_sq or o_from == from_sq:
                continue
            other_piece = board.squares[o_from]
            other_abs = other_piece if other_piece > 0 else -other_piece
            if other_abs == abs_piece and (other_piece > 0) == (piece > 0):
                alternatives.append(o_from)
        if alternatives:
            same_file = any((s & 7) == from_file for s in alternatives)
            same_rank = any((s >> 3) == (from_sq >> 3) for s in alternatives)
            if not same_file:
                disambiguation = "abcdefgh"[from_file]
            elif not same_rank:
                disambiguation = str((from_sq >> 3) + 1)
            else:
                disambiguation = "abcdefgh"[from_file] + str((from_sq >> 3) + 1)
        capture = "x" if target != 0 else ""
        base = letter + disambiguation + capture + sq_name(to_sq)

    undo = board._make(raw)
    suffix = ""
    try:
        if board.is_check():
            suffix = "#" if not board.has_legal_moves() else "+"
    finally:
        board._unmake(undo)
    return base + suffix


def parse_san(board, text: str) -> Move:
    """Parse SAN text against ``board`` and return the matching legal Move."""
    s = _clean_san(text)
    legal = board._legal_raw()

    if s in ("O-O", "O-O-O"):
        want_file = 6 if s == "O-O" else 2
        matches = []
        for raw in legal:
            from_sq, to_sq, _ = decode_move(raw)
            piece = board.squares[from_sq]
            abs_piece = piece if piece > 0 else -piece
            if (
                abs_piece == KING
                and (piece > 0) == (board.turn > 0)
                and to_sq == (from_sq // 8) * 8 + want_file
                and abs(to_sq - from_sq) == 2
            ):
                matches.append(raw)
        if not matches:
            raise IllegalMove(f"illegal castling: {text!r}")
        from_sq, to_sq, promo = decode_move(matches[0])
        return Move(from_sq, to_sq, promo)

    match = _SAN_RE.match(s)
    if not match:
        raise IllegalMove(f"invalid SAN: {text!r}")

    piece_letter = match.group("piece")
    piece_type = _PIECE_BY_LETTER[piece_letter] if piece_letter else PAWN
    dis_file = match.group("file")
    dis_rank = match.group("rank")
    dest_sq = parse_square(match.group("dest"))
    promo_letter = match.group("promo")
    promo_piece = _PROMO_BY_LETTER[promo_letter.upper()] if promo_letter else None
    if piece_type != PAWN and promo_letter:
        raise IllegalMove(f"promotion on non-pawn move: {text!r}")
    if piece_type == PAWN and promo_piece is not None and promo_piece not in PROMOTION_LETTERS:
        raise IllegalMove(f"invalid promotion: {text!r}")

    ready = []
    for raw in legal:
        from_sq, to_sq, promotion = decode_move(raw)
        if to_sq != dest_sq:
            continue
        piece = board.squares[from_sq]
        abs_piece = piece if piece > 0 else -piece
        if abs_piece != piece_type or (piece > 0) != (board.turn > 0):
            continue
        if abs_piece == KING and abs(to_sq - from_sq) == 2:
            continue
        if dis_file and "abcdefgh"[from_sq & 7] != dis_file:
            continue
        if dis_rank and str((from_sq >> 3) + 1) != dis_rank:
            continue
        if piece_type == PAWN:
            if promotion != promo_piece:
                continue
        elif promotion is not None:
            continue
        ready.append(raw)

    if not ready:
        raise IllegalMove(f"illegal SAN move: {text!r}")
    if len(ready) > 1:
        raise AmbiguousSan(f"ambiguous SAN move: {text!r}")
    from_sq, to_sq, promotion = decode_move(ready[0])
    return Move(from_sq, to_sq, promotion)
