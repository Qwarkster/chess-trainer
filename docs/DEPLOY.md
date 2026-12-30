# Deploying Tempo on the home LAN

Status: current (Wave 3 T3.4 redeploy complete) | Owner: `ops` | Date: 2026-12-30

## Summary

Tempo runs as a systemd `--user` service on the home host, bound to `0.0.0.0:8791`
(all IPv4 interfaces; `CHESS_HOST=0.0.0.0`) with Host/Origin allowlist
`localhost,127.0.0.1,::1,192.168.100.204,powerdesk.local,powerdesk`, so
`http://192.168.100.204:8791`, `http://powerdesk.local:8791` and
`http://powerdesk:8791` all answer on the LAN (port 8791 verified free; fallback range
8791-8799). Stockfish 19 is a
pinned, sha256-verified native binary under `vendor/stockfish/` (gitignored) and is
never committed. Deploys use a versioned release directory with a `current` symlink;
rollback is a symlink flip and a service restart. No GitHub Actions, no public
endpoint and no router port-forward. Live on 2026-12-30 after the T3.4 redeploy:
release `0186760` (`origin/main` after PR #12), schema v3, service `active (running)`,
backup timer `active (waiting)`, `Linger=yes`. The previous release `b1015b0` is kept
for rollback.

## Host facts and port allocation

- Host: home host (`powerdesk`), user `dave`, LAN IP `192.168.100.204`, subnet `192.168.100.0/24`.
- Listeners observed in the host namespace 2026-12-29 include 8787, 8790, 8090, 7001,
  6001, 22, 53, 5432 and 631; no listener on 8791-8799 (`ss -ltn`, captured in the W1.3
  probe evidence; L6 LAN/UFW audit artifact `art-20261229-bbcf21` in `Qwarkster/agents`).
  By 2026-12-30, 8790 and 8792 (`towerrpg.service`) are in use; `chess-trainer` remains
  on 8791 and 8793 is free for restore drills.
- Selected service port: **8791** (`CHESS_HOST=0.0.0.0`, `CHESS_PORT=8791`,
  `CHESS_ALLOWED_HOSTS=localhost,127.0.0.1,::1,192.168.100.204,powerdesk.local,powerdesk`).
  Name resolution on the host: `powerdesk` is `127.0.1.1` in `/etc/hosts` (so a single
  LAN-IP bind refuses it), `powerdesk.local` resolves by mDNS to `192.168.100.204`.
  `0.0.0.0` accepts loopback (`127.0.1.1`), the LAN interface and `tailscale0`
  (`100.65.125.62`); other Host names get `403 forbidden_host`. If 8791 is taken later,
  `tools/probe-env.sh` reports the next free port in 8791-8799; update the unit
  environment and the `projects.chess-trainer.services` registry entry (Wave 3 T3.3).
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

From a second LAN device (phone/laptop): `curl -fsS http://powerdesk.local:8791/healthz`
or `curl -fsS http://192.168.100.204:8791/healthz` (use the literal hostname/IP; a device
without DNS/mDNS for `powerdesk` needs one of those). Expect `{"status":"ok",...}`. The
unit binds `0.0.0.0:8791`; `lan-smoke.sh` verifies via `ss` that the listener is either
the exact `HOST:PORT` bind or a wildcard on `PORT` (`0.0.0.0:8791`), and fails on any
other mismatch. `/healthz` reports the schema version plus engine and pool status; on
the current release expect `schema_version=3`, `db=ready` and `engine.ok=true`.

## Deployed host record (2026-12-30, Wave 3 T3.4 redeploy)

| Item | Value |
|---|---|
| Release SHA | `018676004ca4f6915a9daee40c0866ec771900d4` (`origin/main` after PR #12) |
| Previous release | `b1015b0ebc77a68ac10011cde0074545104ee4fa` kept under `releases/` for symlink rollback |
| Release dir / symlink | `/home/dave/projects/chess-trainer-release/releases/0186760...`; `current -> releases/0186760...`; `vendor -> shared/vendor` |
| Stockfish | `shared/vendor/stockfish/stockfish` sha256 `0f83d24cc46d2c66c60f16001af5444873bc112b7d028594513426894c12da19`, `uciok`/`readyok`; unchanged |
| Unit files | `~/.config/systemd/user/chess-trainer.service` updated 2026-12-30 for hostname access (`CHESS_HOST=0.0.0.0`, `CHESS_ALLOWED_HOSTS=...powerdesk.local,powerdesk`) and byte-identical to this branch's `deploy/systemd/chess-trainer.service`; backup units unchanged; `default.target.wants` and `timers.target.wants` symlinks present. The live release `0186760` copy of `deploy/systemd/` and `tools/lan-smoke.sh` still predates this change until the next redeploy (its `lan-smoke.sh` needs `--allow-any-bind` for the wildcard bind) |
| Service | `chess-trainer.service` `active (running)`, `enabled`, MainPID 2319193, `NRestarts=0` after restart |
| Timer | `chess-trainer-backup.timer` `active (waiting)`, `enabled`, next elapse 2026-12-31 03:41:39 EST |
| Linger | `Linger=yes`; `loginctl enable-linger dave` not needed |
| LAN bind | `ss -ltn` shows `0.0.0.0:8791` (all IPv4 interfaces: loopback, `wlx94a67e766502` LAN, `tailscale0`; no IPv6 wildcard listener). The earlier T3.4 bind was explicit `192.168.100.204:8791`, which refused `powerdesk` (127.0.1.1) and any hostname resolving off the LAN IP |
| Host allowlist | `Environment=CHESS_ALLOWED_HOSTS=localhost,127.0.0.1,::1,192.168.100.204,powerdesk.local,powerdesk` in the unit (host unit byte-identical to `deploy/systemd/chess-trainer.service` after `daemon-reload` + restart). Defaults in `server/http/security.py` stay host-generic; the names are config-driven |
| Health | host namespace `/healthz`: HTTP 200 `status=ok db=ready schema_version=3 engine.ok=true`; pools `play`/`analysis` workers alive; `Host: powerdesk.local:8791`, `Host: powerdesk:8791` and `http://powerdesk.local:8791/healthz` all 200 (no `forbidden_host`); an unlisted Host returns 403 `forbidden_host` |
| Deep LAN smoke | updated worktree `tools/lan-smoke.sh --host 192.168.100.204 --port 8791 --deep` in host namespace: all PASS (health schema=3 engine=ok, latency 1 ms, toolbox schema=3, games total=1, games export `tempo.games.v1`, progress export `tempo.progress.v1`, bind wildcard `0.0.0.0:8791` PASS, 0 warnings, exit 0). The release `0186760` copy predates wildcard acceptance and needs `--allow-any-bind` until the next redeploy |
| Opening lookup | live `/api/openings/lookup?play=e4` HTTP 200 `{"eco":"B00","name":"King's Pawn Game","matched":true,...}` in 0.172 s; T3.3 defect fixed by `343bcc4` + #11 |
| Schema migration | v2 -> v3 applied on first start; `maintenance_runs` records `migration` id=1 (`from_version=2`, `to_version=3`, `applied_versions=[3]`); pre-migration backup `pre-migration-v2-20261230T145915520755Z.db` (184320 bytes, sha256 `cc206f99aed4fe13658c186059123dab7028badf3d0007c6a57a33b6586b005d`, `.sha256` sidecar, `integrity_check=ok`) and older `pre-migration-v1-20261230T031546916344Z.db` retained |
| Backup | post-deploy `chess-trainer-backup.service` run: `chess-2026-12-30.db` schema_version=3, size 212992, sha256 `21a2c31fb10f910a3b29910d84cd61d2a264fab6d9cc946c4d63625aed7cc998`, `integrity_check=ok`, identical second copy under `~/backups/chess-trainer/`; games=1, progress event present |
| Restore drill | newest v3 snapshot: port 8793 PASS elapsed 2409 ms (integrity ok tables=19, healthz schema=3, games/openings/progress/engine ok); pre-migration v2 snapshot: port 8793 PASS elapsed 5417 ms (migrated v2->v3, pre-migration backup validated); see `docs/RUNBOOK.md` drill table |
| Seeded data | game `cd3cb0e9a7dc47f8a7588632b337f530`; progress kind `restore_drill` marker `chess-t33-restore-20261230` survived migration and restore drills |
| Second LAN device | **operator confirmation pending** (headless run has no physical phone/laptop): on a LAN phone/laptop run `curl -fsS http://192.168.100.204:8791/healthz` and expect `{"status":"ok",...}`; record the date/result here |
| Reboot check | **operator confirmation pending** (headless run cannot reboot): after the next host reboot verify `systemctl --user is-active chess-trainer.service` -> `active`, `systemctl --user list-timers chess-trainer-backup.timer` shows the next run, and `/healthz` reports `status=ok schema_version=3 engine.ok=true`; enabled units and `Linger=yes` verified before reboot |
| UFW | `/etc/ufw/ufw.conf` `ENABLED=no`; `ufw.service` enabled/active (oneshot); run `sudo ufw status verbose` for rules; if enabled allow SSH then `192.168.100.0/24 -> 8791/tcp` |
| Known defect | **resolved**: legacy opening-lookup HTTP 500 on `b1015b0` is fixed on `0186760` (T3.1 `343bcc4` + #11; live lookup 200 in 0.172 s, no TSV workaround needed). Note: host port 8792 is now `towerrpg.service` (`0.0.0.0:8792`), so the restore drill uses free port 8793 on this host |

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
For the 2026-12-30 v2 -> v3 migration, rolling back to `b1015b0` requires restoring
`~/.local/share/chess-trainer/backups/pre-migration-v2-20261230T145915520755Z.db` first
(sha256 `cc206f99...b005d`); the schema v3 daily snapshot is `chess-2026-12-30.db`
(sha256 `21a2c31f...cc998`).
Stop/disable:

```bash
systemctl --user stop chess-trainer.service
systemctl --user disable --now chess-trainer-backup.timer
```

The backup timer may stay enabled while the service is stopped.

## LAN trust boundary (no port-forward)

- LAN-only: the unit binds `0.0.0.0:8791` (host `ss -ltn` 2026-12-30) so `powerdesk`
  (127.0.1.1 via `/etc/hosts`), `powerdesk.local` (mDNS 192.168.100.204) and the LAN IP
  all answer; the Host/Origin allowlist is
  `localhost,127.0.0.1,::1,192.168.100.204,powerdesk.local,powerdesk`. A wildcard bind
  also listens on `tailscale0` (`100.65.125.62`): that is a private tailnet interface,
  not public exposure, and an unlisted Host such as the raw tailnet IP is rejected. No
  router port-forward, no DMZ, no Tailscale Funnel and no public reverse proxy. UFW was
  found inactive on 2026-12-30 (`/etc/ufw/ufw.conf` `ENABLED=no`), so it was not the
  cause of the LAN failures; if enabled later, allow SSH plus `192.168.100.0/24 ->
  8791/tcp`, and decide whether tailnet stays allowed.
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

- Host redeploy to `0186760`, schema v2 -> v3 migration, deep LAN smoke, backup unit run
  and both restore drills (v3 snapshot and pre-migration v2 snapshot) are complete;
  second-LAN-device `/healthz` and a host reboot check remain operator confirmation steps
  (the headless run has no second device and cannot reboot). Exact operator commands are
  in the deployed host record above.
- The `b1015b0` opening-loader defect is resolved and verified live on `0186760`
  (`/api/openings/lookup?play=e4` HTTP 200 `matched=true` in 0.172 s); no
  `CHESS_OPENINGS_DIR` workaround is needed.
- Registry `projects.chess-trainer.services` (port 8791 + backup service) is registered
  in the paired `Qwarkster/agents` PR; re-flip the release after any later merges, then
  re-run `tools/lan-smoke.sh --deep` and the restore drill. On this host use a free
  restore-drill port (8793; 8792 is occupied by `towerrpg.service`).
- LAN hostname access (`powerdesk.local:8791` / `powerdesk:8791`) is fixed on the host
  unit and in this PR; the operator second-device curl can now use
  `http://powerdesk.local:8791/healthz` or the LAN IP. If another hostname is added
  later, append it to `CHESS_ALLOWED_HOSTS` in the unit (no code change).
