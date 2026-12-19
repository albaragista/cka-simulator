#!/usr/bin/env bash
set -euo pipefail

# Vercel ignoreCommand exit-code contract (inverted):
#   exit 0 = SKIP Vercel build
#   exit 1 = PROCEED with Vercel build

PREV_SHA="${VERCEL_GIT_PREVIOUS_SHA:-}"
TARGET_SHA="${VERCEL_GIT_COMMIT_SHA:-HEAD}"
ZERO_SHA="0000000000000000000000000000000000000000"

if [[ -z "$PREV_SHA" || "$PREV_SHA" == "$ZERO_SHA" ]]; then
  echo "[vercel-ignore-build] VERCEL_GIT_PREVIOUS_SHA is empty or zero (${PREV_SHA:-empty}); proceeding with Vercel build."
  exit 1
fi

if [[ "$PREV_SHA" == -* || "$TARGET_SHA" == -* ]]; then
  echo "[vercel-ignore-build] Refusing flag-like commit ref; proceeding with Vercel build."
  exit 1
fi

if ! git rev-parse --verify --quiet "${PREV_SHA}^{commit}" >/dev/null 2>&1; then
  echo "[vercel-ignore-build] Previous commit ${PREV_SHA} is unreachable in local git history; proceeding with Vercel build."
  exit 1
fi

if ! git rev-parse --verify --quiet "${TARGET_SHA}^{commit}" >/dev/null 2>&1; then
  echo "[vercel-ignore-build] Target commit ${TARGET_SHA} is unreachable in local git history; proceeding with Vercel build."
  exit 1
fi

if git diff --quiet "$PREV_SHA" "$TARGET_SHA" -- \
  apps/ \
  packages/ \
  content/ \
  docker/ \
  vendor/ \
  Dockerfile \
  package.json \
  package-lock.json \
  tsconfig.json \
  turbo.json \
  udemy-cka.json \
  vercel.json; then
  echo "[vercel-ignore-build] No app/runtime/container files changed between $PREV_SHA and $TARGET_SHA; skipping Vercel build."
  exit 0
else
  echo "[vercel-ignore-build] App/runtime/container changes detected; proceeding with Vercel build."
  exit 1
fi
