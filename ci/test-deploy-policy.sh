#!/usr/bin/env bash
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

assert_malformed_provenance() {
  local fixture="$1"
  if command -v jq >/dev/null 2>&1; then
    ! jq -e '.artifactDigest | strings | test("^sha256:[0-9a-f]{64}$")' "$fixture" >/dev/null
  elif command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("node:fs");
      const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const valid = typeof data?.artifactDigest === "string" && /^sha256:[0-9a-f]{64}$/.test(data.artifactDigest);
      process.exit(valid ? 1 : 0);
    ' "$fixture"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, re, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    data = json.load(fh)
digest = data.get("artifactDigest") if isinstance(data, dict) else None
valid = isinstance(digest, str) and bool(re.fullmatch(r"sha256:[0-9a-f]{64}", digest))
sys.exit(1 if valid else 0)
' "$fixture"
  else
    echo 'jq, node, or python3 is required for provenance fixture validation' >&2
    exit 1
  fi
}

for fixture in "$root_dir"/ci/fixtures/ssm-provenance-malformed-{suffix,prefix}.json; do
  assert_malformed_provenance "$fixture"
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
grep -q "name: 'PR'" "$root_dir/Jenkinsfile"
grep -q "name: 'BRANCH_NAME'" "$root_dir/Jenkinsfile"
grep -q "name: 'DEPLOY_LOCALHOST_PREVIEW'" "$root_dir/Jenkinsfile"
grep -q "name: 'ENABLE_SSM_DEPLOY'" "$root_dir/Jenkinsfile"
grep -q "name: 'POST_DEPLOY_SMOKE'" "$root_dir/Jenkinsfile"
grep -q "name: 'DEPLOY_ENV'" "$root_dir/Jenkinsfile"
grep -q "choices: \['auto', 'staging', 'production'\]" "$root_dir/Jenkinsfile"
grep -q "node ./ci/jenkins-github-flow.mjs resolve-mode" "$root_dir/Jenkinsfile"
grep -q "env.EFFECTIVE_DEPLOY_ENV" "$root_dir/Jenkinsfile"
grep -q "env.EFFECTIVE_LOCALHOST_PREVIEW == 'true'" "$root_dir/Jenkinsfile"
grep -q "env.EFFECTIVE_ENABLE_SSM_DEPLOY == 'true'" "$root_dir/Jenkinsfile"
grep -q "env.EFFECTIVE_POST_DEPLOY_SMOKE == 'true'" "$root_dir/Jenkinsfile"
grep -q "env.BASE_BRANCH == 'development'" "$root_dir/Jenkinsfile"
grep -q "stage('Owner Preview Approval Gate')" "$root_dir/Jenkinsfile"
grep -q "submitterFilter: 'cka-simulator-owners'" "$root_dir/Jenkinsfile"
! grep -q "submitterFilter:.*admin" "$root_dir/Jenkinsfile"
test "$(grep -n "env.LOCAL_PREVIEW_ACTIVE = 'true'" "$root_dir/Jenkinsfile" | head -n1 | cut -d: -f1)" -lt "$(grep -n "LOCAL_PREVIEW_MODE=pr-preview" "$root_dir/Jenkinsfile" | head -n1 | cut -d: -f1)"
grep -q "env.JOB_NAME != 'sample'" "$root_dir/Jenkinsfile"
grep -q "telegram-bridge-hook-token" "$root_dir/Jenkinsfile"
grep -q "notifyTelegram('build_started')" "$root_dir/Jenkinsfile"
grep -q "notifyTelegram('approval_requested')" "$root_dir/Jenkinsfile"
grep -q "notifyTelegram('build_verdict'" "$root_dir/Jenkinsfile"
test "$(grep -n "notifyTelegram('approval_requested')" "$root_dir/Jenkinsfile" | head -n1 | cut -d: -f1)" -lt "$(grep -n "askInteractive(" "$root_dir/Jenkinsfile" | head -n1 | cut -d: -f1)"
test -s "$root_dir/ci/fixtures/ssm-send-command-policy.json"
"$root_dir/ci/test-ssm-authorization.sh"
"$root_dir/ci/test-wss-policy.sh"
node "$root_dir/ci/test-runtime-policy.mjs"
node "$root_dir/ci/test-jenkins-github-flow.mjs"
echo 'Deployment policy negative fixtures passed.'
