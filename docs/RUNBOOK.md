# Tempo operations runbook

Status: current Wave 1 draft (finalized in Wave 3 T3.3) | Owner: `ops` | Date: 2026-12-29

## Summary

Day-2 operations for the Tempo LAN service on the home host: health checks, service
control, file logs, daily backups, restore drill, rollback, port/firewall and the LAN
trust boundary. Service port 8791 on `192.168.100.204`; state under
`~/.local/share/chess-trainer`; release root `~/projects/chess-trainer-release/current`;
no public endpoint and no router port-forward.

## Health and status

Run on the host:

```bash
tools/probe-env.sh
tools/lan-smoke.sh --host 192.168.100.204 --port 8791
curl --noproxy '*' -fsS http://192.168.100.204:8791/healthz
systemctl --user status chess-trainer.service --no-pager
systemctl --user list-timers chess-trainer-backup.timer --no-pager
tail -n 100 ~/.local/share/chess-trainer/logs/chess-trainer.log
```

From a second LAN device (phone/laptop): `curl -fsS http://192.168.100.204:8791/healthz`.
Expected `/healthz`: `{"status":"ok","db":"ok|ready",...}` and, once Wave 1A lands,
`engine.ok:true`. `lan-smoke.sh` fails on non-200, status != ok, `db` missing/error,
`engine.ok=false`, or a listener visible to `ss` that does not match the explicit
`HOST:PORT` bind; on a second device `ss` sees no local listener and warns only.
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
print "Failed to connect to bus"); run these through
`systemd-run --user --wait --pipe --collect <cmd>` or ask the operator. Never use sudo
for user units. journald is not running, so logs are files appended by the units:
`~/.local/share/chess-trainer/logs/chess-trainer.log` and `backup.log` (UMask=0077).
Rotate with copytruncate when a log exceeds 10 MiB:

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

## Restore drill

Required after Wave 1 plumbing, after any schema migration, and before DoD sign-off:

```bash
tools/restore-drill.sh --backup-dir ~/.local/share/chess-trainer/backups --port 8792
# or: tools/restore-drill.sh --snapshot FILE --port 8792 [--keep-scratch]
```

The script copies the newest `chess-YYYY-MM-DD.db` (or `--snapshot`) to a scratch dir as
`chess.db` (mode 600), runs `PRAGMA integrity_check`, starts
`python3 -m server.app --host 127.0.0.1 --port 8792` with `CHESS_DATA_DIR` at the scratch
copy, waits for `/healthz` (`status=ok`, db ready, engine ok when reported), probes
`/api/games` and `/api/openings/lookup` when implemented (404/405/501 = skipped at Wave
1), stops the server, removes the scratch dir and prints
`PASS restore-drill: ... elapsed_ms=...`.

Drill record (append each run):

| Date | Snapshot | Result | Elapsed | Notes |
|---|---|---|---|---|
| 2026-12-29 | scratch DB snapshot (Wave 1 bootstrap server) | PASS: `integrity_check=ok`, `healthz=ok version=0.1.0 db=ready` | 354 ms | `/api/games` and opening lookup skipped (404; not implemented in Wave 1); port 8792; evidence `restore-drill.txt` |

Re-run after Wave 2 API lands with a known progress record, game listing, opening lookup
and engine analysis, and record the result.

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
  LAN scope is not authentication. UFW is inactive (2026-12-29 audit); if enabled later
  allow SSH then `192.168.100.0/24 -> 8791/tcp` only (operator, sudo). See org artifact
  `art-20261229-bbcf21` and `docs/tailscale-runbook.md` in `Qwarkster/agents`, plus
  `docs/DEPLOY.md`.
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

- Final host drill (real DB, known progress record, game list, opening lookup, engine
  analysis, second LAN device, live backup timer run) and registry port entry are Wave 3
  T3.3; this Wave 1 draft proves the scripts on scratch data and verifies host ports and
  linger through the host namespace.
- Log rotation and off-host restic/age copy are documented operator steps, not timer units
  in Wave 1; add them in Wave 3 if desired.
