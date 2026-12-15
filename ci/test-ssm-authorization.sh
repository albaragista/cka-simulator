#!/usr/bin/env bash
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
policy="$root_dir/ci/fixtures/ssm-send-command-policy.json"
command -v jq >/dev/null
jq -e '.Statement | length == 1 and .[0].Effect == "Allow" and .[0].Action == "ssm:SendCommand"' "$policy" >/dev/null
resources="$(jq -r '.Statement[0].Resource[]' "$policy")"
grep -q 'document/cka-simulator-production-deploy' <<<"$resources"
grep -q 'instance/\*' <<<"$resources"
jq -e '.Statement[0].Condition.StringEquals["aws:RequestedRegion"] == "ap-southeast-1"' "$policy" >/dev/null
jq -e '.Statement[0].Condition.StringEquals["aws:PrincipalAccount"] == "123456789012"' "$policy" >/dev/null
jq -e '.Statement[0].Condition.StringEquals["ssm:resourceTag/CKAEnvironment"] == "production"' "$policy" >/dev/null
jq -e '.Statement[0].Condition.StringEquals["ssm:resourceTag/CKAManaged"] == "true"' "$policy" >/dev/null
! jq -e '.Statement[0].Resource[] | endswith("document/other")' "$policy" >/dev/null
! jq -e '.Statement[0].Condition.StringEquals["aws:PrincipalAccount"] != "123456789012"' "$policy" >/dev/null
! jq -e '.Statement[0].Condition.StringEquals["aws:RequestedRegion"] != "ap-southeast-1"' "$policy" >/dev/null
echo 'SSM authorization policy allow and negative checks passed.'
