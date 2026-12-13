#!/usr/bin/env bash
set -e

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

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

echo "Starting backend and frontend dev servers..."
echo "Press Ctrl+C to stop."

# Run backend and frontend concurrently
npm run serve &
BACKEND_PID=$!

npm run web:dev &
WEB_PID=$!

cleanup() {
  echo ""
  echo "Stopping servers..."
  kill $BACKEND_PID $WEB_PID 2>/dev/null || true
  lsof -ti:5174 | xargs kill -9 2>/dev/null || true
  exit 0
}

trap cleanup INT TERM

wait
