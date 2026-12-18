#!/usr/bin/env bash
set -euo pipefail

# Idempotent Grafana Alloy systemd installer for Ubuntu 24.04 AWS EC2 (t3.small).
# Intended to run via AWS SSM with zero new firewall or EC2 Security Group ports opened.

ALLOY_PINNED_VERSION="${ALLOY_PINNED_VERSION:-1.11.2-1}"
GRAFANA_GPG_URL="https://apt.grafana.com/gpg.key"
GRAFANA_KEYRING="/usr/share/keyrings/grafana-archive-keyring.gpg"
GRAFANA_APT_LIST="/etc/apt/sources.list.d/grafana.list"
# Official Grafana Labs APT signing key fingerprint (verified from apt.grafana.com/gpg.key).
# Override GRAFANA_GPG_FINGERPRINT or set GRAFANA_GPG_SHA256 if Grafana rotates the signing key.
GRAFANA_GPG_FINGERPRINT="${GRAFANA_GPG_FINGERPRINT:-B53AE77BADB630A683046005963FA27710458545}"
GRAFANA_GPG_SHA256="${GRAFANA_GPG_SHA256:-}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SSM_INFRA_DIR="$(cd "$SCRIPT_DIR/../../ec2-ssm" && pwd)"
CONFIG_SRC="$SCRIPT_DIR/alloy-production.alloy"
UNIT_SRC="$SCRIPT_DIR/cka-alloy.service"
SSM_RENDER_SRC="$SSM_INFRA_DIR/render-ssm-env.sh"
SSM_ALLOY_UNIT_SRC="$SSM_INFRA_DIR/cka-alloy-ssm-secrets.service"
IMDS_SCRIPT_SRC="$SSM_INFRA_DIR/cka-imds-isolation.sh"
IMDS_UNIT_SRC="$SSM_INFRA_DIR/cka-imds-isolation.service"

CONFIG_DIR="/etc/cka-alloy"
CONFIG_DEST="$CONFIG_DIR/alloy-production.alloy"
LEGACY_EBS_ENV_FILE="$CONFIG_DIR/alloy.env"
ENV_FILE="/run/cka-alloy/alloy.env"
DATA_DIR="/var/lib/cka-alloy"
UNIT_DEST="/etc/systemd/system/cka-alloy.service"
SSM_RENDER_DEST="/usr/local/sbin/render-ssm-env.sh"
SSM_ALLOY_UNIT_DEST="/etc/systemd/system/cka-alloy-ssm-secrets.service"
IMDS_SCRIPT_DEST="/usr/local/sbin/cka-imds-isolation.sh"
IMDS_UNIT_DEST="/etc/systemd/system/cka-imds-isolation.service"

if [[ "${OPEN_FIREWALL_PORTS:-false}" == "true" ]]; then
  echo "Refusing to open any UFW or EC2 Security Group ports; Alloy scrapes loopback 127.0.0.1 only." >&2
  exit 1
fi

if [[ "$(id -u)" -ne 0 ]]; then
  echo "This installer must run as root (e.g., via AWS SSM)." >&2
  exit 1
fi

if [[ ! -f "$CONFIG_SRC" || ! -f "$UNIT_SRC" || ! -f "$SSM_RENDER_SRC" || ! -f "$SSM_ALLOY_UNIT_SRC" || ! -f "$IMDS_SCRIPT_SRC" || ! -f "$IMDS_UNIT_SRC" ]]; then
  echo "Required files missing (expected alloy-production.alloy, cka-alloy.service, and infra/ec2-ssm renderer/IMDS units)." >&2
  exit 1
fi

if ! grep -q '^EnvironmentFile=/run/cka-alloy/alloy.env$' "$UNIT_SRC"; then
  echo "Refusing to install unit without tmpfs EnvironmentFile=/run/cka-alloy/alloy.env." >&2
  exit 1
fi

if ! grep -q '^MemoryMax=128M$' "$UNIT_SRC"; then
  echo "Refusing to install unit without MemoryMax=128M cap." >&2
  exit 1
fi

if ! grep -q -- '--server.http.listen-addr=127.0.0.1:12345' "$UNIT_SRC"; then
  echo "Refusing to install unit without loopback-only listen address 127.0.0.1:12345." >&2
  exit 1
fi

echo "Installing prerequisites for verified Grafana APT repository..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl gnupg

echo "Configuring Grafana signed-by APT repository..."
install -d -m 0755 /usr/share/keyrings
tmp_key="$(mktemp)"
trap 'rm -f "$tmp_key"' EXIT
curl -fsSL --proto '=https' --tlsv1.2 "$GRAFANA_GPG_URL" -o "$tmp_key"

if [[ -n "$GRAFANA_GPG_SHA256" ]]; then
  echo "${GRAFANA_GPG_SHA256}  ${tmp_key}" | sha256sum -c -
