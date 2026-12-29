"""Perft (performance test) move-generation node counter."""

from __future__ import annotations

from .board import Board
from .types import PROMOTION_LETTERS, decode_move, sq_name


def perft(board: Board, depth: int) -> int:
    """Count leaf nodes of the legal move tree to ``depth`` plies."""
    if depth < 0:
        raise ValueError("depth must be >= 0")
    if depth == 0:
        return 1
    moves = board._legal_raw()
    if depth == 1:
        return len(moves)
    total = 0
    for raw in moves:
        undo = board._make(raw)
        total += perft(board, depth - 1)
        board._unmake(undo)
    return total


def perft_divide(board: Board, depth: int) -> dict[str, int]:
    """Return per-root-move node counts for diagnostics."""
    if depth <= 0:
        raise ValueError("depth must be >= 1")
    counts: dict[str, int] = {}
    for raw in board._legal_raw():
        from_sq, to_sq, promo = decode_move(raw)
        name = sq_name(from_sq) + sq_name(to_sq)
        if promo:
            name += PROMOTION_LETTERS[promo]
        undo = board._make(raw)
        counts[name] = perft(board, depth - 1) if depth > 1 else 1
        board._unmake(undo)
    return counts
