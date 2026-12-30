# chess-trainer (Tempo) — overview

## Status

Waves 1–3 are merged on `main` through `0df3a23` (2026-12-30):

- **Wave 1:** 1A (`3dc54fc`) pure-Python chess rules, UCI engine adapter/manager,
  SQLite store and HTTP API; 1B (`2a6286e`) design tokens, accessible 2D/3D board,
  Play screen and visual/a11y harness; 1C (`fa53fc2`) Stockfish pin, LAN unit,
  backup and restore drill.
- **Wave 2:** T2.1 (`ccaad76`) analysis/annotations, puzzles, repertoire SRS,
  progress, proxies, toolbox and schema v2; T2.2 (`b987971`) Dashboard, Analysis,
  Puzzles, Openings, Library, Settings, Tools and About with a full visual baseline;
  T2.3 (`b745e13`) CC0 openings/puzzles data subsets and QA; #8 tablet-nav and
  small-target a11y fixes.
- **Wave 3:** T3.1 (`343bcc4`) hardening, bounded engine pools, `CHESS_OFFLINE`,
  multi-game/progress exports, schema v3 maintenance audit + pre-migration backup
  hashes, adversarial tests and the `index.json` openings-loader fix; T3.3 (`3d50ee0`)
  host deploy, backup timer, restore drill and finalized runbooks; #11 openings
  regression tests; T3.4 final independent QA (`docs/ACCESSIBILITY-AUDIT.md`).

The Stockfish binary is installed per host/release and never committed.

## Stack

- **Backend:** Python 3.12 standard library only (host: python3 3.12.3, sqlite 3.45.1;
  no pip/pytest). `server/chess/` is pure rules logic with no I/O; `server/engine/`
  owns the UCI subprocess adapter (fixed argv, no shell) and bounded play/analysis
  engine pools; `server/http/` holds the router, Host/Origin security and static
  serving; `server/store/` holds SQLite WAL persistence and forward-only migrations.
- **Frontend:** plain HTML/CSS/ES modules in `web/`, no build step; screens for
  Dashboard, Play, Analysis, Puzzles, Openings, Library, Tools, Settings and About.
  Vendored libraries: chess.js 1.4.0 (BSD-2-Clause), three.js 0.188.0 + GLTFLoader/
  utils (MIT), OFL fonts in `web/fonts/`.
- **Engine:** separate Stockfish 19 UCI process, not linked into the app.
- **Persistence:** SQLite WAL in `CHESS_DATA_DIR` (schema v3).
- **Service:** systemd `--user` unit on the home host, bound to the LAN address.

## Commands

```bash
# Tests (local merge gate; no install step)
python3 -m unittest discover -s tests -v      # Python suite: 211 tests OK at final QA head 0df3a23
node --test web/test/*.test.mjs               # web model/assets contracts: 44 pass, 0 fail

# Run and probe the server
python3 -m server.app --port 8791             # defaults to 127.0.0.1; see flags/env below
curl -fsS http://127.0.0.1:8791/healthz
CHESS_OFFLINE=1 python3 -m server.app --host 0.0.0.0 --port 8791          # LAN + loopback bind, offline proxies

# Visual/a11y QA harness (full trainer; pinned playwright-core + cached Chromium)
cd scripts/visual && env -u DISPLAY node run_qa.mjs --out <artifact-dir>

# Engine and host readiness
tools/install-stockfish.sh                    # pinned Stockfish 19 -> vendor/stockfish/ (gitignored)
tools/smoke-engine.sh                         # real UCI handshake/search; exits 0 with SKIP if absent
tools/probe-env.sh                            # python/node/Chromium/port/state/engine/linger probe

# Backup, restore and LAN smoke (day-2: docs/RUNBOOK.md, docs/DEPLOY.md)
tools/backup.sh --dry-run
tools/restore-drill.sh --backup-dir "$HOME/.local/share/chess-trainer/backups" --port 8793  # 8792 is TowerRPG on the host
tools/lan-smoke.sh --host 192.168.100.204 --port 8791 --deep   # default --min-schema 3

# Actions policy audit (org root /home/dave/projects/agents)
python3 system/tools/check_actions_policy.py  # local audit: clean, exit 0 at final QA
```

