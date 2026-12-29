"""Mainline PGN parse/serialize, normalization, dedupe hash and error isolation tests."""

from __future__ import annotations

import unittest

from server.chess import (
    Board,
    START_FEN,
    canonical_pgn,
    game_sha256,
    parse_game,
    parse_pgn,
    serialize_pgn,
    split_pgn_games,
)
from server.chess.pgn import PgnParseError

SIMPLE_PGN = """[Event "Test"]
[Site "Local"]
[Date "2026.12.29"]
[Round "1"]
[White "Player A"]
[Black "Player B"]
[Result "1-0"]

1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 1-0
"""

WITH_COMMENTS = """[Event "Annotated"]
[White "A"]
[Black "B"]
[Result "*"]

{Opening comment} 1. e4 $1 e5 (1... c5 2. Nf3) 2. Nf3
; a line comment
Nc6 * {final comment}
"""


class PgnParseTests(unittest.TestCase):
    def test_parse_simple_game(self) -> None:
        games, errors = parse_pgn(SIMPLE_PGN)
        self.assertEqual(errors, [])
        self.assertEqual(len(games), 1)
        game = games[0]
        self.assertEqual(game.headers["White"], "Player A")
        self.assertEqual(game.headers["Black"], "Player B")
        self.assertEqual(game.result, "1-0")
        self.assertEqual(game.initial_fen, START_FEN)
        self.assertEqual(len(game.moves), 10)
        self.assertEqual(game.moves[0].uci, "e2e4")
        self.assertEqual(game.moves[0].san, "e4")
        self.assertEqual(game.moves[4].san, "Bb5")
        self.assertEqual(game.moves[8].san, "O-O")
        # FENs chain correctly.
        for prev, nxt in zip(game.moves, game.moves[1:]):
            self.assertEqual(prev.fen_after, nxt.fen_before)
        self.assertEqual(game.moves[-1].fen_after, game.final_fen)
        replay = Board(game.initial_fen)
        for move in game.moves:
            replay.push(move.uci)
        self.assertEqual(replay.fen(), game.final_fen)

    def test_comments_nags_and_variations_are_ignored(self) -> None:
        games, errors = parse_pgn(WITH_COMMENTS)
        self.assertEqual(errors, [])
        self.assertEqual(len(games), 1)
        game = games[0]
        self.assertEqual([m.san for m in game.moves], ["e4", "e5", "Nf3", "Nc6"])
        self.assertEqual(game.result, "*")

    def test_movetext_without_headers(self) -> None:
        games, errors = parse_pgn("1. d4 d5 2. c4 e6 1/2-1/2\n")
        self.assertEqual(errors, [])
        self.assertEqual(len(games), 1)
        self.assertEqual(games[0].result, "1/2-1/2")
        self.assertEqual([m.san for m in games[0].moves], ["d4", "d5", "c4", "e6"])
        self.assertEqual(games[0].headers, {"Result": "1/2-1/2"})

    def test_multiple_games_with_per_game_errors(self) -> None:
        pgn = SIMPLE_PGN + "\n" + """[Event "Bad"]
[White "X"]
[Black "Y"]
[Result "*"]

1. e4 e5 2. Ke3 *
""" + "\n" + WITH_COMMENTS
        chunks = split_pgn_games(pgn)
        self.assertEqual(len(chunks), 3)
        games, errors = parse_pgn(pgn)
        self.assertEqual(len(games), 2)
        self.assertEqual(len(errors), 1)
        self.assertEqual(errors[0].index, 1)
        self.assertIn("ply 3", errors[0].message)
        self.assertEqual(games[1].headers["Event"], "Annotated")

    def test_header_escaping_and_unescaping(self) -> None:
        pgn = '[Event "A \\"quoted\\" event"]\n[White "Back\\\\slash"]\n[Result "*"]\n\n1. e4 *\n'
        game = parse_game(pgn)
        self.assertEqual(game.headers["Event"], 'A "quoted" event')
        self.assertEqual(game.headers["White"], "Back\\slash")
        serialized = serialize_pgn(game.headers, game.moves, game.result)
        self.assertIn('[Event "A \\"quoted\\" event"]', serialized)
        self.assertIn('[White "Back\\\\slash"]', serialized)
        reparsed = parse_game(serialized)
        self.assertEqual(reparsed.headers["Event"], 'A "quoted" event')

    def test_fen_header_start_position(self) -> None:
        pgn = """[Event "Endgame"]
[SetUp "1"]
[FEN "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1"]
[Result "*"]

1. Kd2 Kd7 2. e4 *
"""
        game = parse_game(pgn)
        self.assertEqual(game.initial_fen, "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1")
        self.assertEqual([m.san for m in game.moves], ["Kd2", "Kd7", "e4"])
        serialized = canonical_pgn(game)
        reparsed = parse_game(serialized)
        self.assertEqual(reparsed.initial_fen, game.initial_fen)
        self.assertEqual([m.san for m in reparsed.moves], ["Kd2", "Kd7", "e4"])

    def test_black_to_move_first_move_numbering(self) -> None:
        pgn = """[Event "Black first"]
[SetUp "1"]
[FEN "4k3/8/8/8/8/8/4P3/4K3 b - - 0 12"]
[Result "*"]

12... Kd7 13. Kd2 *
"""
        game = parse_game(pgn)
        self.assertEqual([m.uci for m in game.moves], ["e8d7", "e1d2"])
        serialized = canonical_pgn(game)
        self.assertIn("12... Kd7 13. Kd2 *", serialized)
        self.assertEqual(parse_game(serialized).move_sans(), ["Kd7", "Kd2"])

    def test_result_mismatch_is_per_game_error(self) -> None:
        pgn = """[Event "Mismatch"]
[Result "1-0"]

1. e4 e5 0-1
"""
        games, errors = parse_pgn(pgn)
        self.assertEqual(games, [])
        self.assertEqual(len(errors), 1)
        self.assertIn("Result does not match", errors[0].message)

    def test_malformed_headers_comments_variations(self) -> None:
        bad_games = [
            '[Event "unterminated]\n\n1. e4 *\n',
            '[Event "A"]\n\n1. e4 {unterminated comment *\n',
            '[Event "A"]\n\n1. e4 (1. d4 *\n',
            '[Event "A"]\n\n1. e4 e5 2. Nf3 (Nc6) e5 *\n',
            '[Event "A"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 1-0 Nc6\n',
            '[Event "A"]\n\n1. e4 e5 2. Nf3 Nc6 1-0 0-1\n',
        ]
        for text in bad_games:
            with self.subTest(text=text[:30]):
                with self.assertRaises(PgnParseError):
                    parse_game(text)

    def test_illegal_or_garbage_moves_raise(self) -> None:
        for movetext in ("1. e5 *", "1. e4 e5 2. Nf3 Nc6 3. Ng1 Nf6 4. Ng1 *", "1. e4 e5 2. xyz *"):
            with self.subTest(movetext=movetext):
                with self.assertRaises(PgnParseError):
                    parse_game("[Result \"*\"]\n\n" + movetext)

    def test_invalid_fen_header_raises(self) -> None:
        with self.assertRaises(PgnParseError):
            parse_game('[SetUp "1"]\n[FEN "not a fen"]\n[Result "*"]\n\n1. e4 *\n')

    def test_empty_or_header_only_pgn(self) -> None:
        games, errors = parse_pgn("   \n\n")
        self.assertEqual(games, [])
        self.assertEqual(errors, [])
        game = parse_game('[Event "Empty"]\n[Result "*"]\n\n*')
        self.assertEqual(game.moves, [])
        self.assertEqual(game.result, "*")


