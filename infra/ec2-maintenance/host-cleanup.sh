#!/usr/bin/env bash
set -euo pipefail
umask 077

# Safe, configurable host-cleanup script for CKA Simulator EC2 (Ubuntu 24.04 t3.small, 2 GiB RAM).
# Prevents OOM kills and disk exhaustion without ever touching active core services
# (cka-simulator.service, nginx, docker, amazon-ssm-agent, cka-alloy.service,
# cka-imds-isolation.service) or removing cached kindest/node:* images (terminalSandbox.ts
# uses --pull=never).
#
# Usage:
#   host-cleanup.sh [options]
#
# All options can also be configured via environment variables (CLI flags override env vars):
#   --dry-run                         CKA_CLEANUP_DRY_RUN=1
#   --mem-threshold <1-100>           CKA_CLEANUP_MEM_THRESHOLD_PCT=80
#   --disk-threshold <1-100>          CKA_CLEANUP_DISK_THRESHOLD_PCT=80
#   --disk-path <path>                CKA_CLEANUP_DISK_PATH=/
#   --max-container-age-hours <int>   CKA_CLEANUP_CONTAINER_MAX_AGE_HOURS=24
#   --max-kind-containers <int>       CKA_CLEANUP_MAX_KIND_CONTAINERS=0   (0 = disabled)
#   --stop-stale-kind                 CKA_CLEANUP_STOP_STALE_KIND=1       (opt-in)
#   --remove-stale-kind               CKA_CLEANUP_REMOVE_STALE_KIND=1     (opt-in; implies --stop-stale-kind)
#   --journal-max-size <size>         CKA_CLEANUP_JOURNAL_MAX_SIZE=200M
#   --tmp-max-age-days <int>          CKA_CLEANUP_TMP_MAX_AGE_DAYS=7
#   --tmp-dirs <dir1:dir2>            CKA_CLEANUP_TMP_DIRS=/tmp:/var/tmp
#   --drop-caches                     CKA_CLEANUP_DROP_CACHES=1           (last resort, root only)
#   --lock-file <path>                CKA_CLEANUP_LOCK_FILE=/run/lock/cka-host-cleanup.lock
#   --protected-containers <csv>      CKA_CLEANUP_PROTECTED_CONTAINERS=""
#   --no-logger                       CKA_CLEANUP_USE_LOGGER=0
#   --docker-timeout <sec>            CKA_CLEANUP_DOCKER_TIMEOUT_SEC=30
#   -h, --help                        Show this help and exit

if [[ "$(id -u)" -eq 0 ]]; then
  export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
fi

# --- Defaults (env-overridable) ---
DRY_RUN="${CKA_CLEANUP_DRY_RUN:-0}"
MEM_THRESHOLD_PCT="${CKA_CLEANUP_MEM_THRESHOLD_PCT:-80}"
DISK_THRESHOLD_PCT="${CKA_CLEANUP_DISK_THRESHOLD_PCT:-80}"
DISK_PATH="${CKA_CLEANUP_DISK_PATH:-/}"
CONTAINER_MAX_AGE_HOURS="${CKA_CLEANUP_CONTAINER_MAX_AGE_HOURS:-24}"
MAX_KIND_CONTAINERS="${CKA_CLEANUP_MAX_KIND_CONTAINERS:-0}"
STOP_STALE_KIND="${CKA_CLEANUP_STOP_STALE_KIND:-0}"
REMOVE_STALE_KIND="${CKA_CLEANUP_REMOVE_STALE_KIND:-0}"
JOURNAL_MAX_SIZE="${CKA_CLEANUP_JOURNAL_MAX_SIZE:-200M}"
TMP_MAX_AGE_DAYS="${CKA_CLEANUP_TMP_MAX_AGE_DAYS:-7}"
TMP_DIRS="${CKA_CLEANUP_TMP_DIRS:-/tmp:/var/tmp}"
DROP_CACHES="${CKA_CLEANUP_DROP_CACHES:-0}"
PROTECTED_CONTAINERS="${CKA_CLEANUP_PROTECTED_CONTAINERS:-}"
DOCKER_BIN="${CKA_CLEANUP_DOCKER_BIN:-docker}"
DOCKER_TIMEOUT_SEC="${CKA_CLEANUP_DOCKER_TIMEOUT_SEC:-30}"
LOG_TAG="${CKA_CLEANUP_LOG_TAG:-cka-host-cleanup}"
USE_LOGGER="${CKA_CLEANUP_USE_LOGGER:-1}"

