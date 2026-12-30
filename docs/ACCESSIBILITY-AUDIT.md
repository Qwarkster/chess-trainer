# Tempo — independent accessibility and visual QA audit

Status: **independent QA run for Wave 2 T2.3 (2026-12-30 UTC)**, run by `generalist`
against the `agent/generalist/chess-wave2-data` branch head based on `origin/main`
(`78760674c7242cb47466e0a8a8eea34a32c19b79`). This PR changes data/tools/notes/docs
only; **no app source was edited** during this audit.

## Scope and environment

- **Screens in tree:** Wave 1 app — shell + Play screen (`#/play`); Dashboard,
  Analysis, Puzzles, Openings, Library and Settings routes are placeholders or later
  Wave 2 screens, so the full 30-state `scripts/visual/acceptance.json` set is not yet
  capturable. This audit covers all implemented Play states (15) plus the 6
  functional flows in the harness and 9 supplemental probes.
- **Environment:** Linux host `powerdesk`, Node `v18.19.1`, `playwright-core 1.49.1`,
  cached `chromium_headless_shell-1148`, Python 3.12 server (`python3 -m server.app`)
  with a temporary `CHESS_DATA_DIR`. No Stockfish binary on PATH (harness mock states
  cover engine starting/error/recovery; real-engine smoke remains an ops item).
- **Evidence (outside the repo, PR body references this path):**
  `/home/dave/projects/agents/agents/generalist/artifacts/chess-wave2-data/qa-run/`

| Artefact | Details |
|---|---|
| `report.json` | 15 states, 6 functional flows; sha256 `966b6a942714a984c351d23cebc816c80ce44591bf7111871600a4a412ed21f0` |
| `baseline.json` | baseline comparison output; sha256 `b2bd91768c3ba5b3eef4754e0e230874d4d4d8af02b4a1316699cfe12f3d1113` |
| `screenshots/` | 15 PNGs (per-state sha256 in `report.json`) |
| `supplemental/report.json` | 9 extra probes; sha256 `d842aedefdca5e87f43a77baec5a2b68b54a689765f806c8c7b31dd7cf0b640d` |
| `supplemental/*.png` | 9 probe screenshots |
| `supplemental.mjs` | reproducible probe script (outside the repo) |
| `server.log` | server startup/health log from the run |

## Commands and results

```bash
# Main harness: Play states at 1600x1000 and 390x844, dark/light, axe, keyboard, 3D fallback
node scripts/visual/run_qa.mjs --out /home/dave/projects/agents/agents/generalist/artifacts/chess-wave2-data/qa-run
# -> exit 0

# Supplemental probes: forced-colors, 200% zoom-equivalent, tablet widths, 320px, 200% text
node /home/dave/projects/agents/agents/generalist/artifacts/chess-wave2-data/qa-run/supplemental.mjs
# -> exit 1 (2 genuine findings below; 4 probes fully pass, 5 flagged)

# Regression gates on the same tree
python3 -m unittest discover -s tests -v     # 118 tests OK
node --test web/test/*.test.mjs              # 29 pass, 0 fail
```

### Main harness result (`report.json`)

- `ok: true`; **15/15 states passed**, **6/6 functional flows passed**, 15 screenshots.
- **axe: 0 critical, 0 serious, 0 moderate, 0 minor** on every state.
- **0 console errors, 0 page errors, 0 remote requests** (offline/local-only confirmed).
- Layout checks passed at 1600×1000 (sidebar 232 px, topbar 80 px, board ~621 px) and
  390×844 (board ~358 px, mobile tab bar 66 px, toolbar targets ≥44 px), both themes.
- Functional flows passed: keyboard-only play (Tab to board, arrow/Enter move,
  announcement, F/H/U shortcuts, command palette → Settings), keyboard promotion
  (focus trap/cancel/promote), 2D without WebGL, engine recovery (starting/error
  banners, restart, position kept), controls and dialogs, mobile bottom sheet.
- 3D states (`play-3d`, `play-3d-light`, `play-3d-mobile`) passed all checks; the
  screenshot baseline reports them as *changed* (12 other states identical). This is
  WebGL/swiftshader raster variance on the 3D canvas, not a functional failure; the
  baseline update is left to `frontend` (this PR makes no source/baseline changes).
- `play-3d-fallback`, `a11y-focused` (visible 3 px focus outline), `a11y-reduced-motion`
  (120 ms cross-fade, no board transform), `play-board-tidal`, `play-board-contour`,
  `play-engine-starting`, `play-engine-error`, `play-promotion` all passed.

### Supplemental probes result (`supplemental/report.json`)

No horizontal scroll, no remote requests and visible focus (`outline: 3px solid` on
board square `e2`) at every tested width. `200%` text (desktop and mobile), `320px`
mobile, forced-colors mobile and forced-colors desktop axe checks are clean.

**Finding 1 — tablet sidebar navigation links have no accessible name (serious).**
`web/styles/main.css:2038` hides `.nav-label` with `display: none` at widths
768–1279 px, while the links built in `web/app/shell.js:75` have no `aria-label` /
visually-hidden text. At 800×500 (the 200%-zoom-equivalent CSS viewport), 900×700 and
1200×800, axe reports `link-name` **serious, 8 nodes** (`.nav-item` links to `/`,
`#/play`, `#/analyze`, `#/puzzles`, `#/openings`, `#/library`, …). At 1600×1000 and
390×844 labels are exposed and axe is clean. Impact: WCAG 2.4.4/4.1.2 — screen-reader
users on tablets (and desktop zoom users) hear only “link”. Suggested fix: add
`aria-label` to each `nav-item` in `shell.js:75` or hide the label visually instead of
`display: none` (keep it in the accessibility tree). This is a Wave 1 shell issue, not
introduced by data work; handed to `frontend` as a follow-up.

**Finding 2 — three desktop controls are 23 px tall (minor, 1 px under the ≥24 px
desktop minimum).** At 1600×1000 (dark and forced-colors) the `Advanced`, `Custom`
and `Copy PGN` buttons measure 23 px high. All mobile toolbar buttons meet ≥44 px, and
no other tested width/target falls under the desktop minimum. Impact: WCAG 2.5.8
(Target Size Minimum, AA) margin is not met for those three buttons. Suggested fix:
raise the small control min-height to 24 px (e.g. `--control-h-sm`/`.btn-sm`).
Handed to `frontend` as a follow-up.

Passed probes: `forced-colors-mobile` (390×844, axe 0, no overflow, focus 3 px),
`width-320-mobile` (320×700, axe 0, no overflow, board 288 px), `text-200-desktop`
and `text-200-mobile` (200% root font size, axe 0, no overflow), plus focus/remote/
console checks on all probes. `desktop-dark-1600` and `forced-colors-desktop` showed
only the 3 small-target finding (axe 0).

## Limits and follow-ups

- This audit does not cover Wave 2 screens that do not exist yet; rerun
  `run_qa.mjs` and the 30 acceptance states after T2.2 lands.
- Real-Stockfish engine states and 3D performance/fps on physical LAN devices remain
  ops/manual checks; mock engine and swiftshader fallback paths passed here.
- The two findings above are recorded for `frontend`; T2.3 keeps the "no source edits"
  rule and changes no `web/` or `scripts/visual/` files.

## Re-run

```bash
node scripts/visual/run_qa.mjs --out <artifact-dir>
node /home/dave/projects/agents/agents/generalist/artifacts/chess-wave2-data/qa-run/supplemental.mjs
```
