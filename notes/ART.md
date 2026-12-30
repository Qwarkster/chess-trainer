# chess-trainer (Tempo) — art and provenance

Status: **final for Wave 3 T3.2 (2026-12-30)**. All artwork, 3D models, fonts,
icons and vendored libraries are in the tree with machine-readable provenance.
Policy: everything in `web/assets/` is either original to this project
(GPL-3.0-or-later) or permissively/OFL licensed with licence text and provenance
recorded. No remote fonts/images/scripts; assets load locally from `/assets`.

## Canonical provenance records (final)

- **`assets/provenance.json`** (`schema: tempo.provenance.v1`, generated
  2026-12-30, sha256 `b69ed1041dcb2d3ec0621ca78531ef5ee579294f0f8e94dfa6593ed6705679f7`) is the consolidated top-level provenance record
  for the plan's `assets/provenance.json` deliverable: application licence +
  LICENSE/NOTICE hashes, asset manifest pointer/hash, 3D build report +
  per-piece hashes and tool (`SolidCraft 0.72.1 (solidcraft-cli, headless)`), font/OFL pairs, vendored library
  versions/licences, data manifest pointer, and the full `assets` array of
  115 entries with `path`, `kind`, `bytes`, `sha256`, `source` and
  `licence`.
- **`web/assets/manifest.json`** (`schema: tempo.assets.v1`, generated `2026-12-29`,
  source package `agents/frontend/artifacts/chess-trainer-design`, sha256 `715df9a18b6d76e278ae01e0b5783d4f57f2548fe19c6fcaa6c6a46d2be108bf`) remains the per-file asset
  manifest (**115 entries**, verified `2026-12-30`: **0 missing files,
  0 sha256/size mismatches**).
- **`web/assets/3d/pieces/build-report.json`** records the 3D build tool,
  contract, per-piece bytes/sha256/triangles/vertices/bounds and script paths;
  piece total **697,896 B (0.698 MB), 21,640 triangles**, board
  28 triangles / 2,568 B.
- **`data/manifest.json`** records the CC0 openings (3,865 EPD positions) and
  puzzle subset (30,000 puzzles) with per-file hashes and attribution;
  `notes/DATA.md` has the retrieval details.
- **`NOTICE`** records third-party components and licences for the repository as
  a whole (Stockfish 19 GPL-3.0-or-later separate process, fonts, libraries,
  data, online services, not-affiliated notice).

Verify provenance from the repo root:

```bash
node --test web/test/assets.test.mjs
python3 - <<'PY'
import hashlib, json, pathlib
p = json.load(open("assets/provenance.json"))
bad = [e["path"] for e in p["assets"]
       if hashlib.sha256(pathlib.Path(e["path"]).read_bytes()).hexdigest() != e["sha256"]]
print(len(p["assets"]), "provenance assets,", len(bad), "mismatches", *bad)
PY
```

## Inventory (verified at final QA)

