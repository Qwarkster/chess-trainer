# Tempo operations runbook

Status: current (Wave 3 T3.4 redeploy finalized) | Owner: `ops` | Date: 2026-12-30

## Summary

Day-2 operations for the Tempo LAN service on the home host: health checks, service
control, file logs, daily backups, restore drill, rollback, port/firewall and the LAN
trust boundary. Live release `0186760` (`current` symlink, schema v3) runs as
`chess-trainer.service` bound to `0.0.0.0:8791` (all IPv4 interfaces; `CHESS_HOST=0.0.0.0`)
with host allowlist `localhost,127.0.0.1,::1,192.168.100.204,powerdesk.local,powerdesk`
(`CHESS_ALLOWED_HOSTS` in the unit). Reachable at `http://192.168.100.204:8791`,
`http://powerdesk.local:8791` and `http://powerdesk:8791`; state under
`~/.local/share/chess-trainer`; no public endpoint and no router port-forward.

## Health and status

Run on the host:

```bash
tools/probe-env.sh
tools/lan-smoke.sh --host 192.168.100.204 --port 8791
curl --noproxy '*' -fsS http://192.168.100.204:8791/healthz
curl --noproxy '*' -fsS http://powerdesk.local:8791/healthz
curl --noproxy '*' -fsS http://powerdesk:8791/healthz
systemctl --user status chess-trainer.service --no-pager
systemctl --user list-timers chess-trainer-backup.timer --no-pager
tail -n 100 ~/.local/share/chess-trainer/logs/chess-trainer.log
# agent sandbox (no direct systemd user bus / private network namespace):
systemd-run --user --wait --pipe --collect /bin/systemctl --user status chess-trainer.service --no-pager
systemd-run --user --wait --pipe --collect tools/lan-smoke.sh --host 192.168.100.204 --port 8791
```

From a second LAN device (phone/laptop): `curl -fsS http://powerdesk.local:8791/healthz`
or `curl -fsS http://192.168.100.204:8791/healthz` (use the literal hostname/IP; a device
that cannot resolve `powerdesk` needs DNS/mDNS or the LAN IP).
Expected `/healthz`: `{"status":"ok","db":"ready","db_detail":{"schema_version":3,...},
"engine":{"ok":true,...}}`.
Host check 2026-12-30 after the T3.4 redeploy: `PASS lan-smoke: GET
http://192.168.100.204:8791/healthz status=200 latency_ms=2 version=0.1.0 db=ready
schema=3 engine=ok (0 warnings)`; `--deep` all PASS (toolbox schema=3, games total=1,
`tempo.games.v1` export, `tempo.progress.v1` export); live `/api/openings/lookup?play=e4`
HTTP 200 `matched=true` in 0.172 s. After the hostname-access change (same day) the
listener is `0.0.0.0:8791`, `Host: powerdesk.local:8791` and `Host: powerdesk:8791` both
return `/healthz` 200, and `lan-smoke.sh --host 192.168.100.204 --port 8791 --deep`
passes with a wildcard-listener PASS. The headless agent run cannot drive a second
physical device or reboot the host, so the second-device curl and reboot check are the
operator confirmation steps recorded in `docs/DEPLOY.md`.
`lan-smoke.sh` fails on non-200, status != ok, `db` missing/error, `engine.ok=false`, or a
listener visible to `ss` that is neither the exact `HOST:PORT` bind nor a wildcard
listener on `PORT` (`0.0.0.0:PORT`; the deployed unit binds `0.0.0.0:8791` so
`powerdesk`, `powerdesk.local` and the LAN IP all answer). On a second device `ss` sees no
local listener and warns only. `probe-env.sh` exits 0 only when
python3, node, cached Chromium, a free port, a writable state dir, the Stockfish binary
(`uciok`/`readyok`) and linger are healthy.

## Service control and logs

```bash
systemctl --user restart chess-trainer.service
systemctl --user stop chess-trainer.service
systemctl --user start chess-trainer.service
systemctl --user daemon-reload          # after editing unit files
```