else
  expected_fpr="$(printf '%s' "$GRAFANA_GPG_FINGERPRINT" | tr -d '[:space:]' | tr '[:lower:]' '[:upper:]')"
  actual_fprs="$(gpg --show-keys --with-colons "$tmp_key" | awk -F: '/^fpr:/ {print toupper($10)}')"
  if [[ -z "$expected_fpr" ]] || ! printf '%s\n' "$actual_fprs" | grep -Fxq "$expected_fpr"; then
    echo "Refusing to trust Grafana APT GPG key: expected fingerprint ${expected_fpr} not found." >&2
    exit 1
  fi
fi

gpg --batch --yes --dearmor -o "$GRAFANA_KEYRING" "$tmp_key"
chmod 0644 "$GRAFANA_KEYRING"

cat >"$GRAFANA_APT_LIST" <<EOF
deb [signed-by=${GRAFANA_KEYRING}] https://apt.grafana.com stable main
EOF
chmod 0644 "$GRAFANA_APT_LIST"

echo "Installing pinned Grafana Alloy package version ${ALLOY_PINNED_VERSION}..."
apt-get update -qq
apt-get install -y -qq --allow-downgrades "alloy=${ALLOY_PINNED_VERSION}"
apt-mark hold alloy >/dev/null

if ! id -u alloy >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin alloy
fi
# Grant read-only access to systemd journal (systemd-journal) and Ubuntu Nginx logs (adm: 0640 www-data:adm).
usermod -aG systemd-journal,adm alloy

echo "Provisioning hardened Alloy configuration, SSM tmpfs renderer, and state directories..."
install -d -m 0750 -o root -g alloy "$CONFIG_DIR"
install -d -m 0750 -o alloy -g alloy "$DATA_DIR"
install -m 0640 -o root -g alloy "$CONFIG_SRC" "$CONFIG_DEST"

# Never write plaintext secrets to /etc/cka-alloy/alloy.env on EBS.
# Secrets are rendered exclusively to RAM-backed tmpfs (/run/cka-alloy/alloy.env, 0400 root:root)
# by cka-alloy-ssm-secrets.service before cka-alloy.service starts.
install -d -m 0755 -o root -g root /usr/local/sbin
install -m 0750 -o root -g root "$SSM_RENDER_SRC" "$SSM_RENDER_DEST"
install -m 0750 -o root -g root "$IMDS_SCRIPT_SRC" "$IMDS_SCRIPT_DEST"
install -m 0644 -o root -g root "$SSM_ALLOY_UNIT_SRC" "$SSM_ALLOY_UNIT_DEST"
install -m 0644 -o root -g root "$IMDS_UNIT_SRC" "$IMDS_UNIT_DEST"

# Remove any stale override-ssm.conf drop-in when installing on the default /run/cka-alloy/alloy.env path.
rm -f -- /etc/systemd/system/cka-alloy-ssm-secrets.service.d/override-ssm.conf
rmdir /etc/systemd/system/cka-alloy-ssm-secrets.service.d 2>/dev/null || true

# Validate Alloy config syntax before enabling systemd unit
/usr/bin/alloy fmt --test "$CONFIG_DEST" >/dev/null 2>&1 || /usr/bin/alloy fmt "$CONFIG_DEST" >/dev/null

# Disable upstream default alloy.service if present so only our hardened unit runs
if systemctl list-unit-files alloy.service >/dev/null 2>&1; then
  systemctl disable --now alloy.service >/dev/null 2>&1 || true
fi

install -m 0644 -o root -g root "$UNIT_SRC" "$UNIT_DEST"
systemctl daemon-reload
systemctl enable --now cka-imds-isolation.service
"$IMDS_SCRIPT_DEST" --verify
systemctl enable cka-alloy-ssm-secrets.service cka-alloy.service

if systemctl restart cka-alloy-ssm-secrets.service; then
  if [[ ! -f "$ENV_FILE" || -L "$ENV_FILE" || "$(stat -c '%a:%u:%g' "$ENV_FILE")" != "400:0:0" ]]; then
    echo "Refusing to start cka-alloy.service: ${ENV_FILE} failed 0400 root:root tmpfs check." >&2
    exit 1
  fi
  systemctl restart cka-alloy.service
  systemctl is-active --quiet cka-alloy.service
  if [[ -L "$LEGACY_EBS_ENV_FILE" ]]; then
    rm -f -- "$LEGACY_EBS_ENV_FILE"
  elif [[ -f "$LEGACY_EBS_ENV_FILE" ]]; then
    if command -v shred >/dev/null 2>&1; then
      shred -u -z -- "$LEGACY_EBS_ENV_FILE"
    else
      rm -f -- "$LEGACY_EBS_ENV_FILE"
    fi
  fi
  echo "cka-alloy.service is active on tmpfs secrets (${ENV_FILE} 0400, loopback-only 127.0.0.1:12345, MemoryMax=128M, zero firewall ports opened)."
else
  echo "cka-alloy.service enabled. Seed the 6 Grafana/metrics SecureString keys in SSM /cka-simulator/production/* and run: systemctl restart cka-alloy-ssm-secrets.service cka-alloy.service"
fi
