#!/usr/bin/env bash
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
command -v node >/dev/null
# Keep the production smoke contract reviewable, then exercise the same
# authorization boundary locally. This never contacts staging or AWS.
grep -q 'WSS_ORIGIN' "$root_dir/ci/post-deploy-smoke.sh"
grep -q 'WSS_REFERER' "$root_dir/ci/post-deploy-smoke.sh"
grep -q 'WSS_REFERER' "$root_dir/ci/wss-negative-smoke.sh"
grep -q 'WSS_ATTACH_COUNT_URL' "$root_dir/ci/wss-negative-smoke.sh"
grep -q 'attachCount' "$root_dir/ci/wss-negative-smoke.sh"
! grep -Eq -- '--header=[^ ]*(Authorization|X-[A-Za-z-]*Token)' "$root_dir/ci/post-deploy-smoke.sh"
node "$root_dir/ci/wss-authz-contract.mjs"
echo 'WSS negative policy assertions passed.'
