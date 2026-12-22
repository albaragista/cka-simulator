#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

# Streams a locally verified immutable release bundle tarball (.tar.gz) to the
# approved EC2 staging directory over ED25519-pinned AWS-StartSSHSession before
# ci/deploy-ssm.sh executes `cka-simulator-deploy --artifact-digest <digest>`.
# Zero TCP port-22 exposure; zero shell interpolation of untrusted values.

: "${RELEASE_BUNDLE_FILE:?RELEASE_BUNDLE_FILE is required}"
: "${APPROVED_ARTIFACT_DIGEST:?APPROVED_ARTIFACT_DIGEST is required}"
: "${AWS_REGION:?AWS_REGION is required}"
: "${SSM_INSTANCE_IDS:?SSM_INSTANCE_IDS is required}"
: "${SSM_SSH_KEY_FILE:?SSM_SSH_KEY_FILE is required}"
: "${SSM_SSH_KNOWN_HOSTS_FILE:?SSM_SSH_KNOWN_HOSTS_FILE is required}"

AWS_BIN="${AWS_CLI_BIN:-aws}"
SSH_BIN="${SSH_CLI_BIN:-ssh}"
SESSION_MANAGER_PLUGIN_BIN="${SESSION_MANAGER_PLUGIN_BIN:-session-manager-plugin}"
SSM_SSH_USER="${SSM_SSH_USER:-ubuntu}"
SSM_SSH_PORT="${SSM_SSH_PORT:-22}"
SSM_SSH_CONNECT_TIMEOUT="${SSM_SSH_CONNECT_TIMEOUT:-15}"
SSM_SSH_SERVER_ALIVE_INTERVAL="${SSM_SSH_SERVER_ALIVE_INTERVAL:-10}"
SSM_SSH_SERVER_ALIVE_COUNT_MAX="${SSM_SSH_SERVER_ALIVE_COUNT_MAX:-3}"
SSM_STAGE_TIMEOUT_SECONDS="${SSM_STAGE_TIMEOUT_SECONDS:-300}"
REMOTE_STAGING_DIR="${REMOTE_STAGING_DIR:-/var/lib/cka-simulator/deploy-staging}"
MAX_RELEASE_BUNDLE_BYTES="${MAX_RELEASE_BUNDLE_BYTES:-268435456}" # 256 MiB

# Policy & allowlist checks (fail closed with exit 2)
if [[ -n "${ALLOWED_AWS_REGION:-}" && "$AWS_REGION" != "$ALLOWED_AWS_REGION" ]]; then
  echo "ERROR: AWS_REGION is not approved." >&2
  exit 1
fi
if [[ -n "${ALLOWED_AWS_ACCOUNT_ID:-}" && "${AWS_ACCOUNT_ID:-}" != "$ALLOWED_AWS_ACCOUNT_ID" ]]; then
  echo "ERROR: AWS_ACCOUNT_ID is not approved." >&2
  exit 1
fi
if [[ -n "${ALLOWED_SSM_TARGETS:-}" && "$SSM_INSTANCE_IDS" != "$ALLOWED_SSM_TARGETS" ]]; then
  echo "ERROR: SSM_INSTANCE_IDS is not approved." >&2
  exit 1
fi

