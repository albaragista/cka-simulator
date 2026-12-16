#!/usr/bin/env bash
set -euo pipefail
: "${APP_BASE_URL:?APP_BASE_URL is required}"
: "${AUTH_SMOKE_URL:?AUTH_SMOKE_URL is required}"
: "${JOB_SMOKE_URL:?JOB_SMOKE_URL is required}"
: "${WSS_SMOKE_URL:?WSS_SMOKE_URL is required}"
: "${WSS_TICKET_URL:?WSS_TICKET_URL is required}"
: "${WSS_SESSION_COOKIE:?WSS_SESSION_COOKIE is required}"
: "${WSS_ORIGIN:?WSS_ORIGIN is required}"
: "${WSS_REFERER:?WSS_REFERER is required}"
: "${DEPLOY_ENV:=production}"
: "${DEPLOY_ATTESTATION_FILE:=.ci/deployed-release.json}"
: "${GIT_COMMIT:?GIT_COMMIT is required to bind smoke to the deployed release}"
: "${RELEASE_IDENTITY_URL:?RELEASE_IDENTITY_URL is required for target-side release identity}"
: "${RELEASE_IDENTITY_TOKEN:?RELEASE_IDENTITY_TOKEN must be bound from Jenkins credentials}"
[[ "$RELEASE_IDENTITY_TOKEN" != *$'\n'* && "$RELEASE_IDENTITY_TOKEN" != *$'\r'* ]] || { echo 'RELEASE_IDENTITY_TOKEN contains an invalid newline'; exit 1; }

if [[ "${POST_DEPLOY_SMOKE:-false}" != true && "$DEPLOY_ENV" != production && "${OWNER_APPROVED_NONPROD_SMOKE_SKIP:-false}" == true ]]; then
  echo 'Owner-approved non-production smoke exception accepted.'
  exit 0
fi
if [[ "${POST_DEPLOY_SMOKE:-false}" != true ]]; then
  echo 'POST_DEPLOY_SMOKE must be true for promotion'; exit 1
fi

command -v jq >/dev/null 2>&1 || { echo 'jq is required for deployment attestation'; exit 1; }
[[ -s "$DEPLOY_ATTESTATION_FILE" ]] || { echo 'post-deploy smoke requires an SSM deployment attestation'; exit 1; }
jq -e --arg sha "$GIT_COMMIT" --arg digest "${APPROVED_ARTIFACT_DIGEST:-}" \
  'type == "object" and (.commandId|type == "string" and length > 0) and
   (.instanceIds|type == "array" and length > 0 and all(.[]; type == "string" and length > 0)) and
   .commitSha == $sha and ($digest == "" or .artifactDigest == $digest)' \
  "$DEPLOY_ATTESTATION_FILE" >/dev/null || { echo 'smoke release does not match deployed attestation'; exit 1; }

# The identity endpoint is target-side evidence, never Jenkins/SSM metadata. Keep
# it on the approved HTTPS origin and send the token through stdin to curl's
# config parser so it is not placed in the process argument list or logs.
identity_url_origin="$(node --input-type=module -e 'const u=new URL(process.argv[1]); if(u.protocol!=="https:") process.exit(2); process.stdout.write(u.origin)' "$RELEASE_IDENTITY_URL")" \
  || { echo 'RELEASE_IDENTITY_URL must use HTTPS'; exit 1; }
approved_origin="$(node --input-type=module -e 'const u=new URL(process.argv[1]); if(u.protocol!=="https:") process.exit(2); process.stdout.write(u.origin)' "$APP_BASE_URL")" \
  || { echo 'APP_BASE_URL must use HTTPS for release identity approval'; exit 1; }
[[ "$identity_url_origin" == "$approved_origin" ]] || { echo 'RELEASE_IDENTITY_URL host is not the approved APP_BASE_URL host'; exit 1; }
target_identity="$(printf 'url = %s\nheader = Authorization: Bearer %s\n' "$RELEASE_IDENTITY_URL" "$RELEASE_IDENTITY_TOKEN" | curl --config - --fail --silent --show-error)"
jq -e --arg sha "$GIT_COMMIT" --arg digest "${APPROVED_ARTIFACT_DIGEST:-}" \
  'type == "object" and (keys | sort) == ["artifactDigest","commitSha"] and .commitSha == $sha and ($digest != "" and .artifactDigest == $digest) and
   (.artifactDigest | strings | test("^sha256:[0-9a-f]{64}$"))' \
  <<<"$target_identity" >/dev/null || { echo 'target release identity does not match owner-approved SHA/digest'; exit 1; }

curl --fail --silent --show-error "$APP_BASE_URL/api/health" >/dev/null
curl --fail --silent --show-error "$AUTH_SMOKE_URL" >/dev/null
curl --fail --silent --show-error "$JOB_SMOKE_URL" >/dev/null
case "$WSS_SMOKE_URL" in ws://*|wss://*) ;; *) echo 'WSS_SMOKE_URL must use ws:// or wss://'; exit 1 ;; esac
command -v jq >/dev/null 2>&1 || { echo 'jq is required for WSS ticket validation'; exit 1; }
command -v websocat >/dev/null 2>&1 || { echo 'websocat is required for WSS smoke'; exit 1; }
ticket_response="$(curl --fail --silent --show-error --request POST \
  --cookie "cka_session=${WSS_SESSION_COOKIE}" \
  --header "Origin: ${WSS_ORIGIN}" --header "Referer: ${WSS_REFERER}" \
  --header 'Accept: application/json' "$WSS_TICKET_URL")"
[[ "$(jq -er 'type == "object" and (keys | sort) == ["ticket"] and (.ticket | type == "string" and length > 0)' <<<"$ticket_response")" == true ]] || { echo 'ticket endpoint contract is exactly JSON {ticket}'; exit 1; }
ticket="$(jq -er '.ticket' <<<"$ticket_response")"
[[ "$ticket" != *$'\n'* && "$ticket" != *$'\r'* ]] || { echo 'WSS ticket contains an invalid newline'; exit 1; }
first_frame="$(jq -cn --arg ticket "$ticket" '{type:"ticket",ticket:$ticket}')"
printf '%s\n' "$first_frame" | timeout 10 websocat -t \
  --header="Origin: ${WSS_ORIGIN}" --header="Referer: ${WSS_REFERER}" \
  --header="Cookie: cka_session=${WSS_SESSION_COOKIE}" \
  "$WSS_SMOKE_URL" >/dev/null
echo 'Authenticated WSS smoke passed with a single-use terminal ticket.'
echo 'Post-deploy health, auth, and job gates passed.'
