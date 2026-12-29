# Agent conventions — chess-trainer (Tempo)

Read this before changing anything in this repository.

## Workflow

- Never commit directly to `main`; it is protected. Branch as `agent/<agent>/<task>`,
  push, and open a pull request.
- Only the project lead (`pm`) merges, and only on local test evidence.
- Keep changes small and reviewable; one concern per pull request.
- Every PR body carries local test evidence: the exact command run, its result line,
  and any artifact paths/digests. There is no CI service (see below).

## Build and test

```bash
python3 -m unittest discover -s tests -v   # local gate; zero install step
python3 -m server.app --port 8791          # run the server on localhost
```

The host has Python 3.12 with the standard library only (no pip/pytest). Keep the
backend stdlib-only; the `web/` front end is plain HTML/CSS/ES modules with no build
step (`node --test` for web contract tests once they exist).

## No GitHub Actions

The org bans GitHub Actions. There must be no `.github/workflows/` files in this repo
and `actions/permissions` stays disabled. Local test evidence in the PR body is the
merge gate (`require_ci: false`).

## Code boundaries

- `server/chess/` — pure rules logic (movegen, FEN, SAN, PGN, perft); no I/O.
- `server/engine/` — Stockfish UCI process I/O (fixed argv, no shell, validated FEN);
  keep it separate from pure logic so rules can be tested without an engine.
- `server/app.py` and `server/` — HTTP/API and persistence (SQLite WAL under the data
  directory); every client move/FEN is re-validated server-side.
- `web/` — static SPA served by the server; `web/test/` holds `node --test` contracts.
- `data/` — committed CC0 data subsets; runtime databases live in the data directory
  (`CHESS_DATA_DIR`, default `~/.local/share/chess-trainer/` on the host), gitignored.
- `assets/` and `web/assets/` — original artwork only, with provenance recorded.

## Secrets

- Never commit credentials. `.env.example` documents the variables; real values live in
  the org's `copilot.env` or the host environment.
- Do not edit `copilot.env` from a run.
- The app is LAN-only: no public endpoint, no runtime CDN/script dependency.

## Original art and licences

- Artwork, pieces, boards, icons, fonts and 3D models must be original to this project
  (created with org tooling) or OFL/permissively licensed with provenance recorded.
- App licence is GPL-3.0-or-later; third-party components are recorded in `NOTICE`.

## Notes

- `notes/README.md` — index of project notes.
- `notes/INTAKE.md` — what/why/policy (written at intake).
- `notes/OVERVIEW.md` — stack, commands, layout, data/backups, secrets.
- `docs/PLAN.md` — authoritative plan (copied from the triage plan at bootstrap).
