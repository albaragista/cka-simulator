#!/usr/bin/env bash
set -euo pipefail

# These values are centrally managed pipeline policy, never caller-provided equality checks.
readonly ALLOWED_DOCUMENT='CKA-Simulator-Deploy'
readonly ALLOWED_TARGETS='i-0123456789abcdef0'
readonly ALLOWED_ACCOUNT='000000000000'
readonly ALLOWED_REGION='us-east-1'
: "${SSM_DOCUMENT_NAME:?SSM_DOCUMENT_NAME is required}"
: "${SSM_INSTANCE_IDS:?SSM_INSTANCE_IDS is required}"
: "${SSM_COMMANDS:?SSM_COMMANDS is required}"
: "${GIT_COMMIT:?GIT_COMMIT is required}"

[[ "$SSM_DOCUMENT_NAME" == "$ALLOWED_DOCUMENT" ]] || { echo 'SSM document is not approved'; exit 1; }
[[ "$SSM_INSTANCE_IDS" == "$ALLOWED_TARGETS" ]] || { echo 'SSM targets are not approved'; exit 1; }
[[ "${AWS_ACCOUNT_ID:-}" == "$ALLOWED_ACCOUNT" && "${AWS_REGION:-}" == "$ALLOWED_REGION" ]] || { echo 'AWS account or region is not approved'; exit 1; }
[[ "$SSM_COMMANDS" == 'cka-simulator-deploy --artifact-digest sha256:'* ]] || { echo 'SSM command is not the approved deploy form'; exit 1; }

approved_ref_count=0
if [[ -n "${APPROVED_DEPLOY_COMMIT_SHA:-}" ]]; then
  [[ "$APPROVED_DEPLOY_COMMIT_SHA" =~ ^[0-9a-f]{40}$ ]] || { echo 'APPROVED_DEPLOY_COMMIT_SHA must be a full SHA'; exit 1; }
  [[ "$GIT_COMMIT" == "$APPROVED_DEPLOY_COMMIT_SHA" ]] || { echo 'deployment commit does not match approved SHA'; exit 1; }
  approved_ref_count=1
fi
if [[ -n "${APPROVED_ARTIFACT_DIGEST:-}" ]]; then
  [[ "$APPROVED_ARTIFACT_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo 'APPROVED_ARTIFACT_DIGEST must be an immutable sha256 digest'; exit 1; }
  [[ "$SSM_COMMANDS" == "cka-simulator-deploy --artifact-digest $APPROVED_ARTIFACT_DIGEST" ]] || { echo 'artifact provenance does not match approved digest'; exit 1; }
  approved_ref_count=$((approved_ref_count + 1))
fi
(( approved_ref_count > 0 )) || { echo 'an approved commit SHA or artifact digest is required'; exit 1; }

command -v aws >/dev/null 2>&1 || { echo 'AWS CLI is required'; exit 1; }
command_id="$(aws ssm send-command --document-name "$SSM_DOCUMENT_NAME" --instance-ids "$SSM_INSTANCE_IDS" --parameters "commands=$SSM_COMMANDS" --comment "cka-simulator ${BUILD_TAG:-manual}" --query 'Command.CommandId' --output text)"
[[ "$command_id" =~ ^[0-9a-f-]{36}$ ]] || { echo 'send-command returned no valid CommandId'; exit 1; }

poll_seconds="${SSM_POLL_SECONDS:-10}"
timeout_seconds="${SSM_POLL_TIMEOUT_SECONDS:-600}"
[[ "$poll_seconds" =~ ^[1-9][0-9]*$ && "$timeout_seconds" =~ ^[1-9][0-9]*$ ]] || { echo 'poll intervals must be positive integers'; exit 1; }
start="$(date +%s)"
IFS=',' read -r -a targets <<< "$SSM_INSTANCE_IDS"
for target in "${targets[@]}"; do
  while :; do
    status="$(aws ssm get-command-invocation --command-id "$command_id" --instance-id "$target" --query 'Status' --output text 2>/dev/null || true)"
    case "$status" in
      Success) echo "SSM deployment succeeded for $target"; break ;;
      Failed|TimedOut|Cancelled|Cancelling|Undeliverable|Terminated) echo "SSM deployment failed for $target: $status"; exit 1 ;;
    esac
    (( $(date +%s) - start < timeout_seconds )) || { echo "SSM deployment timed out for $target"; exit 1; }
    sleep "$poll_seconds"
  done
done
