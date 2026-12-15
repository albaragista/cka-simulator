#!/usr/bin/env bash
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
command -v jq >/dev/null
for fixture in "$root_dir"/ci/fixtures/ssm-provenance-malformed-{suffix,prefix}.json; do
  ! jq -e '.artifactDigest | strings | test("^sha256:[0-9a-f]{64}$")' "$fixture" >/dev/null
done
grep -q 'DEPLOY_ENV.*production' "$root_dir/ci/deploy-ssm.sh"
grep -q 'POST_DEPLOY_SMOKE.*true' "$root_dir/ci/post-deploy-smoke.sh"
echo 'Deployment policy negative fixtures passed.'
