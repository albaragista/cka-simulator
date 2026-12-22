#!/usr/bin/env bash
set +x
set -euo pipefail
: "${APP_BASE_URL:?APP_BASE_URL is required}"
: "${AUTH_SMOKE_URL:?AUTH_SMOKE_URL is required}"
: "${JOB_SMOKE_URL:?JOB_SMOKE_URL is required}"
: "${WSS_SMOKE_URL:?WSS_SMOKE_URL is required}"
: "${WSS_TICKET_URL:?WSS_TICKET_URL is required}"
: "${WSS_ORIGIN:?WSS_ORIGIN is required}"
: "${WSS_REFERER:?WSS_REFERER is required}"
: "${DEPLOY_ENV:=production}"
: "${DEPLOY_ATTESTATION_FILE:=.ci/deployed-release.json}"
: "${GIT_COMMIT:?GIT_COMMIT is required to bind smoke to the deployed release}"
: "${RELEASE_IDENTITY_URL:?RELEASE_IDENTITY_URL is required for target-side release identity}"
: "${RELEASE_IDENTITY_TOKEN:?RELEASE_IDENTITY_TOKEN must be bound from Jenkins credentials}"
EXPECT_LOCKSCREEN_423="${EXPECT_LOCKSCREEN_423:-false}"
WSS_SESSION_COOKIE="${WSS_SESSION_COOKIE:-}"
WSS_UNLOCK_COOKIE="${WSS_UNLOCK_COOKIE:-}"

[[ "$RELEASE_IDENTITY_TOKEN" != *$'\n'* && "$RELEASE_IDENTITY_TOKEN" != *$'\r'* && "$RELEASE_IDENTITY_TOKEN" != *'"'* && "$RELEASE_IDENTITY_TOKEN" != *'\'* ]] || { echo 'RELEASE_IDENTITY_TOKEN contains an invalid character'; exit 1; }
[[ "$WSS_SESSION_COOKIE" != *$'\n'* && "$WSS_SESSION_COOKIE" != *$'\r'* && "$WSS_SESSION_COOKIE" != *'"'* && "$WSS_SESSION_COOKIE" != *'\'* ]] || { echo 'WSS_SESSION_COOKIE contains an invalid character'; exit 1; }
[[ "$WSS_UNLOCK_COOKIE" != *$'\n'* && "$WSS_UNLOCK_COOKIE" != *$'\r'* && "$WSS_UNLOCK_COOKIE" != *'"'* && "$WSS_UNLOCK_COOKIE" != *'\'* ]] || { echo 'WSS_UNLOCK_COOKIE contains an invalid character'; exit 1; }

if [[ "$EXPECT_LOCKSCREEN_423" != true ]]; then
  : "${WSS_SESSION_COOKIE:?WSS_SESSION_COOKIE is required}"
fi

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
node ci/runtime-policy.mjs
target_identity="$(printf 'url = "%s"\nheader = "Authorization: Bearer %s"\n' "$RELEASE_IDENTITY_URL" "$RELEASE_IDENTITY_TOKEN" | curl --config - --fail --silent --show-error)"
jq -e --arg sha "$GIT_COMMIT" --arg digest "${APPROVED_ARTIFACT_DIGEST:-}" \
  'type == "object" and (keys | sort) == ["artifactDigest","commitSha"] and .commitSha == $sha and ($digest != "" and .artifactDigest == $digest) and
   (.artifactDigest | strings | test("^sha256:[0-9a-f]{64}$"))' \
  <<<"$target_identity" >/dev/null || { echo 'target release identity does not match owner-approved SHA/digest'; exit 1; }

curl --fail --silent --show-error "$APP_BASE_URL/api/health" >/dev/null

if [[ "$EXPECT_LOCKSCREEN_423" == true ]]; then
  lockscreen_status="$(curl --fail --silent --show-error "$APP_BASE_URL/api/lockscreen/status")"
  jq -e 'type == "object" and .enabled == true' <<<"$lockscreen_status" >/dev/null || {
    echo 'Lock Screen status check failed: expected enabled == true on Public Production' >&2
    exit 1
  }
  sessions_code="$(curl --silent --show-error --output /dev/null --write-out '%{http_code}' "$APP_BASE_URL/api/sessions")"
  [[ "$sessions_code" == "423" ]] || {
    echo "Lock Screen fail-closed check failed: expected HTTP 423 on unauthenticated /api/sessions, got ${sessions_code}" >&2
    exit 1
  }
  if [[ -z "$WSS_SESSION_COOKIE" ]]; then
    echo 'Post-deploy zero-DB /api/health, Bearer /api/release-identity, and Lock Screen 423 gates passed.'
    exit 0
  fi
fi

if [[ -n "$WSS_UNLOCK_COOKIE" ]]; then
  smoke_cookie="cka_unlock=${WSS_UNLOCK_COOKIE}; cka_session=${WSS_SESSION_COOKIE}"
else
  smoke_cookie="cka_session=${WSS_SESSION_COOKIE}"
fi

curl --fail --silent --show-error "$AUTH_SMOKE_URL" >/dev/null
curl --fail --silent --show-error "$JOB_SMOKE_URL" >/dev/null
command -v jq >/dev/null 2>&1 || { echo 'jq is required for WSS ticket validation'; exit 1; }
ticket_response="$(curl --fail --silent --show-error --request POST \
  --config <(printf 'url = "%s"\nheader = "Cookie: %s"\nheader = "Origin: %s"\nheader = "Referer: %s"\nheader = "Accept: application/json"\nrequest = POST\n' "$WSS_TICKET_URL" "$smoke_cookie" "$WSS_ORIGIN" "$WSS_REFERER"))"
[[ "$(jq -er 'type == "object" and (keys | sort) == ["ticket"] and (.ticket | type == "string" and length > 0)' <<<"$ticket_response")" == true ]] || { echo 'ticket endpoint contract is exactly JSON {ticket}'; exit 1; }
ticket="$(jq -er '.ticket' <<<"$ticket_response")"
[[ "$ticket" != *$'\n'* && "$ticket" != *$'\r'* ]] || { echo 'WSS ticket contains an invalid newline'; exit 1; }
export WSS_FRAME="$(jq -cn --arg ticket "$ticket" '{type:"ticket",ticket:$ticket}')"
node ci/wss-smoke.mjs
echo 'Authenticated WSS smoke passed with a single-use terminal ticket.'
echo 'Post-deploy health, auth, and job gates passed.'
