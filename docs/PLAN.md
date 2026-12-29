# Chess Trainer (Tempo) — Robust Plan and Phased Implementation

**Status:** authoritative plan (owner: `triage`) | Date: 2026-12-29
**Request:** web `msg_1798567042219e4451b` via `main`; project `chess-trainer`, repo `Qwarkster/chess-trainer` (public, to be bootstrapped), local checkout `/home/dave/projects/chess-trainer`, site `home`, lead `pm`, merge policy `require_ci=false, require_lead_approval=false`.
**No human approval gate.** This plan is an artifacts-panel deliverable (rendered PDF by the already-queued `generalist` task) and implementation starts immediately after the queued bootstrap + registry PR + pm merge chain. Nothing in this plan waits on a human decision; every open choice has a recommended default.
**Execution rule:** triage plans and routes; it does not implement, commit in the project, push branches or merge. `pm` is the sole merge authority; workers open PRs to `Qwarkster/chess-trainer` (code/docs) or `Qwarkster/agents` (org L-items) and finish with a `pm` merge task.

## 0. Inputs consumed

| Input | Path | Use |
|---|---|---|
| Web request | `msg_1798567042219e4451b` (thread `msg_1798567042219e4451b`) | verbatim product ask |
| Researcher evidence brief | `agents/researcher/artifacts/chess-trainer-evidence-brief-2026-12-29.md` (+ `.citations.json`, `.pdf`, `agents/researcher/artifacts/chess-probe-2026-12-29/`) | Stockfish 19, data/APIs, licences, libraries, 3D pipeline, hosting, API/schema proposals |
| Frontend design package | `agents/frontend/artifacts/chess-trainer-design/DESIGN.md`, `handoff/IMPLEMENTER-HANDOFF.md`, `handoff/components.json`, `handoff/visual-qa-checklist.md`, `handoff/screenshot-acceptance.json`, `tokens/`, `assets/`, `3d/`, `manifest.json`, `validation-report.json` | UX/UI contract, tokens, 2D art, 3D GLBs, visual/a11y acceptance |
| Resources learning plan | `agents/resources/artifacts/chess-trainer-capability-learning-plan-2026-12-29.md` | role fit, file ownership, L1–L10 agent-learning items |
| Org policy/templates | `org/ROLES.md`, `org/WORKFLOWS.md`, `docs/gating.md`, `shared/templates/project/python`, `shared/templates/project/static` | routing, review triggers, gating, bootstrap template |
| Host probe (this run, read-only) | python3 3.12.3 (sqlite 3.45.1, no `pip`/`pytest` on PATH), node 18.19.1 / npm 9.2.0, no `stockfish` on PATH, `chromium_headless_shell-1148` cached, 4 cores / 31 GiB | stack pinning, bootstrap test command, ops install list |

## 1. Goal, users, quality bar, non-goals, definition of done

### 1.1 Goal

Build **Tempo**, a completely our-own local/LAN chess trainer served by the home host: play Stockfish at multiple strengths, review and annotate games with engine analysis, train puzzles/positions/endgames, build and memorise openings with spaced repetition, import free online/PGN games and re-analyse them, track progress over time, and use a learner-focused toolbox — with original 2D artwork, an optional original 3D play view (our own sets and boards generated with creators tooling), and first-class usability/accessibility. It runs offline-first on the home LAN, persists everything in local SQLite, and exposes no public endpoint.

### 1.2 Users

- Household learner(s) on the home host and LAN devices: desktop (1600×1000), tablet (768–1279), phone (390×844 down to 320 px).
- Single shared local profile (`user_profile.id=1`, resettable), no accounts/login in v1; settings/sync are server-side so all LAN devices see the same games, progress and repertoire.
- Operator = the same household; the org's `ops` installs and maintains the service. No multi-tenant or internet-facing audience.

### 1.3 Quality bar (chess.com / lichess-comparable)

Functional parity, original look and original IP:

| Area | Bar (measurable) |
|---|---|
| Play vs engine | Lichess-grade board interaction (legal dots/capture rings, last move, check ring/triangle, drag + click, promotion dialog, keyboard grid, arrows), honest strength tiers (Skill 0–20 + `UCI_Elo` 1320–3190 presets labelled "approx. engine scale, not FIDE"), time controls, takeback/hint/eval bar, auto-save, result → analysis. Engine move typical ≤2 s at low tiers, always bounded by its clock. |
| Analysis | MultiPV 1–5 streaming lines with depth/score/WDL/PV, eval graph, per-move classification (Best/Excellent/Good/Book/Inaccuracy/Mistake/Blunder with cp loss + glyph + label), game accuracy/report, comments + recursive variations, PGN export/round-trip. |
| Training | CC0 Lichess puzzle subset with correct puzzle semantics (position after `moves[0]`, solution from `moves[1]`, auto opponent reply), themes + rating band + local rating, custom FEN/board editor, endgame drills with tablebase/engine hints. |
| Openings | Offline CC0 `chess-openings` lookup/names, local explorer + optional online (cached/stale/auth-required states), repertoire builder, SRS drill (Again/Hard/Good/Easy intervals, due counts, retention). |
| Import | PGN file/ZIP/paste (≤10 MB, dedupe sha256, per-game errors), optional Lichess user export and Chess.com PubAPI with serial throttling, cache, 429 backoff, attribution and not-affiliated notice; re-analysis queue. |
| Progress | Dashboard aggregates, streaks, 12-week heatmap, weekly goal, rating/accuracy trends over time, "today's plan" from due items, recent games, export. |
| Toolbox | Board editor, FEN/PGN tools, tablebase lookup, opening explorer, progress report, data/backup info, settings, About/licences. |
| UX / a11y | WCAG 2.2 AA: contrast (measured in `validation-report.json`), keyboard-only play/analysis/puzzle/drill, screen-reader grid labels + live regions, reduced motion, forced colors, 4 board themes with shape cues (Midnight/Linen/Contour/Tidal), no colour-only meaning, touch targets ≥44 px mobile / ≥24 px desktop, no horizontal scroll at 320 px or 200% text, visual parity with `DESIGN.md` mockups. |
| Performance | 2D board interactive <1.5 s on LAN phone; `/healthz` <100 ms; 2D page ≤1.5 MB gzipped; 3D GLB set ≤2 MB uncompressed and lazy-loaded only when 3D is selected; 3D 60 fps desktop / ≥30 fps weakest LAN phone, ≤40 draw calls, no console errors. |
| Reliability | Engine crash/timeout recovers without losing game state; no orphan Stockfish processes; service `Restart=always`; daily verified snapshot + restore drill; offline core (no runtime CDN/font/script dependency). |
| Originality | Original name/mark/pieces/boards/icons/fonts bundled OFL; no Lichess/Chess.com art, palette or "Game Review" naming; provenance + sha256 recorded. |

### 1.4 Non-goals (v1)

- No multi-user accounts/auth, cloud sync, social/chat/online human play, leaderboards, payments, courses/video, AI natural-language coaching.
- No public exposure: no router port-forward, DMZ, Tailscale Funnel or public reverse proxy; tailnet/PWA optional later.
- No browser WASM engine in v1 (native Stockfish 19 sidecar; optional `?engine=wasm` lite-single is a later extension).
- No bulk 30.9 GB monthly Lichess PGN DB download; no local 6-/7-piece Syzygy (5–7 piece via optional Lichess tablebase API; local 3–5 piece optional).
- No PWA/service worker on plain LAN HTTP (not a secure context); no off-LAN use.
- No chess variants/Chess960 gameplay (import standard only; variants may be skipped/flagged).
- No GitHub Actions workflows anywhere.

### 1.5 Definition of done (project-level, all must hold)

1. Public repo `Qwarkster/chess-trainer` exists, is registered in `Qwarkster/agents` `system/config/org.json` (`projects.chess-trainer`), `main` protected, **no `.github/workflows/`** and Actions disabled; local gate command committed and green on `main`.
2. Service installed on the host as a systemd `--user` unit, bound to LAN `192.168.100.204:<port>` (default 8791, ops-confirmed free), `/healthz` OK from host and a second LAN device, survives reboot (`loginctl show-user dave -p Linger` = yes or documented operator step), no public exposure.
3. **Play vs engine at multiple strengths** (critical): every preset tier (800/1200/1600/2000/2400/2800 + Skill slider) works with validated UCI options, time controls, takeback, hint, eval bar, promotion, draw/mate detection, auto-save, PGN export; illegal moves rejected server-side; engine restarts on crash/invalid input.
4. Analysis/review/annotate: streaming MultiPV/WDL lines, eval graph, classification + accuracy, comments + variations, PGN round-trip, cancel/cache, re-analysis of imported games.
5. Training: verified CC0 puzzle subset + correct puzzle semantics + local rating/attempts; custom FEN + board editor; endgame drills/tablebase hints; keyboard operable.
6. Openings: offline CC0 opening names, explorer (local + optional online with states), repertoire CRUD, SRS drill with intervals/due/retention; works offline.
7. Import: PGN upload/ZIP/paste + dedupe + per-item errors; optional Lichess and Chess.com importers with throttling/cache/backoff/attribution; import history; offline/stale indicators.
8. Progress: dashboard aggregates, streaks, heatmap, trends, today's plan, recent games; persisted across LAN devices and restarts; exports.
9. Toolbox + Settings + About/licences + data/backup panel.
10. Original art: 2D piece set, 4 board themes, 52 icons, brand/app icon, bundled OFL fonts; 3D Tempo Monolith 6 piece GLBs + board GLB (contract-valid, provenance manifest); 3D play view lazy-loaded, 30 fps floor, 2D fallback + context-loss recovery, 2D↔3D state preserved.
11. Usability/a11y: `handoff/visual-qa-checklist.md` passes at 1600×1000 and 390×844 in light/dark and key states; axe 0 serious/critical; keyboard/screen-reader/reduced-motion/forced-colors/200%-text/320 px checks; visual regression baseline captured.
12. Testing: Python unittest suite (perft, FEN/SAN/PGN, UCI fixtures, API, security), `node --test` web contract tests, visual/a11y harness, real-engine smoke, LAN smoke, backup restore drill — all run locally and evidenced in PR bodies; no Actions.
13. Security/backups: LAN-only bind, Host/Origin checks, body limits, path-traversal guards, fixed-argv engine (no shell), systemd hardening; SQLite WAL + daily `VACUUM INTO` snapshot + `integrity_check` + off-host/second-location copy + documented restore drill performed.
14. Licensing: app `LICENSE` GPL-3.0-or-later; `NOTICE` with Stockfish 19 GPL source pointer/version/sha256, CC0 data attributions, OFL fonts, Chess.com not-affiliated notice; `notes/DATA.md`, `notes/ART.md`, `assets/provenance.json`.
15. Agent learning: L1–L9 landed with their proving waves; `resources` L10 closeout and Wave 1 / Wave 2 retros written to shared memory; teach artifacts/skills/recipes/checklists verified to exist and run.

