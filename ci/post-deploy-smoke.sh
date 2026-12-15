#!/usr/bin/env bash
set -euo pipefail
: "${APP_BASE_URL:?APP_BASE_URL is required}"
: "${AUTH_SMOKE_URL:?AUTH_SMOKE_URL is required}"
: "${JOB_SMOKE_URL:?JOB_SMOKE_URL is required}"
: "${WSS_SMOKE_URL:?WSS_SMOKE_URL is required}"

curl --fail --silent --show-error "$APP_BASE_URL/api/health" >/dev/null
curl --fail --silent --show-error "$AUTH_SMOKE_URL" >/dev/null
curl --fail --silent --show-error "$JOB_SMOKE_URL" >/dev/null
case "$WSS_SMOKE_URL" in ws://*|wss://*) ;; *) echo 'WSS_SMOKE_URL must use ws:// or wss://'; exit 1 ;; esac
if [[ -z "${WSS_TICKET_URL:-}" && -z "${WSS_TICKET_TOKEN:-}" ]]; then
  echo 'WSS authenticated smoke skipped: WSS_TICKET_URL and WSS_TICKET_TOKEN are not configured.'
elif [[ -z "${WSS_TICKET_URL:-}" || -z "${WSS_TICKET_TOKEN:-}" ]]; then
  echo 'WSS authenticated smoke cannot run: configure both WSS_TICKET_URL and WSS_TICKET_TOKEN.' >&2
  exit 1
else
  command -v websocat >/dev/null 2>&1 || { echo 'websocat is required for WSS smoke'; exit 1; }
  ticket="$(curl --fail --silent --show-error --request POST \
    --header "Authorization: Bearer ${WSS_TICKET_TOKEN}" "$WSS_TICKET_URL")"
  [[ -n "$ticket" ]] || { echo 'WSS ticket endpoint returned an empty ticket'; exit 1; }
  printf '%s\n' "$ticket" | timeout 10 websocat -t "$WSS_SMOKE_URL" >/dev/null
  echo 'Authenticated WSS smoke passed with a single-use terminal ticket.'
fi
echo 'Post-deploy health, auth, and job gates passed.'
