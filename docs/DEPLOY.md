# Deploying Tempo on the home LAN

Status: current Wave 1 deploy plumbing (final host enablement in Wave 3 T3.3) | Owner: `ops` | Date: 2026-12-29

## Summary

Tempo runs as a systemd `--user` service on the home host, bound to the LAN address
`192.168.100.204:8791` (verified free; fallback range 8791-8799). Stockfish 19 is a
pinned, sha256-verified native binary under `vendor/stockfish/` (gitignored) and is
never committed. Deploys use a versioned release directory with a `current` symlink;
rollback is a symlink flip and a service restart. No GitHub Actions, no public
endpoint and no router port-forward.

## Host facts and port allocation

- Host: home host (`powerdesk`), user `dave`, LAN IP `192.168.100.204`, subnet `192.168.100.0/24`.
- Listeners observed in the host namespace 2026-12-29 include 8787, 8790, 8090, 7001,
  6001, 22, 53, 5432 and 631; no listener on 8791-8799 (`ss -ltn`, captured in the W1.3
  probe evidence; L6 LAN/UFW audit artifact `art-20261229-bbcf21` in `Qwarkster/agents`).
- Selected service port: **8791** (`CHESS_HOST=192.168.100.204`, `CHESS_PORT=8791`).
  If 8791 is taken later, `tools/probe-env.sh` reports the next free port in 8791-8799;
  update the unit environment and the `projects.chess-trainer.services` registry entry
  (Wave 3 T3.3).
- systemd: user units in `~/.config/systemd/user/`; linger is enabled (`Linger=yes`
  observed 2026-12-29). journald is not running, so logs are files in the state dir.
- Paths: release root `~/projects/chess-trainer-release` (`releases/<sha>`,
  `shared/vendor/stockfish`, `current` symlink); state
  `~/.local/share/chess-trainer/{chess.db,backups/,logs/}`; optional secrets env
  `~/.config/chess-trainer/env` (mode 600); second backup copy `~/backups/chess-trainer/`.

## Delivered infrastructure files

- `tools/install-stockfish.sh` - download/verify/install pinned Stockfish 19 (`sf_19`
  Linux x86-64 universal, archive sha256 `9defc0d4...`, binary sha256 `0f83d24c...`),
  `uci` -> `uciok` proof, idempotent re-run, `--archive`/`--dest`/`--force`/`--dry-run`.
- `tools/probe-env.sh` - python3/node/cached Chromium/port/state-dir/engine/linger probe.
- `deploy/systemd/chess-trainer.service`, `chess-trainer-backup.service`,
  `chess-trainer-backup.timer` - hardened unit, daily backup oneshot and timer.
- `tools/backup.sh`, `tools/restore-drill.sh`, `tools/lan-smoke.sh` - backup (WAL
  checkpoint + `VACUUM INTO` + `integrity_check` + retention + verified second copy),
  restore drill on an alternate port, and LAN health/bind smoke.
- `docs/RUNBOOK.md` - day-2 operations, health, logs, backup/restore, rollback and
  trust boundary. `NOTICE` records the Stockfish version/source/sha256/licence.

## Install and deploy (operator host; no sudo for user units)

### 1. Install and prove Stockfish 19

```bash
cd /home/dave/projects/chess-trainer
tools/install-stockfish.sh
tools/probe-env.sh
```

`install-stockfish.sh` downloads `stockfish-linux-x86-64-universal.tar.gz` from release
`sf_19`, verifies archive sha256
`9defc0d4e55d49c65a6d042f3e571a39fcea499ade6dbe741b53b8c65e03611f` and extracted binary
sha256 `0f83d24cc46d2c66c60f16001af5444873bc112b7d028594513426894c12da19`, installs
`vendor/stockfish/{stockfish,Copying.txt,AUTHORS,PROVENANCE.txt}` (gitignored) and checks
`uci`/`isready` -> `uciok`/`readyok`. Re-running is a no-op; `--dry-run` prints the plan.

### 2. Create a release and flip the symlink

```bash
set -e
RELEASE_ROOT="$HOME/projects/chess-trainer-release"
SHA=$(git -C /home/dave/projects/chess-trainer rev-parse origin/main)
mkdir -p "$RELEASE_ROOT/releases/$SHA" "$RELEASE_ROOT/shared/vendor/stockfish" \
  "$HOME/.local/share/chess-trainer/logs" "$HOME/.local/share/chess-trainer/backups" \
  "$HOME/backups/chess-trainer"
git -C /home/dave/projects/chess-trainer archive "$SHA" | tar -x -C "$RELEASE_ROOT/releases/$SHA"
ln -sfn "$RELEASE_ROOT/shared/vendor" "$RELEASE_ROOT/releases/$SHA/vendor"
"$RELEASE_ROOT/releases/$SHA/tools/install-stockfish.sh" --dest "$RELEASE_ROOT/shared/vendor/stockfish"
ln -sfn "releases/$SHA" "$RELEASE_ROOT/current"
```

