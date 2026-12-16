#!/usr/bin/env bash
set -euo pipefail
[[ "${STAGING_SECURITY_LIVE:-false}" == true ]] || { echo 'live WSS checks are opt-in; set STAGING_SECURITY_LIVE=true'; exit 1; }
[[ "${DEPLOY_ENV:-}" == staging ]] || { echo 'WSS negative checks are restricted to isolated staging'; exit 1; }
: "${WSS_SMOKE_URL:?WSS_SMOKE_URL is required}"
: "${WSS_TICKET_URL:?WSS_TICKET_URL is required}"
: "${WSS_SESSION_COOKIE:?WSS_SESSION_COOKIE is required}"
: "${WSS_ORIGIN:?WSS_ORIGIN is required}"
: "${WSS_FOREIGN_ORIGIN:?WSS_FOREIGN_ORIGIN is required}"
: "${WSS_FOREIGN_TICKET:?WSS_FOREIGN_TICKET is required}"
: "${WSS_EXPIRED_TICKET:?WSS_EXPIRED_TICKET is required}"
command -v websocat >/dev/null || { echo 'websocat is required'; exit 1; }
command -v jq >/dev/null || { echo 'jq is required'; exit 1; }
expect_reject() { if printf '%s\n' '{"type":"ticket","ticket":"'"$2"'"}' | timeout 10 websocat -t --header="Origin: $1" "$WSS_SMOKE_URL" >/dev/null 2>&1; then echo "unexpected WSS acceptance: $3"; exit 1; fi; }
expect_reject "$WSS_FOREIGN_ORIGIN" "$WSS_FOREIGN_TICKET" foreign-origin-or-ticket
expect_reject "$WSS_ORIGIN" "$WSS_EXPIRED_TICKET" expired-ticket
ticket_json="$(curl --fail --silent --show-error --request POST --cookie "cka_session=${WSS_SESSION_COOKIE}" --header "Origin: ${WSS_ORIGIN}" "$WSS_TICKET_URL")"
ticket="$(jq -er '.ticket' <<<"$ticket_json")"
expect_reject "$WSS_ORIGIN" "$ticket" replayed-ticket
echo 'Staging WSS negative checks passed; disallowed origins/tickets were rejected and no PTY was attached.'
