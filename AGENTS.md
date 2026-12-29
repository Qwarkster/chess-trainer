# Agent conventions — chess-trainer (Tempo)

Read this before changing anything in this repository.

## Workflow

- Never commit directly to `main`; it is protected. Branch as `agent/<agent>/<task>`,
  push, and open a pull request.
- Only the project lead (`pm`) merges, and only on local test evidence.
- Keep changes small and reviewable; one concern per pull request.
- Every PR body carries local test evidence: the exact command run, its result line,
  and any artifact paths/digests. There is no CI service (see below).

## Build and test

```bash
python3 -m unittest discover -s tests -v   # local gate; zero install step
python3 -m server.app --port 8791          # run the server on localhost
```

The host has Python 3.12 with the standard library only (no pip/pytest). Keep the
backend stdlib-only; the `web/` front end is plain HTML/CSS/ES modules with no build
step (`node --test` for web contract tests once they exist).

## No GitHub Actions

The org bans GitHub Actions. There must be no `.github/workflows/` files in this repo
and `actions/permissions` stays disabled. Local test evidence in the PR body is the
merge gate (`require_ci: false`).

## Code boundaries

- `server/chess/` — pure rules logic (movegen, FEN, SAN, PGN, perft); no I/O.
- `server/engine/` — Stockfish UCI process I/O (fixed argv, no shell, validated FEN);
  keep it separate from pure logic so rules can be tested without an engine.
- `server/app.py` and `server/` — HTTP/API and persistence (SQLite WAL under the data
  directory); every client move/FEN is re-validated server-side.
- `web/` — static SPA served by the server; `web/test/` holds `node --test` contracts.
- `data/` — committed CC0 data subsets; runtime databases live in the data directory
  (`CHESS_DATA_DIR`, default `~/.local/share/chess-trainer/` on the host), gitignored.
- `assets/` and `web/assets/` — original artwork only, with provenance recorded.

## Rules package conventions (`server/chess/`)

- Pure stdlib, zero I/O, no engine/store imports. `Board` is the single authority for
  FEN validation, legal move generation, SAN/UCI parsing, check/mate/stalemate,
  50-move, threefold repetition and insufficient material; the HTTP API and engine
  adapter both re-validate positions through it.
- FEN parsing rejects malformed ranks/pieces, missing/duplicate kings, illegal pawn
  ranks, inconsistent castling rights, invalid en-passant squares, opposite check and
  control characters; never pass unvalidated strings into UCI commands.
- Any movegen change must keep the perft suite green: startpos depth 4 (20/400/8902/
  197281), Kiwipete depth 3 (48/2039/97862), positions 3-5 depth 3-4. Run:
  `python3 -m unittest tests.test_chess_rules -v`.
- SAN/PGN tests cover round-trips, disambiguation, promotions, castling, en passant,
  comments/variations stripping and per-game error isolation:
  `python3 -m unittest tests.test_chess_san_pgn -v`.

## Engine adapter conventions (`server/engine/`)

- Spawn Stockfish with fixed argv `[binary]`, `shell=False`, minimal env and no
  user-controlled command strings; validate every FEN/move with `server.chess` before
  sending `position`, and strip/reject CR/LF in UCI values.
- UCI option whitelist only: `Skill Level` 0-20, `UCI_LimitStrength`, `UCI_Elo`
  1320-3190, `Threads` 1-2, `Hash` 1-256, `MultiPV` 1-5, `UCI_ShowWDL`,
  `Move Overhead` 0-5000. Unknown/out-of-range options raise `EngineOptionError`.
- Handshake `uci`->`uciok` timeout 10 s; `go` timeout 60 s then `stop`, SIGTERM, SIGKILL;
  crashes/`info string CRITICAL ERROR` mark the process dead and the next request
  respawns it (restart counter in `/healthz`). Pools: one play engine + one analysis
  engine, FIFO queues, reject with 429 when full.
- Unit/integration tests use `tests/fixtures/uci/fake_engine.py` (recorded-UCI
  transcripts; env switches for handshake timeout, go hang/kill, crash, cancel). No test
  requires Stockfish installed; `tools/smoke-engine.sh` runs the real-engine smoke when
  a binary is present (or prints SKIP and exits 0 when absent).

## Store and HTTP conventions (`server/store/`, `server/http/`, `server/app.py`)

- SQLite WAL under `CHESS_DATA_DIR` (default `~/.local/share/chess-trainer/`), schema
  version in `meta`, `foreign_keys=ON`, `synchronous=NORMAL`. Migrations are
  forward-only: add a new `(version, description, sql)` entry to `MIGRATIONS`, never
  edit an applied migration; pre-migration `VACUUM INTO` backup runs automatically.
- API errors use `{error:{code,message,details?}}`. Enforce Host/Origin allowlist
  (`CHESS_ALLOWED_HOSTS` overrides defaults localhost/127.0.0.1/::1/192.168.100.204),
  `Content-Type: application/json` for mutating calls, 1 MiB JSON body limit (10 MiB for
  `/api/games/import`), static path traversal guard and `X-Content-Type-Options: nosniff`.
- Every game import re-validates PGN through `server/chess`; dedupe by canonical-PGN
  sha256; malformed games report per-game errors without aborting the batch.

## Test conventions (`tests/`)

- Local gate (no CI, no install): `python3 -m unittest discover -s tests -v`.
- Tests must be hermetic: temp `CHESS_DATA_DIR` for store/API tests, fixture engine for
  engine/API tests, no network, no Stockfish binary required. Clean up engines and
  temporary directories so no orphan processes remain.
- API/security changes need integration coverage in `tests/test_api.py` (Host/Origin,
  body limits, error envelopes, engine failure/restart/timeout paths).

## Secrets

- Never commit credentials. `.env.example` documents the variables; real values live in
  the org's `copilot.env` or the host environment.
- Do not edit `copilot.env` from a run.
- The app is LAN-only: no public endpoint, no runtime CDN/script dependency.

## Original art and licences

- Artwork, pieces, boards, icons, fonts and 3D models must be original to this project
  (created with org tooling) or OFL/permissively licensed with provenance recorded.
- App licence is GPL-3.0-or-later; third-party components are recorded in `NOTICE`.

## Notes

- `notes/README.md` — index of project notes.
- `notes/INTAKE.md` — what/why/policy (written at intake).
- `notes/OVERVIEW.md` — stack, commands, layout, data/backups, secrets.
- `docs/PLAN.md` — authoritative plan (copied from the triage plan at bootstrap).
