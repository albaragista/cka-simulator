#!/usr/bin/env bash
set -euo pipefail
umask 077

# Idempotent EC2 SSM Parameter Store + tmpfs + IAM + IMDSv2/kind isolation installer & cutover script.
# Supports three explicit modes:
#   --mode aws-control-plane : Runs from operator workstation with AWS IAM/EC2 privileges.
#                              Validates policies with IAM Access Analyzer, provisions least-privilege
#                              IAM role + AmazonSSMManagedInstanceCore (required when overriding DHMC),
#                              attaches instance profile, and enforces IMDSv2 (HttpTokens=required,
#                              HttpPutResponseHopLimit=1, HttpProtocolIpv6=disabled).
#   --mode host-install      : Runs as root on Ubuntu 24.04 EC2 (via SSM).
#                              Installs render-ssm-env.sh, systemd units & persistent DOCKER-USER/OUTPUT
#                              IMDS isolation, renders & verifies /run/cka-simulator/cka.env (tmpfs 0400)
#                              BEFORE installing ssm-tmpfs.conf, restarts cka-simulator with auto-revert
#                              on health failure (if legacy /etc/cka-simulator/cka.env exists), and
#                              optionally shreds EBS env files with --purge-ebs-secrets.
#   --mode rollback          : Runs as root on Ubuntu 24.04 EC2 (via SSM) prior to EBS purge.
#                              Removes ssm-tmpfs.conf, reloads systemd, restores cka-simulator.service
#                              onto /etc/cka-simulator/cka.env, and verifies HTTP 200 /api/health.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

MODE=""
AWS_REGION="${AWS_REGION:-ap-southeast-2}"
SSM_PATH="${SSM_PATH:-/cka-simulator/production}"
INSTANCE_ID="${EC2_INSTANCE_ID:-}"
ROLE_NAME="${CKA_SSM_ROLE_NAME:-cka-simulator-ec2-ssm-role}"
PROFILE_NAME="${CKA_SSM_PROFILE_NAME:-cka-simulator-ec2-ssm-profile}"
POLICY_NAME="${CKA_SSM_POLICY_NAME:-cka-simulator-ec2-ssm-read}"
HEALTH_URL="${CKA_HEALTH_URL:-http://127.0.0.1:5174/api/health}"
HEALTH_TIMEOUT="${CKA_HEALTH_TIMEOUT:-30}"
PURGE_EBS_SECRETS="false"

# Path variables (overridable strictly for deterministic offline tests).
SBIN_DIR="${CKA_SSM_SBIN_DIR:-/usr/local/sbin}"
SYSTEMD_DIR="${CKA_SSM_SYSTEMD_DIR:-/etc/systemd/system}"
RUN_ROOT="${CKA_SSM_RUN_ROOT:-/run}"
ETC_CKA_DIR="${CKA_SSM_ETC_CKA_DIR:-/etc/cka-simulator}"
ETC_ALLOY_DIR="${CKA_SSM_ETC_ALLOY_DIR:-/etc/cka-alloy}"
BACKUPS_DIR="${CKA_SSM_BACKUPS_DIR:-/var/backups/cka-simulator}"
IAM_PROPAGATION_SLEEP="${CKA_SSM_IAM_PROPAGATION_SLEEP:-10}"

# Script-global temp file tracker so EXIT/INT/TERM traps always clean up after function return.
TMP_POLICY_FILE=""
cleanup_tmp_files() {
  if [[ -n "${TMP_POLICY_FILE:-}" ]]; then
    rm -f -- "$TMP_POLICY_FILE"
    TMP_POLICY_FILE=""
  fi
}
trap cleanup_tmp_files EXIT INT TERM