class PgnSerializeTests(unittest.TestCase):
    def test_serialize_roundtrip_preserves_moves_and_headers(self) -> None:
        game = parse_game(SIMPLE_PGN)
        text = canonical_pgn(game)
        self.assertIn('[Event "Test"]', text)
        self.assertTrue(text.rstrip().endswith("5. O-O Be7 1-0"))
        again = parse_game(text)
        self.assertEqual(again.headers, game.headers)
        self.assertEqual(again.move_sans(), game.move_sans())
        self.assertEqual(again.final_fen, game.final_fen)
        self.assertEqual(game_sha256(again), game_sha256(game))

    def test_canonical_hash_ignores_whitespace_comments_and_variations(self) -> None:
        a = parse_game(SIMPLE_PGN)
        b = parse_game(WITH_COMMENTS)
        self.assertNotEqual(game_sha256(a), game_sha256(b))  # different games
        # Same game, different formatting/comments.
        variant = """[Event "Test"]
[Site "Local"]
[Date "2026.12.29"]
[Round "1"]
[White "Player A"]
[Black "Player B"]
[Result "1-0"]

{comment} 1.e4 e5 2.Nf3 (2. Bc4 Nf6) Nc6 3.Bb5 a6 4.Ba4 Nf6 5.O-O Be7 1-0
"""
        other = parse_game(variant)
        self.assertEqual(canonical_pgn(a), canonical_pgn(other))
        self.assertEqual(game_sha256(a), game_sha256(other))

    def test_serialize_accepts_san_list(self) -> None:
        text = serialize_pgn(
            {"Event": "Manual", "White": "W", "Black": "B"},
            ["e4", "e5", "Nf3"],
            "1-0",
        )
        self.assertIn("1. e4 e5 2. Nf3 1-0", text)
        game = parse_game(text)
        self.assertEqual(game.move_sans(), ["e4", "e5", "Nf3"])
        self.assertEqual(game.result, "1-0")

    def test_serialize_rejects_invalid_result(self) -> None:
        with self.assertRaises(PgnParseError):
            serialize_pgn({"Event": "X"}, ["e4"], "win")


if __name__ == "__main__":
    unittest.main()
