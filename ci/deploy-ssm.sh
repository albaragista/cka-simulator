#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

# These values are centrally managed pipeline policy, never caller-provided equality checks.
: "${ALLOWED_SSM_DOCUMENT:?ALLOWED_SSM_DOCUMENT policy is required}"
: "${ALLOWED_SSM_TARGETS:?ALLOWED_SSM_TARGETS policy is required}"
: "${ALLOWED_AWS_ACCOUNT_ID:?ALLOWED_AWS_ACCOUNT_ID policy is required}"
: "${ALLOWED_AWS_REGION:?ALLOWED_AWS_REGION policy is required}"
: "${ARTIFACT_PROVENANCE_FILE:?ARTIFACT_PROVENANCE_FILE is required}"
readonly ALLOWED_DOCUMENT="$ALLOWED_SSM_DOCUMENT"
readonly ALLOWED_TARGETS="$ALLOWED_SSM_TARGETS"
readonly ALLOWED_ACCOUNT="$ALLOWED_AWS_ACCOUNT_ID"
readonly ALLOWED_REGION="$ALLOWED_AWS_REGION"
: "${SSM_DOCUMENT_NAME:?SSM_DOCUMENT_NAME is required}"
: "${SSM_INSTANCE_IDS:?SSM_INSTANCE_IDS is required}"
: "${SSM_COMMANDS:?SSM_COMMANDS is required}"
: "${GIT_COMMIT:?GIT_COMMIT is required}"
: "${DEPLOY_ENV:=non-production}"
: "${DEPLOY_ATTESTATION_FILE:=.ci/deployed-release.json}"

SSM_TRANSPORT="${SSM_TRANSPORT-auto}"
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
SSM_COMMAND_TIMEOUT_SECONDS="${SSM_COMMAND_TIMEOUT_SECONDS:-300}"

# Strict SSM_TRANSPORT & input allowlists (fail closed with exit 2)
case "$SSM_TRANSPORT" in
  auto|send-command|ssh-session) ;;
  *) echo "ERROR: SSM_TRANSPORT must be strictly 'auto', 'send-command', or 'ssh-session'." >&2; exit 2 ;;
esac

[[ "$SSM_DOCUMENT_NAME" == "$ALLOWED_DOCUMENT" ]] || { echo 'SSM document is not approved' >&2; exit 1; }
[[ "$SSM_INSTANCE_IDS" == "$ALLOWED_TARGETS" ]] || { echo 'SSM targets are not approved' >&2; exit 1; }
[[ "${AWS_ACCOUNT_ID:-}" == "$ALLOWED_ACCOUNT" && "${AWS_REGION:-}" == "$ALLOWED_REGION" ]] || { echo 'AWS account or region is not approved' >&2; exit 1; }
[[ "$AWS_REGION" =~ ^[a-z]{2}(-[a-z]+)+-[0-9]+$ ]] || { echo 'AWS_REGION failed strict region validation' >&2; exit 2; }
[[ "$SSM_COMMANDS" =~ ^cka-simulator-deploy\ --artifact-digest\ sha256:[0-9a-f]{64}$ ]] || { echo 'SSM command is not the approved deploy form' >&2; exit 1; }
[[ ! "$ALLOWED_DOCUMENT" =~ ^(CHANGE_ME|REPLACE_ME|TODO)$ && ! "$ALLOWED_TARGETS" =~ ^(CHANGE_ME|REPLACE_ME|TODO)$ && ! "$ALLOWED_ACCOUNT" =~ ^(CHANGE_ME|REPLACE_ME|TODO)$ && ! "$ALLOWED_REGION" =~ ^(CHANGE_ME|REPLACE_ME|TODO)$ ]] || { echo 'SSM policy contains an unapproved placeholder' >&2; exit 1; }

