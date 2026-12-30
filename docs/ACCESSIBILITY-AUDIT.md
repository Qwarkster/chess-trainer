# Tempo — accessibility and visual QA audit

Status: **final for Wave 3 T3.2 (2026-12-30 UTC)**, frontend final pass on
`origin/main` `018676004ca4f6915a9daee40c0866ec771900d4` (branch
`agent/frontend/chess-wave3-final`; owns `web/**`, `web/test/**`,
`scripts/visual/**`, `notes/ART.md`, `assets/provenance.json`,
`docs/ACCESSIBILITY-AUDIT.md`, no `server/**` edits). Supersedes the 70-state
matrix from the T3.4 independent QA below with a 113-state matrix and closes the
T3.4 baseline/follow-up items; the T3.4 independent audit is retained below as
history.

## Wave 3 T3.2 final frontend pass (2026-12-30)

**Evidence (outside the repo, referenced by PR body):**
`/home/dave/projects/agents/agents/frontend/artifacts/chess-trainer-wave3-t32/`

| Artefact | Details |
|---|---|
| `qa-final/report.json` | `tempo.visual-qa.report.v1`, sha256 `4bcbd35de959a82f66bcfbebdf1388e3aebdbe99a86d058cd8e05d76175c4b8e` |
| `qa-final/baseline.json` | 113 state hashes; same content committed to `scripts/visual/baseline.json` (sha256 `82197655ed0db7ca481e2d6750c0dc890bb61a73cb50863ec4e6418559cd2a6d`) |
| `qa-final/screenshots/` | 113 PNGs across desktop/mobile/compact, dark/light/forced-colors/reduced-motion |
| `perf-local/perf-3d.json` | `tempo.perf3d.v1`, local tree, sha256 `49820064d074e84102f1da8dd918fed2cd3188f2b515e1c46f2300bd4bd5b465` |
| `perf-lan/perf-3d.json` | `tempo.perf3d.v1`, LAN host `http://192.168.100.204:8791`, sha256 `e6111bc7549bfd580253bf4e18eed99de07f46ce5a620ec522cb82a52056df67` |
| `docs/VISUAL-QA-CHECKLIST.md` | visual QA checklist rows mapped to evidence |

### Commands and results

```bash
cd scripts/visual && env -u DISPLAY node run_qa.mjs \
  --out /home/dave/projects/agents/agents/frontend/artifacts/chess-trainer-wave3-t32/qa-final \
  --update-baseline
# -> exit 0; summary: ok=true states=113 statesPassed=113 functional=16 functionalPassed=16
#    axeSerious=0 axeCritical=0 axeModerate=0 axeMinor=0 consoleErrors=0 pageErrors=0
#    remoteRequests=[]; matrix: desktop 64 / mobile 29 / compact 20 states,
#    forcedColorsStates=13, reducedMotionStates=11

cd scripts/visual && env -u DISPLAY node perf_3d.mjs \
  --out /home/dave/projects/agents/agents/frontend/artifacts/chess-trainer-wave3-t32/perf-local \
  --label local-tree
# -> exit 0; ok=true requiredProfiles=3 requiredPassed=3; 32 pieces, 36 draw calls,
#    119,930 triangles, 60 fps desktop / 60 fps mobile@2x / 60 fps compact@2x / 60 fps CPU-4x proxy

cd scripts/visual && env -u DISPLAY node perf_3d.mjs \
  --out /home/dave/projects/agents/agents/frontend/artifacts/chess-trainer-wave3-t32/perf-lan \
  --label lan-host-192.168.100.204:8791 --url http://192.168.100.204:8791
# -> exit 0; health status=ok version=0.1.0 schema=3 engine=true;
#    32 pieces, 36 draw calls, 119,930 triangles, 60 fps on all profiles

node --test web/test/*.test.mjs
# -> tests 47, pass 47, fail 0 (exit 0)

python3 -m unittest discover -s tests -v
# -> server regression gate (no server/** edits; run for merge evidence)
```

### Matrix and a11y fixes landed

- **Full matrix:** 113 states (1600×1000 desktop 64, 390×844 mobile 29, 320×568
  compact 20), dark/light per screen, forced-colors on all 9 screens (desktop)
  plus mobile Play/Settings/About and compact Settings (13 states), reduced-motion
  on all 9 screens (desktop) plus mobile Play/Puzzles (11 states), 3D dark/light/
  mobile, 3D context-loss fallback, and 32-piece 3D at desktop/mobile/compact.
