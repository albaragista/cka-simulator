#!/usr/bin/env bash
set -euo pipefail
[[ "${STAGING_SECURITY_LIVE:-false}" == true ]] || { echo 'live WSS checks are opt-in; set STAGING_SECURITY_LIVE=true'; exit 1; }
[[ "${DEPLOY_ENV:-}" == staging ]] || { echo 'WSS negative checks are restricted to isolated staging'; exit 1; }
: "${WSS_SMOKE_URL:?WSS_SMOKE_URL is required}"
: "${WSS_TICKET_URL:?WSS_TICKET_URL is required}"
: "${WSS_SESSION_COOKIE:?WSS_SESSION_COOKIE is required}"
: "${WSS_ORIGIN:?WSS_ORIGIN is required}"
: "${WSS_REFERER:?WSS_REFERER is required}"
: "${WSS_FOREIGN_ORIGIN:?WSS_FOREIGN_ORIGIN is required}"
: "${WSS_FOREIGN_TICKET:?WSS_FOREIGN_TICKET is required}"
: "${WSS_EXPIRED_TICKET:?WSS_EXPIRED_TICKET is required}"
: "${WSS_ATTACH_COUNT_URL:?WSS_ATTACH_COUNT_URL is required (must expose JSON {\"attachCount\":number})}"
command -v websocat >/dev/null || { echo 'websocat is required'; exit 1; }
command -v jq >/dev/null || { echo 'jq is required'; exit 1; }
attach_count() {
  curl --fail --silent --show-error --cookie "cka_session=${WSS_SESSION_COOKIE}" \
    --header "Origin: ${WSS_ORIGIN}" --header "Referer: ${WSS_REFERER}" "$WSS_ATTACH_COUNT_URL" |
    jq -er '.attachCount | numbers'
}
baseline_attach_count="$(attach_count)"
expect_reject() {
  local origin="$1" ticket="$2" label="$3"
  if printf '%s\n' '{"type":"ticket","ticket":"'"$ticket"'"}' | timeout 10 websocat -t \
    --header="Origin: ${origin}" --header="Referer: ${WSS_REFERER}" \
    --header="Cookie: cka_session=${WSS_SESSION_COOKIE}" "$WSS_SMOKE_URL" >/dev/null 2>&1; then
    echo "unexpected WSS acceptance: $label"; exit 1
  fi
  [[ "$(attach_count)" == "$baseline_attach_count" ]] || {
    echo "PTY attach counter changed after rejected probe: $label"; exit 1;
  }
}
ticket_json="$(curl --fail --silent --show-error --request POST --cookie "cka_session=${WSS_SESSION_COOKIE}" \
  --header "Origin: ${WSS_ORIGIN}" --header "Referer: ${WSS_REFERER}" "$WSS_TICKET_URL")"
ticket="$(jq -er '.ticket' <<<"$ticket_json")"
expect_reject "$WSS_FOREIGN_ORIGIN" "$ticket" wrong-origin
expect_reject "$WSS_ORIGIN" "$WSS_FOREIGN_TICKET" foreign-ticket
expect_reject "$WSS_ORIGIN" "$WSS_EXPIRED_TICKET" expired-ticket
expect_reject "$WSS_ORIGIN" "$ticket" replayed-ticket
[[ "$(attach_count)" == "$baseline_attach_count" ]] || { echo 'PTY attach counter changed'; exit 1; }
echo "Staging WSS negative checks passed; rejected probes preserved attachCount=${baseline_attach_count}."