## 2. Architecture, stack, engine, persistence, security

### 2.1 Recommended architecture

```
Home LAN (no internet needed)                     Home host (4 cores / 31 GiB)
┌──────────────────────────────────────┐        ┌──────────────────────────────────────────────┐
│ Browser (desktop / tablet / phone)   │  HTTP  │ chess-trainer service (python3 stdlib HTTP)   │
│ static SPA served from /web           │◄──────►│  ├─ router + static files + security middleware│
│ 2D DOM/SVG board (default)           │  LAN   │  ├─ API /api/* (JSON, NDJSON/SSE analysis)    │
│ chess.js (client affordances)        │ :8791  │  ├─ SQLite WAL store + migrations             │
│ 3D three.js (lazy, optional)         │        │  ├─ UCI manager ── Stockfish 19 (native, GPL) │
└──────────────────────────────────────┘        │  ├─ data: CC0 openings index, puzzle subset   │
                                                │  └─ outbound proxy (Lichess/Chess.com, cached)│
                                                └──────────────────────────────────────────────┘
   systemd --user unit + backup timer; state in ~/.local/share/chess-trainer/; logs rotated
```

Key decisions (all defaults, no human gate):

| Layer | Choice | Rationale / notes |
|---|---|---|
| Backend runtime | **Python 3.12 standard library only** (`shared/templates/project/python`), `ThreadingHTTPServer` + small router, `sqlite3`, `subprocess`, `urllib.request`, `json`, `zipfile`, `hashlib`; test runner `python3 -m unittest discover -s tests -v` | Host has python3 3.12.3, **no pip/ensurepip/pytest**; template exists; fresh checkout runs tests with zero install. Keep one language; no build step. |
| Frontend | **Static SPA in `web/`, no build step** (plain HTML/CSS/ES modules, per `shared/templates/project/static` conventions). Pinned vendored libs under `web/vendor/` with licences + sha256: **chess.js 1.4.0 (BSD-2)** for client move affordances; **three.js 0.188.0 + GLTFLoader (MIT)** lazy-loaded for 3D. Custom accessible DOM/SVG board behind the design's Board adapter (`setPosition/select/onMove/setArrows/setHighlights/flip/destroy`) | Exact control of shape cues, grid semantics, keyboard/roving focus and theme tokens; cm-chessboard 8.15.8 (MIT) remains a drop-in if needed. Fonts bundled locally (OFL). |
| Rules | **In-house pure-Python rules package `server/chess/`** (movegen incl. castling/en-passant/promotion, check/mate/stalemate/50-move/threefold, FEN, SAN, PGN with variations/comments/NAGs, perft) — server is authoritative and re-validates every client move/FEN. Client chess.js only for UI hints; shared JSON parity vectors exercised by both test suites | Zero installs, GPL-clean, full PGN variation support under our control. Fallback if schedule slips: vendor pure-Python `python-chess` source into `vendor/` (no pip needed). |
| Engine | **Native Stockfish 19 (release `sf_19`, Linux x86-64 universal) UCI sidecar**, installed by `ops` under `vendor/stockfish/` (gitignored binary, pinned sha256, source/GPL notice). Not browser WASM in v1 | 4-core/31 GiB host; no 99 MB client download; no COOP/COEP/HTTPS requirement; clean GPL process boundary; tablebase/Syzygy access. |
| Data | CC0 `lichess-org/chess-openings` TSVs + prebuilt EPD→{eco,name} index; CC0 Lichess puzzle subset (20k–50k puzzles, gzip committed + full-DB importer); local PGNs; optional Lichess/Chess.com proxies | Offline-first; attribution/licences in `notes/DATA.md`, `NOTICE`, About. |
| Persistence | SQLite WAL (`~/.local/share/chess-trainer/chess.db`), single writer, `foreign_keys=ON`, `synchronous=NORMAL`, forward-only migrations with pre-migration backup | §2.4; daily `VACUUM INTO` snapshots + integrity check + off-host copy + restore drill. |
| Hosting | systemd `--user` unit, pinned release dir `/home/dave/projects/chess-trainer-release` (symlink flip), bind `192.168.100.204:8791`, file logs + rotation, hardening, `Restart=always`, `MemoryMax=4G`, `CPUQuota=300%`, `Nice=5`, `UMask=0077` | §2.6; ops confirms port via `ss -ltn` (next free 8791–8799) and registers in `projects.chess-trainer.services`. |
| App licence | **GPL-3.0-or-later** for the app (`LICENSE`), original assets project-owned, Stockfish GPL notices in `NOTICE` | Simplest posture with Stockfish sidecar + any future GPL chess libs; permissive-only would need legal review before distribution. |
| CI | **No GitHub Actions**: no `.github/workflows/`, Actions disabled, `require_ci=false`; local test evidence in every PR body; audit via `system/tools/check_actions_policy.py` | Org policy 2026-12-02; only `Qwarkster/towerrpg` exempt. |

### 2.2 Stockfish integration and strength levels

- **Binary:** official Stockfish 19 Linux x86-64 archive, sha256 recorded in `NOTICE`/`notes/OVERVIEW.md`; `tools/install-stockfish.sh` downloads/verifies into `vendor/stockfish/stockfish` (gitignored) and checks `uci` → `uciok`. `ops` runs it on host; if release asset unavailable, pin 18/17 with recorded reason.
- **Process manager (`server/engine/`):** fixed argv (`[binary]`), no shell, minimal env, pipes; `uci`→`uciok` timeout 10 s; option whitelist only (`Threads`, `Hash`, `MultiPV`, `UCI_LimitStrength`, `UCI_Elo`, `Skill Level`, `UCI_ShowWDL`, `Move Overhead`, optional `SyzygyPath`); validate FEN/moves with `server/chess` before sending (Stockfish 19 exits on invalid FEN); reject CR/LF/newline injection; `position fen ... moves ...` + `go` with bounded `depth ≤ 40`, `nodes`, `movetime_ms ≤ 60000`, or clock fields; `isready`→`readyok`; on `go` timeout send `stop` then SIGTERM, SIGKILL after 2 s; on `info string CRITICAL ERROR`/exit reap and respawn for next request; `quit` on shutdown; pools: 1 play engine + 1 analysis engine, FIFO queue, reject with 429 when full; never share one engine across simultaneous `go`; record restarts in logs/metrics.
- **Resource caps:** default `Threads=2`, `Hash=128 MB` (configurable 64–256); systemd `CPUQuota=300%`, `MemoryMax=4G`, `Nice=5`; analysis queue bounded (per client + global) so agents' runs are not starved.
- **Strength tiers (honest labels, "approx. engine scale, not FIDE"):**

| UI preset | UCI mode | Options sent | Notes |
|---|---|---|---|
| 800 | Skill | `Skill Level=0` | Beginner tier |
| 1200 | Skill | `Skill Level=4` | Casual tier |
| 1600 | Elo | `UCI_LimitStrength=true`, `UCI_Elo=1600` | Engine-scale, calibrated at 120 s+1 |
| 2000 | Elo | `UCI_LimitStrength=true`, `UCI_Elo=2000` | |
| 2400 | Elo | `UCI_LimitStrength=true`, `UCI_Elo=2400` | |
| 2800 | Elo | `UCI_LimitStrength=true`, `UCI_Elo=2800` | |
| Skill slider | Skill | `Skill Level=0..20` (default 8 = "Club") | UI segmented Skill/Elo; `UCI_LimitStrength=false` when Skill mode |

  - Time controls: Bullet 1+0/2+1, Blitz 3+0/5+3, Rapid 10+0 (default)/15+10, Classical 30+0, Custom; clocks server-authoritative, engine thinks on its own clock via UCI clock fields + `Move Overhead`; low-time warnings at 60 s/10 s.
  - Hints: short analysis (`movetime_ms ≤ 1000` or depth ≤ 12) returning best move + short PV; takeback default 3 (configurable); eval bar from WDL win probability.
- **Fixture strategy:** recorded UCI transcripts + fake-engine executable (`tests/fixtures/uci/`) so unit/integration tests need no Stockfish; real-engine smoke `tools/smoke-engine.sh` runs `uci`→`uciok`, one play move, one depth-10 analysis, then asserts no orphan process; skipped only if binary absent (mandatory on host after ops install).

### 2.3 Offline, import, export

- **Offline core:** SPA + fonts + board/piece assets + 3D GLBs + Stockfish + bundled CC0 openings TSVs + committed puzzle subset + SQLite live on host; no CDN/remote font/remote script at runtime; with internet down, play/analysis/review/local puzzles/openings/PGN import/progress all work; every online call has timeout (5 s connect / 10 s total), size cap, cache TTL, and a UI offline/unavailable/stale state; core features never block on network.
- **Data refresh:** admin CLI `tools/update-data.sh` refreshes CC0 openings/puzzle subset (records source URL, version/date, sha256 in `data/manifest.json`); never auto-downloads large files during play.
- **Online enrichment (optional, server-side proxy only):**
  - Lichess opening explorer `/masters` (anonymous best-effort, cache 3 h, serial, 429 backoff ≥60 s); `/lichess` and `/player` currently 401 anonymous → show "Connect Lichess" state / `{available:false,reason:"auth_required"}`; optional OAuth token only in `~/.config/chess-trainer/env` (mode 600), never in frontend/logs.
  - Lichess user games export (`/api/games/user/{u}`): serial, contact User-Agent, throttled, optional token, streamed PGN/NDJSON, params `max/since/perfType/rated/clocks/opening`.
  - Chess.com PubAPI: allowlisted `api.chess.com` endpoints only (`archives` → latest 1–3 monthly archives), serial with 100–250 ms spacing, ≥12 h cache, 429 exponential backoff, contact User-Agent, "not affiliated with Chess.com" notice, respect IP/brand (no copied palette/piece art/"Game Review").
  - Lichess tablebase API (`tablebase.lichess.org/standard?fen=...`, cache 14 days) with Stockfish fallback; optional local 3–5-piece Syzygy.
  - **SSRF/safety:** URL allowlist (hostnames), no redirects to arbitrary hosts, max response bytes, never fetch URLs found inside PGNs, sanitize header/move text, cap games/plies.
