"""Wave 2 HTTP integration: analysis, toolbox, settings/profile, health data flags."""

from __future__ import annotations

import json
import os
import sqlite3
import unittest
from pathlib import Path

try:
    from tests.wave2_support import Wave2ServerFixture
except ImportError:
    from wave2_support import Wave2ServerFixture

from server.chess import Board

FIXTURE = Path(__file__).resolve().parent / "fixtures" / "analysis" / "sample_game.json"


class AnalysisApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.srv = Wave2ServerFixture()
        self.addCleanup(self.srv.close)
        self.sample = json.loads(FIXTURE.read_text(encoding="utf-8"))

    def test_classify_endpoint(self) -> None:
        status, _, report = self.srv.json_request(
            "POST", "/api/analysis/classify", {"moves": self.sample["moves"]}
        )
        self.assertEqual(status, 200)
        self.assertEqual(
            [m["classification"] for m in report["moves"]],
            ["best", "excellent", "book", "inaccuracy", "good", "inaccuracy", "mistake", "blunder"],
        )
        self.assertEqual(report["counts"]["blunder"], 1)
        self.assertAlmostEqual(report["accuracy"]["overall"], 73.8, places=1)
        status, _, single = self.srv.json_request(
            "POST",
            "/api/analysis/classify",
            {"move": {"uci": "e2e4", "mover": "white", "eval_before": 20, "eval_after": -30}},
        )
        self.assertEqual(status, 200)
        self.assertEqual(single["moves"][0]["cp_loss"], 50)
        for body in ({}, {"moves": []}, {"moves": "x"}, {"moves": [{"ply": 1}]}):
            with self.subTest(body=body):
                status, _, payload = self.srv.json_request("POST", "/api/analysis/classify", body)
                self.assertEqual(status, 400)
                self.assertEqual(payload["error"]["code"], "invalid_request")

    def test_analysis_moves_persists_classifications_report_and_job(self) -> None:
        status, _, imported = self.srv.json_request(
            "POST", "/api/games/import", {"pgn": self.sample["pgn"]}
        )
        self.assertEqual(status, 200)
        game_id = imported["imported"][0]["game_id"]
        status, _, result = self.srv.json_request(
            "POST",
            "/api/analysis/moves",
            {"game_id": game_id, "moves": self.sample["moves"], "max_depth": 12},
        )
        self.assertEqual(status, 200)
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["report"]["counts"]["mistake"], 1)
        self.assertEqual(result["report"]["moves"][7]["classification"], "blunder")
        job_id = result["job_id"]
        status, _, job = self.srv.json_request("GET", f"/api/analysis/jobs/{job_id}")
        self.assertEqual(status, 200)
        self.assertEqual(job["status"], "completed")
        self.assertEqual(job["game_id"], game_id)
        status, _, jobs = self.srv.json_request("GET", "/api/analysis/jobs")
        self.assertEqual(len(jobs["jobs"]), 1)
        status, _, detail = self.srv.json_request("GET", f"/api/games/{game_id}")
        self.assertTrue(detail["analyzed"])
        self.assertEqual(detail["moves"][6]["classification"], "mistake")
        self.assertEqual(detail["moves"][6]["cp_loss"], 250)
        self.assertEqual(detail["moves"][7]["classification"], "blunder")
        self.assertEqual(detail["moves"][7]["cp_loss"], 400)
        # The analysis event feeds progress trend and recent-game accuracy.
        status, _, summary = self.srv.json_request("GET", "/api/progress")
        self.assertEqual(status, 200)
        self.assertEqual(summary["stats"]["analysis"]["reports"], 1)
        self.assertAlmostEqual(summary["stats"]["analysis"]["average_accuracy"], 73.8, places=1)
        self.assertAlmostEqual(summary["recent_games"][0]["accuracy"], 73.8, places=1)

    def test_analysis_moves_stored_evaluations_and_validation(self) -> None:
        pgn = '[Event "Evals"]\n[Result "*"]\n\n1. e4 e5 2. Nf3 Nc6 *\n'
        status, _, imported = self.srv.json_request("POST", "/api/games/import", {"pgn": pgn})
        game_id = imported["imported"][0]["game_id"]
        evaluations = [
            {"ply": 1, "eval_cp": 20, "bestmove_uci": "e2e4"},
            {"ply": 2, "eval_cp": 25, "bestmove_uci": "c7c5"},
            {"ply": 3, "eval_cp": 25, "bestmove_uci": "g1f3"},
            {"ply": 4, "eval_cp": 80, "bestmove_uci": "c7c5"},
        ]
        status, _, result = self.srv.json_request(
            "POST", "/api/analysis/moves", {"game_id": game_id, "evaluations": evaluations}
        )
        self.assertEqual(status, 200)
        classes = [m["classification"] for m in result["report"]["moves"]]
        self.assertEqual(classes, ["best", "excellent", "best", "inaccuracy"])
        status, _, mismatch = self.srv.json_request(
            "POST",
            "/api/analysis/moves",
            {"game_id": game_id, "moves": [{"ply": 1, "uci": "d2d4", "eval_before": 0, "eval_after": 0}]},
        )
        self.assertEqual(status, 400)
        status, _, missing = self.srv.json_request(
            "POST", "/api/analysis/moves", {"game_id": "missing", "moves": []}
        )
        self.assertEqual(status, 404)
        status, _, bad = self.srv.json_request("POST", "/api/analysis/moves", {"game_id": game_id})
        self.assertEqual(status, 200)  # stored evals if any; here evaluations persist? still succeeds


class ToolboxApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.srv = Wave2ServerFixture()
        self.addCleanup(self.srv.close)

    def test_fen_tools_validate_normalize_roundtrip(self) -> None:
        board = Board()
        board.push(board.parse_uci("e2e4"))
        ep_fen = board.fen()
        self.assertIn(" e3 ", ep_fen)
        status, _, payload = self.srv.json_request("POST", "/api/toolbox/fen", {"fen": ep_fen})
        self.assertEqual(status, 200)
        self.assertTrue(payload["valid"])
        self.assertEqual(payload["fen"], ep_fen)
        self.assertEqual(payload["turn"], "black")
        self.assertEqual(payload["en_passant"], "e3")
        self.assertIn("K", payload["castling"])
        status, _, start = self.srv.json_request(
            "POST",
            "/api/toolbox/fen/validate",
            {"fen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", "action": "normalize"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(start["legal_moves_count"], 20)
        self.assertEqual(start["castling_text"], "KQkq")
        self.assertIsNone(start["en_passant"])
        self.assertEqual(start["outcome"], None)
        # Round-trip castling + ep through the tool without loss.
        for fen in (ep_fen, "r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1"):
            status, _, payload = self.srv.json_request("POST", "/api/toolbox/fen", {"fen": fen})
            self.assertEqual(status, 200)
            again = self.srv.json_request("POST", "/api/toolbox/fen", {"fen": payload["fen"]})[2]
            self.assertEqual(again["fen"], payload["fen"])
        for body in ({}, {"fen": "bad"}, {"fen": "8/8/8/8/8/8/8/8 w - - 0 1"}, {"fen": ep_fen, "action": "bogus"}):
            with self.subTest(body=body):
                status, _, payload = self.srv.json_request("POST", "/api/toolbox/fen", body)
                self.assertEqual(status, 400)
                self.assertIn(payload["error"]["code"], ("invalid_request", "invalid_fen"))

    def test_pgn_tools(self) -> None:
        good = '[Event "One"]\n[White "A"]\n[Black "B"]\n[Result "1-0"]\n\n1. e4 e5 2. Nf3 Nc6 1-0\n'
        bad = '[Event "Bad"]\n[Result "*"]\n\n1. e4 e5 2. Ke3 *\n'
        status, _, payload = self.srv.json_request(
            "POST", "/api/toolbox/pgn", {"pgn": good + "\n" + bad, "action": "validate"}
        )
        self.assertEqual(status, 200)
        self.assertFalse(payload["valid"])
        self.assertEqual(payload["parsed"], 1)
        self.assertEqual(len(payload["errors"]), 1)
        self.assertEqual(payload["games"][0]["moves_count"], 4)
        status, _, normalized = self.srv.json_request(
            "POST", "/api/toolbox/pgn", {"pgn": good, "action": "normalize"}
        )
        self.assertEqual(status, 200)
        self.assertTrue(normalized["valid"])
        self.assertIn("1. e4 e5 2. Nf3 Nc6 1-0", normalized["games"][0]["pgn"])
        status, _, converted = self.srv.json_request(
            "POST", "/api/toolbox/pgn", {"pgn": good, "action": "convert"}
        )
        self.assertEqual(status, 200)
        move = converted["games"][0]["moves"][0]
        self.assertEqual(move["uci"], "e2e4")
        self.assertEqual(move["san"], "e4")
        self.assertIn("fen_after", move)
        status, _, split = self.srv.json_request(
            "POST", "/api/toolbox/pgn", {"pgn": good + "\n" + bad, "action": "split"}
        )
        self.assertEqual(status, 200)
        self.assertEqual(split["count"], 2)
        for body in ({}, {"pgn": "   "}, {"pgn": good, "action": "bogus"}):
            with self.subTest(body=body):
                status, _, payload = self.srv.json_request("POST", "/api/toolbox/pgn", body)
                self.assertEqual(status, 400)

    def test_toolbox_info_about_and_backups_inventory(self) -> None:
        backups = Path(self.srv.data_dir) / "backups"
        backups.mkdir(parents=True, exist_ok=True)
        (backups / "chess-2026-12-29.db").write_bytes(b"snapshot")
        (backups / "pre-migration-v1-20261229T120000Z.db").write_bytes(b"pre")
        status, _, info = self.srv.json_request("GET", "/api/toolbox/info")
        self.assertEqual(status, 200)
        self.assertEqual(info["app"]["name"], "Tempo")
        self.assertEqual(info["app"]["licence"], "GPL-3.0-or-later")
        self.assertTrue(info["engine"]["available"])
        self.assertEqual(info["engine"]["licence"], "GPL-3.0-or-later")
        self.assertEqual(info["data"]["schema_version"], 3)
        self.assertIsNotNone(info["data"]["db_bytes"])
        self.assertTrue(info["data"]["openings"]["available"])
        self.assertTrue(info["data"]["puzzles"]["available"])
        self.assertEqual(info["data"]["backups"]["latest_snapshot"]["name"], "chess-2026-12-29.db")
        self.assertEqual(
            info["data"]["backups"]["latest_pre_migration_backup"]["name"],
            "pre-migration-v1-20261229T120000Z.db",
        )
        self.assertIn("not affiliated", info["about"]["not_affiliated"].lower())
        sources = {item["name"]: item for item in info["about"]["data_sources"]}
        self.assertEqual(sources["lichess-org/chess-openings"]["licence"], "CC0 1.0")
        self.assertEqual(sources["Lichess puzzle subset"]["licence"], "CC0 1.0")
        status, _, about = self.srv.json_request("GET", "/api/toolbox/about")
        self.assertEqual(status, 200)
        self.assertEqual(about["licence"], "GPL-3.0-or-later")
        self.assertIn("Chess.com", about["not_affiliated"])
        self.assertTrue(about["trademarks"])

    def test_health_reports_data_availability(self) -> None:
        status, _, payload = self.srv.json_request("GET", "/healthz")
        self.assertEqual(status, 200)
        self.assertTrue(payload["data"]["openings"])
        self.assertTrue(payload["data"]["puzzles"])
        empty = Wave2ServerFixture(
            openings_dir=Path(self.srv.data_dir) / "no-openings",
            puzzles_path=Path(self.srv.data_dir) / "no-puzzles.csv.gz",
        )
        self.addCleanup(empty.close)
        status, _, payload = empty.json_request("GET", "/healthz")
        self.assertEqual(status, 200)
        self.assertFalse(payload["data"]["openings"])
        self.assertFalse(payload["data"]["puzzles"])


class SettingsProfileApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.srv = Wave2ServerFixture()
        self.addCleanup(self.srv.close)

    def test_settings_persist_to_settings_and_profile_json(self) -> None:
        status, _, initial = self.srv.json_request("GET", "/api/settings")
        self.assertEqual(status, 200)
        self.assertEqual(initial["settings"], {})
        status, _, saved = self.srv.json_request(
            "PUT",
            "/api/settings",
            {"theme": "dark", "board": {"theme": "midnight"}, "reduced_motion": True},
        )
        self.assertEqual(status, 200)
        self.assertEqual(saved["settings"]["board"], {"theme": "midnight"})
        self.assertEqual(saved["profile"]["settings"]["theme"], "dark")
        status, _, merged = self.srv.json_request(
            "PUT", "/api/settings", {"settings": {"weekly_goal_days": 6}}
        )
        self.assertEqual(merged["settings"]["theme"], "dark")
        self.assertEqual(merged["settings"]["weekly_goal_days"], 6)
        status, _, fetched = self.srv.json_request("GET", "/api/settings")
        self.assertEqual(fetched["settings"]["weekly_goal_days"], 6)
        # Verify the profile.settings_json mirror is stored in SQLite.
        conn = sqlite3.connect(os.path.join(self.srv.data_dir, "chess.db"))
        try:
            row = conn.execute("SELECT settings_json FROM user_profile WHERE id = 1").fetchone()
        finally:
            conn.close()
        self.assertEqual(json.loads(row[0])["theme"], "dark")
        # Settings size limit (64 KiB) and key count.
        big = self.srv.json_request(
            "PUT", "/api/settings", {"blob": "x" * (70 * 1024)}
        )
        self.assertEqual(big[0], 400)
        too_many = {f"k{i}": i for i in range(205)}
        status, _, payload = self.srv.json_request("PUT", "/api/settings", too_many)
        self.assertEqual(status, 400)

    def test_profile_get_put(self) -> None:
        status, _, profile = self.srv.json_request("GET", "/api/profile")
        self.assertEqual(status, 200)
        self.assertEqual(profile["id"], 1)
        status, _, updated = self.srv.json_request(
            "PUT", "/api/profile", {"display_name": "Learner", "engine_tier": "club"}
        )
        self.assertEqual(status, 200)
        self.assertEqual(updated["display_name"], "Learner")
        self.assertEqual(updated["engine_tier"], "club")
        status, _, fetched = self.srv.json_request("GET", "/api/profile")
        self.assertEqual(fetched["display_name"], "Learner")
        status, _, payload = self.srv.json_request(
            "PUT", "/api/profile", {"display_name": "x" * 200}
        )
        self.assertEqual(status, 400)
        status, _, payload = self.srv.json_request("PUT", "/api/profile", [])
        self.assertEqual(status, 400)


if __name__ == "__main__":
    unittest.main()
