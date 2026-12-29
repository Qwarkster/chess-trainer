# chess-trainer (Tempo) — overview (first survey)

## Status

Bootstrap commit on `main` (2026-12-29): minimal stdlib HTTP server, static shell,
smoke tests, plan copy, notices. No engine, database, rules package or UI features yet;
the registry entry in `Qwarkster/agents` is the pending single-entry PR.

## Stack and commands

- Python 3.12 stdlib only (host has python3 3.12.3, sqlite 3.45.1; no pip/pytest on
  PATH). Zero install step for tests.
- Local gate: `python3 -m unittest discover -s tests -v` — runs in a fresh checkout.
- Run: `python3 -m server.app --port 8791` (defaults to 127.0.0.1; set `CHESS_HOST` /
  `CHESS_PORT` for LAN binding, e.g. `192.168.100.204:8791`).
- `/healthz` returns `{"status":"ok","version":"0.1.0","db":"ready|missing"}`.

## Layout

`server/` (app.py; later `chess/` rules and `engine/` UCI manager), `web/` (index.html,
styles/, app/, assets/), `tests/` (unittest), `data/` (committed CC0 subsets; runtime
DBs gitignored), `docs/PLAN.md`, `notes/`.

## CI

No GitHub Actions (org ban): no `.github/workflows/`, `actions/permissions.enabled=false`,
`require_ci=false`. Local test evidence in the PR body is the merge gate.

## Data and backups

- Runtime state: SQLite WAL under `CHESS_DATA_DIR` (default `~/.local/share/chess-trainer/`
  on the host); databases and logs are gitignored.
- Backup design (plan §2.4/§2.6): daily `VACUUM INTO` snapshot, `integrity_check`,
  off-host/second-location copy and a documented restore drill — delivered by `ops` in
  Wave 3.

## Engine

Stockfish 19 native UCI sidecar is installed by `ops` via `tools/install-stockfish.sh`
into `vendor/stockfish/` (gitignored binary, pinned sha256, GPL source pointer in
`NOTICE`). Not installed at bootstrap; the host currently has no `stockfish` on PATH.

## Secrets

None committed. Variables are documented in `.env.example`; real values live in the
org's `copilot.env` or the host environment.
