#!/usr/bin/env bash
set +x
set -euo pipefail
umask 022

# Installs pinned official AWS CLI v2 (GPG + SHA-256 verified) and AWS Session
# Manager Plugin (SHA-256 verified) into persistent /var/jenkins_home/tools
# (SSM-DEPLOY-01). Zero floating latest URLs; fail-closed on any verification
# error.

readonly AWS_CLI_GPG_FINGERPRINT="FB5DB77FD5C118B80511ADA8A6310ACC4672475C"
readonly DEFAULT_TOOLS_ROOT="/var/jenkins_home/tools"
readonly DEFAULT_AWS_CLI_VERSION="2.27.50"
readonly DEFAULT_SSM_PLUGIN_VERSION="1.2.936.0"

usage() {
  cat <<'EOF'
Usage: ./ci/install-jenkins-ssm-tools.sh [--dry-run] [--help]

Environment variables (pinned, fail-closed):
  TOOLS_ROOT               Install root (default: /var/jenkins_home/tools)
  TARGET_ARCH              Target arch: aarch64|arm64|x86_64 (default: uname -m)
  AWS_CLI_VERSION          Pinned AWS CLI v2 version (default: 2.27.50; never latest)
  AWS_CLI_SHA256           Required 64-hex SHA-256 of awscli-exe-linux-<arch>-<ver>.zip
  AWS_CLI_GPG_PUBKEY_FILE  Required path to official AWS CLI v2 PGP public key file
  SSM_PLUGIN_VERSION       Pinned Session Manager Plugin version (default: 1.2.936.0)
  SSM_PLUGIN_SHA256        Required 64-hex SHA-256 of session-manager-plugin.deb
  TOOLS_OWNER              Optional chown owner:group when running as root (default: jenkins:jenkins if jenkins exists)
EOF
}

DRY_RUN="false"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unsupported argument '$1'. Use --dry-run or --help." >&2
      exit 2
      ;;
  esac
done

TOOLS_ROOT="${TOOLS_ROOT:-$DEFAULT_TOOLS_ROOT}"
TARGET_ARCH="${TARGET_ARCH:-$(uname -m)}"
AWS_CLI_VERSION="${AWS_CLI_VERSION:-$DEFAULT_AWS_CLI_VERSION}"
AWS_CLI_SHA256="${AWS_CLI_SHA256:-}"
AWS_CLI_GPG_PUBKEY_FILE="${AWS_CLI_GPG_PUBKEY_FILE:-}"
SSM_PLUGIN_VERSION="${SSM_PLUGIN_VERSION:-$DEFAULT_SSM_PLUGIN_VERSION}"
SSM_PLUGIN_SHA256="${SSM_PLUGIN_SHA256:-}"
TOOLS_OWNER="${TOOLS_OWNER:-}"

# Strict input & path validation (fail closed with exit 2)
if [[ ! "$TOOLS_ROOT" =~ ^/[A-Za-z0-9._/-]+$ ]] || [[ "$TOOLS_ROOT" == *".."* ]] || [[ "$TOOLS_ROOT" == "/" ]]; then
  echo "ERROR: TOOLS_ROOT must be an absolute normalized path (not '/')." >&2
  exit 2
fi
if [[ -L "$TOOLS_ROOT" ]]; then
  echo "ERROR: TOOLS_ROOT must not be a symlink." >&2
  exit 2
fi

case "$TARGET_ARCH" in
  aarch64|arm64)
    AWS_ARCH="aarch64"
    SSM_ARCH="ubuntu_arm64"
    ;;
  x86_64|amd64)
    AWS_ARCH="x86_64"
    SSM_ARCH="ubuntu_64bit"
    ;;
  *)
    echo "ERROR: Unsupported TARGET_ARCH '${TARGET_ARCH}' (expected aarch64|arm64|x86_64)." >&2
    exit 2
    ;;
esac

if [[ ! "$AWS_CLI_VERSION" =~ ^2\.[0-9]+\.[0-9]+$ ]]; then
  echo "ERROR: AWS_CLI_VERSION must be a pinned semver v2 version (e.g. 2.27.50), never 'latest'." >&2
  exit 2
