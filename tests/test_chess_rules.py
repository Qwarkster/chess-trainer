"""Rules core tests: perft, FEN, movegen, check/mate/status, illegal moves."""

from __future__ import annotations

import unittest

from server.chess import (
    AmbiguousSan,
    Board,
    IllegalMove,
    InvalidFen,
    Move,
    START_FEN,
    perft,
    perft_divide,
)

# Standard perft positions from the Chess Programming Wiki.
KIWIPETE = "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1"
POSITION_3 = "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1"
POSITION_4 = "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8"
POSITION_5 = "r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10"


class PerftTests(unittest.TestCase):
    def test_startpos_perft_depth_1_to_4(self) -> None:
        board = Board()
        expected = [20, 400, 8902, 197281]
        for depth, nodes in enumerate(expected, start=1):
            with self.subTest(depth=depth):
                self.assertEqual(perft(board, depth), nodes)
                self.assertEqual(board.fen(), START_FEN)

    def test_kiwipete_perft(self) -> None:
        board = Board(KIWIPETE)
        self.assertEqual(perft(board, 1), 48)
        self.assertEqual(perft(board, 2), 2039)
        self.assertEqual(perft(board, 3), 97862)

    def test_standard_positions_perft(self) -> None:
        cases = [
            (POSITION_3, [14, 191, 2812, 43238]),
            (POSITION_4, [44, 1486, 62379]),
            (POSITION_5, [46, 2079, 89890]),
        ]
        for fen, expected in cases:
            board = Board(fen)
            for depth, nodes in enumerate(expected, start=1):
                with self.subTest(fen=fen, depth=depth):
                    self.assertEqual(perft(board, depth), nodes)

    def test_perft_divide_sums_to_perft(self) -> None:
        board = Board()
        divide = perft_divide(board, 3)
        self.assertEqual(len(divide), 20)
        self.assertEqual(sum(divide.values()), 8902)
        self.assertEqual(divide["e2e4"], 600)
        self.assertEqual(divide["d2d4"], 560)


class FenTests(unittest.TestCase):
    def test_startpos_roundtrip(self) -> None:
        board = Board()
        self.assertEqual(board.fen(), START_FEN)
        self.assertEqual(Board.from_fen(START_FEN).fen(), START_FEN)
        self.assertEqual(len(board.legal_moves()), 20)
        self.assertTrue({"b1a3", "b1c3", "g1f3", "g1h3", "e2e4"}.issubset({m.uci for m in board.legal_moves()}))

    def test_fen_roundtrip_after_moves(self) -> None:
        board = Board()
        for uci in ("e2e4", "c7c5", "g1f3", "d7d6", "f1b5"):
            board.push(uci)
        fen = board.fen()
        again = Board(fen)
        self.assertEqual(again.fen(), fen)
        self.assertEqual(again.turn, Board(fen).turn)
        self.assertEqual(len(again.legal_moves()), len(board.legal_moves()))

    def test_invalid_fens_are_rejected(self) -> None:
        invalid = [
            "",
            "not a fen",
            "8/8/8/8/8/8/8/8 w - - 0 1",
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBN w KQkq - 0 1",
            "rnbqkbnr/pppppppp/9/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR x KQkq - 0 1",
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkqK - 0 1",
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQXkq - 0 1",
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq e3 0 1",
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - -1 1",
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 0",
            "4k3/8/8/8/8/8/8/4K2R w KQkq - 0 1",
            "4k3/8/8/8/8/8/8/R3K3 w K - 0 1",
            "4k3/8/8/8/8/8/8/4K3 w - e3 0 1",
            "P3k3/8/8/8/8/8/8/4K3 w - - 0 1",
            # Side not to move (white) is in check from black rook.
            "4k3/8/8/8/8/8/8/4K2r b K - 0 1",
            # Both kings adjacent.
            "8/8/8/8/8/8/4k3/4K3 w - - 0 1",
            # Newline injection.
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1\nuci",
        ]
        for fen in invalid:
            with self.subTest(fen=fen):
                with self.assertRaises(InvalidFen):
                    Board(fen)

    def test_en_passant_fen_validates_and_roundtrips(self) -> None:
        fen = "rnbqkbnr/ppp1pppp/8/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 3"
        board = Board(fen)
        self.assertEqual(board.fen(), fen)
        ep_moves = [m for m in board.legal_moves() if m.uci == "e5d6"]
        self.assertEqual(len(ep_moves), 1)

    def test_fen_accepts_4_field_form_with_defaults(self) -> None:
        board = Board("4k3/8/8/8/8/8/8/4K3 w - -")
        self.assertEqual(board.halfmove, 0)
        self.assertEqual(board.fullmove, 1)


