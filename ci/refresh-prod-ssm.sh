#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

# Fail-closed AWS SSM Production secrets refresh & systemd restart runner.
# Supports strictly allowlisted SSM_TRANSPORT (auto | send-command | ssh-session):
#   - send-command: AWS-RunShellScript via aws ssm send-command
#   - ssh-session : Hardened SSH over AWS-StartSSHSession ProxyCommand (zero port-22 SG exposure,
#                   strict ED25519 UserKnownHostsFile pinning, 0600/0400 non-symlink key, stdin bash -s)
#   - auto        : Tries AWS-RunShellScript first; falls back to ssh-session STRICTLY on
#                   pre-execution AccessDenied (SendCommand API AccessDenied/AccessDeniedException OR
#                   get-command-invocation Status=Failed/Undeliverable + StatusDetails=AccessDenied +
#                   ResponseCode=-1 + empty/absent ExecutionStartDateTime). Never falls back once
#                   remote execution may have started.
#
# Dispatches a zero-secret, 3-phase remote script to the Production EC2 host:
#   Phase A: Verify cka-imds-isolation.service (when targeting cka-simulator/all), stage 0400 root:root
#            tmpfs .prev.$$ backup, then pre-validate & atomically render tmpfs env via
#            /usr/local/sbin/render-ssm-env.sh BEFORE any service restart
#   Phase B: Systemd reset-failed + service restart (--job-mode=ignore-dependencies) for selected service(s)
#   Phase C: Post-restart systemd active check (+ cka-imds-isolation.service), tmpfs 0700/0400 root:root check,
#            and deadline-bounded localhost health check (verifying HTTP 200 + "ok":true for /api/health)
#            with automatic tmpfs rollback (`systemctl restart --job-mode=ignore-dependencies`) on failure
#
# Never prints or logs secret values, hashes, private keys, or DSNs. All inputs are validated against strict allowlists.

REFRESH_TARGET="${REFRESH_TARGET:-${TARGET:-}}"
SSM_TRANSPORT="${SSM_TRANSPORT-auto}"
AWS_REGION="${AWS_REGION:-ap-southeast-2}"
SSM_PATH="${SSM_PATH:-/cka-simulator/production}"
EC2_INSTANCE_ID="${EC2_INSTANCE_ID:-${SSM_INSTANCE_ID:-}}"
EXPECTED_AWS_ACCOUNT_ID="${EXPECTED_AWS_ACCOUNT_ID:-${ALLOWED_AWS_ACCOUNT_ID:-}}"
REFRESH_REASON="${REFRESH_REASON:-${REASON:-Manual AWS SSM env refresh}}"
SSM_POLL_SECONDS="${SSM_POLL_SECONDS:-5}"
SSM_POLL_TIMEOUT_SECONDS="${SSM_POLL_TIMEOUT_SECONDS:-360}"
SSM_COMMAND_TIMEOUT_SECONDS="${SSM_COMMAND_TIMEOUT_SECONDS:-300}"
AWS_BIN="${AWS_CLI_BIN:-aws}"
SSH_BIN="${SSH_CLI_BIN:-ssh}"
SESSION_MANAGER_PLUGIN_BIN="${SESSION_MANAGER_PLUGIN_BIN:-session-manager-plugin}"
if [[ -n "${SSM_SSH_USER+x}" ]]; then
  SSM_SSH_USER="$SSM_SSH_USER"
elif [[ -n "${SSH_USER+x}" ]]; then
  SSM_SSH_USER="$SSH_USER"
else
  SSM_SSH_USER="ubuntu"
fi
SSM_SSH_KEY_FILE="${SSM_SSH_KEY_FILE:-}"
SSM_SSH_KNOWN_HOSTS_FILE="${SSM_SSH_KNOWN_HOSTS_FILE:-}"
SSM_SSH_PORT="${SSM_SSH_PORT:-22}"
SSM_SSH_CONNECT_TIMEOUT="${SSM_SSH_CONNECT_TIMEOUT:-15}"
SSM_SSH_SERVER_ALIVE_INTERVAL="${SSM_SSH_SERVER_ALIVE_INTERVAL:-10}"
SSM_SSH_SERVER_ALIVE_COUNT_MAX="${SSM_SSH_SERVER_ALIVE_COUNT_MAX:-3}"
DRY_RUN="false"

