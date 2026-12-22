#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

# Idempotent one-time EC2 bootstrap script for Jenkins-native atomic deployments.
# Converts existing /opt/cka-simulator + /var/www/cka-simulator layout cleanly into
# symlink-backed versioned releases while preserving:
#   - /opt/cka-simulator/lab-workspace (persistent ReadWritePaths)
#   - /run/cka-simulator/cka.env (0400 root:root tmpfs)
#   - /run/cka-sandbox (0700 cka:cka RuntimeDirectory)
#   - kind.conf and ssm-tmpfs.conf systemd drop-ins

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ "$(id -u)" -eq 0 ]]; then
  export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
  readonly IS_TEST_MODE="0"
  readonly SBIN_DIR="/usr/local/sbin"
  readonly SUDOERS_DIR="/etc/sudoers.d"
  readonly SYSTEMD_DIR="/etc/systemd/system"
  readonly APP_ROOT="/opt/cka-simulator"
  readonly WEB_LINK="/var/www/cka-simulator"
  readonly STAGING_DIR="/var/lib/cka-simulator/deploy-staging"
  readonly DEPLOY_USER="ubuntu"
  readonly HEALTH_URL="http://127.0.0.1:5174/api/health"
  readonly HEALTH_TIMEOUT=60
elif [[ "${CKA_DEPLOY_ALLOW_NON_ROOT_TEST:-0}" == "1" ]]; then
  if [[ -n "${CKA_DEPLOY_TEST_BIN_DIR:-}" ]]; then
    export PATH="${CKA_DEPLOY_TEST_BIN_DIR}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
  fi
  readonly IS_TEST_MODE="1"
  readonly SBIN_DIR="${CKA_DEPLOY_SBIN_DIR:?CKA_DEPLOY_SBIN_DIR required in test mode}"
  readonly SUDOERS_DIR="${CKA_DEPLOY_SUDOERS_DIR:?CKA_DEPLOY_SUDOERS_DIR required in test mode}"
  readonly SYSTEMD_DIR="${CKA_DEPLOY_SYSTEMD_DIR:?CKA_DEPLOY_SYSTEMD_DIR required in test mode}"
  readonly APP_ROOT="${CKA_DEPLOY_APP_ROOT:?CKA_DEPLOY_APP_ROOT required in test mode}"
  readonly WEB_LINK="${CKA_DEPLOY_WEB_LINK:?CKA_DEPLOY_WEB_LINK required in test mode}"
  readonly STAGING_DIR="${CKA_DEPLOY_STAGING_DIR:?CKA_DEPLOY_STAGING_DIR required in test mode}"
  readonly DEPLOY_USER="${CKA_DEPLOY_USER:-$(id -un)}"
  readonly HEALTH_URL="${CKA_DEPLOY_HEALTH_URL:-http://127.0.0.1:5174/api/health}"
  readonly HEALTH_TIMEOUT="${CKA_DEPLOY_HEALTH_TIMEOUT:-15}"
else
  echo "ERROR: install-ec2-deploy.sh must run as root on EC2." >&2
  exit 1
fi

for req in cka-simulator-deploy cka-simulator-deploy.sudoers cka-simulator-deploy.conf; do
  [[ -f "${SCRIPT_DIR}/${req}" ]] || { echo "ERROR: missing required file ${SCRIPT_DIR}/${req}" >&2; exit 1; }
done

for bin in python3 systemctl curl; do
  command -v "$bin" >/dev/null 2>&1 || { echo "ERROR: required binary missing: $bin" >&2; exit 1; }
done

atomic_swap_symlink() {
  local target="$1"
  local link_path="$2"
  python3 - "$target" "$link_path" <<'PY'
import os, secrets, sys
target, link_path = sys.argv[1:3]
parent = os.path.dirname(link_path) or "."
tmp_link = os.path.join(parent, f".{os.path.basename(link_path)}.swap.{os.getpid()}.{secrets.token_hex(6)}")
try:
    os.symlink(target, tmp_link)
    os.replace(tmp_link, link_path)
finally:
    if os.path.lexists(tmp_link):
        try:
            os.unlink(tmp_link)
        except OSError:
            pass
PY
}

