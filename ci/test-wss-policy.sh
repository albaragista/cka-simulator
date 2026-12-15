#!/usr/bin/env bash
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
smoke="$root_dir/ci/post-deploy-smoke.sh"
# Reviewable negative contract: the authenticated probe must carry both
# browser provenance headers, and must never substitute a token header.
grep -q 'Origin: ${WSS_ORIGIN}' "$smoke"
grep -q 'Referer: ${WSS_REFERER}' "$smoke"
! grep -Eq -- '--header=[^ ]*(Authorization|X-[A-Za-z-]*Token)' "$smoke"
# Ticket replay/foreign/expired and disallowed-origin cases are explicitly
# required to be exercised by the production smoke harness when configured.
grep -q 'single-use terminal ticket' "$smoke"
grep -q 'WSS_SMOKE_URL' "$smoke"
echo 'WSS negative policy assertions passed.'
