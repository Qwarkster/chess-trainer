"""SQLite store tests: WAL schema v1, migrations, games/import, settings, caches."""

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

    def test_open_store_creates_wal_schema_v1(self) -> None:
        store = open_store(self.data_dir)
        self.addCleanup(store.close)
        self.assertTrue((self.data_dir / "chess.db").is_file())
        health = store.health()
        self.assertTrue(health["ok"])
        self.assertEqual(health["schema_version"], 1)
        self.assertEqual(health["journal_mode"].lower(), "wal")
        self.assertTrue(health["foreign_keys"])
        self.assertEqual(store.schema_version(), 1)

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
        self.assertEqual(meta["schema_version"], "1")
        profile = store.get_profile()
        self.assertEqual(profile["id"], 1)
        self.assertEqual(profile["settings"], {})

    def test_migrations_are_idempotent(self) -> None:
        store = open_store(self.data_dir)
        self.addCleanup(store.close)
        self.assertEqual(run_migrations(store.connection), 1)
        self.assertEqual(run_migrations(store.connection), 1)
        self.assertEqual(current_version(store.connection), 1)
        self.assertEqual(pending_migrations(store.connection), [])
        self.assertEqual(latest_version(), 1)

    def test_forward_migration_v2_preserves_data_and_makes_backup(self) -> None:
        store = open_store(self.data_dir)
        games, errors = parse_pgn(make_pgn("V1", "1. e4 e5 1-0"))
        self.assertEqual(errors, [])
        stored = store.import_game(games[0])
        store.set_setting("theme", "dark")
        store.close()

        migrations_v2 = MIGRATIONS + [
            (
                2,
                "add extra table",
                "CREATE TABLE extra(id INTEGER PRIMARY KEY, label TEXT);"
                "INSERT INTO extra(id, label) VALUES (7, 'migrated');",
            )
        ]
        upgraded = Store(self.data_dir / "chess.db", migrations=migrations_v2)
        self.addCleanup(upgraded.close)
        self.assertEqual(upgraded.schema_version(), 2)
        self.assertEqual(upgraded.get_setting("theme"), "dark")
        self.assertIsNotNone(upgraded.get_game(stored["id"]))
        row = upgraded.connection.execute("SELECT label FROM extra WHERE id = 7").fetchone()
        self.assertEqual(row[0], "migrated")

        backups = list((self.data_dir / "backups").glob("pre-migration-v1-*.db"))
        self.assertEqual(len(backups), 1)
        backup_conn = sqlite3.connect(str(backups[0]))
        try:
            self.assertEqual(
                backup_conn.execute("SELECT value FROM meta WHERE key = 'schema_version'").fetchone()[0],
                "1",
            )
            self.assertEqual(backup_conn.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        finally:
            backup_conn.close()

        # Opening a v2 database with v1-only code is refused (forward-only).
        with self.assertRaises(SchemaError):
            Store(self.data_dir / "chess.db")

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
