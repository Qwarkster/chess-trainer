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

Waves 1–3 are merged on `main` through `0df3a23` (2026-12-30): rules/engine/store/API,
the full trainer (Dashboard, Play 2D/3D, Analysis, Puzzles, Openings, Library, Tools,
Settings, About), CC0 data subsets, schema v3 hardening/exports, and the host deploy
with backup/restore runbook. Final independent QA (T3.4) is recorded in
`docs/ACCESSIBILITY-AUDIT.md`; current stack, commands, deploy state and follow-ups are
in `notes/OVERVIEW.md`. Optional deferred items (PWA/Tailscale, restic offsite,
6-piece Syzygy) remain non-blocking per `docs/PLAN.md` §9.