`run_qa.mjs` starts the local server on a free loopback port with a temp
`CHESS_DATA_DIR`, installs pinned `playwright-core` 1.49.1 under
`scripts/visual/node_modules` (gitignored) on first use, uses cached
`~/.cache/ms-playwright/chromium_headless_shell-1148`, runs vendored axe-core, and
fails on any state/functional error, axe serious/critical violation, console/page
error, remote request or `--strict-baseline` drift. At the final QA head it passed
**70/70 states and 16/16 functional flows** (Dashboard, Play 2D/3D/fallback, Analysis,
Puzzles, Openings, Library, Settings/forced-colors, Tools, About; desktop/mobile,
dark/light, reduced-motion, 200% text zoom) with axe 0, console/page errors 0, no
remote requests and 3D 60 fps; the non-strict baseline diff was 65 identical, 5
changed (3 SwiftShader 3D states + `dashboard-mobile-light`, `analysis-running`).
It writes `report.json`, screenshots and `baseline.json` under `--out` (default
`scripts/visual/out`). Unset `DISPLAY` when running headless. Evidence from the
T3.4 run: `agents/generalist/artifacts/chess-trainer-wave3-qa/`.

HTTP routes: `GET /healthz`; engine `/api/engine/{play,analyze,analyze/{id}/events,
cancel}`; games `/api/games`, `/api/games/{id}`, `/api/games/import`,
`/api/games/{id}/{annotations,pgn}`, Lichess/Chess.com imports and import jobs;
analysis `/api/analysis/{classify,moves,jobs}`; puzzles `/api/puzzles/*`; repertoire
`/api/repertoire/*`; progress `/api/progress*`; exports `/api/export/{games,
games.pgn,games.json,progress,progress.pdf}` and `/api/progress/report.pdf`;
openings/explorer/tablebase `/api/openings/lookup`, `/api/explorer`,
`/api/tablebase`; toolbox `/api/toolbox/{fen,pgn,info,about}`; settings/profile
`/api/settings`, `/api/profile`. Contracts: `server/API_CONTRACT_WAVE2.md` and
`server/API_CONTRACT_WAVE3.md`.

### Environment and flags

| Name | Default | Purpose |
|---|---|---|
| `CHESS_HOST` / `--host` | `127.0.0.1` | Bind address; host unit uses `0.0.0.0` so loopback, LAN IP and hostnames all answer |
| `CHESS_PORT` / `--port` | `8791` | Listen port |
| `CHESS_DATA_DIR` / `--data-dir` | `~/.local/share/chess-trainer` | Runtime data dir (SQLite, backups, logs) |
| `CHESS_ENGINE_PATH` / `--engine-path` | `vendor/stockfish/stockfish` | Stockfish binary |
| `CHESS_ENGINE_THREADS` | `2` (1..2) | Engine `Threads` option |
| `CHESS_ENGINE_HASH_MB` | `128` (1..256) | Engine `Hash` option, MiB |
| `CHESS_ALLOWED_HOSTS` | `localhost,127.0.0.1,::1,192.168.100.204` | Host/Origin allowlist; host unit adds `powerdesk.local,powerdesk` (config-driven, no code default change) |
| `CHESS_OFFLINE` | unset | `1`/`true` disables outbound proxy calls (offline mode) |
| `CHESS_OPENINGS_DIR` | `data/openings` | Opening index directory override |
| `CHESS_PUZZLES_PATH` | `data/puzzles/` | Puzzle CSV(gz) path override |
| `CHESS_REPORT_PDF_PATH` | unset | Optional offline progress-PDF recipe path |
| `LICHESS_TOKEN` | unset | Optional Lichess OAuth token (commented in `.env.example`) |

`.env.example` documents the local variables; the systemd unit reads an optional
`~/.config/chess-trainer/env` (mode 600) on the host.

## Layout