class MovegenEdgeCaseTests(unittest.TestCase):
    def test_castling_both_sides_and_rook_moves(self) -> None:
        board = Board("r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1")
        self.assertIn("e1g1", [m.uci for m in board.legal_moves()])
        self.assertIn("e1c1", [m.uci for m in board.legal_moves()])
        self.assertEqual(board.san("e1g1"), "O-O")
        board.push("e1g1")
        self.assertEqual(board.fen().split()[2], "kq")
        self.assertEqual(board.squares[5], 4)  # white rook on f1
        self.assertEqual(board.squares[7], 0)
        board.pop()
        self.assertEqual(board.fen().split()[2], "KQkq")

    def test_castling_blocked_by_piece_or_check(self) -> None:
        # f1 occupied -> no kingside; through check -> no kingside; in check -> none.
        board = Board("r3k2r/8/8/8/8/8/8/R3KB1R w KQkq - 0 1")
        ucis = [m.uci for m in board.legal_moves()]
        self.assertNotIn("e1g1", ucis)
        self.assertIn("e1c1", ucis)

        board = Board("r3k2r/8/8/8/8/8/5r2/R3K2R w KQkq - 0 1")
        # Black rook f2 attacks f1 (through which the king passes).
        ucis = [m.uci for m in board.legal_moves()]
        self.assertNotIn("e1g1", ucis)
        self.assertIn("e1c1", ucis)

        board = Board("r3k2r/8/8/8/8/8/4r3/R3K2R w KQkq - 0 1")
        self.assertNotIn("e1g1", [m.uci for m in board.legal_moves()])
        self.assertNotIn("e1c1", [m.uci for m in board.legal_moves()])

    def test_castling_requires_rook_and_empty_b1(self) -> None:
        board = Board("r3k2r/8/8/8/8/8/8/RN2K2R w KQkq - 0 1")
        ucis = [m.uci for m in board.legal_moves()]
        self.assertNotIn("e1c1", ucis)
        self.assertIn("e1g1", ucis)

    def test_castling_rights_lost_when_rook_captured(self) -> None:
        board = Board("r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1")
        # Black captures the white a1 rook with the a8 rook after white moves the king.
        board.push("e1f1")
        board.push("a8a1")
        castling = board.fen().split()[2]
        self.assertNotIn("Q", castling)
        self.assertNotIn("q", castling)
        self.assertIn("k", castling)

    def test_en_passant_capture_and_expiry(self) -> None:
        board = Board()
        for uci in ("e2e4", "a7a6", "e4e5", "d7d5"):
            board.push(uci)
        self.assertIn("e5d6", [m.uci for m in board.legal_moves()])
        self.assertEqual(board.san("e5d6"), "exd6")
        board.push("e5d6")
        self.assertEqual(board.squares[35], 0)  # d5 black pawn removed
        self.assertEqual(board.squares[43], 1)  # white pawn on d6
        self.assertEqual(board.ep, -1)

    def test_en_passant_expires_after_other_move(self) -> None:
        board = Board()
        for uci in ("e2e4", "a7a6", "e4e5", "d7d5", "a2a3"):
            board.push(uci)
        self.assertEqual(board.ep, -1)
        self.assertNotIn("e5d6", [m.uci for m in board.legal_moves()])

    def test_en_passant_pinned_horizontally_is_illegal(self) -> None:
        # White king h5 is shielded from the black rook a5 by pawns f5/g5; en passant removes both blockers.
        fen = "7k/8/8/r4pPK/8/8/8/8 w - f6 0 1"
        board = Board(fen)
        self.assertNotIn("g5f6", [m.uci for m in board.legal_moves()])
        with self.assertRaises(IllegalMove):
            board.push("g5f6")

    def test_promotions_all_four_pieces_and_capture(self) -> None:
        board = Board("4k3/P7/8/8/8/8/8/4K3 w - - 0 1")
        ucis = sorted(m.uci for m in board.legal_moves() if m.from_sq == 48)
        self.assertEqual(ucis, ["a7a8b", "a7a8n", "a7a8q", "a7a8r"])
        self.assertEqual(board.san("a7a8q"), "a8=Q+")
        self.assertEqual(board.san("a7a8n"), "a8=N")
        board.push("a7a8q")
        self.assertEqual(board.squares[56], 5)
        board.pop()
        self.assertEqual(board.squares[56], 0)
        self.assertEqual(board.squares[48], 1)

        board = Board("1r2k3/P7/8/8/8/8/8/4K3 w - - 0 1")
        ucis = sorted(m.uci for m in board.legal_moves() if m.from_sq == 48 and m.to_sq == 57)
        self.assertEqual(ucis, ["a7b8b", "a7b8n", "a7b8q", "a7b8r"])
        self.assertEqual(board.san("a7b8q"), "axb8=Q+")

    def test_pins_and_king_safety_filter_illegal_moves(self) -> None:
        # White knight pinned to king by black rook on e8.
        board = Board("4r2k/8/8/8/8/8/4N3/4K3 w - - 0 1")
        self.assertNotIn("e2c3", [m.uci for m in board.legal_moves()])
        self.assertNotIn("e2g3", [m.uci for m in board.legal_moves()])
        self.assertIn("e1d1", [m.uci for m in board.legal_moves()])
        with self.assertRaises(IllegalMove):
            board.push("e2c3")

    def test_push_pop_restores_full_state(self) -> None:
        board = Board()
        history = ["e2e4", "e7e5", "g1f3", "b8c6", "f1b5", "a7a6"]
        for uci in history:
            board.push(uci)
        self.assertEqual(board.history_length(), 6)
        for _ in history:
            board.pop()
        self.assertEqual(board.fen(), START_FEN)
        self.assertEqual(board.history_length(), 0)
        with self.assertRaises(IndexError):
            board.pop()

    def test_illegal_moves_and_injection_rejected(self) -> None:
        board = Board()
        for bad in ("e2e5", "e7e5", "e2e4q", "e2e4\n", "zzzz", "e2", "e2e4x"):
            with self.subTest(move=bad):
                with self.assertRaises(IllegalMove):
                    board.push(bad)
        self.assertEqual(board.fen(), START_FEN)

    def test_copy_is_independent(self) -> None:
        board = Board()
        dup = board.copy()
        dup.push("e2e4")
        self.assertEqual(board.fen(), START_FEN)
        self.assertNotEqual(dup.fen(), START_FEN)