The agent sandbox cannot reach the user bus directly (`systemctl --user` and `loginctl`
print "Failed to connect to bus"); run these through `systemd-run --user --wait --pipe
--collect <cmd>` or ask the operator. Never use sudo for user units. journald is not
running, so logs are files appended by the units: `~/.local/share/chess-trainer/logs/
chess-trainer.log` and `backup.log` (UMask=0077). The sandbox's `/home/dave/.local/share`
is a private tmpfs, so host state directories (`logs/`, `backups/`, `~/backups/chess-trainer`)
must be created in the host namespace with `systemd-run --user --wait --pipe --collect
/bin/mkdir -p ...` before the first unit start; `StandardOutput=append:` opens the log file
before `ExecStartPre` runs. Rotate with copytruncate when a log exceeds 10 MiB:

```bash
log=~/.local/share/chess-trainer/logs/chess-trainer.log
cp "$log" "$log.1" && : > "$log"
```

## Backups

`chess-trainer-backup.timer` runs daily at 03:40 (`Persistent=true`,
`RandomizedDelaySec=10min`) and starts `chess-trainer-backup.service` ->
`tools/backup.sh`:

1. `PRAGMA wal_checkpoint(TRUNCATE)` on `~/.local/share/chess-trainer/chess.db`.
2. `VACUUM INTO ~/.local/share/chess-trainer/backups/chess-YYYY-MM-DD.db`.
3. `PRAGMA integrity_check` on the snapshot (must be `ok`).
4. Retention: 7 daily / 4 weekly / 3 monthly (union; only `chess-YYYY-MM-DD.db` names).
5. Second copy to `~/backups/chess-trainer/chess-YYYY-MM-DD.db` with sha256 and integrity
   check, same retention; the second copy is mandatory (non-zero exit on failure).

Manual run and dry-run:

```bash
tools/backup.sh --dry-run
tools/backup.sh
tools/backup.sh --db /path/to/chess.db --backup-dir /scratch/backups --second-dir /scratch/second
```

Overrides: `CHESS_DATA_DIR`, `CHESS_DB_PATH`, `CHESS_BACKUP_DIR`,
`CHESS_BACKUP_SECOND_DIR`, `CHESS_BACKUP_KEEP_DAILY/WEEKLY/MONTHLY`, `--log-file`.
Keep `~/backups/chess-trainer` present because the backup unit runs with
`ProtectHome=read-only` and `ReadWritePaths` includes it. Off-host copy: use restic or age
to a second disk/NAS/USB or user-owned storage; never commit snapshots. Local scratch
evidence 2026-12-29: snapshot `chess-2026-12-29.db` sha256 `80b2de42...a537e1`,
`integrity_check=ok`, second copy identical; artifact `backup-scratch.txt`.
Live host evidence 2026-12-30 after the T3.4 redeploy: `chess-trainer-backup.service` run
via `systemctl --user start` produced `~/.local/share/chess-trainer/backups/chess-2026-12-30.db`
(schema_version=3, 212992 bytes, sha256
`21a2c31fb10f910a3b29910d84cd61d2a264fab6d9cc946c4d63625aed7cc998`, `integrity_check=ok`,
games=1, progress event present) and an identical second copy under
`~/backups/chess-trainer/`; timer enabled, next elapse 2026-12-31 03:41:39 EST. The
pre-migration v2 snapshot `pre-migration-v2-20261230T145915520755Z.db` (184320 bytes, sha256
`cc206f99aed4fe13658c186059123dab7028badf3d0007c6a57a33b6586b005d`, `.sha256` sidecar) is
retained in the same backups directory as the rollback point.

## Restore drill

Required after Wave 1 plumbing, after any schema migration, and before DoD sign-off:

```bash
tools/restore-drill.sh --backup-dir ~/.local/share/chess-trainer/backups --port 8793
# or: tools/restore-drill.sh --snapshot FILE --port 8793 [--keep-scratch]
```

On the home host port 8792 is now used by `towerrpg.service` (`0.0.0.0:8792`); pass a free
alternate port such as `8793` (the script default remains 8792 for other hosts).

The script copies the newest `chess-YYYY-MM-DD.db` (or `--snapshot`) to a scratch dir as
`chess.db` (mode 600), runs `PRAGMA integrity_check`, starts
`python3 -m server.app --host 127.0.0.1 --port <chosen>` with `CHESS_DATA_DIR` at the scratch
copy, waits for `/healthz` (`status=ok`, db ready, engine ok), then requires
`GET /api/games`, `GET /api/openings/lookup`, `GET /api/progress/events` and a Stockfish
analysis search (`POST /api/engine/analyze` -> `bestmove`), stops the server, removes the
scratch dir and prints `PASS restore-drill: ... elapsed_ms=...`. Optional expectations
`--expect-game-id`, `--expect-progress-kind`, `--expect-progress-marker` prove seeded data
was restored; `--openings-dir` overrides `CHESS_OPENINGS_DIR`; `--engine-depth` sets the
analysis depth (default 6).

