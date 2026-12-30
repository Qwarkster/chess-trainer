"""Opening EPD index, repertoire CRUD and SRS scheduling intervals."""

from __future__ import annotations

import json
import tempfile
import unittest
import urllib.parse
from pathlib import Path

try:
    from tests.wave2_support import Wave2ServerFixture
except ImportError:
    from wave2_support import Wave2ServerFixture

from server.chess import Board
from server.openings import OpeningError, OpeningIndex, epd_key
from server.repertoire import (
    RepertoireError,
    create_repertoire,
    drill_stats,
    due_cards,
    review_card,
    schedule_review,
    validate_line,
)
from server.store import open_store

OPENINGS_FIXTURE = Path(__file__).resolve().parent / "fixtures" / "openings"
REPO_OPENINGS = Path(__file__).resolve().parent.parent / "data" / "openings"
NOW = "2026-12-29T12:00:00Z"


class SrsScheduleTests(unittest.TestCase):
    def test_all_four_grade_intervals(self) -> None:
        cases = {
            "again": (1, "1 min", "2026-12-29T12:01:00.000Z", 2.3, True),
            "hard": (6, "6 min", "2026-12-29T12:06:00.000Z", 2.35, False),
            "good": (4320, "3 days", "2027-01-01T12:00:00.000Z", 2.5, False),
            "easy": (10080, "7 days", "2027-01-05T12:00:00.000Z", 2.65, False),
        }
        for grade, (minutes, text, due, ease, lapse) in cases.items():
            with self.subTest(grade=grade):
                result = schedule_review(grade, ease=2.5, now=NOW)
                self.assertEqual(result["interval_min"], minutes)
                self.assertEqual(result["interval_text"], text)
                self.assertEqual(result["due_at"], due)
                self.assertEqual(result["ease"], ease)
                self.assertEqual(result["lapse"], lapse)
        after_lapse = schedule_review("again", ease=1.35, now=NOW)
        self.assertEqual(after_lapse["ease"], 1.3)  # floored at 1.3
        with self.assertRaises(RepertoireError):
            schedule_review("impossible", now=NOW)

    def test_validate_line_and_cards(self) -> None:
        line = validate_line(["e2e4", "e7e5", "g1f3"])
        self.assertEqual(line["moves_uci"], ["e2e4", "e7e5", "g1f3"])
        self.assertEqual(len(line["cards"]), 3)
        self.assertEqual(line["cards"][0]["expected_san"], "e4")
        self.assertEqual(line["cards"][2]["expected_uci"], "g1f3")
        self.assertEqual(line["cards"][1]["fen"], line["moves"][0]["fen_after"])
        san_line = validate_line(["e4", "e5", "Nf3"])
        self.assertEqual(san_line["moves_uci"], line["moves_uci"])
        string_line = validate_line("e2e4 e7e5")
        self.assertEqual(len(string_line["moves"]), 2)
        for bad in ([], ["e2e5"], "e2e4 badmove", 123):
            with self.subTest(bad=bad):
                with self.assertRaises(RepertoireError):
                    validate_line(bad)


