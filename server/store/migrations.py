"""Forward-only SQLite schema migrations (schema v1)."""

from __future__ import annotations

import sqlite3

SCHEMA_VERSION_KEY = "schema_version"

MIGRATION_1_SQL = """
CREATE TABLE user_profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  display_name TEXT,
  puzzle_rating REAL,
  engine_tier TEXT,
  settings_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

INSERT INTO user_profile (id, display_name, settings_json, created_at)
VALUES (1, NULL, '{}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE games (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL CHECK (source IN ('engine', 'upload', 'lichess', 'chesscom')),
  source_url TEXT,
  white TEXT,
  black TEXT,
  result TEXT,
  played_at TEXT,
  time_control TEXT,
  opening_eco TEXT,
  opening_name TEXT,
  pgn_z BLOB NOT NULL,
  headers_json TEXT NOT NULL,
  final_fen TEXT,
  analyzed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE game_moves (
  game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  ply INTEGER NOT NULL,
  uci TEXT NOT NULL,
  san TEXT NOT NULL,
  fen_before TEXT NOT NULL,
  fen_after TEXT NOT NULL,
  clock_ms INTEGER,
  eval_cp INTEGER,
  eval_mate INTEGER,
  bestmove_uci TEXT,
  classification TEXT,
  cp_loss INTEGER,
  PRIMARY KEY (game_id, ply)
);

CREATE TABLE analysis_cache (
  fen_key TEXT NOT NULL,
  depth INTEGER NOT NULL,
  multipv INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  engine_version TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (fen_key, depth, multipv)
);

CREATE TABLE api_cache (
  cache_key TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX idx_games_created_at ON games (created_at DESC);
CREATE INDEX idx_games_source ON games (source);
CREATE INDEX idx_game_moves_game_id ON game_moves (game_id);
CREATE INDEX idx_api_cache_source ON api_cache (source);
"""

# Ordered, forward-only list of (version, description, sql).
MIGRATIONS: list[tuple[int, str, str]] = [
    (1, "initial schema v1: profile, settings, games, moves, caches", MIGRATION_1_SQL),
]


class SchemaError(RuntimeError):
    """Raised when the database schema cannot be migrated forward."""


def latest_version(migrations: list[tuple[int, str, str]] | None = None) -> int:
    selected = MIGRATIONS if migrations is None else migrations
    return max((version for version, _desc, _sql in selected), default=0)


def _meta_table_exists(connection: sqlite3.Connection) -> bool:
    row = connection.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'"
    ).fetchone()
    return row is not None


def current_version(connection: sqlite3.Connection) -> int:
    if not _meta_table_exists(connection):
        return 0
    row = connection.execute(
        "SELECT value FROM meta WHERE key = ?", (SCHEMA_VERSION_KEY,)
    ).fetchone()
    if row is None:
        return 0
    try:
        return int(row[0])
    except (TypeError, ValueError) as exc:
        raise SchemaError(f"invalid schema_version value: {row[0]!r}") from exc


def pending_migrations(
    connection: sqlite3.Connection,
    migrations: list[tuple[int, str, str]] | None = None,
) -> list[tuple[int, str, str]]:
    selected = MIGRATIONS if migrations is None else migrations
    current = current_version(connection)
    return [m for m in selected if m[0] > current]


def validate_migrations(migrations: list[tuple[int, str, str]]) -> None:
    versions = [version for version, _desc, _sql in migrations]
    if versions != sorted(versions) or len(set(versions)) != len(versions):
        raise SchemaError("migrations must have strictly increasing unique versions")
    if versions and versions[0] < 1:
        raise SchemaError("migration versions must be >= 1")


def run_migrations(
    connection: sqlite3.Connection,
    migrations: list[tuple[int, str, str]] | None = None,
) -> int:
    """Apply pending migrations in order; returns the resulting schema version.

    Forward-only: raises SchemaError if the database is newer than the code.
    """
    selected = MIGRATIONS if migrations is None else list(migrations)
    validate_migrations(selected)
    latest = latest_version(selected)

    connection.execute(
        "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
    )
    current = current_version(connection)
    if current > latest:
        raise SchemaError(
            f"database schema_version {current} is newer than supported version {latest}"
        )
    for version, description, sql in selected:
        if version <= current:
            continue
        script = (
            "BEGIN IMMEDIATE;\n"
            + sql
            + "\nINSERT INTO meta (key, value) VALUES ('schema_version', '"
            + str(int(version))
            + "') ON CONFLICT(key) DO UPDATE SET value = excluded.value;\n"
            + "COMMIT;"
        )
        try:
            connection.executescript(script)
        except sqlite3.Error:
            if connection.in_transaction:
                connection.execute("ROLLBACK")
            raise
        current = version
    return current