if [[ -n "${CKA_CLEANUP_LOCK_FILE:-}" ]]; then
  LOCK_FILE="${CKA_CLEANUP_LOCK_FILE}"
elif [[ "$(id -u)" -eq 0 && -d /run/lock ]]; then
  LOCK_FILE="/run/lock/cka-host-cleanup.lock"
else
  LOCK_FILE="${TMPDIR:-/tmp}/cka-host-cleanup.lock"
fi

LOCK_DIR_FALLBACK=""
LOCK_HELD_DIR="0"

usage() {
  cat <<'EOF'
Usage: host-cleanup.sh [options]

Safe, threshold-driven host cleanup for CKA Simulator EC2 (t3.small, 2 GiB RAM).
Preserves core host services (cka-simulator.service, nginx, docker, amazon-ssm-agent,
cka-alloy.service, cka-imds-isolation.service) and cached kindest/node:* images.

Options:
  --dry-run                       Log actions without deleting, stopping, or dropping caches
  --mem-threshold <1-100>         Memory % used trigger threshold (default: 80)
  --disk-threshold <1-100>        Disk % used trigger threshold (default: 80)
  --disk-path <path>              Filesystem path checked for disk usage (default: /)
  --max-container-age-hours <int> Minimum age in hours before containers are eligible (default: 24)
  --max-kind-containers <int>     Optional running kind container cap; 0 disables (default: 0)
  --stop-stale-kind               Stop stale kind/cka-sandbox containers under pressure (opt-in)
  --remove-stale-kind             Remove stale kind/cka-sandbox containers (opt-in; implies --stop-stale-kind)
  --journal-max-size <size>       systemd journal vacuum cap when disk >= threshold (default: 200M)
  --tmp-max-age-days <int>        Min age in days for temp file cleanup when disk >= threshold (default: 7)
  --tmp-dirs <dir1:dir2>          Colon-separated temp dirs to scan (default: /tmp:/var/tmp)
  --drop-caches                   Last-resort sync + drop_caches if RAM remains >= threshold (root only)
  --lock-file <path>              Lockfile path to prevent overlapping runs
  --protected-containers <csv>    Comma-separated container names to always skip
  --docker-timeout <sec>          Per-command timeout for Docker CLI calls (default: 30)
  --no-logger                     Log to stdout/stderr only (skip syslog logger)
  -h, --help                      Show this help and exit
EOF
}

# --- Argument parsing ---
require_value() {
  if [[ $# -lt 2 || -z "${2:-}" ]]; then
    echo "ERROR: option $1 requires a value." >&2
    exit 2
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN="1"
      shift
      ;;
    --mem-threshold)
      require_value "$@"
      MEM_THRESHOLD_PCT="$2"
      shift 2
      ;;
    --disk-threshold)
      require_value "$@"
      DISK_THRESHOLD_PCT="$2"
      shift 2
      ;;
    --disk-path)
      require_value "$@"
      DISK_PATH="$2"
      shift 2
      ;;
    --max-container-age-hours)
      require_value "$@"
      CONTAINER_MAX_AGE_HOURS="$2"
      shift 2
      ;;
    --max-kind-containers)
      require_value "$@"
      MAX_KIND_CONTAINERS="$2"
      shift 2
      ;;
    --stop-stale-kind)
      STOP_STALE_KIND="1"
      shift
      ;;
    --remove-stale-kind)
      STOP_STALE_KIND="1"
      REMOVE_STALE_KIND="1"
      shift
      ;;
    --journal-max-size)
      require_value "$@"
      JOURNAL_MAX_SIZE="$2"
      shift 2
      ;;
    --tmp-max-age-days)
      require_value "$@"
      TMP_MAX_AGE_DAYS="$2"
      shift 2
      ;;
    --tmp-dirs)
      require_value "$@"
      TMP_DIRS="$2"
      shift 2
      ;;
    --drop-caches)
      DROP_CACHES="1"
      shift
      ;;
    --lock-file)
      require_value "$@"
      LOCK_FILE="$2"
      shift 2
      ;;
    --protected-containers)
      require_value "$@"
      PROTECTED_CONTAINERS="$2"
      shift 2
      ;;
    --docker-timeout)
      require_value "$@"
      DOCKER_TIMEOUT_SEC="$2"
      shift 2
      ;;
    --no-logger)
      USE_LOGGER="0"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# If remove-stale-kind was set via env var, ensure stop-stale-kind is also on.
