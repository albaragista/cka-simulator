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
grep -q 'unset CKA_TERMINAL_ADMIN_PASSPHRASE_HASH CKA_TERMINAL_ADMIN_ENABLED' "$root_dir/run.sh"
grep -q 'for env_key in "\${!CKA_LOCKSCREEN_@}"' "$root_dir/run.sh"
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

# Regression tests for Jenkinsfile Stage 5 POSIX /bin/sh .ci/* file safety guards (no && under set -e)
test_jenkinsfile_ci_guards() {
  local tmp_root
  tmp_root="$(mktemp -d "${TMPDIR:-/tmp}/cka-jenkins-guard-test.XXXXXX")"
  trap 'rm -rf "${tmp_root:-}"' RETURN

  local target_file guard_script
  for target_file in pr-tldr.txt interactive-context.md; do
    guard_script="$(node -e '
      const fs = require("node:fs");
      const jf = fs.readFileSync(process.argv[1], "utf8");
      const target = process.argv[2];
      const matches = [...jf.matchAll(/script:\s*\x27\x27\x27([\s\S]*?)\x27\x27\x27/g)]
        .map((m) => m[1])
        .filter((s) => s.includes(".ci/" + target));
      if (matches.length !== 1) {
        console.error("Expected exactly 1 guard script for .ci/" + target + ", found " + matches.length);
        process.exit(1);
      }
      if (matches[0].includes("&&")) {
        console.error("Guard script for .ci/" + target + " must not use && under POSIX set -e");
        process.exit(1);
      }
      process.stdout.write(matches[0]);
    ' "$root_dir/Jenkinsfile" "$target_file")"

    local case_dir="$tmp_root/${target_file//[^A-Za-z0-9]/_}"

    # 1. Valid regular file <= 8192 bytes in real .ci dir must pass (exit 0)
    mkdir -p "$case_dir/ok/.ci"
    printf 'Changes: 1 file (+5/-1)\n- Safe summary\n' > "$case_dir/ok/.ci/$target_file"
    (cd "$case_dir/ok" && /bin/sh -c "$guard_script")

    # 2. Symlinked .ci directory must fail closed (non-zero)
    mkdir -p "$case_dir/symdir/real_ci"
    printf 'safe\n' > "$case_dir/symdir/real_ci/$target_file"
    ln -s "$case_dir/symdir/real_ci" "$case_dir/symdir/.ci"
    if (cd "$case_dir/symdir" && /bin/sh -c "$guard_script"); then
      echo "FAIL: symlinked .ci dir unexpectedly passed guard for $target_file" >&2
      return 1
    fi

    # 3. Symlinked .ci/<file> must fail closed (non-zero)
    mkdir -p "$case_dir/symfile/.ci"
    printf 'victim\n' > "$case_dir/symfile/victim.txt"
    ln -s "$case_dir/symfile/victim.txt" "$case_dir/symfile/.ci/$target_file"
    if (cd "$case_dir/symfile" && /bin/sh -c "$guard_script"); then
      echo "FAIL: symlinked .ci/$target_file unexpectedly passed guard" >&2
      return 1
    fi

    # 4. Oversized (> 8192 bytes) regular file must fail closed (non-zero)
    mkdir -p "$case_dir/oversized/.ci"
    head -c 8193 /dev/zero | tr '\0' 'a' > "$case_dir/oversized/.ci/$target_file"
    if (cd "$case_dir/oversized" && /bin/sh -c "$guard_script"); then
      echo "FAIL: oversized .ci/$target_file (>8192 bytes) unexpectedly passed guard" >&2
      return 1
    fi

    # 5. FIFO / non-regular file at .ci/<file> must fail closed promptly and NEVER hang on wc -c
    mkdir -p "$case_dir/fifo/.ci"
    mkfifo "$case_dir/fifo/.ci/$target_file"
    local fifo_pid fifo_rc=0 waited=0
    (cd "$case_dir/fifo" && /bin/sh -c "$guard_script") &
    fifo_pid=$!
    while kill -0 "$fifo_pid" 2>/dev/null; do
      if [ "$waited" -ge 30 ]; then
        kill -9 "$fifo_pid" 2>/dev/null || true
        wait "$fifo_pid" 2>/dev/null || true
        echo "FAIL: FIFO .ci/$target_file hung guard script instead of failing closed" >&2
        return 1
      fi
      sleep 0.1
      waited=$((waited + 1))
    done
    if wait "$fifo_pid"; then
      echo "FAIL: FIFO .ci/$target_file unexpectedly passed guard" >&2
      return 1
    fi
  done
}
test_jenkinsfile_ci_guards

"$root_dir/ci/test-ssm-authorization.sh"
"$root_dir/ci/test-wss-policy.sh"
node "$root_dir/ci/test-runtime-policy.mjs"
node "$root_dir/ci/test-jenkins-github-flow.mjs"
node --test "$root_dir/ci/test-jenkins-ssm-deploy.mjs"
echo 'Deployment policy negative fixtures passed.'