```text
server/app.py                  # HTTP handler, routes, ServerState, CLI
server/chess/                  # pure rules: board, attacks, san, pgn, perft, types
server/engine/                 # UCI adapter + bounded play/analysis engine pools
server/http/                   # router, Host/Origin security, static, errors
server/store/                  # SQLite WAL store, forward-only migrations, wave2 tables
server/{analysis,annotations,export,export_routes,openings,progress,proxy,puzzles,repertoire,wave2_routes}.py
web/index.html, styles/        # shell + design tokens (tokens.css, main.css)
web/app/                       # SPA screens and models (dashboard, play, analyze, puzzles,
                               # openings, library, settings, tools, about, boards, api)
web/assets/                    # original art, 3D GLBs, icons, manifest.json
web/fonts/, web/vendor/        # OFL fonts; vendored chess.js, three.js
web/data/                      # UI config data (tokens, board themes, keyboard map)
web/test/                      # node --test contracts (7 files, 44 tests)
scripts/visual/                # full visual/a11y harness, baseline, vendored axe-core
tests/, tests/fixtures/uci/    # Python unittest suite and fake UCI engine fixtures
tools/                         # install-stockfish, smoke-engine, probe-env, backup, restore, lan-smoke, data builders
deploy/systemd/                # chess-trainer + backup service/timer units
docs/                          # PLAN.md (authoritative), ACCESSIBILITY-AUDIT.md, DEPLOY.md, RUNBOOK.md
data/                          # committed CC0 subsets: openings/ (3,865 rows + index.json) and puzzles/ (30,000)
notes/                         # INTAKE, OVERVIEW, DATA, ART, README index
```

There is no `.github/workflows/`.

## Data and persistence

- Runtime state lives in `CHESS_DATA_DIR` (default `~/.local/share/chess-trainer` on the
  host): `chess.db` in SQLite WAL mode at **schema v3** (`meta.schema_version`).
  Tables: `user_profile`, `settings`, `games`, `game_moves`, `analysis_cache`,
  `api_cache`, `game_annotations`, `analysis_jobs`, `puzzle_stats`, `puzzle_attempts`,
  `repertoire`, `repertoire_cards`, `repertoire_reviews`, `progress_events`,
  `import_jobs`, `position_notes`, `maintenance_runs` (game PGN stored zlib-compressed
  as `pgn_z`). The unit keeps logs and backups under the same directory.
- Migrations are forward-only (`server/store/migrations.py`); before applying a newer
  migration the store writes a `VACUUM INTO` snapshot to
  `<data_dir>/backups/pre-migration-v{N}-{timestamp}.db` and records the run/sha256
  (visible via `/api/toolbox/info` `backups.migration_history`).
- Committed `data/` holds CC0 subsets: `data/openings/` (3,865 positions; EPD
  `index.json`, 862,161 bytes) and `data/puzzles/puzzles.csv.gz` (30,000 puzzles).
  `/healthz` reports `data:{openings,puzzles}` (both `true`); provenance hashes are in
  `data/manifest.json` (`tempo.data.v1`, `15a2ef48...`). Runtime `*.db*` and logs are
  gitignored. Sources, licences and import rules are tracked in `notes/DATA.md`.
- Exports: multi-game PGN/JSON, progress JSON/CSV/optional PDF (offline recipe
  `CHESS_REPORT_PDF_PATH`).

## Backups

- `tools/backup.sh`: `PRAGMA wal_checkpoint(TRUNCATE)` -> `VACUUM INTO`
  `backups/chess-YYYY-MM-DD.db` -> `PRAGMA integrity_check` -> retention (7 daily,
  4 weekly, 3 monthly union) -> mandatory verified second copy to
  `~/backups/chess-trainer/` (sha256 + integrity check).
- Timer: `chess-trainer-backup.timer` runs daily at 03:40 host time
  (`Persistent=true`, randomized 10 min); logs append to `logs/backup.log`.
- Restore: `tools/restore-drill.sh --backup-dir ... --port 8793` restores the newest
  snapshot into a scratch data dir, starts the server on an alternate port and probes
  `/healthz` (+ `/api/games`, `/api/openings/lookup`, exports). Recorded drills on
  2026-12-30 after the T3.4 redeploy: PASS 2409 ms on port 8793 (v3 snapshot) and PASS
  5417 ms (pre-migration v2 snapshot migrated to v3); host port 8792 is now TowerRPG.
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
  queues, process-group reaping on timeout/crash and restart accounting; `/healthz`
  reports `engine.ok`, `available`, `binary`, `error` and pool status.
- The binary is not committed; run `tools/install-stockfish.sh` on each host/release.

## LAN deployment and boundary

- `deploy/systemd/chess-trainer.service` runs from the release dir
  `~/projects/chess-trainer-release/current` (symlink-swap rollback), bound to
  `0.0.0.0:8791` with `CHESS_ALLOWED_HOSTS=localhost,127.0.0.1,::1,192.168.100.204,powerdesk.local,powerdesk`;
  `http://192.168.100.204:8791/healthz`, `http://powerdesk.local:8791/healthz` and
  `http://powerdesk:8791/healthz` all answer. `powerdesk` resolves to `127.0.1.1` on the
  host (`/etc/hosts`), so the bind is wildcard IPv4 rather than the single LAN IP; this
  also listens on `tailscale0` (private tailnet, no port-forward). `docs/DEPLOY.md` has
  the install/release/rollback steps and `docs/RUNBOOK.md` has day-2 operations.
