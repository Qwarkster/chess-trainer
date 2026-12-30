"""Forward-only SQLite schema migrations (schema v1, v2, v3)."""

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

MIGRATION_2_SQL = """
CREATE TABLE game_annotations (
  game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  ply INTEGER NOT NULL CHECK (ply >= 0 AND ply <= 2000),
  comment TEXT,
  nags_json TEXT NOT NULL DEFAULT '[]',
  variations_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (game_id, ply)
);

CREATE TABLE analysis_jobs (
  id TEXT PRIMARY KEY,
  game_id TEXT REFERENCES games(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  params_json TEXT NOT NULL DEFAULT '{}',
  progress_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE puzzle_stats (
  puzzle_id TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  solved INTEGER NOT NULL DEFAULT 0,
  last_seen_at TEXT,
  next_due_at TEXT,
  rating_state_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE puzzle_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  puzzle_id TEXT NOT NULL,
  solved INTEGER NOT NULL CHECK (solved IN (0, 1)),
  hints_used INTEGER NOT NULL DEFAULT 0 CHECK (hints_used >= 0),
  time_ms INTEGER CHECK (time_ms IS NULL OR time_ms >= 0),
  played_json TEXT NOT NULL DEFAULT '[]',
  rating_before REAL,
  rating_after REAL,
  created_at TEXT NOT NULL
);

CREATE TABLE repertoire (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  color TEXT NOT NULL CHECK (color IN ('white', 'black')),
  eco TEXT,
  name TEXT NOT NULL,
  moves_uci TEXT NOT NULL,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE repertoire_cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repertoire_id INTEGER NOT NULL REFERENCES repertoire(id) ON DELETE CASCADE,
  ply_index INTEGER NOT NULL CHECK (ply_index >= 1),
  fen TEXT NOT NULL,
  expected_uci TEXT NOT NULL,
  expected_san TEXT,
  interval_min INTEGER NOT NULL DEFAULT 0 CHECK (interval_min >= 0),
  ease REAL NOT NULL DEFAULT 2.5,
  due_at TEXT NOT NULL,
  reviews INTEGER NOT NULL DEFAULT 0 CHECK (reviews >= 0),
  lapses INTEGER NOT NULL DEFAULT 0 CHECK (lapses >= 0),
  last_grade TEXT CHECK (last_grade IS NULL OR last_grade IN ('again', 'hard', 'good', 'easy')),
  created_at TEXT NOT NULL,
  UNIQUE (repertoire_id, ply_index)
);

CREATE TABLE repertoire_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id INTEGER NOT NULL REFERENCES repertoire_cards(id) ON DELETE CASCADE,
  grade TEXT NOT NULL CHECK (grade IN ('again', 'hard', 'good', 'easy')),
  interval_min INTEGER NOT NULL CHECK (interval_min >= 0),
  created_at TEXT NOT NULL
);

CREATE TABLE progress_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  occurred_at TEXT NOT NULL
);

CREATE TABLE import_jobs (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE position_notes (
  fen_key TEXT PRIMARY KEY,
  note TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_analysis_jobs_game ON analysis_jobs (game_id, created_at DESC);
CREATE INDEX idx_puzzle_attempts_puzzle ON puzzle_attempts (puzzle_id, created_at DESC);
CREATE INDEX idx_puzzle_attempts_created ON puzzle_attempts (created_at DESC);
CREATE INDEX idx_repertoire_cards_due ON repertoire_cards (due_at);
CREATE INDEX idx_repertoire_reviews_card ON repertoire_reviews (card_id, created_at DESC);
CREATE INDEX idx_progress_events_occurred ON progress_events (occurred_at DESC);
CREATE INDEX idx_import_jobs_created ON import_jobs (created_at DESC);
"""

MIGRATION_3_SQL = """
CREATE TABLE maintenance_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('migration', 'backup', 'restore', 'export')),
  detail_json TEXT NOT NULL DEFAULT '{}',
  occurred_at TEXT NOT NULL
);

CREATE INDEX idx_maintenance_runs_kind_time ON maintenance_runs (kind, occurred_at DESC);
CREATE INDEX idx_games_played_at ON games (played_at DESC);
CREATE INDEX idx_games_analyzed ON games (analyzed);
CREATE INDEX idx_api_cache_expires ON api_cache (expires_at);
CREATE INDEX idx_progress_events_kind_occurred ON progress_events (kind, occurred_at DESC);
"""

# Ordered, forward-only list of (version, description, sql).
MIGRATIONS: list[tuple[int, str, str]] = [
    (1, "initial schema v1: profile, settings, games, moves, caches", MIGRATION_1_SQL),
    (
        2,
        "wave 2: annotations/variations, puzzles, repertoire SRS, progress events, jobs, notes",
        MIGRATION_2_SQL,
    ),
    (
        3,
        "wave 3 hardening: maintenance audit trail, export/progress/game indexes",
        MIGRATION_3_SQL,
    ),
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
