"""Progress aggregates: streak/timezone boundaries, heatmap, plan, exports."""

from __future__ import annotations

import csv
import io
import json
import tempfile
import unittest
from pathlib import Path

try:
    from tests.wave2_support import Wave2ServerFixture
except ImportError:
    from wave2_support import Wave2ServerFixture

from server.chess import parse_pgn
from server.progress import compute_summary, export_summary, heatmap_level
from server.puzzles import PuzzleRepository, record_attempt
from server.repertoire import create_repertoire, review_card
from server.store import open_store

PUZZLES_FIXTURE = Path(__file__).resolve().parent / "fixtures" / "puzzles" / "puzzles.csv.gz"
NOW = "2026-12-30T10:00:00Z"


class ProgressAggregateTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = open_store(self.tmp.name)
        self.addCleanup(self.store.close)
        self.repo = PuzzleRepository(path=PUZZLES_FIXTURE)

    def test_empty_database_summary_and_exports(self) -> None:
        summary = compute_summary(self.store, now=NOW)
        self.assertTrue(summary["empty"])
        self.assertEqual(summary["streak"]["current_days"], 0)
        self.assertEqual(summary["streak"]["longest_days"], 0)
        self.assertEqual(summary["weekly_goal"]["target_days"], 5)
        self.assertEqual(summary["weekly_goal"]["completed_days"], 0)
        self.assertEqual(summary["weekly_goal"]["ratio"], 0.0)
        self.assertEqual(
            [item["id"] for item in summary["plan"]],
            ["daily-puzzle", "opening-drill", "review-last-game", "endgame-practice"],
        )
        self.assertEqual(len(summary["heatmap"]["days"]), 84)
        self.assertEqual(summary["heatmap"]["end"], "2026-12-30")
        self.assertEqual(summary["heatmap"]["total_activity"], 0)
        self.assertEqual(summary["stats"]["games"]["total"], 0)
        self.assertIsNone(summary["stats"]["puzzles"]["accuracy"])
        self.assertIsNone(summary["stats"]["analysis"]["average_accuracy"])
        self.assertEqual(summary["recent_games"], [])
        content_type, text = export_summary(summary, "json", store=self.store)
        self.assertIn("application/json", content_type)
        payload = json.loads(text)
        self.assertEqual(payload["schema"], "tempo.progress.v1")
        self.assertTrue(payload["data"]["empty"])
        content_type, csv_text = export_summary(summary, "csv", store=self.store)
        self.assertIn("text/csv", content_type)
        rows = list(csv.reader(io.StringIO(csv_text)))
        self.assertEqual(len(rows), 85)
        self.assertEqual(
            rows[0],
            ["date", "activity_count", "puzzle_attempts", "puzzle_solved", "opening_reviews", "games"],
        )

    def test_streak_boundaries_and_timezone_offsets(self) -> None:
        for stamp in ("2026-12-28T12:00:00Z", "2026-12-29T12:00:00Z"):
            self.store.add_progress_event("study", {"minutes": 10}, occurred_at=stamp)
        # No activity today yet: the streak still counts through yesterday.
        summary_before_today = compute_summary(self.store, now="2026-12-30T08:00:00Z")
        self.assertEqual(summary_before_today["streak"]["current_days"], 2)
        self.store.add_progress_event("study", {"minutes": 10}, occurred_at="2026-12-30T09:00:00Z")
        summary = compute_summary(self.store, now=NOW)
        self.assertFalse(summary["empty"])
        self.assertEqual(summary["streak"]["current_days"], 3)
        self.assertEqual(summary["streak"]["longest_days"], 3)
        self.assertEqual(summary["streak"]["last_active_date"], "2026-12-30")
        # A gap resets the current streak but keeps the longest.
        self.store.add_progress_event("study", {}, occurred_at="2026-12-20T12:00:00Z")
        with_gap = compute_summary(self.store, now="2027-01-02T12:00:00Z")
        self.assertEqual(with_gap["streak"]["current_days"], 0)
        self.assertEqual(with_gap["streak"]["longest_days"], 3)
        # Weekly goal: 3 active days (Mon/Tue/Wed) in the current week.
        self.assertEqual(summary["weekly_goal"]["completed_days"], 3)
        self.assertEqual(summary["weekly_goal"]["ratio"], 0.6)
        self.assertFalse(summary["weekly_goal"]["met"])
        self.store.set_setting("weekly_goal_days", 3)
        summary_goal = compute_summary(self.store, now=NOW)
        self.assertTrue(summary_goal["weekly_goal"]["met"])
        self.assertEqual(summary_goal["weekly_goal"]["completed_days"], 3)
        self.assertEqual(summary_goal["weekly_goal"]["target_days"], 3)

    def test_timezone_day_bucketing(self) -> None:
        # 01:00Z is 23:00 the previous local day at UTC-2, and 03:00 same day at UTC+2.
        self.store.add_progress_event("study", {}, occurred_at="2026-12-30T01:00:00Z")
        west = compute_summary(self.store, now="2026-12-30T12:00:00Z", tz_offset_minutes=-120)
        east = compute_summary(self.store, now="2026-12-30T12:00:00Z", tz_offset_minutes=120)
        west_day = {d["date"]: d for d in west["heatmap"]["days"]}
        east_day = {d["date"]: d for d in east["heatmap"]["days"]}
        self.assertEqual(west_day["2026-12-29"]["count"], 1)
        self.assertEqual(west_day["2026-12-30"]["count"], 0)
        self.assertEqual(east_day["2026-12-30"]["count"], 1)
        self.assertEqual(east_day["2026-12-29"]["count"], 0)
        self.assertEqual(west["streak"]["current_days"], 1)  # yesterday local
        self.assertEqual(east["streak"]["current_days"], 1)  # today local

    def test_heatmap_levels_and_buckets(self) -> None:
        for count, level in ((0, 0), (1, 1), (2, 2), (3, 2), (4, 3), (5, 3), (6, 4), (20, 4)):
            self.assertEqual(heatmap_level(count), level)
        for i in range(6):
            self.store.add_progress_event("study", {"i": i}, occurred_at="2026-12-29T12:00:00Z")
        summary = compute_summary(self.store, now=NOW)
        days = {d["date"]: d for d in summary["heatmap"]["days"]}
        self.assertEqual(days["2026-12-29"]["count"], 6)
        self.assertEqual(days["2026-12-29"]["level"], 4)
        self.assertEqual(days["2026-12-28"]["level"], 0)
        self.assertEqual(summary["heatmap"]["active_days"], 1)
        self.assertEqual(summary["heatmap"]["total_activity"], 6)
        self.assertIn("active day", summary["heatmap"]["text"])

    def test_seeded_aggregates_plan_focus_recent_and_trend(self) -> None:
        pgn1 = '[Event "One"]\n[White "A"]\n[Black "B"]\n[Result "1-0"]\n\n1. e4 e5 1-0\n'
        pgn2 = '[Event "Two"]\n[White "C"]\n[Black "D"]\n[Result "0-1"]\n\n1. d4 d5 0-1\n'
        game1 = parse_pgn(pgn1)[0][0]
        game2 = parse_pgn(pgn2)[0][0]
        s1 = self.store.import_game(game1, source="upload")
        s2 = self.store.import_game(game2, source="lichess")
        self.store.mark_game_analyzed(s1["id"], True)
        self.store.add_progress_event(
            "game_analysis",
            {"game_id": s1["id"], "accuracy": 82.5, "accuracy_summary": {"overall": 82.5}},
            occurred_at="2026-12-29T15:00:00Z",
        )
        p1 = self.repo.get("p1")
        p2 = self.repo.get("p2")
        record_attempt(self.store, p1, solved=True, moves_played=["a1a8"], occurred_at="2026-12-25T12:00:00Z")
        record_attempt(self.store, p2, solved=False, moves_played=["e7e5"], occurred_at="2026-12-29T12:00:00Z")
        rep = create_repertoire(self.store, color="white", name="Line", moves=["e2e4", "e7e5", "g1f3"], now=NOW)
        review_card(self.store, rep["cards"][0]["id"], "good", now="2026-12-29T12:00:00Z")
        review_card(self.store, rep["cards"][1]["id"], "again", now="2026-12-29T12:00:00Z")

        summary = compute_summary(self.store, now=NOW, puzzles_available=True)
        self.assertFalse(summary["empty"])
        games = summary["stats"]["games"]
        self.assertEqual(games["total"], 2)
        self.assertEqual(games["analyzed"], 1)
        self.assertEqual(games["by_result"], {"1-0": 1, "0-1": 1})
        self.assertEqual(games["by_source"], {"upload": 1, "lichess": 1})
        puzzles = summary["stats"]["puzzles"]
        self.assertEqual(puzzles["attempts"], 2)
        self.assertEqual(puzzles["solved"], 1)
        self.assertEqual(puzzles["accuracy"], 0.5)
        self.assertNotEqual(puzzles["delta_7d"], 0.0)
        self.assertEqual(len(summary["puzzle"]["sparkline"]), 7)
        self.assertEqual(summary["puzzle"]["sparkline"][-1]["date"], "2026-12-30")
        analysis = summary["stats"]["analysis"]
        self.assertEqual(analysis["games_analyzed"], 1)
        self.assertEqual(analysis["reports"], 1)
        self.assertEqual(analysis["average_accuracy"], 82.5)
        self.assertEqual(analysis["accuracy_trend"][0]["game_id"], s1["id"])
        openings = summary["stats"]["openings"]
        self.assertEqual(openings["cards"], 3)
        self.assertEqual(openings["reviews"], 2)
        self.assertEqual(openings["retention"], 0.5)
        self.assertEqual(openings["due"], 2)  # card2 (again) + card3 (unreviewed); card1 is due in 3 days
        # Plan ordering and due flags.
        plan = {item["id"]: item for item in summary["plan"]}
        self.assertEqual(
            [item["id"] for item in summary["plan"]],
            ["daily-puzzle", "opening-drill", "review-last-game", "endgame-practice"],
        )
        self.assertTrue(plan["daily-puzzle"]["due"])
        self.assertTrue(plan["opening-drill"]["due"])
        self.assertEqual(plan["opening-drill"]["count"], 2)
        self.assertTrue(plan["review-last-game"]["due"])
        self.assertTrue(plan["endgame-practice"]["due"])
        # Recent games have accuracy from the analysis event and are capped at 5.
        recent = summary["recent_games"]
        self.assertLessEqual(len(recent), 5)
        mapped = {g["id"]: g for g in recent}
        self.assertEqual(mapped[s1["id"]]["accuracy"], 82.5)
        self.assertIsNone(mapped[s2["id"]]["accuracy"])
        # Focus bars include all four categories and normalize ratios.
        focus = {item["key"]: item for item in summary["focus"]}
        self.assertEqual(set(focus), {"tactics", "openings", "analysis", "play"})
        self.assertEqual(focus["play"]["value"], 2)
        self.assertEqual(focus["analysis"]["ratio"], 0.5)
        self.assertEqual(focus["play"]["ratio"], 1.0)
        # Export JSON includes the same data.
        _, text = export_summary(summary, "json", store=self.store)
        self.assertEqual(json.loads(text)["data"]["stats"]["games"]["total"], 2)

    def test_invalid_options(self) -> None:
        from server.progress import ProgressError

        with self.assertRaises(ProgressError):
            compute_summary(self.store, now=NOW, tz_offset_minutes=9999)
        with self.assertRaises(ProgressError):
            compute_summary(self.store, now=NOW, weekly_goal_days=9)


class ProgressApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.srv = Wave2ServerFixture()
        self.addCleanup(self.srv.close)

    def test_progress_endpoints_settings_and_exports(self) -> None:
        status, _, empty = self.srv.json_request("GET", "/api/progress")
        self.assertEqual(status, 200)
        self.assertTrue(empty["empty"])
        self.assertEqual(len(empty["heatmap"]["days"]), 84)

        status, _, created = self.srv.json_request(
            "POST",
            "/api/progress/event",
            {"kind": "study_session", "payload": {"minutes": 25}, "occurred_at": "2026-12-29T12:00:00Z"},
        )
        self.assertEqual(status, 200)
        self.assertGreater(created["id"], 0)
        status, _, events = self.srv.json_request("GET", "/api/progress/events?kind=study_session")
        self.assertEqual(status, 200)
        self.assertEqual(len(events["events"]), 1)
        self.assertEqual(events["events"][0]["payload"], {"minutes": 25})
        status, _, summary = self.srv.json_request("GET", "/api/progress?tz_offset_minutes=0")
        self.assertEqual(status, 200)
        self.assertFalse(summary["empty"])
        days = {d["date"]: d for d in summary["heatmap"]["days"]}
        self.assertEqual(days["2026-12-29"]["count"], 1)

        status, _, settings = self.srv.json_request(
            "PUT", "/api/settings", {"settings": {"weekly_goal_days": 7, "theme": "dark"}}
        )
        self.assertEqual(status, 200)
        self.assertEqual(settings["settings"]["weekly_goal_days"], 7)
        self.assertEqual(settings["profile"]["settings"]["theme"], "dark")
        status, _, fetched = self.srv.json_request("GET", "/api/settings")
        self.assertEqual(fetched["settings"]["weekly_goal_days"], 7)
        status, _, summary = self.srv.json_request("GET", "/api/progress")
        self.assertEqual(summary["weekly_goal"]["target_days"], 7)

        status, headers, raw = self.srv.request("GET", "/api/progress/export?format=json")
        self.assertEqual(status, 200)
        self.assertIn("application/json", headers["Content-Type"])
        payload = json.loads(raw.decode("utf-8"))
        self.assertEqual(payload["schema"], "tempo.progress.v1")
        self.assertIn("attachment", headers.get("Content-Disposition", ""))
        status, headers, raw = self.srv.request("GET", "/api/progress/export?format=csv")
        self.assertEqual(status, 200)
        self.assertIn("text/csv", headers["Content-Type"])
        rows = list(csv.reader(io.StringIO(raw.decode("utf-8"))))
        self.assertEqual(len(rows), 85)

        for query in ("?tz_offset_minutes=9999", "?weekly_goal_days=9", "?format=xml"):
            with self.subTest(query=query):
                status, _, payload = self.srv.json_request("GET", f"/api/progress/export{query}" if "format" in query else f"/api/progress{query}")
                self.assertEqual(status, 400)
        for body in (
            {},
            {"kind": ""},
            {"kind": "x", "payload": []},
            {"kind": "x", "occurred_at": "not-a-date"},
        ):
            with self.subTest(body=body):
                status, _, payload = self.srv.json_request("POST", "/api/progress/event", body)
                self.assertEqual(status, 400)
                self.assertEqual(payload["error"]["code"], "invalid_request")


if __name__ == "__main__":
    unittest.main()