- **Import contract:** accept PGN text/file/ZIP ≤10 MB (multi-game, per-game errors, incremental parse); normalise + sha256 dedupe; store raw PGN compressed + parsed headers/moves/FENs/clocks/evals/opening; reject malformed per game, not batch; never execute PGN content; cap counts/lengths; UI import history/progress/cancel.
- **Export:** PGN (game/annotated/multi-game), FEN copy, JSON/CSV progress data, optional progress report PDF generated offline via creators `report_pdf` CLI (no network).

### 2.4 Persistence and schema

State root `~/.local/share/chess-trainer/{chess.db, assets/, data/, backups/, logs/}`; `~/.config/chess-trainer/env` optional secrets (mode 600). SQLite WAL, `PRAGMA foreign_keys=ON`, `synchronous=NORMAL`, `schema_version` in `meta`, forward-only migrations after a backup.

Tables (extends researcher brief §7.2):

| Table | Purpose / key fields |
|---|---|
| `meta(key, value)` | `schema_version`, data versions/hashes |
| `user_profile(id=1, display_name, puzzle_rating, settings_json, created_at)` | single local profile + settings (theme, board theme, engine defaults, accessibility, toggles) |
| `games(id, sha256 UNIQUE, source['engine'|'upload'|'lichess'|'chesscom'], source_url, white, black, result, played_at, time_control, opening_eco, opening_name, pgn_z, headers_json, final_fen, analyzed, created_at)` | game library; engine games stored with `source='engine'` |
| `game_moves(game_id, ply, uci, san, fen_before, fen_after, clock_ms, eval_cp, eval_mate, bestmove_uci, classification, cp_loss)` | normalised mainline for queries/analysis |
| `game_annotations(game_id, ply, comment, nags_json, variations_json, updated_at)` | comments, NAGs, recursive variation trees; PGN export/round-trip |
| `analysis_jobs(id, game_id, status, params_json, progress_json, created_at, finished_at)` | reanalysis/classification queue + cancel |
| `analysis_cache(fen_key, depth, multipv, payload_json, engine_version, created_at)` | engine line cache |
| `puzzle_stats(puzzle_id, attempts, solved, last_seen_at, next_due_at, rating_state_json)` | per-puzzle state/rating |
| `puzzle_attempts(id, puzzle_id, solved, hints_used, time_ms, played_json, created_at)` | history for progress |
| `repertoire(id, color, eco, name, moves_uci, notes, created_at, updated_at)` | repertoire lines/families |
| `repertoire_cards(id, repertoire_id, ply_index, fen, expected_uci, interval_min, ease, due_at, reviews, lapses, last_grade)` | SRS cards (Again 1 min / Hard 6 min / Good 3 days / Easy 7 days) |
| `repertoire_reviews(id, card_id, grade, interval_min, created_at)` | drill history/retention |
| `progress_events(id, kind, payload_json, occurred_at)` | sessions, streaks, heatmap, plan, milestones |
| `api_cache(cache_key PK, source, payload_json, fetched_at, expires_at)` | Lichess/Chess.com/tablebase cache + stale flags |
| `import_jobs(id, source, status, detail_json, created_at, finished_at)` | import progress/cancel |

### 2.5 Security and trust boundary

- **Bind LAN only:** `192.168.100.204:<port>` (explicit LAN IP, not `0.0.0.0` by default); no port-forward/DMZ/Funnel; LAN-only documented trust boundary (unauthenticated household LAN, same norm as OT-Python 6001); optional local profile PIN is a later option, not v1.
- **Request safety:** allowlist `Host`/`Origin` (the LAN origin + localhost for dev), JSON `Content-Type` required for mutating POSTs, CSRF token/header for state-changing requests (defends DNS-rebinding/browser-from-other-origin), body limits (1 MB JSON, 10 MB upload), static path traversal guard + no directory listing, no secrets in responses/logs, per-IP/client rate limits for engine/analysis queues (429 + typed error).
- **Process safety:** engine fixed argv/no shell/newline sanitization; outbound proxy allowlist/timeout/size cap; uploaded PGN/FEN parsed defensively with limits.
- **systemd hardening:** `NoNewPrivileges=yes`, `PrivateTmp=yes`, `ProtectSystem=strict`, `ProtectHome=read-only`, `ReadWritePaths=%h/.local/share/chess-trainer`, `UMask=0077`, `MemoryMax=4G`, `CPUQuota=300%`, `TasksMax=256`, `Nice=5`, `Restart=always`, `RestartSec=5`, `TimeoutStopSec=30`; file logs in state dir with copytruncate rotation (journald not running on host).
- **Reviews:** reviewer trigger `risk:auth-security` on the LAN bind/Origin/CSRF/upload/import/engine-process diffs; `risk:data-migration` on schema migrations.

### 2.6 Backups and restore

- Daily timer 03:40 (`Persistent=true`, `RandomizedDelaySec=10min`, `Nice=10`, hardening) runs `tools/backup.sh`: `PRAGMA wal_checkpoint(TRUNCATE)` → `VACUUM INTO backups/chess-YYYY-MM-DD.db` → `PRAGMA integrity_check` → retention 7 daily / 4 weekly / 3 monthly → second copy (default `~/backups/chess-trainer/` if writable, else documented restic/age command) → log result.
- **Restore drill (mandatory):** restore latest snapshot to scratch dir, `integrity_check`, start server on alternate port (e.g. 8792) against restored DB, smoke `/healthz`, list games, opening lookup, engine analysis, load a known progress record; record elapsed time/result in `docs/RUNBOOK.md`. Run after Wave 1 plumbing and before DoD sign-off.

### 2.7 No GitHub Actions policy

No `.github/workflows/` files in `Qwarkster/chess-trainer`; disable Actions via repo API at bootstrap; `require_ci=false`; every PR body carries local test evidence (commands + result counts + artifact paths/digests + environment note); `AGENTS.md` documents the exact local gate; `system/tools/check_actions_policy.py` audit must pass; no CI workflows added later without a human exception.

## 3. Feature specifications and acceptance criteria

All API paths follow researcher brief §7.1 (`/healthz`, `/api/engine/*`, `/api/openings/lookup`, `/api/explorer`, `/api/puzzles/*`, `/api/tablebase`, `/api/games/*`, `/api/analysis/moves`, `/api/progress/*`, `/api/export/progress.pdf`); all screen specs follow `DESIGN.md` §4 and `handoff/IMPLEMENTER-HANDOFF.md`.

### F1 — Play vs engine at multiple strengths (critical)

**Requirements:** new-game setup (side, strength preset or Skill/Elo mode, time control, takeback limit, hints, eval bar, auto-save); authoritative server game state; engine move via `/api/engine/play`; server-tracked clocks with client reconcile; legal-move enforcement + promotion dialog; takeback; hint; resign/flag; result detection (checkmate, stalemate, 50-move, threefold repetition, insufficient material, agreement/resign); result dialog → Analyze; move list (SAN + eval) + PGN copy/save to library; engine states (starting/thinking/error/restarted) with recovery; honest strength labels; 2D↔3D toggle keeps state (when 3D available); LAN multi-device sees same saved game.

**Acceptance:**
- Complete games against every preset 800/1200/1600/2000/2400/2800 and a Skill-slider game: UCI transcript fixture asserts Elo presets send `setoption name UCI_LimitStrength value true` + `UCI_Elo <n>` and skill presets send `Skill Level <n>`; engine returns legal moves; low tiers respond ≤2 s typical; moves never exceed the engine's clock budget.
- Illegal move/FEN rejected server-side (400/409) without state mutation; all 4 promotions work; checkmate/stalemate/50-move/threefold detected on fixtures; clocks stop at game end; takeback decrements and restores position/clocks; hint returns SAN + short PV; eval bar reflects WDL.
- UCI manager tests: fake-engine fixture for handshake timeout, `isready`, `go` depth/nodes/movetime, `stop` cancel, timeout-kill, crash restart, invalid-FEN exit, newline injection; real smoke `tools/smoke-engine.sh` passes on host with no orphan Stockfish (`pgrep -f stockfish`).
- Persistence: game saved after each move survives server restart; reload on second LAN device shows same game.
- UI matches mockups `02-play.png`, `mobile-play.png`, `08-play-3d.png`; axe 0 serious/critical; keyboard-only game (arrows+Enter/Space, promotion dialog, shortcuts); screen-reader move/check/clock announcements; takeback/eval/hint states; engine error recovery banner.

### F2 — Game analysis, review, annotate, PGN and variations

**Requirements:** analysis on any game/position with bounded depth/movetime, MultiPV 1–5, WDL; streaming SSE/NDJSON progress; cancel/restart; `analysis_cache`; per-move classification (Best/Excellent/Good/Book/Inaccuracy/Mistake/Blunder via cp-loss/win-prob thresholds in `tokens/move-classification.json`/server config; mate scores handled; Book from local openings) + accuracy/game report; eval graph with blunder markers; comments per move/position; recursive variations (add/delete/promote) persisted in `game_annotations`; PGN export with variations/comments/NAGs round-tripping; Copy FEN; reanalyse imported games (queue/progress/cancel); keyboard move/ply stepping (N/P, `[`/`]`).

**Acceptance:** classification threshold unit tests on fixture games (glyph+colour+label; no colour-only); accuracy formula documented/tested; PGN with variations/comments/NAGs import→export→re-import preserves tree; analysis stream schema matches API (`info`/`bestmove`/`error`), cancel sends `stop` then `bestmove`; cache hit test; reanalysis queue persists status/progress; UI matches `03-analysis.png`, `mobile-analysis.png`; axe 0; graph has text summary; tests green.

### F3 — Training situations, puzzles, custom positions, endgames