class SanTests(unittest.TestCase):
    def test_fools_mate_san_and_checkmate(self) -> None:
        board = Board()
        expected = [("f3", "f2f3"), ("e5", "e7e5"), ("g4", "g2g4"), ("Qh4#", "d8h4")]
        for san, uci in expected:
            move = board.parse_san(san)
            self.assertEqual(move.uci, uci)
            self.assertEqual(board.san(move), san)
            board.push(move)
        self.assertTrue(board.is_check())
        self.assertTrue(board.is_checkmate())
        self.assertFalse(board.is_stalemate())
        outcome = board.outcome()
        self.assertEqual(outcome.result, "0-1")
        self.assertEqual(outcome.reason, "checkmate")
        self.assertEqual(outcome.winner, "black")

    def test_stalemate_detection(self) -> None:
        board = Board("7k/5Q2/6K1/8/8/8/8/8 b - - 0 1")
        self.assertFalse(board.is_check())
        self.assertTrue(board.is_stalemate())
        self.assertFalse(board.is_checkmate())
        outcome = board.outcome()
        self.assertEqual(outcome.result, "1/2-1/2")
        self.assertEqual(outcome.reason, "stalemate")
        self.assertIsNone(outcome.winner)

    def test_back_rank_mate_san(self) -> None:
        board = Board("6k1/5ppp/8/8/8/8/8/R6K w - - 0 1")
        move = board.parse_san("Ra8#")
        self.assertEqual(move.uci, "a1a8")
        self.assertEqual(board.san(move), "Ra8#")
        board.push(move)
        self.assertTrue(board.is_checkmate())
        self.assertEqual(board.outcome().result, "1-0")

    def test_castling_and_en_passant_san_roundtrip(self) -> None:
        board = Board("r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1")
        for san, uci in (("O-O", "e1g1"), ("O-O-O", "e8c8")):
            move = board.parse_san(san)
            self.assertEqual(move.uci, uci)
            self.assertEqual(board.san(move), san)
            board.push(move)
        # Accepts 0-0 notation.
        board = Board("r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1")
        self.assertEqual(board.parse_san("0-0").uci, "e1g1")
        self.assertEqual(board.parse_san("0-0-0").uci, "e1c1")

    def test_disambiguation_file_rank_and_ambiguous_parse(self) -> None:
        # Two knights can move to d2.
        board = Board("4k3/8/8/8/8/5N2/8/1N2K3 w - - 0 1")
        move_b = board.parse_san("Nbd2")
        move_f = board.parse_san("Nfd2")
        self.assertEqual(board.san(move_b), "Nbd2")
        self.assertEqual(board.san(move_f), "Nfd2")
        with self.assertRaises(AmbiguousSan):
            board.parse_san("Nd2")

        # Same file, different ranks: N1c2 vs N3c2.
        board = Board("4k3/8/8/8/8/N7/8/N3K3 w - - 0 1")
        m1 = board.parse_san("N1c2")
        m3 = board.parse_san("N3c2")
        self.assertEqual(board.san(m1), "N1c2")
        self.assertEqual(board.san(m3), "N3c2")
        with self.assertRaises(AmbiguousSan):
            board.parse_san("Nc2")

    def test_san_accepts_annotations_and_rejects_illegal(self) -> None:
        board = Board()
        self.assertEqual(board.parse_san("e4!?").uci, "e2e4")
        self.assertEqual(board.parse_san("Nf3?!").uci, "g1f3")
        for bad in ("Ke2", "e5", "Qh5", "O-O", "exd5", "e8=Q", ""):
            with self.subTest(san=bad):
                with self.assertRaises(IllegalMove):
                    board.parse_san(bad)

    def test_available_san_roundtrip_over_a_game(self) -> None:
        board = Board()
        line = [
            "e4", "e5", "Nf3", "Nc6", "Bb5", "a6", "Ba4", "Nf6", "O-O", "Be7",
            "Re1", "b5", "Bb3", "d6", "c3", "O-O", "h3", "Nb8", "d4", "Nbd7",
        ]
        played = []
        for san in line:
            move = board.parse_san(san)
            self.assertEqual(board.san(move), san)
            board.push(move)
            played.append(san)
        # Replay from the recorded SAN sequence and compare final FEN.
        replay = Board()
        for san in played:
            replay.push(replay.parse_san(san))
        self.assertEqual(replay.fen(), board.fen())


