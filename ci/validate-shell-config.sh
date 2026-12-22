#!/usr/bin/env bash
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root_dir"
while IFS= read -r -d '' file; do bash -n "$file"; done < <(find . -path './node_modules' -prune -o -path './.git' -prune -o -type f -name '*.sh' -print0)
bash -n ci/setup-telegram-jenkins.sh
bash -n ci/vercel-ignore-build.sh
test -x ci/vercel-ignore-build.sh
bash -n ci/refresh-prod-ssm.sh
test -x ci/refresh-prod-ssm.sh
bash -n ci/install-jenkins-ssm-tools.sh
test -x ci/install-jenkins-ssm-tools.sh
bash -n ci/stage-release-artifact.sh
test -x ci/stage-release-artifact.sh
bash -n ci/build-release-bundle.sh
test -x ci/build-release-bundle.sh
./ci/test-deploy-policy.sh
node ./ci/test-local-preview-daemon.mjs
node ./ci/test-preview-tunnel-proxy.mjs
node ./ci/test-telegram-jenkins-bridge.mjs
node ./ci/test-refresh-prod-ssm.mjs
node ./infra/grafana/validate-grafana.mjs
node ./infra/ec2-ssm/test-ec2-ssm-tmpfs.mjs
test -f .env.example
test ! -e .env || { echo 'Refusing to validate a real .env in CI workspace'; exit 1; }
grep -q '^CKA_TOKEN_ENCRYPTION_KEY=' .env.example
grep -q '^CKA_ALLOWED_ORIGINS=' .env.example
grep -q 'COPY --from=web-build' Dockerfile
test -s vendor/CKA-Certified-Kubernetes-Administrator/cheatsheet/cka-cheatsheet.md
node ./ci/check-lockfile-hygiene.mjs
node ./ci/test-lockfile-hygiene.mjs
echo 'Shell syntax, environment template, and Docker build configuration are valid.'
