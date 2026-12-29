"""Pure-Python chess board: FEN, move generation, legality and game status."""

from __future__ import annotations

from dataclasses import dataclass

from .attacks import (
    BISHOP_RAYS,
    BLACK_KINGSIDE,
    BLACK_QUEENSIDE,
    KING_TARGETS,
    KNIGHT_TARGETS,
    PAWN_ATTACKERS_BLACK,
    PAWN_ATTACKERS_WHITE,
    QUEEN_RAYS,
    ROOK_RAYS,
    WHITE_KINGSIDE,
    WHITE_QUEENSIDE,
)
from .types import (
    BK,
    BQ,
    BISHOP,
    BLACK,
    KING,
    KNIGHT,
    PAWN,
    PROMOTION_LETTERS,
    PROMOTION_PIECES,
    QUEEN,
    ROOK,
    START_FEN,
    WHITE,
    WK,
    WQ,
    AmbiguousSan,
    ChessError,
    IllegalMove,
    InvalidFen,
    Move,
    char_piece,
    decode_move,
    encode_move,
    parse_square,
    piece_char,
    raw_to_move,
    sq_name,
)

_ROOK_FROM_RIGHTS = {0: WQ, 7: WK, 56: BQ, 63: BK}


@dataclass(frozen=True)
class Outcome:
    result: str  # "1-0", "0-1" or "1/2-1/2"
    reason: str  # checkmate, stalemate, insufficient_material, fifty_move, threefold_repetition
    winner: str | None  # "white", "black" or None