[[ "$AWS_REGION" =~ ^[a-z]{2}(-[a-z]+)+-[0-9]+$ ]] || { echo 'ERROR: AWS_REGION failed strict region validation.' >&2; exit 2; }
[[ "$APPROVED_ARTIFACT_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo 'ERROR: APPROVED_ARTIFACT_DIGEST must match ^sha256:[0-9a-f]{64}$.' >&2; exit 2; }
[[ "$AWS_BIN" =~ ^[A-Za-z0-9._/-]+$ ]] || { echo 'ERROR: AWS_CLI_BIN failed strict binary path validation.' >&2; exit 2; }
[[ "$SSH_BIN" =~ ^[A-Za-z0-9._/-]+$ ]] || { echo 'ERROR: SSH_CLI_BIN failed strict binary path validation.' >&2; exit 2; }
[[ "$SESSION_MANAGER_PLUGIN_BIN" =~ ^[A-Za-z0-9._/-]+$ ]] || { echo 'ERROR: SESSION_MANAGER_PLUGIN_BIN failed strict binary path validation.' >&2; exit 2; }
[[ "$SSM_SSH_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || { echo 'ERROR: SSM_SSH_USER failed strict username validation.' >&2; exit 2; }
if [[ ! "$SSM_SSH_PORT" =~ ^[1-9][0-9]{0,4}$ ]] || (( SSM_SSH_PORT > 65535 )); then
  echo 'ERROR: SSM_SSH_PORT must be an integer between 1 and 65535.' >&2; exit 2
fi
[[ "$SSM_SSH_CONNECT_TIMEOUT" =~ ^[1-9][0-9]*$ ]] || { echo 'ERROR: SSM_SSH_CONNECT_TIMEOUT must be a positive integer.' >&2; exit 2; }
[[ "$SSM_SSH_SERVER_ALIVE_INTERVAL" =~ ^[1-9][0-9]*$ ]] || { echo 'ERROR: SSM_SSH_SERVER_ALIVE_INTERVAL must be a positive integer.' >&2; exit 2; }
[[ "$SSM_SSH_SERVER_ALIVE_COUNT_MAX" =~ ^[1-9][0-9]*$ ]] || { echo 'ERROR: SSM_SSH_SERVER_ALIVE_COUNT_MAX must be a positive integer.' >&2; exit 2; }
[[ "$SSM_STAGE_TIMEOUT_SECONDS" =~ ^[1-9][0-9]*$ ]] || { echo 'ERROR: SSM_STAGE_TIMEOUT_SECONDS must be a positive integer.' >&2; exit 2; }
[[ "$MAX_RELEASE_BUNDLE_BYTES" =~ ^[1-9][0-9]*$ ]] || { echo 'ERROR: MAX_RELEASE_BUNDLE_BYTES must be a positive integer.' >&2; exit 2; }
if [[ ! "$REMOTE_STAGING_DIR" =~ ^/[A-Za-z0-9._/-]+$ ]] || [[ "$REMOTE_STAGING_DIR" == *".."* ]] || [[ "$REMOTE_STAGING_DIR" == "/" ]]; then
  echo 'ERROR: REMOTE_STAGING_DIR must be a normalized absolute path (not "/").' >&2
  exit 2
fi

IFS=',' read -r -a targets <<< "$SSM_INSTANCE_IDS"
(( ${#targets[@]} > 0 )) || { echo 'ERROR: SSM_INSTANCE_IDS must contain at least one instance ID.' >&2; exit 2; }
for target in "${targets[@]}"; do
  [[ "$target" =~ ^i-[0-9a-f]{8,17}$ ]] || { echo "ERROR: SSM_INSTANCE_IDS entry '${target}' must match ^i-[0-9a-f]{8,17}$." >&2; exit 2; }
done

command -v python3 >/dev/null 2>&1 || { echo 'ERROR: python3 is required.' >&2; exit 1; }
command -v "$AWS_BIN" >/dev/null 2>&1 || { echo "ERROR: AWS CLI ('${AWS_BIN}') is required." >&2; exit 1; }
command -v "$SSH_BIN" >/dev/null 2>&1 || { echo "ERROR: OpenSSH client ('${SSH_BIN}') is required." >&2; exit 1; }
command -v "$SESSION_MANAGER_PLUGIN_BIN" >/dev/null 2>&1 || { echo "ERROR: AWS Session Manager plugin ('${SESSION_MANAGER_PLUGIN_BIN}') is required." >&2; exit 1; }

digest_hex="${APPROVED_ARTIFACT_DIGEST#sha256:}"

# Validate release bundle file (regular, non-symlink, size-bounded, exact SHA-256 match)
python3 - "$RELEASE_BUNDLE_FILE" "$digest_hex" "$MAX_RELEASE_BUNDLE_BYTES" <<'PY'
import hashlib, os, stat, sys

bundle_path, expected_hex, max_bytes = sys.argv[1], sys.argv[2], int(sys.argv[3])
try:
    st = os.lstat(bundle_path)
except OSError:
    sys.stderr.write("ERROR: RELEASE_BUNDLE_FILE does not exist or is unreadable.\n")
    sys.exit(2)
if stat.S_ISLNK(st.st_mode):
    sys.stderr.write("ERROR: RELEASE_BUNDLE_FILE must not be a symlink.\n")
    sys.exit(2)
if not stat.S_ISREG(st.st_mode):
    sys.stderr.write("ERROR: RELEASE_BUNDLE_FILE must be a regular file.\n")
    sys.exit(2)
if st.st_size <= 0 or st.st_size > max_bytes:
    sys.stderr.write(f"ERROR: RELEASE_BUNDLE_FILE size {st.st_size} out of allowed range (1..{max_bytes}).\n")
    sys.exit(2)
h = hashlib.sha256()
with open(bundle_path, "rb") as fh:
    for chunk in iter(lambda: fh.read(65536), b""):
        h.update(chunk)
got = h.hexdigest()
if got != expected_hex:
    sys.stderr.write("ERROR: RELEASE_BUNDLE_FILE SHA-256 does not match APPROVED_ARTIFACT_DIGEST.\n")
    sys.exit(1)
PY

# Validate SSH key & known_hosts identically to ci/deploy-ssm.sh (SSM-DEPLOY-06)
python3 - "$SSM_SSH_KEY_FILE" "$SSM_SSH_KNOWN_HOSTS_FILE" <<'PY'
import os, stat, sys

key_path, kh_path = sys.argv[1:3]

for label, p, check_mode in (
    ("SSM_SSH_KEY_FILE", key_path, True),
    ("SSM_SSH_KNOWN_HOSTS_FILE", kh_path, False),
):
    if not p or "\n" in p or "\r" in p:
        sys.stderr.write(f"ERROR: {label} is missing or contains newlines.\n")
        sys.exit(2)
    if p == "/dev/null" or os.path.realpath(p) == "/dev/null":
        sys.stderr.write(f"ERROR: {label} must not point to /dev/null.\n")
        sys.exit(2)
    try:
        st = os.lstat(p)
    except OSError:
        sys.stderr.write(f"ERROR: {label} does not exist or is unreadable.\n")
        sys.exit(2)
    if stat.S_ISLNK(st.st_mode):
        sys.stderr.write(f"ERROR: {label} must not be a symlink.\n")
        sys.exit(2)
    if not stat.S_ISREG(st.st_mode) or st.st_size <= 0:
        sys.stderr.write(f"ERROR: {label} must be a non-empty regular file.\n")
        sys.exit(2)
    if check_mode and (stat.S_IMODE(st.st_mode) & 0o077) != 0:
        sys.stderr.write(f"ERROR: {label} has overly permissive mode (must be 0600 or 0400).\n")
        sys.exit(2)
    if not os.access(p, os.R_OK):
        sys.stderr.write(f"ERROR: {label} is not readable.\n")
        sys.exit(2)

valid_entries = 0
with open(kh_path, "r", encoding="utf-8", errors="replace") as fh:
    for raw_line in fh:
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if len(line.split()) >= 3:
            valid_entries += 1
if valid_entries == 0:
    sys.stderr.write("ERROR: SSM_SSH_KNOWN_HOSTS_FILE contains no valid host key entries.\n")
    sys.exit(2)
PY

ssh_tmp_dir="$(mktemp -d)"
chmod 700 "$ssh_tmp_dir"
staged_ssh_key="${ssh_tmp_dir}/id_key"
staged_known_hosts="${ssh_tmp_dir}/known_hosts"
cleanup_local_tmp() {
  set +x
  local f
  for f in "${staged_ssh_key:-}" "${staged_known_hosts:-}"; do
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

install -m 0600 "$SSM_SSH_KEY_FILE" "$staged_ssh_key"
install -m 0600 "$SSM_SSH_KNOWN_HOSTS_FILE" "$staged_known_hosts"

for target in "${targets[@]}"; do
  python3 - \
    "$SSH_BIN" \
    "$AWS_BIN" \
    "$AWS_REGION" \
    "$target" \
    "$SSM_SSH_USER" \
    "$SSM_SSH_PORT" \
    "$staged_ssh_key" \
    "$staged_known_hosts" \
    "$SSM_SSH_CONNECT_TIMEOUT" \
    "$SSM_SSH_SERVER_ALIVE_INTERVAL" \
    "$SSM_SSH_SERVER_ALIVE_COUNT_MAX" \
    "$SSM_STAGE_TIMEOUT_SECONDS" \
    "$RELEASE_BUNDLE_FILE" \
    "$REMOTE_STAGING_DIR" \
    "$digest_hex" <<'PY'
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
    stage_timeout_raw,
    bundle_path,
    remote_staging_dir,
    digest_hex,
) = sys.argv[1:16]
stage_timeout = int(stage_timeout_raw)

proxy_cmd = (
    f"{aws_bin} ssm start-session "
    "--target %h "
    "--document-name AWS-StartSSHSession "
    "--parameters portNumber=%p "
    f"--region {aws_region}"
)

# Remote staging command receives validated absolute directory and 64-hex digest.
# Streams stdin to a 0600 temp file, verifies SHA-256 bit-for-bit, then atomically renames.
remote_cmd = (
    f"set -euo pipefail; umask 077; "
    f"d='{remote_staging_dir}'; h='{digest_hex}'; "
    f"test -d \"$d\" && test ! -L \"$d\"; "
    f"tmp=\"$d/.${{h}}.tar.gz.tmp.$$\"; final=\"$d/${{h}}.tar.gz\"; "
    f"trap 'rm -f \"$tmp\"' EXIT; "
    f"cat > \"$tmp\"; chmod 0600 \"$tmp\"; "
    f"got=\"$(sha256sum \"$tmp\" | awk '{{print $1}}')\"; "
    f"test \"$got\" = \"$h\"; "
    f"mv -f \"$tmp\" \"$final\"; trap - EXIT"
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
    remote_cmd,
]

try:
    with open(bundle_path, "rb") as bundle_fh:
        proc = subprocess.run(
            argv,
            stdin=bundle_fh,
            capture_output=True,
            timeout=stage_timeout,
        )
except subprocess.TimeoutExpired as exc:
    sys.stderr.write(f"ERROR: Artifact staging timed out after {stage_timeout}s for {instance_id}\n")
    out = sanitize_output(exc.stdout)
    err = sanitize_output(exc.stderr)
    if out:
        sys.stderr.write(out + "\n")
    if err:
        sys.stderr.write(err + "\n")
    sys.exit(1)

if proc.returncode == 0:
    sys.stdout.write(f"Staged verified artifact sha256:{digest_hex} on {instance_id} ({remote_staging_dir}/{digest_hex}.tar.gz)\n")
    out = sanitize_output(proc.stdout)
    if out:
        sys.stdout.write(out + "\n")
    sys.exit(0)

sys.stderr.write(f"ERROR: Artifact staging failed for {instance_id} (exit={proc.returncode})\n")
out = sanitize_output(proc.stdout)
err = sanitize_output(proc.stderr)
if out:
    sys.stderr.write(out + "\n")
if err:
    sys.stderr.write(err + "\n")
sys.exit(1)
PY
done
