"""SQLite WAL store for Tempo (schema v3, forward-only migrations)."""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import threading
import uuid
import zlib
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

from server.chess.pgn import ParsedGame, game_sha256

from .errors import GameAlreadyExists, StoreError
from .migrations import (
    MIGRATIONS,
    SchemaError,
    current_version,
    latest_version,
    pending_migrations,
    run_migrations,
)
from .wave2 import Wave2Mixin

DEFAULT_DB_NAME = "chess.db"
VALID_SOURCES = ("engine", "upload", "lichess", "chesscom")
MAX_SOURCE_URL = 2048


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def default_data_dir() -> Path:
    override = os.environ.get("CHESS_DATA_DIR")
    if override:
        return Path(override).expanduser()
    return Path.home() / ".local" / "share" / "chess-trainer"


class Store(Wave2Mixin):
    """Thread-safe SQLite store with WAL, foreign keys and schema migrations."""

    def __init__(self, db_path: str | os.PathLike[str], *, migrations=None) -> None:
        self.db_path = Path(db_path)
        self._migrations = MIGRATIONS if migrations is None else list(migrations)
        self._lock = threading.RLock()
        self.last_migration_backup: Path | None = None
        self.last_migration_backup_sha256: str | None = None
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(
            str(self.db_path),
            check_same_thread=False,
            timeout=10.0,
            isolation_level=None,
        )
        self._conn.row_factory = sqlite3.Row
        try:
            self._configure()
            self._migrate()
        except Exception:
            self._conn.close()
            raise

    # ------------------------------------------------------------ internals
    def _configure(self) -> None:
        with self._lock:
            self._conn.execute("PRAGMA busy_timeout = 5000")
            self._conn.execute("PRAGMA journal_mode = WAL")
            self._conn.execute("PRAGMA foreign_keys = ON")
            self._conn.execute("PRAGMA synchronous = NORMAL")

    def _has_table(self, name: str) -> bool:
        row = self._conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (name,)
        ).fetchone()
        return row is not None

    @staticmethod
    def _sha256_file(path: Path) -> str:
        digest = hashlib.sha256()
        with path.open("rb") as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(chunk)
        return digest.hexdigest()

    def _migrate(self) -> None:
        with self._lock:
            current = current_version(self._conn)
            latest = latest_version(self._migrations)
            if current > latest:
                raise SchemaError(
                    f"database schema_version {current} is newer than supported {latest}"
                )
            pending = pending_migrations(self._conn, self._migrations)
            backup_path = None
            backup_sha = None
            if pending and current > 0 and self.db_path.exists() and self.db_path.stat().st_size > 0:
                backup_path = self._backup_before_migration(current)
                backup_sha = self.last_migration_backup_sha256
            result = run_migrations(self._conn, self._migrations)
            if pending and self._has_table("maintenance_runs"):
                self._record_maintenance(
                    "migration",
                    {
                        "from_version": current,
                        "to_version": result,
                        "applied_versions": [version for version, _desc, _sql in pending],
                        "backup": backup_path.name if backup_path is not None else None,
                        "backup_sha256": backup_sha,
                    },
                )

    def _backup_before_migration(self, current: int) -> Path:
        backup_dir = self.db_path.parent / "backups"
        backup_dir.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        target = backup_dir / f"pre-migration-v{current}-{stamp}.db"
        escaped = str(target).replace("'", "''")
        self._conn.execute(f"VACUUM INTO '{escaped}'")
        self._verify_migration_backup(target)
        sha = self._sha256_file(target)
        sidecar = target.with_name(target.name + ".sha256")
        sidecar.write_text(f"{sha}  {target.name}\n", encoding="utf-8")
        self.last_migration_backup = target
        self.last_migration_backup_sha256 = sha
        return target

    @staticmethod
    def _verify_migration_backup(target: Path) -> None:
        backup = sqlite3.connect(f"file:{target}?mode=ro", uri=True, timeout=30.0)
        try:
            rows = backup.execute("PRAGMA integrity_check").fetchall()
        except sqlite3.Error as exc:
            raise SchemaError(f"pre-migration backup failed integrity_check: {exc}") from exc
        finally:
            backup.close()
        if rows != [("ok",)]:
            raise SchemaError(f"pre-migration backup failed integrity_check: {rows!r}")

    @contextmanager
    def _write(self):
        with self._lock:
            self._conn.execute("BEGIN IMMEDIATE")
            try:
                yield self._conn
            except BaseException:
                if self._conn.in_transaction:
                    self._conn.execute("ROLLBACK")
                raise
            else:
                self._conn.execute("COMMIT")

    @property
    def connection(self) -> sqlite3.Connection:
        return self._conn

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    # --------------------------------------------------------------- health
    def health(self) -> dict:
        with self._lock:
            try:
                row = self._conn.execute(
                    "SELECT value FROM meta WHERE key = 'schema_version'"
                ).fetchone()
                journal = self._conn.execute("PRAGMA journal_mode").fetchone()[0]
                foreign_keys = self._conn.execute("PRAGMA foreign_keys").fetchone()[0]
                self._conn.execute("SELECT 1").fetchone()
                return {
                    "ok": True,
                    "schema_version": int(row[0]) if row else None,
                    "journal_mode": str(journal),
                    "foreign_keys": bool(foreign_keys),
                    "path": str(self.db_path),
                }
            except sqlite3.Error as exc:
                return {"ok": False, "error": str(exc), "path": str(self.db_path)}

    def schema_version(self) -> int:
        with self._lock:
            return current_version(self._conn)

    # ------------------------------------------------------- maintenance log
    def _record_maintenance(self, kind: str, detail: dict, occurred_at: str | None = None) -> None:
        if kind not in ("migration", "backup", "restore", "export"):
            raise StoreError(f"invalid maintenance kind: {kind!r}")
        now = occurred_at or utc_now()
        with self._write() as conn:
            conn.execute(
                "INSERT INTO maintenance_runs (kind, detail_json, occurred_at) VALUES (?, ?, ?)",
                (kind, json.dumps(detail or {}, ensure_ascii=False, separators=(",", ":")), now),
            )

    def record_maintenance(self, kind: str, detail: dict | None = None, occurred_at: str | None = None) -> None:
        with self._lock:
            self._record_maintenance(kind, detail or {}, occurred_at=occurred_at)

    def maintenance_history(self, *, kind: str | None = None, limit: int = 50) -> list[dict]:
        if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1 or limit > 500:
            raise StoreError("limit must be an integer in 1..500")
        with self._lock:
            if not self._has_table("maintenance_runs"):
                return []
            if kind is None:
                rows = self._conn.execute(
                    "SELECT id, kind, detail_json, occurred_at FROM maintenance_runs "
                    "ORDER BY occurred_at DESC, id DESC LIMIT ?",
                    (limit,),
                ).fetchall()
            else:
                rows = self._conn.execute(
                    "SELECT id, kind, detail_json, occurred_at FROM maintenance_runs "
                    "WHERE kind = ? ORDER BY occurred_at DESC, id DESC LIMIT ?",
                    (kind, limit),
                ).fetchall()
        out = []
        for row in rows:
            try:
                detail = json.loads(row["detail_json"] or "{}")
            except (TypeError, ValueError):
                detail = {}
            out.append(
                {
                    "id": row["id"],
                    "kind": row["kind"],
                    "detail": detail,
                    "occurred_at": row["occurred_at"],
                }
            )
        return out

    def migration_history(self, *, limit: int = 50) -> list[dict]:
        return self.maintenance_history(kind="migration", limit=limit)

    # ---------------------------------------------------------------- games
    def _game_row(self, row: sqlite3.Row) -> dict:
        return {
            "id": row["id"],
            "sha256": row["sha256"],
            "source": row["source"],
            "source_url": row["source_url"],
            "white": row["white"],
            "black": row["black"],
            "result": row["result"],
            "played_at": row["played_at"],
            "time_control": row["time_control"],
            "opening_eco": row["opening_eco"],
            "opening_name": row["opening_name"],
            "final_fen": row["final_fen"],
            "analyzed": bool(row["analyzed"]),
            "created_at": row["created_at"],
        }

    def import_game(
        self,
        game: ParsedGame,
        *,
        source: str = "upload",
        source_url: str | None = None,
        opening_eco: str | None = None,
        opening_name: str | None = None,
    ) -> dict:
        """Store a parsed game; duplicate sha256 returns the existing row."""
        if not isinstance(game, ParsedGame):
            raise StoreError("import_game expects a ParsedGame")
        if source not in VALID_SOURCES:
            raise StoreError(f"invalid game source: {source!r}")
        if source_url is not None:
            if not isinstance(source_url, str) or len(source_url) > MAX_SOURCE_URL:
                raise StoreError("source_url must be a string up to 2048 chars")
        sha = game_sha256(game)
        with self._lock:
            existing = self._conn.execute("SELECT * FROM games WHERE sha256 = ?", (sha,)).fetchone()
            if existing is not None:
                result = self._game_row(existing)
                result["duplicate"] = True
                return result
            game_id = uuid.uuid4().hex
            now = utc_now()
            pgn_z = zlib.compress(game.raw_pgn.encode("utf-8"), 9)
            headers_json = json.dumps(game.headers, sort_keys=True, ensure_ascii=False)
            headers = game.headers
            eco = opening_eco or headers.get("ECO")
            opening = opening_name or headers.get("Opening")
            try:
                with self._write() as conn:
                    conn.execute(
                        """
                        INSERT INTO games (
                            id, sha256, source, source_url, white, black, result,
                            played_at, time_control, opening_eco, opening_name,
                            pgn_z, headers_json, final_fen, analyzed, created_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
                        """,
                        (
                            game_id,
                            sha,
                            source,
                            source_url,
                            headers.get("White"),
                            headers.get("Black"),
                            game.result,
                            headers.get("Date"),
                            headers.get("TimeControl"),
                            eco,
                            opening,
                            pgn_z,
                            headers_json,
                            game.final_fen,
                            now,
                        ),
                    )
                    conn.executemany(
                        """
                        INSERT INTO game_moves (
                            game_id, ply, uci, san, fen_before, fen_after
                        ) VALUES (?, ?, ?, ?, ?, ?)
                        """,
                        [
                            (game_id, m.ply, m.uci, m.san, m.fen_before, m.fen_after)
                            for m in game.moves
                        ],
                    )
            except sqlite3.IntegrityError:
                existing = self._conn.execute(
                    "SELECT * FROM games WHERE sha256 = ?", (sha,)
                ).fetchone()
                if existing is None:
                    raise
                result = self._game_row(existing)
                result["duplicate"] = True
                return result
            return {
                "id": game_id,
                "sha256": sha,
                "source": source,
                "source_url": source_url,
                "white": headers.get("White"),
                "black": headers.get("Black"),
                "result": game.result,
                "played_at": headers.get("Date"),
                "time_control": headers.get("TimeControl"),
                "opening_eco": eco,
                "opening_name": opening,
                "final_fen": game.final_fen,
                "analyzed": False,
                "created_at": now,
                "moves_count": len(game.moves),
                "duplicate": False,
            }

    def get_game(self, game_id: str) -> dict | None:
        with self._lock:
            row = self._conn.execute("SELECT * FROM games WHERE id = ?", (game_id,)).fetchone()
            if row is None:
                return None
            result = self._game_row(row)
            result["headers"] = json.loads(row["headers_json"])
            try:
                result["pgn"] = zlib.decompress(row["pgn_z"]).decode("utf-8")
            except zlib.error:
                result["pgn"] = ""
            moves = self._conn.execute(
                """
                SELECT ply, uci, san, fen_before, fen_after, clock_ms, eval_cp,
                       eval_mate, bestmove_uci, classification, cp_loss
                FROM game_moves WHERE game_id = ? ORDER BY ply ASC
                """,
                (game_id,),
            ).fetchall()
            result["moves"] = [
                {
                    "ply": m["ply"],
                    "uci": m["uci"],
                    "san": m["san"],
                    "fen_before": m["fen_before"],
                    "fen_after": m["fen_after"],
                    "clock_ms": m["clock_ms"],
                    "eval_cp": m["eval_cp"],
                    "eval_mate": m["eval_mate"],
                    "bestmove_uci": m["bestmove_uci"],
                    "classification": m["classification"],
                    "cp_loss": m["cp_loss"],
                }
                for m in moves
            ]
            result["moves_count"] = len(result["moves"])
            return result

    def list_games(
        self,
        *,
        limit: int = 50,
        offset: int = 0,
        source: str | None = None,
        result: str | None = None,
    ) -> dict:
        if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1 or limit > 200:
            raise StoreError("limit must be an integer in 1..200")
        if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
            raise StoreError("offset must be a non-negative integer")
        clauses = []
        args: list = []
        if source:
            clauses.append("source = ?")
            args.append(source)
        if result:
            clauses.append("result = ?")
            args.append(result)
        where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
        with self._lock:
            total = self._conn.execute(
                f"SELECT COUNT(*) AS c FROM games{where}", tuple(args)
            ).fetchone()["c"]
            rows = self._conn.execute(
                f"""
                SELECT g.*, (SELECT COUNT(*) FROM game_moves m WHERE m.game_id = g.id) AS moves_count
                FROM games g{where}
                ORDER BY g.created_at DESC, g.id DESC
                LIMIT ? OFFSET ?
                """,
                tuple(args) + (limit, offset),
            ).fetchall()
            games = []
            for row in rows:
                item = self._game_row(row)
                item["moves_count"] = row["moves_count"]
                games.append(item)
            return {"games": games, "total": total, "limit": limit, "offset": offset}

    def delete_game(self, game_id: str) -> bool:
        with self._write() as conn:
            cur = conn.execute("DELETE FROM games WHERE id = ?", (game_id,))
            return cur.rowcount > 0

    # ------------------------------------------------------------- settings
    def set_setting(self, key: str, value) -> None:
        if not isinstance(key, str) or not key or len(key) > 128:
            raise StoreError("setting key must be a non-empty string up to 128 chars")
        payload = json.dumps(value, ensure_ascii=False)
        with self._write() as conn:
            conn.execute(
                """
                INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json,
                                               updated_at = excluded.updated_at
                """,
                (key, payload, utc_now()),
            )

    def get_setting(self, key: str, default=None):
        with self._lock:
            row = self._conn.execute(
                "SELECT value_json FROM settings WHERE key = ?", (key,)
            ).fetchone()
            if row is None:
                return default
            return json.loads(row["value_json"])

    def all_settings(self) -> dict:
        with self._lock:
            rows = self._conn.execute("SELECT key, value_json FROM settings").fetchall()
            return {row["key"]: json.loads(row["value_json"]) for row in rows}

    def get_profile(self) -> dict:
        with self._lock:
            row = self._conn.execute("SELECT * FROM user_profile WHERE id = 1").fetchone()
            if row is None:
                return {"id": 1, "display_name": None, "puzzle_rating": None,
                        "engine_tier": None, "settings": {}, "created_at": None}
            return {
                "id": row["id"],
                "display_name": row["display_name"],
                "puzzle_rating": row["puzzle_rating"],
                "engine_tier": row["engine_tier"],
                "settings": json.loads(row["settings_json"] or "{}"),
                "created_at": row["created_at"],
            }

    # --------------------------------------------------------------- caches
    def get_analysis_cache(self, fen_key: str, depth: int, multipv: int) -> dict | None:
        with self._lock:
            row = self._conn.execute(
                """
                SELECT payload_json, engine_version, created_at FROM analysis_cache
                WHERE fen_key = ? AND depth = ? AND multipv = ?
                """,
                (fen_key, depth, multipv),
            ).fetchone()
            if row is None:
                return None
            return {
                "payload": json.loads(row["payload_json"]),
                "engine_version": row["engine_version"],
                "created_at": row["created_at"],
            }

    def put_analysis_cache(
        self,
        fen_key: str,
        depth: int,
        multipv: int,
        payload,
        engine_version: str | None = None,
    ) -> None:
        with self._write() as conn:
            conn.execute(
                """
                INSERT INTO analysis_cache (
                    fen_key, depth, multipv, payload_json, engine_version, created_at
                ) VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(fen_key, depth, multipv) DO UPDATE SET
                    payload_json = excluded.payload_json,
                    engine_version = excluded.engine_version,
                    created_at = excluded.created_at
                """,
                (
                    fen_key,
                    depth,
                    multipv,
                    json.dumps(payload, ensure_ascii=False),
                    engine_version,
                    utc_now(),
                ),
            )

    def get_api_cache(self, cache_key: str) -> dict | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM api_cache WHERE cache_key = ?", (cache_key,)
            ).fetchone()
            if row is None:
                return None
            return {
                "cache_key": row["cache_key"],
                "source": row["source"],
                "payload": json.loads(row["payload_json"]),
                "fetched_at": row["fetched_at"],
                "expires_at": row["expires_at"],
            }

    def put_api_cache(
        self, cache_key: str, source: str, payload, fetched_at: str, expires_at: str
    ) -> None:
        with self._write() as conn:
            conn.execute(
                """
                INSERT INTO api_cache (cache_key, source, payload_json, fetched_at, expires_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(cache_key) DO UPDATE SET
                    source = excluded.source,
                    payload_json = excluded.payload_json,
                    fetched_at = excluded.fetched_at,
                    expires_at = excluded.expires_at
                """,
                (cache_key, source, json.dumps(payload, ensure_ascii=False), fetched_at, expires_at),
            )


def open_store(data_dir: str | os.PathLike[str] | None = None, db_name: str = DEFAULT_DB_NAME) -> Store:
    root = Path(data_dir).expanduser() if data_dir else default_data_dir()
    return Store(root / db_name)
