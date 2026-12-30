# Tempo Wave 2 API contract (schema v2)

Contract version: `tempo.api.wave2.v1`. All endpoints are same-origin JSON under
`/api/...`, use the existing `{error:{code,message,details?}}` envelope, require
`Content-Type: application/json` for mutating calls, enforce the Host/Origin/
`Sec-Fetch-Site` allowlist and the JSON body limit (1 MiB; 10 MiB for
`/api/games/import` and `/api/toolbox/pgn`). Routing lives in
`server/wave2_routes.py`; fixtures for mocking live under `tests/fixtures/`.

## Schema v2 (forward-only migration from v1)

New tables: `game_annotations`, `analysis_jobs`, `puzzle_stats`,
`puzzle_attempts`, `repertoire`, `repertoire_cards`, `repertoire_reviews`,
`progress_events`, `import_jobs`, `position_notes`. Opening from a v2 database
creates a verified `VACUUM INTO` snapshot under `<CHESS_DATA_DIR>/backups/
pre-migration-v<old>-<stamp>.db` before applying pending migrations. v1
databases migrate in place preserving all Wave 1 data.

## Analysis and move classification

Pure module: `server/analysis/classify.py`.

- Classes (colour + glyph + label from `tokens/move-classification.json`):
  `best`, `excellent`, `good`, `book`, `inaccuracy`, `mistake`, `blunder`.
- `cp_loss` bands (non-best): excellent `<=20`, good `<=50`, inaccuracy
  `<=100`, mistake `<=250`, blunder `>250` centipawns. A win-probability drop
  band (`0.02 / 0.05 / 0.11 / 0.25`, sigmoid scale `0.00368208`) may escalate
  a move to the worse of the two classes. `is_book=true` yields `book`; a
  played move matching `best_uci` yields `best`; mate scores are converted to
  ±`10000 - |mate|*10` cp for loss calculation.
- Move accuracy: `103.1668 * exp(-0.04354 * win_percent_drop) - 3.1669`,
  clamped to `0..100`; game accuracy is the arithmetic mean per side/overall.
- Evaluations supplied to these endpoints are **White POV** (`{"cp": int}` or
  `{"mate": int}`; an integer is treated as `cp`). Mover perspective is derived
  from `mover` or `fen_before`.

| Method & path | Request | Response |
|---|---|---|
| `POST /api/analysis/classify` | `{moves:[{ply?, uci, mover?, best_uci?, eval_before?, eval_after?, is_book?}]}` or `{move:{...}}` | `{moves:[{ply, classification, label, glyph, color, cp_loss, win_prob_loss, accuracy, mover, played_uci, best_uci, is_book}], accuracy:{white,black,overall}, counts, moves_classified, moves_total}` |
| `POST /api/analysis/moves` | `{game_id, moves?:[{ply, uci, eval_before?, eval_after?, eval_cp?, eval_mate?, bestmove_uci?, is_book?}], evaluations?:[{ply, eval_cp?, eval_mate?, bestmove_uci?, is_book?}], initial_eval?, max_depth?, multipv?}` | `{job_id, status:"completed", game_id, report:{...same report shape}}`; updates `game_moves.classification/cp_loss/bestmove_uci`, `games.analyzed=1`, appends a `game_analysis` progress event and a completed `analysis_jobs` row |
| `GET /api/analysis/jobs?limit=` | — | `{jobs:[{id, game_id, status, params, progress, created_at, finished_at}]}` |
| `GET /api/analysis/jobs/{job_id}` | — | job object; `404 analysis_job_not_found` |

