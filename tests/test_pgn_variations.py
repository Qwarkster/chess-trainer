"""Annotated PGN comments/NAGs/recursive variations persistence and round-trip."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

try:
    from tests.wave2_support import Wave2ServerFixture
except ImportError:  # discover -s tests imports top-level modules
    from wave2_support import Wave2ServerFixture

from server import annotations as annotations_service
from server.chess import parse_game, parse_pgn
from server.chess.pgn import PgnParseError
from server.chess.pgn_tree import export_annotated_pgn, parse_annotations
from server.store import open_store

ANNOTATED_PGN = """[Event "Annotated RoundTrip"]
[Site "Local"]
[Date "2026.12.29"]
[Round "1"]
[White "Alpha"]
[Black "Beta"]
[Result "*"]

{Opening note} 1. e4 $1 {best by test} e5 (1... c5 2. Nf3 {sicilian} (2. Bc4 d6) 2... d6) 2. Nf3 Nc6 *
"""


class AnnotatedPgnUnitTests(unittest.TestCase):
    def test_parse_export_roundtrip_preserves_recursive_tree(self) -> None:
        game = parse_game(ANNOTATED_PGN)
        annotations = parse_annotations(ANNOTATED_PGN, game)
        by_ply = {a["ply"]: a for a in annotations}
        self.assertEqual(by_ply[0]["comment"], "Opening note")
        self.assertEqual(by_ply[1]["nags"], [1])
        self.assertEqual(by_ply[1]["comment"], "best by test")
        self.assertEqual(by_ply[2]["variations"][0]["moves"][0]["uci"], "c7c5")
        nested = by_ply[2]["variations"][0]["moves"][1]
        self.assertEqual(nested["uci"], "g1f3")
        self.assertEqual(nested["comment"], "sicilian")
        self.assertEqual(nested["variations"][0]["moves"][0]["uci"], "f1c4")
        self.assertEqual(nested["variations"][0]["moves"][1]["uci"], "d7d6")

        exported = export_annotated_pgn(
            game.headers,
            game.moves,
            initial_fen=game.initial_fen,
            result=game.result,
            annotations=annotations,
        )
        self.assertIn("{Opening note}", exported)
        self.assertIn("$1", exported)
        self.assertIn("(1... c5 2. Nf3 {sicilian} (2. Bc4 2... d6) 2... d6)", exported)
        reparsed_game = parse_game(exported)
        reparsed = parse_annotations(exported, reparsed_game)
        self.assertEqual(reparsed, annotations)
        # A second export is byte-identical (canonical round-trip stability).
        exported_again = export_annotated_pgn(
            reparsed_game.headers,
            reparsed_game.moves,
            initial_fen=reparsed_game.initial_fen,
            result=reparsed_game.result,
            annotations=reparsed,
        )
        self.assertEqual(exported_again, exported)

    def test_illegal_variation_and_export_rejected(self) -> None:
        bad = '[Event "Bad"]\n[Result "*"]\n\n1. e4 e5 (1... e9) *\n'
        # The mainline parser intentionally ignores variation text.
        parse_game(bad)
        game = parse_game('[Event "Bad"]\n[Result "*"]\n\n1. e4 e5 *\n')
        with self.assertRaises(PgnParseError):
            parse_annotations('[Event "Bad"]\n[Result "*"]\n\n1. e4 e5 (1... e9) *\n', game)
        illegal = {"moves": [{"uci": "c7c6"}, {"uci": "e2e5"}]}
        with self.assertRaises(PgnParseError):
            export_annotated_pgn(
                game.headers,
                game.moves,
                initial_fen=game.initial_fen,
                result=game.result,
                annotations=[{"ply": 2, "comment": None, "nags": [], "variations": [illegal]}],
            )


class AnnotationServiceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = open_store(self.tmp.name)
        self.addCleanup(self.store.close)
        games, errors = parse_pgn('[Event "Svc"]\n[Result "*"]\n\n1. e4 e5 2. Nf3 Nc6 *\n')
        self.assertEqual(errors, [])
        self.game = games[0]
        self.stored = self.store.import_game(self.game)

    def test_add_set_delete_variation_and_export(self) -> None:
        game_id = self.stored["id"]
        ann = annotations_service.set_annotation(
            self.store, game_id, 2, comment="mainline e5", nags=[1], variations=[]
        )
        self.assertEqual(ann["comment"], "mainline e5")
        added = annotations_service.add_variation(
            self.store,
            game_id,
            2,
            {"moves": [{"san": "c5"}, {"san": "Nf3"}]},
            comment=None,
        )
        self.assertEqual(len(added["variations"]), 1)
        self.assertEqual(added["variations"][0]["moves"][0]["uci"], "c7c5")
        self.assertEqual(added["variations"][0]["moves"][1]["uci"], "g1f3")
        # Add an invalid variation -> error and no mutation.
        with self.assertRaises(annotations_service.AnnotationError):
            annotations_service.add_variation(self.store, game_id, 2, {"moves": [{"uci": "e2e5"}]})
        exported = annotations_service.export_game_pgn(self.store, game_id)
        self.assertIn("1. e4 e5 $1 {mainline e5} (1... c5 2. Nf3)", exported)
        removed = annotations_service.delete_variation(self.store, game_id, 2, 0)
        self.assertEqual(removed["variations"], [])
        self.assertEqual(removed["comment"], "mainline e5")
        cleared = annotations_service.set_annotation(self.store, game_id, 2, comment=None, nags=[], variations=[])
        self.assertEqual(cleared["comment"], None)

    def test_promote_variation_preserves_old_line_as_variation(self) -> None:
        game_id = self.stored["id"]
        annotations_service.set_annotation(self.store, game_id, 2, comment="old e5 line", nags=[2], variations=[])
        annotations_service.add_variation(
            self.store,
            game_id,
            2,
            {"moves": [{"san": "c5"}, {"san": "Nf3", "comment": "new continuation"}]},
        )
        result = annotations_service.promote_variation(self.store, game_id, 2, 0)
        self.assertEqual(result["promoted_ply"], 2)
        updated = self.store.get_game(game_id)
        self.assertEqual([m["uci"] for m in updated["moves"]], ["e2e4", "c7c5", "g1f3"])
        anns = {a["ply"]: a for a in self.store.get_annotations(game_id)}
        self.assertIn(2, anns)
        old_line = anns[2]["variations"][0]
        self.assertEqual(old_line["moves"][0]["uci"], "e7e5")
        self.assertEqual(old_line["moves"][0]["comment"], "old e5 line")
        self.assertEqual(old_line["moves"][0]["nags"], [2])
        self.assertIn("1. e4 c5", annotations_service.export_game_pgn(self.store, game_id))
        # Analysis flag was reset because the mainline changed.
        self.assertFalse(updated["analyzed"])

    def test_promote_errors(self) -> None:
        game_id = self.stored["id"]
        with self.assertRaises(annotations_service.AnnotationError):
            annotations_service.promote_variation(self.store, game_id, 1, 0)
        annotations_service.add_variation(self.store, game_id, 2, {"moves": [{"uci": "c7c5"}]})
        with self.assertRaises(annotations_service.AnnotationError):
            annotations_service.promote_variation(self.store, game_id, 2, 5)


class AnnotatedPgnApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.srv = Wave2ServerFixture()
        self.addCleanup(self.srv.close)

    def test_import_annotations_export_reimport_roundtrip(self) -> None:
        status, _, imported = self.srv.json_request("POST", "/api/games/import", {"pgn": ANNOTATED_PGN})
        self.assertEqual(status, 200)
        self.assertEqual(imported["errors"], [])
        entry = imported["imported"][0]
        game_id = entry["game_id"]
        self.assertEqual(entry.get("annotations_count"), 3)

        status, _, detail = self.srv.json_request("GET", f"/api/games/{game_id}")
        self.assertEqual(status, 200)
        self.assertEqual(len(detail["annotations"]), 3)
        status, _, anns = self.srv.json_request("GET", f"/api/games/{game_id}/annotations")
        self.assertEqual(status, 200)
        self.assertEqual(len(anns["annotations"]), 3)

        status, headers, raw = self.srv.request("GET", f"/api/games/{game_id}/pgn")
        self.assertEqual(status, 200)
        self.assertIn("application/x-chess-pgn", headers["Content-Type"])
        exported = raw.decode("utf-8")
        self.assertIn("(1... c5 2. Nf3 {sicilian} (2. Bc4 2... d6) 2... d6)", exported)

        copy_pgn = exported.replace('[Event "Annotated RoundTrip"]', '[Event "Annotated RoundTrip Copy"]')
        status, _, reimported = self.srv.json_request("POST", "/api/games/import", {"pgn": copy_pgn})
        self.assertEqual(status, 200)
        self.assertEqual(reimported["errors"], [])
        copy_id = reimported["imported"][0]["game_id"]
        self.assertNotEqual(copy_id, game_id)
        status, _, copy_anns = self.srv.json_request("GET", f"/api/games/{copy_id}/annotations")
        self.assertEqual(status, 200)
        def strip_meta(items):
            return [
                {"ply": a["ply"], "comment": a["comment"], "nags": a["nags"], "variations": a["variations"]}
                for a in items
            ]
        self.assertEqual(strip_meta(copy_anns["annotations"]), strip_meta(anns["annotations"]))
        status, _, copy_export = self.srv.json_request("GET", f"/api/games/{copy_id}/pgn?format=json")
        self.assertEqual(status, 200)
        self.assertEqual(
            copy_export["pgn"].replace('[Event "Annotated RoundTrip Copy"]', '[Event "Annotated RoundTrip"]'),
            exported,
        )

    def test_annotation_and_variation_api_crud(self) -> None:
        pgn = '[Event "ApiCrud"]\n[Result "*"]\n\n1. e4 e5 2. Nf3 Nc6 *\n'
        status, _, imported = self.srv.json_request("POST", "/api/games/import", {"pgn": pgn})
        game_id = imported["imported"][0]["game_id"]
        status, _, saved = self.srv.json_request(
            "PUT", f"/api/games/{game_id}/annotations/1", {"comment": "kp", "nags": [1], "variations": []}
        )
        self.assertEqual(status, 200)
        self.assertEqual(saved["comment"], "kp")
        status, _, saved = self.srv.json_request(
            "PUT", f"/api/games/{game_id}/annotations/1", {"comment": "kp!"}
        )
        self.assertEqual(saved["comment"], "kp!")
        self.assertEqual(saved["nags"], [1])
        status, _, added = self.srv.json_request(
            "POST",
            f"/api/games/{game_id}/variations",
            {"action": "add", "ply": 1, "moves": ["d2d4", "d7d5"]},
        )
        self.assertEqual(status, 200)
        self.assertEqual(added["annotation"]["variations"][0]["moves"][0]["uci"], "d2d4")
        status, _, promoted = self.srv.json_request(
            "POST", f"/api/games/{game_id}/variations", {"action": "promote", "ply": 1, "index": 0}
        )
        self.assertEqual(status, 200)
        self.assertEqual(promoted["moves_count"], 2)  # promoted line d4 d5
        status, _, promoted_game = self.srv.json_request("GET", f"/api/games/{game_id}")
        self.assertEqual([m["uci"] for m in promoted_game["moves"]], ["d2d4", "d7d5"])
        self.assertTrue(
            any(
                a["ply"] == 1 and a["variations"] and a["variations"][0]["moves"][0]["uci"] == "e2e4"
                for a in promoted_game["annotations"]
            )
        )
        status, _, removed = self.srv.json_request(
            "POST", f"/api/games/{game_id}/variations", {"action": "delete", "ply": 1, "index": 0}
        )
        self.assertEqual(status, 200)
        status, _, payload = self.srv.json_request(
            "POST",
            f"/api/games/{game_id}/variations",
            {"action": "add", "ply": 1, "moves": ["e2e5"]},
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"]["code"], "invalid_annotation")
        status, _, payload = self.srv.json_request(
            "PUT", f"/api/games/{game_id}/annotations/99", {"comment": "x"}
        )
        self.assertEqual(status, 400)
        status, _, payload = self.srv.json_request(
            "PUT", f"/api/games/{game_id}/annotations/1", {"comment": "to delete"}
        )
        self.assertEqual(status, 200)
        status, _, payload = self.srv.json_request("DELETE", f"/api/games/{game_id}/annotations/1")
        self.assertEqual(status, 200)
        status, _, payload = self.srv.json_request("DELETE", f"/api/games/{game_id}/annotations/1")
        self.assertEqual(status, 404)
        status, _, payload = self.srv.json_request("GET", "/api/games/missing/annotations")
        self.assertEqual(status, 404)
        status, _, payload = self.srv.json_request("DELETE", f"/api/games/{game_id}")
        self.assertEqual(status, 200)
        self.assertTrue(payload["deleted"])
        status, _, payload = self.srv.json_request("GET", f"/api/games/{game_id}")
        self.assertEqual(status, 404)

    def test_invalid_annotated_pgn_import_reports_error_without_failing_good_game(self) -> None:
        bad = '[Event "BadVar"]\n[Result "*"]\n\n1. e4 e5 (1... e9) *\n'
        pgn = ANNOTATED_PGN + "\n" + bad
        status, _, payload = self.srv.json_request("POST", "/api/games/import", {"pgn": pgn})
        self.assertEqual(status, 200)
        # Both mainlines import; the bad game's variation error is reported.
        self.assertEqual(len(payload["imported"]), 2)
        self.assertTrue(any("e9" in e["message"] or "variation" in e["message"].lower() for e in payload["errors"]))


if __name__ == "__main__":
    unittest.main()
