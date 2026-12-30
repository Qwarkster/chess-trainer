# chess-trainer (Tempo) — data (skeleton)

Status: skeleton written at Wave 1 closeout (2026-12-29); sources and importers land in
Wave 2. Owner: `researcher` with `implementer`; do not invent provenance — fill each
placeholder with a verified commit/release, retrieval date, row count and sha256.

## What lives where

- `data/` — committed CC0 subsets served offline (currently only `.gitkeep`; opening and
  puzzle subsets land in Wave 2). `data/openings/` presence toggles `/healthz`
  `data.openings`.
- `web/data/` — small UI configuration JSON (design tokens, board themes, keyboard map,
  move-classification labels), not user data.
- `CHESS_DATA_DIR` (default `~/.local/share/chess-trainer`) — runtime SQLite `chess.db`
  (WAL, schema v1: `user_profile`, `settings`, `games`, `game_moves`, `analysis_cache`,
  `api_cache`), backups and logs. Runtime `*.db*` and logs are gitignored.
- `docs/PLAN.md` §2.3/§2.4/§6.2 — authoritative scope for data sources and importers.

## Planned sources and licences

| Source | Licence | Notes / placeholder |
|---|---|---|
| `lichess-org/chess-openings` | CC0 1.0 | Opening names/ECO index. Wave 2 importer -> `data/openings/` content. Record upstream commit/tag, retrieval date, row count, sha256. `GET /api/openings/lookup` is a Wave 1 stub returning `{matched:false, source:"chess-openings-cc0"}`. |
| Lichess puzzle subset | CC0 1.0 | Committed gzip subset (plan target 20k–50k puzzles, gzip <= 4 MB) plus a full-DB importer CLI. Record source URL/version, retrieval date, subset count, sha256; document selection criteria. |
| Lichess public API (optional) | Per Lichess terms | User-initiated, cached in `api_cache`; `LICHESS_TOKEN` optional (`.env.example`, commented). Record endpoint rules, cache TTLs and attribution. |
| Chess.com public API (optional) | Per Chess.com terms | User-initiated, cached; record cache TTLs and attribution. Never scrape. No affiliation claim (see `NOTICE`). |
| Lichess masters DB | Best-effort cached | Anonymous `/masters` best-effort with ~3 h cache per plan R6; do not scrape or republish the masters DB. Exact terms still to confirm. |
| Local/generated data | Project original | User games imported from PGN/engine; no third-party data committed without provenance. |

## Import and runtime rules (Wave 1 guarantees)

- Every imported PGN is parsed and validated server-side; games are deduplicated by
  `sha256` and stored with source in `engine|upload|lichess|chesscom` (`pgn_z` is
  zlib-compressed PGN).
- Migrations are forward-only; the store writes a `VACUUM INTO` pre-migration snapshot
  under `<CHESS_DATA_DIR>/backups/`.
- `/healthz` currently reports `data:{openings:false,puzzles:false}` until subsets land.
- No remote fetch at page load for core screens; online lookups are optional,
  user-initiated and cached.

## Provenance checklist for each committed dataset

1. Exact upstream URL, commit/tag and licence file (add a copy under `data/<name>/` if
   redistribution requires it).
2. Retrieval date and method (script/command), row count and compressed/uncompressed
   sizes, sha256 of the committed file(s).
3. Attribution text and any modification/selection notes added to `NOTICE` and this
   note (and `web/assets/manifest.json` only if the file is an asset under `web/`).
4. Importer command and tests that prove parsing, dedupe and licence-safe subsetting.
5. Backup/restore impact (if schema changes, add a migration test and update
   `docs/RUNBOOK.md` drill record).

## Open questions (for Wave 2 `researcher` / `implementer`)

- Final pinned commits/versions, exact row counts and file hashes for the openings and
  puzzle subsets; subset selection criteria and gzip size budget.
- Confirmed licence/terms for optional API use and the masters best-effort cache;
  whether `LICHESS_TOKEN` OAuth is needed for any endpoint.
- Whether full-database import ships as a CLI under `tools/` or `server/`; keep the
  stdlib-only, zero-install constraint.