wait_for_health_200() {
  local deadline=$((SECONDS + HEALTH_TIMEOUT))
  local code="000"
  local resp=""
  local body=""
  local nl=$'\n'
  while true; do
    resp="$(curl -sS -w '\n%{http_code}' --connect-timeout 3 --max-time 5 "$HEALTH_URL" || true)"
    if [[ "$resp" == *"$nl"* ]]; then
      code="${resp##*"$nl"}"
      body="${resp%"$nl"*}"
    else
      code="${resp:-000}"
      body=""
    fi
    if [[ "$code" == "200" ]] && printf '%s' "$body" | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'; then
      return 0
    fi
    if (( SECONDS >= deadline )); then
      echo "ERROR: health check ${HEALTH_URL} did not return HTTP 200 ok=true within ${HEALTH_TIMEOUT}s (last HTTP ${code:-000})." >&2
      return 1
    fi
    sleep 1
  done
}

# 1. Install /usr/local/sbin/cka-simulator-deploy (0750 root:root)
mkdir -p "$SBIN_DIR"
if [[ "$IS_TEST_MODE" == "1" ]]; then
  install -m 0750 "${SCRIPT_DIR}/cka-simulator-deploy" "${SBIN_DIR%/}/cka-simulator-deploy"
else
  install -m 0750 -o root -g root "${SCRIPT_DIR}/cka-simulator-deploy" "${SBIN_DIR%/}/cka-simulator-deploy"
fi
echo "Installed ${SBIN_DIR%/}/cka-simulator-deploy (0750)"

# 2. Install & validate least-privilege sudoers rule (0440 root:root)
mkdir -p "$SUDOERS_DIR"
SUDOERS_DST="${SUDOERS_DIR%/}/cka-deploy"
SUDOERS_TMP="${SUDOERS_DST}.tmp.$$"
if [[ "$IS_TEST_MODE" == "1" ]]; then
  install -m 0440 "${SCRIPT_DIR}/cka-simulator-deploy.sudoers" "$SUDOERS_TMP"
else
  install -m 0440 -o root -g root "${SCRIPT_DIR}/cka-simulator-deploy.sudoers" "$SUDOERS_TMP"
fi
if command -v visudo >/dev/null 2>&1; then
  if ! visudo -cf "$SUDOERS_TMP" >/dev/null 2>&1; then
    rm -f -- "$SUDOERS_TMP"
    echo "ERROR: visudo syntax validation failed for cka-simulator-deploy.sudoers." >&2
    exit 1
  fi
fi
mv -f -- "$SUDOERS_TMP" "$SUDOERS_DST"
echo "Installed and validated ${SUDOERS_DST} (0440)"

# 3. Provision staging directory (/var/lib/cka-simulator/deploy-staging, 0750 ubuntu:root)
mkdir -p "$(dirname "$STAGING_DIR")"
mkdir -p "$STAGING_DIR"
chmod 0750 "$STAGING_DIR"
if [[ "$IS_TEST_MODE" != "1" ]]; then
  chown "${DEPLOY_USER}:root" "$STAGING_DIR"
fi
echo "Provisioned staging directory ${STAGING_DIR} (0750 ${DEPLOY_USER}:root)"

# 4. Bootstrap versioned release directory & symlinks idempotently
RELEASES_DIR="${APP_ROOT%/}/releases"
CURRENT_LINK="${APP_ROOT%/}/current"
BOOTSTRAP_RELEASE="${RELEASES_DIR}/bootstrap-initial"

mkdir -p "$RELEASES_DIR"
chmod 0755 "$RELEASES_DIR"