[[ "$AWS_BIN" =~ ^[A-Za-z0-9._/-]+$ ]] || { echo 'AWS_CLI_BIN failed strict binary path validation' >&2; exit 2; }
[[ "$SSH_BIN" =~ ^[A-Za-z0-9._/-]+$ ]] || { echo 'SSH_CLI_BIN failed strict binary path validation' >&2; exit 2; }
[[ "$SESSION_MANAGER_PLUGIN_BIN" =~ ^[A-Za-z0-9._/-]+$ ]] || { echo 'SESSION_MANAGER_PLUGIN_BIN failed strict binary path validation' >&2; exit 2; }
[[ "$SSM_SSH_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || { echo 'SSM_SSH_USER failed strict username validation' >&2; exit 2; }
if [[ ! "$SSM_SSH_PORT" =~ ^[1-9][0-9]{0,4}$ ]] || (( SSM_SSH_PORT > 65535 )); then
  echo 'SSM_SSH_PORT must be an integer between 1 and 65535' >&2; exit 2
fi
[[ "$SSM_SSH_CONNECT_TIMEOUT" =~ ^[1-9][0-9]*$ ]] || { echo 'SSM_SSH_CONNECT_TIMEOUT must be a positive integer' >&2; exit 2; }
[[ "$SSM_SSH_SERVER_ALIVE_INTERVAL" =~ ^[1-9][0-9]*$ ]] || { echo 'SSM_SSH_SERVER_ALIVE_INTERVAL must be a positive integer' >&2; exit 2; }
[[ "$SSM_SSH_SERVER_ALIVE_COUNT_MAX" =~ ^[1-9][0-9]*$ ]] || { echo 'SSM_SSH_SERVER_ALIVE_COUNT_MAX must be a positive integer' >&2; exit 2; }
[[ "$SSM_COMMAND_TIMEOUT_SECONDS" =~ ^[1-9][0-9]*$ ]] || { echo 'SSM_COMMAND_TIMEOUT_SECONDS must be a positive integer' >&2; exit 2; }

IFS=',' read -r -a targets <<< "$SSM_INSTANCE_IDS"
(( ${#targets[@]} > 0 )) || { echo 'SSM_INSTANCE_IDS must contain at least one instance ID' >&2; exit 2; }
for target in "${targets[@]}"; do
  [[ "$target" =~ ^i-[0-9a-f]{8,17}$ ]] || { echo "SSM_INSTANCE_IDS entry '${target}' must match ^i-[0-9a-f]{8,17}$" >&2; exit 2; }
done

approved_ref_count=0
if [[ -n "${APPROVED_DEPLOY_COMMIT_SHA:-}" ]]; then
  [[ "$APPROVED_DEPLOY_COMMIT_SHA" =~ ^[0-9a-f]{40}$ ]] || { echo 'APPROVED_DEPLOY_COMMIT_SHA must be a full SHA' >&2; exit 1; }
  [[ "$GIT_COMMIT" == "$APPROVED_DEPLOY_COMMIT_SHA" ]] || { echo 'deployment commit does not match approved SHA' >&2; exit 1; }
  approved_ref_count=1
fi
if [[ -n "${APPROVED_ARTIFACT_DIGEST:-}" ]]; then
  [[ "$APPROVED_ARTIFACT_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo 'APPROVED_ARTIFACT_DIGEST must be an immutable sha256 digest' >&2; exit 1; }
  command -v python3 >/dev/null 2>&1 || { echo 'python3 is required for immutable provenance validation' >&2; exit 1; }
  [[ -s "$ARTIFACT_PROVENANCE_FILE" ]] || { echo 'immutable artifact provenance is missing' >&2; exit 1; }
  python3 - "$ARTIFACT_PROVENANCE_FILE" "$APPROVED_ARTIFACT_DIGEST" "$GIT_COMMIT" <<'PY'
import json, re, sys

prov_path, approved_digest, git_commit = sys.argv[1:4]
try:
    with open(prov_path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
except Exception:
    sys.stderr.write("provenance must contain valid JSON\n")
    sys.exit(1)

if not isinstance(data, dict) or sorted(data.keys()) != ["artifactDigest", "commitSha"]:
    sys.stderr.write("provenance must contain exactly artifactDigest and commitSha\n")
    sys.exit(1)

prov_digest = data.get("artifactDigest")
prov_sha = data.get("commitSha")
if not isinstance(prov_digest, str):
    sys.stderr.write("provenance has no artifactDigest\n")
    sys.exit(1)
if not isinstance(prov_sha, str):
    sys.stderr.write("provenance has no commitSha\n")
    sys.exit(1)
if prov_digest != approved_digest:
    sys.stderr.write("provenance digest does not match approved digest\n")
    sys.exit(1)
if not re.fullmatch(r"[0-9a-f]{40}", prov_sha) or prov_sha != git_commit:
    sys.stderr.write("provenance commit SHA is not bound to GIT_COMMIT\n")
    sys.exit(1)
PY
  [[ "$SSM_COMMANDS" == "cka-simulator-deploy --artifact-digest $APPROVED_ARTIFACT_DIGEST" ]] || { echo 'artifact digest is not the approved deploy argument' >&2; exit 1; }
  approved_ref_count=$((approved_ref_count + 1))
fi
if [[ "$DEPLOY_ENV" == production && -z "${APPROVED_ARTIFACT_DIGEST:-}" ]]; then
  echo 'production requires APPROVED_ARTIFACT_DIGEST and immutable provenance' >&2; exit 1
fi
(( approved_ref_count > 0 )) || { echo 'an approved commit SHA or artifact digest is required' >&2; exit 1; }

# Production web build regression guard: verify compile-time VITE_API_BASE_URL (https://...)
# and VITE_WS_BASE_URL (wss://...) are configured and baked into dist/assets/index-*.js
# as exact compiled VITE_API_BASE_URL:/VITE_WS_BASE_URL: property values
# (never void 0 / undefined / null / empty / insecure / loopback), preventing LockScreenGate failure.
# VITE_NEON_AUTH_URL is optional; when supplied, it must be an HTTPS URL.
if [[ "$DEPLOY_ENV" == production ]]; then
  : "${VITE_API_BASE_URL:?production requires compile-time VITE_API_BASE_URL (https://...)}"
  : "${VITE_WS_BASE_URL:?production requires compile-time VITE_WS_BASE_URL (wss://...)}"
  command -v python3 >/dev/null 2>&1 || { echo 'python3 is required for production web bundle validation' >&2; exit 1; }
  web_dist_dir="${WEB_DIST_DIR:-apps/web/dist}"
  python3 - "$web_dist_dir" "$VITE_API_BASE_URL" "$VITE_WS_BASE_URL" "${VITE_NEON_AUTH_URL:-}" <<'PY'
import glob, os, re, sys
from urllib.parse import urlparse

dist_dir, api_url, ws_url, neon_auth_url = sys.argv[1:5]

RFC1123_HOST_RE = re.compile(
    r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$"
)
STRICT_ORIGIN_RE = re.compile(
    r"^(?P<scheme>https|wss)://(?P<host>[A-Za-z0-9.-]+)(?::(?P<port>[1-9][0-9]{0,4}))?$"
)


def validate_origin(raw, expected_scheme, label):
    if raw is None or raw == "":
        sys.stderr.write(f"ERROR: {label} must be a non-empty {expected_scheme}:// origin.\n")
        sys.exit(1)
    # Reject leading/trailing or embedded whitespace BEFORE any stripping.
    if raw != raw.strip() or any(c.isspace() for c in raw):
        sys.stderr.write(f"ERROR: {label} must not contain leading, trailing, or embedded whitespace.\n")
        sys.exit(1)
    if "@" in raw or "?" in raw or "#" in raw:
        sys.stderr.write(f"ERROR: {label} must not contain userinfo, query, or fragment.\n")
        sys.exit(1)
    m = STRICT_ORIGIN_RE.fullmatch(raw)
    if not m:
        sys.stderr.write(
            f"ERROR: {label} must be a strict {expected_scheme}://<hostname>[:<port>] origin with no path, query, or fragment.\n"
        )
        sys.exit(1)
    scheme = m.group("scheme")
    host = m.group("host")
    port_raw = m.group("port")
    if scheme != expected_scheme:
        sys.stderr.write(f"ERROR: {label} must use {expected_scheme}://.\n")
        sys.exit(1)
    if len(host) > 253 or not RFC1123_HOST_RE.fullmatch(host):
        sys.stderr.write(f"ERROR: {label} hostname failed strict RFC 1123 validation.\n")
        sys.exit(1)
    if port_raw is not None:
        port_num = int(port_raw)
        if port_num < 1 or port_num > 65535:
            sys.stderr.write(f"ERROR: {label} port must be between 1 and 65535.\n")
            sys.exit(1)
    parsed = urlparse(raw)
    if parsed.username is not None or parsed.password is not None or parsed.path or parsed.params or parsed.query or parsed.fragment:
        sys.stderr.write(f"ERROR: {label} must not contain userinfo, path, query, or fragment.\n")
        sys.exit(1)
    host_l = host.lower()
    if host_l in ("localhost", "127.0.0.1", "0.0.0.0", "::1") or host_l.endswith(".localhost") or host_l.startswith("127."):
        sys.stderr.write(f"ERROR: {label} must not point to a loopback host in production.\n")
        sys.exit(1)
    return raw


def validate_optional_https_url(raw, label):
    if raw == "":
        return None
    if raw != raw.strip() or any(c.isspace() for c in raw):
        sys.stderr.write(f"ERROR: {label} must not contain leading, trailing, or embedded whitespace.\n")
        sys.exit(1)
    if "@" in raw or "?" in raw or "#" in raw:
        sys.stderr.write(f"ERROR: {label} must not contain userinfo, query, or fragment.\n")
        sys.exit(1)
    parsed = urlparse(raw)
    if parsed.scheme != "https" or not parsed.netloc or parsed.username is not None or parsed.password is not None:
        sys.stderr.write(f"ERROR: {label} must be an HTTPS URL.\n")
        sys.exit(1)
    if parsed.hostname is None or len(parsed.hostname) > 253 or not RFC1123_HOST_RE.fullmatch(parsed.hostname):
        sys.stderr.write(f"ERROR: {label} hostname failed strict RFC 1123 validation.\n")
        sys.exit(1)
    try:
        port = parsed.port
    except ValueError:
        sys.stderr.write(f"ERROR: {label} port must be between 1 and 65535.\n")
        sys.exit(1)
    if port is not None and not (1 <= port <= 65535):
        sys.stderr.write(f"ERROR: {label} port must be between 1 and 65535.\n")
        sys.exit(1)
    host_l = parsed.hostname.lower()
    if host_l in ("localhost", "127.0.0.1", "0.0.0.0", "::1") or host_l.endswith(".localhost") or host_l.startswith("127."):
        sys.stderr.write(f"ERROR: {label} must not point to a loopback host in production.\n")
        sys.exit(1)
    return raw


api_url = validate_origin(api_url, "https", "VITE_API_BASE_URL")
ws_url = validate_origin(ws_url, "wss", "VITE_WS_BASE_URL")
validate_optional_https_url(neon_auth_url, "VITE_NEON_AUTH_URL")

assets_pattern = os.path.join(dist_dir, "assets", "index-*.js")
bundles = sorted(glob.glob(assets_pattern))
if not bundles:
    sys.stderr.write(f"ERROR: production web bundle not found at {assets_pattern}.\n")
    sys.exit(1)


def build_bad_prop_re(prop_name):
    return re.compile(
        rf"""(?:^|[{{,\s])(?:["'])?{prop_name}(?:["'])?\s*:\s*(?:"""
        r"""void\s*\(?\s*0\s*\)?"""
        r"""|undefined\b"""
        r"""|null\b"""
        r"""|(?P<eq>["'`])\s*(?P=eq)"""
        r"""|(?P<sq>["'`])(?:http|ws)://[^"'`]*?(?P=sq)"""
        r"""|(?P<lq>["'`])(?:https?|wss?)://(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[?::1\]?)(?:[:/"'`]|$)"""
        r""")""",
        re.IGNORECASE,
    )


def build_good_prop_re(prop_name, origin):
    return re.compile(
        rf"""(?:^|[{{,\s])(?:["'])?{prop_name}(?:["'])?\s*:\s*(?P<q>["'`])"""
        + re.escape(origin)
        + r"""/?(?P=q)"""
    )


bad_api_re = build_bad_prop_re("VITE_API_BASE_URL")
bad_ws_re = build_bad_prop_re("VITE_WS_BASE_URL")
good_api_re = build_good_prop_re("VITE_API_BASE_URL", api_url)
good_ws_re = build_good_prop_re("VITE_WS_BASE_URL", ws_url)

found_api = False
found_ws = False

for bundle_path in bundles:
    with open(bundle_path, "r", encoding="utf-8", errors="replace") as fh:
        content = fh.read()
    if bad_api_re.search(content):
        sys.stderr.write(
            f"ERROR: {bundle_path} contains invalid/missing/void 0/null/insecure/loopback VITE_API_BASE_URL; "
            "rebuild apps/web with VITE_API_BASE_URL exported.\n"
        )
        sys.exit(1)
    if bad_ws_re.search(content):
        sys.stderr.write(
            f"ERROR: {bundle_path} contains invalid/missing/void 0/null/insecure/loopback VITE_WS_BASE_URL; "
            "rebuild apps/web with VITE_WS_BASE_URL exported.\n"
        )
        sys.exit(1)
    if good_api_re.search(content):
        found_api = True
    if good_ws_re.search(content):
        found_ws = True

if not found_api or not found_ws:
    sys.stderr.write(
        "ERROR: built production web bundle dist/assets/index-*.js does not bind both configured "
        "VITE_API_BASE_URL and VITE_WS_BASE_URL property values.\n"
    )
    sys.exit(1)
PY
fi

poll_seconds="${SSM_POLL_SECONDS:-10}"
timeout_seconds="${SSM_POLL_TIMEOUT_SECONDS:-600}"
[[ "$poll_seconds" =~ ^[1-9][0-9]*$ && "$timeout_seconds" =~ ^[1-9][0-9]*$ ]] || { echo 'poll intervals must be positive integers' >&2; exit 2; }

command -v python3 >/dev/null 2>&1 || { echo 'python3 is required' >&2; exit 1; }
command -v "$AWS_BIN" >/dev/null 2>&1 || { echo 'AWS CLI is required' >&2; exit 1; }

validate_ssh_key_file() {
  local key_file="$1"
  if [[ -z "$key_file" ]]; then
    echo 'ERROR: SSM_SSH_KEY_FILE is required for ssh-session transport.' >&2
    return 1
  fi
  if [[ "$key_file" == *$'\n'* || "$key_file" == *$'\r'* ]]; then
    echo 'ERROR: SSM_SSH_KEY_FILE must not contain newlines.' >&2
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
    echo 'ERROR: SSM_SSH_KNOWN_HOSTS_FILE is required for ssh-session transport (pinned known_hosts).' >&2
    return 1
  fi
  if [[ "$kh_file" == *$'\n'* || "$kh_file" == *$'\r'* ]]; then
    echo 'ERROR: SSM_SSH_KNOWN_HOSTS_FILE must not contain newlines.' >&2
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
        if len(line.split()) >= 3:
            valid_entries += 1
if valid_entries == 0:
    sys.stderr.write("ERROR: SSM_SSH_KNOWN_HOSTS_FILE contains no valid host key entries.\n")
    sys.exit(1)
PY
}

check_ssh_session_prereqs() {
  command -v "$SESSION_MANAGER_PLUGIN_BIN" >/dev/null 2>&1 || {
    echo "ERROR: AWS Session Manager plugin ('${SESSION_MANAGER_PLUGIN_BIN}') is required for ssh-session transport." >&2
    return 1
  }
  command -v "$SSH_BIN" >/dev/null 2>&1 || {
    echo "ERROR: OpenSSH client ('${SSH_BIN}') is required for ssh-session transport." >&2
    return 1
  }
  validate_ssh_key_file "$SSM_SSH_KEY_FILE" || return 1
  validate_ssh_known_hosts_file "$SSM_SSH_KNOWN_HOSTS_FILE" || return 1
}

if [[ "$SSM_TRANSPORT" == "ssh-session" ]]; then
  validate_ssh_key_file "$SSM_SSH_KEY_FILE" || exit 2
  validate_ssh_known_hosts_file "$SSM_SSH_KNOWN_HOSTS_FILE" || exit 2
  check_ssh_session_prereqs || exit 1
elif [[ "$SSM_TRANSPORT" == "auto" ]]; then
  if [[ -n "$SSM_SSH_KEY_FILE" ]]; then
    validate_ssh_key_file "$SSM_SSH_KEY_FILE" || exit 2
  fi
  if [[ -n "$SSM_SSH_KNOWN_HOSTS_FILE" ]]; then
    validate_ssh_known_hosts_file "$SSM_SSH_KNOWN_HOSTS_FILE" || exit 2
  fi
fi

send_err_file=""
ssh_tmp_dir=""
staged_ssh_key=""
staged_known_hosts=""
cleanup_local_tmp() {
  set +x
  local f
  for f in "${send_err_file:-}" "${staged_ssh_key:-}" "${staged_known_hosts:-}"; do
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

deploy_digest="${SSM_COMMANDS#cka-simulator-deploy --artifact-digest }"

run_ssh_session_deploy_for_targets() {
  local -a ssh_targets=("$@")
  check_ssh_session_prereqs || return 1

  if [[ -z "$ssh_tmp_dir" ]]; then
    ssh_tmp_dir="$(mktemp -d)"
    chmod 700 "$ssh_tmp_dir"
    staged_ssh_key="${ssh_tmp_dir}/id_key"
    staged_known_hosts="${ssh_tmp_dir}/known_hosts"
    install -m 0600 "$SSM_SSH_KEY_FILE" "$staged_ssh_key"
    install -m 0600 "$SSM_SSH_KNOWN_HOSTS_FILE" "$staged_known_hosts"
  fi

  local t
  for t in "${ssh_targets[@]}"; do
    python3 - \
      "$SSH_BIN" \
      "$AWS_BIN" \
      "$AWS_REGION" \
      "$t" \
      "$SSM_SSH_USER" \
      "$SSM_SSH_PORT" \
      "$staged_ssh_key" \
      "$staged_known_hosts" \
      "$SSM_SSH_CONNECT_TIMEOUT" \
      "$SSM_SSH_SERVER_ALIVE_INTERVAL" \
      "$SSM_SSH_SERVER_ALIVE_COUNT_MAX" \
      "$SSM_COMMAND_TIMEOUT_SECONDS" \
      "$deploy_digest" <<'PY'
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
    artifact_digest,
) = sys.argv[1:14]
command_timeout = int(command_timeout_raw)

proxy_cmd = (
    f"{aws_bin} ssm start-session "
    "--target %h "
    "--document-name AWS-StartSSHSession "
    "--parameters portNumber=%p "
    f"--region {aws_region}"
)

remote_exec = (
    f'if [ "$(id -u)" -eq 0 ]; then exec /usr/local/sbin/cka-simulator-deploy --artifact-digest \'{artifact_digest}\'; '
    f'else exec sudo -n /usr/local/sbin/cka-simulator-deploy --artifact-digest \'{artifact_digest}\'; fi'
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
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=command_timeout,
    )
except subprocess.TimeoutExpired as exc:
    sys.stderr.write(f"ERROR: SSM ssh-session deployment timed out after {command_timeout}s for {instance_id}\n")
    out = sanitize_output(exc.stdout)
    err = sanitize_output(exc.stderr)
    if out:
        sys.stderr.write(out + "\n")
    if err:
        sys.stderr.write(err + "\n")
    sys.exit(1)

if proc.returncode == 0:
    sys.stdout.write(f"SSM deployment succeeded via ssh-session for {instance_id}\n")
    out = sanitize_output(proc.stdout)
    if out:
        sys.stdout.write(out + "\n")
    sys.exit(0)

sys.stderr.write(f"ERROR: SSM ssh-session deployment failed for {instance_id} (exit={proc.returncode})\n")
out = sanitize_output(proc.stdout)
err = sanitize_output(proc.stderr)
if out:
    sys.stderr.write(out + "\n")
if err:
    sys.stderr.write(err + "\n")
sys.exit(1)
PY
  done
}

used_transport="send-command"
command_id=""

if [[ "$SSM_TRANSPORT" == "ssh-session" ]]; then
  used_transport="ssh-session"
  run_ssh_session_deploy_for_targets "${targets[@]}"
  command_id="$(python3 -c 'import uuid; print(f"ssh-session-{uuid.uuid4()}")')"
else
  send_err_file="$(mktemp)"
  set +e
  command_id="$("$AWS_BIN" ssm send-command \
    --region "$AWS_REGION" \
    --document-name "$SSM_DOCUMENT_NAME" \
    --instance-ids "${targets[@]}" \
    --timeout-seconds "$SSM_COMMAND_TIMEOUT_SECONDS" \
    --parameters "commands=$SSM_COMMANDS" \
    --comment "cka-simulator ${BUILD_TAG:-manual}" \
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
      echo "WARN: send-command blocked pre-execution (code=${send_err_code}); falling back to ssh-session transport." >&2
      used_transport="ssh-session"
      run_ssh_session_deploy_for_targets "${targets[@]}"
      command_id="$(python3 -c 'import uuid; print(f"ssh-session-{uuid.uuid4()}")')"
    else
      exit 1
    fi
  else
    command_id="$(printf '%s' "$command_id" | tr -d '[:space:]')"
    [[ "$command_id" =~ ^[0-9a-fA-F-]{36}$ ]] || { echo 'send-command returned no valid CommandId' >&2; exit 1; }

    start="$(date +%s)"
    fallback_targets=()
    for target in "${targets[@]}"; do
      while :; do
        set +e
        invocation_json="$("$AWS_BIN" ssm get-command-invocation \
          --region "$AWS_REGION" \
          --command-id "$command_id" \
          --instance-id "$target" \
          --output json 2>/dev/null)"
        poll_rc=$?
        set -e

        if [[ $poll_rc -eq 0 && -n "$invocation_json" ]]; then
          status="$(python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
except Exception:
    print("")
    sys.exit(0)
s = data.get("Status")
print(s if isinstance(s, str) else "")
' <<<"$invocation_json")"
          case "$status" in
            Success)
              echo "SSM deployment succeeded for $target"
              break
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
s = data.get("Status")
details = data.get("StatusDetails")
rc = data.get("ResponseCode")
exec_start = data.get("ExecutionStartDateTime")
has_exec_start = (
    (isinstance(exec_start, str) and bool(exec_start.strip()))
    or (exec_start is not None and not isinstance(exec_start, str))
)
eligible = (
    s in ("Failed", "Undeliverable")
    and isinstance(details, str)
    and details.strip() in ("AccessDenied", "AccessDeniedException")
    and isinstance(rc, int)
    and not isinstance(rc, bool)
    and rc == -1
    and not has_exec_start
)
print("true" if eligible else "false")
' <<<"$invocation_json")"
                if [[ "$pre_exec_access_denied" == "true" ]]; then
                  echo "WARN: SSM send-command blocked pre-execution for $target (StatusDetails=AccessDenied, ResponseCode=-1, ExecutionStartDateTime=empty); queuing ssh-session fallback." >&2
                  fallback_targets+=("$target")
                  break
                fi
              fi
              echo "SSM deployment failed for $target: $status" >&2
              exit 1
              ;;
          esac
        fi
        (( $(date +%s) - start < timeout_seconds )) || { echo "SSM deployment timed out for $target" >&2; exit 1; }
        sleep "$poll_seconds"
      done
    done

    if (( ${#fallback_targets[@]} > 0 )); then
      used_transport="ssh-session"
      run_ssh_session_deploy_for_targets "${fallback_targets[@]}"
    fi
  fi
fi

# The smoke gate consumes this attestation. It binds the tested release to the
# exact SSM command, approved instance set, commit, and immutable artifact.
mkdir -p "$(dirname "$DEPLOY_ATTESTATION_FILE")"
python3 - "$command_id" "$used_transport" "$SSM_INSTANCE_IDS" "$GIT_COMMIT" "${APPROVED_ARTIFACT_DIGEST:-}" "$DEPLOY_ATTESTATION_FILE" <<'PY'
import json, sys

command_id, transport, instances_csv, commit_sha, artifact_digest, out_path = sys.argv[1:7]
payload = {
    "commandId": command_id,
    "transport": transport,
    "instanceIds": instances_csv.split(","),
    "commitSha": commit_sha,
    "artifactDigest": artifact_digest,
}
with open(out_path, "w", encoding="utf-8") as fh:
    fh.write(json.dumps(payload, separators=(",", ":")) + "\n")
PY