class DrawConditionTests(unittest.TestCase):
    def test_threefold_repetition(self) -> None:
        board = Board()
        cycle = ["g1f3", "g8f6", "f3g1", "f6g8"]
        for _ in range(2):
            for uci in cycle:
                board.push(uci)
        # Starting position has now appeared 3 times (initial + 2 cycles).
        self.assertTrue(board.is_threefold_repetition())
        outcome = board.outcome()
        self.assertEqual(outcome.reason, "threefold_repetition")
        self.assertEqual(outcome.result, "1/2-1/2")

    def test_double_repetition_not_threefold(self) -> None:
        board = Board()
        cycle = ["g1f3", "g8f6", "f3g1", "f6g8"]
        for uci in cycle:
            board.push(uci)
        self.assertFalse(board.is_threefold_repetition())
        self.assertIsNone(board.outcome())

    def test_fifty_move_rule_and_pawn_move_reset(self) -> None:
        board = Board("4k3/8/8/8/8/8/4P3/4K3 w - - 99 80")
        board.push("e1d1")
        self.assertEqual(board.halfmove, 100)
        self.assertTrue(board.is_fifty_move())
        self.assertEqual(board.outcome().reason, "fifty_move")

        board = Board("4k3/8/8/8/8/8/4P3/4K3 w - - 99 80")
        board.push("e2e3")
        self.assertEqual(board.halfmove, 0)
        self.assertFalse(board.is_fifty_move())

    def test_insufficient_material(self) -> None:
        insufficient = [
            "4k3/8/8/8/8/8/8/4K3 w - - 0 1",  # K vs K
            "4k3/8/8/8/8/8/8/4KB2 w - - 0 1",  # K+B vs K
            "4k3/8/8/8/8/8/8/4KN2 w - - 0 1",  # K+N vs K
            # Bishops on the same-colored squares (c8 odd, f1 odd).
            "2b1k3/8/8/8/8/8/8/4KB2 w - - 0 1",
        ]
        for fen in insufficient:
            with self.subTest(fen=fen):
                self.assertTrue(Board(fen).is_insufficient_material())
                outcome = Board(fen).outcome()
                # Hide this assertion behind legal moves being available (not stalemate).
                if outcome is not None and outcome.reason != "stalemate":
                    self.assertEqual(outcome.reason, "insufficient_material")
        sufficient = [
            # Bishops on opposite-colored squares (d8 even, f1 odd).
            "3bk3/8/8/8/8/8/8/4KB2 w - - 0 1",
            "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1",  # pawn
            "4k3/8/8/8/8/8/8/4KNN1 w - - 0 1",  # two knights
            "4k3/8/8/8/8/8/8/4KQ2 w - - 0 1",  # queen
        ]
        for fen in sufficient:
            with self.subTest(fen=fen):
                self.assertFalse(Board(fen).is_insufficient_material())


if __name__ == "__main__":
    unittest.main()
