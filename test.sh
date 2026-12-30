#!/usr/bin/env bash
set -uo pipefail

if [[ $# -lt 1 || -z "${1:-}" ]]; then
  echo "Usage: $0 <repo-dir>" >&2
  exit 1
fi

TARGET_DIR="$1"

if [[ ! -d "$TARGET_DIR" ]]; then
  echo "Error: Directory not found: $TARGET_DIR" >&2
  exit 1
fi

cd -- "$TARGET_DIR"

LOG_DIR="$TARGET_DIR/npm_test_result"
mkdir -p -- "$LOG_DIR"
LOG_FILE="$LOG_DIR/$(date '+%Y-%m-%d_%H-%M-%S').log"

passed=0
failed=0
skipped=0

# Keep unit, topology, and browser tests deterministic when this runner is
# invoked from a shell that has the local/preview/production .env exported.
# Tests provide their own fixtures and explicit env overrides; leaking runtime
# auth, storage, terminal, Neon, or Vite settings makes them depend on the
# operator's running service instead of the checkout under test.
TEST_ENV_UNSET_ARGS=()
while IFS= read -r env_name; do
  case "$env_name" in
    CKA_*|VITE_*|NEON_*|GOOGLE_*|RESEND_*|GRAFANA_*|UPSTASH_*|DATABASE_URL|PORT|HOST)
      TEST_ENV_UNSET_ARGS+=("-u" "$env_name")
      ;;
  esac
done < <(compgen -e)

log() {
  printf '%s\n' "$*" | tee -a "$LOG_FILE"
}

run_step() {
  local name="$1"
  shift

  log ""
  log "==> [$name]"
  if "$@" 2>&1 | tee -a "$LOG_FILE"; then
    log "PASS: $name"
    passed=$((passed + 1))
  else
    local status="${PIPESTATUS[0]}"
    log "FAIL: $name (exit $status)"
    failed=$((failed + 1))
  fi
}

run_isolated_step() {
  local name="$1"
  shift
  if ((${#TEST_ENV_UNSET_ARGS[@]} > 0)); then
    run_step "$name" env "${TEST_ENV_UNSET_ARGS[@]}" "$@"
  else
    run_step "$name" "$@"
  fi
}

log "Workspace: $PWD"
log "Started: $(date '+%Y-%m-%d %H:%M:%S %Z')"
log "Node: $(node --version 2>&1)"
log "npm: $(npm --version 2>&1)"
log "Log: $LOG_FILE"

run_step "Typecheck" npm run typecheck
run_isolated_step "Unit and integration tests" npm test
run_isolated_step "Topology tests" npm run test:topology
run_step "Production build" npm run build

if [[ "${CKA_SKIP_BROWSER:-0}" == "1" ]]; then
  log "SKIP: Browser tests (CKA_SKIP_BROWSER=1)"
  skipped=$((skipped + 1))
else
  if command -v lsof >/dev/null 2>&1 && lsof -nP -iTCP:4174 -sTCP:LISTEN >/dev/null 2>&1; then
    log "FAIL: Playwright browser tests (127.0.0.1:4174 is already occupied; refusing to stop the existing process or user's session)"
    log "Remediation: free port 4174 and rerun, or explicitly set CKA_SKIP_BROWSER=1 to skip this stage"
    failed=$((failed + 1))
  else
    run_isolated_step "Playwright browser tests" npm run test:browser
  fi
fi

run_step "Git diff check" git diff --check

HEALTH_URL="${CKA_HEALTH_URL:-http://127.0.0.1:5174/api/health}"
log ""
log "==> [Health smoke: $HEALTH_URL]"
if curl --fail --silent --show-error --max-time 10 "$HEALTH_URL" 2>&1 | tee -a "$LOG_FILE"; then
  log "PASS: Health smoke"
  passed=$((passed + 1))
else
  local_status="${PIPESTATUS[0]}"
  if [[ "${CKA_REQUIRE_HEALTH:-0}" == "1" ]]; then
    log "FAIL: Health smoke (exit $local_status)"
    failed=$((failed + 1))
  else
    log "SKIP: Health smoke (service unavailable; set CKA_REQUIRE_HEALTH=1 to fail)"
    skipped=$((skipped + 1))
  fi
fi

log ""
log "Summary: passed=$passed failed=$failed skipped=$skipped"
log "Finished: $(date '+%Y-%m-%d %H:%M:%S %Z')"

if [[ "$failed" -gt 0 ]]; then
  log "Result: FAILED"
  exit 1
fi

log "Result: PASSED"