- **320 px / 200 % text / forced-colors / localhost-hosted app:** new compact
  dark+light states for every screen pass with no horizontal scroll, 288 px board,
  66 px tab bar and ≥44 px touch targets; `a11y-text-zoom` (200 % text at 390 px)
  passes; forced-colors states pass axe and 2 px system-border checks; Track
  320px compact CSS (`max-width: 359px`) stacks counters/tiles/actions and wraps
  source rows. Clipboard copy now explicitly detects secure context
  (`window.isSecureContext`): `navigator.clipboard` is only available on
  localhost/HTTPS, so LAN HTTP origins use the selection + `execCommand('copy')`
  fallback with a return-value check and honest announce; Play PGN copy routes
  through the same `copyText()` helper (`web/app/wave2-ui.js`,
  `web/app/play.js`). Board-editor "Apply FEN" now calls `fenField.setValue()`
  before validating (`web/app/tools.js`).
- **T2.3 findings:** tablet icon-only nav links keep `aria-label` accessible
  names (PR #8; `web/test/tokens.test.mjs` + 768–1279 px CSS) and desktop
  `.link-btn` targets are ≥24 px (PR #8); both remain covered by the matrix and
  tests.
- **Forced-colors CSS:** system borders extended to `kbd`, HUD chips/buttons,
  shortcut tables and source rows; About/licence links use `LinkText`;
  `.w2-about-card` last child spans the grid. All forced-colors states axe 0.
- **Settings/About/licence copy:** About now carries a full component licence
  table (Tempo GPL-3.0-or-later, Stockfish 19 GPL-3.0-or-later separate process,
  chess.js 1.4.0 BSD-2-Clause, three.js 0.188.0 + GLTFLoader MIT, four OFL 1.1
  fonts with local `/fonts/licenses/*-OFL.txt` links, original artwork/3D
  GPL-3.0-or-later, axe-core MPL-2.0 harness-only), a plain-language GPL/
  Stockfish explanation, and `assets/provenance.json` reference; Settings
  mirrors the component list, reads the version from `/healthz` fallback
  (`0.1.0`, not `0.2.0`), and links About + shortcuts.
- **Keyboard shortcuts sheet:** reads `web/data/keyboard-map.json` with Global,
  Board & Play and Puzzles groups (fallbacks included), plus discoverability copy
  (press `?`, command palette, Settings → Accessibility, About, Dashboard).
- **Art provenance final:** `assets/provenance.json` (`tempo.provenance.v1`,
  115 assets + 3D/font/vendor/data records, hashes verified) is the consolidated
  top-level record; `notes/ART.md` finalized; `NOTICE` updated to point at both
  `assets/provenance.json` and `web/assets/manifest.json`;
  `web/test/assets.test.mjs` re-verifies every hash.
- **3D perf (32-piece start position):** harness measures 60 fps desktop,
  60 fps mobile, 60 fps compact with 36 draw calls (≤40 contract) and 119,930
  triangles on SwiftShader headless WebGL2. `scripts/visual/perf_3d.mjs` adds
  LAN/localhost probes at 1600×1000, 390×844@2x, 320×568@2x and a 4× CPU-throttled
  phone proxy: both local tree and LAN host `192.168.100.204:8791` (schema 3,
  engine ok) report 60 fps / 36 draw calls / 32 pieces on all profiles, load to
  stable ≤2.8 s. Physical phone confirmation remains an operator step (no
  physical device in the sandbox); the headless phone profiles plus LAN host
  cover the measurable part.
- **Baseline:** `scripts/visual/baseline.json` refreshed to 113 state hashes
  (previous 70-state baseline: 61 identical, 9 changed by intentional copy/CSS
  edits, 43 added). SwiftShader 3D raster hashes vary run-to-run; the gate is
  non-strict.

### Limits

- Headless Chromium uses SwiftShader software WebGL2 (no physical GPU/phone in
  the sandbox); 60 fps is rAF-clamped and draw calls/triangles are exact. A real
  phone GPU is expected to be faster than the CPU-throttled SwiftShader proxy;
  operator second-device check remains documented in `docs/DEPLOY.md` /
  `docs/RUNBOOK.md`.
- The LAN host probe ran from the sandbox through the host's HTTP proxy with an
  explicit Chromium proxy setting; the deployed service reported schema 3 and
  engine ok at measurement time.
- Real-Stockfish play states remain covered by server tests/fixture engine; UI
  mock states are deterministic for visual regression.

## Wave 3 T3.4 independent QA (generalist, 2026-12-30)

Status: **independent QA snapshot for Wave 3 T3.4**, run by `generalist`
against `origin/main` `0df3a23636075381416cdfbad823285bbb60890f` (branch
`agent/generalist/chess-wave3-qa`; docs/notes only). Superseded in matrix size
by the T3.2 pass above; retained as history and Wave 2 T2.3 history follows it.

## Scope and environment

- **Screens in tree:** full trainer — Dashboard, Play (2D + 3D + fallback), Analysis,
  Puzzles (training, endgames, custom FEN), Openings/repertoire, Library/import,
  Settings (incl. forced-colors), Tools and About.
- **Harness matrix:** 70 states covering 1600×1000 desktop and 390×844 mobile, dark and
  light themes, forced-colors, `prefers-reduced-motion`, 200% text zoom, board themes
  tidal/contour (colour-blind cues, contrast), 3D desktop/light/mobile, 3D context-loss
  fallback, engine starting/error, promotion, analysis running, import running and
  empty states; plus 16 functional flows (keyboard-only play/promotion/puzzles/
  analysis/openings, 2D without WebGL, engine recovery, controls/dialogs, mobile bottom
  sheet/tabs, puzzles/library/openings/analyze/toolbox-settings flows, import cancel).
- **Environment:** Linux host `powerdesk`, Node `v18.19.1`, `playwright-core 1.49.1`,
  cached `chromium_headless_shell-1148`, Python 3.12 server (`python3 -m server.app`)
  with a temporary `CHESS_DATA_DIR`. Mock engine states and SwiftShader WebGL are used
  (no Stockfish binary in the agent sandbox).
- **Evidence (outside the repo, PR body references this path):**
  `/home/dave/projects/agents/agents/generalist/artifacts/chess-trainer-wave3-qa/`

| Artefact | Details |
|---|---|
| `qa/report.json` | `tempo.visual-qa.report.v1`, sha256 `94779ae4a1670eab530c881a7275983de951a2c59641b5ae58bc85578c1c22b2` |
| `qa/baseline.json` | baseline comparison (65 identical, 5 changed, 0 added/removed) |
| `qa/screenshots/` | 70 PNGs (per-state sha256/bytes in `report.json`) |
| `qa/server.log` | QA server startup/health log |
| `lan-smoke.md` | host-namespace LAN smoke commands/results and deployed-release drift |

## Commands and results

```bash
# Full visual/a11y harness (starts its own local server on a free loopback port)
cd scripts/visual && env -u DISPLAY node run_qa.mjs \
  --out /home/dave/projects/agents/agents/generalist/artifacts/chess-trainer-wave3-qa/qa
# -> exit 0; summary: ok=true states=70 statesPassed=70 functional=16 functionalPassed=16
#    axeSerious=0 axeCritical=0 axeModerate=0 axeMinor=0 consoleErrors=0 pageErrors=0
#    remoteRequests=[]; 3D fps 60 on play-3d / play-3d-light / play-3d-mobile

# Regression gates on the same tree
python3 -m unittest discover -s tests -v     # Ran 211 tests ... OK (exit 0)
node --test web/test/*.test.mjs              # tests 44, pass 44, fail 0 (exit 0)

# Actions policy audit (from the org root, /home/dave/projects/agents)
python3 system/tools/check_actions_policy.py # GitHub Actions ban: clean (exit 0)

# docs/PLAN.md verbatim sync against the canonical triage plan
sha256sum docs/PLAN.md /home/dave/projects/agents/agents/triage/artifacts/chess-trainer-plan-2026-12-29.md
# both 467372e6b97fa39897a973a440250025613f545e55ff0ffc3274fa0ba08333d2
```

### Harness result (`qa/report.json`)

- `ok: true`; **70/70 states passed**, **16/16 functional flows passed**, 70 screenshots.
- **axe: 0 critical, 0 serious, 0 moderate, 0 minor** on every state; 0 console errors,
  0 page errors, 0 remote requests (local-only confirmed).
- 3D: 60 fps reported on desktop dark/light and mobile; `play-3d-fallback` handled
  context loss, kept position, switched to 2D, showed toast and Retry 3D.
- Focus (3 px outline), reduced-motion, 200% text zoom, forced-colors, layout
  overflow and touch-target checks pass across the matrix. (The 320 px-width probe
  from the Wave 2 supplemental audit is not a separate state in the 70-state harness;
  the 390×844 mobile and 200% text-zoom states are covered here.)
- Baseline comparison: 65 identical, 0 added, 0 removed, 5 changed — `play-3d`,
  `play-3d-light`, `play-3d-mobile` (expected SwiftShader raster variance) plus
  `dashboard-mobile-light` and `analysis-running` (non-3D states flagged for `frontend`
  awareness; the non-strict harness gate passes).

### Current-main real-API smoke (temp `CHESS_DATA_DIR`, local loopback)

- `GET /healthz` -> `status=ok version=0.1.0 db=ready schema=3 data={openings:true,
  puzzles:true}` (`engine.ok=false` in the sandbox without Stockfish).
- `GET /api/openings/lookup?play=e4` -> HTTP 200 `matched:true` (index.json loader fix
  from T3.1/#10 confirmed; deployed release drift below).
- `GET /api/toolbox/info` -> HTTP 200 schema 3, migration_history present;
  `/api/export/games?format=json&limit=1` and `/api/export/progress?format=json` -> 200.

### LAN smoke and deployed-release finding

Run from the host namespace (`systemd-run --user ...`; the agent sandbox has a private
network namespace and no physical phone/laptop, so the operator second-device
`curl -fsS http://192.168.100.204:8791/healthz` remains the documented confirmation
step in `docs/DEPLOY.md:158` and `docs/RUNBOOK.md:29`):

- Listener `192.168.100.204:8791`; `/healthz` HTTP 200 `status=ok db=ready` —
  **`schema_version=2`**, `engine.ok=true`; service `active (running)`; backup timer
  `active`; `current -> releases/b1015b0ebc77a68ac10011cde0074545104ee4fa`.
- `tools/lan-smoke.sh --host 192.168.100.204 --port 8791 --min-schema 2` -> PASS
  (health, latency 2 ms, explicit LAN bind; 0 warnings, exit 0).
- `tools/lan-smoke.sh --host 192.168.100.204 --port 8791` (current-main default
  `--min-schema 3`) -> FAIL `schema_version=2 (expected >= 3)`, exit 1.
- `--min-schema 2 --deep` -> 2 failures: `toolbox: migration_history missing` and
  `GET /api/export/games?format=json&limit=1` 404; live
  `/api/openings/lookup?play=e4` timed out after 15 s (known `b1015b0` defect).
- **Finding:** T3.3 deployed `b1015b0` before T3.1 (#10, `343bcc4`: schema v3, exports,
  openings fix) and #11 merged. The live service is behind main `0df3a23`; `ops` should
  flip `current` to the new release after pm merges, restart, and re-run
  `tools/lan-smoke.sh --deep` (default schema 3), backup and the restore drill.
- **Resolved (2026-12-30, `ops`):** `current` now points at release
  `018676004ca4f6915a9daee40c0866ec771900d4` (schema v3); `/healthz` reports
  `schema_version=3`, `lan-smoke.sh --deep` all PASS, live opening lookup HTTP 200 in
  0.172 s, backup `chess-2026-12-30.db` schema v3 sha256 `21a2c31f...cc998`, and both
  restore drills PASS on port 8793. See `docs/DEPLOY.md` deployed host record.

## Findings, limits and follow-ups

1. **Deployed release drift** (above): live `b1015b0` schema v2 vs main `0df3a23` schema
   v3; redeploy + `lan-smoke.sh --deep` + restore drill is an `ops` follow-up.
2. **Baseline:** two non-3D states changed hashes (`dashboard-mobile-light`,
   `analysis-running`) alongside the three expected SwiftShader 3D states; recorded for
   `frontend`, not a harness failure (non-strict gate passes). No `scripts/visual/`
   baseline edit was made in this docs-only PR.
3. **Environment limits:** headless sandbox has no Stockfish binary and no physical
   phone/laptop/tablet; real-engine states, physical-device 3D fps and the
   second-LAN-device `/healthz` check remain operator confirmations.
4. **Wave 2 findings resolved:** tablet nav accessible names and the three 23 px desktop
   targets were fixed in PR #8; the full matrix now passes axe and layout/target checks.
5. Deferred optional items (PWA/Tailscale, restic offsite, 6-piece Syzygy, rename)
   remain non-blocking per `docs/PLAN.md` §9.

## Prior audit history (Wave 2 T2.3)

The earlier independent audit ran against `7876067` with 15 Play states, 6 functional
flows, 118 Python / 29 web tests, and raised two findings (tablet sidebar links without
accessible names; three 23 px desktop small controls). Both were fixed in PR #8; the
Wave 2 evidence lived under
`agents/generalist/artifacts/chess-wave2-data/qa-run/`.

## Re-run

```bash
cd scripts/visual && env -u DISPLAY node run_qa.mjs --out <artifact-dir>
# host namespace (no direct systemd bus from the sandbox):
systemd-run --user --wait --pipe --collect tools/lan-smoke.sh --host 192.168.100.204 --port 8791 --deep
```