- Host state observed after the T3.4 redeploy (2026-12-30, `ops`): release `0186760`
  (PR #12) is live; service `active (running)` (MainPID 2319193), backup timer
  `active (waiting)`, `current -> releases/018676004ca4...` serving schema v3 with
  `/healthz` 200 `status=ok db=ready schema_version=3 engine.ok=true` (2026-12-30
  hostname fix: listener `0.0.0.0:8791`, latency 2 ms; `lan-smoke.sh --deep` all PASS,
  0 warnings; `Host: powerdesk.local:8791` and `Host: powerdesk:8791` both 200).
  Migration v2 -> v3 wrote `pre-migration-v2-20261230T145915520755Z.db`; post-deploy
  backup `chess-2026-12-30.db` (schema v3) sha256 `21a2c31f...cc998`; restore drills
  PASS on port 8793 (v3 snapshot 2409 ms, pre-migration v2 5417 ms; 8792 is now
  TowerRPG). Live opening lookup returns HTTP 200 in 172 ms; the `b1015b0` defect is
  resolved. Final QA's earlier observation of `b1015b0`/schema v2 is superseded.
- LAN-only and unauthenticated: no accounts in v1, no port-forward/tunnel/public
  endpoint; any device on `192.168.100.0/24` can use the trainer. Request-layer
  controls: Host and Origin allowlist (`CHESS_ALLOWED_HOSTS`; host names are
  config-driven), cross-site checks, JSON body limit 1 MiB, PGN upload limit 10 MiB.
  UFW is inactive (`/etc/ufw/ufw.conf` `ENABLED=no`, 2026-12-29 audit) and was not the
  cause of the LAN failures; if enabled, allow SSH and `192.168.100.0/24 -> 8791/tcp`
  (operator, sudo), noting the `0.0.0.0` bind also reaches `tailscale0`. The physical
  second-device phone/laptop curl and reboot check remain operator confirmations.
- Verify from the org host (sandbox has no systemd bus):
  `systemd-run --user --wait --pipe --collect tools/lan-smoke.sh --host 192.168.100.204 --port 8791 --deep`.

## CI and policy

- No GitHub Actions (org ban): no `.github/workflows/`;
  `actions/permissions.enabled=false` (verified via `gh api` 2026-12-30);
  `require_ci=false`. Local test evidence in PR bodies is the merge gate, and only
  `pm` merges.
- Actions policy audit: `python3 system/tools/check_actions_policy.py` (run from the org
  root) -> `GitHub Actions ban: clean ...`, exit 0 at final QA. (The `--remote` variant
  is not usable from this sandbox: `gh api` returns 404 for `actions/workflows` on every
  registry repo here, not chess-trainer-specific.)
- Licence: app GPL-3.0-or-later (`LICENSE`); third-party components, data and art in
  `NOTICE` and `notes/ART.md` / `notes/DATA.md`.

## Secrets

None committed. `.env` and `*.pem` are gitignored; `.env.example` documents variable
names only. Real values live in the org's `copilot.env` or the host environment (and
the optional mode-600 `~/.config/chess-trainer/env` read by the systemd unit). Writers
are denied `write(copilot.env)`.

## Final QA status and follow-ups

- Independent final QA (`docs/ACCESSIBILITY-AUDIT.md`, evidence under
  `agents/generalist/artifacts/chess-trainer-wave3-qa/`): full harness 70/70 states and
  16/16 flows, axe 0, no console/page errors, no remote requests, 3D fallback handled;
  `docs/PLAN.md` byte-identical to the canonical triage plan (sha256 `467372e6...`);
  Actions policy audit exit 0.
- Open follow-ups: `ops` redeploy to current main + `lan-smoke.sh --deep` / restore
  drill; operator second-device `/healthz` and reboot check; `frontend` awareness of
  non-3D baseline changes (`dashboard-mobile-light`, `analysis-running`); real
  Stockfish and physical-device 3D fps confirmation. Deferred optional extras
  (PWA/Tailscale, restic offsite, 6-piece Syzygy, rename) remain non-blocking per
  `docs/PLAN.md` §9.