if [[ "$REMOVE_STALE_KIND" == "1" ]]; then
  STOP_STALE_KIND="1"
fi

# --- Validation ---
validate_bool() {
  local name="$1" val="$2"
  if [[ "$val" != "0" && "$val" != "1" ]]; then
    echo "ERROR: $name must be 0 or 1 (got: $val)." >&2
    exit 2
  fi
}

validate_uint() {
  local name="$1" val="$2"
  if [[ ! "$val" =~ ^[0-9]+$ ]]; then
    echo "ERROR: $name must be a non-negative integer (got: $val)." >&2
    exit 2
  fi
}

validate_pct() {
  local name="$1" val="$2"
  validate_uint "$name" "$val"
  if (( val < 1 || val > 100 )); then
    echo "ERROR: $name must be between 1 and 100 (got: $val)." >&2
    exit 2
  fi
}

validate_bool "DRY_RUN" "$DRY_RUN"
validate_bool "STOP_STALE_KIND" "$STOP_STALE_KIND"
validate_bool "REMOVE_STALE_KIND" "$REMOVE_STALE_KIND"
validate_bool "DROP_CACHES" "$DROP_CACHES"
validate_bool "USE_LOGGER" "$USE_LOGGER"
validate_pct "MEM_THRESHOLD_PCT" "$MEM_THRESHOLD_PCT"
validate_pct "DISK_THRESHOLD_PCT" "$DISK_THRESHOLD_PCT"
validate_uint "CONTAINER_MAX_AGE_HOURS" "$CONTAINER_MAX_AGE_HOURS"
validate_uint "MAX_KIND_CONTAINERS" "$MAX_KIND_CONTAINERS"
validate_uint "TMP_MAX_AGE_DAYS" "$TMP_MAX_AGE_DAYS"
validate_uint "DOCKER_TIMEOUT_SEC" "$DOCKER_TIMEOUT_SEC"

if (( DOCKER_TIMEOUT_SEC < 1 )); then
  echo "ERROR: DOCKER_TIMEOUT_SEC must be >= 1." >&2
  exit 2
fi

if [[ ! "$JOURNAL_MAX_SIZE" =~ ^[0-9]+[KMGTP]?$ ]]; then
  echo "ERROR: JOURNAL_MAX_SIZE must match ^[0-9]+[KMGTP]?$ (got: $JOURNAL_MAX_SIZE)." >&2
  exit 2
fi

if [[ ! -d "$DISK_PATH" ]]; then
  echo "ERROR: DISK_PATH does not exist or is not a directory: $DISK_PATH" >&2
  exit 2
fi

# --- Structured logging ---
log_msg() {
  local level="$1"
  shift
  local msg="$*"
  local ts prio
  ts="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  local line="${ts} [${level}] [${LOG_TAG}] ${msg}"

  if [[ "$level" == "ERROR" || "$level" == "WARN" ]]; then
    printf '%s\n' "$line" >&2
  else
    printf '%s\n' "$line"
  fi

  if [[ "$USE_LOGGER" == "1" ]] && command -v logger >/dev/null 2>&1; then
    case "$level" in
      ERROR) prio="err" ;;
      WARN) prio="warning" ;;
      *) prio="info" ;;
    esac
    logger -t "$LOG_TAG" -p "user.${prio}" -- "[${level}] ${msg}" 2>/dev/null || true
  fi
}

# --- Concurrency guard (flock on Linux, atomic mkdir fallback on macOS/non-flock) ---
cleanup_lock() {
  if [[ "$LOCK_HELD_DIR" == "1" && -n "$LOCK_DIR_FALLBACK" && -d "$LOCK_DIR_FALLBACK" ]]; then
    rm -f -- "${LOCK_DIR_FALLBACK}/pid" 2>/dev/null || true
    rmdir -- "$LOCK_DIR_FALLBACK" 2>/dev/null || true
    LOCK_HELD_DIR="0"
  fi
}