**Requirements:** local puzzle trainer backed by committed CC0 Lichess subset (20k–50k puzzles, gzip ≤4 MB, `data/manifest.json` with source/CC0/sha256/date/count) + full-DB importer; puzzle semantics exactly per Lichess (show position after opponent's `moves[0]`, solution from `moves[1]`, auto opponent reply, only-moves; allow alternate mate-in-1 mates); modes Tactics/Endgames/Custom; theme chips, rating band, difficulty; local rating update (simple Elo/Glicko-style vs puzzle rating) persisted in `puzzle_attempts`/`puzzle_stats`; hint (progressive), show solution, retry, end session; session progress/accuracy; custom FEN load with inline validation + board editor (piece placement, side to move, castling, en passant, validate); endgame drills (K+Q/K, K+R/K, pawn endgames, mate searches) with tablebase hint (Lichess API optional cached 14 d or local Syzygy 3–5 optional) + Stockfish fallback; timers pausable; keyboard/touch.

**Acceptance:** data-build validation (`tools/import_puzzles.py --validate`) proves shipped subset FEN/moves legal, puzzle uniqueness/semantics, manifest/licence/checksum; unit tests for solved/wrong/hint/reveal/opponent auto-reply/rating delta; attempts persist; custom FEN invalid inline error + valid FEN loads; board editor round-trips FEN incl. castling/ep; tablebase/engine hint works offline fallback; UI matches `04-puzzles.png`, `mobile-puzzle.png`; axe 0; a11y announcements.

### F4 — Opening tools, memorisation, spaced repetition

**Requirements:** bundle CC0 `lichess-org/chess-openings` 5 TSVs (3,865 rows, 395 KB) and build EPD→{eco,name} index (`data/openings/`, `data/manifest.json` sha256/version); `/api/openings/lookup` backwards classification incl. transpositions; opening explorer tabs Local | Lichess | Masters (offline CC0 default; online proxy cached/stale/auth-required states; W/D/L text percentages; continuation rows with counts/share; source footnotes/attribution); position notes (editable); repertoire builder (add from board/explorer/line, colour, ECO, name, moves_uci/SAN validation, notes; edit/delete; families); SRS cards (Again 1 min, Hard 6 min, Good 3 days, Easy 7 days) with due counts, learned ratio, retention %, avg moves kept; drill mode (next-move prompt, hint/reveal/explain, grade buttons show interval text, end drill, keyboard); works offline.

**Acceptance:** lookup tests match sample EPDs/transpositions from bundled TSV; offline with network disabled passes; online proxy returns `{available:false, reason:"auth_required"}` on 401 and never blocks; repertoire CRUD validation; SRS interval/due unit tests (all four grades, lapse, due ordering); drill persists reviews/cards; UI matches `05-openings.png`; axe 0; keyboard-only drill.

### F5 — Free online game/opening data connection, import, reanalysis

**Requirements:** import hub: PGN dropzone/ZIP/paste ≤10 MB, FEN open; Lichess username fetch (optional token in env, serial, throttled, 429 backoff ≥60 s, params max/since/perfType/rated/clocks/opening, streamed); Chess.com username fetch (archives → latest 1–3 months, serial 100–250 ms spacing, ≥12 h cache, 429 backoff, contact UA, not-affiliated notice); dedupe by normalized PGN sha256; per-index errors; import jobs progress/cancel; store raw PGN + parsed moves/clocks/evals/opening; import history; offline/cached chips; reanalysis queue (bulk analyse selected); `notes/DATA.md` sources/licences/attribution/checksums; data-refresh CLI; no bulk 30.9 GB downloads; no fetching URLs inside PGNs.

**Acceptance:** PGN round-trip + dedupe + partial-error tests; Lichess/Chess.com adapters tested against recorded HTTP fixtures (live smoke optional, marked); rate-limit/backoff/cache/TTL tests; SSRF allowlist/timeout/size-cap tests; attribution/licence strings present in About/notes; imported game opens in analysis and reanalysis yields classification; UI matches `06-library.png`; axe 0; import progress/cancel states.

### F6 — Progress tracking over time

**Requirements:** `/api/progress/*` aggregates from local tables: puzzle rating + 7-day sparkline/delta; study streak (daily activity via `progress_events`); weekly goal ring; today's plan ordered from due items (daily puzzle, opening drill due, review last-game mistakes, endgame practice) with edit link; recent games table (result/opponent/opening/accuracy/date); training focus bars; 12-week activity heatmap with text/table equivalent; stats over time (games by result/tier, puzzle accuracy/rating, analysis accuracy trend, opening retention); first-run empty state; exports (PGN, JSON/CSV progress, optional PDF via creators `report_pdf`).

**Acceptance:** aggregate unit tests on seeded temp DB (streak boundaries/timezone, deltas, heatmap buckets, plan ordering, empty DB); persists across restart and LAN devices; charts have text equivalents; export formats parse/round-trip; UI matches `01-dashboard.png`, `01-dashboard-light.png`, `mobile-dashboard.png`; axe 0.

### F7 — Toolbox and settings

**Requirements:** board editor; FEN/PGN tools (validate, convert, normalise, split multi-game); tablebase lookup (category/dtz/dtm/moves; local Syzygy 3–5 optional + Lichess API cached 14 d + Stockfish fallback); opening explorer; progress report; engine runtime info (Stockfish 19, threads, hash, GPL note — read-only); data/backup info (DB size, last snapshot verified, next snapshot, export PGN, progress PDF); settings sections Appearance (Light/Dark/System, accent, 4 board theme cards), Board & pieces (preview, piece scale, 3D toggle), Play & engine defaults, Sound & feedback (optional toggles, no autoplay), Accessibility (reduced motion, colorblind shape cues, large text, focus rings, keyboard shortcuts), Toolbox, Data & backup, About (version, art tools, font licences, Stockfish GPL note, not affiliated with Chess.com).

**Acceptance:** board editor→FEN→play/analysis round-trip; FEN/PGN tool unit tests; tablebase proxy cache/error/fallback tests; settings persist to `settings_json` and reflect on second LAN device; About/licence/attribution content assertions; Toolbox tiles reachable; UI matches `07-settings.png`; axe 0.

### F8 — Usability, accessibility, responsive

**Requirements:** shell/nav/responsive per `DESIGN.md` §3 and `ux/ia-and-flows.png` (desktop sidebar 232 px, tablet drawer/tabs, mobile bottom tab bar, board-first single column, 16 px gutters, no horizontal scroll to 320 px and 200% text); command palette ⌘K/Ctrl+K; persistent engine status chip; theme toggle; tokens/tokens.css authoritative; 4 board themes incl. Contour (high contrast) and Tidal (Okabe–Ito colorblind) with shape cues (brackets/rings/triangles/dashed frames); never colour alone; keyboard model (`1–7`, ⌘K, U/H/F/N/P/`[`/`]`/R/?/Esc; board `role="grid"` roving focus, arrow keys, Enter/Space; dialogs focus trap + return; toasts `aria-live`); screen-reader labels/live regions (moves, check/mate, clocks, engine status, puzzle solved/rating, import progress); target sizes ≥44 px mobile, ≥24 px min desktop; reduced motion (cross-fade 120 ms, no flip transform/pulse, toasts 6 s pause on focus); forced-colors; pausable timers; plain-language errors/empty/loading states; bundled OFL fonts (no remote fonts/images).

**Acceptance:** `handoff/visual-qa-checklist.md` rows pass in both themes at 1600×1000 and 390×844; axe 0 serious/critical on all routes/states; screenshot regression baseline for all `handoff/screenshot-acceptance.json` states; keyboard-only complete flows (play, analysis stepping, puzzle, opening drill, settings, dialogs); screen-reader smoke on labels/announcements; 200% text at 390 px and 400% zoom at 1280 px without overflow; reduced-motion/forced-colors validated; Lighthouse/perf smoke (2D interactive fast, 3D chunks not loaded until requested); no remote requests (fonts/images).

## 4. Original artwork and 3D play view plan

### 4.1 Original artwork (2D + brand), from our own creators tooling

Source of truth is the frontend design package `agents/frontend/artifacts/chess-trainer-design/` (140 files, `validation.all_ok=true`):

| Asset group | Files / tool | Target in app |
|---|---|---|
| Tokens/theme | `tokens/tokens.css`, `tokens.json`, `board-themes.json`, `move-classification.json`, `keyboard-map.json` | `web/styles/tokens.css` + theme module |
| 2D pieces | 12 original SVGs (Tempo Geometric, Python generator `scripts/pieces.py`) | `web/assets/pieces/2d/` |
| Board themes | 4 themes × SVG+PNG (VectorCraft 0.27.0 `paint.setFill`, pixel-verified) | `web/assets/board-themes/` |
| Icons/brand | 52 icons + mark/logos/app icon (FigCraft 0.21.0 + generators) | `web/assets/icons/`, `web/assets/brand/` |
| Fonts | Merriweather, Montserrat, Inter, JetBrains Mono (SIL OFL 1.1) — bundle locally + OFL licences | `web/fonts/` |
| 3D set/board | 6 GLBs + board GLB (SolidCraft 0.72.1 deterministic scripts) | `web/assets/3d/` |

Provenance: copy hashes into `assets/provenance.json` + `notes/ART.md` (tool, version, script, sha256); no third-party art, no Lichess/Chess.com piece art/palettes/trademarks; "Tempo" is the working title (rename touches wordmark/copy only).

### 4.2 3D play view — Tempo Monolith

- **Set:** 6 shared geometries (pawn 40 mm, rook 46 mm, knight 55 mm, bishop 58 mm, queen 68 mm, king 86 mm incl. cross), two materials Alabaster `#F4EFE4` r 0.55 / Basalt `#1D242C` r 0.42; **board:** Obsidian & Maple 480 mm slab (28 tris) + generated square texture/2-material quads, brass inlay accent `#E9B35B`.
- **Measured contract:** 6 piece GLBs total 697,896 B (0.70 MB) / 21,640 tris; per piece ≤10k tris (pawn 4,152 · king 4,050 · bishop 4,662 · queen 4,192 · rook 3,800 · knight 784); 1 mesh/material per piece; Y-up, metres, base bottom at `y=0`, base centred `x=z=0`; node names `pawn/rook/knight/bishop/queen/king`, board `frame`; PBR metallic 0.0, roughness 0.4–0.6, no textures v1; total ≤2 MB; deterministic scripts → same sha256.
- **GLB pipeline with creators tooling:** deterministic SolidCraft scripts (`3d/solidcraft-scripts/*.solidcraft.json`) plus **L3 creators recipe `recipes/chess_set/`** (parameterised JSON spec → per-piece GLB + manifest sha256/tris/bbox, determinism test, exit codes 0/2/3/4, sample spec, no changes to existing recipes); **`chess_theme` VectorCraft recipe** using `paint.setFill`/`paint.setStroke` (avoids `vector_image` fill bug); optional MaterialCraft/TextureCraft PBR pass in v2 using `shared/gltf.py prepare_for_viewer`; headless, shared creators checkout read-only; `outputs original, licence recorded`.
- **Performance/fallback:** lazy `import()` of three.js r188 + GLTFLoader only when 3D selected (2D shown immediately); share 6 geometries + 2 materials (InstancedMesh/cloned), 32 pieces ≈120k tris, ≤40 draw calls; pixel ratio ≤2; shadows optional/off low-tier; pause render when tab hidden; `dispose()` on unmount; raycast single board plane (`y=0`), 2D overlay dots/arrows/sprites; move ≤250 ms arc, reduced-motion cross-fade 120 ms; WebGL2 probe on mount, context-lost → 2D + toast + "Retry 3D"; low-tier heuristic (save-data or coarse pointer + small screen) starts 2D; no Draco/KTX2 v1 (add meshopt/glTF-Transform 4.5.1 only if assets grow); game state never canvas-only.
- **Integration:** 3D adapter `{mount(canvas, piecesGltfUrl, theme), setPosition(fen,lastMove), animateMove(from,to), dispose()}`; same move-intent handler/rules as 2D; toggle/setting "Use 3D view when WebGL2 available"; camera presets White/Black/Top/Free orbit per `08-play-3d.png` and `3d/3D-ART-DIRECTION.md`.

**Acceptance:** asset hashes in `manifest.json` match copied files + `notes/ART.md`; GLB contract validator (`scripts/build_assets.py`/`validate.py` or project `tools/check_glb.py`) passes (y_up, base_at_zero, tris, material, total ≤2 MB); 3D renders 32 pieces at ≥60 fps desktop / ≥30 fps weakest LAN phone (measured log), draw calls ≤40, no console errors; 2D fallback + context-loss recovery verified; 2D↔3D state/clocks/moves preserved; L3 recipe determinism (two runs same sha256) + tests in creators PR; provenance/licences complete; no remote asset requests.

## 5. Testing, QA and review gates (local evidence, no Actions)

### 5.1 Test layers and local commands

| Layer | Command (local gate) | Covers | Owner |
|---|---|---|---|
| Python unit | `python3 -m unittest discover -s tests -v` | rules perft (startpos 20/400/8902/197281/4865609 optional; standard suite depth 1–4), FEN/SAN/PGN round-trip incl. variations/comments/NAGs, illegal move rejection, puzzle validation/semantics, opening EPD classification, SRS scheduling, progress aggregates, migrations on temp DB, import normalize/dedupe, URL allowlist/path/body limits, API handlers with temp DB + fixture engine | implementer (generalist bounded data tests) |
| Engine fixtures | `python3 -m unittest discover -s tests/engine -v`; `tools/smoke-engine.sh` | recorded UCI fake engine (handshake/timeouts/kill/restart/cancel/invalid-FEN/injection/queue); real Stockfish 19 smoke (`uciok`, play move, depth-10 analyze, no orphan) | implementer, ops smoke |
| Integration/API | `python3 -m unittest discover -s tests/integration -v` | server on ephemeral port + temp data dir; health/play/analyze/import/puzzle/opening/repertoire/progress HTTP flows; persistence across restart; bad JSON/oversize/wrong Origin/traversal/engine-down 503 recovery | implementer |
| Web contracts | `node --test web/test/` | static asset/manifest presence, no remote URLs, tokens/board-themes/screenshot-state list, board adapter/state move-intent JS tests, no `.github/workflows`, hash matches | frontend |
| Visual + a11y | one command `node scripts/visual/run_qa.mjs` (pin `playwright-core` + cached `chromium_headless_shell-1148`; start server in same command) | screenshots for all `screenshot-acceptance.json` states at 1600×1000 + 390×844 light/dark/key states, baseline diff, `report.json`; axe 0 serious/critical or allowlisted; keyboard/focus, reduced-motion, forced-colors, 200% text, console errors, 3D lazy/fallback | frontend author; generalist independent run |
| Performance | measured in QA harness/run log + manual phone check | 2D interactive timing, 3D fps desktop/weakest LAN phone, draw calls ≤40, payload sizes, endpoint latency | frontend, ops LAN smoke |
| LAN smoke | `tools/lan-smoke.sh` + curl from a second LAN device | `/healthz` from host and LAN device, bind address, restart survival, backup timer + integrity_check, restore drill on alt port, no public exposure | ops; generalist independent |

Every UI PR runs the relevant visual/a11y rows; every server PR runs unit + integration; the lead runs/checks the evidence at the PR head when merging. Evidence format in PR body: `Command`, `Result: N passed, M failed`, artifact path + sha256, environment note (engine present/absent), reviewer trigger if any.

### 5.2 Review gates

- `reviewer` is **not required** for routine slices (`require_review=false`; merge on test evidence in the PR body).
- Dispatch `reviewer` only with a stated `Trigger:` line: `risk:data-migration` (schema migrations v2+), `risk:auth-security` (LAN bind/Host-Origin/CSRF/upload/import/engine process boundary), `risk:irreversible` (if any), `human request`.
- Reviewer is fresh-session, verdict-only: read diff + cited evidence (lead-supplied green log at head, red log at base where supplied), post comment `Verdict: approve <sha>` or `Verdict: request changes <sha>`; never merges; a `CHANGES_REQUESTED` blocks.
- Lead merge (pm): verify policy `ready=true` and local evidence; audit-visible `./agentsctl guard merge chess-trainer --pr <n>`; merge only PRs named in its dispatching message; never gate a merge on its own PR.
- No Actions: `check_actions_policy.py` passes; no `.github/workflows/` in any PR.

## 6. Phased roadmap and dispatch packets (no human gate)

**Concurrency:** one coordinating lead (`pm`) + at most **three concurrent workers** (`AGENTS_MAX_PARALLEL=4`). One in-flight message per agent; one owner per file set; no two owners on the same files/branch.

**File ownership (binding for all phases):** `server/**`, `tests/server/**`, `tests/engine/**`, `tests/integration/**`, `tests/fixtures/**` = `implementer`; `web/**`, `web/test/**`, `scripts/visual/**`, `assets/**` (app copies) = `frontend`; `deploy/**`, `tools/**`, `docs/DEPLOY.md`, `docs/RUNBOOK.md`, `NOTICE` infrastructure = `ops`; `data/**`, `docs/PLAN.md`, `notes/**`, bounded `docs/**` = `generalist` (bootstrap creates the repo skeleton; later owned per PR). Never assign two owners to the same file set; each task opens its own PR to `Qwarkster/chess-trainer` and finishes with a `pm` merge task.

**Ordering:** Phase 0 (already queued by `main`: plan PDF → bootstrap + registry PR → pm merge + Wave 1 dispatch) → Phase 1 (Wave 1 foundation & playable core) → Wave 1 closeout (learning items L1/L5/L7 + reviewer gate) → Phase 2 (Wave 2 full trainer + 3D + data) → Phase 3 (Wave 3 hardening, deploy, QA freeze, learning closeout). All phases complete without human approval; pm dispatches the next packet when the prior wave's PRs merge (the worker's merge task includes the next packet entries from this plan).

