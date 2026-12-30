# chess-trainer (Tempo) — data

Status: **final for the Wave 3 tree (T2.3 build, re-verified at T3.4 final QA,
2026-12-30 UTC, head `0df3a23`)**. Machine-readable
provenance, hashes and row counts live in [`data/manifest.json`](../data/manifest.json)
(`schema: tempo.data.v1`, current sha256
`15a2ef48a5f9a36e1b92c65c926fc43516cf0281e8eaaac6ac20061339f15ae9`); this note records
the sources, licences, selection criteria, build/validation commands and runtime rules.
Researcher T2.4 adds an evidence addendum for any licence/terms detail that changes;
the committed datasets below are CC0 1.0.

## What lives where

- `data/manifest.json` — authoritative provenance for both committed datasets
  (`datasets.openings`, `datasets.puzzles`): source URL/commit, licence, attribution,
  retrieval date, counts, sha256/byte sizes, selection and validation metadata.
- `data/openings/` — the five upstream CC0 TSVs (`a.tsv`–`e.tsv`), `COPYING.txt`
  (CC0 1.0 Universal legal code) and the generated EPD index `index.json`
  (`schema: tempo.openings.index.v1`, 862,161 bytes). Presence of this directory
  toggles `/healthz` `data.openings` (currently `true`).
- `data/puzzles/` — committed puzzle subset `puzzles.csv.gz` (30,000 puzzles, gzip
  2,017,654 bytes ≤ 4 MiB budget) and `COPYING.txt` (CC0 1.0 Universal legal code).
  Format is the upstream Lichess CSV columns, header row included:
  `PuzzleId,FEN,Moves,Rating,RatingDeviation,Popularity,NbPlays,Themes,GameUrl,OpeningTags,DailyDate`.
- `web/data/` — small UI configuration JSON (design tokens, board themes, keyboard map,
  move-classification labels), not user data.
- `CHESS_DATA_DIR` (default `~/.local/share/chess-trainer`) — runtime SQLite
  `chess.db` (WAL), backups and logs; runtime `*.db*` and logs are gitignored.
- `docs/PLAN.md` §2.3/§2.4/§6.2 — authoritative scope for data sources and importers.

## Committed datasets (CC0 1.0)

| Dataset | Source | Licence | Retrieved (UTC) | Count | Committed artefacts |
|---|---|---|---|---|---|
| Opening names/ECO | `lichess-org/chess-openings`, commit `468fab651fdf9d85683f1536b60a90c069b45c32`, <https://github.com/lichess-org/chess-openings> | CC0 1.0 | 2026-12-30 | 3,865 rows / 3,865 unique EPD positions | `data/openings/{a,b,c,d,e}.tsv`, `index.json`, `COPYING.txt` |
| Puzzle subset | Lichess puzzle database, <https://database.lichess.org/#puzzles> (`lichess_db_puzzle.csv.zst`) | CC0 1.0 | 2026-12-30 | 30,000 puzzles (from 6,217,718 source rows) | `data/puzzles/puzzles.csv.gz`, `COPYING.txt`, `data/manifest.json` |

### `lichess-org/chess-openings` (CC0 1.0)

Upstream TSVs (`eco<TAB>name<TAB>pgn`) are vendored verbatim and indexed by
`tools/build_openings.py` using the in-house `server.chess` rules engine. Every PGN
move is replayed from the start position and must be SAN-legal; positions are keyed by
EPD (first four FEN fields); transpositions collapse deterministically to one entry
(shortest line, then name, then ECO). Validation proves ECO codes (`A00`–`E99`), name
presence, legal SAN, unique EPDs, file/row hashes and licence/attribution.

| File | Bytes | Rows | SHA-256 |
|---|---:|---:|---|
| `a.tsv` | 67,257 | 823 | `3282e4c9155289a29224f9a85fba0decb46efa35c2fa5e39662d2ac48fb0f793` |
| `b.tsv` | 78,137 | 781 | `1caf6e1d6c95bb98a146d2fbd762aec8509941bc690629a7b32a97a236d7f6e1` |
| `c.tsv` | 132,303 | 1,250 | `ebae9b555b1d2b9384865f6085ee51c30779aa5d4572d447901b43d173a3f571` |
| `d.tsv` | 73,318 | 644 | `1cf4057a8aece94f27bb3f278ad410ee2844831a642364eeceaafa091dbcceda` |
| `e.tsv` | 44,059 | 367 | `c77173d82ed8a4a08605857b2cabf93bdbd18d208c8158c38029ae4fbb6085f7` |
| `index.json` | 862,161 | 3,865 positions | `522d6c5a67c5184290a7d2e8c56aebf1df80e07587adb29e60525d09cc6067ac` |

### Lichess puzzle subset (CC0 1.0)

