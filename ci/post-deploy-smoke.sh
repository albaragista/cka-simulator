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
ticket="$(jq -er '.ticket // empty' <<<"$ticket_response")" || { echo 'ticket endpoint did not return JSON with a ticket'; exit 1; }
ticket_session="$(jq -er '.sessionId // .session // empty' <<<"$ticket_response")" || { echo 'ticket endpoint did not return its session binding'; exit 1; }
[[ "$ticket_session" == "${WSS_SESSION_ID:-}" && -n "${WSS_SESSION_ID:-}" ]] || { echo 'WSS ticket is not bound to the expected session'; exit 1; }
[[ "$ticket" != *$'\n'* && "$ticket" != *$'\r'* ]] || { echo 'WSS ticket contains an invalid newline'; exit 1; }
printf '%s\n' "$ticket" | timeout 10 websocat -t \
  --header="Origin: ${WSS_ORIGIN}" --header="Referer: ${WSS_REFERER}" \
  "$WSS_SMOKE_URL" >/dev/null
echo 'Authenticated WSS smoke passed with a single-use terminal ticket.'
echo 'Post-deploy health, auth, and job gates passed.'
