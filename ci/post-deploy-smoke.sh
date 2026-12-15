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
command -v websocat >/dev/null 2>&1 || { echo 'websocat is required for WSS smoke'; exit 1; }
timeout 10 websocat -t "$WSS_SMOKE_URL" </dev/null >/dev/null
echo 'Post-deploy health, auth, job, and WSS gates passed.'