`moves` entries must match the stored mainline ply/uci; without `moves`, stored
`game_moves` evals are used (`eval_cp`/`eval_mate` are the evaluation *after*
that move; the previous move's after-eval is the before-eval).

## Annotations, variations and PGN

Pure tree codec: `server/chess/pgn_tree.py`; service `server/annotations.py`.

Annotation model keyed by mainline `ply` (0 = root/initial position, N =
mainline move N): `{ply, comment, nags:[int], variations:[{"moves":[{"uci",
"san", "comment", "nags", "variations"}]}]}`. Variations attached at ply N are
alternatives to move N starting from the position before move N. PGN export
emits comments/NAGs/recursive RAVs; import parses them back to the same tree.

| Method & path | Request | Response |
|---|---|---|
| `GET /api/games/{id}/annotations` | — | `{game_id, annotations:[...]}` |
| `PUT /api/games/{id}/annotations/{ply}` | `{comment?, nags?, variations?}` (omitted fields keep current values) | annotation object; clearing all fields deletes it (`deleted:true`) |
| `DELETE /api/games/{id}/annotations/{ply}` | — | `{deleted:true, game_id, ply}`; `404 annotation_not_found` |
| `POST /api/games/{id}/variations` | `{action:"add"\|"delete"\|"promote", ply, index?, variation?:{moves:[...]}, moves?:[uci\|san]}` | `{action:"add"\|"delete", annotation}` or `{action:"promote", game_id, promoted_ply, variation_index, moves_count, final_fen, annotations}` |
| `GET /api/games/{id}/pgn` | `?format=pgn\|json` | `application/x-chess-pgn; charset=utf-8` annotated PGN (or `{game_id,pgn}`) |
| `DELETE /api/games/{id}` | — | `{deleted:true, game_id}`; cascades moves/annotations |

`POST /api/games/import` accepts annotated PGNs; parsed annotations are stored
per game and a duplicate import (`sha256` match) updates annotations when the
incoming PGN carries them. Malformed variation moves report a per-game warning
in `errors` without aborting the mainline import.

## Puzzles

Data loader/engine: `server/puzzles.py`. Loads CC0 Lichess CSV/gzip/JSONL from
`CHESS_PUZZLES_PATH` or `data/puzzles*.csv.gz` / `data/puzzles/`. Lichess
semantics: `moves[0]` is the opponent move; the solver position is the FEN after
`moves[0]`; the solution starts at `moves[1]`; opponent replies are automatic.
Alternate mate-in-1 moves are accepted. Elo rating: `K=32`, default user rating
1200, clamped `400..3500`.

| Method & path | Request | Response |
|---|---|---|
| `GET /api/puzzles/next?rating=&rating_band=&themes=&exclude=&source=local` | query filters (theme CSV; band default 200) | `{id, fen, position_fen, moves, opponent_first, solution, rating, rating_deviation, popularity, nb_plays, themes, game_url, opening_tags, source, user_rating, stats}`; `404 puzzle_not_found` when no local data/filter match |
| `GET /api/puzzles/{id}` | — | same detail shape; `404 puzzle_not_found` |
| `POST /api/puzzles/{id}/move` | `{uci, moves_played?:[player_uci...], hints_used?}` | `{puzzle_id, correct, finished, solved, failed, expected_uci, opponent_reply, position_fen, remaining_solution, hints_used}` |
| `POST /api/puzzles/{id}/hint` | `{level:1\|2\|3, moves_played?}` | `{puzzle_id, level, text, piece?, from?, to?, uci?, san?, hints_used, position_fen}` |
| `POST /api/puzzles/{id}/attempt` | `{moves_played?:[], solved?, hints_used?:0..100, time_ms?:int}` | `{attempt_id, puzzle_id, solved, hints_used, time_ms, played, rating_before, rating_after, delta, expected, stats, streak, user_rating_before, user_rating_after}` |

## Openings, repertoire and SRS

Opening index: `server/openings.py` (lazy EPD index over `data/openings/*.tsv`,
exact position + transpositions, longest-prefix matching; `CHESS_OPENINGS_DIR`
override). Repertoire/SRS: `server/repertoire.py`.

- `GET /api/openings/lookup?fen=&play=` returns
  `{eco, name, matched, source:"chess-openings-cc0", ply?}` (`matched:false`
  when unavailable/unmatched); `play` accepts UCI or SAN moves from startpos.
- SRS grades/intervals (minutes): `again=1` (lapse, ease -0.2), `hard=6` (ease
  -0.15), `good=4320` (3 days), `easy=10080` (7 days, ease +0.15); ease
  clamped `1.3..5.0`; `due_at = now + interval`.

| Method & path | Request | Response |
|---|---|---|
| `GET /api/repertoire` | — | `{repertoires:[{id,color,eco,name,moves_uci,notes,card_count,due_count,reviews,lapses,...}], total, drill}` |
| `POST /api/repertoire` | `{color:"white"\|"black", name?, eco?, notes?, moves_uci?\|moves_san?\|moves?}` | repertoire with generated cards; if `name`/`eco` omitted they are filled from the opening index when matched |
| `GET /api/repertoire/{id}` | — | repertoire + `cards:[{id,ply_index,fen,expected_uci,expected_san,interval_min,ease,due_at,reviews,lapses,last_grade}]` |
| `PUT /api/repertoire/{id}` | subset of create fields | updated repertoire; changing moves rebuilds cards |
| `DELETE /api/repertoire/{id}` | — | `{deleted:true, repertoire_id}` |
| `GET /api/repertoire/{id}/cards?due=true&limit=` | — | `{repertoire_id, cards, due_only}` |
| `GET /api/repertoire/cards/due?repertoire_id=&limit=` | — | `{cards, count}` ordered by `due_at ASC` |
| `GET /api/repertoire/stats` | — | drill health: `total_cards, due_cards, learned_cards, learned_ratio, reviews, retention, avg_moves_kept, grades, intervals` |
| `POST /api/repertoire/cards/{card_id}/review` | `{grade:"again"\|"hard"\|"good"\|"easy", now?}` | `{review_id, card, grade, interval_min, interval_text, ease, due_at, created_at, lapse}` |

## Progress aggregates

Module `server/progress.py`; endpoints `GET /api/progress` and
`GET /api/progress/summary` accept `tz_offset_minutes` (-840..840) and optional
`weekly_goal_days` (1..7, default setting 5).

Response shape:

```json
{
  "generated_at": "...", "timezone_offset_minutes": 0, "empty": false,
  "puzzle": {"rating": 1200, "delta_7d": 0, "sparkline": [{"date","rating"}], "attempts": 0, "solved": 0, "accuracy": null},
  "streak": {"current_days": 0, "longest_days": 0, "last_active_date": null},
  "weekly_goal": {"target_days": 5, "completed_days": 0, "ratio": 0, "met": false, "week_start", "week_end", "unit": "days"},
  "plan": [{"id": "daily-puzzle", "due": true, "count": 1, "href": "#/puzzles"}, {"id": "opening-drill", ...}, {"id": "review-last-game", ...}, {"id": "endgame-practice", ...}],
  "recent_games": [{"id","white","black","result","opening","eco","source","analyzed","accuracy","created_at","played_at"}],
  "focus": [{"key","label","value","max","ratio"}],
  "heatmap": {"weeks": 12, "start", "end", "days": [{"date","count","level": 0..4}], "active_days", "total_activity", "text"},
  "stats": {"games": {...}, "puzzles": {...}, "analysis": {"games_analyzed","reports","accuracy_trend","average_accuracy"}, "openings": {...}}
}
```

Activity is the union of `progress_events`, `puzzle_attempts`,
`repertoire_reviews` and `games`. Streaks use local dates at the requested UTC
offset; the current streak counts through today, or yesterday while today has
no activity yet. Day buckets end at `local_today`; the heatmap covers the last
84 local days.

| Method & path | Request | Response |
|---|---|---|
| `POST /api/progress/event` (alias `/events`) | `{kind, payload?:object, occurred_at?:ISO}` | `{id, kind, payload, occurred_at}` |
| `GET /api/progress/events?limit=&kind=` | — | `{events:[{id, kind, payload, occurred_at}]}` |
| `GET /api/progress/export?format=json\|csv&tz_offset_minutes=` | — | `json`: `{schema:"tempo.progress.v1", exported_at, data:<summary>}`; `csv`: header `date,activity_count,puzzle_attempts,puzzle_solved,opening_reviews,games` over the 84 heatmap days |

## Outbound proxies (explorer, tablebase, imports)

Module `server/proxy.py`. Allowlisted hosts: `explorer.lichess.ovh`,
`tablebase.lichess.ovh`, `lichess.org`, `api.chess.com`, `www.chess.com`.
HTTPS-only URLs, no userinfo/port/fragment/path traversal/control chars;
redirects and Chess.com archive URLs are re-validated. Timeout 10 s, response
cap 5 MiB (10 MiB for PGN imports), stdlib `urllib` with proxy env disabled.
Cache lives in `api_cache` with stale fallback: explorer 3 h, tablebase 14 d,
Lichess user games 6 h, Chess.com archives/monthly 12 h. A 429 enforces a
per-source backoff of at least 60 s (`max(60, Retry-After)`) and returns cached
stale data when available. Lichess token is read from `LICHESS_TOKEN` only and
never included in responses. Chess.com user-agent identifies Tempo; requests
are serial with 120 ms spacing.

| Method & path | Request | Response |
|---|---|---|
| `GET /api/explorer?source=masters\|lichess&fen=&play=&ratings=&speeds=&since=&until=&moves=&topGames=&recentGames=&history=` | query | `{source, available, opening:{eco,name}\|null, white, draws, black, moves:[{uci,san,averageRating,white,draws,black,opening}], topGames, recentGames, fetchedAt, stale, fromCache, attribution, not_affiliated, error?}`; 401 on lichess -> `{available:false, reason:"auth_required"}`; 429 -> `{available:false, reason:"rate_limited", retry_after_seconds}` |
| `GET /api/tablebase?fen=` | FEN | `{source:"lichess-api"\|"engine"\|"none", available, fen, category, dtz, precise_dtz, dtm, dtw, dtc, checkmate, stalemate, insufficient_material, moves:[{uci,san,category,dtz,dtm,zeroing,checkmate,stalemate}], fetchedAt, stale, fromCache, fallback?, engine?, reason?, error?}`; >7 pieces -> `available:false, reason:"too_many_pieces"`; upstream failure falls back to a bounded Stockfish search when the engine is installed |
| `POST /api/games/import/lichess` | `{username, max?:1..100, since?, until?, perfType?, rated?}` | `{job_id, status:"completed", source:"lichess", username, imported:[...], errors:[...], fetched_games, stale, fromCache, fetchedAt, attribution}`; 401 `auth_required`, 429 `rate_limited` + `Retry-After` |
| `POST /api/games/import/chesscom` | `{username, months?:1..3}` | `{job_id, status:"completed", source:"chesscom", username, archives, imported:[...], errors:[...], fetched_games, stale, fromCache, fetchedAt, not_affiliated}` |
| `GET /api/import/jobs?limit=` / `GET /api/import/jobs/{job_id}` | — | `{jobs:[...]}` / job `{id, source, status, detail, created_at, finished_at}`; `404 import_job_not_found` |

Imported entries have the `/api/games/import` shape (`game_id`, `headers`,
`result`, `moves_count`, `final_fen`, `source`, `source_url`, `sha256`,
`duplicate`, optional `opening`). Jobs are persisted in `import_jobs` with
`queued -> running -> completed|failed`.

## Toolbox, settings and profile

| Method & path | Request | Response |
|---|---|---|
| `POST /api/toolbox/fen` (alias `/api/toolbox/fen/validate`) | `{fen, action?: "validate"\|"normalize"\|"convert"}` | `{valid:true, fen, canonical_fen, epd, turn, castling:[...], castling_text, en_passant, halfmove, fullmove, legal_moves_count, legal_moves:[{uci,san}], check, checkmate, stalemate, insufficient_material, outcome, action}`; invalid -> `400 invalid_fen` |
| `POST /api/toolbox/pgn` | `{pgn, action?: "validate"\|"normalize"\|"split"\|"convert"}` (10 MiB limit) | `validate`/`normalize`: `{action, valid, count, parsed, games:[{headers,result,moves_count,final_fen,pgn?}], errors:[{index,message}]}`; `split`: `{action:"split", count, games:[{index,pgn}]}`; `convert`: `{action:"convert", valid, parsed, games:[{headers,initial_fen,final_fen,result,moves:[{ply,uci,san,fen_before,fen_after}]}], errors}` |
| `GET /api/toolbox/info` | — | `{app:{name,version,licence,repository}, engine:{ok,available,name,threads,hash_mb,restarts,error,binary,licence,gpl_note}, data:{data_dir,db_path,db_bytes,schema_version,journal_mode,backups:{dir,snapshots,pre_migration_backups,latest_snapshot,latest_pre_migration_backup},openings:{available,files},puzzles:{available,files}}, about}` |
| `GET /api/toolbox/about` | — | `{name, version, licence, engine:{name,licence,note}, data_sources:[{name,licence,usage}], not_affiliated, trademarks}` |
| `GET /api/settings` | — | `{settings:{...}, profile:{...}}` |
| `PUT /api/settings` (also POST) | flat settings object or `{settings:{...}}` (merge; <=200 keys, <=64 KiB JSON) | `{settings:{...}, profile:{...}}`; mirrors into `settings` table and `user_profile.settings_json` |
| `GET /api/profile` / `PUT /api/profile` | `{display_name?, engine_tier?, settings?}` | profile `{id, display_name, puzzle_rating, engine_tier, settings, created_at}` |

## Health and data flags

`GET /healthz` keeps HTTP 200 `status:"ok"` and now reports
`data.openings` true when `data/openings/*.tsv` (or `CHESS_OPENINGS_DIR`) exists
and `data.puzzles` true when `CHESS_PUZZLES_PATH` or `data/puzzles*.csv.gz`
exists. Missing data or engine never fails health; endpoints return typed
errors or degraded `{available:false, reason}` payloads instead.
