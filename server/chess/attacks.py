"""Precomputed square attack/ray tables for the 8x8 board."""

from __future__ import annotations

KNIGHT_OFFSETS = ((1, 2), (2, 1), (2, -1), (1, -2), (-1, -2), (-2, -1), (-2, 1), (-1, 2))
KING_OFFSETS = ((1, 1), (1, 0), (1, -1), (0, 1), (0, -1), (-1, 1), (-1, 0), (-1, -1))
BISHOP_DIRS = ((1, 1), (1, -1), (-1, 1), (-1, -1))
ROOK_DIRS = ((1, 0), (-1, 0), (0, 1), (0, -1))


def _on_board(file_index: int, rank_index: int) -> bool:
    return 0 <= file_index < 8 and 0 <= rank_index < 8


def _build_knight() -> tuple[tuple[int, ...], ...]:
    table = []
    for square in range(64):
        f, r = square & 7, square >> 3
        table.append(
            tuple((r + dr) * 8 + (f + df) for dr, df in KNIGHT_OFFSETS if _on_board(f + df, r + dr))
        )
    return tuple(table)


def _build_king() -> tuple[tuple[int, ...], ...]:
    table = []
    for square in range(64):
        f, r = square & 7, square >> 3
        table.append(
            tuple((r + dr) * 8 + (f + df) for dr, df in KING_OFFSETS if _on_board(f + df, r + dr))
        )
    return tuple(table)


def _build_pawn_attackers(sign: int) -> tuple[tuple[int, ...], ...]:
    """Squares from which a pawn of ``sign`` attacks ``square``."""
    table = []
    for square in range(64):
        f, r = square & 7, square >> 3
        # A white pawn on (r-1, f+-1) attacks (r, f); black from (r+1, f+-1).
        source_rank = r - sign
        attackers = []
        for df in (-1, 1):
            nf = f + df
            if _on_board(nf, source_rank):
                attackers.append(source_rank * 8 + nf)
        table.append(tuple(attackers))
    return tuple(table)


def _build_rays(directions: tuple[tuple[int, int], ...]) -> tuple[tuple[tuple[int, ...], ...], ...]:
    table = []
    for square in range(64):
        f, r = square & 7, square >> 3
        rays = []
        for dr, df in directions:
            ray = []
            nf, nr = f + df, r + dr
            while _on_board(nf, nr):
                ray.append(nr * 8 + nf)
                nf += df
                nr += dr
            rays.append(tuple(ray))
        table.append(tuple(rays))
    return tuple(table)


KNIGHT_TARGETS = _build_knight()
KING_TARGETS = _build_king()
PAWN_ATTACKERS_WHITE = _build_pawn_attackers(1)
PAWN_ATTACKERS_BLACK = _build_pawn_attackers(-1)
BISHOP_RAYS = _build_rays(BISHOP_DIRS)
ROOK_RAYS = _build_rays(ROOK_DIRS)
QUEEN_RAYS = tuple(b + r for b, r in zip(BISHOP_RAYS, ROOK_RAYS))

# Castling topology: (king_sq, rook_sq, path squares that must be empty, king path squares not attacked, rights bit)
WHITE_KINGSIDE = (4, 7, (5, 6), (4, 5, 6), 1)
WHITE_QUEENSIDE = (4, 0, (1, 2, 3), (4, 3, 2), 2)
BLACK_KINGSIDE = (60, 63, (61, 62), (60, 61, 62), 4)
BLACK_QUEENSIDE = (60, 56, (57, 58, 59), (60, 59, 58), 8)