Drill record (append each run):

| Date | Snapshot | Result | Elapsed | Notes |
|---|---|---|---|---|
| 2026-12-29 | scratch DB snapshot (Wave 1 bootstrap server) | PASS: `integrity_check=ok`, `healthz=ok version=0.1.0 db=ready` | 354 ms | `/api/games` and opening lookup skipped (404; not implemented in Wave 1); port 8792; evidence `restore-drill.txt` |
| 2026-12-30 | live `chess-2026-12-30.db` (sha256 `cc206f99...b005d`) | PASS: `integrity_check=ok tables=18`, `healthz=ok db=ready engine=ok`, games=1 expected present, openings matched B00, progress `restore_drill` marker present, engine bestmove `d2d4` depth=6 | 21078 ms | host namespace port 8792, release `current` b1015b0; `--openings-dir` TSV-only workaround for the `b1015b0` opening-loader defect; evidence `restore-drill-host.txt` (historical; defect resolved on `0186760`) |
| 2026-12-30 (T3.4 redeploy) | live `chess-2026-12-30.db` schema v3 (sha256 `21a2c31f...cc998`) | PASS: `integrity_check=ok tables=19`, `healthz=ok db=ready schema=3 engine=ok`, games=1 expected present, openings matched B00, progress `restore_drill` marker present, engine bestmove `e2e4` depth=6 | 2409 ms | host namespace port 8793 (8792 occupied by TowerRPG), release `current` 0186760; no `--openings-dir` workaround needed; expected game `cd3cb0e9a7dc47f8a7588632b337f530`; evidence `agents/ops/artifacts/chess-trainer-wave3-redeploy-2026-12-30/restore-drill-host.txt` |
| 2026-12-30 (migration path) | `pre-migration-v2-20261230T145915520755Z.db` schema v2 (sha256 `cc206f99...b005d`) | PASS: `integrity_check=ok tables=18`, `snapshot_schema=2 migrated_to=3`, `migration_backup=ok` (scratch pre-migration backup validated), `healthz=ok schema=3 engine=ok`, games/openings/progress/engine all ok | 5417 ms | host namespace port 8793, release `current` 0186760; proves restored v2 snapshot migrates cleanly to v3; evidence same `restore-drill-host.txt` |

Re-run after any schema migration or release change with a known progress record, game
listing, opening lookup and engine analysis, and record the result. The 2026-12-30 T3.4
redeploy drills covered the seeded game `cd3cb0e9a7dc47f8a7588632b337f530` and progress
event kind `restore_drill` marker `chess-t33-restore-20261230`. The v3 snapshot drill ran
without `--openings-dir` because the 2026-12-30 `b1015b0` opening-loader defect is fixed
on `0186760` (the earlier row is historical: `b1015b0` returned HTTP 500 when
`data/openings/index.json` was present, so that drill used a TSV-only `--openings-dir`).
The second drill restored the retained pre-migration v2 snapshot into scratch and proved
the automatic v2 -> v3 migration creates and validates its own pre-migration backup.

Real restore (incident or rollback): stop the service; copy the current DB aside with
`cp -p`; copy the chosen snapshot to `~/.local/share/chess-trainer/chess.db`; remove stale
`chess.db-wal` and `chess.db-shm`; start the service; run `tools/lan-smoke.sh`; then run
the drill against the restored state and record it.

## Rollback, port, firewall, trust boundary

- Rollback: symlink flip in `docs/DEPLOY.md` ("Rollback and stop"); verify with
  `tools/lan-smoke.sh`. Migrations are forward-only: retain the pre-migration snapshot
  and restore it before rolling back code that changed the schema.
