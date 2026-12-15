#!/usr/bin/env bash
set -euo pipefail
if [[ "${PREVIEW_MOCK_RUNNER_SMOKE:-false}" != true ]]; then
  echo 'Preview mock-runner smoke is opt-in; no external preview was contacted.'
  exit 0
fi
: "${PREVIEW_BASE_URL:?PREVIEW_BASE_URL is required when preview smoke is enabled}"
: "${MOCK_RUNNER_URL:?MOCK_RUNNER_URL is required when preview smoke is enabled}"
curl --fail --silent --show-error "${PREVIEW_BASE_URL%/}/api/health" >/dev/null
curl --fail --silent --show-error "${MOCK_RUNNER_URL%/}/health" >/dev/null
echo 'Development preview mock-runner smoke passed.'