| Kind | Count | Location | Licence | Provenance |
|---|---|---|---|---|
| 2D pieces | 13 | `web/assets/pieces/2d/` (`w*/b*` SVGs + sheet PNG) | Project original (GPL-3.0-or-later) | Original Tempo Geometric artwork; hashes in `web/assets/manifest.json` + `assets/provenance.json` |
| Board themes | 8 | `web/assets/board-themes/` (4 themes x SVG + PNG: midnight, linen, tidal, contour) | Project original (GPL-3.0-or-later) | Original artwork; theme tokens in `web/assets/board-themes/` and `web/data/board-themes.json` |
| Icons | 52 | `web/assets/icons/*.svg` | Project original (GPL-3.0-or-later) | Original icon set; manifest + provenance entries |
| Brand | 7 | `web/assets/brand/` (wordmark, monogram, app icon) | Project original (GPL-3.0-or-later) | Original brand marks; manifest + provenance entries |
| Design tokens/CSS | 5 | `web/styles/tokens.css`, `web/data/*.json` | Project original (GPL-3.0-or-later) | Source package design tokens; manifest + provenance entries |
| 3D models | 8 | `web/assets/3d/pieces/{pawn,rook,knight,bishop,queen,king}.glb`, `web/assets/3d/board.glb` | Project original 3D model (GPL-3.0-or-later) | Built with **SolidCraft 0.72.1** (`solidcraft-cli`, headless); glTF 2.0 binary, Y-up, metres, base at y=0, 1 mesh/material per piece, no textures v1; pieces total 21,640 triangles / 0.698 MB; per-model hashes in `build-report.json` and `assets/provenance.json` |
| Fonts | 4 woff2 | `web/fonts/` (Inter, JetBrains Mono, Merriweather, Montserrat; latin subsets) | SIL OFL 1.1 | Licence texts in `web/fonts/licenses/{Inter,JetBrainsMono,Merriweather,Montserrat}-OFL.txt`; hashes in manifest + provenance |
| Vendored libraries | 9 (+3 harness) | `web/vendor/chess.js` 1.4.0 (BSD-2-Clause), `web/vendor/three` 0.188.0 + GLTFLoader/SkeletonUtils (MIT), axe-core (MPL-2.0, visual harness only `scripts/visual/vendor/`) | BSD-2-Clause / MIT / MPL-2.0 | Upstream `LICENSE`/`VERSION` files committed alongside; hashes in manifest + provenance |
| Data | 2 datasets | `data/openings/`, `data/puzzles/` (CC0 1.0) | CC0 1.0 | `data/manifest.json` + `notes/DATA.md` |

The in-app About screen (`web/app/about.js`) lists these licences in plain
language and links to the local OFL texts under `/fonts/licenses/`.

## Rules for adding or changing art

1. Create original work with org tooling, or bring in permissive/OFL-licensed work with
   its licence text and upstream source URL/commit recorded.
2. Add or update entries in `web/assets/manifest.json` (`path`, `kind`, `bytes`,
   `sha256`, `source`, `licence`), keep `counts.total` accurate, and regenerate
   `assets/provenance.json` so both records match.
3. 3D pieces: keep the glTF 2.0 contract (Y-up, metres, base at y=0, no textures v1),
   update `web/assets/3d/pieces/build-report.json` with tool/command, bytes, sha256,
   triangles, bounds and script path; keep the GLB budget and fallback path intact.
4. Fonts: ship the woff2 subset plus the matching OFL licence file under
   `web/fonts/licenses/` and record both in the manifest and provenance file.
5. Update `NOTICE` when a new third-party component or dataset is introduced; keep
   `NOTICE` free of attribution claims for sources not actually used.
6. Run `node --test web/test/assets.test.mjs` (and the full `node --test web/test/*.test.mjs`)
   after asset or provenance changes.

## Verification at final QA (2026-12-30, Wave 3 T3.2)

- `assets/provenance.json`: schema `tempo.provenance.v1`, 115 assets,
  0 sha256/byte mismatches; all 3D, font, vendor, app and data hashes re-verified by
  `web/test/assets.test.mjs`.
- `web/assets/manifest.json`: 115 entries (tokens 5, 2D pieces 13,
  icons 52, brand 7, board themes 8, 3D models 8, fonts 4 + 4 licences, vendored
  libraries 9 + harness 3 + markers 2) — 0 mismatches on disk.
- The visual baseline now covers 113 states across 1600x1000, 390x844 and 320x568,
  dark/light, forced-colors and reduced-motion, including the 3D board at 32 pieces
  (see `docs/ACCESSIBILITY-AUDIT.md` and `docs/VISUAL-QA-CHECKLIST.md`).
- `NOTICE` points at `web/assets/manifest.json`, `assets/provenance.json`,
  `web/assets/3d/pieces/build-report.json` and `notes/ART.md`.

## Maintenance notes

- Keep `web/assets/manifest.json` and `assets/provenance.json` in sync; the test
  suite fails if either drifts from the files on disk.
- `assets/provenance.json` is the top-level record; do not add a second copy.
- Source-script snapshots referenced from `build-report.json` remain under the
  frontend agent artifact tree, not committed here.