fi
if [[ ! "$SSM_PLUGIN_VERSION" =~ ^[0-9]+(\.[0-9]+){2,3}$ ]]; then
  echo "ERROR: SSM_PLUGIN_VERSION must be a pinned release version (e.g. 1.2.936.0), never 'latest'." >&2
  exit 2
fi
if [[ ! "$AWS_CLI_SHA256" =~ ^[0-9a-f]{64}$ ]]; then
  echo "ERROR: AWS_CLI_SHA256 must be a verified 64-hex SHA-256 checksum for awscli-exe-linux-${AWS_ARCH}-${AWS_CLI_VERSION}.zip." >&2
  exit 2
fi
if [[ ! "$SSM_PLUGIN_SHA256" =~ ^[0-9a-f]{64}$ ]]; then
  echo "ERROR: SSM_PLUGIN_SHA256 must be a verified 64-hex SHA-256 checksum for session-manager-plugin ${SSM_PLUGIN_VERSION} (${SSM_ARCH})." >&2
  exit 2
fi

if [[ -z "$AWS_CLI_GPG_PUBKEY_FILE" ]] || [[ -L "$AWS_CLI_GPG_PUBKEY_FILE" ]] || [[ ! -f "$AWS_CLI_GPG_PUBKEY_FILE" ]] || [[ ! -s "$AWS_CLI_GPG_PUBKEY_FILE" ]]; then
  echo "ERROR: AWS_CLI_GPG_PUBKEY_FILE must be a non-empty, non-symlink regular file containing the official AWS CLI v2 PGP public key." >&2
  exit 2
fi

if [[ -n "$TOOLS_OWNER" ]] && [[ ! "$TOOLS_OWNER" =~ ^[a-z_][a-z0-9_-]{0,31}:[a-z_][a-z0-9_-]{0,31}$ ]]; then
  echo "ERROR: TOOLS_OWNER must match user:group." >&2
  exit 2
fi

AWS_ZIP_URL="https://awscli.amazonaws.com/awscli-exe-linux-${AWS_ARCH}-${AWS_CLI_VERSION}.zip"
AWS_SIG_URL="${AWS_ZIP_URL}.sig"
SSM_DEB_URL="https://s3.amazonaws.com/session-manager-downloads/plugin/${SSM_PLUGIN_VERSION}/${SSM_ARCH}/session-manager-plugin.deb"

AWS_INSTALL_DIR="${TOOLS_ROOT}/aws-cli"
AWS_BIN_DIR="${TOOLS_ROOT}/aws-cli/bin"
SSM_BIN_DIR="${TOOLS_ROOT}/session-manager-plugin/bin"

if [[ "$DRY_RUN" == "true" ]]; then
  cat <<EOF
DRY_RUN: OK
TOOLS_ROOT=${TOOLS_ROOT}
TARGET_ARCH=${TARGET_ARCH}
AWS_CLI_URL=${AWS_ZIP_URL}
AWS_CLI_SIG_URL=${AWS_SIG_URL}
AWS_CLI_GPG_FINGERPRINT=${AWS_CLI_GPG_FINGERPRINT}
AWS_INSTALL_DIR=${AWS_INSTALL_DIR}
AWS_BIN_DIR=${AWS_BIN_DIR}
SSM_PLUGIN_URL=${SSM_DEB_URL}
SSM_BIN_DIR=${SSM_BIN_DIR}
EOF
  exit 0
fi

for cmd in curl gpg unzip dpkg-deb python3; do
  command -v "$cmd" >/dev/null 2>&1 || {
    echo "ERROR: Required command '${cmd}' is missing." >&2
    exit 1
  }
done

WORKDIR="$(mktemp -d)"
chmod 0700 "$WORKDIR"
GNUPG_TMP="${WORKDIR}/gnupg"
mkdir -p "$GNUPG_TMP"
chmod 0700 "$GNUPG_TMP"
cleanup() {
  rm -rf "${WORKDIR:-}"
}
trap cleanup EXIT INT TERM

