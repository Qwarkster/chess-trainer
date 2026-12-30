# Tempo — Visual QA & Accessibility acceptance checklist (final, Wave 3 T3.2)

Source checklist: `agents/frontend/artifacts/chess-trainer-design/handoff/visual-qa-checklist.md`.
Evidence for this row set: `scripts/visual/run_qa.mjs` (headless Chromium + vendored axe-core,
vec 1.49.1) — final run report
`/home/dave/projects/agents/agents/frontend/artifacts/chess-trainer-wave3-t32/qa-final/report.json`
(sha256 `4bcbd35de959a82f66bcfbebdf1388e3aebdbe99a86d058cd8e05d76175c4b8e`),
113/113 states, 16/16 functional flows, axe 0 critical/serious/moderate/minor,
0 console/page errors, 0 remote requests.

Matrix: **113 states** = desktop 1600×1000 (64), mobile 390×844 (29), compact 320×568 (20);
dark/light per screen, **13 forced-colors states** (all 9 screens desktop + mobile play/settings/about + compact settings),
**11 reduced-motion states** (all 9 screens desktop + mobile play/puzzles), 3D desktop/light/mobile,
3D context-loss fallback, 3D full 32-piece at desktop/mobile/compact, and all screen states/actions
(engine starting/error, promotion, analysis running, puzzle solved/wrong/endgames/custom error,
import running, empty states, board themes tidal/contour, 200 % text zoom).

## A. Per-screen visual parity

- [x] Layout hierarchy: sidebar 232 px, top bar 80 px (asserted `sidebar232`, `topbar80` on every desktop state); mobile tab bar 66 px (`tabbar66`); board widths: desktop Play 621 px, Analyze 576, Puzzles/Openings 560; mobile 358 px; compact 288 px.
- [x] Copy reviewed for all screens; no filler text, no overlap/clipping at 1600×1000, 390×844, 320×568 (`noHorizontalScroll` on all 113 states; compact dark/light states for all 9 screens).
- [x] Numbers, clocks, evals and move numbers use tabular numerals (`.tnum`, `font-variant-numeric: tabular-nums`).
- [x] Cards use surface + hairline borders and token radii; no heavy shadows (token audit in `web/test/tokens.test.mjs`).
- [x] Board: original Tempo Geometric pieces at 92 % scale with keylines; coordinates on every edge square; last-move/selected/check/legal states per active board theme; arrows with visible heads (Play/Puzzles/Analyze screenshots + axe).
- [x] Eval bar orientation matches board orientation and flips with board (Play functional tests: flip + eval checks).
- [x] Every acceptance state has a fresh screenshot in `qa-final/screenshots/` (113 PNGs, hashes in `report.json` / `baseline.json`).

## B. Themes & board themes

- [x] Light / Dark / System switch works without reload; `prefers-color-scheme` respected; forced Light/Dark persists (`themeApplied` on every dark/light state; `controls-and-dialogs` + `toolbox-settings-flow`).
- [x] Tokens match `web/styles/tokens.css` (`web/test/tokens.test.mjs`); contrast targets met (axe `color-contrast` enabled: 0 violations across all 113 states) and `validation-report.json` targets unchanged.
- [x] 4 board themes render from `board-themes.json`; Contour and Tidal shape cues asserted (`a11y-colorblind-tidal`, `a11y-contrast-board`, `play-board-tidal`, `play-board-contour`).
- [x] `forced-colors: active`: system colours, 2 px borders, focus visible, links use `LinkText`; axe 0 on all 13 forced-colors states (`settings-high-contrast` plus `*-forced-colors`).

## C. Keyboard & focus

- [x] Tab order follows DOM order; no keyboard trap (`controls-and-dialogs`, `keyboard-*` flows, dialog focus trap test).
- [x] Focus ring 3 px accent + 2 px offset, not obscured (`a11y-focused`), `:focus-visible` + `forced-colors` outline fallback.
- [x] Board is a roving grid: arrows move focus, Enter/Space select/move, Esc clears; per-square names (`keyboard-only-play`, `keyboard-promotion`, `keyboard-puzzles`, `keyboard-analysis`, `keyboard-openings`).
- [x] Shortcuts: 1–7 destinations, ⌘K/Ctrl+K palette, U takeback, H hint, F flip, N/P stepping, `[`/`]` ply step, R resign (confirm), ? shortcuts sheet, Esc closes. Shortcuts sheet now includes Global, Board & Play and Puzzles maps from `web/data/keyboard-map.json`, with discoverability copy (`web/app/shell.js`; tested in `keyboard-only-play` + `web/test/tokens.test.mjs`).
- [x] Dialogs/sheets trap focus, close on Esc and restore focus (dialog focus test + `mobile-bottom-sheet`).

## D. Screen reader & status