acquire_lock() {
  local lock_parent
  lock_parent="$(dirname "$LOCK_FILE")"
  mkdir -p "$lock_parent"

  if command -v flock >/dev/null 2>&1; then
    exec 9>"$LOCK_FILE"
    if ! flock -n 9; then
      log_msg "WARN" "Another instance holds lock ${LOCK_FILE}; skipping overlapping run."
      exit 0
    fi
    printf '%s\n' "$$" >&9
  else
    LOCK_DIR_FALLBACK="${LOCK_FILE}.d"
    if ! mkdir "$LOCK_DIR_FALLBACK" 2>/dev/null; then
      local existing_pid=""
      if [[ -f "${LOCK_DIR_FALLBACK}/pid" ]]; then
        existing_pid="$(cat "${LOCK_DIR_FALLBACK}/pid" 2>/dev/null || true)"
      fi
      if [[ -n "$existing_pid" ]] && kill -0 "$existing_pid" 2>/dev/null; then
        log_msg "WARN" "Another instance (pid=${existing_pid}) holds fallback lock ${LOCK_DIR_FALLBACK}; skipping overlapping run."
        exit 0
      fi
      log_msg "WARN" "Stale fallback lock ${LOCK_DIR_FALLBACK} detected; reclaiming."
      rm -f -- "${LOCK_DIR_FALLBACK}/pid" 2>/dev/null || true
      rmdir -- "$LOCK_DIR_FALLBACK" 2>/dev/null || true
      if ! mkdir "$LOCK_DIR_FALLBACK" 2>/dev/null; then
        log_msg "WARN" "Could not acquire fallback lock ${LOCK_DIR_FALLBACK}; skipping."
        exit 0
      fi
    fi
    printf '%s\n' "$$" > "${LOCK_DIR_FALLBACK}/pid"
    LOCK_HELD_DIR="1"
    trap cleanup_lock EXIT INT TERM
  fi
}

# --- Metrics helpers ---
get_mem_used_pct() {
  if [[ -r /proc/meminfo ]]; then
    awk '
      /^MemTotal:/ { total = $2 }
      /^MemAvailable:/ { avail = $2 }
      END {
        if (total > 0 && avail >= 0) {
          used = total - avail
          if (used < 0) used = 0
          printf "%d\n", int((used * 100) / total)
        }
      }
    ' /proc/meminfo
  elif command -v vm_stat >/dev/null 2>&1 && command -v sysctl >/dev/null 2>&1; then
    # macOS fallback for local dry-run testing
    local total_bytes page_size
    total_bytes="$(sysctl -n hw.memsize 2>/dev/null || echo 0)"
    page_size="$(sysctl -n hw.pagesize 2>/dev/null || echo 4096)"
    vm_stat | awk -v total="$total_bytes" -v ps="$page_size" '
      /^Pages free:/ { gsub(/\./, "", $3); free = $3 }
      /^Pages inactive:/ { gsub(/\./, "", $3); inactive = $3 }
      /^Pages speculative:/ { gsub(/\./, "", $3); spec = $3 }
      END {
        if (total > 0) {
          avail = (free + inactive + spec) * ps
          used = total - avail
          if (used < 0) used = 0
          printf "%d\n", int((used * 100) / total)
        }
      }
    '
  else
    echo ""
  fi
}

get_disk_used_pct() {
  local target="$1"
  df -P "$target" 2>/dev/null | awk 'NR==2 { gsub(/%/, "", $5); print $5 }'
}

# Run Docker CLI with a bounded timeout so a hung dockerd cannot stall cron.
run_docker() {
  if command -v timeout >/dev/null 2>&1; then
    timeout "${DOCKER_TIMEOUT_SEC}" "$DOCKER_BIN" "$@"
  else
    "$DOCKER_BIN" "$@"
  fi
}

