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
CONFIG_SRC="$SCRIPT_DIR/alloy-production.alloy"
UNIT_SRC="$SCRIPT_DIR/cka-alloy.service"

CONFIG_DIR="/etc/cka-alloy"
CONFIG_DEST="$CONFIG_DIR/alloy-production.alloy"
ENV_FILE="$CONFIG_DIR/alloy.env"
DATA_DIR="/var/lib/cka-alloy"
UNIT_DEST="/etc/systemd/system/cka-alloy.service"

if [[ "${OPEN_FIREWALL_PORTS:-false}" == "true" ]]; then
  echo "Refusing to open any UFW or EC2 Security Group ports; Alloy scrapes loopback 127.0.0.1 only." >&2
  exit 1
fi

if [[ "$(id -u)" -ne 0 ]]; then
  echo "This installer must run as root (e.g., via AWS SSM)." >&2
  exit 1
fi

if [[ ! -f "$CONFIG_SRC" || ! -f "$UNIT_SRC" ]]; then
  echo "Required files missing in $SCRIPT_DIR (expected alloy-production.alloy and cka-alloy.service)." >&2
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

echo "Provisioning hardened Alloy configuration and state directories..."
install -d -m 0750 -o root -g alloy "$CONFIG_DIR"
install -d -m 0750 -o alloy -g alloy "$DATA_DIR"
install -m 0640 -o root -g alloy "$CONFIG_SRC" "$CONFIG_DEST"

if [[ ! -f "$ENV_FILE" ]]; then
  cat >"$ENV_FILE" <<'EOF'
# Populated out-of-band via AWS SSM Parameter Store / Secrets Manager.
# Permissions MUST remain 0600 (root:root); systemd loads EnvironmentFile before dropping to User=alloy.
GRAFANA_LOKI_URL=
GRAFANA_LOKI_USER=
GRAFANA_PROMETHEUS_URL=
GRAFANA_PROMETHEUS_USER=
GRAFANA_API_KEY=
CKA_METRICS_BEARER_TOKEN=
EOF
fi
chown root:root "$ENV_FILE"
chmod 0600 "$ENV_FILE"

# Validate Alloy config syntax before enabling systemd unit
/usr/bin/alloy fmt --test "$CONFIG_DEST" >/dev/null 2>&1 || /usr/bin/alloy fmt "$CONFIG_DEST" >/dev/null

# Disable upstream default alloy.service if present so only our hardened unit runs
if systemctl list-unit-files alloy.service >/dev/null 2>&1; then
  systemctl disable --now alloy.service >/dev/null 2>&1 || true
fi

install -m 0644 -o root -g root "$UNIT_SRC" "$UNIT_DEST"
systemctl daemon-reload
systemctl enable cka-alloy.service

if grep -Eq '^GRAFANA_API_KEY=.+' "$ENV_FILE"; then
  systemctl restart cka-alloy.service
  systemctl is-active --quiet cka-alloy.service
  echo "cka-alloy.service is active (loopback-only 127.0.0.1:12345, MemoryMax=128M, zero firewall ports opened)."
else
  echo "cka-alloy.service enabled. Populate $ENV_FILE (0600) via SSM and run: systemctl restart cka-alloy.service"
fi
