"""Core chess types, constants and exceptions (pure stdlib, no I/O)."""

from __future__ import annotations

from typing import NamedTuple

# Piece types encoded as small positive ints.
PAWN = 1
KNIGHT = 2
BISHOP = 3
ROOK = 4
QUEEN = 5
KING = 6

WHITE = 1
BLACK = -1

PIECE_LETTERS = {
    PAWN: "P",
    KNIGHT: "N",
    BISHOP: "B",
    ROOK: "R",
    QUEEN: "Q",
    KING: "K",
}
LETTER_TO_PIECE = {v: k for k, v in PIECE_LETTERS.items()}
PROMOTION_PIECES = (QUEEN, ROOK, BISHOP, KNIGHT)
PROMOTION_LETTERS = {QUEEN: "q", ROOK: "r", BISHOP: "b", KNIGHT: "n"}

# Castling rights bitmask.
WK = 1
WQ = 2
BK = 4
BQ = 8

START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"

FILE_CHARS = "abcdefgh"


class ChessError(ValueError):
    """Base class for rules errors."""


class InvalidFen(ChessError):
    """Raised when a FEN string is malformed or illegal."""


class IllegalMove(ChessError):
    """Raised when a move is not legal in the current position."""


class AmbiguousSan(IllegalMove):
    """Raised when SAN text matches more than one legal move."""


def sq(file_index: int, rank_index: int) -> int:
    """0-based file (a=0) and rank (1=1) to a 0..63 square index."""
    return rank_index * 8 + file_index


def sq_name(square: int) -> str:
    return FILE_CHARS[square & 7] + str((square >> 3) + 1)


def parse_square(name: str) -> int:
    if len(name) != 2 or name[0] not in FILE_CHARS or name[1] not in "12345678":
        raise ChessError(f"invalid square: {name!r}")
    return (int(name[1]) - 1) * 8 + FILE_CHARS.index(name[0])


def piece_char(piece: int) -> str:
    """Board int piece value to FEN letter ('' for empty)."""
    if piece == 0:
        return ""
    letter = PIECE_LETTERS[abs(piece)]
    return letter if piece > 0 else letter.lower()


def char_piece(ch: str) -> int:
    """FEN letter to signed board piece value."""
    upper = ch.upper()
    if upper not in LETTER_TO_PIECE:
        raise InvalidFen(f"invalid piece character: {ch!r}")
    value = LETTER_TO_PIECE[upper]
    return value if ch.isupper() else -value


class Move(NamedTuple):
    """A legal move identified by from/to squares and optional promotion piece."""

    from_sq: int
    to_sq: int
    promotion: int | None = None

    @property
    def uci(self) -> str:
        suffix = PROMOTION_LETTERS[self.promotion] if self.promotion else ""
        return sq_name(self.from_sq) + sq_name(self.to_sq) + suffix

    def __str__(self) -> str:  # pragma: no cover - convenience
        return self.uci


# Raw move encoding used internally (int): from | to<<6 | promo<<12.
def encode_move(from_sq: int, to_sq: int, promotion: int = 0) -> int:
    return from_sq | (to_sq << 6) | (promotion << 12)


def decode_move(raw: int) -> tuple[int, int, int | None]:
    from_sq = raw & 63
    to_sq = (raw >> 6) & 63
    promo = (raw >> 12) & 7
    return from_sq, to_sq, (promo or None)


def raw_to_move(raw: int) -> Move:
    from_sq, to_sq, promo = decode_move(raw)
    return Move(from_sq, to_sq, promo)