is_protected_container() {
  local name="$1"
  if [[ -z "$PROTECTED_CONTAINERS" ]]; then
    return 1
  fi
  local IFS=','
  local entry
  for entry in $PROTECTED_CONTAINERS; do
    entry="${entry#"${entry%%[![:space:]]*}"}"
    entry="${entry%"${entry##*[![:space:]]}"}"
    if [[ -n "$entry" && "$name" == "$entry" ]]; then
      return 0
    fi
  done
  return 1
}

iso_to_epoch() {
  local ts="$1"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$ts" <<'PY'
import sys
from datetime import datetime, timezone

raw = sys.argv[1].strip()
# Handle RFC3339 timestamps with nanoseconds (Docker format)
if raw.endswith("Z"):
    raw = raw[:-1] + "+00:00"
if "." in raw:
    head, rest = raw.split(".", 1)
    tz_idx = max(rest.find("+"), rest.find("-"))
    if tz_idx != -1:
        frac, tz = rest[:tz_idx], rest[tz_idx:]
        raw = f"{head}.{frac[:6]}{tz}"
    else:
        raw = f"{head}.{rest[:6]}"
try:
    dt = datetime.fromisoformat(raw)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    print(int(dt.timestamp()))
except ValueError:
    print("")
PY
  elif date -d "$ts" '+%s' >/dev/null 2>&1; then
    date -d "$ts" '+%s'
  else
    echo ""
  fi
}

# --- Cleanup phases ---
cleanup_docker() {
  local mem_pct="$1"
  local disk_pct="$2"
  local mem_pressure="0"
  local disk_pressure="0"
  [[ -n "$mem_pct" ]] && (( mem_pct >= MEM_THRESHOLD_PCT )) && mem_pressure="1"
  [[ -n "$disk_pct" ]] && (( disk_pct >= DISK_THRESHOLD_PCT )) && disk_pressure="1"

  if ! command -v "$DOCKER_BIN" >/dev/null 2>&1; then
    log_msg "INFO" "Docker binary '${DOCKER_BIN}' not found; skipping Docker cleanup."
    return 0
  fi

  if ! run_docker info >/dev/null 2>&1; then
    log_msg "WARN" "Docker daemon unreachable or timed out (${DOCKER_TIMEOUT_SEC}s); skipping Docker cleanup."
    return 0
  fi

  # 1. Stopped containers older than CONTAINER_MAX_AGE_HOURS
  local stopped_list
  stopped_list="$(run_docker ps -a --filter 'status=exited' --filter 'status=dead' --filter 'status=created' --format '{{.ID}} {{.Names}} {{.CreatedAt}}' 2>/dev/null || true)"
  if [[ -n "$stopped_list" ]]; then
    if [[ "$DRY_RUN" == "1" ]]; then
      local stopped_count
      stopped_count="$(printf '%s\n' "$stopped_list" | wc -l | tr -d ' ')"
      log_msg "DRY-RUN" "Would prune stopped containers older than ${CONTAINER_MAX_AGE_HOURS}h (total stopped currently: ${stopped_count})."
    else
      local prune_out
      prune_out="$(run_docker container prune -f --filter "until=${CONTAINER_MAX_AGE_HOURS}h" 2>&1 || true)"
      log_msg "INFO" "docker container prune (until=${CONTAINER_MAX_AGE_HOURS}h): $(printf '%s' "$prune_out" | tr '\n' ' ')"
    fi
  else
    log_msg "INFO" "No stopped Docker containers found."
  fi

  # 2. Dangling images ONLY (never `-a`, preserving cached kindest/node:* image used with --pull=never)
  if [[ "$DRY_RUN" == "1" ]]; then
    local dangling_count
    dangling_count="$({ run_docker images -f 'dangling=true' -q 2>/dev/null || true; } | wc -l | tr -d ' ')"
    log_msg "DRY-RUN" "Would prune dangling Docker images (count: ${dangling_count}; cached kindest/node:* images preserved)."
  else
    local img_out
    img_out="$(run_docker image prune -f 2>&1 || true)"
    log_msg "INFO" "docker image prune (dangling only): $(printf '%s' "$img_out" | tr '\n' ' ')"
  fi

  # 3. Docker build cache when disk is at/above threshold
  if [[ "$disk_pressure" == "1" ]]; then
    if [[ "$DRY_RUN" == "1" ]]; then
      log_msg "DRY-RUN" "Disk ${disk_pct}% >= ${DISK_THRESHOLD_PCT}%: would run docker builder prune -f --filter until=${CONTAINER_MAX_AGE_HOURS}h."
    else
      local bld_out
      bld_out="$(run_docker builder prune -f --filter "until=${CONTAINER_MAX_AGE_HOURS}h" 2>&1 || true)"
      log_msg "INFO" "docker builder prune (until=${CONTAINER_MAX_AGE_HOURS}h): $(printf '%s' "$bld_out" | tr '\n' ' ')"
    fi
  fi

  # 4. Opt-in stale kind/cka-sandbox container stop/remove under pressure or count cap
  if [[ "$STOP_STALE_KIND" != "1" ]]; then
    log_msg "INFO" "Stale kind/sandbox container enforcement disabled (set --stop-stale-kind or CKA_CLEANUP_STOP_STALE_KIND=1 to enable)."
    return 0
  fi

  local running_kind_ids=""
  local running_kind_count="0"
  running_kind_ids="$(
    {
      run_docker ps -q --filter 'label=io.x-k8s.kind.cluster' 2>/dev/null || true
      run_docker ps -q --filter 'label=cka.sandbox=terminal' 2>/dev/null || true
    } | sort -u | sed '/^$/d'
  )"
  if [[ -n "$running_kind_ids" ]]; then
    running_kind_count="$(printf '%s\n' "$running_kind_ids" | wc -l | tr -d ' ')"
  fi

  local over_cap="0"
  local excess="0"
  if (( MAX_KIND_CONTAINERS > 0 && running_kind_count > MAX_KIND_CONTAINERS )); then
    over_cap="1"
    excess=$(( running_kind_count - MAX_KIND_CONTAINERS ))
  fi

  if [[ "$mem_pressure" == "0" && "$disk_pressure" == "0" && "$over_cap" == "0" ]]; then
    log_msg "INFO" "Running kind/sandbox containers (${running_kind_count}) within thresholds; no stop/remove needed."
    return 0
  fi

  if [[ -z "$running_kind_ids" ]]; then
    log_msg "INFO" "No running kind/sandbox containers found."
    return 0
  fi

  local now_epoch min_age_sec
  now_epoch="$(date -u '+%s')"
  min_age_sec=$(( CONTAINER_MAX_AGE_HOURS * 3600 ))

  # Gather epoch|id|name rows so we process oldest containers first.
  local candidates=""
  local cid cname created_ts created_epoch age_sec
  while IFS= read -r cid; do
    [[ -z "$cid" ]] && continue
    if [[ ! "$cid" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]]; then
      continue
    fi
    cname="$(run_docker inspect --format '{{.Name}}' "$cid" 2>/dev/null | sed 's#^/##' || true)"
    created_ts="$(run_docker inspect --format '{{.Created}}' "$cid" 2>/dev/null || true)"
    if [[ -z "$cname" || -z "$created_ts" ]]; then
      continue
    fi
    if is_protected_container "$cname"; then
      log_msg "INFO" "Skipping protected container: ${cname} (${cid})"
      continue
    fi
    created_epoch="$(iso_to_epoch "$created_ts")"
    if [[ -z "$created_epoch" || ! "$created_epoch" =~ ^[0-9]+$ ]]; then
      log_msg "WARN" "Could not parse Created timestamp for ${cname} (${created_ts}); skipping."
      continue
    fi
    age_sec=$(( now_epoch - created_epoch ))
    if (( age_sec < min_age_sec )); then
      log_msg "INFO" "Keeping active/recent container ${cname} (age=$((age_sec / 3600))h < ${CONTAINER_MAX_AGE_HOURS}h)."
      continue
    fi
    candidates="${candidates}${created_epoch}|${cid}|${cname}|$((age_sec / 3600))"$'\n'
  done <<< "$running_kind_ids"

  if [[ -z "$candidates" ]]; then
    log_msg "INFO" "No stale kind/sandbox containers eligible for stop/remove."
    return 0
  fi

  local acted="0"
  while IFS='|' read -r _epoch cid cname age_h; do
    [[ -z "$cid" ]] && continue
    # If triggered only by MAX_KIND_CONTAINERS (not mem/disk pressure), stop only excess.
    if [[ "$mem_pressure" == "0" && "$disk_pressure" == "0" && "$over_cap" == "1" ]]; then
      if (( acted >= excess )); then
        break
      fi
    fi

    if [[ "$DRY_RUN" == "1" ]]; then
      if [[ "$REMOVE_STALE_KIND" == "1" ]]; then
        log_msg "DRY-RUN" "Would stop and remove stale container ${cname} (${cid}, age=${age_h}h)."
      else
        log_msg "DRY-RUN" "Would stop stale container ${cname} (${cid}, age=${age_h}h)."
      fi
    else
      log_msg "INFO" "Stopping stale container ${cname} (${cid}, age=${age_h}h)..."
      if run_docker stop --time 15 "$cid" >/dev/null 2>&1; then
        log_msg "INFO" "Stopped ${cname} (${cid})."
        if [[ "$REMOVE_STALE_KIND" == "1" ]]; then
          if run_docker rm -f "$cid" >/dev/null 2>&1; then
            log_msg "INFO" "Removed stale container ${cname} (${cid})."
          else
            log_msg "WARN" "Failed to remove stale container ${cname} (${cid})."
          fi
        fi
      else
        log_msg "WARN" "Failed to stop stale container ${cname} (${cid})."
      fi
    fi
    acted=$(( acted + 1 ))
  done < <(printf '%s' "$candidates" | sort -t'|' -k1,1n)
}

