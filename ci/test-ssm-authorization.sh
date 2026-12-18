#!/usr/bin/env bash
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
policy="$root_dir/ci/fixtures/ssm-send-command-policy.json"

if command -v jq >/dev/null 2>&1; then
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
elif command -v node >/dev/null 2>&1; then
  node -e '
    const fs = require("node:fs");
    const assert = require("node:assert/strict");
    const policy = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    assert.equal(Array.isArray(policy.Statement), true);
    assert.equal(policy.Statement.length, 1);
    const stmt = policy.Statement[0];
    assert.equal(stmt.Effect, "Allow");
    assert.equal(stmt.Action, "ssm:SendCommand");
    assert.equal(Array.isArray(stmt.Resource), true);
    assert.equal(stmt.Resource.some((r) => typeof r === "string" && r.includes("document/cka-simulator-production-deploy")), true);
    assert.equal(stmt.Resource.some((r) => typeof r === "string" && r.includes("instance/*")), true);
    assert.equal(stmt.Resource.some((r) => typeof r === "string" && r.endsWith("document/other")), false);
    const eq = stmt.Condition?.StringEquals;
    assert.equal(eq?.["aws:RequestedRegion"], "ap-southeast-1");
    assert.equal(eq?.["aws:PrincipalAccount"], "123456789012");
    assert.equal(eq?.["ssm:resourceTag/CKAEnvironment"], "production");
    assert.equal(eq?.["ssm:resourceTag/CKAManaged"], "true");
    assert.notEqual(eq?.["aws:PrincipalAccount"] !== "123456789012", true);
    assert.notEqual(eq?.["aws:RequestedRegion"] !== "ap-southeast-1", true);
  ' "$policy"
elif command -v python3 >/dev/null 2>&1; then
  python3 -c '
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    policy = json.load(fh)
statements = policy.get("Statement")
assert isinstance(statements, list) and len(statements) == 1
stmt = statements[0]
assert stmt.get("Effect") == "Allow"
assert stmt.get("Action") == "ssm:SendCommand"
resources = stmt.get("Resource")
assert isinstance(resources, list)
assert any(isinstance(r, str) and "document/cka-simulator-production-deploy" in r for r in resources)
assert any(isinstance(r, str) and "instance/*" in r for r in resources)
assert not any(isinstance(r, str) and r.endswith("document/other") for r in resources)
eq = stmt.get("Condition", {}).get("StringEquals", {})
assert eq.get("aws:RequestedRegion") == "ap-southeast-1"
assert eq.get("aws:PrincipalAccount") == "123456789012"
assert eq.get("ssm:resourceTag/CKAEnvironment") == "production"
assert eq.get("ssm:resourceTag/CKAManaged") == "true"
assert not (eq.get("aws:PrincipalAccount") != "123456789012")
assert not (eq.get("aws:RequestedRegion") != "ap-southeast-1")
' "$policy"
else
  echo 'jq, node, or python3 is required for SSM authorization policy checks' >&2
  exit 1
fi

echo 'SSM authorization policy allow and negative checks passed.'
