"""Local puzzle loader, semantics, hints, rating and attempt persistence."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

try:
    from tests.wave2_support import Wave2ServerFixture
except ImportError:
    from wave2_support import Wave2ServerFixture

from server.chess import Board
from server.puzzles import (
    PuzzleEngine,
    PuzzleError,
    PuzzleNotFound,
    PuzzleRepository,
    puzzle_detail,
    puzzle_position_fen,
    record_attempt,
    replay_solution,
    update_rating,
    validate_puzzle,
)
from server.store import open_store

PUZZLES_FIXTURE = Path(__file__).resolve().parent / "fixtures" / "puzzles" / "puzzles.csv.gz"


class PuzzleEngineTests(unittest.TestCase):
    def setUp(self) -> None:
        self.repo = PuzzleRepository(path=PUZZLES_FIXTURE)

    def test_fixture_loads_and_validates(self) -> None:
        self.assertTrue(self.repo.available())
        self.assertEqual(self.repo.count(), 3)
        report = self.repo.validate_all()
        self.assertTrue(report["ok"], report)
        self.assertEqual(report["errors"], [])
        p1 = self.repo.get("p1")
        self.assertIsNotNone(p1)
        self.assertEqual(p1["themes"], ["mateIn1", "short", "endgame"])
        # Position shown to solver is after the opponent's moves[0].
        board = Board(p1["fen"])
        board.push(board.parse_uci(p1["moves"][0]))
        self.assertEqual(puzzle_position_fen(p1), board.fen())
        detail = puzzle_detail(p1)
        self.assertEqual(detail["opponent_first"], "g8h8")
        self.assertEqual(detail["solution"], ["a1a8"])
        self.assertEqual(detail["position_fen"], board.fen())

    def test_next_puzzle_filters_and_deterministic(self) -> None:
        p = self.repo.next_puzzle(rating=800, rating_band=100, themes=["mateIn1"])
        self.assertEqual(p["id"], "p1")
        p = self.repo.next_puzzle(rating=1500, rating_band=100)
        self.assertEqual(p["id"], "p2")
        p = self.repo.next_puzzle(rating=800, rating_band=100, exclude=["p1"])
        self.assertEqual(p["id"], "p2")
        with self.assertRaises(PuzzleNotFound):
            self.repo.next_puzzle(themes=["nonexistent-theme"])
        empty = PuzzleRepository(path=Path(tempfile.gettempdir()) / "no-such-puzzles.csv.gz")
        self.assertFalse(empty.available())
        with self.assertRaises(PuzzleNotFound):
            empty.next_puzzle()

    def test_invalid_puzzle_data_rejected(self) -> None:
        with self.assertRaises(PuzzleError):
            validate_puzzle({"fen": "bad", "moves": ["e2e4", "e7e5"]})
        with self.assertRaises(PuzzleError):
            validate_puzzle({"fen": "start", "moves": ["e2e4"]})
        with self.assertRaises(PuzzleError):
            validate_puzzle(
                {
                    "fen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
                    "moves": ["e2e4", "e2e4"],
                }
            )

    def test_mate_in_one_solved_wrong_hint_and_reveal(self) -> None:
        puzzle = self.repo.get("p1")
        engine = PuzzleEngine(puzzle)
        wrong = engine.submit_move("a1a7")
        self.assertFalse(wrong["correct"])
        self.assertFalse(wrong["solved"])
        self.assertEqual(engine.wrong_attempts, 1)
        hint1 = engine.hint(1)
        self.assertEqual(hint1["level"], 1)
        self.assertIsNone(hint1["uci"])
        self.assertIn("rook", hint1["text"])
        hint2 = engine.hint(2)
        self.assertIsNone(hint2["uci"])
        self.assertEqual(hint2["from"], "a1")
        hint3 = engine.hint(3)
        self.assertEqual(hint3["uci"], "a1a8")
        self.assertEqual(hint3["san"], "Ra8#")
        self.assertEqual(engine.hints_used, 3)
        solved = engine.submit_move("a1a8")
        self.assertTrue(solved["correct"])
        self.assertTrue(solved["solved"])
        self.assertTrue(solved["finished"])
        self.assertIn("checkmate", Board(solved["position_fen"]).outcome().reason)
        # Submitting after finish returns finished state, not an error.
        after = engine.submit_move("a1a8")
        self.assertTrue(after["finished"])
        reveal_engine = PuzzleEngine(puzzle)
        revealed = reveal_engine.reveal()
        self.assertTrue(revealed["failed"])
        self.assertEqual(revealed["solution"], ["a1a8"])

    def test_auto_opponent_reply_and_multi_move(self) -> None:
        puzzle = self.repo.get("p2")
        engine = PuzzleEngine(puzzle)
        first = engine.submit_move("e7e5")
        self.assertTrue(first["correct"])
        self.assertFalse(first["solved"])
        self.assertEqual(first["opponent_reply"], "g1f3")
        self.assertEqual(first["remaining_solution"], ["b8c6"])
        second = engine.submit_move("b8c6")
        self.assertTrue(second["solved"])
        self.assertEqual(second["opponent_reply"], None)
        # Illegal move raises PuzzleError.
        with self.assertRaises(PuzzleError):
            PuzzleEngine(puzzle).submit_move("e2e5")
        # Replay helper validates player-only moves.
        self.assertTrue(replay_solution(puzzle, ["e7e5", "b8c6"])["solved"])
        self.assertFalse(replay_solution(puzzle, ["e7e5"])["solved"])
        self.assertFalse(replay_solution(puzzle, ["e7e5", "a7a6"])["solved"])

    def test_alternate_mate_in_one_is_accepted(self) -> None:
        puzzle = {
            "id": "alt",
            "fen": "8/1k4R1/8/8/2Q5/K7/8/8 b - - 0 1",
            "moves": ["b7a8", "c4c8"],
            "rating": 1000,
            "rating_deviation": 80,
            "popularity": 1,
            "nb_plays": 1,
            "themes": ["mateIn1"],
            "source": "local",
        }
        validate_puzzle(puzzle)
        engine = PuzzleEngine(puzzle)
        # c4g8 is a different mate-in-1 than the recorded solution c4c8.
        result = engine.submit_move("c4g8")
        self.assertTrue(result["correct"])
        self.assertTrue(result["solved"])
        self.assertTrue(Board(result["position_fen"]).is_checkmate())
        # A non-mating move is still rejected.
        engine2 = PuzzleEngine(puzzle)
        self.assertFalse(engine2.submit_move("c4h4")["correct"])

    def test_rating_update(self) -> None:
        won = update_rating(1200, 1200, True)
        self.assertEqual(won["rating_before"], 1200.0)
        self.assertEqual(won["rating_after"], 1216.0)
        self.assertEqual(won["delta"], 16.0)
        lost = update_rating(1200, 1200, False)
        self.assertEqual(lost["rating_after"], 1184.0)
        expected = 1.0 / (1.0 + 10.0 ** ((800 - 1200) / 400.0))
        result = update_rating(1200, 800, True)
        self.assertAlmostEqual(result["rating_after"], round(1200 + 32 * (1 - expected), 2), places=2)
        # Clamped to sensible bounds.
        self.assertLessEqual(update_rating(3500, 400, True)["rating_after"], 3500.0)
        self.assertGreaterEqual(update_rating(400, 3500, False)["rating_after"], 400.0)


class PuzzleStoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = open_store(self.tmp.name)
        self.addCleanup(self.store.close)
        self.repo = PuzzleRepository(path=PUZZLES_FIXTURE)

    def test_attempt_persists_rating_stats_and_progress_event(self) -> None:
        puzzle = self.repo.get("p1")
        first = record_attempt(self.store, puzzle, solved=True, moves_played=["a1a8"], hints_used=1, time_ms=1234)
        expected = update_rating(1200, puzzle["rating"], True)
        self.assertEqual(first["rating_after"], expected["rating_after"])
        self.assertEqual(self.store.get_profile()["puzzle_rating"], expected["rating_after"])
        stats = self.store.get_puzzle_stats("p1")
        self.assertEqual(stats["attempts"], 1)
        self.assertEqual(stats["solved"], 1)
        self.assertEqual(stats["last_seen_at"], first["created_at"])
        second = record_attempt(self.store, puzzle, solved=False, moves_played=["a1a7"], hints_used=0)
        self.assertLess(second["rating_after"], first["rating_after"])
        self.assertEqual(self.store.get_puzzle_stats("p1")["attempts"], 2)
        self.assertEqual(self.store.get_puzzle_stats("p1")["solved"], 1)
        attempts = self.store.list_puzzle_attempts()
        self.assertEqual(len(attempts), 2)
        self.assertEqual(attempts[0]["played"], ["a1a7"])
        events = self.store.list_progress_events(kind="puzzle_attempt")
        self.assertEqual(len(events), 2)
        self.assertEqual(events[0]["payload"]["puzzle_id"], "p1")


class PuzzleApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.srv = Wave2ServerFixture()
        self.addCleanup(self.srv.close)

    def test_next_detail_and_errors(self) -> None:
        status, _, payload = self.srv.json_request("GET", "/api/puzzles/next?rating=800&rating_band=100&themes=mateIn1")
        self.assertEqual(status, 200)
        self.assertEqual(payload["id"], "p1")
        self.assertEqual(payload["opponent_first"], "g8h8")
        self.assertEqual(payload["solution"], ["a1a8"])
        self.assertEqual(payload["themes"], ["mateIn1", "short", "endgame"])
        self.assertIn("position_fen", payload)
        status, _, payload = self.srv.json_request("GET", "/api/puzzles/p2")
        self.assertEqual(status, 200)
        self.assertEqual(payload["moves"], ["e2e4", "e7e5", "g1f3", "b8c6"])
        status, _, payload = self.srv.json_request("GET", "/api/puzzles/missing")
        self.assertEqual(status, 404)
        self.assertEqual(payload["error"]["code"], "puzzle_not_found")
        status, _, payload = self.srv.json_request("GET", "/api/puzzles/next?source=lichess")
        self.assertEqual(status, 400)
        status, _, payload = self.srv.json_request("GET", "/api/puzzles/next?rating_band=9999")
        self.assertEqual(status, 400)

    def test_move_hint_and_attempt_flow(self) -> None:
        status, _, wrong = self.srv.json_request(
            "POST", "/api/puzzles/p1/move", {"uci": "a1a7"}
        )
        self.assertEqual(status, 200)
        self.assertFalse(wrong["correct"])
        status, _, solved = self.srv.json_request(
            "POST", "/api/puzzles/p1/move", {"uci": "a1a8"}
        )
        self.assertTrue(solved["correct"])
        self.assertTrue(solved["solved"])
        status, _, reply = self.srv.json_request(
            "POST", "/api/puzzles/p2/move", {"uci": "e7e5", "moves_played": []}
        )
        self.assertEqual(status, 200)
        self.assertEqual(reply["opponent_reply"], "g1f3")
        status, _, reply = self.srv.json_request(
            "POST", "/api/puzzles/p2/move", {"uci": "b8c6", "moves_played": ["e7e5"]}
        )
        self.assertTrue(reply["solved"])
        status, _, hint = self.srv.json_request(
            "POST", "/api/puzzles/p1/hint", {"level": 3, "moves_played": []}
        )
        self.assertEqual(status, 200)
        self.assertEqual(hint["uci"], "a1a8")
        self.assertEqual(hint["hints_used"], 1)
        status, _, bad = self.srv.json_request("POST", "/api/puzzles/p1/move", {"uci": "e2e4"})
        self.assertEqual(status, 400)
        self.assertEqual(bad["error"]["code"], "puzzle_error")

        expected_win = update_rating(1200, 800, True)
        status, _, attempt = self.srv.json_request(
            "POST",
            "/api/puzzles/p1/attempt",
            {"moves_played": ["a1a8"], "solved": True, "hints_used": 1, "time_ms": 1234},
        )
        self.assertEqual(status, 200)
        self.assertEqual(attempt["solved"], True)
        self.assertEqual(attempt["rating_after"], expected_win["rating_after"])
        self.assertEqual(attempt["user_rating_after"], expected_win["rating_after"])
        self.assertGreater(attempt["streak"], 0)
        self.assertEqual(attempt["stats"]["attempts"], 1)
        self.assertEqual(attempt["stats"]["solved"], 1)
        before_second = expected_win["rating_after"]
        status, _, attempt2 = self.srv.json_request(
            "POST",
            "/api/puzzles/p2/attempt",
            {"moves_played": ["e7e5"], "solved": False, "hints_used": 0},
        )
        self.assertEqual(status, 200)
        self.assertFalse(attempt2["solved"])
        self.assertLess(attempt2["rating_after"], before_second)
        # Attempt validation failures.
        status, _, payload = self.srv.json_request(
            "POST", "/api/puzzles/p2/attempt", {"moves_played": ["e7e5", "a7a6"], "solved": True}
        )
        self.assertEqual(status, 400)
        status, _, payload = self.srv.json_request(
            "POST", "/api/puzzles/p2/attempt", {"solved": True, "hints_used": -1}
        )
        self.assertEqual(status, 400)
        status, _, payload = self.srv.json_request(
            "POST", "/api/puzzles/p2/attempt", {"solved": True, "time_ms": True}
        )
        self.assertEqual(status, 400)


if __name__ == "__main__":
    unittest.main()
