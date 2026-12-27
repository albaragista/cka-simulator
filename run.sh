#!/usr/bin/env bash
set -e

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

# Preview deployments may intentionally filter terminal-admin and lockscreen
# settings from the worktree .env. Clear inherited copies first so a stale or
# malformed parent value cannot make the backend fail before it binds :5174;
# a non-preview .env (when present) is still sourced immediately below.
unset CKA_TERMINAL_ADMIN_PASSPHRASE_HASH CKA_TERMINAL_ADMIN_ENABLED
for env_key in "${!CKA_LOCKSCREEN_@}"; do
  unset "$env_key"
done

if [[ -f "$ROOT_DIR/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT_DIR/.env"
  set +a
fi

echo "=== CKA Exam Simulator Launcher ==="
echo "Freeing port 5174 if in use..."
lsof -ti:5174 | xargs kill -9 2>/dev/null || true

echo "Building / verifying TypeScript types..."
npm run typecheck

LOG_DIR="$ROOT_DIR/.cka/logs"
BACKEND_LOG="$LOG_DIR/backend.log"
WEB_LOG="$LOG_DIR/web.log"
MAX_LOG_BYTES=$((10 * 1024 * 1024))

mkdir -p "$LOG_DIR"
chmod 700 "$LOG_DIR"

rotate_log_if_large() {
  local log_file="$1"
  if [[ -f "$log_file" ]]; then
    local size
    size="$(wc -c < "$log_file" | tr -d '[:space:]')"
    if [[ -n "$size" && "$size" -gt "$MAX_LOG_BYTES" ]]; then
      mv -f "$log_file" "${log_file}.1"
      : > "$log_file"
    fi
  else
    : > "$log_file"
  fi
  chmod 600 "$log_file" 2>/dev/null || true
}

rotate_log_if_large "$BACKEND_LOG"
rotate_log_if_large "$WEB_LOG"

echo "Starting backend and frontend dev servers..."
echo "Logs: $BACKEND_LOG and $WEB_LOG"
echo "Press Ctrl+C to stop."

# Run backend and frontend concurrently while teeing to host log files
npm run serve > >(tee -a "$BACKEND_LOG") 2>&1 &
BACKEND_PID=$!

npm run web:dev > >(tee -a "$WEB_LOG") 2>&1 &
WEB_PID=$!

cleanup() {
  echo ""
  echo "Stopping servers..."
  kill "$BACKEND_PID" "$WEB_PID" 2>/dev/null || true
  wait "$BACKEND_PID" "$WEB_PID" 2>/dev/null || true
  lsof -ti:5174 | xargs kill -9 2>/dev/null || true
  exit 0
}

trap cleanup INT TERM

wait
