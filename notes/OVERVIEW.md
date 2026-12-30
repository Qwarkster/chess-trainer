# chess-trainer (Tempo) — overview

## Status

Wave 1 is merged on `main` (2026-12-29): Wave 1A (`3dc54fc`) added the pure-Python
chess rules core, UCI engine adapter/manager, SQLite store and HTTP API; Wave 1B
(`2a6286e`) added design tokens, the accessible 2D/3D board, the Play screen and the
visual/a11y QA harness. Wave 2 (full trainer, data, remaining 3D) is next — see
`docs/PLAN.md` §6.2. The Stockfish binary is installed per host and never committed.

## Stack

- **Backend:** Python 3.12 standard library only (host: python3 3.12.3, sqlite 3.45.1;
  no pip/pytest). `server/chess/` is pure rules logic with no I/O; `server/engine/`
  owns the UCI subprocess adapter (fixed argv, no shell) and engine pools;
  `server/http/` holds the router, Host/Origin security and static serving;
  `server/store/` holds SQLite WAL persistence and forward-only migrations.
- **Frontend:** plain HTML/CSS/ES modules in `web/`, no build step. Vendored libraries:
  chess.js 1.4.0 (BSD-2-Clause), three.js 0.188.0 + GLTFLoader/utils (MIT), OFL fonts in
  `web/fonts/`.
- **Engine:** separate Stockfish 19 UCI process, not linked into the app.
- **Persistence:** SQLite WAL in `CHESS_DATA_DIR` (schema v1).
- **Service:** systemd `--user` unit on the home host, bound to the LAN address.

## Commands

```bash
# Tests (local merge gate; no install step)
python3 -m unittest discover -s tests -v      # Python suite (118 tests at Wave 1 closeout)
node --test web/test/*.test.mjs               # web model/assets contracts (29 tests at Wave 1 closeout)

# Run and probe the server
python3 -m server.app --port 8791             # defaults to 127.0.0.1; see flags/env below
curl -fsS http://127.0.0.1:8791/healthz
python3 -m server.app --host 192.168.100.204 --port 8791    # LAN bind

# Visual/a11y QA harness (Play screen; pinned playwright-core + cached Chromium)
env -u DISPLAY node scripts/visual/run_qa.mjs --out scripts/visual/out

# Engine and host readiness
tools/install-stockfish.sh                    # pinned Stockfish 19 -> vendor/stockfish/ (gitignored)
tools/smoke-engine.sh                         # real UCI handshake/search; exits 0 with SKIP if absent
tools/probe-env.sh                            # python/node/Chromium/port/state/engine/linger probe

# Backup, restore and LAN smoke (day-2: docs/RUNBOOK.md, docs/DEPLOY.md)
tools/backup.sh --dry-run
tools/restore-drill.sh --backup-dir "$HOME/.local/share/chess-trainer/backups" --port 8792
tools/lan-smoke.sh --host 192.168.100.204 --port 8791
```

`run_qa.mjs` starts the local server on a free loopback port, installs pinned
`playwright-core` 1.49.1 under `scripts/visual/node_modules` (gitignored) on first use,
uses cached `~/.cache/ms-playwright/chromium_headless_shell-1148`, runs vendored
axe-core, and fails on any state/functional error, axe serious/critical violation,
console/page error, remote request or `--strict-baseline` drift. It writes
`report.json`, screenshots and `baseline.json` under `--out` (default
`scripts/visual/out`). Unset `DISPLAY` when running headless.

HTTP routes: `GET /healthz`; `POST /api/engine/play`; `POST /api/engine/analyze`;
`GET /api/engine/analyze/{id}/events`; `POST /api/engine/cancel`;
`POST /api/games/import`; `GET /api/games`; `GET /api/games/{id}`;
`GET /api/openings/lookup` (Wave 1 stub: `matched:false`, `source:"chess-openings-cc0"`).

### Environment and flags

| Name | Default | Purpose |
|---|---|---|
| `CHESS_HOST` / `--host` | `127.0.0.1` | Bind address (LAN: `192.168.100.204`) |
| `CHESS_PORT` / `--port` | `8791` | Listen port |
| `CHESS_DATA_DIR` / `--data-dir` | `~/.local/share/chess-trainer` | Runtime data dir (SQLite, backups, logs) |
| `CHESS_ENGINE_PATH` / `--engine-path` | `vendor/stockfish/stockfish` | Stockfish binary |
| `CHESS_ENGINE_THREADS` | `2` (1..2) | Engine `Threads` option |
| `CHESS_ENGINE_HASH_MB` | `128` (1..256) | Engine `Hash` option, MiB |
| `CHESS_ALLOWED_HOSTS` | `localhost,127.0.0.1,::1,192.168.100.204` | Host/Origin allowlist |
| `LICHESS_TOKEN` | unset | Optional future Lichess OAuth (commented in `.env.example`) |

`.env.example` documents the local variables; the systemd unit reads an optional
`~/.config/chess-trainer/env` (mode 600) on the host.

## Layout

```text
server/app.py                  # HTTP handler, routes, ServerState, CLI
server/chess/                  # pure rules: board, attacks, san, pgn, perft, types
server/engine/                 # UCI adapter + play/analysis engine pools
server/http/                   # router, Host/Origin security, static, errors
server/store/                  # SQLite WAL store + forward-only migrations
web/index.html, styles/        # shell + design tokens (tokens.css, main.css)
web/app/                       # SPA modules (main, shell, play, board2d/3d, api, ui, ...)
web/assets/                    # original art, 3D GLBs, icons, manifest.json
web/fonts/, web/vendor/        # OFL fonts; vendored chess.js, three.js
web/data/                      # UI config data (tokens, board themes, keyboard map)
web/test/                      # node --test contracts
scripts/visual/                # visual/a11y harness, baseline, vendored axe-core
tests/, tests/fixtures/uci/    # Python unittest suite and fake UCI engine fixtures
tools/                         # install-stockfish, smoke-engine, probe-env, backup, restore, lan-smoke
deploy/systemd/                # chess-trainer + backup service/timer units
docs/                          # PLAN.md (authoritative), DEPLOY.md, RUNBOOK.md
data/                          # committed CC0 subsets (currently .gitkeep only; Wave 2)
notes/                         # INTAKE, OVERVIEW, DATA, ART, README index
```