verify_sha256() {
  local file_path="$1"
  local expected="$2"
  python3 - "$file_path" "$expected" <<'PY'
import hashlib, sys
p, exp = sys.argv[1:3]
h = hashlib.sha256()
with open(p, "rb") as fh:
    for chunk in iter(lambda: fh.read(65536), b""):
        h.update(chunk)
got = h.hexdigest()
if got != exp:
    sys.stderr.write(f"ERROR: SHA-256 mismatch for {p}: expected {exp}, got {got}\n")
    sys.exit(1)
PY
}

# 1. Verify official AWS CLI v2 GPG public key fingerprint inside isolated GNUPGHOME
GNUPGHOME="$GNUPG_TMP" gpg --batch --quiet --import "$AWS_CLI_GPG_PUBKEY_FILE"
FOUND_FPR="$(GNUPGHOME="$GNUPG_TMP" gpg --batch --with-colons --fingerprint 2>/dev/null | awk -F: '$1 == "fpr" { print $10 }')"
if ! grep -qx "$AWS_CLI_GPG_FINGERPRINT" <<<"$FOUND_FPR"; then
  echo "ERROR: Imported GPG key does not match official AWS CLI v2 fingerprint ${AWS_CLI_GPG_FINGERPRINT}." >&2
  exit 1
fi

# 2. Download, SHA-256 check, GPG-verify, and install AWS CLI v2
curl --fail --silent --show-error --proto '=https' --proto-redir '=https' --tlsv1.2 --location "$AWS_ZIP_URL" -o "${WORKDIR}/awscliv2.zip"
curl --fail --silent --show-error --proto '=https' --proto-redir '=https' --tlsv1.2 --location "$AWS_SIG_URL" -o "${WORKDIR}/awscliv2.zip.sig"
verify_sha256 "${WORKDIR}/awscliv2.zip" "$AWS_CLI_SHA256"
GNUPGHOME="$GNUPG_TMP" gpg --batch --verify "${WORKDIR}/awscliv2.zip.sig" "${WORKDIR}/awscliv2.zip"

mkdir -p "${WORKDIR}/aws-unpack"
unzip -q "${WORKDIR}/awscliv2.zip" -d "${WORKDIR}/aws-unpack"
install -d -m 0755 "$TOOLS_ROOT" "$AWS_INSTALL_DIR" "$AWS_BIN_DIR"
"${WORKDIR}/aws-unpack/aws/install" --install-dir "$AWS_INSTALL_DIR" --bin-dir "$AWS_BIN_DIR" --update

# 3. Download, SHA-256 check, and install Session Manager Plugin
curl --fail --silent --show-error --proto '=https' --proto-redir '=https' --tlsv1.2 --location "$SSM_DEB_URL" -o "${WORKDIR}/session-manager-plugin.deb"
verify_sha256 "${WORKDIR}/session-manager-plugin.deb" "$SSM_PLUGIN_SHA256"
mkdir -p "${WORKDIR}/ssm-unpack"
dpkg-deb -x "${WORKDIR}/session-manager-plugin.deb" "${WORKDIR}/ssm-unpack"

PLUGIN_SRC="${WORKDIR}/ssm-unpack/usr/local/sessionmanagerplugin/bin/session-manager-plugin"
[[ -f "$PLUGIN_SRC" && ! -L "$PLUGIN_SRC" ]] || {
  echo "ERROR: Extracted session-manager-plugin binary missing from .deb archive." >&2
  exit 1
}
install -d -m 0755 "$SSM_BIN_DIR"
install -m 0755 "$PLUGIN_SRC" "${SSM_BIN_DIR}/session-manager-plugin"

if [[ "$(id -u)" -eq 0 ]]; then
  if [[ -n "$TOOLS_OWNER" ]]; then
    chown -R "$TOOLS_OWNER" "$AWS_INSTALL_DIR" "${TOOLS_ROOT}/session-manager-plugin"
  elif id -u jenkins >/dev/null 2>&1; then
    chown -R jenkins:jenkins "$AWS_INSTALL_DIR" "${TOOLS_ROOT}/session-manager-plugin"
  fi
fi

"${AWS_BIN_DIR}/aws" --version
"${SSM_BIN_DIR}/session-manager-plugin" --version
echo "Installed pinned AWS CLI v2 (${AWS_CLI_VERSION}) and session-manager-plugin (${SSM_PLUGIN_VERSION}) into ${TOOLS_ROOT}."