usage() {
  cat <<'EOF'
Usage: ./ci/refresh-prod-ssm.sh [options]

Environment variables (or matching CLI flags):
  REFRESH_TARGET                 Required: all | cka-simulator | cka-alloy
  EC2_INSTANCE_ID                Required (or SSM_INSTANCE_ID): EC2 instance ID (i-xxxxxxxx...)
  SSM_TRANSPORT                  Optional (default: auto): auto | send-command | ssh-session
  AWS_REGION                     Optional (default: ap-southeast-2)
  SSM_PATH                       Optional (default: /cka-simulator/production)
  EXPECTED_AWS_ACCOUNT_ID        Optional 12-digit AWS account ID verified via sts get-caller-identity
  REFRESH_REASON                 Optional audit note ([A-Za-z0-9 ._:/@-]{0,120}, local log only)
  SSM_POLL_SECONDS               Optional positive integer (default: 5)
  SSM_POLL_TIMEOUT_SECONDS       Optional positive integer (default: 360)
  SSM_COMMAND_TIMEOUT_SECONDS    Optional positive integer (default: 300)
  SSM_SSH_USER                   Optional SSH user for ssh-session (default: ubuntu; alias: SSH_USER)
  SSM_SSH_KEY_FILE               Required for ssh-session / auto fallback: 0600/0400 non-symlink private key
  SSM_SSH_KNOWN_HOSTS_FILE       Required for ssh-session / auto fallback: pinned ED25519 known_hosts file
  SSM_SSH_PORT                   Optional internal sshd port tunneled via SSM (default: 22)
  SSM_SSH_CONNECT_TIMEOUT        Optional SSH ConnectTimeout seconds (default: 15)
  SSM_SSH_SERVER_ALIVE_INTERVAL  Optional SSH ServerAliveInterval seconds (default: 10)
  SSM_SSH_SERVER_ALIVE_COUNT_MAX Optional SSH ServerAliveCountMax count (default: 3)
  AWS_CLI_BIN                    Optional AWS CLI binary override (default: aws)
  SSH_CLI_BIN                    Optional SSH binary override (default: ssh)
  SESSION_MANAGER_PLUGIN_BIN     Optional session-manager-plugin override (default: session-manager-plugin)

Options:
  --target <all|cka-simulator|cka-alloy>
  --transport <auto|send-command|ssh-session>
  --region <aws-region>
  --ssm-path <ssm-path>
  --instance-id <ec2-instance-id>
  --expected-account-id <12-digit-account-id>
  --reason <audit-note>
  --ssh-user <username>
  --ssh-key-file <path>
  --ssh-known-hosts-file <path>
  --dry-run                   Validate all inputs and print sanitized execution plan without calling AWS
  -h, --help                  Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      [[ $# -ge 2 ]] || { echo "ERROR: --target requires a value" >&2; exit 2; }
      REFRESH_TARGET="$2"
      shift 2
      ;;
    --transport)
      [[ $# -ge 2 ]] || { echo "ERROR: --transport requires a value" >&2; exit 2; }
      SSM_TRANSPORT="$2"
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
    --instance-id)
      [[ $# -ge 2 ]] || { echo "ERROR: --instance-id requires a value" >&2; exit 2; }
      EC2_INSTANCE_ID="$2"
      shift 2
      ;;
    --expected-account-id)
      [[ $# -ge 2 ]] || { echo "ERROR: --expected-account-id requires a value" >&2; exit 2; }
      EXPECTED_AWS_ACCOUNT_ID="$2"
      shift 2
      ;;
    --reason)
      [[ $# -ge 2 ]] || { echo "ERROR: --reason requires a value" >&2; exit 2; }
      REFRESH_REASON="$2"
      shift 2
      ;;
    --ssh-user)
      [[ $# -ge 2 ]] || { echo "ERROR: --ssh-user requires a value" >&2; exit 2; }
      SSM_SSH_USER="$2"
      shift 2
      ;;
    --ssh-key-file)
      [[ $# -ge 2 ]] || { echo "ERROR: --ssh-key-file requires a value" >&2; exit 2; }
      SSM_SSH_KEY_FILE="$2"
      shift 2
      ;;
    --ssh-known-hosts-file)
      [[ $# -ge 2 ]] || { echo "ERROR: --ssh-known-hosts-file requires a value" >&2; exit 2; }
      SSM_SSH_KNOWN_HOSTS_FILE="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN="true"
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

# ---------------------------------------------------------------------------
# Strict allowlist validation (fail closed with exit 2 on any invalid input)
# ---------------------------------------------------------------------------
case "$REFRESH_TARGET" in
  all|cka-simulator|cka-alloy) ;;
  *)
    echo "ERROR: REFRESH_TARGET must be strictly 'all', 'cka-simulator', or 'cka-alloy'." >&2
    exit 2
    ;;
esac

case "$SSM_TRANSPORT" in
  auto|send-command|ssh-session) ;;
  *)
    echo "ERROR: SSM_TRANSPORT must be strictly 'auto', 'send-command', or 'ssh-session'." >&2
    exit 2
    ;;
esac

if [[ ! "$AWS_REGION" =~ ^[a-z]{2}(-[a-z]+)+-[0-9]+$ ]]; then
  echo "ERROR: AWS_REGION failed strict region validation." >&2
  exit 2
fi

if [[ ! "$SSM_PATH" =~ ^/[A-Za-z0-9/_-]+$ ]] || [[ "$SSM_PATH" == *"//"* ]] || [[ "$SSM_PATH" == */ ]]; then
  echo "ERROR: SSM_PATH failed strict path validation (expected ^/[A-Za-z0-9/_-]+$ without // or trailing /)." >&2
  exit 2
fi

if [[ ! "$EC2_INSTANCE_ID" =~ ^i-[0-9a-f]{8,17}$ ]]; then
  echo "ERROR: EC2_INSTANCE_ID (or SSM_INSTANCE_ID) must match ^i-[0-9a-f]{8,17}$." >&2
  exit 2
fi

if [[ -n "$EXPECTED_AWS_ACCOUNT_ID" && ! "$EXPECTED_AWS_ACCOUNT_ID" =~ ^[0-9]{12}$ ]]; then
  echo "ERROR: EXPECTED_AWS_ACCOUNT_ID must match ^[0-9]{12}$ when set." >&2
  exit 2
fi

if [[ "$REFRESH_REASON" == *$'\n'* || "$REFRESH_REASON" == *$'\r'* ]]; then
  echo "ERROR: REFRESH_REASON must not contain newlines." >&2
  exit 2
fi

if [[ ! "$REFRESH_REASON" =~ ^[A-Za-z0-9\ ._:/@-]{0,120}$ ]]; then
  echo "ERROR: REFRESH_REASON contains disallowed characters or exceeds 120 characters." >&2
  exit 2
fi

if [[ ! "$SSM_POLL_SECONDS" =~ ^[1-9][0-9]*$ ]]; then
  echo "ERROR: SSM_POLL_SECONDS must be a positive integer." >&2
  exit 2
fi

if [[ ! "$SSM_POLL_TIMEOUT_SECONDS" =~ ^[1-9][0-9]*$ ]]; then
  echo "ERROR: SSM_POLL_TIMEOUT_SECONDS must be a positive integer." >&2
  exit 2
fi

if [[ ! "$SSM_COMMAND_TIMEOUT_SECONDS" =~ ^[1-9][0-9]*$ ]]; then
  echo "ERROR: SSM_COMMAND_TIMEOUT_SECONDS must be a positive integer." >&2
  exit 2
fi

if [[ ! "$AWS_BIN" =~ ^[A-Za-z0-9._/-]+$ ]]; then
  echo "ERROR: AWS_CLI_BIN failed strict binary path validation (expected ^[A-Za-z0-9._/-]+$)." >&2
  exit 2
fi

if [[ ! "$SSH_BIN" =~ ^[A-Za-z0-9._/-]+$ ]]; then
  echo "ERROR: SSH_CLI_BIN failed strict binary path validation (expected ^[A-Za-z0-9._/-]+$)." >&2
  exit 2
fi

if [[ ! "$SESSION_MANAGER_PLUGIN_BIN" =~ ^[A-Za-z0-9._/-]+$ ]]; then
  echo "ERROR: SESSION_MANAGER_PLUGIN_BIN failed strict binary path validation (expected ^[A-Za-z0-9._/-]+$)." >&2
  exit 2
fi

if [[ ! "$SSM_SSH_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]]; then
  echo "ERROR: SSM_SSH_USER failed strict username validation (expected ^[a-z_][a-z0-9_-]{0,31}$)." >&2
  exit 2
fi

if [[ ! "$SSM_SSH_PORT" =~ ^[1-9][0-9]{0,4}$ ]] || (( SSM_SSH_PORT > 65535 )); then
  echo "ERROR: SSM_SSH_PORT must be an integer between 1 and 65535." >&2
  exit 2
fi

if [[ ! "$SSM_SSH_CONNECT_TIMEOUT" =~ ^[1-9][0-9]*$ ]]; then
  echo "ERROR: SSM_SSH_CONNECT_TIMEOUT must be a positive integer." >&2
  exit 2
fi

if [[ ! "$SSM_SSH_SERVER_ALIVE_INTERVAL" =~ ^[1-9][0-9]*$ ]]; then
  echo "ERROR: SSM_SSH_SERVER_ALIVE_INTERVAL must be a positive integer." >&2
  exit 2
fi

if [[ ! "$SSM_SSH_SERVER_ALIVE_COUNT_MAX" =~ ^[1-9][0-9]*$ ]]; then
  echo "ERROR: SSM_SSH_SERVER_ALIVE_COUNT_MAX must be a positive integer." >&2
  exit 2
fi

command -v python3 >/dev/null 2>&1 || { echo "ERROR: python3 is required." >&2; exit 1; }

validate_ssh_key_file() {
  local key_file="$1"
  if [[ -z "$key_file" ]]; then
    echo "ERROR: SSM_SSH_KEY_FILE is required for ssh-session transport." >&2
    return 1
  fi
  if [[ "$key_file" == *$'\n'* || "$key_file" == *$'\r'* ]]; then
    echo "ERROR: SSM_SSH_KEY_FILE must not contain newlines." >&2
    return 1
  fi
  python3 - "$key_file" <<'PY'
import os, stat, sys

p = sys.argv[1]
if p == "/dev/null" or os.path.realpath(p) == "/dev/null":
    sys.stderr.write("ERROR: SSM_SSH_KEY_FILE must not point to /dev/null.\n")
    sys.exit(1)
try:
    st = os.lstat(p)
except OSError:
    sys.stderr.write("ERROR: SSM_SSH_KEY_FILE does not exist or is unreadable.\n")
    sys.exit(1)
if stat.S_ISLNK(st.st_mode):
    sys.stderr.write("ERROR: SSM_SSH_KEY_FILE must not be a symlink.\n")
    sys.exit(1)
if not stat.S_ISREG(st.st_mode):
    sys.stderr.write("ERROR: SSM_SSH_KEY_FILE must be a regular file.\n")
    sys.exit(1)
if st.st_size <= 0:
    sys.stderr.write("ERROR: SSM_SSH_KEY_FILE must not be empty.\n")
    sys.exit(1)
mode = stat.S_IMODE(st.st_mode)
if (mode & 0o077) != 0:
    sys.stderr.write(f"ERROR: SSM_SSH_KEY_FILE has overly permissive mode {oct(mode)[2:]} (must have zero group/other bits, e.g. 0600 or 0400).\n")
    sys.exit(1)
if not os.access(p, os.R_OK):
    sys.stderr.write("ERROR: SSM_SSH_KEY_FILE is not readable.\n")
    sys.exit(1)
PY
}

validate_ssh_known_hosts_file() {
  local kh_file="$1"
  if [[ -z "$kh_file" ]]; then
    echo "ERROR: SSM_SSH_KNOWN_HOSTS_FILE is required for ssh-session transport (pinned known_hosts)." >&2
    return 1
  fi
  if [[ "$kh_file" == *$'\n'* || "$kh_file" == *$'\r'* ]]; then
    echo "ERROR: SSM_SSH_KNOWN_HOSTS_FILE must not contain newlines." >&2
    return 1
  fi
  python3 - "$kh_file" <<'PY'
import os, stat, sys

p = sys.argv[1]
if p == "/dev/null" or os.path.realpath(p) == "/dev/null":
    sys.stderr.write("ERROR: SSM_SSH_KNOWN_HOSTS_FILE must not point to /dev/null.\n")
    sys.exit(1)
try:
    st = os.lstat(p)
except OSError:
    sys.stderr.write("ERROR: SSM_SSH_KNOWN_HOSTS_FILE does not exist or is unreadable.\n")
    sys.exit(1)
if stat.S_ISLNK(st.st_mode):
    sys.stderr.write("ERROR: SSM_SSH_KNOWN_HOSTS_FILE must not be a symlink.\n")
    sys.exit(1)
if not stat.S_ISREG(st.st_mode):
    sys.stderr.write("ERROR: SSM_SSH_KNOWN_HOSTS_FILE must be a regular file.\n")
    sys.exit(1)
if st.st_size <= 0:
    sys.stderr.write("ERROR: SSM_SSH_KNOWN_HOSTS_FILE must not be empty.\n")
    sys.exit(1)
if not os.access(p, os.R_OK):
    sys.stderr.write("ERROR: SSM_SSH_KNOWN_HOSTS_FILE is not readable.\n")
    sys.exit(1)

valid_entries = 0
with open(p, "r", encoding="utf-8", errors="replace") as fh:
    for raw_line in fh:
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) >= 3:
            valid_entries += 1
if valid_entries == 0:
    sys.stderr.write("ERROR: SSM_SSH_KNOWN_HOSTS_FILE contains no valid host key entries.\n")
    sys.exit(1)
PY
}

# Validate SSH files upfront: mandatory in ssh-session mode, validated if provided in auto mode.
if [[ "$SSM_TRANSPORT" == "ssh-session" ]]; then
  validate_ssh_key_file "$SSM_SSH_KEY_FILE" || exit 2
  validate_ssh_known_hosts_file "$SSM_SSH_KNOWN_HOSTS_FILE" || exit 2
elif [[ "$SSM_TRANSPORT" == "auto" ]]; then
  if [[ -n "$SSM_SSH_KEY_FILE" ]]; then
    validate_ssh_key_file "$SSM_SSH_KEY_FILE" || exit 2
  fi
  if [[ -n "$SSM_SSH_KNOWN_HOSTS_FILE" ]]; then
    validate_ssh_known_hosts_file "$SSM_SSH_KNOWN_HOSTS_FILE" || exit 2
  fi
fi

# ---------------------------------------------------------------------------
# Build zero-secret 3-phase remote command list with tmpfs backup & automatic rollback
# (REFRESH_REASON is NEVER interpolated into remote shell code)
# ---------------------------------------------------------------------------
REMOTE_COMMANDS=(
  "#!/usr/bin/env bash"
  "set +x"
  "set -euo pipefail"
  "umask 077"
  "PREV_BACKUPS=()"
  "cleanup_prev_backups() {"
  "  set +x"
  "  local f"
  "  for f in \"\${PREV_BACKUPS[@]:-}\"; do"
  "    if [[ -n \"\$f\" && -f \"\$f\" && ! -L \"\$f\" ]]; then"
  "      shred -u \"\$f\" 2>/dev/null || rm -f \"\$f\""
  "    elif [[ -n \"\$f\" && -e \"\$f\" ]]; then"
  "      rm -f \"\$f\""
  "    fi"
  "  done"
  "}"
  "trap cleanup_prev_backups EXIT INT TERM"
  "assert_tmpfs_dir() {"
  "  local dir=\"\$1\""
  "  test -d \"\$dir\" && test ! -L \"\$dir\" || { echo \"ERROR: invalid tmpfs dir \$dir\" >&2; return 1; }"
  "  local dir_meta=\"\""
  "  dir_meta=\"\$(stat -c '%a %U:%G' \"\$dir\" 2>/dev/null)\" || { echo \"ERROR: stat failed on tmpfs dir \$dir\" >&2; return 1; }"
  "  test \"\$dir_meta\" = \"700 root:root\" || { echo \"ERROR: \$dir mode/owner mismatch (got \${dir_meta:-unknown}, expected 700 root:root)\" >&2; return 1; }"
  "  local fstype_stat=\"\""
  "  fstype_stat=\"\$(stat -f -c '%T' \"\$dir\" 2>/dev/null | head -n1 | tr -d '[:space:]')\" || { echo \"ERROR: stat -f failed on \$dir\" >&2; return 1; }"
  "  test \"\$fstype_stat\" = \"tmpfs\" || { echo \"ERROR: \$dir is not tmpfs via stat -f -c %T (got \${fstype_stat:-unknown})\" >&2; return 1; }"
  "  if command -v findmnt >/dev/null 2>&1; then"
  "    local fstype_mnt=\"\""
  "    fstype_mnt=\"\$(findmnt -no FSTYPE --target \"\$dir\" 2>/dev/null | head -n1 | tr -d '[:space:]')\" || { echo \"ERROR: findmnt failed on \$dir\" >&2; return 1; }"
  "    test \"\$fstype_mnt\" = \"tmpfs\" || { echo \"ERROR: \$dir is not tmpfs via findmnt (got \${fstype_mnt:-unknown})\" >&2; return 1; }"
  "  fi"
  "}"
  "verify_tmpfs_env_file() {"
  "  local dir=\"\$1\""
  "  local file=\"\$2\""
  "  assert_tmpfs_dir \"\$dir\" || return 1"
  "  test -f \"\$file\" && test ! -L \"\$file\" || { echo \"ERROR: missing or symlink env file \$file\" >&2; return 1; }"
  "  test -s \"\$file\" || { echo \"ERROR: env file \$file is empty\" >&2; return 1; }"
  "  local meta=\"\""
  "  meta=\"\$(stat -c '%a %U:%G' \"\$file\" 2>/dev/null)\" || { echo \"ERROR: stat failed on \$file\" >&2; return 1; }"
  "  test \"\$meta\" = \"400 root:root\" || { echo \"ERROR: \$file mode/owner mismatch (got \${meta:-unknown}, expected 400 root:root)\" >&2; return 1; }"
  "  local key_count=\"\""
  "  key_count=\"\$(wc -l < \"\$file\" | tr -d '[:space:]')\" || { echo \"ERROR: failed counting keys in \$file\" >&2; return 1; }"
  "  test -n \"\$key_count\" && test \"\$key_count\" -gt 0 2>/dev/null || { echo \"ERROR: env file \$file has zero lines\" >&2; return 1; }"
  "  echo \"OK tmpfs env verified: path=\$file fstype=tmpfs dir_mode=0700 mode=0400 owner=root:root keys=\$key_count\""
  "}"
  "backup_existing_tmpfs_env() {"
  "  local dir=\"\$1\""
  "  local file=\"\$2\""
  "  local backup=\"\$3\""
  "  if [[ -L \"\$dir\" ]]; then echo \"ERROR: refusing symlink dir \$dir\" >&2; return 1; fi"
  "  if [[ -L \"\$file\" ]]; then echo \"ERROR: refusing symlink env file \$file\" >&2; return 1; fi"
  "  if [[ -d \"\$dir\" ]]; then assert_tmpfs_dir \"\$dir\" || return 1; fi"
  "  if [[ -f \"\$file\" ]]; then"
  "    if [[ -L \"\$backup\" || -e \"\$backup\" ]]; then rm -f \"\$backup\" || return 1; fi"
  "    install -m 0400 -o 0 -g 0 \"\$file\" \"\$backup\" || { echo \"ERROR: failed staging backup \$backup\" >&2; return 1; }"
  "    PREV_BACKUPS+=(\"\$backup\")"
  "    local meta=\"\""
  "    meta=\"\$(stat -c '%a %U:%G' \"\$backup\" 2>/dev/null)\" || { echo \"ERROR: stat failed on backup \$backup\" >&2; return 1; }"
  "    test \"\$meta\" = \"400 root:root\" || { echo \"ERROR: backup \$backup mode/owner mismatch (got \${meta:-unknown})\" >&2; return 1; }"
  "    echo \"OK tmpfs backup staged: \$backup (fstype=tmpfs mode=0400 owner=root:root)\""
  "  else"
  "    echo \"INFO no existing env file at \$file to back up\""
  "  fi"
  "}"
  "restore_tmpfs_env_only() {"
  "  local dir=\"\$1\""
  "  local file=\"\$2\""
  "  local backup=\"\$3\""
  "  if [[ -f \"\$backup\" && ! -L \"\$backup\" ]]; then"
  "    assert_tmpfs_dir \"\$dir\" || return 1"
  "    mv -f \"\$backup\" \"\$file\" || { echo \"ERROR: failed restoring \$backup to \$file\" >&2; return 1; }"
  "    verify_tmpfs_env_file \"\$dir\" \"\$file\" || return 1"
  "  fi"
  "}"
  "poll_local_health() {"
  "  local label=\"\$1\""
  "  local url=\"\$2\""
  "  local max_attempts=\"\$3\""
  "  local deadline_seconds=\"\${4:-60}\""
  "  local expect_ok_json=\"\${5:-false}\""
  "  local attempt=1"
  "  local code=\"000\""
  "  local resp=\"\""
  "  local body=\"\""
  "  local nl=\$'\n'"
  "  local end_sec=\$((SECONDS + deadline_seconds))"
  "  while [ \"\$attempt\" -le \"\$max_attempts\" ]; do"
  "    resp=\"\$(curl -sS -w '\n%{http_code}' --connect-timeout 3 --max-time 5 \"\$url\" || true)\""
  "    if [[ \"\$resp\" == *\"\$nl\"* ]]; then"
  "      code=\"\${resp##*\"\$nl\"}\""
  "      body=\"\${resp%\"\$nl\"*}\""
  "    else"
  "      code=\"\${resp:-000}\""
  "      body=\"\""
  "    fi"
  "    if [ \"\$code\" = \"200\" ]; then"
  "      if [ \"\$expect_ok_json\" = \"true\" ]; then"
  "        if printf '%s' \"\$body\" | grep -Eq '\"ok\"[[:space:]]*:[[:space:]]*true'; then"
  "          echo \"OK local health passed: \$label (\$url) HTTP 200 ok=true (attempt \$attempt/\$max_attempts)\""
  "          return 0"
  "        fi"
  "        echo \"WARN local health \$label (\$url) returned HTTP 200 without ok=true (attempt \$attempt/\$max_attempts)\" >&2"
  "      else"
  "        echo \"OK local health passed: \$label (\$url) HTTP 200 (attempt \$attempt/\$max_attempts)\""
  "        return 0"
  "      fi"
  "    fi"
  "    if [ \"\$SECONDS\" -ge \"\$end_sec\" ]; then"
  "      echo \"ERROR: local health check exceeded \${deadline_seconds}s deadline for \$label (\$url), last HTTP \${code:-000}\" >&2"
  "      return 1"
  "    fi"
  "    if [ \"\$attempt\" -lt \"\$max_attempts\" ]; then"
  "      sleep 2"
  "    fi"
  "    attempt=\$((attempt + 1))"
  "  done"
  "  echo \"ERROR: local health check failed for \$label (\$url), last HTTP \${code:-000}\" >&2"
  "  return 1"
  "}"
  "rollback_service() {"
  "  local label=\"\$1\""
  "  local svc=\"\$2\""
  "  local dir=\"\$3\""
  "  local file=\"\$4\""
  "  local backup=\"\$5\""
  "  local health_url=\"\$6\""
  "  local expect_ok_json=\"\${7:-false}\""
  "  echo \"ROLLBACK: triggering automatic tmpfs restore for \$svc...\" >&2"
  "  if [[ ! -f \"\$backup\" || -L \"\$backup\" ]]; then"
  "    echo \"ROLLBACK ERROR: no valid tmpfs backup at \$backup for \$svc\" >&2"
  "    return 1"
  "  fi"
  "  assert_tmpfs_dir \"\$dir\" || return 1"
  "  mv -f \"\$backup\" \"\$file\" || { echo \"ROLLBACK ERROR: failed moving \$backup to \$file\" >&2; return 1; }"
  "  verify_tmpfs_env_file \"\$dir\" \"\$file\" || return 1"
  "  systemctl reset-failed \"\$svc\" || true"
  "  systemctl restart --job-mode=ignore-dependencies \"\$svc\" || { echo \"ROLLBACK ERROR: systemctl restart failed for \$svc\" >&2; return 1; }"
  "  systemctl is-active --quiet \"\$svc\" || { echo \"ROLLBACK ERROR: \$svc not active after rollback restart\" >&2; return 1; }"
  "  if [[ \"\$svc\" == \"cka-simulator.service\" ]]; then"
  "    systemctl is-active --quiet cka-imds-isolation.service || { echo \"ROLLBACK ERROR: cka-imds-isolation.service not active after rollback\" >&2; return 1; }"
  "  fi"
  "  poll_local_health \"\$label\" \"\$health_url\" 30 \"\${HEALTH_POLL_DEADLINE_SECONDS:-60}\" \"\$expect_ok_json\" || { echo \"ROLLBACK ERROR: \$label health check failed after rollback\" >&2; return 1; }"
  "  echo \"ROLLBACK SUCCEEDED: \$svc restored from previous tmpfs backup and passed health check.\" >&2"
  "}"
  "CKA_BACKUP=\"/run/cka-simulator/.cka.env.prev.\$\$\""
  "ALLOY_BACKUP=\"/run/cka-alloy/.alloy.env.prev.\$\$\""
  "echo '[Phase A] Staging tmpfs backup and pre-validating AWS SSM parameters before restart...'"
)

if [[ "$REFRESH_TARGET" == "cka-simulator" || "$REFRESH_TARGET" == "all" ]]; then
  REMOTE_COMMANDS+=(
    "systemctl is-active --quiet cka-imds-isolation.service || { echo 'ERROR: [Phase A] cka-imds-isolation.service is not active; refusing to refresh cka-simulator.service.' >&2; exit 1; }"
    "backup_existing_tmpfs_env /run/cka-simulator /run/cka-simulator/cka.env \"\$CKA_BACKUP\""
  )
fi

if [[ "$REFRESH_TARGET" == "cka-alloy" || "$REFRESH_TARGET" == "all" ]]; then
  REMOTE_COMMANDS+=(
    "backup_existing_tmpfs_env /run/cka-alloy /run/cka-alloy/alloy.env \"\$ALLOY_BACKUP\""
  )
fi

REMOTE_COMMANDS+=(
  "if ! /usr/local/sbin/render-ssm-env.sh --target '${REFRESH_TARGET}' --region '${AWS_REGION}' --ssm-path '${SSM_PATH}'; then"
  "  echo 'ERROR: [Phase A] SSM pre-validation failed; restoring untouched tmpfs state without restarting live services.' >&2"
  "  restore_tmpfs_env_only /run/cka-simulator /run/cka-simulator/cka.env \"\$CKA_BACKUP\" || true"
  "  restore_tmpfs_env_only /run/cka-alloy /run/cka-alloy/alloy.env \"\$ALLOY_BACKUP\" || true"
  "  exit 1"
  "fi"
  "echo '[Phase A] Pre-validation and atomic tmpfs render succeeded.'"
)

if [[ "$REFRESH_TARGET" == "cka-simulator" || "$REFRESH_TARGET" == "all" ]]; then
  REMOTE_COMMANDS+=(
    "echo '[Phase B] Restarting cka-simulator.service...'"
    "systemctl reset-failed cka-simulator.service || true"
    "if ! (systemctl restart --job-mode=ignore-dependencies cka-simulator.service && systemctl is-active --quiet cka-simulator.service && systemctl is-active --quiet cka-imds-isolation.service && echo 'OK systemd active: cka-simulator.service (+ cka-imds-isolation.service)' && verify_tmpfs_env_file /run/cka-simulator /run/cka-simulator/cka.env && poll_local_health cka-simulator http://127.0.0.1:5174/api/health 30 \"\${HEALTH_POLL_DEADLINE_SECONDS:-60}\" true); then"
    "  echo 'ERROR: [Phase B/C] cka-simulator.service restart or health verification failed.' >&2"
    "  rollback_service cka-simulator cka-simulator.service /run/cka-simulator /run/cka-simulator/cka.env \"\$CKA_BACKUP\" http://127.0.0.1:5174/api/health true || true"
    "  restore_tmpfs_env_only /run/cka-alloy /run/cka-alloy/alloy.env \"\$ALLOY_BACKUP\" || true"
    "  exit 1"
    "fi"
  )
fi

if [[ "$REFRESH_TARGET" == "cka-alloy" || "$REFRESH_TARGET" == "all" ]]; then
  REMOTE_COMMANDS+=(
    "echo '[Phase B] Restarting cka-alloy.service...'"
    "systemctl reset-failed cka-alloy.service || true"
    "if ! (systemctl restart --job-mode=ignore-dependencies cka-alloy.service && systemctl is-active --quiet cka-alloy.service && echo 'OK systemd active: cka-alloy.service' && verify_tmpfs_env_file /run/cka-alloy /run/cka-alloy/alloy.env && poll_local_health cka-alloy http://127.0.0.1:12345/-/ready 30 \"\${HEALTH_POLL_DEADLINE_SECONDS:-60}\" false); then"
    "  echo 'ERROR: [Phase B/C] cka-alloy.service restart or health verification failed.' >&2"
    "  rollback_service cka-alloy cka-alloy.service /run/cka-alloy /run/cka-alloy/alloy.env \"\$ALLOY_BACKUP\" http://127.0.0.1:12345/-/ready false || true"
    "  exit 1"
    "fi"
  )
fi

REMOTE_COMMANDS+=(
  "echo '[Phase C] All post-restart tmpfs and health verifications passed.'"
)

SSM_PARAMS_JSON="$(python3 - "${REMOTE_COMMANDS[@]}" <<'PY'
import json
import sys
print(json.dumps({"commands": sys.argv[1:]}))
PY
)"

echo "=== Production AWS SSM Refresh Plan ==="
echo "Target              : ${REFRESH_TARGET}"
echo "Transport           : ${SSM_TRANSPORT}"
echo "AWS Region          : ${AWS_REGION}"
echo "SSM Path            : ${SSM_PATH}"
echo "EC2 Instance ID     : ${EC2_INSTANCE_ID}"
echo "Expected AWS Account: ${EXPECTED_AWS_ACCOUNT_ID:-"(not enforced)"}"
if [[ "$SSM_TRANSPORT" == "ssh-session" || -n "$SSM_SSH_KEY_FILE" || -n "$SSM_SSH_KNOWN_HOSTS_FILE" ]]; then
  echo "SSH User            : ${SSM_SSH_USER}"
  echo "SSH Key Configured  : $( [[ -n "$SSM_SSH_KEY_FILE" ]] && echo "yes" || echo "no" )"
  echo "SSH Known Hosts     : $( [[ -n "$SSM_SSH_KNOWN_HOSTS_FILE" ]] && echo "pinned" || echo "not configured" )"
fi
echo "Audit Reason        : ${REFRESH_REASON:-"(none)"}"
echo "Dry Run             : ${DRY_RUN}"

if [[ "$DRY_RUN" == "true" ]]; then
  echo "DRY_RUN=true: Validation succeeded. No AWS SSM command was sent."
  exit 0
fi

command -v "$AWS_BIN" >/dev/null 2>&1 || {
  echo "ERROR: AWS CLI ('${AWS_BIN}') is required and was not found in PATH." >&2
  exit 1
}

check_ssh_session_prereqs() {
  command -v "$SESSION_MANAGER_PLUGIN_BIN" >/dev/null 2>&1 || {
    echo "ERROR: AWS Session Manager plugin ('${SESSION_MANAGER_PLUGIN_BIN}') is required for ssh-session transport and was not found in PATH. See docs/jenkins-prod-ssm-refresh.md." >&2
    return 1
  }
  command -v "$SSH_BIN" >/dev/null 2>&1 || {
    echo "ERROR: OpenSSH client ('${SSH_BIN}') is required for ssh-session transport and was not found in PATH." >&2
    return 1
  }
  validate_ssh_key_file "$SSM_SSH_KEY_FILE" || return 1
  validate_ssh_known_hosts_file "$SSM_SSH_KNOWN_HOSTS_FILE" || return 1
}

if [[ "$SSM_TRANSPORT" == "ssh-session" ]]; then
  check_ssh_session_prereqs || exit 1
fi

sts_err_file=""
send_err_file=""
ssh_tmp_dir=""
staged_ssh_key=""
staged_known_hosts=""
cleanup_local_tmp() {
  set +x
  local f
  for f in "${sts_err_file:-}" "${send_err_file:-}" "${staged_ssh_key:-}" "${staged_known_hosts:-}"; do
    if [[ -n "$f" && -f "$f" && ! -L "$f" ]]; then
      shred -u "$f" 2>/dev/null || rm -f "$f"
    elif [[ -n "$f" && -e "$f" ]]; then
      rm -f "$f"
    fi
  done
  if [[ -n "${ssh_tmp_dir:-}" && -d "$ssh_tmp_dir" && ! -L "$ssh_tmp_dir" ]]; then
    rm -rf "$ssh_tmp_dir"
  fi
}
trap cleanup_local_tmp EXIT INT TERM

run_ssh_session_refresh() {
  check_ssh_session_prereqs || return 1

  ssh_tmp_dir="$(mktemp -d)"
  chmod 700 "$ssh_tmp_dir"
  staged_ssh_key="${ssh_tmp_dir}/id_key"
  staged_known_hosts="${ssh_tmp_dir}/known_hosts"
  install -m 0600 "$SSM_SSH_KEY_FILE" "$staged_ssh_key"
  install -m 0600 "$SSM_SSH_KNOWN_HOSTS_FILE" "$staged_known_hosts"

  echo "Dispatching AWS SSM refresh via ssh-session (AWS-StartSSHSession, InstanceId=${EC2_INSTANCE_ID}, User=${SSM_SSH_USER})..."

  python3 - \
    "$SSH_BIN" \
    "$AWS_BIN" \
    "$AWS_REGION" \
    "$EC2_INSTANCE_ID" \
    "$SSM_SSH_USER" \
    "$SSM_SSH_PORT" \
    "$staged_ssh_key" \
    "$staged_known_hosts" \
    "$SSM_SSH_CONNECT_TIMEOUT" \
    "$SSM_SSH_SERVER_ALIVE_INTERVAL" \
    "$SSM_SSH_SERVER_ALIVE_COUNT_MAX" \
    "$SSM_COMMAND_TIMEOUT_SECONDS" \
    "${REMOTE_COMMANDS[@]}" <<'PY'
import re
import subprocess
import sys

SENSITIVE_LINE_RE = re.compile(
    r"(?:^\s*[A-Z_][A-Z0-9_]*\s*=|\b(?:SECRET|TOKEN|KEY|PASSWORD|PASSPHRASE|HASH|DATABASE_URL|DSN|BEARER)\b\s*[:=]|\b[a-z][a-z0-9+.-]*://[^:@\s]+:[^@\s]+@|\$?scrypt\$|\bBearer\s+\S+|\b(?:glc|glsa)_[A-Za-z0-9+/=_-]+|\bGOCSPX-[A-Za-z0-9_-]+|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)",
    re.IGNORECASE,
)


def sanitize_output(text):
    if isinstance(text, bytes):
        text = text.decode("utf-8", errors="replace")
    lines = []
    for line in (text or "").splitlines():
        if SENSITIVE_LINE_RE.search(line):
            lines.append("[REDACTED_SENSITIVE_LINE]")
        else:
            lines.append(line)
    return "\n".join(lines).strip()


(
    ssh_bin,
    aws_bin,
    aws_region,
    instance_id,
    ssh_user,
    ssh_port,
    key_file,
    known_hosts_file,
    connect_timeout,
    alive_interval,
    alive_count_max,
    command_timeout_raw,
) = sys.argv[1:13]
remote_commands = sys.argv[13:]
remote_script = "\n".join(remote_commands) + "\n"
command_timeout = int(command_timeout_raw)

proxy_cmd = (
    f"{aws_bin} ssm start-session "
    "--target %h "
    "--document-name AWS-StartSSHSession "
    "--parameters portNumber=%p "
    f"--region {aws_region}"
)

remote_exec = (
    'if [ "$(id -u)" -eq 0 ]; then exec /bin/bash -s --; '
    'else sudo -n true || { echo "ERROR: passwordless sudo (-n) is required for ssh-session transport." >&2; exit 1; }; '
    'exec sudo -n /bin/bash -s --; fi'
)

argv = [
    ssh_bin,
    "-F", "/dev/null",
    "-T",
    "-i", key_file,
    "-p", ssh_port,
    "-o", "BatchMode=yes",
    "-o", "IdentitiesOnly=yes",
    "-o", "StrictHostKeyChecking=yes",
    "-o", f"UserKnownHostsFile={known_hosts_file}",
    "-o", "GlobalKnownHostsFile=/dev/null",
    "-o", "HostKeyAlgorithms=ssh-ed25519",
    "-o", "ForwardAgent=no",
    "-o", "ForwardX11=no",
    "-o", "ClearAllForwardings=yes",
    "-o", "PermitLocalCommand=no",
    "-o", "PasswordAuthentication=no",
    "-o", "KbdInteractiveAuthentication=no",
    "-o", f"ConnectTimeout={connect_timeout}",
    "-o", f"ServerAliveInterval={alive_interval}",
    "-o", f"ServerAliveCountMax={alive_count_max}",
    "-o", f"ProxyCommand={proxy_cmd}",
    "--",
    f"{ssh_user}@{instance_id}",
    remote_exec,
]

try:
    proc = subprocess.run(
        argv,
        input=remote_script,
        capture_output=True,
        text=True,
        timeout=command_timeout,
    )
except subprocess.TimeoutExpired as exc:
    sys.stderr.write(
        f"ERROR: AWS SSM ssh-session timed out after {command_timeout}s (InstanceId={instance_id}).\n"
    )
    out = sanitize_output(exc.stdout)
    err = sanitize_output(exc.stderr)
    if out:
        sys.stderr.write("--- Remote Stdout (Sanitized) ---\n" + out + "\n")
    if err:
        sys.stderr.write("--- Remote Stderr (Sanitized) ---\n" + err + "\n")
    sys.exit(1)

if proc.returncode == 0:
    sys.stdout.write(
        f"AWS SSM refresh succeeded via ssh-session (InstanceId={instance_id}, Status=Success).\n"
    )
    out = sanitize_output(proc.stdout)
    if out:
        sys.stdout.write("--- Remote Output (Sanitized) ---\n" + out + "\n")
    sys.exit(0)

sys.stderr.write(
    f"ERROR: AWS SSM refresh failed via ssh-session (InstanceId={instance_id}, ExitCode={proc.returncode}).\n"
)
out = sanitize_output(proc.stdout)
err = sanitize_output(proc.stderr)
if out:
    sys.stderr.write("--- Remote Stdout (Sanitized) ---\n" + out + "\n")
if err:
    sys.stderr.write("--- Remote Stderr (Sanitized) ---\n" + err + "\n")
sys.exit(1)
PY
}

# ---------------------------------------------------------------------------
# Optional AWS Account ID allowlist verification via STS (fail closed)
# ---------------------------------------------------------------------------
if [[ -n "$EXPECTED_AWS_ACCOUNT_ID" ]]; then
  sts_err_file="$(mktemp)"
  set +e
  caller_account="$("$AWS_BIN" sts get-caller-identity \
    --region "$AWS_REGION" \
    --query 'Account' \
    --output text 2>"$sts_err_file")"
  sts_rc=$?
  set -e

  if [[ $sts_rc -ne 0 ]]; then
    python3 - "$sts_err_file" "$sts_rc" <<'PY' >&2
import re, sys
raw = open(sys.argv[1], "r", encoding="utf-8", errors="replace").read()
match = re.search(r"\(([A-Za-z0-9_.-]+(?:Exception|Error|Denied))\)", raw)
code = match.group(1) if match else "STSGetCallerIdentityFailed"
sys.stdout.write(f"ERROR: aws sts get-caller-identity failed (exit={sys.argv[2]}, code={code}).\n")
PY
    exit 1
  fi

  caller_account="$(printf '%s' "$caller_account" | tr -d '[:space:]')"
  if [[ ! "$caller_account" =~ ^[0-9]{12}$ ]] || [[ "$caller_account" != "$EXPECTED_AWS_ACCOUNT_ID" ]]; then
    echo "ERROR: AWS caller account mismatch (expected approved account ${EXPECTED_AWS_ACCOUNT_ID})." >&2
    exit 1
  fi
  echo "Verified AWS caller account matches allowlisted account (${EXPECTED_AWS_ACCOUNT_ID})."
fi

# Direct ssh-session transport (no send-command attempt)
if [[ "$SSM_TRANSPORT" == "ssh-session" ]]; then
  run_ssh_session_refresh
  exit $?
fi

SSM_COMMENT="cka-simulator prod-ssm-refresh target=${REFRESH_TARGET}"

send_err_file="$(mktemp)"
set +e
command_id="$("$AWS_BIN" ssm send-command \
  --region "$AWS_REGION" \
  --document-name "AWS-RunShellScript" \
  --instance-ids "$EC2_INSTANCE_ID" \
  --timeout-seconds "$SSM_COMMAND_TIMEOUT_SECONDS" \
  --comment "$SSM_COMMENT" \
  --parameters "$SSM_PARAMS_JSON" \
  --query 'Command.CommandId' \
  --output text 2>"$send_err_file")"
send_rc=$?
set -e

if [[ $send_rc -ne 0 ]]; then
  send_err_code="$(python3 - "$send_err_file" <<'PY'
import re, sys
raw = open(sys.argv[1], "r", encoding="utf-8", errors="replace").read()
match = re.search(r"\(([A-Za-z0-9_.-]+(?:Exception|Error|Denied))\)", raw)
print(match.group(1) if match else "SSMSendCommandFailed")
PY
)"
  echo "ERROR: aws ssm send-command failed (exit=${send_rc}, code=${send_err_code})." >&2
  if [[ "$SSM_TRANSPORT" == "auto" && ( "$send_err_code" == "AccessDenied" || "$send_err_code" == "AccessDeniedException" ) ]]; then
    echo "WARN: send-command blocked pre-execution (code=${send_err_code}); falling back to ssh-session transport (AWS-StartSSHSession)." >&2
    run_ssh_session_refresh
    exit $?
  fi
  exit 1
fi

command_id="$(printf '%s' "$command_id" | tr -d '[:space:]')"
if [[ ! "$command_id" =~ ^[0-9a-fA-F-]{36}$ ]]; then
  echo "ERROR: aws ssm send-command did not return a valid UUID CommandId." >&2
  exit 1
fi

echo "Dispatched AWS SSM CommandId: ${command_id}"

start_ts="$(date +%s)"
while :; do
  set +e
  invocation_json="$("$AWS_BIN" ssm get-command-invocation \
    --region "$AWS_REGION" \
    --command-id "$command_id" \
    --instance-id "$EC2_INSTANCE_ID" \
    --output json 2>/dev/null)"
  poll_rc=$?
  set -e

  if [[ $poll_rc -eq 0 && -n "$invocation_json" ]]; then
    parsed_status="$(python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
except Exception:
    print("PARSE_ERROR")
    sys.exit(0)
status = data.get("Status")
print(status if isinstance(status, str) and status else "UNKNOWN")
' <<<"$invocation_json")"
    case "$parsed_status" in
      Success)
        echo "AWS SSM refresh succeeded (CommandId=${command_id}, Status=Success)."
        python3 -c '
import json, re, sys

SENSITIVE_LINE_RE = re.compile(
    r"(?:^\s*[A-Z_][A-Z0-9_]*\s*=|\b(?:SECRET|TOKEN|KEY|PASSWORD|PASSPHRASE|HASH|DATABASE_URL|DSN|BEARER)\b\s*[:=]|\b[a-z][a-z0-9+.-]*://[^:@\s]+:[^@\s]+@|\$?scrypt\$|\bBearer\s+\S+|\b(?:glc|glsa)_[A-Za-z0-9+/=_-]+|\bGOCSPX-[A-Za-z0-9_-]+|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)",
    re.IGNORECASE,
)

def sanitize_output(text: str) -> str:
    lines = []
    for line in (text or "").splitlines():
        if SENSITIVE_LINE_RE.search(line):
            lines.append("[REDACTED_SENSITIVE_LINE]")
        else:
            lines.append(line)
    return "\n".join(lines).strip()

data = json.load(sys.stdin)
out = sanitize_output(data.get("StandardOutputContent") or "")
if out:
    print("--- Remote Output (Sanitized) ---")
    print(out)
' <<<"$invocation_json"
        exit 0
        ;;
      Failed|TimedOut|Cancelled|Cancelling|Undeliverable|Terminated)
        if [[ "$SSM_TRANSPORT" == "auto" ]]; then
          pre_exec_access_denied="$(python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
except Exception:
    print("false")
    sys.exit(0)
status = data.get("Status")
status_details = data.get("StatusDetails")
rc = data.get("ResponseCode")
exec_start = data.get("ExecutionStartDateTime")
has_exec_start = (
    (isinstance(exec_start, str) and bool(exec_start.strip()))
    or (exec_start is not None and not isinstance(exec_start, str))
)
eligible = (
    status in ("Failed", "Undeliverable")
    and isinstance(status_details, str)
    and status_details.strip() in ("AccessDenied", "AccessDeniedException")
    and isinstance(rc, int)
    and not isinstance(rc, bool)
    and rc == -1
    and not has_exec_start
)
print("true" if eligible else "false")
' <<<"$invocation_json")"
          if [[ "$pre_exec_access_denied" == "true" ]]; then
            echo "WARN: AWS-RunShellScript blocked pre-execution (CommandId=${command_id}, Status=${parsed_status}, StatusDetails=AccessDenied, ResponseCode=-1, ExecutionStartDateTime=empty); falling back to ssh-session transport (AWS-StartSSHSession)." >&2
            run_ssh_session_refresh
            exit $?
          fi
        fi

        python3 -c '
import json, re, sys

SENSITIVE_LINE_RE = re.compile(
    r"(?:^\s*[A-Z_][A-Z0-9_]*\s*=|\b(?:SECRET|TOKEN|KEY|PASSWORD|PASSPHRASE|HASH|DATABASE_URL|DSN|BEARER)\b\s*[:=]|\b[a-z][a-z0-9+.-]*://[^:@\s]+:[^@\s]+@|\$?scrypt\$|\bBearer\s+\S+|\b(?:glc|glsa)_[A-Za-z0-9+/=_-]+|\bGOCSPX-[A-Za-z0-9_-]+|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)",
    re.IGNORECASE,
)

def sanitize_output(text: str) -> str:
    lines = []
    for line in (text or "").splitlines():
        if SENSITIVE_LINE_RE.search(line):
            lines.append("[REDACTED_SENSITIVE_LINE]")
        else:
            lines.append(line)
    return "\n".join(lines).strip()

data = json.load(sys.stdin)
cmd_id, status = sys.argv[1], sys.argv[2]
rc = data.get("ResponseCode")
details = data.get("StatusDetails") or ""
detail_suffix = f", StatusDetails={details}" if isinstance(details, str) and details else ""
print(f"ERROR: AWS SSM refresh failed (CommandId={cmd_id}, Status={status}{detail_suffix}, ResponseCode={rc}).")
out = sanitize_output(data.get("StandardOutputContent") or "")
err = sanitize_output(data.get("StandardErrorContent") or "")
if out:
    print("--- Remote Stdout (Sanitized) ---")
    print(out)
if err:
    print("--- Remote Stderr (Sanitized) ---")
    print(err)
' "$command_id" "$parsed_status" <<<"$invocation_json" >&2
        exit 1
        ;;
      Pending|InProgress|Delayed)
        echo "Waiting for AWS SSM CommandId=${command_id} (Status=${parsed_status})..."
        ;;
      *)
        echo "Waiting for AWS SSM CommandId=${command_id} (Status=${parsed_status})..."
        ;;
    esac
  else
    echo "Waiting for AWS SSM CommandId=${command_id} invocation registration..."
  fi

  now_ts="$(date +%s)"
  if (( now_ts - start_ts >= SSM_POLL_TIMEOUT_SECONDS )); then
    echo "ERROR: Timed out after ${SSM_POLL_TIMEOUT_SECONDS}s waiting for AWS SSM CommandId=${command_id}." >&2
    exit 1
  fi
  sleep "$SSM_POLL_SECONDS"
done