cleanup_disk() {
  local disk_pct="$1"
  if [[ -z "$disk_pct" ]]; then
    log_msg "WARN" "Could not determine disk usage for ${DISK_PATH}; skipping disk cleanup."
    return 0
  fi
  if (( disk_pct < DISK_THRESHOLD_PCT )); then
    log_msg "INFO" "Disk usage ${disk_pct}% < ${DISK_THRESHOLD_PCT}% on ${DISK_PATH}; skipping journal/temp cleanup."
    return 0
  fi

  log_msg "WARN" "Disk usage ${disk_pct}% >= ${DISK_THRESHOLD_PCT}% on ${DISK_PATH}; running safe disk cleanup."

  # 1. Vacuum systemd journal logs to JOURNAL_MAX_SIZE
  if command -v journalctl >/dev/null 2>&1; then
    if [[ "$DRY_RUN" == "1" ]]; then
      log_msg "DRY-RUN" "Would run: journalctl --vacuum-size=${JOURNAL_MAX_SIZE}"
    elif [[ "$(id -u)" -ne 0 ]]; then
      log_msg "WARN" "Not running as root; skipping journalctl --vacuum-size=${JOURNAL_MAX_SIZE} (log-only)."
    else
      local jout
      jout="$(journalctl --vacuum-size="${JOURNAL_MAX_SIZE}" 2>&1 || true)"
      log_msg "INFO" "journalctl vacuum (${JOURNAL_MAX_SIZE}): $(printf '%s' "$jout" | tail -n 3 | tr '\n' ' ')"
    fi
  else
    log_msg "INFO" "journalctl not available; skipping journal vacuum."
  fi

  # 2. Carefully clean old regular files in configured temp dirs (never cross mountpoints,
  # never remove systemd private dirs, sandbox/runtime dirs, ssh sockets, or lock/pid files).
  local IFS=':'
  local tdir
  for tdir in $TMP_DIRS; do
    [[ -z "$tdir" ]] && continue
    if [[ ! -d "$tdir" || -L "$tdir" ]]; then
      continue
    fi
    # Refuse obviously unsafe root/system paths.
    case "$tdir" in
      /|/etc|/var|/opt|/run|/usr|/bin|/sbin|/lib|/home|/root)
        log_msg "WARN" "Refusing to clean unsafe directory in TMP_DIRS: ${tdir}"
        continue
        ;;
    esac

    local find_args=(
      "$tdir"
      -xdev
      -mindepth 1
      '('
        -name 'systemd-private-*' -o
        -name 'snap-private-tmp' -o
        -name 'cka-*' -o
        -name 'ssh-*' -o
        -name '.X11-unix' -o
        -name '.ICE-unix' -o
        -name '.font-unix'
      ')' -prune
      -o
      -type f
      -mtime "+${TMP_MAX_AGE_DAYS}"
      ! -name '*.lock'
      ! -name '*.pid'
    )

    if [[ "$DRY_RUN" == "1" ]]; then
      local cand_count
      cand_count="$({ find "${find_args[@]}" -print 2>/dev/null || true; } | wc -l | tr -d ' ')"
      log_msg "DRY-RUN" "Would delete ${cand_count} temp file(s) older than ${TMP_MAX_AGE_DAYS}d in ${tdir}."
    elif [[ "$(id -u)" -ne 0 ]]; then
      log_msg "WARN" "Not running as root; skipping temp file deletion in ${tdir} (log-only)."
    else
      local del_count
      del_count="$({ find "${find_args[@]}" -print -delete 2>/dev/null || true; } | wc -l | tr -d ' ')"
      log_msg "INFO" "Deleted ${del_count} temp file(s) older than ${TMP_MAX_AGE_DAYS}d in ${tdir}."
    fi
  done
}

