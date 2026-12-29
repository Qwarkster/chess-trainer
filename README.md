# chess-trainer (Tempo)

Tempo is a local/LAN chess trainer served from the home host: play Stockfish at
multiple strengths, review and annotate games with engine analysis, train puzzles and
endgames, build and memorise openings with spaced repetition, import PGN/online games,
track progress, and use a learner-focused toolbox — with original 2D art and an optional
original 3D play view. Offline-first, SQLite persistence, LAN-only (no public endpoint).

## Stack

- **Backend:** Python 3.12 standard library only (`ThreadingHTTPServer`, `sqlite3`,
  `subprocess`, `urllib.request`); tests use `unittest` — no install step.
- **Frontend:** static SPA in `web/` (plain HTML/CSS/ES modules, no build step); vendored
  libraries are pinned with licences and sha256.
- **Engine:** native Stockfish 19 UCI sidecar installed under `vendor/stockfish/`
  (gitignored, installed by `ops`).
- **Persistence:** SQLite WAL in the data directory (`CHESS_DATA_DIR`).

## Commands

```bash
python3 -m unittest discover -s tests -v   # local test gate (no install needed)
python3 -m server.app --port 8791          # serve web/ and GET /healthz on localhost
```

The full plan is in `docs/PLAN.md`.

## Layout

- `server/` — HTTP server, API, rules package, engine manager.
- `web/` — static SPA shell (HTML, styles, app modules, assets).
- `tests/` — Python `unittest` suite.
- `data/` — committed CC0 data subsets (runtime DBs are gitignored).
- `docs/` — `PLAN.md` and later deploy/runbook docs.
- `notes/` — intake, overview and index (`notes/README.md`).

## Policy

- No GitHub Actions: there are no `.github/workflows/` files and Actions is disabled.
  The command above is the committed local gate; PRs carry local test evidence.
- LAN-only: bind the LAN address, no public exposure.
- Licence: GPL-3.0-or-later (`LICENSE`); third-party notices in `NOTICE`.
- See `AGENTS.md` for conventions. Work happens on `agent/<agent>/<task>` branches and
  lands through a pull request; `main` is protected.