Full upstream database at retrieval: `lichess_db_puzzle.csv.zst`, **311,006,374 bytes**,
SHA-256 `5ca83388981ff2f480ebc2e18f532bef820ec89312ec0583cd5c19a9d52ef12a`,
**6,217,718 rows** (1,182,147,689 bytes uncompressed). It is downloaded once to a local
staging directory (default `~/.cache/chess-trainer/puzzles/lichess_db_puzzle.csv.zst`,
override with `--staging-dir` or `TEMPO_PUZZLE_STAGING`); staging is **not committed**.
`tools/import_puzzles.py` stream-validates the staging DB, selects a deterministic
subset, writes the gzip plus manifest entry, and can re-validate the committed subset
offline.

Committed subset: `data/puzzles/puzzles.csv.gz`, 30,000 puzzles, 2,017,654 bytes gzip
(5,740,889 bytes uncompressed), gzip SHA-256
`567213475b92dad1737bc649692938662ed16233288ec44d305a75f43a0c0ec6`, uncompressed
SHA-256 `c5132a93269e31b4083a948746f0774c7ff9c362a9ddb08581ac43971511e2da`.

Selection (also recorded in `data/manifest.json` under `datasets.puzzles.selection`):

- 30,000 puzzles, **5,000 in each of six rating bands**: 600–899, 900–1199,
  1200–1499, 1500–1799, 1800–2099, 2100–2400;
- quality gate: `NbPlays >= 100`, `Popularity >= 70`, `RatingDeviation <= 100`,
  2–12 plies (1–6 player moves), at least one theme;
- deterministic per-band choice: smallest big-endian first 8 bytes of
  `sha256(PuzzleId)` wins (reproducible from the same upstream DB, independent of row
  order; 4,151,313 source rows passed the quality gate, 30 candidate rows were skipped
  by semantic validation, final rows sorted by `PuzzleId`);
- every shipped puzzle is deeply validated in `server.chess`: FEN parses; all UCI
  moves are legal in sequence; `Moves[0]` is the opponent's setup move and `Moves[1]`
  starts the solution; the sequence ends on the player's move; `mate`/`mateInN`
  puzzles end in checkmate and `mateInN` has exactly N player moves; `PuzzleId` and
  `(FEN, Moves)` are unique. Gzip is written deterministically (`mtime=0`) and the
  4 MiB gzip cap is enforced by `--validate`.

Puzzle semantics for server/UI consumers (per Lichess docs): `FEN` is the position
**before** the opponent's `Moves[0]`; present the position **after** applying
`Moves[0]`; the player's solution starts at `Moves[1]`; odd indices are opponent
replies; all player moves are only-moves except mate-in-1 alternates. `GameUrl` links
to the source game; `OpeningTags` are present only when the puzzle starts before move
20; `DailyDate` is Unix ms when previously a daily puzzle.

## Commands

All commands are stdlib-only Python from the repo root (zero install). The puzzle
builder needs the `zstd` binary on `PATH` to stream-decompress `.csv.zst` staging
(present on the host; `iter_rows` also supports `.csv`/`.csv.gz` when called directly).
No network is used by `--validate` or `--check`.

```bash
# Openings: re-fetch upstream TSVs (optional), rebuild index + manifest, validate
python3 tools/build_openings.py --fetch --build --check
python3 tools/build_openings.py --check          # offline validation only

# Puzzles: download the full DB once to staging (optional if already staged), then build
python3 tools/import_puzzles.py --download
python3 tools/import_puzzles.py --build --staging-dir "$HOME/.cache/chess-trainer/puzzles"
python3 tools/import_puzzles.py --validate       # offline validation of committed subset + manifest

# Combined data gate used in PR evidence
python3 tools/import_puzzles.py --validate && python3 tools/build_openings.py --check
```

Observed results at this commit:

- `python3 tools/build_openings.py --check` → `opening validation OK: 3865 unique EPD
  positions from 3865 rows; index sha256 522d6c5a67c5184290a7d2e8c56aebf1df80e07587adb29e60525d09cc6067ac`
- `python3 tools/import_puzzles.py --validate` → `puzzle validation OK: 30000 unique
  legal puzzles (2017654 bytes gzip <= 4194304), subset sha256 567213475b92dad1737bc649692938662ed16233288ec44d305a75f43a0c0ec6,
  source CC0-1.0 sha256 5ca83388981ff2f480ebc2e18f532bef820ec89312ec0583cd5c19a9d52ef12a,
  manifest sha256 15a2ef48a5f9a36e1b92c65c926fc43516cf0281e8eaaac6ac20061339f15ae9`
- `--validate` takes ~32 s; `--build` takes ~7–8 min because it stream-validates the
  6.2M-row DB and replays candidate puzzles in the pure-Python rules engine.

## Licences and attribution