- [x] Polite live region announcements for moves/check/checkmate (`keyboard-only-play`), puzzle solved (`puzzleSolved`), engine status, import progress (`importRunning`), backup/settings changes.
- [x] Clock warnings, puzzle rating delta, engine chip and import completion announce (functional flows).
- [x] Eval graph, heatmap, W/D/L bars and accuracy expose text equivalents (`wdlText`, `heatmapSummary`, `evalSummary` checks).
- [x] Icons are `aria-hidden` when paired with text; icon buttons have accessible names (axe 0; tablet nav `aria-label` fix from PR #8 verified at 768–1279 px).

## E. Touch, scaling & motion

- [x] Touch targets ≥ 44×44 px at mobile and compact (all non-desktop states assert `touchTargets44`); desktop link/button targets ≥ 24 px (`tokens.test.mjs` `.link-btn min-height`, plus axe/target checks).
- [x] Text zoom 200 % at 390 px without horizontal scroll (`a11y-text-zoom`), 125 % large-text setting, and 320 px layout verified across all 9 screens (`*-compact-dark/light`, board 288 px, tab bar 66 px).
- [x] `prefers-reduced-motion: reduce`: `--dur-move`/`--dur-flip` 120 ms, eval cross-fade 0.12 s, no board flip transform; reduced-motion states on all 9 screens + mobile play/puzzles.
- [x] Mobile bottom sheets swipe/keyboard operable, no hover-only affordances (`mobile-bottom-sheet`, `mobile-tabs`).

## F. Flow-specific gates

- [x] **Play:** labels say approx./not FIDE; takeback count updates; promotion dialog keyboard operable; engine starting/error states explained and recoverable (`play-engine-starting`, `play-engine-error`, `engine-recovery`).
- [x] **Analysis:** classification glyph + label; PV depth/score type; Export PGN normalised; analysis cancel (`analysis-running`, `analyze-flow`).
- [x] **Puzzles:** position after opponent's first move; solved/wrong/hint/reveal; custom FEN inline error (`puzzle-solved`, `puzzle-wrong`, `puzzleEndgames`, `puzzleFenError`, `puzzles-flow`).
- [x] **Openings:** offline names with no network; online stale/offline state; grade intervals as text (`openings-offline`, `openings-flow`).
- [x] **Library:** import progress/cancel/partial error; duplicate detection; FEN open; not-affiliated notice reachable (`import-running`, `library-flow`, `import-cancel`, About/Library copy).
- [x] **Settings/Toolbox:** switches persist; editor/FEN/PGN/tablebase/explorer tiles reachable; backup info; licence/OFL/Stockfish GPL/not-affiliated copy present (`toolbox-settings-flow`, `settings`, `about-*`; `web/test/tokens.test.mjs`).
- [x] **3D:** 2D↔3D keeps state; no WebGL2 → 2D + note (`2d-without-webgl`); context loss → 2D + Retry 3D (`play-3d-fallback`); **32 pieces: 60 fps desktop, 60 fps mobile/compact, 36 draw calls ≤ 40, 119,930 triangles** (`play-3d-full*`; LAN host probe below); no console errors.

## G. Automated checks

- [x] axe 0 serious/critical (and 0 moderate/minor) on all 113 states, including forced-colors and reduced-motion.
- [x] Screenshot regression baseline captured for every state in `scripts/visual/baseline.json` (113 entries; refreshed in this wave).
- [x] No remote requests for fonts/images/scripts; assets from local `/assets` (`remoteRequests: []` on all states; `assets.test.mjs` no-remote test).
- [x] Perf smoke: 3D chunks loaded lazily only when 3D selected; 2D immediate; 3D load-to-stable ~1.5–2.8 s headless; 32 pieces at 60 fps / 36 draw calls in `scripts/visual/perf_3d.mjs` (local tree and LAN host `http://192.168.100.204:8791`, desktop + 390×844@2x + 320×568@2x + 4× CPU-throttled phone proxy).
- [x] Art provenance final: `assets/provenance.json` + `web/assets/manifest.json` (115 entries, 0 mismatches) + `notes/ART.md`; verified by `web/test/assets.test.mjs`.

## H. Wave 3 T3.2 additions

- [x] All screens at 320×568 (dark + light): Dashboard, Play, Analyze, Puzzles, Openings, Library, Toolbox, Settings, About.
- [x] Forced-colors on all screens + mobile/compact key screens (13 states, axe 0).
- [x] Reduced-motion on all screens + mobile Play/Puzzles (11 states).
- [x] Settings/About/licence copy: full component licence table, plain-language GPL/Stockfish note, local OFL links, version fallback from `/healthz`; `MPL-2.0` axe-core harness note.
- [x] Keyboard shortcuts sheet: Global, Board & Play, Puzzles groups; reachable from `?`, command palette, Settings → Accessibility, About and Dashboard.
- [x] LAN/localhost clipboard fallback (secure-context check + selection/execCommand fallback with honest announce); Play PGN copy uses the shared `copyText`.

## Operator-only confirmations (outside headless sandbox)

- Physical LAN phone/laptop run of Play 3D and `/healthz` (ops `lane-smoke` + human device): harness and LAN-host probe cover desktop and emulated phone profiles; see `docs/ACCESSIBILITY-AUDIT.md` §T3.2.
- Visual parity against design mockups is reviewed by comparing `qa-final/screenshots/` with the design package mockups; automated checks cover structure, overflow, targets, axe and hashes.
