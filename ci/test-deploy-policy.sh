#!/usr/bin/env bash
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
command -v jq >/dev/null
for fixture in "$root_dir"/ci/fixtures/ssm-provenance-malformed-{suffix,prefix}.json; do
  ! jq -e '.artifactDigest | strings | test("^sha256:[0-9a-f]{64}$")' "$fixture" >/dev/null
done
grep -q 'DEPLOY_ENV.*production' "$root_dir/ci/deploy-ssm.sh"
grep -q 'POST_DEPLOY_SMOKE.*true' "$root_dir/ci/post-deploy-smoke.sh"
grep -q 'RELEASE_IDENTITY_URL' "$root_dir/ci/post-deploy-smoke.sh"
grep -q 'RELEASE_IDENTITY_TOKEN' "$root_dir/ci/post-deploy-smoke.sh"
grep -q 'protocol !== '\''https:'\''' "$root_dir/ci/runtime-policy.mjs"
grep -q 'approvedOrigin' "$root_dir/ci/runtime-policy.mjs"
grep -q 'release-identity-token' "$root_dir/Jenkinsfile"
grep -q 'wss-session-cookie' "$root_dir/Jenkinsfile"
! grep -q 'websocat' "$root_dir/ci/post-deploy-smoke.sh"
grep -q "AWS SSM deploy from main" "$root_dir/Jenkinsfile"
test "$(grep -n "AWS SSM deploy from main" "$root_dir/Jenkinsfile" | cut -d: -f1)" -lt "$(grep -n "Post-deploy smoke gates" "$root_dir/Jenkinsfile" | cut -d: -f1)"
test -s "$root_dir/ci/fixtures/ssm-send-command-policy.json"
./ci/test-ssm-authorization.sh
./ci/test-wss-policy.sh
node "$root_dir/ci/test-runtime-policy.mjs"
echo 'Deployment policy negative fixtures passed.'