class OpeningIndexTests(unittest.TestCase):
    def setUp(self) -> None:
        self.index = OpeningIndex(OPENINGS_FIXTURE)

    def test_lookup_play_and_longest_line_preference(self) -> None:
        self.assertTrue(self.index.has_data())
        self.assertEqual(self.index.line_count(), 6)
        self.assertEqual(self.index.lookup_play("e2e4")["eco"], "B00")
        e4e5 = self.index.lookup_play("e2e4 e7e5")
        self.assertEqual(e4e5["eco"], "C20")
        self.assertEqual(e4e5["name"], "King's Pawn Game")
        self.assertTrue(e4e5["matched"])
        self.assertEqual(e4e5["source"], "chess-openings-cc0")
        nf3 = self.index.lookup_play("e2e4 e7e5 g1f3")
        self.assertEqual(nf3["eco"], "C40")
        self.assertEqual(nf3["name"], "King's Knight Opening")
        self.assertEqual(nf3["ply"], 3)
        start = self.index.lookup_fen("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1")
        self.assertEqual(start, {"eco": None, "name": None, "matched": False, "source": "chess-openings-cc0"})

    def test_transposition_and_errors(self) -> None:
        board = Board()
        for move in ("g1f3", "d7d5", "d2d4"):
            board.push(board.parse_uci(move))
        result = self.index.lookup_fen(board.fen())
        self.assertTrue(result["matched"])
        self.assertEqual(result["eco"], "D02")
        self.assertIn("Zukertort", result["name"])
        with self.assertRaises(OpeningError):
            self.index.lookup_play("e2e5")
        with self.assertRaises(OpeningError):
            self.index.lookup_fen("bad fen")
        with self.assertRaises(OpeningError):
            self.index.lookup_play("")

    def test_epd_ignores_en_passant_without_capture_and_move_counters(self) -> None:
        a = "rnbqkbnr/pppp1ppp/8/4p3/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"
        b = "rnbqkbnr/pppp1ppp/8/4p3/8/8/PPPPPPPP/RNBQKBNR w KQkq - 17 42"
        self.assertEqual(epd_key(a), epd_key(b))

    def test_repo_index_json_entries_load_despite_int_rows(self) -> None:
        payload = json.loads((REPO_OPENINGS / "index.json").read_text(encoding="utf-8"))
        self.assertIsInstance(payload["rows"], int)
        self.assertIsInstance(payload["entries"], list)
        index = OpeningIndex(REPO_OPENINGS)
        self.assertTrue(index.has_data())
        self.assertEqual(index.files(), ["index.json"])
        self.assertEqual(index.line_count(), len(payload["entries"]))
        e4 = index.lookup_play("e2e4")
        self.assertTrue(e4["matched"])
        self.assertEqual(e4["eco"], "B00")
        e4e5 = index.lookup_play("e2e4 e7e5")
        self.assertTrue(e4e5["matched"])
        self.assertEqual(e4e5["eco"], "C20")
        nf3 = index.lookup_play("e2e4 e7e5 g1f3")
        self.assertTrue(nf3["matched"])
        self.assertEqual(nf3["eco"], "C40")
        self.assertEqual(nf3["ply"], 3)

    def test_index_json_with_only_int_rows_is_tolerated(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "index.json").write_text(
                json.dumps({"schema": "tempo.openings.index.v1", "rows": 5, "positions": 5}),
                encoding="utf-8",
            )
            index = OpeningIndex(tmp)
            self.assertTrue(index.has_data())
            self.assertEqual(index.line_count(), 0)
            result = index.lookup_play("e2e4")
            self.assertFalse(result["matched"])


class RepertoireStoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = open_store(self.tmp.name)
        self.addCleanup(self.store.close)
        self.rep = create_repertoire(
            self.store, color="white", name="Italian", moves=["e2e4", "e7e5", "g1f3", "b8c6", "f1c4"]
        )

    def test_review_schedule_due_order_and_lapse(self) -> None:
        cards = self.rep["cards"]
        self.assertEqual(len(cards), 5)
        card1, card2, card3 = cards[0]["id"], cards[1]["id"], cards[2]["id"]
        result = review_card(self.store, card1, "easy", now=NOW)
        self.assertEqual(result["interval_min"], 10080)
        self.assertEqual(result["interval_text"], "7 days")
        self.assertEqual(result["card"]["reviews"], 1)
        self.assertEqual(result["card"]["lapses"], 0)
        self.assertEqual(result["card"]["last_grade"], "easy")
        lapse = review_card(self.store, card1, "again", now=NOW)
        self.assertTrue(lapse["lapse"])
        self.assertEqual(lapse["card"]["lapses"], 1)
        self.assertEqual(lapse["card"]["reviews"], 2)
        self.assertEqual(lapse["card"]["interval_min"], 1)
        result2 = review_card(self.store, card2, "good", now=NOW)
        self.assertEqual(result2["interval_min"], 4320)
        result3 = review_card(self.store, card3, "hard", now=NOW)
        self.assertEqual(result3["interval_min"], 6)
        # Card1 (due 12:01), card3 (12:06), card2 (3 days): due ordering by due_at.
        due = due_cards(self.store, now="2026-12-29T12:07:00Z")
        self.assertEqual([c["id"] for c in due], [card1, card3])
        due_later = due_cards(self.store, now="2027-01-02T00:00:00Z")
        self.assertEqual([c["id"] for c in due_later][:2], [card1, card3])
        self.assertEqual(due_later[-1]["id"], card2)
        reviews = self.store.list_repertoire_reviews()
        self.assertEqual(len(reviews), 4)
        stats = drill_stats(self.store, now="2026-12-29T12:07:00Z")
        self.assertEqual(stats["total_cards"], 5)
        self.assertEqual(stats["due_cards"], 2)
        self.assertEqual(stats["reviews"], 4)
        self.assertEqual(stats["learned_cards"], 1)  # card1 lapsed to again; card2 is good
        self.assertAlmostEqual(stats["retention"], 0.75)  # one of four was again
        self.assertEqual(stats["grades"], {"again": 1, "hard": 1, "good": 1, "easy": 1})
        self.assertEqual(stats["intervals"]["good"], {"minutes": 4320, "text": "3 days"})

    def test_update_rebuilds_cards_and_delete_cascades(self) -> None:
        rep_id = self.rep["id"]
        updated = self.store.update_repertoire(
            rep_id, name="Italian Updated", moves_uci=["d2d4", "d7d5"], cards=[
                {"ply_index": 1, "fen": self.rep["cards"][0]["fen"], "expected_uci": "d2d4", "expected_san": "d4"},
                {"ply_index": 2, "fen": self.rep["cards"][1]["fen"], "expected_uci": "d7d5", "expected_san": "d5"},
            ]
        )
        self.assertEqual(updated["name"], "Italian Updated")
        self.assertEqual(len(updated["cards"]), 2)
        self.assertEqual(self.store.list_repertoire()[0]["card_count"], 2)
        self.assertTrue(self.store.delete_repertoire(rep_id))
        self.assertIsNone(self.store.get_repertoire(rep_id))
        self.assertEqual(self.store.list_repertoire_cards(), [])


class RepertoireApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.srv = Wave2ServerFixture()
        self.addCleanup(self.srv.close)

    def test_openings_lookup_api_with_fixture_index(self) -> None:
        status, _, payload = self.srv.json_request("GET", "/api/openings/lookup?play=e2e4")
        self.assertEqual(status, 200)
        self.assertTrue(payload["matched"])
        self.assertEqual(payload["eco"], "B00")
        query = urllib.parse.urlencode({"play": "e2e4 e7e5 g1f3"})
        status, _, payload = self.srv.json_request("GET", f"/api/openings/lookup?{query}")
        self.assertEqual(payload["eco"], "C40")
        status, _, payload = self.srv.json_request("GET", "/api/openings/lookup?play=e2e5")
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"]["code"], "illegal_move")
        status, _, payload = self.srv.json_request("GET", "/api/openings/lookup?fen=bad")
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"]["code"], "invalid_fen")
        status, _, payload = self.srv.json_request("GET", "/api/openings/lookup")
        self.assertEqual(status, 400)

    def test_openings_lookup_api_with_entries_index_json(self) -> None:
        board = Board()
        board.push(board.parse_uci("e2e4"))
        payload = {
            "schema": "tempo.openings.index.v1",
            "rows": 1,
            "positions": 1,
            "entries": [
                {
                    "epd": epd_key(board.fen()),
                    "eco": "B00",
                    "name": "King's Pawn Game",
                    "pgn": "1. e4",
                    "plies": 1,
                    "src": "a.tsv",
                }
            ],
        }
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "index.json").write_text(json.dumps(payload), encoding="utf-8")
            srv = Wave2ServerFixture(openings_dir=tmp)
            self.addCleanup(srv.close)
            status, _, result = srv.json_request("GET", "/api/openings/lookup?play=e2e4")
        self.assertEqual(status, 200)
        self.assertTrue(result["matched"])
        self.assertEqual(result["eco"], "B00")
        self.assertEqual(result["name"], "King's Pawn Game")

    def test_repertoire_crud_and_review_api(self) -> None:
        status, _, created = self.srv.json_request(
            "POST",
            "/api/repertoire",
            {"color": "white", "moves_uci": ["e2e4", "e7e5", "g1f3"]},
        )
        self.assertEqual(status, 200)
        self.assertEqual(created["eco"], "C40")
        self.assertEqual(created["name"], "King's Knight Opening")
        self.assertEqual(len(created["cards"]), 3)
        rep_id = created["id"]
        card_id = created["cards"][0]["id"]
        status, _, detail = self.srv.json_request("GET", f"/api/repertoire/{rep_id}")
        self.assertEqual(status, 200)
        self.assertEqual(len(detail["cards"]), 3)
        status, _, listing = self.srv.json_request("GET", "/api/repertoire")
        self.assertEqual(status, 200)
        self.assertEqual(listing["total"], 1)
        self.assertEqual(listing["drill"]["total_cards"], 3)
        status, _, cards = self.srv.json_request("GET", f"/api/repertoire/{rep_id}/cards?due=true")
        self.assertEqual(status, 200)
        self.assertEqual(len(cards["cards"]), 3)
        status, _, due = self.srv.json_request("GET", "/api/repertoire/cards/due")
        self.assertEqual(status, 200)
        self.assertEqual(due["count"], 3)
        status, _, stats = self.srv.json_request("GET", "/api/repertoire/stats")
        self.assertEqual(status, 200)
        self.assertEqual(stats["intervals"]["again"]["minutes"], 1)

        status, _, review = self.srv.json_request(
            "POST", f"/api/repertoire/cards/{card_id}/review", {"grade": "good"}
        )
        self.assertEqual(status, 200)
        self.assertEqual(review["interval_min"], 4320)
        self.assertEqual(review["interval_text"], "3 days")
        self.assertEqual(review["card"]["reviews"], 1)
        status, _, review = self.srv.json_request(
            "POST", f"/api/repertoire/cards/{card_id}/review", {"grade": "again"}
        )
        self.assertEqual(review["interval_min"], 1)
        self.assertEqual(review["card"]["lapses"], 1)
        status, _, payload = self.srv.json_request(
            "POST", f"/api/repertoire/cards/{card_id}/review", {"grade": "nope"}
        )
        self.assertEqual(status, 400)
        status, _, payload = self.srv.json_request(
            "POST", "/api/repertoire/cards/99999/review", {"grade": "good"}
        )
        self.assertEqual(status, 404)

        status, _, updated = self.srv.json_request(
            "PUT", f"/api/repertoire/{rep_id}", {"name": "My Italian", "notes": "keep", "moves_uci": ["d2d4", "d7d5"]}
        )
        self.assertEqual(status, 200)
        self.assertEqual(updated["name"], "My Italian")
        self.assertEqual(len(updated["cards"]), 2)
        status, _, payload = self.srv.json_request(
            "POST", "/api/repertoire", {"color": "green", "name": "X", "moves_uci": ["e2e4"]}
        )
        self.assertEqual(status, 400)
        status, _, payload = self.srv.json_request(
            "POST", "/api/repertoire", {"color": "white", "name": "X", "moves_uci": ["e2e5"]}
        )
        self.assertEqual(status, 400)
        status, _, payload = self.srv.json_request(
            "DELETE", f"/api/repertoire/{rep_id}"
        )
        self.assertEqual(status, 200)
        status, _, payload = self.srv.json_request("GET", f"/api/repertoire/{rep_id}")
        self.assertEqual(status, 404)


if __name__ == "__main__":
    unittest.main()
