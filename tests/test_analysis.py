"""Move classification and accuracy fixtures (pure analysis module)."""

from __future__ import annotations

import json
import unittest
from pathlib import Path

from server.analysis import (
    CLASS_INFO,
    AnalysisError,
    accuracy_for_move,
    classify_move,
    classify_move_list,
    move_accuracy,
    normalize_score,
    win_probability,
)

FIXTURE = Path(__file__).resolve().parent / "fixtures" / "analysis" / "sample_game.json"


class ClassificationFixtureTests(unittest.TestCase):
    def setUp(self) -> None:
        self.sample = json.loads(FIXTURE.read_text(encoding="utf-8"))
        self.report = classify_move_list(self.sample["moves"])

    def test_fixture_classes_labels_glyphs_and_colors(self) -> None:
        expected = ["best", "excellent", "book", "inaccuracy", "good", "inaccuracy", "mistake", "blunder"]
        self.assertEqual([m["classification"] for m in self.report["moves"]], expected)
        for move in self.report["moves"]:
            info = CLASS_INFO[move["classification"]]
            self.assertEqual(move["label"], info["label"])
            self.assertEqual(move["glyph"], info["glyph"])
            self.assertEqual(move["color"], info["color"])
            self.assertTrue(move["label"])
            self.assertTrue(move["glyph"])
            self.assertTrue(move["color"].startswith("#"))
        self.assertEqual(
            self.report["counts"],
            {"best": 1, "excellent": 1, "good": 1, "book": 1, "inaccuracy": 2, "mistake": 1, "blunder": 1},
        )

    def test_fixture_cp_loss_and_accuracy(self) -> None:
        expected_losses = [0, 5, 0, 55, 35, 85, 250, 400]
        self.assertEqual([m["cp_loss"] for m in self.report["moves"]], expected_losses)
        self.assertEqual(self.report["moves"][0]["accuracy"], 100.0)
        self.assertAlmostEqual(self.report["accuracy"]["white"], 80.51, places=2)
        self.assertAlmostEqual(self.report["accuracy"]["black"], 67.09, places=2)
        self.assertAlmostEqual(self.report["accuracy"]["overall"], 73.80, places=2)
        self.assertEqual(self.report["moves_classified"], 8)
        self.assertEqual(self.report["moves_total"], 8)

    def test_threshold_bands_and_mover_perspective(self) -> None:
        cases = [
            (0, "excellent"),  # best_uci differs, zero loss
            (20, "excellent"),
            (21, "good"),
            (50, "good"),
            (51, "inaccuracy"),
            (100, "inaccuracy"),
            (101, "mistake"),
            (250, "mistake"),
            (251, "blunder"),
            (1200, "blunder"),
        ]
        for loss, expected in cases:
            with self.subTest(loss=loss):
                result = classify_move(
                    "a2a3",
                    best_uci="a2a4",
                    eval_before=500,
                    eval_after=500 - loss,
                    mover="white",
                )
                self.assertEqual(result["classification"], expected)
                self.assertEqual(result["cp_loss"], loss)
        # Best requires matching bestmove (or zero loss when no bestmove supplied).
        self.assertEqual(
            classify_move("e2e4", best_uci="e2e4", eval_before=20, eval_after=20)["classification"],
            "best",
        )
        self.assertEqual(
            classify_move("e2e4", eval_before=20, eval_after=20)["classification"], "best"
        )
        # Black mover: White-POV 50 -> 100 means Black lost 50 cp.
        black = classify_move(
            "e7e5", best_uci="c7c5", eval_before=50, eval_after=100, mover="black"
        )
        self.assertEqual(black["classification"], "good")
        self.assertEqual(black["cp_loss"], 50)
        self.assertEqual(black["mover"], "black")

    def test_book_and_missing_evals(self) -> None:
        book = classify_move(
            "g1f3", best_uci="g1f3", eval_before=20, eval_after=20, is_book=True
        )
        self.assertEqual(book["classification"], "book")
        self.assertEqual(book["label"], "Book")
        self.assertIsNone(classify_move("e2e4", eval_before=None, eval_after=None)["classification"])
        self.assertIsNone(accuracy_for_move(None, 20))

    def test_mate_scores(self) -> None:
        missed_mate = classify_move(
            "a2a3", best_uci="d1h5", eval_before={"mate": 2}, eval_after={"cp": 0}, mover="white"
        )
        self.assertEqual(missed_mate["classification"], "blunder")
        self.assertGreater(missed_mate["cp_loss"], 5000)
        slower_mate = classify_move(
            "a2a3", best_uci="d1h5", eval_before={"mate": 3}, eval_after={"mate": 2}, mover="white"
        )
        self.assertEqual(slower_mate["classification"], "excellent")
        # Being mated in 2 then mated in 1 is slightly worse, still small cp loss.
        mated = classify_move(
            "a2a3", best_uci="d1h5", eval_before={"mate": -2}, eval_after={"mate": -1}
        )
        self.assertEqual(mated["classification"], "excellent")

    def test_accuracy_curve_documented(self) -> None:
        self.assertAlmostEqual(move_accuracy(0.5, 0.5), 100.0, places=3)
        self.assertAlmostEqual(move_accuracy(0.6, 0.5), 63.58, places=2)
        self.assertAlmostEqual(move_accuracy(0.5, 0.6), 100.0, places=3)
        self.assertLess(move_accuracy(0.9, 0.1), 1.0)
        self.assertGreaterEqual(move_accuracy(0.0, 0.0), 0.0)
        self.assertAlmostEqual(win_probability({"cp": 0}), 0.5, places=6)
        self.assertGreater(win_probability({"cp": 100}), 0.5)
        self.assertLess(win_probability({"mate": -1}), 0.01)
        self.assertGreater(win_probability({"mate": 1}), 0.99)
        self.assertEqual(normalize_score({"type": "cp", "value": 7}), {"cp": 7})
        self.assertEqual(normalize_score({"mate": 3}), {"mate": 3})

    def test_stored_move_list_form_uses_previous_eval(self) -> None:
        moves = [
            {"ply": 1, "uci": "e2e4", "bestmove_uci": "e2e4", "eval_cp": 20},
            {"ply": 2, "uci": "e7e5", "bestmove_uci": "c7c5", "eval_cp": 80},
            {"ply": 3, "uci": "g1f3", "bestmove_uci": "g1f3", "eval_cp": 80},
        ]
        report = classify_move_list(moves)
        self.assertEqual(report["moves"][0]["classification"], "best")
        # Black's e5 loses 55 cp (White POV 20 -> 80).
        self.assertEqual(report["moves"][1]["classification"], "inaccuracy")
        self.assertEqual(report["moves"][1]["cp_loss"], 60)
        self.assertEqual(report["moves"][2]["classification"], "best")

    def test_invalid_inputs_raise(self) -> None:
        with self.assertRaises(AnalysisError):
            classify_move_list("not-a-list")
        with self.assertRaises(AnalysisError):
            classify_move_list([{"uci": "e2e4", "eval_before": "bad", "eval_after": 0}])
        with self.assertRaises(AnalysisError):
            classify_move_list([{"uci": "e2e4", "mover": "green"}])
        with self.assertRaises(AnalysisError):
            normalize_score({"cp": True})


if __name__ == "__main__":
    unittest.main()
