#!/usr/bin/env bash
set -euo pipefail

# Idempotent host firewall defense-in-depth blocking:
#   1. Docker / kind container bridges (FORWARD -> DOCKER-USER) from EC2 IMDS
#      (IPv4 169.254.169.254/32, IPv6 fd00:ec2::254/128 and ::ffff:169.254.169.254/128).
#   2. Non-root host processes (OUTPUT --uid-owner 1-4294967294, e.g. cka, alloy, www-data)
#      from EC2 IMDSv4/IMDSv6 while preserving UID 0 root (amazon-ssm-agent,
#      cka-ssm-secrets.service, cka-alloy-ssm-secrets.service) and socketless kernel
#      TCP teardown packets.

ACTION="apply"
IPTABLES_BIN="${IPTABLES_BIN:-iptables}"
IP6TABLES_BIN="${IP6TABLES_BIN:-ip6tables}"
IMDS_IPV4="169.254.169.254/32"
IMDS_IPV6_LIST=("fd00:ec2::254/128" "::ffff:169.254.169.254/128")
CONTAINER_RULE_COMMENT="cka-block-container-imds"
NONROOT_RULE_COMMENT="cka-block-nonroot-imds"
NONROOT_UID_RANGE="1-4294967294"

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
command -v python3 >/dev/null 2>&1 || { echo "ERROR: python3 is required." >&2; exit 1; }

has_ip6tables_filter() {
  command -v "$IP6TABLES_BIN" >/dev/null 2>&1 \
    && "$IP6TABLES_BIN" -w -L FORWARD -n >/dev/null 2>&1 \
    && "$IP6TABLES_BIN" -w -L OUTPUT -n >/dev/null 2>&1
}

# Verify that a matching DROP/REJECT rule for (cidr, comment, target) exists in `chain`
# AND strictly precedes any `-j RETURN` or `-j ACCEPT` rule in that chain.
rule_precedes_return_or_accept() {
  local bin="$1"
  local chain="$2"
  local cidr="$3"
  local comment="$4"
  local target="$5"
  local rules_out
  rules_out="$("$bin" -w -S "$chain")"
  python3 - "$chain" "$cidr" "$comment" "$target" "$rules_out" <<'PY'
import re, sys

chain, cidr, comment, target, rules_out = sys.argv[1:6]
# Handle IPv6 IPv4-mapped address normalization (::ffff:169.254.169.254/128 vs ::ffff:a9fe:a9fe/128).
cidr_variants = [cidr]
if cidr == "::ffff:169.254.169.254/128":
    cidr_variants.append("::ffff:a9fe:a9fe/128")

first_allow_idx = None
first_block_idx = None
rule_idx = 0

for raw in rules_out.splitlines():
    line = raw.strip()
    if not line.startswith(f"-A {chain} "):
        continue
    rule_idx += 1
    if first_allow_idx is None and re.search(r"(?:^|\s)-j\s+(?:RETURN|ACCEPT)(?:\s|$)", line):
        first_allow_idx = rule_idx
    if (
        first_block_idx is None
        and any(re.search(rf"(?:^|\s)-d\s+{re.escape(v)}(?:\s|$)", line) for v in cidr_variants)
        and re.search(rf'--comment\s+"?{re.escape(comment)}"?(?:\s|$)', line)
        and re.search(rf"(?:^|\s)-j\s+{re.escape(target)}(?:\s|$)", line)
    ):
        first_block_idx = rule_idx

if first_block_idx is None:
    sys.exit(1)
if first_allow_idx is not None and first_block_idx > first_allow_idx:
    sys.exit(1)
sys.exit(0)
PY
}

ensure_rule_at_top() {
  local bin="$1"
  local chain="$2"
  local cidr="$3"
  local comment="$4"
  local target="$5"
  shift 5
  local -a rule_spec=("$@")

  if "$bin" -w -C "$chain" "${rule_spec[@]}" >/dev/null 2>&1; then
    if rule_precedes_return_or_accept "$bin" "$chain" "$cidr" "$comment" "$target"; then
      return 0
    fi
    # Rule exists but is positioned after RETURN/ACCEPT: remove and re-insert at rule #1.
    "$bin" -w -D "$chain" "${rule_spec[@]}"
  fi
  "$bin" -w -I "$chain" 1 "${rule_spec[@]}"
}

