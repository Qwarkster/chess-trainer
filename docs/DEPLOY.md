# Deploying Tempo on the home LAN

Status: current (Wave 3 T3.3 host deploy complete) | Owner: `ops` | Date: 2026-12-30

## Summary

Tempo runs as a systemd `--user` service on the home host, bound to the LAN address
`192.168.100.204:8791` (verified free; fallback range 8791-8799). Stockfish 19 is a
pinned, sha256-verified native binary under `vendor/stockfish/` (gitignored) and is
never committed. Deploys use a versioned release directory with a `current` symlink;
rollback is a symlink flip and a service restart. No GitHub Actions, no public
endpoint and no router port-forward. Live on 2026-12-30: release `b1015b0`, service
`active (running)`, backup timer `active (waiting)`, `Linger=yes`.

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
mkdir -p "$RELEASE_ROOT/releases/$SHA" "$RELEASE_ROOT/shared/vendor/stockfish"
# from the agent sandbox, create host state dirs in the host namespace (sandbox
# /home/dave/.local/share is a private tmpfs):
systemd-run --user --wait --pipe --collect /bin/mkdir -p \
  "$HOME/.local/share/chess-trainer/logs" "$HOME/.local/share/chess-trainer/backups" \
  "$HOME/backups/chess-trainer"
git -C /home/dave/projects/chess-trainer archive "$SHA" | tar -x -C "$RELEASE_ROOT/releases/$SHA"
ln -sfn "$RELEASE_ROOT/shared/vendor" "$RELEASE_ROOT/releases/$SHA/vendor"
"$RELEASE_ROOT/releases/$SHA/tools/install-stockfish.sh" --dest "$RELEASE_ROOT/shared/vendor/stockfish"
ln -sfn "releases/$SHA" "$RELEASE_ROOT/current.tmp"
mv -Tf "$RELEASE_ROOT/current.tmp" "$RELEASE_ROOT/current"
```

`StandardOutput=append:` opens `logs/chess-trainer.log` before `ExecStartPre` runs, so
`~/.local/share/chess-trainer/logs` must exist before the first start (a missing host
directory failed with `status=209/STDOUT` on 2026-12-30 until created in the host
namespace).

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
reaches the host manager. Commands used for the 2026-12-30 deploy:

```bash
systemd-run --user --wait --pipe --collect /bin/systemctl --user daemon-reload
systemd-run --user --wait --pipe --collect /bin/systemctl --user enable --now chess-trainer.service
systemd-run --user --wait --pipe --collect /bin/systemctl --user enable --now chess-trainer-backup.timer
systemd-run --user --wait --pipe --collect /bin/systemctl --user reset-failed chess-trainer.service # after fixing missing logs dir
systemd-run --user --wait --pipe --collect loginctl show-user dave -p Linger
```

Never use sudo for these steps. The unit's `StandardOutput=append:` path requires the
host `logs/` directory to exist before the first start (see step 2). On 2026-12-30 a
transient start failure (four restart attempts, `status=209/STDOUT`) was cleared with
`reset-failed` after the host directory was created; the service then started cleanly.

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

## Deployed host record (2026-12-30)

| Item | Value |
|---|---|
| Release SHA | `b1015b0ebc77a68ac10011cde0074545104ee4fa` (`origin/main`) |
| Release dir / symlink | `/home/dave/projects/chess-trainer-release/releases/b1015b0...`; `current -> releases/b1015b0...`; `vendor -> shared/vendor` |
| Stockfish | `shared/vendor/stockfish/stockfish` sha256 `0f83d24cc46d2c66c60f16001af5444873bc112b7d028594513426894c12da19`, `uciok`/`readyok` |
| Unit files | `~/.config/systemd/user/chess-trainer{,-backup}.service`, `chess-trainer-backup.timer`; `default.target.wants` and `timers.target.wants` symlinks created |
| Service | `chess-trainer.service` `active (running)`, `enabled`, MainPID 1659324 (after restart test; initial PID 1642993) |
| Timer | `chess-trainer-backup.timer` `active (waiting)`, `enabled`, next elapse 2026-12-31 03:46:40 EST |
| Linger | `Linger=yes` |
| LAN bind | `ss -ltn` shows `192.168.100.204:8791` only (no wildcard/tailnet listener) |
| Health | host namespace `/healthz`: HTTP 200 `status=ok db=ready engine.ok=true`; `lan-smoke.sh` PASS latency 2ms |
| Backup | `chess-2026-12-30.db` sha256 `cc206f99aed4fe13658c186059123dab7028badf3d0007c6a57a33b6586b005d`, `integrity_check=ok`, second copy identical; games=1, progress_events=1 |
| Restart | `systemctl --user restart chess-trainer.service` -> MainPID 1642993 -> 1659324, health PASS after startup, seeded game/progress persisted |
| Restore drill | `tools/restore-drill.sh` host namespace port 8792 PASS elapsed 21078 ms; see `docs/RUNBOOK.md` drill table |
| Seeded data | game `cd3cb0e9a7dc47f8a7588632b337f530`; progress kind `restore_drill` marker `chess-t33-restore-20261230` |
| Second LAN device | operator check: `curl -fsS http://192.168.100.204:8791/healthz` -> `status=ok` (headless run verified host side only) |
| UFW | `/etc/ufw/ufw.conf` `ENABLED=no`; `ufw.service` enabled/active (oneshot); run `sudo ufw status verbose` for rules; if enabled allow SSH then `192.168.100.0/24 -> 8791/tcp` |
| Known defect | live opening lookup HTTP 500 on `b1015b0` (`server/openings.py:57-58` reads numeric `rows` from `data/openings/index.json` instead of `entries`; TSV build ~20 s); worked around in drill with TSV-only `--openings-dir`; `implementer` owns the fix |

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

- Host deploy, backup unit run, restart survival and restore drill are complete on
  `b1015b0`; second-LAN-device `/healthz` and a reboot check remain operator confirmation
  steps (the headless run has no second device and cannot reboot).
- Known main defect: live opening lookup returns HTTP 500 while `data/openings/index.json`
  is present (loader bug) and the first TSV-based index build takes ~20 s; `implementer`
  owns the fix. Until merged, `CHESS_OPENINGS_DIR` can point at a TSV-only directory.
- Registry `projects.chess-trainer.services` (port 8791 + backup service) lands in the
  paired `Qwarkster/agents` PR; re-flip the release after the opening fix and any later
  merges, then re-run `tools/lan-smoke.sh` and the restore drill.
