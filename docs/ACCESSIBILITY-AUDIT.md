# Tempo — independent accessibility and visual QA audit

Status: **final independent QA for Wave 3 T3.4 (2026-12-30 UTC)**, run by `generalist`
against `origin/main` `0df3a23636075381416cdfbad823285bbb60890f` (branch
`agent/generalist/chess-wave3-qa`; the PR edits `docs/**` and `notes/**` only — no
app source, `web/**` or `scripts/**` changes). Supersedes the Wave 2 T2.3 audit
(history at the end).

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
