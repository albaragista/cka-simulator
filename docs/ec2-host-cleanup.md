# EC2 Host Cleanup Runbook (`t3.small`, 2 GiB RAM)

Safe, threshold-driven cleanup helper to prevent OOM kills and disk exhaustion on the CKA Simulator Ubuntu 24.04 `t3.small` (2 GiB RAM) EC2 production host without touching active core services (`cka-simulator.service`, `nginx`, `docker`, `amazon-ssm-agent`, `cka-alloy.service`, `cka-imds-isolation.service`) or cached `kindest/node:*` images.

## Files

| File | Install Path (EC2) | Purpose |
|---|---|---|
| `infra/ec2-maintenance/host-cleanup.sh` | `/usr/local/sbin/host-cleanup.sh` (`0750 root:root`) | Main threshold-driven cleanup script with `flock` guard, `--dry-run`, and structured logging |
| `infra/ec2-maintenance/cka-host-cleanup.cron` | `/etc/cron.d/cka-host-cleanup` (`0644 root:root`) | Every-15-minute cron schedule example |
| `infra/ec2-maintenance/cka-host-cleanup.service` | `/etc/systemd/system/cka-host-cleanup.service` (`0644 root:root`) | Systemd oneshot unit (alternative to cron) |
| `infra/ec2-maintenance/cka-host-cleanup.timer` | `/etc/systemd/system/cka-host-cleanup.timer` (`0644 root:root`) | Systemd timer firing 5 min post-boot and every 15 min thereafter |

Use **either** cron **or** the systemd timer — not both.

## Key Safety Invariants

1. **Preserves cached `kindest/node:*` images**: Uses `docker image prune -f` (dangling only), never `-a` or `--volumes`, because `packages/backend/src/terminalSandbox.ts` uses `--pull=never`.
2. **Never kills core host services**: Never stops or restarts `cka-simulator.service`, `nginx`, `docker`, `amazon-ssm-agent`, `cka-alloy.service`, or `cka-imds-isolation.service`.
3. **Bounded Docker calls**: Wraps every `docker` command in `timeout` (default `30s`) so a hung `dockerd` cannot stall cron or pile up processes.
4. **Overlap guard**: Uses `flock -n` on `/run/lock/cka-host-cleanup.lock` (with atomic `mkdir` fallback on non-`flock` systems) and exits `0` cleanly when already locked.
5. **Opt-in destructive actions**:
   - Stopping/removing stale `kind` (`label=io.x-k8s.kind.cluster`) or terminal sandbox (`label=cka.sandbox=terminal`) containers is **off by default** (`--stop-stale-kind` / `--remove-stale-kind`).
   - Last-resort `sync && echo 3 > /proc/sys/vm/drop_caches` is **off by default** (`--drop-caches`) and runs only as root when RAM remains at/above threshold after Docker cleanup.
6. **Non-destructive dry run**: `--dry-run` reports exact candidate actions without deleting files, pruning Docker objects, stopping containers, or dropping caches.

## Configuration

CLI flags override environment variables:

| Flag | Environment Variable | Default | Notes |
|---|---|---|---|
| `--dry-run` | `CKA_CLEANUP_DRY_RUN` | `0` | Log actions only |
| `--mem-threshold <1-100>` | `CKA_CLEANUP_MEM_THRESHOLD_PCT` | `80` | Memory used % threshold (`(MemTotal - MemAvailable) / MemTotal`) |
| `--disk-threshold <1-100>` | `CKA_CLEANUP_DISK_THRESHOLD_PCT` | `80` | Disk used % threshold on `--disk-path` |
| `--disk-path <path>` | `CKA_CLEANUP_DISK_PATH` | `/` | Mount checked via `df -P` |
| `--max-container-age-hours <int>` | `CKA_CLEANUP_CONTAINER_MAX_AGE_HOURS` | `24` | Min container age before pruning or stale stop/remove |
| `--max-kind-containers <int>` | `CKA_CLEANUP_MAX_KIND_CONTAINERS` | `0` | Optional running kind/sandbox cap (`0` disables) |
| `--stop-stale-kind` | `CKA_CLEANUP_STOP_STALE_KIND` | `0` | Stop stale kind/sandbox containers under pressure or over cap |
| `--remove-stale-kind` | `CKA_CLEANUP_REMOVE_STALE_KIND` | `0` | Remove stopped stale containers (implies `--stop-stale-kind`) |
| `--journal-max-size <size>` | `CKA_CLEANUP_JOURNAL_MAX_SIZE` | `200M` | `journalctl --vacuum-size` cap when disk >= threshold |
| `--tmp-max-age-days <int>` | `CKA_CLEANUP_TMP_MAX_AGE_DAYS` | `7` | Regular file age for temp dir cleanup when disk >= threshold |
| `--tmp-dirs <d1:d2>` | `CKA_CLEANUP_TMP_DIRS` | `/tmp:/var/tmp` | Excludes `systemd-private-*`, `snap-private-tmp`, `cka-*`, `ssh-*`, `.X11-unix`, `.ICE-unix`, `.font-unix`, `*.lock`, `*.pid` |
| `--drop-caches` | `CKA_CLEANUP_DROP_CACHES` | `0` | Root-only last resort (`sync && echo 3 > /proc/sys/vm/drop_caches`) |
| `--protected-containers <csv>` | `CKA_CLEANUP_PROTECTED_CONTAINERS` | `""` | Exact container names always skipped |
| `--docker-timeout <sec>` | `CKA_CLEANUP_DOCKER_TIMEOUT_SEC` | `30` | Timeout per Docker CLI call |
| `--lock-file <path>` | `CKA_CLEANUP_LOCK_FILE` | `/run/lock/cka-host-cleanup.lock` | Lockfile path (falls back to `${TMPDIR:-/tmp}` if non-root) |
| `--no-logger` | `CKA_CLEANUP_USE_LOGGER` | `1` | Disable `logger` syslog forwarding |

