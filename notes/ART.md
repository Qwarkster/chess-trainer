# chess-trainer (Tempo) — art and provenance (skeleton)

Status: Wave 1 artwork and assets are in the tree with machine-readable provenance;
remaining art/3D work lands in Wave 2–3. Policy: everything in `web/assets/` is either
original to this project (GPL-3.0-or-later) or permissively/OFL licensed with licence
text and provenance recorded. No remote fonts/images; assets load locally from `/assets`.

## Canonical provenance record

- `web/assets/manifest.json` (`schema: tempo.assets.v1`, generated 2026-12-29, source
  package `agents/frontend/artifacts/chess-trainer-design`) records **115 entries** with
  `path`, `kind`, `bytes`, `sha256`, `source` and `licence`. Verified at Wave 1
  closeout: 0 missing files, 0 sha256/size mismatches.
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

## Inventory (Wave 1)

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

## Open items (Wave 2–3 placeholders)

- Record the exact upstream commits/retrieval details for the OFL font files and
  vendored libraries in the manifest/`NOTICE` if richer provenance is required (version
  and licence files are already committed).
- Wave 2–3 art: remaining 3D sets/board detail, textures if adopted, mockups/visual
  baselines, and source-script snapshots referenced from `build-report.json` (currently
  under the frontend agent artifact tree, not committed here).
- Keep `web/assets/manifest.json` and `NOTICE` in sync if a top-level `assets/` path is
  ever introduced; do not duplicate provenance records.
