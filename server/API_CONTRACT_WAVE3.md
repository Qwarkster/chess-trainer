# Tempo Wave 3 API contract (schema v3, hardening + offline/exports)

Contract version: `tempo.api.wave3.v1`. Builds on `server/API_CONTRACT_WAVE2.md`:
same `{error:{code,message,details?}}` envelope, Host/Origin/`Sec-Fetch-Site`
allowlist, JSON `Content-Type` requirement and body limits (1 MiB JSON, 10 MiB
for `/api/games/import` and `/api/toolbox/pgn`). No GitHub Actions, stdlib only.

## Schema v3 (forward-only from v1 and v2)

`server/store/migrations.py` adds migration `3`:

- `maintenance_runs(id, kind, detail_json, occurred_at)` with
  `kind IN ('migration','backup','restore','export')` and index
  `(kind, occurred_at DESC)`.
- Indexes: `games(played_at DESC)`, `games(analyzed)`, `api_cache(expires_at)`,
  `progress_events(kind, occurred_at DESC)`.

Before any forward migration of an existing database, `Store._migrate()` writes
`backups/pre-migration-v<old>-<UTCstamp>.db` via `VACUUM INTO`, verifies
`PRAGMA integrity_check`, writes a `.sha256` sidecar, then applies pending
migrations and records a `migration` maintenance row with
`{from_version, to_version, applied_versions, backup, backup_sha256}`. Opening a
database newer than the code raises `SchemaError`. `GET /api/toolbox/info`
reports `data.schema_version`, `data.schema_version_supported`, and
`data.backups.migration_history` plus backup `sha256` when a sidecar exists.

## Exports (offline, bounded)

| Method/path | Query/body | Response |
|---|---|---|
| `GET /api/export/games?format=pgn\|json&source=&result=&limit=1..500&offset=` | default `pgn`, `limit=100` | `pgn`: `application/x-chess-pgn` annotated multi-game PGN (comments/NAGs/variations preserved, round-trips through `/api/games/import`); `json`: `application/json` `{schema:"tempo.games.v1", app_version, exported_at, total, limit, offset, count, games:[{id,sha256,source,source_url,white,black,result,played_at,time_control,opening,analyzed,created_at,final_fen,headers,moves,annotations,pgn}]}`; both `Content-Disposition: attachment; filename="tempo-games-<date>.(pgn\|json)"` |
| `GET /api/export/games.pgn` / `GET /api/export/games.json` | aliases for `format=pgn\|json` | as above |
| `GET /api/progress/export?format=json\|csv\|pdf` | same tz/weekly query as `/api/progress` | `json`: `{schema:"tempo.progress.v1", exported_at, data}`; `csv`: 84-day header `date,activity_count,puzzle_attempts,puzzle_solved,opening_reviews,games`; `pdf`: `application/pdf` attachment `tempo-progress-<date>.pdf`, `X-Report-Generator: builtin\|report_pdf` |
| `GET /api/export/progress?format=json\|csv\|pdf`, `GET /api/export/progress.pdf`, `GET /api/progress/report.pdf` | aliases | as above |
| `GET /api/games/{id}/pgn?format=pgn\|json` | unchanged Wave 2 | annotated single-game PGN or `{game_id,pgn}` |

PDF progress reports are rendered offline. When `CHESS_REPORT_PDF_PATH` (or the
default creators checkout path) points at `report_pdf/generate.py` and
`wordcraft-cli`/`pdfcraft-cli` are on `PATH`, that recipe renders a
`report_pdf`-compatible JSON spec (built by `build_progress_report_spec`);
otherwise a built-in stdlib PDF writer produces a valid deterministic report.
Invalid formats/limits return `400 invalid_request`.

## Offline mode

`CHESS_OFFLINE=1` (or `make_server(..., offline=True)`) stops outbound proxy
network calls:

- Fresh API cache entries are served as before; expired cache entries are
  returned as `stale:true` with `error:{code:"offline"}` and `fromCache:true`.
- `/api/explorer` returns HTTP 200 with `available:false, reason:"offline",
  error:{code:"offline", ...}`.
- `/api/tablebase` returns `reason:"offline"` and still falls back to the local
  Stockfish engine when available (`source:"engine", fallback:"engine"`).
- `/api/games/import/lichess` and `/api/games/import/chesscom` return
  `503 {error:{code:"offline", message:...}}` and record a failed import job.

## Engine resource caps, pools and lifecycle

- Pool queue sizes are validated to `1..64` (`play_queue`, `analysis_queue`);
  full queues reject with `429 engine_busy` and record a `rejected` stat.
- `/healthz.engine` adds `limits:{threads_max:2, hash_mb_max:256, play_queue,
  analysis_queue, max_analysis_jobs, max_analysis_events}`, `analysis_jobs:
  {active, tracked}`, and per-pool `{max_queue, queued, busy, worker_alive,
  engine:{alive, pid, process_group, restarts, ...}, stats:{submitted,
  completed, failed, cancelled, rejected, avg_ms, last_ms}}`.
- Engines spawn with fixed argv/no shell as session leaders (`start_new_session`
  on POSIX); SIGTERM/SIGKILL on timeout, quit and pool close target the engine
  process group, `atexit` quits any live engine, `EngineManager.close()` is
  idempotent and reaps the worker/engine, and `server.app.main()` converts
  SIGTERM/SIGINT into graceful shutdown. No orphan engine processes remain.
- Per-analysis event buffers are bounded (`MAX_ANALYSIS_EVENTS=8192`) with the
  terminal `bestmove`/`error` event preserved and dropped count tracked.

## Error states and hardening

- HTTP handler socket timeout is 30 s and maps timeouts to
  `408 request_timeout` with `Connection: close`.
- Responses carry `X-Content-Type-Options: nosniff`, `Referrer-Policy:
  no-referrer`, `X-Frame-Options: DENY`.
- Invalid `Origin` ports (e.g. `:99999`) are rejected as `403 forbidden_origin`
  instead of raising; chunked bodies, invalid/negative `Content-Length`, control
  characters in paths, encoded traversal variants and oversized `Content-Length`
  are rejected with typed envelopes.
- `tools/lan-smoke.sh` validates `/healthz` status, DB readiness, schema
  `>= --min-schema` (default 3), engine `ok` (or warns with
  `--allow-no-engine`), pool worker/process liveness, explicit bind address, and
  with `--deep` probes `/api/toolbox/info` (schema/wal/backups/migration
  history), `/api/games`, `/api/export/games` and `/api/progress/export`.
- `tools/backup.sh` records/verifies the snapshot `meta.schema_version`;
  `tools/restore-drill.sh` requires the restored server to reach the latest
  schema and verifies the pre-migration backup created during restore when the
  snapshot is older than the code.