apply_family_rules() {
  local bin="$1"
  shift
  local -a cidrs=("$@")

  if ! "$bin" -w -L DOCKER-USER -n >/dev/null 2>&1; then
    "$bin" -w -N DOCKER-USER
  fi
  if ! "$bin" -w -C FORWARD -j DOCKER-USER >/dev/null 2>&1; then
    "$bin" -w -I FORWARD 1 -j DOCKER-USER
  fi

  local cidr
  for cidr in "${cidrs[@]}"; do
    ensure_rule_at_top \
      "$bin" DOCKER-USER "$cidr" "$CONTAINER_RULE_COMMENT" DROP \
      -d "$cidr" -m comment --comment "$CONTAINER_RULE_COMMENT" -j DROP

    ensure_rule_at_top \
      "$bin" OUTPUT "$cidr" "$NONROOT_RULE_COMMENT" REJECT \
      -d "$cidr" -m owner --uid-owner "$NONROOT_UID_RANGE" -m comment --comment "$NONROOT_RULE_COMMENT" -j REJECT
  done
}

verify_family_rules() {
  local bin="$1"
  local label="$2"
  shift 2
  local -a cidrs=("$@")

  "$bin" -w -C FORWARD -j DOCKER-USER >/dev/null 2>&1 || {
    echo "ERROR: ${label} FORWARD chain does not jump to DOCKER-USER." >&2
    exit 1
  }

  local cidr
  for cidr in "${cidrs[@]}"; do
    "$bin" -w -C DOCKER-USER -d "$cidr" -m comment --comment "$CONTAINER_RULE_COMMENT" -j DROP >/dev/null 2>&1 || {
      echo "ERROR: ${label} DOCKER-USER IMDS DROP rule for ${cidr} is missing." >&2
      exit 1
    }
    rule_precedes_return_or_accept "$bin" DOCKER-USER "$cidr" "$CONTAINER_RULE_COMMENT" DROP || {
      echo "ERROR: ${label} DOCKER-USER IMDS DROP rule for ${cidr} does not precede RETURN/ACCEPT." >&2
      exit 1
    }

    "$bin" -w -C OUTPUT -d "$cidr" -m owner --uid-owner "$NONROOT_UID_RANGE" -m comment --comment "$NONROOT_RULE_COMMENT" -j REJECT >/dev/null 2>&1 || {
      echo "ERROR: ${label} OUTPUT non-root IMDS REJECT rule for ${cidr} is missing." >&2
      exit 1
    }
    rule_precedes_return_or_accept "$bin" OUTPUT "$cidr" "$NONROOT_RULE_COMMENT" REJECT || {
      echo "ERROR: ${label} OUTPUT non-root IMDS REJECT rule for ${cidr} does not precede RETURN/ACCEPT." >&2
      exit 1
    }
  done
}

if [[ "$ACTION" == "verify" ]]; then
  verify_family_rules "$IPTABLES_BIN" "IPv4" "$IMDS_IPV4"
  if has_ip6tables_filter; then
    verify_family_rules "$IP6TABLES_BIN" "IPv6" "${IMDS_IPV6_LIST[@]}"
    echo "Verified IPv4 & IPv6 DOCKER-USER and non-root OUTPUT IMDS isolation rules."
  else
    echo "Verified IPv4 DOCKER-USER and non-root OUTPUT IMDS isolation rules (ip6tables filter tables not active)."
  fi
  exit 0
fi

apply_family_rules "$IPTABLES_BIN" "$IMDS_IPV4"
if has_ip6tables_filter; then
  apply_family_rules "$IP6TABLES_BIN" "${IMDS_IPV6_LIST[@]}"
fi

# Persist via netfilter-persistent if installed (cka-imds-isolation.service also
# re-applies idempotently on every boot and docker.service restart).
if command -v netfilter-persistent >/dev/null 2>&1 && [[ "${CKA_SSM_SKIP_NETFILTER_SAVE:-0}" != "1" ]]; then
  netfilter-persistent save >/dev/null 2>&1 || true
fi

if has_ip6tables_filter; then
  echo "Applied IPv4 & IPv6 DOCKER-USER and non-root OUTPUT IMDS isolation rules."
else
  echo "Applied IPv4 DOCKER-USER and non-root OUTPUT IMDS isolation rules (ip6tables filter tables not active)."
fi