usage() {
  cat <<'EOF'
Usage:
  install-ec2-ssm-tmpfs.sh --mode aws-control-plane --instance-id <i-...> [--region ap-southeast-2] [--role-name <name>] [--profile-name <name>] [--policy-name <name>]
  install-ec2-ssm-tmpfs.sh --mode host-install [--region ap-southeast-2] [--ssm-path /cka-simulator/production] [--health-url http://127.0.0.1:5174/api/health] [--health-timeout 30] [--purge-ebs-secrets]
  install-ec2-ssm-tmpfs.sh --mode rollback [--health-url http://127.0.0.1:5174/api/health] [--health-timeout 30]
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode)
      [[ $# -ge 2 ]] || { echo "ERROR: --mode requires a value" >&2; exit 2; }
      MODE="$2"
      shift 2
      ;;
    --instance-id)
      [[ $# -ge 2 ]] || { echo "ERROR: --instance-id requires a value" >&2; exit 2; }
      INSTANCE_ID="$2"
      shift 2
      ;;
    --region)
      [[ $# -ge 2 ]] || { echo "ERROR: --region requires a value" >&2; exit 2; }
      AWS_REGION="$2"
      shift 2
      ;;
    --ssm-path)
      [[ $# -ge 2 ]] || { echo "ERROR: --ssm-path requires a value" >&2; exit 2; }
      SSM_PATH="$2"
      shift 2
      ;;
    --role-name)
      [[ $# -ge 2 ]] || { echo "ERROR: --role-name requires a value" >&2; exit 2; }
      ROLE_NAME="$2"
      shift 2
      ;;
    --profile-name)
      [[ $# -ge 2 ]] || { echo "ERROR: --profile-name requires a value" >&2; exit 2; }
      PROFILE_NAME="$2"
      shift 2
      ;;
    --policy-name)
      [[ $# -ge 2 ]] || { echo "ERROR: --policy-name requires a value" >&2; exit 2; }
      POLICY_NAME="$2"
      shift 2
      ;;
    --health-url)
      [[ $# -ge 2 ]] || { echo "ERROR: --health-url requires a value" >&2; exit 2; }
      HEALTH_URL="$2"
      shift 2
      ;;
    --health-timeout)
      [[ $# -ge 2 ]] || { echo "ERROR: --health-timeout requires a value" >&2; exit 2; }
      HEALTH_TIMEOUT="$2"
      shift 2
      ;;
    --purge-ebs-secrets)
      PURGE_EBS_SECRETS="true"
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

if [[ "$MODE" != "aws-control-plane" && "$MODE" != "host-install" && "$MODE" != "rollback" ]]; then
  echo "ERROR: --mode must be 'aws-control-plane', 'host-install', or 'rollback'" >&2
  usage >&2
  exit 2
fi

if [[ ! "$AWS_REGION" =~ ^[a-z]{2}(-[a-z]+)+-[0-9]+$ ]]; then
  echo "ERROR: invalid AWS region: $AWS_REGION" >&2
  exit 2
fi

if [[ ! "$SSM_PATH" =~ ^/[A-Za-z0-9._/-]+$ ]]; then
  echo "ERROR: invalid SSM path: $SSM_PATH" >&2
  exit 2
fi

if [[ ! "$HEALTH_TIMEOUT" =~ ^[1-9][0-9]*$ ]]; then
  echo "ERROR: --health-timeout must be a positive integer: $HEALTH_TIMEOUT" >&2
  exit 2
fi

require_root_or_test() {
  if [[ "$(id -u)" -ne 0 && "${CKA_SSM_ALLOW_NON_ROOT_TEST:-0}" != "1" ]]; then
    echo "ERROR: --mode ${MODE} must run as root on EC2." >&2
    exit 1
  fi
}

install_owned_dir() {
  local mode="$1"
  local target="$2"
  if [[ "$(id -u)" -eq 0 ]]; then
    install -d -m "$mode" -o root -g root "$target"
  else
    install -d -m "$mode" "$target"
  fi
}

install_owned_file() {
  local mode="$1"
  local src="$2"
  local dst="$3"
  if [[ "$(id -u)" -eq 0 ]]; then
    install -m "$mode" -o root -g root "$src" "$dst"
  else
    install -m "$mode" "$src" "$dst"
  fi
}

detect_fstype() {
  local dir="$1"
  local fstype=""
  if command -v findmnt >/dev/null 2>&1; then
    fstype="$(findmnt -no FSTYPE --target "$dir" 2>/dev/null | head -n1 | tr -d '[:space:]')" || true
  fi
  if [[ -z "$fstype" ]]; then
    fstype="$(stat -f -c '%T' "$dir" 2>/dev/null | head -n1 | tr -d '[:space:]')" || true
  fi
  printf '%s' "$fstype"
}

verify_tmpfs_env_file() {
  local env_file="$1"
  local env_dir
  env_dir="$(dirname "$env_file")"
  [[ "$(detect_fstype "$env_dir")" == "tmpfs" ]] || return 1
  [[ -f "$env_file" && ! -L "$env_file" ]] || return 1
  local mode_uid_gid
  mode_uid_gid="$(python3 -c 'import os, stat, sys; st = os.lstat(sys.argv[1]); print(f"{stat.S_IMODE(st.st_mode):o}:{st.st_uid}:{st.st_gid}")' "$env_file")"
  if [[ "$(id -u)" -eq 0 ]]; then
    [[ "$mode_uid_gid" == "400:0:0" ]]
  else
    [[ "$mode_uid_gid" == 400:* ]]
  fi
}

secure_purge_file() {
  local target="$1"
  if [[ -L "$target" ]]; then
    rm -f -- "$target"
    echo "Removed symlink: $target"
  elif [[ -f "$target" ]]; then
    if command -v shred >/dev/null 2>&1; then
      shred -u -z -- "$target"
    else
      rm -f -- "$target"
    fi
    echo "Shredded and removed plaintext EBS secret file: $target"
  fi
}

wait_for_health_200() {
  local url="$1"
  local timeout_sec="$2"
  local deadline=$(( $(date +%s) + timeout_sec ))
  local status="000"
  while true; do
    status="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "$url" || true)"
    if [[ "$status" == "200" ]]; then
      return 0
    fi
    if (( $(date +%s) >= deadline )); then
      echo "ERROR: health check '$url' did not return HTTP 200 within ${timeout_sec}s (last status: ${status})." >&2
      return 1
    fi
    sleep 1
  done
}

verify_sandbox_runtime_dir() {
  local runtime_dir_prop private_tmp_prop env_prop
  runtime_dir_prop="$(systemctl show -p RuntimeDirectory --value cka-simulator.service)" || return 1
  if [[ " ${runtime_dir_prop} " != *" cka-sandbox "* || "$runtime_dir_prop" == *"cka-simulator"* ]]; then
    echo "ERROR: cka-simulator.service RuntimeDirectory mismatch: ${runtime_dir_prop}" >&2
    return 1
  fi

  private_tmp_prop="$(systemctl show -p PrivateTmp --value cka-simulator.service)" || return 1
  if [[ "$private_tmp_prop" != "yes" ]]; then
    echo "ERROR: cka-simulator.service PrivateTmp must remain 'yes' (got: ${private_tmp_prop})" >&2
    return 1
  fi

  env_prop="$(systemctl show -p Environment --value cka-simulator.service)" || return 1
  if [[ " ${env_prop} " != *" CKA_SANDBOX_RUNTIME_DIR=/run/cka-sandbox "* ]]; then
    echo "ERROR: cka-simulator.service missing CKA_SANDBOX_RUNTIME_DIR=/run/cka-sandbox in Environment" >&2
    return 1
  fi

  local sandbox_dir="${RUN_ROOT%/}/cka-sandbox"
  if [[ ! -d "$sandbox_dir" || -L "$sandbox_dir" || "$(detect_fstype "$sandbox_dir")" != "tmpfs" ]]; then
    echo "ERROR: ${sandbox_dir} must be a non-symlink tmpfs directory managed by RuntimeDirectory=cka-sandbox" >&2
    return 1
  fi

  local mode_uid_gid
  mode_uid_gid="$(python3 -c 'import os, stat, sys; st = os.lstat(sys.argv[1]); print(f"{stat.S_IMODE(st.st_mode):o}:{st.st_uid}:{st.st_gid}")' "$sandbox_dir")"
  if [[ "$(id -u)" -eq 0 ]]; then
    local cka_uid cka_gid
    cka_uid="$(id -u cka)" || return 1
    cka_gid="$(id -g cka)" || return 1
    if [[ "$mode_uid_gid" != "700:${cka_uid}:${cka_gid}" ]]; then
      echo "ERROR: ${sandbox_dir} must be 0700 cka:cka (got ${mode_uid_gid})" >&2
      return 1
    fi
  else
    if [[ "$mode_uid_gid" != 700:* ]]; then
      echo "ERROR: ${sandbox_dir} must be mode 0700 (got ${mode_uid_gid})" >&2
      return 1
    fi
  fi

  local secrets_dir="${RUN_ROOT%/}/cka-simulator"
  if [[ ! -d "$secrets_dir" || -L "$secrets_dir" ]]; then
    echo "ERROR: ${secrets_dir} must remain a non-symlink directory" >&2
    return 1
  fi
  local secrets_dir_meta
  secrets_dir_meta="$(python3 -c 'import os, stat, sys; st = os.lstat(sys.argv[1]); print(f"{stat.S_IMODE(st.st_mode):o}:{st.st_uid}:{st.st_gid}")' "$secrets_dir")"
  if [[ "$(id -u)" -eq 0 ]]; then
    if [[ "$secrets_dir_meta" != "700:0:0" ]]; then
      echo "ERROR: ${secrets_dir} must remain 0700 root:root (got ${secrets_dir_meta})" >&2
      return 1
    fi
  else
    if [[ "$secrets_dir_meta" != 700:* ]]; then
      echo "ERROR: ${secrets_dir} must remain mode 0700 (got ${secrets_dir_meta})" >&2
      return 1
    fi
  fi
  verify_tmpfs_env_file "${secrets_dir}/cka.env" || {
    echo "ERROR: ${secrets_dir}/cka.env failed 0400 root:root tmpfs verification after restart" >&2
    return 1
  }
}

verify_cka_simulator_tmpfs_live() {
  systemctl restart cka-simulator.service || return 1
  systemctl is-active --quiet cka-simulator.service || return 1

  local env_files_prop
  env_files_prop="$(systemctl show -p EnvironmentFiles --value cka-simulator.service)" || return 1
  if [[ "$env_files_prop" != *"${RUN_ROOT%/}/cka-simulator/cka.env"* || "$env_files_prop" == *"${ETC_CKA_DIR%/}/"* ]]; then
    echo "ERROR: cka-simulator.service EnvironmentFiles mismatch: ${env_files_prop}" >&2
    return 1
  fi

  verify_sandbox_runtime_dir || return 1

  echo "Waiting for health check ${HEALTH_URL} (200 OK)..."
  wait_for_health_200 "$HEALTH_URL" "$HEALTH_TIMEOUT"
}

revert_to_legacy_ebs_env() {
  local dropin_file="${SYSTEMD_DIR%/}/cka-simulator.service.d/ssm-tmpfs.conf"
  local legacy_env="${ETC_CKA_DIR%/}/cka.env"
  if [[ ! -e "$legacy_env" ]]; then
    echo "ERROR: cannot revert automatically because legacy ${legacy_env} does not exist." >&2
    return 1
  fi
  echo "Reverting cka-simulator.service drop-in (${dropin_file}) back to ${legacy_env}..." >&2
  rm -f -- "$dropin_file"
  systemctl daemon-reload
  systemctl restart cka-simulator.service
  systemctl is-active --quiet cka-simulator.service
}

run_aws_control_plane() {
  [[ "$INSTANCE_ID" =~ ^i-[0-9a-f]{8,17}$ ]] || {
    echo "ERROR: --instance-id must be a valid EC2 instance ID (e.g. i-0123456789abcdef0)." >&2
    exit 2
  }
  command -v aws >/dev/null 2>&1 || { echo "ERROR: aws CLI is required." >&2; exit 1; }
  command -v python3 >/dev/null 2>&1 || { echo "ERROR: python3 is required." >&2; exit 1; }

  local policy_tpl="$SCRIPT_DIR/iam-ec2-ssm-policy.json"
  local trust_policy="$SCRIPT_DIR/iam-ec2-trust-policy.json"
  [[ -f "$policy_tpl" && -f "$trust_policy" ]] || {
    echo "ERROR: IAM policy templates missing in $SCRIPT_DIR" >&2
    exit 1
  }

  local account_id
  account_id="$(aws sts get-caller-identity --query Account --output text)"
  [[ "$account_id" =~ ^[0-9]{12}$ && "$account_id" != "123456789012" ]] || {
    echo "ERROR: invalid or placeholder AWS account ID detected: $account_id" >&2
    exit 1
  }

  TMP_POLICY_FILE="$(mktemp)"
  python3 - "$policy_tpl" "$TMP_POLICY_FILE" "$account_id" "$AWS_REGION" <<'PY'
import json, sys
src, dst, account_id, region = sys.argv[1:5]
with open(src, "r", encoding="utf-8") as fh:
    raw = fh.read()
rendered = raw.replace("123456789012", account_id).replace("ap-southeast-2", region)
if "123456789012" in rendered:
    raise SystemExit("ERROR: placeholder account ID remained in rendered IAM policy")
doc = json.loads(rendered)
with open(dst, "w", encoding="utf-8") as out:
    json.dump(doc, out, indent=2)
    out.write("\n")
PY
  chmod 0600 "$TMP_POLICY_FILE"

  echo "Validating rendered IAM identity and trust policies with IAM Access Analyzer..."
  local id_validate_json trust_validate_json
  id_validate_json="$(aws accessanalyzer validate-policy \
    --region "$AWS_REGION" \
    --policy-type IDENTITY_POLICY \
    --policy-document "file://${TMP_POLICY_FILE}" \
    --output json)"
  trust_validate_json="$(aws accessanalyzer validate-policy \
    --region "$AWS_REGION" \
    --policy-type RESOURCE_POLICY \
    --validate-policy-resource-type AWS::IAM::AssumeRolePolicyDocument \
    --policy-document "file://${trust_policy}" \
    --output json)"

  python3 - "$id_validate_json" "$trust_validate_json" <<'PY'
import json, sys

for label, raw in (("iam-ec2-ssm-policy.json", sys.argv[1]), ("iam-ec2-trust-policy.json", sys.argv[2])):
    findings = json.loads(raw).get("findings", [])
    blocking = [f for f in findings if f.get("findingType") in ("ERROR", "SECURITY_WARNING")]
    if blocking:
        summary = "; ".join(f"{f.get('findingType')}:{f.get('issueCode')}" for f in blocking)
        raise SystemExit(f"ERROR: IAM Access Analyzer blocked {label}: {summary}")
PY

  echo "Provisioning IAM role '${ROLE_NAME}' in account ${account_id}..."
  if aws iam get-role --role-name "$ROLE_NAME" >/dev/null 2>&1; then
    aws iam update-assume-role-policy \
      --role-name "$ROLE_NAME" \
      --policy-document "file://${trust_policy}"
  else
    aws iam create-role \
      --role-name "$ROLE_NAME" \
      --assume-role-policy-document "file://${trust_policy}" \
      --description "Least-privilege SSM Parameter Store & SSM Agent role for CKA Simulator EC2" >/dev/null
  fi

  # CRITICAL: Attaching a custom EC2 instance profile overrides AWS SSM DHMC
  # (AWSReservedSSM_DefaultHostManagement_<region>). Attach AmazonSSMManagedInstanceCore
  # so SSM Session Manager & Run Command remain connected without interruption.
  echo "Attaching AmazonSSMManagedInstanceCore to '${ROLE_NAME}' (preserves SSM connectivity when overriding DHMC)..."
  aws iam attach-role-policy \
    --role-name "$ROLE_NAME" \
    --policy-arn "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"

  local policy_arn="arn:aws:iam::${account_id}:policy/${POLICY_NAME}"
  echo "Provisioning least-privilege SSM/KMS policy '${policy_arn}'..."
  if aws iam get-policy --policy-arn "$policy_arn" >/dev/null 2>&1; then
    # IAM managed policies allow at most 5 versions; prune oldest non-default version if full.
    local versions_json
    versions_json="$(aws iam list-policy-versions --policy-arn "$policy_arn" --output json)"
    local oldest_non_default
    oldest_non_default="$(python3 - "$versions_json" <<'PY'
import json, sys
data = json.loads(sys.argv[1])
versions = data.get("Versions", [])
if len(versions) >= 5:
    non_default = sorted(
        (v for v in versions if not v.get("IsDefaultVersion")),
        key=lambda v: v.get("CreateDate", ""),
    )
    if non_default:
        print(non_default[0]["VersionId"])
PY
)"
    if [[ -n "$oldest_non_default" ]]; then
      aws iam delete-policy-version --policy-arn "$policy_arn" --version-id "$oldest_non_default"
    fi
    aws iam create-policy-version \
      --policy-arn "$policy_arn" \
      --policy-document "file://${TMP_POLICY_FILE}" \
      --set-as-default >/dev/null
  else
    aws iam create-policy \
      --policy-name "$POLICY_NAME" \
      --policy-document "file://${TMP_POLICY_FILE}" \
      --description "Least-privilege read/decrypt for /cka-simulator/production/* SSM parameters" >/dev/null
  fi

  # Delete rendered policy temp file immediately after IAM policy upload (also guarded by EXIT trap).
  cleanup_tmp_files

  aws iam attach-role-policy \
    --role-name "$ROLE_NAME" \
    --policy-arn "$policy_arn"

  echo "Provisioning IAM instance profile '${PROFILE_NAME}'..."
  if ! aws iam get-instance-profile --instance-profile-name "$PROFILE_NAME" >/dev/null 2>&1; then
    aws iam create-instance-profile --instance-profile-name "$PROFILE_NAME" >/dev/null
  fi

  local attached_roles
  attached_roles="$(aws iam get-instance-profile --instance-profile-name "$PROFILE_NAME" --query 'InstanceProfile.Roles[].RoleName' --output text)"
  if ! printf '%s\n' "$attached_roles" | tr '\t' '\n' | grep -Fxq "$ROLE_NAME"; then
    aws iam add-role-to-instance-profile \
      --instance-profile-name "$PROFILE_NAME" \
      --role-name "$ROLE_NAME"
  fi

  aws iam wait instance-profile-exists --instance-profile-name "$PROFILE_NAME"
  # Allow IAM instance profile propagation before EC2 association.
  if [[ "$IAM_PROPAGATION_SLEEP" =~ ^[1-9][0-9]*$ ]]; then
    sleep "$IAM_PROPAGATION_SLEEP"
  fi

  echo "Associating instance profile '${PROFILE_NAME}' with EC2 instance '${INSTANCE_ID}' (${AWS_REGION})..."
  local assoc_json
  assoc_json="$(aws ec2 describe-iam-instance-profile-associations \
    --region "$AWS_REGION" \
    --filters "Name=instance-id,Values=${INSTANCE_ID}" "Name=state,Values=associated,associating" \
    --output json)"

  local existing_assoc_id existing_profile_arn
  read -r existing_assoc_id existing_profile_arn < <(python3 - "$assoc_json" <<'PY'
import json, sys
assocs = json.loads(sys.argv[1]).get("IamInstanceProfileAssociations", [])
if assocs:
    print(assocs[0].get("AssociationId", ""), assocs[0].get("IamInstanceProfile", {}).get("Arn", ""))
else:
    print("", "")
PY
)

  if [[ -z "$existing_assoc_id" ]]; then
    aws ec2 associate-iam-instance-profile \
      --region "$AWS_REGION" \
      --instance-id "$INSTANCE_ID" \
      --iam-instance-profile "Name=${PROFILE_NAME}" >/dev/null
  elif [[ "$existing_profile_arn" != *":instance-profile/${PROFILE_NAME}" ]]; then
    aws ec2 replace-iam-instance-profile-association \
      --region "$AWS_REGION" \
      --association-id "$existing_assoc_id" \
      --iam-instance-profile "Name=${PROFILE_NAME}" >/dev/null
  else
    echo "Instance profile '${PROFILE_NAME}' is already associated with '${INSTANCE_ID}'."
  fi

  echo "Enforcing IMDSv2 (HttpTokens=required, HttpPutResponseHopLimit=1, HttpProtocolIpv6=disabled) on '${INSTANCE_ID}'..."
  aws ec2 modify-instance-metadata-options \
    --region "$AWS_REGION" \
    --instance-id "$INSTANCE_ID" \
    --http-tokens required \
    --http-put-response-hop-limit 1 \
    --http-protocol-ipv6 disabled \
    --http-endpoint enabled >/dev/null

  local verified_tokens verified_hops verified_ipv6
  verified_tokens="$(aws ec2 describe-instances --region "$AWS_REGION" --instance-ids "$INSTANCE_ID" --query 'Reservations[0].Instances[0].MetadataOptions.HttpTokens' --output text)"
  verified_hops="$(aws ec2 describe-instances --region "$AWS_REGION" --instance-ids "$INSTANCE_ID" --query 'Reservations[0].Instances[0].MetadataOptions.HttpPutResponseHopLimit' --output text)"
  verified_ipv6="$(aws ec2 describe-instances --region "$AWS_REGION" --instance-ids "$INSTANCE_ID" --query 'Reservations[0].Instances[0].MetadataOptions.HttpProtocolIpv6' --output text)"
  if [[ "$verified_tokens" != "required" || "$verified_hops" != "1" || "$verified_ipv6" != "disabled" ]]; then
    echo "ERROR: IMDSv2 verification failed (HttpTokens=${verified_tokens}, HttpPutResponseHopLimit=${verified_hops}, HttpProtocolIpv6=${verified_ipv6})." >&2
    exit 1
  fi

  echo "AWS control-plane setup complete: role=${ROLE_NAME}, profile=${PROFILE_NAME}, HttpTokens=required, HttpPutResponseHopLimit=1, HttpProtocolIpv6=disabled."
}

run_host_install() {
  require_root_or_test

  for bin in python3 aws iptables systemctl curl; do
    command -v "$bin" >/dev/null 2>&1 || { echo "ERROR: required binary missing: $bin" >&2; exit 1; }
  done

  if [[ "$(detect_fstype "$RUN_ROOT")" != "tmpfs" ]]; then
    echo "ERROR: ${RUN_ROOT} is not mounted on tmpfs; refusing host installation." >&2
    exit 1
  fi

  for req_file in \
    render-ssm-env.sh \
    cka-ssm-secrets.service \
    cka-alloy-ssm-secrets.service \
    cka-simulator-ssm-tmpfs.conf \
    cka-imds-isolation.sh \
    cka-imds-isolation.service; do
    [[ -f "$SCRIPT_DIR/$req_file" ]] || { echo "ERROR: missing required file: $SCRIPT_DIR/$req_file" >&2; exit 1; }
  done

  echo "Installing SSM renderer and IMDS isolation scripts..."
  install_owned_dir 0755 "$SBIN_DIR"
  install_owned_file 0750 "$SCRIPT_DIR/render-ssm-env.sh" "${SBIN_DIR%/}/render-ssm-env.sh"
  install_owned_file 0750 "$SCRIPT_DIR/cka-imds-isolation.sh" "${SBIN_DIR%/}/cka-imds-isolation.sh"

  echo "Installing systemd helper units (cka-ssm-secrets, cka-alloy-ssm-secrets, cka-imds-isolation)..."
  install_owned_dir 0755 "$SYSTEMD_DIR"
  install_owned_file 0644 "$SCRIPT_DIR/cka-ssm-secrets.service" "${SYSTEMD_DIR%/}/cka-ssm-secrets.service"
  install_owned_file 0644 "$SCRIPT_DIR/cka-alloy-ssm-secrets.service" "${SYSTEMD_DIR%/}/cka-alloy-ssm-secrets.service"
  install_owned_file 0644 "$SCRIPT_DIR/cka-imds-isolation.service" "${SYSTEMD_DIR%/}/cka-imds-isolation.service"

  local unit_name
  if [[ "$AWS_REGION" != "ap-southeast-2" || "$SSM_PATH" != "/cka-simulator/production" ]]; then
    for unit_name in cka-ssm-secrets.service cka-alloy-ssm-secrets.service; do
      install_owned_dir 0755 "${SYSTEMD_DIR%/}/${unit_name}.d"
      cat >"${SYSTEMD_DIR%/}/${unit_name}.d/override-ssm.conf" <<EOF
[Service]
Environment=AWS_REGION=${AWS_REGION}
Environment=SSM_PATH=${SSM_PATH}
EOF
      chmod 0644 "${SYSTEMD_DIR%/}/${unit_name}.d/override-ssm.conf"
    done
  else
    # Clean up any stale override-ssm.conf drop-ins when running with default region/path.
    for unit_name in cka-ssm-secrets.service cka-alloy-ssm-secrets.service; do
      rm -f -- "${SYSTEMD_DIR%/}/${unit_name}.d/override-ssm.conf"
      rmdir "${SYSTEMD_DIR%/}/${unit_name}.d" 2>/dev/null || true
    done
  fi

  systemctl daemon-reload

  echo "Enabling and applying persistent DOCKER-USER + non-root OUTPUT IMDS isolation..."
  systemctl enable --now cka-imds-isolation.service
  "${SBIN_DIR%/}/cka-imds-isolation.sh" --verify

  # SAFE CUTOVER ORDERING (QA-35-03): Render and verify /run/cka-simulator/cka.env on tmpfs
  # BEFORE installing ssm-tmpfs.conf onto cka-simulator.service. If SSM fetch/validation fails,
  # cka-simulator.service remains untouched on its existing configuration.
  echo "Rendering Production cka-simulator secrets from SSM Parameter Store to tmpfs..."
  systemctl enable cka-ssm-secrets.service
  systemctl restart cka-ssm-secrets.service

  local cka_env="${RUN_ROOT%/}/cka-simulator/cka.env"
  if ! verify_tmpfs_env_file "$cka_env"; then
    echo "ERROR: ${cka_env} failed tmpfs / 0400 root:root verification before cutover; aborting without modifying cka-simulator.service." >&2
    exit 1
  fi

  echo "Installing cka-simulator.service tmpfs drop-in (preserving kind.conf) and restarting..."
  install_owned_dir 0755 "${SYSTEMD_DIR%/}/cka-simulator.service.d"
  install_owned_file 0644 "$SCRIPT_DIR/cka-simulator-ssm-tmpfs.conf" "${SYSTEMD_DIR%/}/cka-simulator.service.d/ssm-tmpfs.conf"
  systemctl daemon-reload

  if ! verify_cka_simulator_tmpfs_live; then
    echo "ERROR: cka-simulator.service cutover verification failed." >&2
    if [[ -e "${ETC_CKA_DIR%/}/cka.env" ]]; then
      if revert_to_legacy_ebs_env; then
        echo "Auto-reverted cka-simulator.service to legacy ${ETC_CKA_DIR%/}/cka.env after cutover failure." >&2
      else
        echo "ERROR: auto-revert to legacy ${ETC_CKA_DIR%/}/cka.env also failed; manual recovery required." >&2
      fi
    fi
    exit 1
  fi
  echo "cka-simulator.service passed HTTP 200 health check using tmpfs secrets."

  local alloy_ready="false"
  if [[ -f "${SYSTEMD_DIR%/}/cka-alloy.service" ]]; then
    systemctl enable cka-alloy-ssm-secrets.service
    if systemctl is-enabled --quiet cka-alloy.service 2>/dev/null || systemctl is-active --quiet cka-alloy.service 2>/dev/null; then
      echo "Refreshing cka-alloy-ssm-secrets.service and cka-alloy.service on tmpfs..."
      systemctl restart cka-alloy-ssm-secrets.service
      local alloy_env="${RUN_ROOT%/}/cka-alloy/alloy.env"
      if ! verify_tmpfs_env_file "$alloy_env"; then
        echo "ERROR: ${alloy_env} failed tmpfs / 0400 root:root verification." >&2
        exit 1
      fi
      systemctl restart cka-alloy.service
      systemctl is-active --quiet cka-alloy.service
      alloy_ready="true"
    fi
  fi

  if [[ "$PURGE_EBS_SECRETS" == "true" ]]; then
    echo "Re-verifying live health & tmpfs gates before shredding persistent EBS env files..."
    systemctl is-active --quiet cka-ssm-secrets.service
    systemctl is-active --quiet cka-simulator.service
    verify_tmpfs_env_file "$cka_env"
    wait_for_health_200 "$HEALTH_URL" 10

    secure_purge_file "${ETC_CKA_DIR%/}/cka.env"
    secure_purge_file "${ETC_CKA_DIR%/}/api.env"

    if [[ "$alloy_ready" == "true" || ! -f "${SYSTEMD_DIR%/}/cka-alloy.service" ]]; then
      secure_purge_file "${ETC_ALLOY_DIR%/}/alloy.env"
    else
      echo "Skipping ${ETC_ALLOY_DIR%/}/alloy.env cleanup because cka-alloy.service is installed but not yet active on ${RUN_ROOT%/}/cka-alloy/alloy.env."
    fi

    shopt -s nullglob
    local bak
    for bak in "${BACKUPS_DIR%/}"/*.env.bak.*; do
      secure_purge_file "$bak"
    done
    shopt -u nullglob

    wait_for_health_200 "$HEALTH_URL" 10
    echo "Gated persistent-EBS secret cleanup complete; cka-simulator.service remains healthy (HTTP 200)."
  else
    echo "Persistent EBS cleanup skipped (re-run with --purge-ebs-secrets once ready to shred /etc/cka-simulator/{cka.env,api.env}, /etc/cka-alloy/alloy.env, and /var/backups/cka-simulator/*.env.bak.*)."
  fi
}

run_rollback() {
  require_root_or_test

  for bin in systemctl curl; do
    command -v "$bin" >/dev/null 2>&1 || { echo "ERROR: required binary missing: $bin" >&2; exit 1; }
  done

  local legacy_env="${ETC_CKA_DIR%/}/cka.env"
  if [[ ! -e "$legacy_env" ]]; then
    echo "ERROR: cannot roll back because legacy ${legacy_env} is missing (already purged or never existed)." >&2
    exit 1
  fi

  revert_to_legacy_ebs_env

  local env_files_prop
  env_files_prop="$(systemctl show -p EnvironmentFiles --value cka-simulator.service)"
  if [[ "$env_files_prop" != *"${legacy_env}"* || "$env_files_prop" == *"${RUN_ROOT%/}/cka-simulator/cka.env"* ]]; then
    echo "ERROR: rollback EnvironmentFiles check failed: ${env_files_prop}" >&2
    exit 1
  fi

  echo "Waiting for health check ${HEALTH_URL} (200 OK) after rollback..."
  wait_for_health_200 "$HEALTH_URL" "$HEALTH_TIMEOUT"
  echo "Rollback complete: cka-simulator.service is active on ${legacy_env} and passed HTTP 200 health check."
}

case "$MODE" in
  aws-control-plane) run_aws_control_plane ;;
  host-install) run_host_install ;;
  rollback) run_rollback ;;
esac
