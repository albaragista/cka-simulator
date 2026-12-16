#!/usr/bin/env bash
set -euo pipefail

[[ "${LIVE_SECURITY_EVIDENCE:-false}" == true ]] || { echo 'live IAM evidence is opt-in; set LIVE_SECURITY_EVIDENCE=true'; exit 1; }
[[ "${DEPLOY_ENV:-}" == staging ]] || { echo 'live IAM evidence is restricted to isolated staging'; exit 1; }
: "${AWS_ROLE_NAME:?AWS_ROLE_NAME is required}"
: "${AWS_ACCOUNT_ID:?AWS_ACCOUNT_ID is required}"
: "${AWS_REGION:?AWS_REGION is required}"
: "${SSM_DOCUMENT_ARN:?SSM_DOCUMENT_ARN is required}"
: "${SSM_TARGET_ARN:?SSM_TARGET_ARN is required}"
: "${IAM_EVIDENCE_FILE:?IAM_EVIDENCE_FILE is required (write to an approved evidence location)}"
command -v aws >/dev/null || { echo 'aws CLI is required'; exit 1; }
command -v jq >/dev/null || { echo 'jq is required'; exit 1; }

[[ "$AWS_ROLE_NAME" != *:* && "$AWS_ROLE_NAME" != */* ]] || { echo 'role name must be unqualified'; exit 1; }
caller_account="$(aws sts get-caller-identity --query Account --output text)"
[[ "$caller_account" == "$AWS_ACCOUNT_ID" ]] || { echo 'caller account does not match approved account'; exit 1; }
role_json="$(aws iam get-role --role-name "$AWS_ROLE_NAME" --output json)"
attached_json="$(aws iam list-attached-role-policies --role-name "$AWS_ROLE_NAME" --output json)"
inline_names="$(aws iam list-role-policies --role-name "$AWS_ROLE_NAME" --output json)"
mkdir -p "$(dirname "$IAM_EVIDENCE_FILE")"
jq -n --arg account "$caller_account" --arg region "$AWS_REGION" --arg role "$AWS_ROLE_NAME" \
  --argjson roleData "$role_json" --argjson attached "$attached_json" --argjson inline "$inline_names" \
  '{account:$account,region:$region,role:$role,roleData:$roleData,attachedPolicies:$attached,inlinePolicyNames:$inline}' >"$IAM_EVIDENCE_FILE"

principal="$(jq -er '.Role.Arn' <<<"$role_json")"
for name in other-document other-account other-region untagged-instance; do
  case "$name" in
    other-document) resource="arn:aws:ssm:${AWS_REGION}:${AWS_ACCOUNT_ID}:document/other";;
    other-account) resource="arn:aws:ssm:${AWS_REGION}:000000000000:document/cka-simulator-production-deploy";;
    other-region) resource="arn:aws:ssm:us-east-1:${AWS_ACCOUNT_ID}:document/cka-simulator-production-deploy";;
    untagged-instance) resource="arn:aws:ec2:${AWS_REGION}:${AWS_ACCOUNT_ID}:instance/i-00000000000000000";;
  esac
  decision="$(aws iam simulate-principal-policy --policy-source-arn "$principal" --action-names ssm:SendCommand --resource-arns "$resource" --context-entries "ContextKeyName=aws:RequestedRegion,ContextKeyValues=$AWS_REGION,ContextKeyType=string" --query 'EvaluationResults[0].EvalDecision' --output text)"
  [[ "$decision" == explicitDeny || "$decision" == implicitDeny ]] || { echo "$name was not denied: $decision"; exit 1; }
done
echo "IAM attachment evidence and SSM negative simulations written to $IAM_EVIDENCE_FILE"
