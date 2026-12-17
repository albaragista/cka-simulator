#!/usr/bin/env bash
set -euo pipefail

# Idempotent host firewall defense-in-depth blocking Docker / kind container bridges
# from reaching EC2 IMDS (169.254.169.254/32 and IPv6 fd00:ec2::254/128) via DOCKER-USER.
# Host-local processes (amazon-ssm-agent, cka-ssm-secrets.service) traverse OUTPUT,
# NOT FORWARD/DOCKER-USER, so host IMDSv2 token/credential retrieval remains unaffected.

ACTION="apply"
IPTABLES_BIN="${IPTABLES_BIN:-iptables}"
IP6TABLES_BIN="${IP6TABLES_BIN:-ip6tables}"
IMDS_IPV4="169.254.169.254/32"
IMDS_IPV6="fd00:ec2::254/128"
RULE_COMMENT="cka-block-container-imds"

usage() {
  cat <<'EOF'
Usage: cka-imds-isolation.sh [--apply|--verify]
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --apply)
      ACTION="apply"
      shift
      ;;
    --verify)
      ACTION="verify"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "$(id -u)" -ne 0 && "${CKA_SSM_ALLOW_NON_ROOT_TEST:-0}" != "1" ]]; then
  echo "ERROR: cka-imds-isolation.sh must run as root." >&2
  exit 1
fi

command -v "$IPTABLES_BIN" >/dev/null 2>&1 || { echo "ERROR: iptables ('$IPTABLES_BIN') is required." >&2; exit 1; }

if [[ "$ACTION" == "verify" ]]; then
  "$IPTABLES_BIN" -w -C FORWARD -j DOCKER-USER >/dev/null 2>&1 || {
    echo "ERROR: FORWARD chain does not jump to DOCKER-USER." >&2
    exit 1
  }
  "$IPTABLES_BIN" -w -C DOCKER-USER -d "$IMDS_IPV4" -m comment --comment "$RULE_COMMENT" -j DROP >/dev/null 2>&1 || {
    echo "ERROR: DOCKER-USER IMDSv4 DROP rule for ${IMDS_IPV4} is missing." >&2
    exit 1
  }
  echo "Verified DOCKER-USER IMDS isolation rule (${IMDS_IPV4} -> DROP)."
  exit 0
fi

# Ensure DOCKER-USER chain exists and is wired at the top of FORWARD even before
# Docker creates bridges or after a flush.
if ! "$IPTABLES_BIN" -w -L DOCKER-USER -n >/dev/null 2>&1; then
  "$IPTABLES_BIN" -w -N DOCKER-USER
fi
if ! "$IPTABLES_BIN" -w -C FORWARD -j DOCKER-USER >/dev/null 2>&1; then
  "$IPTABLES_BIN" -w -I FORWARD 1 -j DOCKER-USER
fi
if ! "$IPTABLES_BIN" -w -C DOCKER-USER -d "$IMDS_IPV4" -m comment --comment "$RULE_COMMENT" -j DROP >/dev/null 2>&1; then
  "$IPTABLES_BIN" -w -I DOCKER-USER 1 -d "$IMDS_IPV4" -m comment --comment "$RULE_COMMENT" -j DROP
fi

# Best-effort IPv6 IMDS defense-in-depth (fd00:ec2::254/128) when ip6tables is active.
if command -v "$IP6TABLES_BIN" >/dev/null 2>&1 && "$IP6TABLES_BIN" -w -L FORWARD -n >/dev/null 2>&1; then
  if ! "$IP6TABLES_BIN" -w -L DOCKER-USER -n >/dev/null 2>&1; then
    "$IP6TABLES_BIN" -w -N DOCKER-USER || true
  fi
  if "$IP6TABLES_BIN" -w -L DOCKER-USER -n >/dev/null 2>&1; then
    if ! "$IP6TABLES_BIN" -w -C FORWARD -j DOCKER-USER >/dev/null 2>&1; then
      "$IP6TABLES_BIN" -w -I FORWARD 1 -j DOCKER-USER || true
    fi
    if ! "$IP6TABLES_BIN" -w -C DOCKER-USER -d "$IMDS_IPV6" -m comment --comment "$RULE_COMMENT" -j DROP >/dev/null 2>&1; then
      "$IP6TABLES_BIN" -w -I DOCKER-USER 1 -d "$IMDS_IPV6" -m comment --comment "$RULE_COMMENT" -j DROP || true
    fi
  fi
fi

# Persist via netfilter-persistent if installed (cka-imds-isolation.service also
# re-applies idempotently on every boot and docker.service restart).
if command -v netfilter-persistent >/dev/null 2>&1 && [[ "${CKA_SSM_SKIP_NETFILTER_SAVE:-0}" != "1" ]]; then
  netfilter-persistent save >/dev/null 2>&1 || true
fi

echo "Applied DOCKER-USER IMDS isolation rule (${IMDS_IPV4} -> DROP)."