relieve_memory() {
  local mem_pct="$1"
  if [[ -z "$mem_pct" ]]; then
    log_msg "WARN" "Could not determine memory usage; skipping memory relief."
    return 0
  fi
  if (( mem_pct < MEM_THRESHOLD_PCT )); then
    log_msg "INFO" "Memory usage ${mem_pct}% < ${MEM_THRESHOLD_PCT}%; no memory relief needed."
    return 0
  fi

  log_msg "WARN" "Memory usage ${mem_pct}% >= ${MEM_THRESHOLD_PCT}%."

  # Diagnostic snapshot of top memory consumers (safe, read-only).
  if command -v ps >/dev/null 2>&1; then
    local top_procs
    top_procs="$(ps -eo pid,comm,pmem --sort=-pmem 2>/dev/null | head -n 6 | tr '\n' ';' || ps -axo pid,comm,pmem -m 2>/dev/null | head -n 6 | tr '\n' ';' || true)"
    if [[ -n "$top_procs" ]]; then
      log_msg "INFO" "Top memory processes: ${top_procs}"
    fi
  fi

  if [[ "$DROP_CACHES" != "1" ]]; then
    log_msg "INFO" "Cache drop disabled (last resort only; pass --drop-caches or CKA_CLEANUP_DROP_CACHES=1 to enable)."
    return 0
  fi

  if [[ "$DRY_RUN" == "1" ]]; then
    log_msg "DRY-RUN" "Would run: sync && printf '3\\n' > /proc/sys/vm/drop_caches (root + writable /proc/sys/vm/drop_caches required)."
    return 0
  fi

  if [[ "$(id -u)" -ne 0 ]]; then
    log_msg "WARN" "Not running as root; skipping drop_caches (log-only)."
    return 0
  fi

  if [[ ! -w /proc/sys/vm/drop_caches ]]; then
    log_msg "WARN" "/proc/sys/vm/drop_caches is not writable; skipping cache drop."
    return 0
  fi

  # Last-resort pagecache/dentry/inode drop (may briefly increase disk I/O).
  sync
  printf '3\n' > /proc/sys/vm/drop_caches
  local post_mem
  post_mem="$(get_mem_used_pct)"
  log_msg "INFO" "Dropped Linux caches as last resort (memory before=${mem_pct}%, after=${post_mem:-unknown}%)."
}

main() {
  acquire_lock

  local mem_before disk_before mem_after disk_after
  mem_before="$(get_mem_used_pct)"
  disk_before="$(get_disk_used_pct "$DISK_PATH")"

  log_msg "INFO" "Starting host cleanup (dry_run=${DRY_RUN}, mem=${mem_before:-unknown}%/${MEM_THRESHOLD_PCT}%, disk=${disk_before:-unknown}%/${DISK_THRESHOLD_PCT}% on ${DISK_PATH}, max_age=${CONTAINER_MAX_AGE_HOURS}h, stop_stale_kind=${STOP_STALE_KIND}, remove_stale_kind=${REMOVE_STALE_KIND}, drop_caches=${DROP_CACHES})."

  cleanup_docker "${mem_before:-}" "${disk_before:-}"
  cleanup_disk "${disk_before:-}"

  # Re-measure memory after Docker/disk cleanup before deciding on cache drop.
  mem_after="$(get_mem_used_pct)"
  relieve_memory "${mem_after:-}"

  disk_after="$(get_disk_used_pct "$DISK_PATH")"
  log_msg "INFO" "Completed host cleanup (mem=${mem_after:-unknown}%, disk=${disk_after:-unknown}% on ${DISK_PATH})."
}

main
