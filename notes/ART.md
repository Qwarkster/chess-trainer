# chess-trainer (Tempo) — art and provenance

Status: final for the Wave 3 tree (verified 2026-12-30 at `0df3a23` during T3.4 final
QA). All artwork, 3D models, fonts, icons and vendored libraries are in the tree with
machine-readable provenance. Policy: everything in `web/assets/` is either original to
this project (GPL-3.0-or-later) or permissively/OFL licensed with licence text and
provenance recorded. No remote fonts/images; assets load locally from `/assets`.

## Canonical provenance record

- `web/assets/manifest.json` (`schema: tempo.assets.v1`, generated 2026-12-29, source
  package `agents/frontend/artifacts/chess-trainer-design`, file sha256
  `715df9a18b6d76e278ae01e0b5783d4f57f2548fe19c6fcaa6c6a46d2be108bf`) records **115
  entries** with `path`, `kind`, `bytes`, `sha256`, `source` and `licence`. Verified at
  Wave 1 closeout and again at T3.4 final QA (2026-12-30, head `0df3a23`): 115 entries,
  **0 missing files, 0 sha256/size mismatches**.
- `web/assets/3d/pieces/build-report.json` records the 3D build tool, contract, per-piece
  bytes/sha256/triangles/vertices/bounds and script paths.
- `NOTICE` records third-party components and licences for the repository as a whole.

Verify the manifest from the repo root:

```bash
python3 - <<'PY'
import hashlib, json, pathlib
m = json.load(open("web/assets/manifest.json"))
bad = [e["path"] for e in m["entries"]
       if hashlib.sha256(pathlib.Path(e["path"]).read_bytes()).hexdigest() != e["sha256"]]
print(f"{len(m['entries'])} entries, {len(bad)} mismatches", *bad)
PY
```

## Inventory (verified at final QA)

| Kind | Count | Location | Licence | Provenance |
|---|---|---|---|---|
| 2D pieces | 13 | `web/assets/pieces/2d/` (`w*/b*` SVGs + sheet PNG) | Project original (GPL-3.0-or-later) | Original SVG/PNG artwork; hashes in `web/assets/manifest.json` |
| Board themes | 8 | `web/assets/board-themes/` (4 themes x SVG + PNG: midnight, linen, tidal, contour) | Project original (GPL-3.0-or-later) | Original artwork; theme tokens in `web/assets/board-themes/` and `web/data/board-themes.json` |
| Icons | 52 | `web/assets/icons/*.svg` | Project original (GPL-3.0-or-later) | Original icon set; manifest entries |
| Brand | 7 | `web/assets/brand/` (wordmark, monogram, app icon) | Project original (GPL-3.0-or-later) | Original brand marks; manifest entries |
| Design tokens/CSS | 5 | `web/styles/tokens.css`, `web/data/*.json` | Project original (GPL-3.0-or-later) | Source package design tokens; manifest entries |
| 3D models | 8 | `web/assets/3d/pieces/{pawn,rook,knight,bishop,queen,king}.glb`, `web/assets/3d/board.glb` | Project original 3D model (GPL-3.0-or-later) | Built with **SolidCraft 0.72.1** (`solidcraft-cli`, headless); contract: glTF 2.0 binary, Y-up, metres, base at y=0, 1 mesh/material per piece, no textures v1; pieces total 21,640 triangles / 0.698 MB; per-model hashes in `build-report.json` |
| Fonts | 4 woff2 | `web/fonts/` (Inter, JetBrains Mono, Merriweather, Montserrat; latin subsets) | SIL OFL 1.1 | Licence texts in `web/fonts/licenses/{Inter,JetBrainsMono,Merriweather,Montserrat}-OFL.txt`; manifest entries |
| Vendored libraries | 9 (+3 harness) | `web/vendor/chess.js` 1.4.0, `web/vendor/three` 0.188.0 | BSD-2-Clause / MIT; axe-core MPL-2.0 (visual harness only, `scripts/visual/vendor/`) | Upstream `LICENSE`/`VERSION` files committed alongside; manifest entries |

No `assets/` top-level directory exists in Wave 1: the canonical manifest is
`web/assets/manifest.json` and the harness assets live in `scripts/visual/vendor/`.
(If `NOTICE` still says `assets/provenance.json`, read that as this manifest.)

## Rules for adding or changing art

1. Create original work with org tooling, or bring in permissive/OFL-licensed work with
   its licence text and upstream source URL/commit recorded.
2. Add or update entries in `web/assets/manifest.json` (`path`, `kind`, `bytes`,
   `sha256`, `source`, `licence`) and keep `counts.total` accurate.
3. 3D pieces: keep the glTF 2.0 contract (Y-up, metres, base at y=0, no textures v1),
   update `web/assets/3d/pieces/build-report.json` with tool/command, bytes, sha256,
   triangles, bounds and script path; keep the GLB budget and fallback path intact.
4. Fonts: ship the woff2 subset plus the matching OFL licence file under
   `web/fonts/licenses/` and record both in the manifest.
5. Update `NOTICE` when a new third-party component or dataset is introduced; keep
   `NOTICE` free of attribution claims for sources not actually used.
6. Run `node --test web/test/assets.test.mjs` (and the full `node --test web/test/*.test.mjs`)
   after asset changes.

## Verification at final QA (2026-12-30, head `0df3a23`)

- `web/assets/manifest.json`: 115 entries (tokens 5, 2D pieces 13, icons 52, brand 7,
  board themes 8, 3D models 8, fonts 4 + 4 licences, vendored libraries 9 + harness 3 +
  markers 2) — 0 mismatches against files on disk.
- The 70-state visual baseline covers all screens/themes, including the 3D board and
  board-theme variants; see `docs/ACCESSIBILITY-AUDIT.md`.
- `NOTICE` points at `web/assets/manifest.json` and `web/assets/3d/pieces/
  build-report.json`; there is no top-level `assets/` directory.

## Maintenance notes

- Keep `web/assets/manifest.json` and `NOTICE` in sync if a top-level `assets/` path is
  ever introduced; do not duplicate provenance records.
- If richer provenance is required, record exact upstream commits/retrieval details for
  the OFL font files and vendored libraries (version and licence files are committed).
- Source-script snapshots referenced from `build-report.json` remain under the frontend
  agent artifact tree, not committed here.
