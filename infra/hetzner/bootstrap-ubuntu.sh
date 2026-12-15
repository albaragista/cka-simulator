#!/usr/bin/env bash
set -Eeuo pipefail

# Bootstrap a fresh Hetzner Cloud Ubuntu 24.04 server. Run as root with the
# repository checked out separately; this script does not create cloud assets.
SERVICE_USER="${SERVICE_USER:-cka}"
APP_DIR="${APP_DIR:-/opt/cka-simulator}"
ADMIN_CIDR="${ADMIN_CIDR:?Set ADMIN_CIDR to the owner/admin public IP or CIDR (for example 203.0.113.10/32)}"
NGINX_SERVER_NAME="${NGINX_SERVER_NAME:?Set NGINX_SERVER_NAME before configuring nginx}"
NODE_SOURCE_SETUP_VERSION="${NODE_SOURCE_SETUP_VERSION:-22.x}"
: "${NODE_SOURCE_SETUP_SHA256:?Set NODE_SOURCE_SETUP_SHA256 to the SHA-256 of the pinned NodeSource setup script}"
HELM_VERSION="${HELM_VERSION:-v3.17.3}"
: "${HELM_SHA256:?Set HELM_SHA256 to the SHA-256 of the pinned Helm tarball}"

if [[ "${EUID}" -ne 0 ]]; then echo "run as root" >&2; exit 1; fi
if [[ -z "${ADMIN_CIDR}" || "${ADMIN_CIDR}" == "0.0.0.0/0" ]]; then echo "refusing unrestricted SSH" >&2; exit 1; fi

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends ca-certificates curl git jq sqlite3 ufw gnupg nginx awscli

if ! id "${SERVICE_USER}" >/dev/null 2>&1; then
  useradd --create-home --shell /usr/sbin/nologin "${SERVICE_USER}"
fi

# Docker's upstream repository; the service user is deliberately not granted
# docker-group access because Docker is root-equivalent.
install -m 0755 -d /etc/apt/keyrings
docker_key_tmp="$(mktemp)"
trap 'rm -f "${docker_key_tmp}"' EXIT
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 https://download.docker.com/linux/ubuntu/gpg -o "${docker_key_tmp}"
docker_fingerprint="$(gpg --show-keys --with-colons "${docker_key_tmp}" | awk -F: '$1 == "fpr" {print $10; exit}')"
[[ "${docker_fingerprint}" == "9DC858229FC7DD38854AE2D88D81803C0EBFCD88" ]] || { echo "unexpected Docker signing-key fingerprint: ${docker_fingerprint}" >&2; exit 1; }
gpg --dearmor --yes -o /etc/apt/keyrings/docker.gpg "${docker_key_tmp}"
chmod a+r /etc/apt/keyrings/docker.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu noble stable" >/etc/apt/sources.list.d/docker.list
apt-get update
apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
systemctl enable --now docker

# Node.js 22 LTS, kind, and kubectl are installed system-wide for the service.
node_setup="$(mktemp)"
trap 'rm -f "${node_setup}"' EXIT
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 "https://deb.nodesource.com/setup_${NODE_SOURCE_SETUP_VERSION}" -o "${node_setup}"
echo "${NODE_SOURCE_SETUP_SHA256}  ${node_setup}" | sha256sum --check --status
bash "${node_setup}"
apt-get install -y nodejs
node --version | grep -Eq '^v22\.'
helm_tmp="$(mktemp -d)"
trap 'rm -rf "${helm_tmp}"' EXIT
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 "https://get.helm.sh/helm-${HELM_VERSION}-linux-amd64.tar.gz" -o "${helm_tmp}/helm.tgz"
echo "${HELM_SHA256}  ${helm_tmp}/helm.tgz" | sha256sum --check --status
tar -xzf "${helm_tmp}/helm.tgz" -C "${helm_tmp}"
install -m 0755 "${helm_tmp}/linux-amd64/helm" /usr/local/bin/helm
helm version --short | grep -F "v${HELM_VERSION#v}" >/dev/null
curl -fsSL -o /usr/local/bin/kind https://kind.sigs.k8s.io/dl/v0.29.0/kind-linux-amd64
echo "$(curl -fsSL https://kind.sigs.k8s.io/dl/v0.29.0/kind-linux-amd64.sha256sum)  /usr/local/bin/kind" | sha256sum -c -
chmod 0755 /usr/local/bin/kind
curl -fsSL -o /usr/local/bin/kubectl https://dl.k8s.io/release/v1.33.3/bin/linux/amd64/kubectl
echo "$(curl -fsSL https://dl.k8s.io/release/v1.33.3/bin/linux/amd64/kubectl.sha256)  /usr/local/bin/kubectl" | sha256sum -c -
chmod 0755 /usr/local/bin/kubectl
kind version
kubectl version --client=true --output=yaml

install -d -o "${SERVICE_USER}" -g "${SERVICE_USER}" "${APP_DIR}" /var/lib/cka-simulator /var/lib/cka-simulator/work
install -d -m 0750 -o root -g "${SERVICE_USER}" /etc/cka-simulator

ufw --force reset
ufw default deny incoming
ufw default allow outgoing
ufw allow from "${ADMIN_CIDR}" to any port 22 proto tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable

# Install the reviewed reverse-proxy configuration. Certificates are managed
# separately; enable the site only once the certificate files exist.
install -m 0644 "${APP_DIR}/infra/hetzner/nginx-https.conf" /etc/nginx/sites-available/cka-simulator
sed -i "s/YOUR_HOSTNAME\.example/${NGINX_SERVER_NAME}/g" /etc/nginx/sites-available/cka-simulator
ln -sfn /etc/nginx/sites-available/cka-simulator /etc/nginx/sites-enabled/cka-simulator
rm -f /etc/nginx/sites-enabled/default
if [[ -f "/etc/letsencrypt/live/${NGINX_SERVER_NAME}/fullchain.pem" && -f "/etc/letsencrypt/live/${NGINX_SERVER_NAME}/privkey.pem" ]]; then
  nginx -t
  systemctl enable --now nginx
else
  echo "nginx configured but not started: install TLS files for ${NGINX_SERVER_NAME} first" >&2
fi

echo "Bootstrap complete. Install the service unit, configure /etc/cka-simulator/cka.env, and obtain TLS certificates before starting nginx."