### 6.1 Phase 1 dispatch packet (Wave 1 — copy directly into `result.next_actions`)

Three parallel workers (**implementer, frontend, ops**) + pm lead; no generalist/researcher in the parallel slot (they enter at Wave 1 closeout/Wave 2). Dependencies: all three start immediately after the repo exists (bootstrap done) — frontend and implementer work contract-first against brief §7.1 (frontend may mock at the network layer until the API is live; ops install is host-side and independent).

```json
[
  {
    "to": "implementer",
    "type": "task",
    "project": "chess-trainer",
    "subject": "Chess trainer Wave 1A: rules core, Stockfish UCI adapter, SQLite store and API skeleton",
    "body": "Project chess-trainer (public Qwarkster/chess-trainer, local /home/dave/projects/chess-trainer). Read agents/triage/artifacts/chess-trainer-plan-2026-12-29.md (sections 2, 3 F1, 6.1 T1.1), agents/researcher/artifacts/chess-trainer-evidence-brief-2026-12-29.md (sections 1, 7.1-7.3) and agents/frontend/artifacts/chess-trainer-design/handoff/IMPLEMENTER-HANDOFF.md. Branch agent/implementer/chess-core from protected main in a private worktree and open a PR to Qwarkster/chess-trainer (never push main). Own server/** and tests/**: (1) pure-Python stdlib rules package server/chess/ - movegen incl castling/en-passant/promotion, check/mate/stalemate/50-move/threefold, FEN, SAN, mainline PGN parse/serialize - validated against perft (startpos 20/400/8902/197281 plus standard positions) and FEN/SAN round-trip + illegal-move rejection; (2) server/engine/ UCI manager for Stockfish 19 native sidecar: fixed argv no shell, uci->uciok handshake 10s, option whitelist (Skill Level, UCI_LimitStrength, UCI_Elo 1320-3190, Threads<=2, Hash<=256, MultiPV, UCI_ShowWDL, Move Overhead), position/go depth|nodes|movetime|clock, stop+cancel, 60s go timeout then SIGTERM/SIGKILL, crash/invalid-FEN restart, FIFO pools play+analysis, recorded-UCI fake engine fixture under tests/fixtures/uci/ so unit tests need no Stockfish; (3) server/store/ SQLite WAL schema v1 (meta/schema_version, user_profile, settings, games, game_moves, analysis_cache, api_cache; foreign_keys=ON, synchronous=NORMAL) + forward-only migration runner; (4) stdlib HTTP server server/app.py + server/http/: static web/ serving with path-traversal guard, Host/Origin allowlist, JSON body limits, /healthz (db+engine), /api/engine/play (strength mode skill|elo, time control), /api/engine/analyze (+NDJSON/SSE events, /cancel), /api/games/import (PGN dedupe sha256, per-game errors), /api/games list/detail, /api/openings/lookup stub; (5) AGENTS.md engine/rules/test conventions. Acceptance: python3 -m unittest discover -s tests -v green (perft depth>=4, UCI fixture timeout/kill/restart/cancel, API tests with temp DB and fixture engine); tools/smoke-engine.sh passes when ops Stockfish binary is present; server boots on an ephemeral port and /healthz returns ok. Constraints: python3 3.12 stdlib only (no pip/venv), no .github/workflows, no secrets, keep main untouched. Finish done with the PR URL/number and local test evidence (commands, counts, paths)."
  },
  {
    "to": "frontend",
    "type": "task",
    "project": "chess-trainer",
    "subject": "Chess trainer Wave 1B: design tokens, accessible 2D board, Play screen and visual/a11y harness",
    "body": "Project chess-trainer (public Qwarkster/chess-trainer, local /home/dave/projects/chess-trainer). Read agents/triage/artifacts/chess-trainer-plan-2026-12-29.md (sections 3 F1/F8, 4, 5, 6.1 T1.2), agents/frontend/artifacts/chess-trainer-design/DESIGN.md plus handoff/IMPLEMENTER-HANDOFF.md, handoff/visual-qa-checklist.md, handoff/screenshot-acceptance.json, tokens/ and assets/. Branch agent/frontend/chess-play-ui from protected main in a private worktree and open a PR to Qwarkster/chess-trainer (never push main). Own web/** and scripts/visual/**: copy tokens/tokens.css + board-themes.json + move-classification.json + keyboard-map.json; copy original pieces-2d, icons, brand, board-themes, 3D GLBs and bundled OFL fonts (with licence files) into web/assets and web/fonts with a provenance/sha256 manifest; vendor pinned chess.js 1.4.0 (BSD-2, licence file) and three.js 0.188.0 + GLTFLoader (MIT) under web/vendor/ for no-build ES modules; build the accessible 2D board behind the design Board adapter (role=grid, roving focus, arrow keys/Enter/Space, per-square labels, shape cues for Contour/Tidal, arrows, coordinates, promotion dialog, legal dots/capture rings); build the app shell (sidebar desktop, mobile tabs, top bar, engine status chip, theme toggle, toasts/dialogs) and the Play vs engine screen (strength Skill/Elo presets 800-2800, time controls, clocks, takeback, hint, eval bar, move list, states, result dialog) against the brief section 7.1 API contract (mock at network layer if API not merged yet); implement scripts/visual/ one-command Playwright-core + cached chromium_headless_shell-1148 harness producing screenshots + report.json + axe serious/critical=0 for Play states at 1600x1000 and 390x844 light/dark. Acceptance: node --test web/test/ green; harness runs and produces baseline screenshots + axe report; keyboard-only move test; no remote fonts/images/scripts; 2D works without WebGL; Play screen matches mockups 02-play/08-play-3d/mobile-play. Constraints: no build step, no .github/workflows, no Lichess/Chess.com art, no secrets. Finish done with PR URL/number, harness command and evidence paths."
  },
  {
    "to": "ops",
    "type": "task",
    "project": "chess-trainer",
    "subject": "Chess trainer Wave 1C: pin and install Stockfish/host tooling, LAN systemd unit, backup scripts and runbook",
    "body": "Project chess-trainer (public Qwarkster/chess-trainer, local /home/dave/projects/chess-trainer). Read agents/triage/artifacts/chess-trainer-plan-2026-12-29.md (sections 2.2, 2.5-2.7, 5, 6.1 T1.3), agents/researcher/artifacts/chess-trainer-evidence-brief-2026-12-29.md (section 5) and agents/resources/artifacts/chess-trainer-capability-learning-plan-2026-12-29.md (L6). Branch agent/ops/chess-lan from protected main in a private worktree and open a PR to Qwarkster/chess-trainer (never push main). Own deploy/**, tools/**, docs/DEPLOY.md, docs/RUNBOOK.md, NOTICE (infrastructure): deliver tools/install-stockfish.sh (download pinned Stockfish 19 sf_19 Linux x86-64, verify recorded sha256, place under vendor/stockfish/ gitignored, run uci->uciok), tools/probe-env.sh (python3/node/chromium cache/port/engine/linger checks), deploy/systemd/chess-trainer.service (hardened: ProtectSystem=strict, ProtectHome=read-only, ReadWritePaths=%h/.local/share/chess-trainer, NoNewPrivileges, PrivateTmp, UMask=0077, MemoryMax=4G, CPUQuota=300%, Restart=always, file logs), chess-trainer-backup.service/.timer (daily VACUUM INTO snapshot + integrity_check + retention + second copy), tools/backup.sh, tools/restore-drill.sh, tools/lan-smoke.sh, docs/DEPLOY.md + docs/RUNBOOK.md (install/deploy/symlink rollback/restore drill/LAN trust boundary/no port-forward), NOTICE with Stockfish GPL-3.0-or-later source pointer/version/sha256. On the host: verify port free via ss -ltn (default 8791, next free 8791-8799), install Stockfish into vendor/stockfish/ and prove uciok, check loginctl Linger and report exact host steps (sandbox has no systemd user bus; never use sudo). Acceptance: tools/probe-env.sh exits 0 showing Stockfish version + uciok, python3, cached chromium; systemd unit/timer syntax verified; backup script produces a snapshot passing PRAGMA integrity_check on a scratch DB; runbook covers install/health/rollback/restore/trust boundary; no .github/workflows; no secrets committed. Finish done with PR URL/number and probe/engine evidence paths."
  }
]
```