- Port: 8791 selected 2026-12-29 (free in host `ss -ltn`; fallback 8791-8799 via
  `tools/probe-env.sh`); update the unit env and the Wave 3 registry entry if changed.
  Bind is `0.0.0.0:8791` (wildcard IPv4, host `ss -ltn` 2026-12-30) so the loopback
  name `powerdesk` (127.0.1.1 via `/etc/hosts`), mDNS `powerdesk.local`
  (192.168.100.204) and the LAN IP all answer. The Host/Origin allowlist is
  `localhost,127.0.0.1,::1,192.168.100.204,powerdesk.local,powerdesk`; any other Host gets
  `403 forbidden_host`. A wildcard bind also listens on `tailscale0` (100.65.125.62);
  that is a private tailnet interface, not a public endpoint, and an unlisted Host such as
  the raw tailnet IP is rejected.
- No public exposure: no router port-forward, no DMZ, no Tailscale Funnel, no public
  reverse proxy. Any device on `192.168.100.0/24` can use the unauthenticated trainer;
  LAN scope is not authentication. Firewall finding 2026-12-30 (ops audit
  `agents/ops/artifacts/powerdesk-ufw-lan-audit-2026-12-29.md`): `/etc/ufw/ufw.conf` has
  `ENABLED=no`, so UFW is inactive and was not the cause of either LAN failure;
  `ufw.service` is `enabled` and `active (exited)` (oneshot) but rules need
  `sudo ufw status verbose` (not readable from the agent sandbox). If UFW is enabled,
  allow SSH first, then `192.168.100.0/24 -> 8791/tcp` only (operator, sudo); with the
  `0.0.0.0` bind, also decide whether to allow tailnet or restrict to the LAN subnet.
  See org artifact `art-20261229-bbcf21` and `docs/tailscale-runbook.md` in
  `Qwarkster/agents`, plus `docs/DEPLOY.md`.
- Linger: `loginctl show-user dave -p Linger` must be `yes` (observed `Linger=yes`
  2026-12-29; operator runs `loginctl enable-linger dave` if no) so the user service
  survives logout and reboot.

## Troubleshooting

- Engine missing or handshake fails: run `tools/install-stockfish.sh`, then
  `tools/probe-env.sh`; expect Stockfish 19 `uciok`/`readyok` and binary sha256
  `0f83d24c...`.
- Port busy: `tools/probe-env.sh` selects the next free port in 8791-8799; inspect
  `ss -ltn`.
- `/healthz` reports `db:"missing"`: ensure `~/.local/share/chess-trainer` exists and is
  writable (unit `ExecStartPre` and `ReadWritePaths`); check owner/mode.
- Backup second copy fails: create `~/backups/chess-trainer` and confirm the unit's
  `ReadWritePaths`; run `tools/backup.sh --dry-run` first.
- Sandbox cannot reach the systemd user bus: use
  `systemd-run --user --wait --pipe --collect <cmd>` or operator host steps; never sudo.
- `403 forbidden_host` on `/healthz` or POSTs: the request Host/Origin name is not in
  `CHESS_ALLOWED_HOSTS`; add it to the unit env, `systemctl --user daemon-reload`,
  restart the service, and re-test with `curl -H 'Host: <name>'`.
- `powerdesk:8791` connection refused while `192.168.100.204:8791` works: the host
  resolves `powerdesk` to `127.0.1.1` (`/etc/hosts`), so a bind to the single LAN IP
  never accepts it; use `CHESS_HOST=0.0.0.0` (deployed) or test with the IP/`.local`.
- No GitHub Actions: no `.github/workflows/`; local test evidence in PR bodies.

## Limits and follow-ups

- Host redeploy 2026-12-30 is live on release `0186760` (schema v3); `/healthz`, deep LAN
  smoke, backup and both restore drills are verified from the host namespace. The
  hostname-access fix (`0.0.0.0` bind + `powerdesk.local`/`powerdesk` allowlist) is
  applied to the host unit and verified with `curl` and `lan-smoke.sh --deep`.
  Second-LAN-device `/healthz` and a host reboot check remain operator confirmations (the
  headless run cannot drive another device or reboot); exact commands are in
  `docs/DEPLOY.md`.
- The `b1015b0` opening-lookup defect (HTTP 500 + ~20 s TSV index build) is resolved on
  `0186760` (`343bcc4` + #11): live lookup returns HTTP 200 in 0.172 s; the
  `CHESS_OPENINGS_DIR` TSV-only workaround is no longer needed.
- On this host port 8792 is occupied by `towerrpg.service`; use a free port such as 8793
  for restore drills. Log rotation and off-host restic/age copy are documented operator
  steps, not timer units; registry `projects.chess-trainer.services` is in the paired
  `Qwarkster/agents` PR.
