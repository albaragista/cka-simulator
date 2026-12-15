#!/usr/bin/env bash
set -euo pipefail
: "${SSM_DOCUMENT_NAME:?SSM_DOCUMENT_NAME is required}"
: "${SSM_INSTANCE_IDS:?SSM_INSTANCE_IDS is required}"
: "${SSM_COMMANDS:?SSM_COMMANDS is required}"
command -v aws >/dev/null 2>&1 || { echo 'AWS CLI is required on the private Jenkins agent'; exit 1; }
echo 'SSM deployment is declarative and requires owner-provided credentials, document, instances, and commands.'
aws ssm send-command --document-name "$SSM_DOCUMENT_NAME" --instance-ids "$SSM_INSTANCE_IDS" --parameters "commands=$SSM_COMMANDS" --comment "cka-simulator ${BUILD_TAG:-manual}"