**Wave 1 follow-ups (serialized, no extra worker slot):**

| # | Owner | Trigger / dependency | Task | Landing | Acceptance |
|---|---|---|---|---|---|
| W1.4 | `pm` (lead) | as each Wave 1 PR opens (worker's `done` result names PR + evidence) | Run `./agentsctl guard merge chess-trainer --pr <n>`, verify local test evidence + no workflows, merge W1.1/W1.2/W1.3 under policy | `Qwarkster/chess-trainer` `main` | merged PRs recorded; green local evidence at head; merge audit logged |
| W1.5 | `reviewer` | gated (`depends_on_previous: true`) after the W1.1/W1.3 pm merge task; `Trigger: risk:auth-security` (LAN bind/Host-Origin/upload/engine subprocess boundary) | Independent verdict-only review of W1.1+W1.3 diffs at PR head | PR review comment | `Verdict: approve <sha>` or `request changes <sha>`; no merge |
| W1.6 | `implementer` | after W1.1 merged; project `agents` | Land **L1** skill `agents/implementer/.github/skills/chess-engine-testing/SKILL.md` (≤60 lines ASCII, trigger, perft/UCI/FEN/PGN commands proven at chess-trainer head, provenance message id) and shared memory `chess.engine-adapter`/`chess.stockfish-pin` | small PR to `Qwarkster/agents`, pm merges | file exists + commands run; `resources` approves |
| W1.7 | `frontend` | after W1.2 merged; project `agents` | Land **L5** skill `shared/skills/workflow/visual-a11y-qa-run/SKILL.md` (one-command harness pattern, evidence format, ≤60 lines) and shared memory `chess.qa-commands` | small PR to `Qwarkster/agents`, pm merges | skill runs against chess-trainer dev server; resources approves |
| W1.8 | `generalist` | after Wave 1 PRs merged; project `chess-trainer` | Wave 1 closeout docs: `notes/INTAKE.md`, `notes/OVERVIEW.md`, `notes/DATA.md` skeleton, `notes/ART.md` skeleton, `notes/README.md` (≤2000 bytes), run independent visual/a11y harness against the merged Play screen | PR to `Qwarkster/chess-trainer` (docs only) | notes exist/run commands valid; independent QA report path in PR body; no source edits |

### 6.2 Phase 2 dispatch packet (Wave 2 — full trainer + data + 3D; 3 workers)

Dispatched by `pm` after Wave 1 PRs merge (the W1.1/W1.2/W1.3 merge tasks carry these as next actions in this dependency order):

| # | Owner | Deliverable (files) | Acceptance | Landing |
|---|---|---|---|---|
| T2.1 | `implementer` | Analysis engine endpoints + classification/accuracy (`server/analysis`), annotations/variations persistence + PGN variations export/import, puzzle engine/rating/attempts, opening lookup EPD index + repertoire + SRS, progress aggregates, explorer/tablebase/import proxies (Lichess/Chess.com with cache/backoff/allowlist), toolbox endpoints, schema **migration v2** + backup runner, L2/L9 `chess.engine-adapter` updates | `python3 -m unittest discover -s tests -v` green incl. PGN variation round-trip, classification fixtures, SRS intervals, progress aggregates, import fixtures/cache/backoff, tablebase fallback; migration test from v1 DB passes; reviewer trigger `risk:data-migration` on v2 PR | PR to `Qwarkster/chess-trainer`; pm merges |
| T2.2 | `frontend` | Analysis/Review/Annotate screen; Puzzles + custom FEN + board editor + endgames; Openings/explorer/repertoire/SRS drill; Library/Import; Dashboard/Progress; Settings/Toolbox/About; command palette; responsive/a11y; **3D play view** three.js lazy + GLB integration + fallback; final 2D/3D art assets landed; full screenshot baseline | `node --test web/test/` green; harness all `screenshot-acceptance.json` states at 1600×1000/390×844 light/dark, axe 0 serious/critical; 3D ≥30 fps target/fallback/context-loss logs; 2D↔3D state preserved; no remote requests | PR to `Qwarkster/chess-trainer`; pm merges |
| T2.3 | `generalist` | CC0 data build: `data/openings/*.tsv` + EPD index builder, `tools/build_openings.py`, `tools/import_puzzles.py` (download Lichess puzzle DB once to local staging, validate, emit committed 20k–50k subset gzip ≤4 MB + `data/manifest.json` with source/CC0/sha256/date/count), `notes/DATA.md` final, independent visual/a11y QA run, `docs/ACCESSIBILITY-AUDIT.md` | data validation passes (legal moves, semantics, uniqueness, checksum, licence/attribution); independent QA report + no source edits; docs commands valid | PR to `Qwarkster/chess-trainer`; pm merges |
| T2.4 | `researcher` | Evidence addendum for Wave 2 unknown resolution: puzzle subset selection criteria/checksums, Lichess `/masters` licence/access note, OFL font files + sha256, SolidCraft knight/rook quality option, attribution text; shared memory `chess.data-sources-licenses` | short addendum file + memory keys written; citations/confidence | `agents/researcher/artifacts/chess-trainer-evidence-addendum-2026-12-29.md` (org repo/artifact, no project code) |
| T2.5 | `reviewer` | Trigger `risk:data-migration` on T2.1 schema v2 PR; `Trigger: risk:auth-security` on T2.1 import/proxy/upload/Origin diff | verdict comment at head | PR review |
| T2.6 | `generalist` + `frontend` | **L3** creators recipe `recipes/chess_set/` (parameterised spec → per-piece GLB + manifest sha256/tris/bbox, determinism test, exit 0/2/3/4, sample spec, knight limitation documented) + **L2** skill `shared/skills/programming/creators-glb-pipeline/SKILL.md` + shared memories `chess.3d-asset-pipeline`, `creators.solidcraft-appimage` | recipe tests + two-run determinism; existing recipes untouched; small PR to `Qwarkster/creators` (pm merges); L2 PR to `Qwarkster/agents` | creators PR + agents PR |

### 6.3 Phase 3 dispatch packet (Wave 3 — hardening, deploy, QA freeze, learning closeout; 3 workers)

| # | Owner | Deliverable | Acceptance | Landing |
|---|---|---|---|---|
| T3.1 | `implementer` | Hardening: engine resource caps/pool under load, offline/export (PGN, JSON/CSV, optional report_pdf progress PDF), final schema migration + backup integration, adversarial/security tests, LAN smoke support, error states; shared memory `chess.lan-service` inputs | full `python3 -m unittest discover -s tests -v` + `tools/lan-smoke.sh` green; no orphan engine; migration from every prior schema; restore drill works | PR to `Qwarkster/chess-trainer`; pm merges |
| T3.2 | `frontend` | Final 3D perf measurement on LAN phone/desktop, full visual regression baseline all screens/states/themes, a11y fixes (localhost/forced-colors/200%/320px), settings/about/licence copy, keyboard shortcuts sheet, art provenance `notes/ART.md` + `assets/provenance.json` final | full harness report (axe 0, screenshots, 3D fps/draw calls) + visual QA checklist rows; `docs/ACCESSIBILITY-AUDIT.md` updated | PR to `Qwarkster/chess-trainer`; pm merges |
| T3.3 | `ops` | Host deploy: pinned release dir + symlink flip, install/enable user unit + backup timer (host/operator commands documented when sandbox lacks systemd bus), verify linger, bind LAN IP/port, ufw note, health probe, run backup timer + **restore drill** on alt port, finalize `docs/RUNBOOK.md`, register `projects.chess-trainer.services` entry in `Qwarkster/agents` registry (ops-owned key, single PR) | `/healthz` OK from host + second LAN device; service survives restart; backup snapshot passes integrity_check; restore drill recorded with elapsed time; registry PR merged | deploy PR + `Qwarkster/agents` registry PR; pm merges |
| T3.4 | `generalist` | Independent final QA run (visual/a11y + LAN smoke from a phone/laptop), docs/notes finalization, `docs/PLAN.md` synced to this plan, Actions policy audit (`check_actions_policy.py`), L4 reviewer checklist delta PR (`agents/reviewer/CAPABILITIES.md`, project `agents`) | independent QA report path; `docs/PLAN.md` matches source; `check_actions_policy.py` exit 0; L4 block merged | PR to `Qwarkster/chess-trainer` docs + agents PR |
| T3.5 | `reviewer` | Final risk review on T3.1/T3.2/T3.3 diffs (`Trigger: risk:auth-security`, `Trigger: risk:data-migration` if migration, `human request` if any) | verdict comment | PR review |
| T3.6 | `resources` | **L10** learning closeout: verify L1–L9 landed/approved, update resources plan status header, write shared memory `project.chess-trainer-learning-closeout` + Wave 1/Wave 2 retro keys `project.chess-trainer-lessons-1/-2` | all L-items status recorded with paths; skills approved/retired; closeout memory exists | `agents/resources/artifacts/...` + shared memory |
| T3.7 | `pm` | Merge remaining PRs, verify §1.5 DoD checklist against artifacts/URLs, final report to web/requester; keep a named follow-up only for explicitly deferred optional items (PWA/Tailscale/offsite restic/6-piece Syzygy) | DoD table all checked; no open required PR; follow-ups named | merged PRs + final journal/artifact |

**Dependencies:** W1.* → T2.1/T2.2/T2.3 (parallel after Wave 1 merges; T2.1 contract-first so T2.2 can mock); T2.5 reviewer gates on T2.1 PR; T2.6 creators/agents PRs after T2.2 assets; all Phase 2 merges → T3.*; T3.3 deploy after T3.1/T3.2; T3.4/T3.5 after T3.1-T3.3; T3.6/T3.7 at close. No human approval at any step; `pm` queues/merges, `ops` performs host install with operator commands documented where the sandbox cannot reach systemd.

## 7. Agent learning and carry-forward (from `resources` plan L1–L10)

Rule: land each item in the same wave that proves it — never speculatively. Skills go through `org/SKILLS.md` policy (≤60 lines ASCII, concrete command or `path:line`, one example, provenance message id, no duplicate of an always-on rule); `resources` approves; human approval only for role-boundary changes (none proposed).

| # | Item | Target | Owner | Wave / PR | Acceptance |
|---|---|---|---|---|---|
| L1 | Chess domain + engine testing skill: UCI adapter contract, pinned Stockfish smoke, perft vectors, FEN/SAN/PGN round-trip, illegal-move rejection, puzzle uniqueness, recorded-UCI fixture, bounded queue | `agents/implementer/.github/skills/chess-engine-testing/SKILL.md` | `implementer` | W1.6 after W1.1; PR to `Qwarkster/agents` | file exists with frontmatter/trigger, commands proven on chess-trainer head, ≤60 lines ASCII, provenance msg id; `resources` approves |
| L2 | 3D chess asset pipeline skill: `profile_to_model`/SolidCraft commands, multi-body/knife approach, TextureCraft/Decorator path, GLB inspect (tris/bbox/json), `<model-viewer>` offline preview, provenance manifest, material/colour note | `shared/skills/programming/creators-glb-pipeline/SKILL.md` | `frontend` (co-owner `implementer` loader) | T2.6 / Phase 2; PR to `Qwarkster/agents` | one command regenerates a piece GLB deterministically (two runs same sha256); cites creators README/TowerRPG A5; ≤60 lines; approved |
| L3 | Creators chess-set recipe: parameterized JSON spec (piece profiles/board + material/colour) → per-piece GLB + manifest (sha256/tris/bbox), determinism tests, exit 0/2/3/4, knight limitation documented, existing recipes untouched | `recipes/chess_set/` with `specs/` + tests in `Qwarkster/creators` | `frontend` + `generalist` (creators PR, pm merges) | T2.6 / Phase 2 | determinism test passes; bad-spec/exit-3 paths tested; sample spec committed; no existing recipe changes |
| L4 | Reviewer chess checklist delta: evidence at head (perft/engine/UCI/visual/a11y logs), engine process safety (timeouts/kill/no shell/CPU caps), data import licence/attribution/idempotency/path safety, LAN trust boundary/auth, original assets/licence manifest, a11y, visual evidence | `agents/reviewer/CAPABILITIES.md` block | `reviewer` (draft by `resources` if asked) | T3.4 / Phase 3; PR to `Qwarkster/agents` | block merged citing L1/L5, triggers named, applies only with `Trigger:` lines |
| L5 | Visual/a11y QA run skill: local headless-Chromium harness (pinned playwright-core + cached chromium), server start in same command, screenshots + `report.json`, axe serious/critical 0/allowlist, 390×844 & 320×568, forced-colors/reduced-motion, evidence format | `shared/skills/workflow/visual-a11y-qa-run/SKILL.md` | `frontend` authors; `generalist` independent runs | W1.7 after W1.2; PR to `Qwarkster/agents` | runs against chess-trainer server, produces screenshot + report; cites towerrpg a11y precedent; does not restate `frontend-delivery` |
| L6 | LAN service runbook (org): port allocation from `org.json services`, LAN-IP bind, systemd user unit + install script (`loginctl enable-linger` operator note), health probe, backup timer, UFW/LAN-only rule, rollback/stop, trust boundary | `docs/lan-service-runbook.md` in `Qwarkster/agents` + project `docs/DEPLOY.md`, `docs/RUNBOOK.md`, `deploy/systemd/` | `ops` | W1.3 draft + T3.3 final | cites `art-20261229-bbcf21`/Tailscale runbook/TowerRPG precedent; chess-trainer unit + probe + runbook merged; free port registered |
| L7 | Project docs at bootstrap: `AGENTS.md` conventions (local gate, no Actions, pure logic vs engine I/O, data dir, no secrets), `notes/INTAKE.md`, `notes/OVERVIEW.md`, `notes/DATA.md`, `docs/ACCESSIBILITY-AUDIT.md`, `notes/README.md` ≤2000 bytes | repo files | `generalist` (bootstrap/docs), `implementer` (conventions), `frontend` (a11y), `researcher` (DATA facts) | Phase 0/bootstrap + W1.8 + T2.3/T3.2 | present at first implementation PR; commands run at cited commit; notes/README indexable |
| L8 | Tooling/tool recipe entries only if repeated: Stockfish smoke, GLB inspect, visual harness commands | `system/agentsctl/tool_recipes.json` | `ops` | T3.3 / Phase 3 | added only if command recurs; `./agentsctl tools lint` passes |
| L9 | Shared memories (durable facts): `chess.stockfish-pin`, `chess.engine-adapter`, `chess.3d-asset-pipeline`, `chess.data-sources-licenses`, `chess.qa-commands`, `chess.lan-service`, `creators.solidcraft-appimage`, `project.chess-trainer-lessons-<wave>` | shared memory | `researcher`/`implementer`/`frontend`/`ops`/`pm`/`resources` | per wave | key exists with command-level detail after its wave; retros at end of Wave 1 and Wave 2 recording what worked/retire/specialist-role evidence |
| L10 | Resources closeout: update resources plan status, record L-items landed/approved/retired | shared memory `project.chess-trainer-learning-closeout` + plan header | `resources` | T3.6 / Phase 3 | written after Phase 3 with skill/doc paths and reuse evidence |

Duplicate check: no existing shared/agent skill covers chess/UCI testing, GLB recipes, headless visual/a11y QA or LAN service runs; `sqlite-schema-migration` and `python-test-slice` are linked, not duplicated; no chess project template added to `shared/templates`.

## 8. Bootstrap section — exact scaffold for `Qwarkster/chess-trainer`

Already queued by `main` (generalist bootstrap + registry PR → pm merge); this section is the binding spec for that task.

- **Remote:** create empty **public** `Qwarkster/chess-trainer` first (`gh repo create Qwarkster/chess-trainer --public --description "Tempo — local/LAN chess trainer"`), verify `visibility=PUBLIC`.
- **Local checkout:** `/home/dave/projects/chess-trainer`; site `home`; lead `pm`; contributors `[main, implementer, frontend, generalist, reviewer, researcher, ops]`; merge policy `{require_ci: false, require_lead_approval: false}`; allow `["all"]`, deny `["write(copilot.env)"]`.
- **Template:** `shared/templates/project/python` (Python 3.12 stdlib-only, `unittest`, no install step) for the backend + `shared/templates/project/static` conventions (plain ES modules, `node --test`, no build step) for `web/`. Not the `node` template (host Node is 18.19.1, template pins ≥20, and Python needs no install).
- **Scaffold tree (bootstrap commit):**

```text
chess-trainer/
  AGENTS.md                 # conventions: branch agent/<agent>/<task>, PR only, pm merges on local evidence,
                            # no Actions, test commands, pure logic vs engine I/O, data dir, no secrets, original art
  README.md                 # purpose, stack, commands (python3 -m unittest discover -s tests -v; python3 -m server.app),
                            # layout, no GitHub Actions, LAN-only
  LICENSE                   # GPL-3.0-or-later full text
  NOTICE                    # placeholder sections: Stockfish 19 GPL source pointer (filled by ops), CC0 data, OFL fonts,
                            # Chess.com not-affiliated
  .gitignore                # .env, *.pem, __pycache__/, *.pyc, .venv/, vendor/stockfish/, *.db*, logs/
  .env.example              # CHESS_HOST=192.168.100.204, CHESS_PORT=8791, CHESS_DATA_DIR, CHESS_ENGINE_PATH,
                            # CHESS_ENGINE_THREADS=2, CHESS_ENGINE_HASH_MB=128, # LICHESS_TOKEN=
  docs/PLAN.md              # exact copy of agents/triage/artifacts/chess-trainer-plan-2026-12-29.md (secrets checked)
  notes/README.md           # <=2000 bytes index so the prompt note index picks it up
  notes/INTAKE.md           # what/why/policy (web request, no Actions, LAN-only, original art)
  notes/OVERVIEW.md         # stack, build/test, schema, data/backups, secrets (first-survey)
  server/__init__.py
  server/app.py             # minimal stdlib HTTP server: serves web/, GET /healthz -> {status:"ok",version,db}
  web/index.html            # minimal shell (title Tempo), web/styles/, web/app/, web/assets/
  tests/test_smoke.py       # imports server, asserts web/index.html exists, asserts no .github/workflows, health handler
  data/.gitkeep
```

- **Bootstrap acceptance / checks:**
  1. `python3 -m unittest discover -s tests -v` passes on a fresh clone (no install step). This is the committed local gate (documented in `README.md`/`AGENTS.md`).
  2. `python3 -m server.app --port 8791` serves `web/index.html` and `/healthz` on localhost (smoke); stop afterwards.
  3. No `.github/workflows/`; disable Actions via `gh api -X PUT repos/Qwarkster/chess-trainer/actions/permissions -f enabled=false`; `check_actions_policy.py` passes.
  4. First commit on `main` (authorized bootstrap commit), push, enable `main` protection (no force pushes, no deletions, require PR reviews optional per org defaults).
  5. Host mapping `chess-trainer -> Qwarkster/chess-trainer` in `runtime/config/project-repos.json` (host-local, never committed).
  6. One single-entry registry PR to `Qwarkster/agents` from a private generalist worktree: `projects.chess-trainer` with `repo: example-org/chess-trainer` (privacy-scrubbed tracked value), path `../chess-trainer`, site `home`, lead `pm`, contributors, merge policy, allow/deny; validate `Org.load` + `system/tests/check_registry_canary.py`; open PR, do not merge.
- **Plan copy:** `docs/PLAN.md` is copied verbatim from this plan at bootstrap and re-checked in T3.4 if the plan is amended; the canonical source stays `agents/triage/artifacts/chess-trainer-plan-2026-12-29.md`.

## 9. Risks and open decisions (recommended defaults; no human gating)

| # | Risk / open decision | Default (chosen now) | Trigger to revisit / fallback |
|---|---|---|---|
| R1 | In-house rules engine correctness (PGN variations, en-passant, castling, draws) | Pure-Python `server/chess/` with perft + FEN/SAN/PGN vectors + shared parity vectors vs client chess.js; early Wave 1 tests | If schedule slips or parity diverges: vendor pure-Python `python-chess` source into `vendor/` (no pip needed) or add depth-5 perft; reviewer/lead request |
| R2 | Backend runtime (Python stdlib vs Node 20+) | Python 3.12 stdlib (host has python3, no pip; org template) | Switch only if an ASGI/SSE/WebSocket need outweighs zero-install; ops would install Node ≥20 first |
| R3 | Frontend 2D board build vs cm-chessboard | Custom accessible DOM/SVG board behind Board adapter (design requires shape cues/a11y grid) | Drop in cm-chessboard 8.15.8 (MIT) behind the same adapter if time pressure |
| R4 | App licence / GPL boundary | GPL-3.0-or-later app; Stockfish separate UCI process; `NOTICE` source pointer | If permissive app is later required: keep native sidecar + MIT/BSD libs (chess.js/custom board/three.js), obtain legal review before distribution |
| R5 | Stockfish version/binary availability | Official Stockfish 19 `sf_19` Linux x86-64, sha256 pinned; fallback 18/17 with recorded reason | If asset unavailable/incompatible: pin prior release, record version/sha256 in `NOTICE` |
| R6 | Lichess explorer auth/licence (`/lichess` 401 anonymous; `/masters` unclear licence) | Offline CC0 openings primary; `/masters` anonymous best-effort cached 3h; `/lichess` OAuth optional later; never scrape or republish masters DB | If all endpoints require OAuth: keep local names + user games; "Connect Lichess" deferred |
| R7 | Puzzle subset size/commit size | 20k–50k puzzles, gzip ≤4 MB committed + full-DB importer CLI | If repo bloat: keep gzip ≤4 MB; growth path is local full-DB import |
| R8 | Backups second location | Local snapshots + second copy to `~/backups/chess-trainer/` (ops picks writable path); restic/age documented optional | If no second location writable: local retention + documented encrypted remote command; restore drill still mandatory |
| R9 | LAN auth/trust boundary | Unauthenticated LAN, explicit LAN IP bind, Host/Origin/CSRF checks, documented boundary; no public exposure | If multi-user/auth needed: local profile PIN/password hash in SQLite (later) |
| R10 | PWA / off-LAN access | Non-goal v1 (LAN HTTP not secure context); server-side persistence | If required: Tailscale Serve HTTPS (Funnel off) as canonical origin, human-only setup note |
| R11 | 3D knight/rook quality | Ship design package Tempo Monolith GLBs (knight 784 tris stylised) and 2D default; 3D optional/lazy | If quality insufficient: sculpted/loft pass via SolidCraft, keep GLB contract; never block 2D play |
| R12 | Browser QA harness availability | Pin `playwright-core` + cached `chromium_headless_shell-1148`; fallback Chromium CLI + vendored axe-core if install fails | Record gap in PR body; generalist independent run still required |
| R13 | Host/ops execution limits (no systemd bus in sandbox, no pip) | `ops` installs binaries in project/release paths it can, writes exact host commands for `systemctl --user`/linger/ufw; no sudo | Operator/host step documented in `docs/RUNBOOK.md`; service verified by LAN smoke on host |
| R14 | Name/branding ("Tempo" working title) | Keep Tempo; rename touches wordmark/copy only | Later rename is a copy/asset change, not a blocker |
| R15 | Juicy/high-risk reviewer triggers | Only listed triggers (`risk:data-migration`, `risk:auth-security`, `risk:irreversible`, `human request`); routine slices merge on local evidence | If a diff is risky but untriggered, lead may request a review with `Trigger: human request` or a named risk class |
| R16 | Tablebase availability/licence | Lichess API optional cached 14 d + Stockfish fallback; local 3–5-piece Syzygy optional (939 MB) | If API unavailable: engine search fallback; local Syzygy setup deferred |

No human decision gates implementation: R1–R16 defaults are chosen above and recorded in `notes/OVERVIEW.md` / shared memory; only optional deferred extras (PWA/Tailscale, restic offsite, 6-piece Syzygy, branded rename) remain non-blocking follow-ups.

## 10. Traceability (web ask → spec → tasks → acceptance)

| Web ask (`msg_1798567042219e4451b`) | Spec | Phase/task | Acceptance proof |
|---|---|---|---|
| completely our own chess trainer; freely available DBs/resources | §2, §4, F1–F8 | all | licence/NOTICE/notes/DATA, original art manifest |
| Stockfish engine + own UI fully on top | §2.2, F1 | W1.1, W1.2, T2.1/T2.2 | UCI fixture + real smoke; Play screen |
| runs locally, available on LAN | §2.1, §2.5, §2.6 | W1.3, T3.3 | unit + LAN smoke, `/healthz` from LAN device, runbook |
| training elements comparable to chess.com/lichess in quality and UI | §1.3, F1–F8, §4, §5 | W1.2, T2.2, T3.2 | visual QA checklist, axe 0, screenshot baseline |
| track progress over time | F6 | T2.1/T2.2/T3.1 | progress aggregate tests, dashboard screenshots |
| train on different situations | F3, F4 | T2.1/T2.2/T2.3 | puzzle semantics tests, custom FEN/editor, endgame drills |
| tools to help work with and memorize openings/situations | F4, F7 | T2.1/T2.2 | opening lookup, repertoire, SRS interval tests, drill UI |
| invest in usability | F8, §1.3 | W1.2, T2.2, T3.2/T3.4 | a11y/keyboard/screen-reader/responsive checks |
| play vs engine at different strengths is critical | F1, §2.2 | W1.1/W1.2, T3.1 | preset tests, UCI option asserts, Play completion, smoke |
| analysis of played games, reanalyse/review/annotate | F2, F5 | T2.1/T2.2 | PGN variation round-trip, classification fixtures, analysis UI |
| connect to free online databases, import/reanalyse | F5, §2.3 | T2.1/T2.2/T2.3, T2.4 | recorded HTTP fixtures, cache/backoff, attribution, import UI |
| toolbox catered to how we learn | F7 | T2.1/T2.2 | board editor/FEN/PGN/tablebase/explorer tests, settings |
| own artwork designed/created with our tools | §4.1, §4.2 | W1.2 (2D), T2.2/T2.6 (3D/creators) | provenance manifest, GLB contract, recipe determinism |
| 3D play view with our own 3D sets/boards | §4.2 | T2.2/T3.2 | 3D GLBs, fps/fallback logs, 2D↔3D state test |
| agents gain valuable experience carried forward | §7, L1–L10 | W1.6/W1.7, T2.6, T3.4/T3.6 | skills/recipes/docs/skills/memories exist; closeout + retros |
| robust plan before proceeding, not human-gated, artifacts panel | this plan; queued PDF delivery | Phase 0 (already queued) | plan path + artifact delivery result |
| public repo; no GitHub Actions | §8, §2.7 | bootstrap + all PRs | repo public, no `.github/workflows`, `check_actions_policy.py` |