## Manual Verification & Installation (Run on EC2 Only When Approved)

```bash
# Dry-run first (safe, read-only)
sudo /usr/local/sbin/host-cleanup.sh --dry-run

# Option A: Install script + cron
sudo install -m 0750 -o root -g root infra/ec2-maintenance/host-cleanup.sh /usr/local/sbin/host-cleanup.sh
sudo install -m 0644 -o root -g root infra/ec2-maintenance/cka-host-cleanup.cron /etc/cron.d/cka-host-cleanup

# Option B: Install script + systemd timer (preferred for journald visibility & idle I/O scheduling)
sudo install -m 0750 -o root -g root infra/ec2-maintenance/host-cleanup.sh /usr/local/sbin/host-cleanup.sh
sudo install -m 0644 -o root -g root infra/ec2-maintenance/cka-host-cleanup.service /etc/systemd/system/cka-host-cleanup.service
sudo install -m 0644 -o root -g root infra/ec2-maintenance/cka-host-cleanup.timer /etc/systemd/system/cka-host-cleanup.timer
sudo systemctl daemon-reload
sudo systemctl enable --now cka-host-cleanup.timer
```

## Boot-Time Root Cause Fix (`kind` Auto-Restart & `cka-simulator.service` Ordering)

Host cleanup mitigates gradual drift, **not** boot-time OOM storms. On a 2 GiB `t3.small` host, `kind`/lab containers created with Docker's default or `always`/`unless-stopped` restart policy auto-start concurrently with `docker.service` on reboot, causing `etcd` / `containerd` / `local-path-prov` OOM kills and soft-reboot hangs on `docker.service/stop`.

Because of the unit dependency chain in `infra/ec2-ssm/`:
- `cka-imds-isolation.service` declares `After=network-online.target docker.service`
- `cka-simulator.service` (via `ssm-tmpfs.conf`) declares `Requires=cka-ssm-secrets.service cka-imds-isolation.service` and `After=cka-ssm-secrets.service cka-imds-isolation.service`

...a slow or OOM-thrashing `docker.service` delays or blocks `cka-simulator.service` from binding `127.0.0.1:5174`, leaving Nginx returning `502`.

Recommended remediations (apply manually after operator approval):

1. **Disable auto-restart on existing `kind`/lab containers** so they stay stopped across reboots and are started only on demand:
   ```bash
   docker ps -a --filter 'label=io.x-k8s.kind.cluster' --format '{{.ID}} {{.Names}}'
   docker ps -a --filter 'label=io.x-k8s.kind.cluster' -q | xargs -r docker update --restart=no
   ```
   (Do the same for any leftover `cka.sandbox=terminal` containers, or stop/remove stale clusters via `kind delete cluster --name <name>`.)
2. **Prevent future `docker.service/stop` reboot hangs**:
   - Inspect stuck containers and verify container restart policies with:
     `docker inspect -f '{{.Name}} restart={{.HostConfig.RestartPolicy.Name}} status={{.State.Status}}' $(docker ps -aq)`
   - Consider setting a bounded `TimeoutStopSec=30` drop-in on `docker.service` only if graceful shutdown of lab clusters is not required.
3. **Verify `cka-simulator.service` startup ordering post-reboot**:
   - Check `systemctl status cka-imds-isolation.service cka-ssm-secrets.service cka-simulator.service` and `journalctl -u cka-simulator.service -b`.
   - Confirm `cka-simulator.service` is listening on `127.0.0.1:5174` (`curl -fsS http://127.0.0.1:5174/api/health`).
   - Optionally decouple `cka-imds-isolation.service` from blocking `cka-simulator.service` only if you have confirmed IMDS rules are applied before any container runs; do **not** weaken IMDSv2/`DOCKER-USER` isolation.