`git archive` excludes the gitignored `vendor/`, so the release symlinks `vendor` to the
shared pinned engine directory; the unit runs `current/vendor/stockfish/stockfish`. Never
use the working checkout as the running release; keep prior release directories for rollback.

### 3. Install and start the user units

```bash
cp "$RELEASE_ROOT/current/deploy/systemd/chess-trainer.service" \
   "$RELEASE_ROOT/current/deploy/systemd/chess-trainer-backup.service" \
   "$RELEASE_ROOT/current/deploy/systemd/chess-trainer-backup.timer" \
   "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now chess-trainer.service
systemctl --user enable --now chess-trainer-backup.timer
```

Linger must be enabled:

```bash
loginctl show-user dave -p Linger   # expect Linger=yes
loginctl enable-linger dave         # operator step if no
```

The agent sandbox cannot reach the user bus directly (`systemctl --user` and `loginctl`
fail with "Failed to connect to bus"); `systemd-run --user --wait --pipe --collect <cmd>`
reaches the host manager and was used to verify `Linger=yes`. Never use sudo for these steps.

### 4. Verify

```bash
tools/probe-env.sh
tools/lan-smoke.sh --host 192.168.100.204 --port 8791
curl --noproxy '*' -fsS http://192.168.100.204:8791/healthz
```

From a second LAN device (phone/laptop): `curl -fsS http://192.168.100.204:8791/healthz`.
Expect `{"status":"ok",...}`. The unit binds the explicit LAN IP, not `0.0.0.0` and not
loopback. `lan-smoke.sh` verifies via `ss` that the listener is `192.168.100.204:8791`
and fails on a wildcard listener unless `--allow-any-bind` is passed. `/healthz` reports
engine status once the Wave 1A engine manager lands; the bootstrap server reports `db` only.

## Rollback and stop

Symlink rollback (no rebuild):

```bash
ls -1t "$HOME/projects/chess-trainer-release/releases"
PREV=<previous-sha>
ln -sfn "releases/$PREV" "$HOME/projects/chess-trainer-release/current"
systemctl --user restart chess-trainer.service
tools/lan-smoke.sh --host 192.168.100.204 --port 8791
```

Keep the failed release directory until rollback is verified. If the release ran a
forward-only DB migration, restore the pre-migration snapshot first (`docs/RUNBOOK.md`).
Stop/disable:

```bash
systemctl --user stop chess-trainer.service
systemctl --user disable --now chess-trainer-backup.timer
```

The backup timer may stay enabled while the service is stopped.

## LAN trust boundary (no port-forward)

- LAN-only: bind `192.168.100.204:8791` explicitly; do not use `CHESS_HOST=0.0.0.0`
  unless a LAN-only firewall rule is in place. No router port-forward, no DMZ, no
  Tailscale Funnel and no public reverse proxy. A tailnet interface does not receive the
  listener because the bind is the LAN IP.
- Unauthenticated household LAN: any device on `192.168.100.0/24` can reach and use the
  trainer (same norm as OT-Python on 6001; `art-20261229-bbcf21` and
  `docs/tailscale-runbook.md` in `Qwarkster/agents`). LAN scope is not authentication;
  there are no accounts in v1.
- UFW on the host is currently inactive (`/etc/ufw/ufw.conf` ENABLED=no, 2026-12-29
  audit). If UFW is enabled later, allow SSH first, then
  `sudo ufw allow from 192.168.100.0/24 to any port 8791 proto tcp` (operator, sudo);
  never expose 8791 to the internet.
- Request-layer Host/Origin allowlist, CSRF and body limits are implemented server-side
  (`implementer`) and reviewed under `risk:auth-security`.

## Limits and follow-ups

- Final host enablement, a live backup-timer run and second-LAN-device confirmation are
  Wave 3 T3.3 (operator steps above; the agent sandbox only reaches the user manager via
  `systemd-run`).
- Registry `projects.chess-trainer.services` port entry is updated in the Wave 3 T3.3
  `Qwarkster/agents` PR; this Wave 1 PR documents port 8791 and does not edit the registry.
- The bootstrap `/healthz` does not yet report engine/DB details; see `docs/RUNBOOK.md`.