- `lichess-org/chess-openings` is released under **CC0 1.0** (“As a collection of facts,
  this data set is in the public domain … released under the CC0 Public Domain
  Dedication”); licence copy at `data/openings/COPYING.txt`.
- Lichess database exports (including puzzles) are **CC0 1.0**; licence copy at
  `data/puzzles/COPYING.txt`. No attribution is required by CC0, but provenance is
  recorded in `data/manifest.json`, this note and `NOTICE`.
- Attribution text recorded in the manifest: “Opening names from
  lichess-org/chess-openings (CC0 1.0).” / “Puzzles and game database exports from
  Lichess (CC0 1.0); subset selected by Tempo.” Tempo is not affiliated with or
  endorsed by Lichess or Chess.com; trademarks belong to their owners.

## Optional online sources (not committed; runtime-cached)

| Source | Terms/caveat | Use in Tempo |
|---|---|---|
| Lichess puzzle API (`/api/puzzle/daily`, `/api/puzzle/{id}`) | Anonymous daily/id; `/api/puzzle/next` requires OAuth `puzzle:read` and must not be used to mass-enumerate | Optional daily/online puzzle; local subset is primary |
| Lichess opening explorer (`/lichess`, `/masters`) | `/lichess` returned 401 anonymously on 2026-12-29 (OAuth2 needed); `/masters` returned 200 anonymously best-effort but spec lists OAuth2; cache ~3 h; do not republish masters DB | Optional online lookup; local EPD index is primary |
| Lichess tablebase API | Optional cached lookup (14 d) | Tablebase hint with Stockfish fallback |
| Lichess / Chess.com user games APIs | Per-service terms; serial, throttled, cached; contact User-Agent; never scrape; Chess.com not affiliated | User-initiated import only |
| Local/generated data | Project original or user-owned | Imported PGNs, user progress, engine analysis |

No runtime fetch occurs at page load for core screens; all online calls are optional,
server-side, timed out, size-capped and cached. T2.4 researcher addendum owns any final
terms wording; anything not listed above follows the researcher evidence brief §2.

## Server/runtime rules and integration

- Every client move/FEN is re-validated server-side through `server/chess`; puzzles
  and openings must be re-validated the same way when the server reads them.
- `/healthz` reports `data:{openings,puzzles}` (both `true` on the final tree). T2.1
  reads `data/manifest.json` (`datasets.puzzles.file.path`, `columns`, `count`) and
  `data/openings/index.json` to serve `/api/openings/lookup` and `/api/puzzles/*`. The
  `index.json` loader (`entries` list + integer `rows` header) was fixed in T3.1
  (`343bcc4`) and covered by regression tests in #11; the 2026-12-30 T3.4 redeploy
  moved the live host to `0186760` (schema v3) and verified `/api/openings/lookup`
  returns HTTP 200 in 172 ms (`notes/OVERVIEW.md`, `docs/DEPLOY.md`).
- Imports of user PGNs remain deduped by canonical-PGN sha256 and stored in SQLite
  with `pgn_z`; the committed CC0 data is read-only seed data, not user state.
- Backup/restore impact: `data/` is reproducible from upstream and is not in the
  runtime SQLite backup set; no schema change in this data PR. Staging DB lives
  outside the repo and can be re-downloaded (311 MB) if lost.

## Provenance checklist (complete for both datasets)

1. Exact upstream URL/commit/licence and licence text copy — recorded in
   `data/manifest.json`, `data/*/COPYING.txt`, `NOTICE` and this note.
2. Retrieval date/method, row counts, compressed/uncompressed sizes and sha256 —
   recorded in the manifest and tables above.
3. Attribution/selection notes — manifest `attribution`, `selection`, `validation`;
   `NOTICE` points at this note; no `web/assets/manifest.json` change needed (data is
   not under `web/`).
4. Importer commands and validation — `tools/build_openings.py`,
   `tools/import_puzzles.py` (`--validate` proves FEN/move legality, semantics,
   uniqueness, gzip budget, checksums, licence/attribution, manifest consistency).
5. Backup/restore impact — none for runtime DB; staging is disposable.

## Known limits / hand-off

- The committed puzzle subset is capped by the 4 MiB gzip budget and a deliberate
  30,000-puzzle balance across six rating bands; `--count` accepts 20,000–50,000 (the
  builder enforces the 4 MiB gzip cap and would need a lower count if a future
  upstream grows rows).
- Full DB is 6.2M puzzles / 1.18 GB uncompressed and is intentionally not committed;
  a full local import is a CLI/admin step, not an app-start task.
- `data/manifest.json` is generated by the two data tools; never hand-edit it. If T2.1
  needs a different runtime schema, derive it from the manifest rather than changing
  the committed CSV columns (keeps upstream compatibility and `--validate` intact).
