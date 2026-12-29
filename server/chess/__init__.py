"""Pure-Python chess rules package (no I/O).

Public surface:
- ``Board`` for FEN, legal move generation, SAN/UCI moves and game status.
- ``Move``, ``Outcome`` and rules exceptions.
- ``parse_pgn`` / ``serialize_pgn`` for mainline PGN batches.
- ``perft`` / ``perft_divide`` for move-generation node counts.
"""

from .board import Board, Outcome
from .pgn import (
    ParsedGame,
    ParsedMove,
    PgnError,
    PgnParseError,
    canonical_pgn,
    game_sha256,
    parse_game,
    parse_pgn,
    serialize_pgn,
    split_pgn_games,
)
from .perft import perft, perft_divide
from .types import (
    BLACK,
    START_FEN,
    WHITE,
    AmbiguousSan,
    ChessError,
    IllegalMove,
    InvalidFen,
    Move,
    sq_name,
    parse_square,
)

__all__ = [
    "Board",
    "Outcome",
    "Move",
    "ParsedGame",
    "ParsedMove",
    "PgnError",
    "PgnParseError",
    "START_FEN",
    "WHITE",
    "BLACK",
    "ChessError",
    "InvalidFen",
    "IllegalMove",
    "AmbiguousSan",
    "parse_pgn",
    "parse_game",
    "serialize_pgn",
    "canonical_pgn",
    "game_sha256",
    "split_pgn_games",
    "perft",
    "perft_divide",
    "sq_name",
    "parse_square",
]
