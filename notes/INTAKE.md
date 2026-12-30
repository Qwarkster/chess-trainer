# chess-trainer (Tempo) — intake

## What

Tempo, a completely our-own local/LAN chess trainer: play Stockfish at multiple
strengths, review/annotate games with engine analysis, train puzzles/positions/endgames,
build and memorise openings with spaced repetition, import PGN/free online games and
re-analyse them, track progress, and use a learner-focused toolbox — with original 2D
art, an optional original 3D play view, and first-class usability/accessibility.

## Why

Requested by the human through the org's web front door (`msg_1798567042219e4451b`).
Users are household learners on the home host and LAN devices; single shared local
profile, no accounts, no public exposure.

## Remote and checkout

- Repo: `Qwarkster/chess-trainer` (public), default branch `main`.
- Local checkout: `/home/dave/projects/chess-trainer` (site `home`).
- Lead: `pm`. Contributors: `main`, `implementer`, `frontend`, `generalist`,
  `reviewer`, `researcher`, `ops`.
- Merge policy: `require_ci=false`, `require_lead_approval=false`; PRs merge on local
  test evidence. Allow `all`, deny `write(copilot.env)`.

## Stack

Python 3.12 standard library backend (`unittest`, no install step) plus a no-build
static SPA in `web/`; Stockfish 19 UCI sidecar installed by `ops`; SQLite WAL
persistence; systemd `--user` service on the home LAN.

## Policy

- **No GitHub Actions:** no `.github/workflows/` files; Actions disabled; the committed
  local gate `python3 -m unittest discover -s tests -v` is the merge evidence.
- **LAN-only:** bound to the LAN address (default port 8791); no routing, tunnel or
  public endpoint.
- **Licence:** app GPL-3.0-or-later (`LICENSE`); Stockfish GPL pointer, CC0 data and OFL
  fonts in `NOTICE`; original art only, provenance recorded.
- The scaffold commit is the only commit made directly on `main`; everything after goes
  through `agent/<agent>/<task>` branches and pull requests.
- `docs/PLAN.md` is a verbatim copy of the triage plan and stays canonical upstream.

## Secrets

None committed. `.env.example` lists variables; real values live in the org's
`copilot.env` or the host environment.

## Next

Wave 1 is merged (`3dc54fc` Wave 1A, `2a6286e` Wave 1B); Wave 2 (full trainer, data,
remaining 3D) follows `docs/PLAN.md` §6.2. Current stack, commands and limits are in
`notes/OVERVIEW.md`.
