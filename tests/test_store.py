"""SQLite store tests: WAL schema v1/v2/v3 migrations, games/import, settings, caches."""

from __future__ import annotations

import json
import os
import sqlite3
import tempfile
import unittest
import zlib
from pathlib import Path

from server.chess import parse_pgn
from server.store import (
    MIGRATIONS,
    SchemaError,
    Store,
    StoreError,
    current_version,
    latest_version,
    open_store,
    pending_migrations,
    run_migrations,
)

EXPECTED_TABLES = {
    "meta",
    "user_profile",
    "settings",
    "games",
    "game_moves",
    "analysis_cache",
    "api_cache",
    "game_annotations",
    "analysis_jobs",
    "puzzle_stats",
    "puzzle_attempts",
    "repertoire",
    "repertoire_cards",
    "repertoire_reviews",
    "progress_events",
    "import_jobs",
    "position_notes",
    "maintenance_runs",
}


def make_pgn(event: str, moves: str, result: str = "1-0", white: str = "A", black: str = "B") -> str:
    movetext = moves.strip()
    for token in ("1-0", "0-1", "1/2-1/2", "*"):
        if movetext.endswith(" " + token):
            movetext = movetext[: -(len(token) + 1)].rstrip()
    return (
        f'[Event "{event}"]\n[White "{white}"]\n[Black "{black}"]\n[Result "{result}"]\n\n'
        f"{movetext} {result}\n"
    )


class StoreSchemaTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.data_dir = Path(self.tmp.name) / "data"

    def test_open_store_creates_wal_schema_v3(self) -> None:
        store = open_store(self.data_dir)
        self.addCleanup(store.close)
        self.assertTrue((self.data_dir / "chess.db").is_file())
        health = store.health()
        self.assertTrue(health["ok"])
        self.assertEqual(health["schema_version"], 3)
        self.assertEqual(health["journal_mode"].lower(), "wal")
        self.assertTrue(health["foreign_keys"])
        self.assertEqual(store.schema_version(), 3)

        conn = store.connection
        tables = {
            row[0]
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
            ).fetchall()
        }
        self.assertEqual(tables, EXPECTED_TABLES)
        self.assertEqual(conn.execute("PRAGMA synchronous").fetchone()[0], 1)  # NORMAL
        self.assertEqual(conn.execute("PRAGMA foreign_keys").fetchone()[0], 1)
        self.assertEqual(conn.execute("PRAGMA journal_mode").fetchone()[0].lower(), "wal")
        meta = dict(conn.execute("SELECT key, value FROM meta").fetchall())
        self.assertEqual(meta["schema_version"], "3")
        profile = store.get_profile()
        self.assertEqual(profile["id"], 1)
        self.assertEqual(profile["settings"], {})
        history = store.migration_history()
        self.assertEqual(len(history), 1)
        self.assertEqual(history[0]["detail"]["from_version"], 0)
        self.assertEqual(history[0]["detail"]["to_version"], 3)
        self.assertEqual(history[0]["detail"]["applied_versions"], [1, 2, 3])

    def test_migrations_are_idempotent(self) -> None:
        store = open_store(self.data_dir)
        self.addCleanup(store.close)
        self.assertEqual(run_migrations(store.connection), 3)
        self.assertEqual(run_migrations(store.connection), 3)
        self.assertEqual(current_version(store.connection), 3)
        self.assertEqual(pending_migrations(store.connection), [])
        self.assertEqual(latest_version(), 3)

    def test_forward_migration_v1_to_v3_preserves_data_and_makes_backup(self) -> None:
        db_path = self.data_dir / "chess.db"
        v1_store = Store(db_path, migrations=MIGRATIONS[:1])
        games, errors = parse_pgn(make_pgn("V1", "1. e4 e5 1-0"))
        self.assertEqual(errors, [])
        stored = v1_store.import_game(games[0])
        v1_store.set_setting("theme", "dark")
        self.assertEqual(v1_store.schema_version(), 1)
        v1_store.close()

        upgraded = Store(db_path)
        self.addCleanup(upgraded.close)
        self.assertEqual(upgraded.schema_version(), 3)
        self.assertEqual(upgraded.get_setting("theme"), "dark")
        game = upgraded.get_game(stored["id"])
        self.assertIsNotNone(game)
        self.assertEqual(game["moves_count"], 2)

        # Every new v2/v3 table is usable after the migration.
        upgraded.upsert_annotation(stored["id"], 1, comment="good move", nags=[1], variations=[])
        self.assertEqual(upgraded.get_annotation(stored["id"], 1)["comment"], "good move")
        upgraded.record_puzzle_attempt("p1", solved=True, rating_before=1200, rating_after=1216)
        self.assertEqual(upgraded.get_puzzle_stats("p1")["solved"], 1)
        rep = upgraded.create_repertoire(color="white", name="Test", moves_uci=["e2e4"], cards=[
            {"ply_index": 1, "fen": game["moves"][0]["fen_before"], "expected_uci": "e2e4", "expected_san": "e4"}
        ])
        self.assertEqual(len(rep["cards"]), 1)
        upgraded.add_progress_event("study", {"ok": True})
        self.assertEqual(upgraded.list_progress_events()[0]["kind"], "study")
        upgraded.record_maintenance("export", {"format": "pdf"})
        self.assertEqual(upgraded.maintenance_history(kind="export")[0]["detail"]["format"], "pdf")

        backups = list((self.data_dir / "backups").glob("pre-migration-v1-*.db"))
        self.assertEqual(len(backups), 1)
        self.assertEqual(upgraded.last_migration_backup, backups[0])
        self.assertEqual(str(backups[0]), str(upgraded.last_migration_backup))
        backup_conn = sqlite3.connect(str(backups[0]))
        try:
            self.assertEqual(
                backup_conn.execute("SELECT value FROM meta WHERE key = 'schema_version'").fetchone()[0],
                "1",
            )
            self.assertEqual(backup_conn.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            self.assertEqual(backup_conn.execute("SELECT COUNT(*) FROM games").fetchone()[0], 1)
            backup_tables = {
                row[0] for row in backup_conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'"
                ).fetchall()
            }
            self.assertNotIn("game_annotations", backup_tables)
            self.assertNotIn("maintenance_runs", backup_tables)
        finally:
            backup_conn.close()

        sidecar = backups[0].with_name(backups[0].name + ".sha256")
        self.assertTrue(sidecar.is_file())
        digest = sidecar.read_text(encoding="utf-8").split()[0]
        self.assertEqual(digest, upgraded.last_migration_backup_sha256)
        self.assertEqual(len(digest), 64)

        history = upgraded.migration_history()
        self.assertEqual(len(history), 1)
        detail = history[0]["detail"]
        self.assertEqual(detail["from_version"], 1)
        self.assertEqual(detail["to_version"], 3)
        self.assertEqual(detail["applied_versions"], [2, 3])
        self.assertEqual(detail["backup"], backups[0].name)
        self.assertEqual(detail["backup_sha256"], digest)

        # Opening a v3 database with older code is refused (forward-only).
        with self.assertRaises(SchemaError):
            Store(db_path, migrations=MIGRATIONS[:1])
        with self.assertRaises(SchemaError):
            Store(db_path, migrations=MIGRATIONS[:2])

    def test_forward_migration_v2_to_v3_preserves_data_and_makes_backup(self) -> None:
        db_path = self.data_dir / "chess.db"
        v2_store = Store(db_path, migrations=MIGRATIONS[:2])
        games, errors = parse_pgn(make_pgn("V2", "1. d4 d5 1-0"))
        self.assertEqual(errors, [])
        stored = v2_store.import_game(games[0])
        v2_store.upsert_annotation(stored["id"], 1, comment="v2 note", nags=[2], variations=[])
        v2_store.record_puzzle_attempt("p2", solved=True, rating_before=1200, rating_after=1220)
        rep = v2_store.create_repertoire(
            color="black",
            name="V2 rep",
            moves_uci=["d7d5"],
            cards=[{"ply_index": 1, "fen": stored["final_fen"], "expected_uci": "d7d5", "expected_san": "d5"}],
        )
        self.assertEqual(len(rep["cards"]), 1)
        v2_store.add_progress_event("study", {"v2": True})
        self.assertEqual(v2_store.schema_version(), 2)
        self.assertFalse(v2_store.migration_history())
        v2_store.close()

        upgraded = Store(db_path)
        self.addCleanup(upgraded.close)
        self.assertEqual(upgraded.schema_version(), 3)
        self.assertEqual(upgraded.get_annotation(stored["id"], 1)["comment"], "v2 note")
        self.assertEqual(upgraded.get_puzzle_stats("p2")["solved"], 1)
        self.assertEqual(upgraded.list_progress_events()[0]["kind"], "study")
        self.assertEqual(upgraded.get_repertoire(rep["id"])["name"], "V2 rep")
        # New v3 index table works after migration.
        upgraded.record_maintenance("migration", {"checked": True})
        self.assertTrue(upgraded.maintenance_history())

        backups = list((self.data_dir / "backups").glob("pre-migration-v2-*.db"))
        self.assertEqual(len(backups), 1)
        backup_conn = sqlite3.connect(str(backups[0]))
        try:
            self.assertEqual(
                backup_conn.execute("SELECT value FROM meta WHERE key = 'schema_version'").fetchone()[0],
                "2",
            )
            self.assertEqual(backup_conn.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            self.assertEqual(backup_conn.execute("SELECT COUNT(*) FROM game_annotations").fetchone()[0], 1)
            self.assertNotIn(
                "maintenance_runs",
                {
                    row[0] for row in backup_conn.execute(
                        "SELECT name FROM sqlite_master WHERE type='table'"
                    ).fetchall()
                },
            )
        finally:
            backup_conn.close()
        history = upgraded.migration_history()
        detail = next(item["detail"] for item in history if item["detail"].get("to_version") == 3)
        self.assertEqual(detail["from_version"], 2)
        self.assertEqual(detail["applied_versions"], [3])
        self.assertEqual(detail["backup"], backups[0].name)

        # Opening a v3 database with v2-only code is refused (forward-only).
        with self.assertRaises(SchemaError):
            Store(db_path, migrations=MIGRATIONS[:2])

    def test_backup_runner_snapshots_v3_database(self) -> None:
        data_dir = self.data_dir / "data"
        backup_dir = self.data_dir / "backups"
        second_dir = self.data_dir / "second"
        store = open_store(data_dir)
        games, _ = parse_pgn(make_pgn("Backup", "1. d4 d5 1/2-1/2", result="1/2-1/2"))
        stored = store.import_game(games[0])
        store.add_progress_event("study", {"ok": True})
        store.close()
        backup_script = Path(__file__).resolve().parent.parent / "tools" / "backup.sh"
        if not backup_script.is_file():
            self.skipTest("tools/backup.sh not present")
        import subprocess
        proc = subprocess.run(
            [
                "bash", str(backup_script),
                "--data-dir", str(data_dir),
                "--backup-dir", str(backup_dir),
                "--second-dir", str(second_dir),
            ],
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("integrity=ok", proc.stdout)
        snaps = list(backup_dir.glob("chess-*.db"))
        self.assertEqual(len(snaps), 1)
        conn = sqlite3.connect(str(snaps[0]))
        try:
            self.assertEqual(conn.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            self.assertEqual(
                conn.execute("SELECT value FROM meta WHERE key = 'schema_version'").fetchone()[0],
                "3",
            )
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM games").fetchone()[0], 1)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM progress_events").fetchone()[0], 1)
        finally:
            conn.close()
        self.assertIsNotNone(stored["id"])

    def test_migration_validation(self) -> None:
        bad_lists = [
            [(2, "a", "SELECT 1"), (1, "b", "SELECT 2")],
            [(1, "a", "SELECT 1"), (1, "b", "SELECT 2")],
            [(0, "a", "SELECT 1")],
        ]
        for migrations in bad_lists:
            with self.subTest(migrations=migrations):
                conn = sqlite3.connect(":memory:")
                self.addCleanup(conn.close)
                with self.assertRaises(SchemaError):
                    run_migrations(conn, migrations)

    def test_newer_schema_version_is_rejected(self) -> None:
        store = open_store(self.data_dir)
        store.connection.execute(
            "UPDATE meta SET value = '99' WHERE key = 'schema_version'"
        )
        store.close()
        with self.assertRaises(SchemaError):
            Store(self.data_dir / "chess.db")


class StoreDataTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = open_store(self.tmp.name)
        self.addCleanup(self.store.close)

    def _game(self, pgn: str):
        games, errors = parse_pgn(pgn)
        self.assertEqual(errors, [])
        self.assertEqual(len(games), 1)
        return games[0]

    def test_import_game_dedupe_and_detail(self) -> None:
        game = self._game(make_pgn("One", "1. e4 e5 2. Nf3 Nc6 1-0"))
        first = self.store.import_game(game)
        self.assertFalse(first["duplicate"])
        self.assertEqual(first["moves_count"], 4)
        self.assertEqual(first["white"], "A")
        self.assertEqual(first["result"], "1-0")
        self.assertEqual(len(first["sha256"]), 64)

        # Equivalent game with different formatting/comments dedupes via canonical sha256.
        variant = self._game(
            make_pgn("One", "{c} 1.e4 e5 2.Nf3 (2. Bc4) Nc6 1-0")
        )
        second = self.store.import_game(variant)
        self.assertTrue(second["duplicate"])
        self.assertEqual(second["id"], first["id"])

        detail = self.store.get_game(first["id"])
        self.assertEqual(detail["headers"]["Event"], "One")
        self.assertEqual(detail["moves_count"], 4)
        self.assertEqual([m["ply"] for m in detail["moves"]], [1, 2, 3, 4])
        self.assertEqual([m["san"] for m in detail["moves"]], ["e4", "e5", "Nf3", "Nc6"])
        self.assertEqual(detail["moves"][0]["fen_before"].split()[0], "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR")
        self.assertEqual(detail["pgn"], game.raw_pgn)
        self.assertEqual(self.store.list_games()["total"], 1)

    def test_import_source_validation_and_storage(self) -> None:
        game = self._game(make_pgn("Src", "1. d4 d5 1/2-1/2", result="1/2-1/2"))
        with self.assertRaises(StoreError):
            self.store.import_game(game, source="bogus")
        with self.assertRaises(StoreError):
            self.store.import_game(game, source_url="x" * 2049)
        stored = self.store.import_game(game, source="lichess", source_url="https://example.test/g/1")
        self.assertEqual(stored["source"], "lichess")
        self.assertEqual(stored["source_url"], "https://example.test/g/1")
        row = self.store.connection.execute(
            "SELECT pgn_z, headers_json FROM games WHERE id = ?", (stored["id"],)
        ).fetchone()
        self.assertIn(b"1/2-1/2", zlib.decompress(row["pgn_z"]))
        self.assertEqual(json.loads(row["headers_json"])["Event"], "Src")

    def test_foreign_keys_cascade_and_constraints(self) -> None:
        game = self._game(make_pgn("FK", "1. e4 e5 1-0"))
        stored = self.store.import_game(game)
        game_id = stored["id"]
        count = self.store.connection.execute(
            "SELECT COUNT(*) FROM game_moves WHERE game_id = ?", (game_id,)
        ).fetchone()[0]
        self.assertEqual(count, 2)
        with self.assertRaises(sqlite3.IntegrityError):
            self.store.connection.execute(
                "INSERT INTO game_moves (game_id, ply, uci, san, fen_before, fen_after) "
                "VALUES ('missing', 1, 'e2e4', 'e4', 'a', 'b')"
            )
        self.assertTrue(self.store.delete_game(game_id))
        self.assertFalse(self.store.delete_game(game_id))
        self.assertIsNone(self.store.get_game(game_id))
        left = self.store.connection.execute(
            "SELECT COUNT(*) FROM game_moves WHERE game_id = ?", (game_id,)
        ).fetchone()[0]
        self.assertEqual(left, 0)

    def test_list_games_filters_and_pagination(self) -> None:
        g1 = self.store.import_game(self._game(make_pgn("G1", "1. e4 e5 1-0")))
        g2 = self.store.import_game(self._game(make_pgn("G2", "1. d4 d5 0-1", result="0-1")))
        g3 = self.store.import_game(
            self._game(make_pgn("G3", "1. c4 e5 1/2-1/2", result="1/2-1/2")),
            source="lichess",
        )
        page = self.store.list_games(limit=2, offset=0)
        self.assertEqual(page["total"], 3)
        self.assertEqual(len(page["games"]), 2)
        self.assertEqual(page["limit"], 2)
        page2 = self.store.list_games(limit=2, offset=2)
        self.assertEqual(len(page2["games"]), 1)
        all_ids = {g["id"] for g in self.store.list_games()["games"]}
        self.assertEqual(all_ids, {g1["id"], g2["id"], g3["id"]})
        self.assertEqual(self.store.list_games(result="1-0")["total"], 1)
        self.assertEqual(self.store.list_games(source="lichess")["total"], 1)
        self.assertEqual(self.store.list_games(source="upload")["total"], 2)
        for bad in (0, 201, True, "x"):
            with self.subTest(limit=bad):
                with self.assertRaises(StoreError):
                    self.store.list_games(limit=bad)
        with self.assertRaises(StoreError):
            self.store.list_games(offset=-1)

    def test_settings_roundtrip(self) -> None:
        self.assertIsNone(self.store.get_setting("missing"))
        self.assertEqual(self.store.get_setting("missing", "fallback"), "fallback")
        values = {
            "theme": "dark",
            "board": {"id": "contour", "coords": True},
            "show_eval": False,
            "list": [1, 2, 3],
            "nullable": None,
        }
        for key, value in values.items():
            self.store.set_setting(key, value)
        for key, value in values.items():
            self.assertEqual(self.store.get_setting(key), value)
        self.assertEqual(self.store.all_settings(), values)
        self.store.set_setting("theme", "light")
        self.assertEqual(self.store.get_setting("theme"), "light")
        with self.assertRaises(StoreError):
            self.store.set_setting("", 1)
        with self.assertRaises(StoreError):
            self.store.set_setting("k" * 129, 1)

    def test_analysis_and_api_caches_upsert(self) -> None:
        self.assertIsNone(self.store.get_analysis_cache("fen", 10, 1))
        self.store.put_analysis_cache("fen", 10, 1, {"score": 5}, "sf19")
        self.store.put_analysis_cache("fen", 10, 1, {"score": 9}, "sf19")
        cached = self.store.get_analysis_cache("fen", 10, 1)
        self.assertEqual(cached["payload"], {"score": 9})
        self.assertEqual(cached["engine_version"], "sf19")
        self.assertIsNone(self.store.get_analysis_cache("fen", 11, 1))

        self.assertIsNone(self.store.get_api_cache("key"))
        self.store.put_api_cache("key", "masters", {"white": 1}, "t1", "t2")
        self.store.put_api_cache("key", "masters", {"white": 2}, "t3", "t4")
        api = self.store.get_api_cache("key")
        self.assertEqual(api["payload"], {"white": 2})
        self.assertEqual(api["expires_at"], "t4")


if __name__ == "__main__":
    unittest.main()
