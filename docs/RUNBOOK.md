# Tempo operations runbook

Status: current (Wave 3 T3.3 finalized) | Owner: `ops` | Date: 2026-12-30

## Summary

Day-2 operations for the Tempo LAN service on the home host: health checks, service
control, file logs, daily backups, restore drill, rollback, port/firewall and the LAN
trust boundary. Live release `b1015b0` (`current` symlink) runs as `chess-trainer.service`
on `192.168.100.204:8791`; state under `~/.local/share/chess-trainer`; no public endpoint
and no router port-forward.

## Health and status

Run on the host:

```bash
tools/probe-env.sh
tools/lan-smoke.sh --host 192.168.100.204 --port 8791
curl --noproxy '*' -fsS http://192.168.100.204:8791/healthz
systemctl --user status chess-trainer.service --no-pager
systemctl --user list-timers chess-trainer-backup.timer --no-pager
tail -n 100 ~/.local/share/chess-trainer/logs/chess-trainer.log
# agent sandbox (no direct systemd user bus / private network namespace):
systemd-run --user --wait --pipe --collect /bin/systemctl --user status chess-trainer.service --no-pager
systemd-run --user --wait --pipe --collect tools/lan-smoke.sh --host 192.168.100.204 --port 8791
```

From a second LAN device (phone/laptop): `curl -fsS http://192.168.100.204:8791/healthz`.
Expected `/healthz`: `{"status":"ok","db":"ready",...,"engine":{"ok":true,...}}`.
Host check 2026-12-30: `PASS lan-smoke ... status=200 latency_ms=2 version=0.1.0 db=ready
engine=ok (0 warnings)`, listener `192.168.100.204:8791`; the headless agent run cannot
drive a second physical device, so the second-device curl is the operator confirmation
step recorded in DEPLOY.md. `lan-smoke.sh` fails on non-200, status != ok, `db`
missing/error, `engine.ok=false`, or a listener visible to `ss` that does not match the
explicit `HOST:PORT` bind; on a second device `ss` sees no local listener and warns only.
`probe-env.sh` exits 0 only when python3, node, cached Chromium, a free port, a writable
state dir, the Stockfish binary (`uciok`/`readyok`) and linger are healthy.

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
Live host evidence 2026-12-30: `chess-trainer-backup.service` run via
`systemctl --user start` produced `~/.local/share/chess-trainer/backups/chess-2026-12-30.db`
(184320 bytes, sha256 `cc206f99aed4fe13658c186059123dab7028badf3d0007c6a57a33b6586b005d`,
`integrity_check=ok`, games=1, progress_events=1) and an identical second copy under
`~/backups/chess-trainer/`; timer enabled, next elapse 2026-12-31 03:46:40 EST.

## Restore drill

Required after Wave 1 plumbing, after any schema migration, and before DoD sign-off:

```bash
tools/restore-drill.sh --backup-dir ~/.local/share/chess-trainer/backups --port 8792
# or: tools/restore-drill.sh --snapshot FILE --port 8792 [--keep-scratch]
```

The script copies the newest `chess-YYYY-MM-DD.db` (or `--snapshot`) to a scratch dir as
`chess.db` (mode 600), runs `PRAGMA integrity_check`, starts
`python3 -m server.app --host 127.0.0.1 --port 8792` with `CHESS_DATA_DIR` at the scratch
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
| 2026-12-30 | live `chess-2026-12-30.db` (sha256 `cc206f99...b005d`) | PASS: `integrity_check=ok tables=18`, `healthz=ok db=ready engine=ok`, games=1 expected present, openings matched B00, progress `restore_drill` marker present, engine bestmove `d2d4` depth=6 | 21078 ms | host namespace port 8792, release `current` b1015b0; `--openings-dir` TSV-only workaround for the known main openings-loader defect below; evidence `restore-drill-host.txt` |

Re-run after Wave 2 API lands with a known progress record, game listing, opening lookup
and engine analysis, and record the result. The 2026-12-30 drill did that with the seeded
game `cd3cb0e9a7dc47f8a7588632b337f530` and progress event kind `restore_drill` marker
`chess-t33-restore-20261230`; `--openings-dir` pointed at
`~/projects/chess-trainer-release/shared/openings-tsv` (a-e TSVs only) because the live
b1015b0 server returns HTTP 500 for opening lookup when `data/openings/index.json` is
present (`server/openings.py:57-58` iterates numeric `rows` instead of `entries`; first
TSV index build also takes ~20 s). `implementer` owns the fix; after it merges, re-flip
the release and re-run the drill without `--openings-dir`.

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
  Bind is explicit `192.168.100.204:8791`, not `0.0.0.0`.
- No public exposure: no router port-forward, no DMZ, no Tailscale Funnel, no public
  reverse proxy. Any device on `192.168.100.0/24` can use the unauthenticated trainer;
  LAN scope is not authentication. UFW 2026-12-30 check: `/etc/ufw/ufw.conf` has
  `ENABLED=no`; `ufw.service` is `enabled` and `active (exited)` (oneshot) but rules need
  `sudo ufw status verbose` (not readable from the agent sandbox). If UFW is enabled,
  allow SSH first, then `192.168.100.0/24 -> 8791/tcp` only (operator, sudo); the service
  binds the explicit LAN IP, not `0.0.0.0`. See org artifact `art-20261229-bbcf21` and
  `docs/tailscale-runbook.md` in `Qwarkster/agents`, plus `docs/DEPLOY.md`.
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
- No GitHub Actions: no `.github/workflows/`; local test evidence in PR bodies.

## Limits and follow-ups

- Host deploy 2026-12-30 is live on release `b1015b0`; `/healthz` is verified from the
  host namespace. Second-LAN-device `/healthz` and a host reboot check remain operator
  confirmations (the headless run cannot drive another device or reboot).
- Known main defect: live opening lookup HTTP 500 + ~20 s first index build (see Restore
  drill); `implementer` owns the `server/openings.py` fix. Workaround for the current
  release is `CHESS_OPENINGS_DIR` pointing at a TSV-only directory.
- Log rotation and off-host restic/age copy are documented operator steps, not timer units;
  registry `projects.chess-trainer.services` is in the paired `Qwarkster/agents` PR.