There is no `.github/workflows/`.

## Data and persistence

- Runtime state lives in `CHESS_DATA_DIR` (default `~/.local/share/chess-trainer` on the
  host): `chess.db` in SQLite WAL mode with `schema_version` 1 and tables `user_profile`,
  `settings`, `games`, `game_moves`, `analysis_cache`, `api_cache` (game PGN stored
  zlib-compressed as `pgn_z`). The unit keeps logs and backups under the same directory.
- Migrations are forward-only; before applying a newer migration the store writes a
  `VACUUM INTO` snapshot to `<data_dir>/backups/pre-migration-v{N}-{timestamp}.db`.
- Committed `data/` is for CC0 data subsets (empty at Wave 1); `data/openings/` presence
  is surfaced as `/healthz` `data.openings`. Runtime `*.db*` and logs are gitignored.
- Sources, licences and import rules are tracked in `notes/DATA.md`.

## Backups

- `tools/backup.sh`: `PRAGMA wal_checkpoint(TRUNCATE)` -> `VACUUM INTO`
  `backups/chess-YYYY-MM-DD.db` -> `PRAGMA integrity_check` -> retention (7 daily,
  4 weekly, 3 monthly union) -> mandatory verified second copy to
  `~/backups/chess-trainer/` (sha256 + integrity check).
- Timer: `chess-trainer-backup.timer` runs daily at 03:40 host time
  (`Persistent=true`, randomized 10 min); logs append to `logs/backup.log`.
- Restore: `tools/restore-drill.sh --backup-dir ... --port 8792` restores the newest
  snapshot into a scratch data dir, starts the server on an alternate port and probes
  `/healthz` (+ `/api/games`, `/api/openings/lookup` when implemented).
- Manual run, overrides, restore drill record and real-restore steps: `docs/RUNBOOK.md`.

## Engine install

- `tools/install-stockfish.sh` installs pinned Stockfish 19 (`sf_19`, Linux x86-64
  universal) from the official release; archive sha256
  `9defc0d4e55d49c65a6d042f3e571a39fcea499ade6dbe741b53b8c65e03611f`, binary sha256
  `0f83d24cc46d2c66c60f16001af5444873bc112b7d028594513426894c12da19`. It installs
  `vendor/stockfish/{stockfish,Copying.txt,AUTHORS,PROVENANCE.txt}` (gitignored, mode
  0755 for the binary) and proves `uci`/`isready` (`uciok`/`readyok`). Flags:
  `--archive`, `--dest`, `--force`, `--dry-run`; re-running is idempotent.
- `CHESS_ENGINE_PATH` overrides the binary path; `tools/smoke-engine.sh` runs a real
  play + analysis handshake/search and verifies no orphan process; `tools/probe-env.sh`
  checks the pinned binary sha256 plus python/node/Chromium/port/state/linger.
- The engine runs as a separate GPL-3.0-or-later UCI process; source pointer, version
  and hashes are in `NOTICE`. Engine pools (`play`, `analysis`) are FIFO with bounded
  queues; `/healthz` reports `engine.ok`, `available`, `binary`, `error` and pools.
- The binary is not committed; run `tools/install-stockfish.sh` on each host/release.

## LAN deployment and boundary

- `deploy/systemd/chess-trainer.service` runs from the release dir
  `~/projects/chess-trainer-release/current` (symlink-swap rollback), bound to
  `192.168.100.204:8791`; `docs/DEPLOY.md` has the install/release/rollback steps and
  `docs/RUNBOOK.md` has day-2 operations.
- LAN-only and unauthenticated: no accounts in v1, no port-forward/tunnel/public
  endpoint; any device on `192.168.100.0/24` can use the trainer. Request-layer
  controls: Host and Origin allowlist (`CHESS_ALLOWED_HOSTS`), cross-site checks, JSON
  body limit 1 MiB, PGN upload limit 10 MiB.

## CI and policy

- No GitHub Actions (org ban): no `.github/workflows/`;
  `actions/permissions.enabled=false`; `require_ci=false`. Local test evidence in PR
  bodies is the merge gate, and only `pm` merges.
- Licence: app GPL-3.0-or-later (`LICENSE`); third-party components, data and art in
  `NOTICE` and `notes/ART.md` / `notes/DATA.md`.

## Secrets

None committed. `.env` and `*.pem` are gitignored; `.env.example` documents variable
names only. Real values live in the org's `copilot.env` or the host environment (and
the optional mode-600 `~/.config/chess-trainer/env` read by the systemd unit). Writers
are denied `write(copilot.env)`.

## Wave 1 limits and follow-ups

- Only the Play screen is implemented (`web/app/play.js`); other routes are
  placeholders. The opening lookup is a stub, `data/` has no committed CC0 subsets yet,
  and `web/app/engine-mock.js` backs the `mock=1` QA mode when no engine is present.
- Final host enablement, a live backup-timer run, a restore drill against real data and
  the registry port entry are Wave 3 T3.3 operator steps (`docs/DEPLOY.md`,
  `docs/RUNBOOK.md`). No accounts, PWA or off-LAN access in v1.