if [[ ! -L "$CURRENT_LINK" ]]; then
  if [[ -e "$CURRENT_LINK" ]]; then
    echo "ERROR: ${CURRENT_LINK} exists and is not a symlink; manual inspection required." >&2
    exit 1
  fi
  mkdir -p "$BOOTSTRAP_RELEASE"
  chmod 0755 "$BOOTSTRAP_RELEASE"
  for entry in package.json package-lock.json tsconfig.json packages apps content vendor node_modules CHANGELOG.md; do
    if [[ -e "${APP_ROOT%/}/${entry}" ]]; then
      cp -a "${APP_ROOT%/}/${entry}" "${BOOTSTRAP_RELEASE}/${entry}"
    fi
  done
  # Never copy any stray .env* files into bootstrap release
  find "$BOOTSTRAP_RELEASE" -maxdepth 3 -name '.env*' -delete 2>/dev/null || true
  atomic_swap_symlink "$BOOTSTRAP_RELEASE" "$CURRENT_LINK"
  echo "Bootstrapped ${CURRENT_LINK} -> ${BOOTSTRAP_RELEASE} (lab-workspace preserved)"
else
  echo "Keeping existing ${CURRENT_LINK} -> $(readlink "$CURRENT_LINK")"
fi

# 5. Bootstrap /var/www/cka-simulator symlink (backing up existing directory safely)
WEB_BACKUP_DIR=""
if [[ ! -L "$WEB_LINK" ]]; then
  TARGET_WEB_DIR="$(readlink -f "$CURRENT_LINK")/apps/web/dist"
  mkdir -p "$TARGET_WEB_DIR"
  if [[ -d "$WEB_LINK" ]]; then
    if [[ -z "$(ls -A "$TARGET_WEB_DIR" 2>/dev/null || true)" ]]; then
      cp -a "${WEB_LINK}/." "${TARGET_WEB_DIR}/"
    fi
    WEB_BACKUP_DIR="${WEB_LINK}.pre-deploy-backup.$(date -u +%Y%m%dT%H%M%SZ)"
    mv -- "$WEB_LINK" "$WEB_BACKUP_DIR"
  fi
  mkdir -p "$(dirname "$WEB_LINK")"
  atomic_swap_symlink "$TARGET_WEB_DIR" "$WEB_LINK"
  echo "Bootstrapped ${WEB_LINK} -> ${TARGET_WEB_DIR} (backup=${WEB_BACKUP_DIR:-none})"
else
  echo "Keeping existing ${WEB_LINK} -> $(readlink "$WEB_LINK")"
fi

# 6. Install systemd drop-in zz-deploy-current.conf (sorts after kind.conf & ssm-tmpfs.conf)
DROPIN_DIR="${SYSTEMD_DIR%/}/cka-simulator.service.d"
DROPIN_FILE="${DROPIN_DIR}/zz-deploy-current.conf"
LEGACY_DROPIN_FILE="${DROPIN_DIR}/deploy-current.conf"
mkdir -p "$DROPIN_DIR"
rm -f -- "$LEGACY_DROPIN_FILE"
if [[ "$IS_TEST_MODE" == "1" ]]; then
  install -m 0644 "${SCRIPT_DIR}/cka-simulator-deploy.conf" "$DROPIN_FILE"
else
  install -m 0644 -o root -g root "${SCRIPT_DIR}/cka-simulator-deploy.conf" "$DROPIN_FILE"
fi
systemctl daemon-reload
systemctl reset-failed cka-simulator.service || true

if ! (
  systemctl restart --job-mode=ignore-dependencies cka-simulator.service &&
  systemctl is-active --quiet cka-simulator.service &&
  wait_for_health_200
); then
  echo "ERROR: cka-simulator.service failed health verification after bootstrap; reverting zz-deploy-current.conf..." >&2
  rm -f -- "$DROPIN_FILE"
  if [[ -n "$WEB_BACKUP_DIR" && -d "$WEB_BACKUP_DIR" ]]; then
    rm -f -- "$WEB_LINK" || true
    mv -- "$WEB_BACKUP_DIR" "$WEB_LINK" || true
  fi
  systemctl daemon-reload || true
  systemctl restart --job-mode=ignore-dependencies cka-simulator.service || true
  exit 1
fi

echo "OK EC2 deploy bootstrap complete; cka-simulator.service active and healthy on ${CURRENT_LINK}."