class Board:
    """A chess position with move generation, SAN/UCI parsing and game status."""

    def __init__(self, fen: str = START_FEN) -> None:
        self.squares: list[int] = [0] * 64
        self.turn: int = WHITE
        self.castling: int = 0
        self.ep: int = -1
        self.halfmove: int = 0
        self.fullmove: int = 1
        self._undo: list[tuple] = []
        self._keys: list[tuple] = []
        self._load_fen(fen)
        self._keys.append(self._position_key())

    # ------------------------------------------------------------------ FEN
    @classmethod
    def from_fen(cls, fen: str) -> "Board":
        return cls(fen)

    def _load_fen(self, fen: str) -> None:
        if not isinstance(fen, str):
            raise InvalidFen("FEN must be a string")
        if any(ch in fen for ch in ("\n", "\r", "\t", "\x00")):
            raise InvalidFen("FEN contains control characters")
        parts = fen.strip().split()
        if len(parts) < 4 or len(parts) > 6:
            raise InvalidFen("FEN must have 4 to 6 whitespace-separated fields")
        placement, side, castling_text, ep_text = parts[:4]
        halfmove_text = parts[4] if len(parts) >= 5 else "0"
        fullmove_text = parts[5] if len(parts) >= 6 else "1"

        ranks = placement.split("/")
        if len(ranks) != 8:
            raise InvalidFen("FEN placement must have 8 ranks")
        squares = [0] * 64
        counts = {WHITE: 0, BLACK: 0}
        kings = {WHITE: 0, BLACK: 0}
        pawns = {WHITE: 0, BLACK: 0}
        for row, rank_text in enumerate(ranks):
            rank_index = 7 - row
            file_index = 0
            previous_digit = False
            if not rank_text:
                raise InvalidFen("empty FEN rank")
            for ch in rank_text:
                if ch.isdigit():
                    if ch not in "12345678":
                        raise InvalidFen(f"invalid FEN digit: {ch!r}")
                    if previous_digit:
                        raise InvalidFen("consecutive digits in FEN rank")
                    previous_digit = True
                    count = int(ch)
                    if file_index + count > 8:
                        raise InvalidFen("FEN rank exceeds 8 files")
                    file_index += count
                else:
                    previous_digit = False
                    piece = char_piece(ch)
                    if file_index >= 8:
                        raise InvalidFen("FEN rank exceeds 8 files")
                    if abs(piece) == PAWN and rank_index in (0, 7):
                        raise InvalidFen("pawn on first or last rank")
                    square = rank_index * 8 + file_index
                    squares[square] = piece
                    sign = WHITE if piece > 0 else BLACK
                    counts[sign] += 1
                    if abs(piece) == KING:
                        kings[sign] += 1
                    elif abs(piece) == PAWN:
                        pawns[sign] += 1
                    file_index += 1
            if file_index != 8:
                raise InvalidFen("FEN rank does not cover 8 files")

        if kings[WHITE] != 1 or kings[BLACK] != 1:
            raise InvalidFen("FEN must have exactly one king per side")
        if counts[WHITE] > 16 or counts[BLACK] > 16:
            raise InvalidFen("too many pieces for one side")
        if pawns[WHITE] > 8 or pawns[BLACK] > 8:
            raise InvalidFen("too many pawns for one side")

        if side == "w":
            turn = WHITE
        elif side == "b":
            turn = BLACK
        else:
            raise InvalidFen(f"invalid side to move: {side!r}")

        castling = 0
        if castling_text != "-":
            if not castling_text or len(set(castling_text)) != len(castling_text):
                raise InvalidFen("invalid castling field")
            for ch in castling_text:
                if ch == "K":
                    castling |= WK
                elif ch == "Q":
                    castling |= WQ
                elif ch == "k":
                    castling |= BK
                elif ch == "q":
                    castling |= BQ
                else:
                    raise InvalidFen(f"invalid castling character: {ch!r}")
            if castling & WK and not (squares[4] == KING and squares[7] == ROOK):
                raise InvalidFen("white kingside castling right without king/rook on e1/h1")
            if castling & WQ and not (squares[4] == KING and squares[0] == ROOK):
                raise InvalidFen("white queenside castling right without king/rook on e1/a1")
            if castling & BK and not (squares[60] == -KING and squares[63] == -ROOK):
                raise InvalidFen("black kingside castling right without king/rook on e8/h8")
            if castling & BQ and not (squares[60] == -KING and squares[56] == -ROOK):
                raise InvalidFen("black queenside castling right without king/rook on e8/a8")

        ep = -1
        if ep_text != "-":
            if len(ep_text) != 2 or ep_text[0] not in "abcdefgh" or ep_text[1] not in "36":
                raise InvalidFen(f"invalid en passant square: {ep_text!r}")
            ep = parse_square(ep_text)
            expected_rank = 5 if turn == WHITE else 2
            if (ep >> 3) != expected_rank:
                raise InvalidFen("en passant square on wrong rank for side to move")
            if squares[ep] != 0:
                raise InvalidFen("en passant square is occupied")
            captured_sq = ep - 8 * turn
            if squares[captured_sq] != PAWN * (-turn):
                raise InvalidFen("en passant square without the double-pushed pawn")
            origin_sq = ep + 8 * turn
            if squares[origin_sq] != 0:
                raise InvalidFen("en passant origin square is occupied")

        if not halfmove_text.isdigit():
            raise InvalidFen("invalid halfmove clock")
        if not fullmove_text.isdigit():
            raise InvalidFen("invalid fullmove number")
        halfmove = int(halfmove_text)
        fullmove = int(fullmove_text)
        if halfmove > 10000:
            raise InvalidFen("halfmove clock out of range")
        if fullmove < 1 or fullmove > 1_000_000:
            raise InvalidFen("fullmove number out of range")

        self.squares = squares
        self.turn = turn
        self.castling = castling
        self.ep = ep
        self.halfmove = halfmove
        self.fullmove = fullmove

        # The side that just moved must not be left in check.
        opponent_king = squares.index(KING * (-turn))
        if self._attacked(opponent_king, turn):
            raise InvalidFen("side not to move is in check")

    def fen(self) -> str:
        ranks = []
        for rank_index in range(7, -1, -1):
            empty = 0
            row = []
            for file_index in range(8):
                piece = self.squares[rank_index * 8 + file_index]
                if piece == 0:
                    empty += 1
                else:
                    if empty:
                        row.append(str(empty))
                        empty = 0
                    row.append(piece_char(piece))
            if empty:
                row.append(str(empty))
            ranks.append("".join(row))
        placement = "/".join(ranks)
        side = "w" if self.turn == WHITE else "b"
        castling = ""
        if self.castling & WK:
            castling += "K"
        if self.castling & WQ:
            castling += "Q"
        if self.castling & BK:
            castling += "k"
        if self.castling & BQ:
            castling += "q"
        if not castling:
            castling = "-"
        ep = sq_name(self.ep) if self.ep != -1 else "-"
        return f"{placement} {side} {castling} {ep} {self.halfmove} {self.fullmove}"

    def startpos_fen(self) -> str:
        return self.fen()

    # -------------------------------------------------------------- attacks
    def _attacked(self, square: int, by: int) -> bool:
        squares = self.squares
        pawn = PAWN * by
        attackers = PAWN_ATTACKERS_WHITE[square] if by == WHITE else PAWN_ATTACKERS_BLACK[square]
        for attacker in attackers:
            if squares[attacker] == pawn:
                return True
        knight = KNIGHT * by
        for target in KNIGHT_TARGETS[square]:
            if squares[target] == knight:
                return True
        king = KING * by
        for target in KING_TARGETS[square]:
            if squares[target] == king:
                return True
        bishop = BISHOP * by
        queen = QUEEN * by
        for ray in BISHOP_RAYS[square]:
            for target in ray:
                piece = squares[target]
                if piece:
                    if piece == bishop or piece == queen:
                        return True
                    break
        rook = ROOK * by
        for ray in ROOK_RAYS[square]:
            for target in ray:
                piece = squares[target]
                if piece:
                    if piece == rook or piece == queen:
                        return True
                    break
        return False

    # ------------------------------------------------------------- movegen
    def _pseudo_raw(self) -> list[int]:
        squares = self.squares
        turn = self.turn
        white = turn == WHITE
        moves: list[int] = []
        ep = self.ep

        for from_sq in range(64):
            piece = squares[from_sq]
            if piece == 0 or (piece > 0) != white:
                continue
            abs_piece = piece if piece > 0 else -piece

            if abs_piece == PAWN:
                forward = 8 * turn
                rank_index = from_sq >> 3
                start_rank = 1 if white else 6
                promo_rank = 7 if white else 0
                one = from_sq + forward
                if 0 <= one < 64 and squares[one] == 0:
                    if (one >> 3) == promo_rank:
                        for promo in PROMOTION_PIECES:
                            moves.append(from_sq | (one << 6) | (promo << 12))
                    else:
                        moves.append(from_sq | (one << 6))
                        if rank_index == start_rank:
                            two = from_sq + 2 * forward
                            if squares[two] == 0:
                                moves.append(from_sq | (two << 6))
                file_index = from_sq & 7
                for df in (-1, 1):
                    nf = file_index + df
                    if nf < 0 or nf > 7:
                        continue
                    to_sq = from_sq + forward + df
                    if to_sq < 0 or to_sq > 63:
                        continue
                    target = squares[to_sq]
                    if target != 0:
                        if (target > 0) != white:
                            if (to_sq >> 3) == promo_rank:
                                for promo in PROMOTION_PIECES:
                                    moves.append(from_sq | (to_sq << 6) | (promo << 12))
                            else:
                                moves.append(from_sq | (to_sq << 6))
                    elif ep != -1 and to_sq == ep:
                        captured_sq = to_sq - 8 * turn
                        captured = squares[captured_sq]
                        if abs(captured) == PAWN and (captured > 0) != white:
                            moves.append(from_sq | (to_sq << 6))

            elif abs_piece == KNIGHT:
                for to_sq in KNIGHT_TARGETS[from_sq]:
                    target = squares[to_sq]
                    if target == 0 or (target > 0) != white:
                        moves.append(from_sq | (to_sq << 6))

            elif abs_piece == KING:
                for to_sq in KING_TARGETS[from_sq]:
                    target = squares[to_sq]
                    if target == 0 or (target > 0) != white:
                        moves.append(from_sq | (to_sq << 6))
                if white:
                    castles = (WHITE_KINGSIDE, WHITE_QUEENSIDE)
                    enemy = BLACK
                else:
                    castles = (BLACK_KINGSIDE, BLACK_QUEENSIDE)
                    enemy = WHITE
                for king_sq, rook_sq, empty_sqs, attack_sqs, bit in castles:
                    if not (self.castling & bit):
                        continue
                    if squares[king_sq] != KING * turn or squares[rook_sq] != ROOK * turn:
                        continue
                    if any(squares[s] != 0 for s in empty_sqs):
                        continue
                    if any(self._attacked(s, enemy) for s in attack_sqs):
                        continue
                    moves.append(king_sq | (attack_sqs[-1] << 6))

            else:
                if abs_piece == BISHOP:
                    rays = BISHOP_RAYS[from_sq]
                elif abs_piece == ROOK:
                    rays = ROOK_RAYS[from_sq]
                else:
                    rays = QUEEN_RAYS[from_sq]
                for ray in rays:
                    for to_sq in ray:
                        target = squares[to_sq]
                        if target == 0:
                            moves.append(from_sq | (to_sq << 6))
                        else:
                            if (target > 0) != white:
                                moves.append(from_sq | (to_sq << 6))
                            break
        return moves

    def _make(self, raw: int) -> tuple:
        from_sq = raw & 63
        to_sq = (raw >> 6) & 63
        promo = (raw >> 12) & 7
        squares = self.squares
        piece = squares[from_sq]
        turn = self.turn
        abs_piece = piece if piece > 0 else -piece
        captured = squares[to_sq]
        captured_sq = to_sq
        undo = (raw, piece, captured, captured_sq, self.castling, self.ep, self.halfmove, self.fullmove)

        if abs_piece == PAWN and to_sq == self.ep and squares[to_sq] == 0 and (to_sq & 7) != (from_sq & 7):
            captured_sq = to_sq - 8 * turn
            captured = squares[captured_sq]
            undo = (raw, piece, captured, captured_sq, self.castling, self.ep, self.halfmove, self.fullmove)
            squares[captured_sq] = 0

        rights = self.castling
        if abs_piece == KING:
            rights &= ~(3 if turn == WHITE else 12)
        elif abs_piece == ROOK:
            bit = _ROOK_FROM_RIGHTS.get(from_sq)
            if bit:
                rights &= ~bit
        if captured:
            abs_captured = captured if captured > 0 else -captured
            if abs_captured == ROOK:
                bit = _ROOK_FROM_RIGHTS.get(captured_sq)
                if bit:
                    rights &= ~bit
        self.castling = rights

        squares[from_sq] = 0
        if promo:
            squares[to_sq] = promo * turn
        else:
            squares[to_sq] = piece

        if abs_piece == KING and abs(to_sq - from_sq) == 2:
            if (to_sq & 7) == 6:
                rook_from = from_sq + 3
                rook_to = from_sq + 1
            else:
                rook_from = from_sq - 4
                rook_to = from_sq - 1
            squares[rook_to] = squares[rook_from]
            squares[rook_from] = 0

        if abs_piece == PAWN and abs(to_sq - from_sq) == 16:
            self.ep = from_sq + 8 * turn
        else:
            self.ep = -1

        if abs_piece == PAWN or captured:
            self.halfmove = 0
        else:
            self.halfmove += 1
        if turn == BLACK:
            self.fullmove += 1
        self.turn = -turn
        return undo

    def _unmake(self, undo: tuple) -> None:
        raw, piece, captured, captured_sq, castling, ep, halfmove, fullmove = undo
        from_sq = raw & 63
        to_sq = (raw >> 6) & 63
        squares = self.squares
        squares[to_sq] = 0
        squares[from_sq] = piece
        if captured:
            squares[captured_sq] = captured
        abs_piece = piece if piece > 0 else -piece
        if abs_piece == KING and abs(to_sq - from_sq) == 2:
            if (to_sq & 7) == 6:
                rook_from = from_sq + 3
                rook_to = from_sq + 1
            else:
                rook_from = from_sq - 4
                rook_to = from_sq - 1
            squares[rook_from] = squares[rook_to]
            squares[rook_to] = 0
        self.turn = -self.turn
        self.castling = castling
        self.ep = ep
        self.halfmove = halfmove
        self.fullmove = fullmove

    def _legal_raw(self) -> list[int]:
        legal = []
        turn = self.turn
        enemy = -turn
        king_piece = KING * turn
        for raw in self._pseudo_raw():
            undo = self._make(raw)
            king_sq = self.squares.index(king_piece)
            if not self._attacked(king_sq, enemy):
                legal.append(raw)
            self._unmake(undo)
        return legal

    def legal_moves(self) -> list[Move]:
        return [raw_to_move(raw) for raw in self._legal_raw()]

    def is_legal(self, move: Move) -> bool:
        try:
            raw = encode_move(move.from_sq, move.to_sq, move.promotion or 0)
        except (AttributeError, TypeError):
            return False
        return raw in self._legal_raw()

    # ------------------------------------------------------------ play/pop
    def _position_key(self) -> tuple:
        ep = self.ep
        if ep != -1:
            attackers = PAWN_ATTACKERS_WHITE[ep] if self.turn == WHITE else PAWN_ATTACKERS_BLACK[ep]
            pawn = PAWN * self.turn
            if not any(self.squares[a] == pawn for a in attackers):
                ep = -1
        return (tuple(self.squares), self.turn, self.castling, ep)

    def push(self, move: Move | str) -> Move:
        if isinstance(move, str):
            move = self.parse_uci(move)
        if not isinstance(move, Move):
            raise IllegalMove(f"not a move: {move!r}")
        raw = encode_move(move.from_sq, move.to_sq, move.promotion or 0)
        if raw not in self._legal_raw():
            raise IllegalMove(f"illegal move: {move.uci}")
        undo = self._make(raw)
        self._undo.append(undo)
        self._keys.append(self._position_key())
        return move

    def pop(self) -> Move:
        if not self._undo:
            raise IndexError("pop from empty move stack")
        undo = self._undo.pop()
        from_sq = undo[0] & 63
        to_sq = (undo[0] >> 6) & 63
        promo = (undo[0] >> 12) & 7
        self._unmake(undo)
        self._keys.pop()
        return Move(from_sq, to_sq, promo or None)

    def copy(self) -> "Board":
        dup = Board.from_fen(self.fen())
        dup._keys = list(self._keys)
        return dup

    def history_length(self) -> int:
        return len(self._undo)

    # ---------------------------------------------------------------- UCI
    def parse_uci(self, uci: str) -> Move:
        if not isinstance(uci, str):
            raise IllegalMove(f"invalid UCI move: {uci!r}")
        if any(ch in uci for ch in ("\n", "\r", "\x00")):
            raise IllegalMove(f"invalid UCI move: {uci!r}")
        text = uci.strip()
        if len(text) not in (4, 5):
            raise IllegalMove(f"invalid UCI move: {uci!r}")
        try:
            from_sq = parse_square(text[:2])
            to_sq = parse_square(text[2:4])
        except ChessError as exc:
            raise IllegalMove(f"invalid UCI move: {uci!r}") from exc
        promotion = None
        if len(text) == 5:
            p = text[4].lower()
            if p not in PROMOTION_LETTERS.values():
                raise IllegalMove(f"invalid promotion in UCI move: {uci!r}")
            promotion = {v: k for k, v in PROMOTION_LETTERS.items()}[p]
        move = Move(from_sq, to_sq, promotion)
        raw = encode_move(from_sq, to_sq, promotion or 0)
        if raw not in self._legal_raw():
            raise IllegalMove(f"illegal move: {text}")
        return move

    def move_to_uci(self, move: Move) -> str:
        return Move(move.from_sq, move.to_sq, move.promotion).uci

    # ---------------------------------------------------------------- SAN
    def san(self, move: Move | str) -> str:
        from .san import san_for_move

        if isinstance(move, str):
            move = self.parse_uci(move)
        return san_for_move(self, move)

    def parse_san(self, text: str) -> Move:
        from .san import parse_san

        return parse_san(self, text)

    # ------------------------------------------------------------- status
    def king_square(self, color: int | None = None) -> int:
        sign = self.turn if color is None else color
        try:
            return self.squares.index(KING * sign)
        except ValueError as exc:  # pragma: no cover - guarded by FEN validation
            raise InvalidFen("king missing from board") from exc

    def is_check(self, color: int | None = None) -> bool:
        sign = self.turn if color is None else color
        return self._attacked(self.king_square(sign), -sign)

    def has_legal_moves(self) -> bool:
        return bool(self._legal_raw())

    def is_checkmate(self) -> bool:
        return self.is_check() and not self.has_legal_moves()

    def is_stalemate(self) -> bool:
        return not self.is_check() and not self.has_legal_moves()

    def is_fifty_move(self) -> bool:
        return self.halfmove >= 100

    def is_threefold_repetition(self) -> bool:
        key = self._keys[-1]
        return self._keys.count(key) >= 3

    def is_fivefold_repetition(self) -> bool:
        key = self._keys[-1]
        return self._keys.count(key) >= 5

    def is_insufficient_material(self) -> bool:
        knights = 0
        bishops = 0
        bishop_colors = set()
        for square, piece in enumerate(self.squares):
            if piece == 0:
                continue
            abs_piece = piece if piece > 0 else -piece
            if abs_piece == KING:
                continue
            if abs_piece == KNIGHT:
                knights += 1
            elif abs_piece == BISHOP:
                bishops += 1
                bishop_colors.add(((square >> 3) + (square & 7)) & 1)
            else:
                return False
        if knights + bishops <= 1:
            return True
        if knights == 0 and len(bishop_colors) <= 1:
            return True
        return False

    def outcome(self) -> Outcome | None:
        if not self.has_legal_moves():
            if self.is_check():
                if self.turn == WHITE:
                    return Outcome("0-1", "checkmate", "black")
                return Outcome("1-0", "checkmate", "white")
            return Outcome("1/2-1/2", "stalemate", None)
        if self.is_insufficient_material():
            return Outcome("1/2-1/2", "insufficient_material", None)
        if self.is_fifty_move():
            return Outcome("1/2-1/2", "fifty_move", None)
        if self.is_threefold_repetition():
            return Outcome("1/2-1/2", "threefold_repetition", None)
        return None

    def is_game_over(self) -> bool:
        return self.outcome() is not None

    def __repr__(self) -> str:  # pragma: no cover - debugging aid
        return f"Board({self.fen()!r})"
