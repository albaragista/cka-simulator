# Production AWS SSM Refresh Jenkins Job (`prod-ssm-refresh`)

Dedicated, fail-closed Jenkins Pipeline (`ci/Jenkinsfile.ssm-refresh`) and runner (`ci/refresh-prod-ssm.sh`) for refreshing Production AWS SSM Parameter Store secrets (`/cka-simulator/production/*`) into RAM (`tmpfs`) and restarting Production EC2 systemd service(s) on demand at `http://localhost:8080/job/prod-ssm-refresh/`.

---

## Execution Flow & Safety Guardrails

1. **Validate Target & Parameters (Zero Production Credentials Bound)**
   - `disableConcurrentBuilds()` prevents overlapping Production restarts (`timeout: 20m` outer pipeline, `timestamps()`).
   - Every Bash `sh '''` block explicitly starts at line 1, column 1 with `#!/usr/bin/env bash` so `jenkins-ci-cd` never executes `set -euo pipefail` under `/bin/sh` (`dash`).
   - Strict allowlist validation on `TARGET` (`all | cka-simulator | cka-alloy`), `SSM_TRANSPORT` (`auto | send-command | ssh-session`), `AWS_REGION`, `SSM_PATH`, `EC2_INSTANCE_ID` (`^i-[0-9a-f]{8,17}$`), optional `EXPECTED_AWS_ACCOUNT_ID` (`^[0-9]{12}$` checked via `aws sts get-caller-identity`), `SSM_SSH_USER` (`^[a-z_][a-z0-9_-]{0,31}$`), binary paths (`^[A-Za-z0-9._/-]+$`), and `REASON` (local audit log only; never interpolated into remote shell code).
   - **Preflight CLI check:** verifies `aws` is available; fails fast if `session-manager-plugin` or `ssh` is missing when `SSM_TRANSPORT=ssh-session` is selected (and warns in `auto` mode if `session-manager-plugin` is absent).
   - **Credential scoping (`SSMSSH-05`):** Production AWS (`aws-prod-ssm-refresh`), EC2 instance ID (`prod-ec2-instance-id`), account ID (`prod-aws-account-id`), and SSH (`prod-ec2-ssm-ssh-key`, `prod-ec2-ssm-known-hosts`) credentials are **never** bound before the 2-tap Owner Confirmation gate.
   - Explicit `set +x` everywhere; zero secret values, bare/prefixed `scrypt` hashes, `Bearer` tokens, `glc_`/`glsa_` Grafana tokens, `GOCSPX-` OAuth secrets, private key headers, or database DSNs are ever logged or placed on remote argv.
   - Emits a non-fatal `build_started` Telegram notification via `ci/jenkins-github-flow.mjs telegram-notify`.
2. **Owner Production Refresh Confirmation (2-Tap Gate)**
   - Bounded by `timeout(time: 8, unit: 'MINUTES')` covering both `askInteractive` and the automatic Jenkins `input` fallback (restricted to `cka-simulator-owners`) so live EC2 is never touched — and no production AWS/SSH credentials are bound — until confirmed.
   - Displays the selected `TARGET` and `SSM_TRANSPORT` in both the Jenkins confirmation card and gate prompt.
   - Emits `approval_requested` to the local Telegram-Jenkins bridge (`ci/telegram-jenkins-bridge.mjs`), which enforces **2-tap Production confirmation** for `prod-ssm-refresh`:
     - **Tap 1 (`⚠️ Confirm PROD Refresh (Step 1/2)`):** arms Step 2/2 and edits the card inline (serialized via `enqueueGateCardUpdate`).
     - **Tap 2 (`✅ Confirm Refresh (<target>)`):** submits `DECISION="Confirm Production Refresh"` to Jenkins `askInteractive`.
     - **Cancel (`❌ Cancel (Add Reason)` / `🚫 Cancel Immediately`):** submits `DECISION="Cancel Refresh"` (leaving live EC2 untouched).
     - Gate state is namespaced by `${job}:${buildNumber}` (`prod-ssm-refresh:<n>` vs `sample:<n>`) with compact <= 64-byte signed callback tokens (`cka2:ssm:...`), preventing any collision with concurrent `sample` PR builds.
3. **Zero-Downtime 3-Phase Remote SSM Execution (`SSM_TRANSPORT`: `auto` | `send-command` | `ssh-session`)**
   - **Transport Selection & Strict Pre-Execution Auto-Fallback Boundary:**
     - `send-command`: uses `aws ssm send-command` (`AWS-RunShellScript`) only and never falls back.
     - `ssh-session`: uses hardened OpenSSH over `aws ssm start-session` (`AWS-StartSSHSession` `ProxyCommand` with `%h`/`%p` tokens — **zero TCP port-22 Security Group exposure**).
     - `auto` (default): tries `AWS-RunShellScript` first, and falls back to `AWS-StartSSHSession` **strictly** when `AWS-RunShellScript` fails **before remote execution**:
       1. Synchronous `ssm:SendCommand` API error `AccessDenied` / `AccessDeniedException`, **OR**
       2. `get-command-invocation` returns `Status=Failed` (or `Undeliverable`) + `StatusDetails=AccessDenied` (or `AccessDeniedException`) + `ResponseCode=-1` + empty/absent `ExecutionStartDateTime` (the exact AWS Organizations SCP control-plane block before the SSM agent executes anything).
       - **Never falls back** if `ExecutionStartDateTime` is non-empty, `ResponseCode != -1`, `StatusDetails` is non-`AccessDenied`, or on timeout/mid-flight error (preventing double restarts or corrupting `.prev.$$` tmpfs rollback state).
   - **Hardened `ssh-session` Posture (`SSMSSH-01..04`):**
     - Verifies `SSM_SSH_KEY_FILE` is a non-empty, non-symlink regular file with zero group/other permission bits (`(mode & 0o077) == 0`, i.e., `0600`/`0400`), and `SSM_SSH_KNOWN_HOSTS_FILE` is a non-empty, non-symlink pinned `known_hosts` file (explicitly rejecting `/dev/null`).
     - Stages isolated `0600` temp copies inside a `0700` temp directory and shreds/unlinks them in `trap cleanup_local_tmp EXIT INT TERM`.
     - Enforces `-F /dev/null`, `-T`, `-o BatchMode=yes`, `-o IdentitiesOnly=yes`, `-o StrictHostKeyChecking=yes`, `-o UserKnownHostsFile=<staged>`, `-o GlobalKnownHostsFile=/dev/null`, `-o HostKeyAlgorithms=ssh-ed25519`, `-o ForwardAgent=no`, `-o ForwardX11=no`, `-o ClearAllForwardings=yes`, `-o PermitLocalCommand=no`, `-o PasswordAuthentication=no`, `-o KbdInteractiveAuthentication=no`, `-o ConnectTimeout=15`, `-o ServerAliveInterval=10`, `-o ServerAliveCountMax=3`, and `-- "${SSM_SSH_USER}@${EC2_INSTANCE_ID}"`.
     - Pipes the exact same 3-phase bash script over **stdin** to `sudo -n /bin/bash -s --` (after verifying `sudo -n true`), enforcing `SSM_COMMAND_TIMEOUT_SECONDS` (default `300s`) and filtering all SSH stdout/stderr through `SENSITIVE_LINE_RE`.
   - **3-Phase Remote Script Guarantees (identical across `send-command` and `ssh-session`):**
     - Starts with `#!/usr/bin/env bash`, `set +x`, `set -euo pipefail`, `umask 077`, uses `trap cleanup_prev_backups EXIT INT TERM`, and defaults to `SSM_COMMAND_TIMEOUT_SECONDS=300` / `SSM_POLL_TIMEOUT_SECONDS=360` so rollback and `shred -u` always complete safely.
     - **Phase A (Pre-Validate & Stage Backup BEFORE Restart):** When targeting `cka-simulator` or `all`, verifies `systemctl is-active --quiet cka-imds-isolation.service` before touching anything. Verifies `/run/cka-simulator` and/or `/run/cka-alloy` are `0700 root:root` RAM-backed `tmpfs` (`stat -c '%a %U:%G'`, `stat -f -c '%T'`, and `findmnt`), stages a `0400 root:root` `tmpfs` backup (`.cka.env.prev.$$` / `.alloy.env.prev.$$`), then executes `/usr/local/sbin/render-ssm-env.sh` with the exact `--region` and `--ssm-path`. If SSM is unreachable or any parameter fails validation/invariants, the script restores the untouched `tmpfs` state and exits non-zero **without restarting any running service**.
     - **Phase B (Systemd Restart):** Runs `systemctl reset-failed <service> || true` (protecting against `StartLimitBurst`) and `systemctl restart --job-mode=ignore-dependencies <service>` so Phase A's pre-validated atomic render is used directly without triggering redundant `PartOf=` SSM fetches during downtime.
     - **Phase C (Verify + Automatic Rollback):** Verifies `systemctl is-active` (including `cka-imds-isolation.service` for `cka-simulator`), `0700 root:root` `tmpfs` dir, non-empty `0400 root:root` env file (logging only metadata and key count), and deadline-bounded (`60s` wall-clock cap) localhost health (`http://127.0.0.1:5174/api/health` requiring both HTTP `200` and `"ok":true`, and/or `http://127.0.0.1:12345/-/ready` HTTP `200`). If any check fails, `rollback_service` atomically restores `.prev.$$`, verifies `tmpfs` + permissions, runs `systemctl reset-failed` + `systemctl restart --job-mode=ignore-dependencies <service>`, re-verifies `is-active` + `cka-imds-isolation.service` + health, shreds `.prev.$$`, and exits non-zero.
4. **External HTTPS Smoke Check**
   - When `TARGET` includes `cka-simulator`, verifies `https://cka-simulator.just-abay.com/api/health` (or `PROD_HEALTH_URL`) returns HTTP `200`.
5. **Post-Build Verdict**
   - Emits `build_verdict` to the Telegram bridge (automatically locking the approval card if still open) and cleans up the workspace via `deleteDir()`.

---

## One-Time Prerequisites on Local Jenkins (`jenkins-ci-cd`)

### 1. Install AWS CLI v2 (`linux-aarch64` / `linux-x86_64`) in Persisted Jenkins Home (with GPG Verification)
The stock `jenkins-ci-cd` container does not include `aws` CLI by default. On Apple Silicon (`aarch64`), install the `linux-aarch64` package (or `linux-x86_64` on Intel/AMD) under `/var/jenkins_home/tools/aws-cli` using `unzip` and official AWS GPG signature verification so it persists across container restarts (`ci/Jenkinsfile.ssm-refresh` prepends `/var/jenkins_home/tools/aws-cli/bin` and `/var/jenkins_home/tools/aws-cli/v2/current/bin` to `PATH`):

```bash
# Automatically selects linux-aarch64 (Apple Silicon / ARM64) or linux-x86_64 (Intel/AMD)
docker exec -u root jenkins-ci-cd bash -euo pipefail -c '
  arch="$(uname -m)"
  workdir="$(mktemp -d)"
  trap "rm -rf \"$workdir\"" EXIT
  cd "$workdir"

  # Import official AWS CLI v2 public signing key and verify fingerprint
  cat <<'\''EOF'\'' > aws-cli-pubkey.asc
  # Paste the official AWS CLI v2 public key from:
  # https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html
EOF
  gpg --batch --import aws-cli-pubkey.asc
  gpg --fingerprint "aws-cli@amazon.com" | grep -q "FB5D B77F D5C1 18B8 0511  ADA8 A631 0ACC 4672 475C"

  curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-${arch}.zip" -o awscliv2.zip
  curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-${arch}.zip.sig" -o awscliv2.zip.sig
  gpg --verify awscliv2.zip.sig awscliv2.zip

  unzip -q awscliv2.zip -d unpack
  ./unpack/aws/install \
    --install-dir /var/jenkins_home/tools/aws-cli \
    --bin-dir /var/jenkins_home/tools/aws-cli/bin --update
  chown -R jenkins:jenkins /var/jenkins_home/tools/aws-cli
  /var/jenkins_home/tools/aws-cli/bin/aws --version
'
```

### 2. Install AWS Session Manager Plugin (`linux_arm64` / `linux_64bit`) for `ssh-session` & `auto` Fallback
Required whenever `SSM_TRANSPORT=ssh-session` is selected or `SSM_TRANSPORT=auto` falls back on Org SCP `AccessDenied`. Both `ci/Jenkinsfile.ssm-refresh` and `ci/refresh-prod-ssm.sh` fail fast if `session-manager-plugin` is missing when `ssh-session` is selected or triggered.

> **Supply-chain note (version pinning & SHA-256):** Prefer an explicit, audited release version (e.g., `PLUGIN_VERSION="1.2.936.0"`) rather than floating `/latest/`, and verify the downloaded `.deb` against a pinned `EXPECTED_SHA256` checksum for your target architecture before extracting.

Persist the binary under `/var/jenkins_home/tools/session-manager-plugin/bin` (automatically prepended to `PATH` by `ci/Jenkinsfile.ssm-refresh`):

```bash
# Installs pinned linux_arm64 on aarch64 Jenkins containers (Apple Silicon) or linux_64bit on x86_64
# Set PLUGIN_VERSION and EXPECTED_SHA256 for your architecture before running.
docker exec -u root -e PLUGIN_VERSION="1.2.936.0" -e EXPECTED_SHA256="<sha256-of-verified-deb>" \
  jenkins-ci-cd bash -euo pipefail -c '
  arch="$(uname -m)"
  case "$arch" in
    aarch64|arm64) pkg_arch="linux_arm64" ;;
    x86_64)        pkg_arch="linux_64bit" ;;
    *) echo "Unsupported architecture: $arch" >&2; exit 1 ;;
  esac

  [[ "$EXPECTED_SHA256" =~ ^[0-9a-f]{64}$ ]] || {
    echo "ERROR: Set EXPECTED_SHA256 to the verified 64-hex SHA-256 checksum for session-manager-plugin ${PLUGIN_VERSION} (${pkg_arch})." >&2
    exit 1
  }

  workdir="$(mktemp -d)"
  trap "rm -rf \"$workdir\"" EXIT
  cd "$workdir"

  curl -fsSL "https://s3.amazonaws.com/session-manager-downloads/plugin/${PLUGIN_VERSION}/${pkg_arch}/session-manager-plugin.deb" \
    -o session-manager-plugin.deb
  printf "%s  session-manager-plugin.deb\n" "$EXPECTED_SHA256" | sha256sum -c -
  dpkg-deb -x session-manager-plugin.deb unpack
  install -d -m 0755 -o jenkins -g jenkins /var/jenkins_home/tools/session-manager-plugin/bin
  install -m 0755 -o jenkins -g jenkins \
    unpack/usr/local/sessionmanagerplugin/bin/session-manager-plugin \
    /var/jenkins_home/tools/session-manager-plugin/bin/session-manager-plugin
  /var/jenkins_home/tools/session-manager-plugin/bin/session-manager-plugin --version
'
```

### 3. Verify Required Jenkins Plugins
Ensure the **`aws-credentials`** and **`ssh-credentials`** plugins are installed and active in Jenkins (**Manage Jenkins -> Plugins**). Live provisioning via `ci/setup-jenkins-ssm-refresh-job.mjs` automatically queries `/pluginManager/api/json?depth=1` and fails closed if `aws-credentials` is missing or inactive.

### 4. Create Least-Privilege AWS IAM Permissions for Jenkins
Scope the IAM identity used by Jenkins strictly to `ap-southeast-2`, the approved SSM documents, and the single Production EC2 instance ARN:
- **`AWS-RunShellScript` (`send-command` / `auto` primary):**
  - `ssm:SendCommand` on `arn:aws:ssm:ap-southeast-2::document/AWS-RunShellScript` and `arn:aws:ec2:ap-southeast-2:<ACCOUNT_ID>:instance/<EC2_INSTANCE_ID>`
  - `ssm:GetCommandInvocation` on `*` conditioned on `aws:RequestedRegion = ap-southeast-2`
- **`AWS-StartSSHSession` (`ssh-session` / `auto` fallback on Org SCP `AccessDenied`):**
  - `ssm:StartSession` on `arn:aws:ssm:ap-southeast-2::document/AWS-StartSSHSession` and `arn:aws:ec2:ap-southeast-2:<ACCOUNT_ID>:instance/<EC2_INSTANCE_ID>`
  - `ssm:TerminateSession` on `arn:aws:ssm:ap-southeast-2:<ACCOUNT_ID>:session/${aws:username}-*` (or the caller's session ARN prefix)
- **Caller Account Verification:**
  - `sts:GetCallerIdentity` (when `prod-aws-account-id` is configured)

> Note: `AWS-StartSSHSession` tunnels SSH over HTTPS/WebSocket via SSM Session Manager — keep EC2 Security Group ingress **closed on TCP/22** (zero port-22 public exposure).

### 5. Prepare Pinned ED25519 `known_hosts` File (Never Commit Live Keys/IDs)
Generate a single-line pinned `known_hosts` file keyed by the Production EC2 instance ID (never `StrictHostKeyChecking=no` and never `/dev/null`). Obtain the instance's authentic `/etc/ssh/ssh_host_ed25519_key.pub` from the EC2 console/instance metadata (or verified out-of-band session), then format:

```bash
# Example format (replace placeholders with your real EC2 instance ID and verified ED25519 public key):
# <EC2_INSTANCE_ID> ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI...
printf '%s %s\n' '<EC2_INSTANCE_ID>' "$(cat /path/to/verified-ec2-ssh_host_ed25519_key.pub | awk '{print $1, $2}')" > /tmp/prod-ec2-known-hosts
chmod 0600 /tmp/prod-ec2-known-hosts
```

Upload `/tmp/prod-ec2-known-hosts` to Jenkins as a **Secret file** credential (`prod-ec2-ssm-known-hosts`), then shred/delete the local copy (`shred -u /tmp/prod-ec2-known-hosts || rm -f /tmp/prod-ec2-known-hosts`).

### 6. Add Jenkins Credentials
In **Manage Jenkins -> Credentials -> System -> Global credentials**:

| Credential ID | Kind | Required | Purpose |
|---|---|---|---|
| `aws-prod-ssm-refresh` | **AWS Credentials** (`aws-credentials` plugin) | Yes | Binds `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (bound strictly after 2-tap gate) |
| `prod-ec2-instance-id` | **Secret text** | Yes | Production EC2 instance ID (`i-0123456789abcdef0`, bound strictly after 2-tap gate) |
| `prod-aws-account-id` | **Secret text** | Recommended | 12-digit AWS account ID verified via `sts get-caller-identity` before dispatch |
| `prod-ec2-ssm-ssh-key` | **SSH Username with private key** | Required for `ssh-session` / `auto` fallback | Binds `0600` private key (`SSM_SSH_KEY_FILE`) & SSH username (`SSM_SSH_USER`, e.g. `ubuntu`), bound strictly after 2-tap gate |
| `prod-ec2-ssm-known-hosts` | **Secret file** | Required for `ssh-session` / `auto` fallback | Binds pinned ED25519 `known_hosts` (`SSM_SSH_KNOWN_HOSTS_FILE`), bound strictly after 2-tap gate |
| `telegram-bridge-hook-token` | **Secret text** | Optional | Enables 2-tap Telegram approval cards & build verdicts via `ci/telegram-jenkins-bridge.mjs` |
| `grafana-production-annotation-token` | **Secret text** | Required for production deployment markers | Grafana service-account token with permission to create annotations; bound only after SSM deploy and nominal post-deploy smoke |

Set the non-secret Jenkins global environment variable `GRAFANA_ANNOTATION_URL` to the Grafana HTTP API endpoint ending in `/api/annotations` (or set `GRAFANA_URL` and the Jenkinsfile derives that path). The `Grafana production deployment marker` stage runs only after a production SSM deployment and successful mandatory smoke gates, and sends the exact commit SHA, artifact digest, Jenkins build URL, `production`, `deployment`, and `health:nominal` tags. The token is passed through Jenkins Secret Text binding and is never placed in source, command arguments, or log output.

---

## Production Web Build Guard (`VITE_API_BASE_URL` & `VITE_WS_BASE_URL`)

Production `apps/web` builds **must** export both compile-time Vite origins before running `npm run build` (and when building Docker web images via `--build-arg`):

```bash
export VITE_API_BASE_URL="https://cka-simulator.just-abay.com"
export VITE_WS_BASE_URL="wss://cka-simulator.just-abay.com"
npm run build
```

When Vite compiles without these variables exported, `import.meta.env.VITE_API_BASE_URL` and `import.meta.env.VITE_WS_BASE_URL` are statically inlined as `void 0`, causing `LockScreenGate` in production to fail closed with `"Missing production API base URL configuration."`.

To prevent regressions on future deployments, `ci/deploy-ssm.sh` enforces a **mandatory fail-closed bundle check** whenever `DEPLOY_ENV=production`:
1. Requires strict RFC 1123 origin values (no leading/trailing whitespace, userinfo, path, query, fragment, or loopback hosts) for `VITE_API_BASE_URL` (`https://<host>[:<port>]`) and `VITE_WS_BASE_URL` (`wss://<host>[:<port>]`).
2. Scans `${WEB_DIST_DIR:-apps/web/dist}/assets/index-*.js` and rejects any `VITE_API_BASE_URL:` or `VITE_WS_BASE_URL:` property bound to `void 0`, `undefined`, `null`, empty strings, insecure `http://`/`ws://`, or loopback hosts (`localhost`, `127.0.0.1`, `0.0.0.0`, `::1`).
3. Verifies both `VITE_API_BASE_URL:` and `VITE_WS_BASE_URL:` compiled properties bind directly to the exact configured `https://` and `wss://` production origins (supporting single, double, and Vite backtick quotes with optional trailing slash) — never passing on unrelated hardcoded `PRODUCTION_ORIGIN` constants — before any SSM command or SSH session is dispatched.

---

## 1-Line Jenkins Job Provisioning

Provision (or idempotently update) `http://localhost:8080/job/prod-ssm-refresh/` from the repository root (reads `JENKINS_URL`, `JENKINS_USERNAME`, `JENKINS_TOKEN`, and optional `JENKINS_SSM_REFRESH_JOB_NAME` from `.env` or environment variables; intentionally ignores generic `JENKINS_JOB_NAME` and fails closed if targeting `sample`):

```bash
node ./ci/setup-jenkins-ssm-refresh-job.mjs
```

Useful options:
- Preview generated XML offline without contacting Jenkins:
  ```bash
  node ./ci/setup-jenkins-ssm-refresh-job.mjs --print-xml
  ```
- Read-only validation against local Jenkins without mutating:
  ```bash
  node ./ci/setup-jenkins-ssm-refresh-job.mjs --dry-run
  ```
- Load credentials from a custom dotenv file (`--dotenv-file` avoids Node.js's built-in `--env-file` flag interception):
  ```bash
  node ./ci/setup-jenkins-ssm-refresh-job.mjs --dotenv-file /path/to/jenkins.env
  ```
- Switch checkout branch to `main` after promoting from `development`:
  ```bash
  node ./ci/setup-jenkins-ssm-refresh-job.mjs --branch main
  ```

---

## Running a Production SSM Refresh (1-Click / 2-Tap)

1. Open `http://localhost:8080/job/prod-ssm-refresh/`.
2. Click **Build with Parameters**.
3. Choose `TARGET`:
   - `all` — refresh and restart both `cka-simulator.service` and `cka-alloy.service`
   - `cka-simulator` — refresh and restart `cka-simulator.service` only
   - `cka-alloy` — refresh and restart `cka-alloy.service` only
4. Choose `SSM_TRANSPORT`:
   - `auto` (default) — tries `AWS-RunShellScript` first, falling back to hardened `AWS-StartSSHSession` strictly on pre-execution `AccessDenied`
   - `send-command` — `AWS-RunShellScript` only (never falls back)
   - `ssh-session` — hardened OpenSSH over `AWS-StartSSHSession` directly (requires `session-manager-plugin`, `prod-ec2-ssm-ssh-key`, and pinned `prod-ec2-ssm-known-hosts`)
5. Keep `CONFIRM_PROD_RESTART` checked and enter an optional audit `REASON` (e.g., `Rotated Google OAuth client secret`).
6. Click **Build**, then confirm at the **Owner Production Refresh Confirmation** gate (either in Jenkins Web UI or via the 2-tap Telegram approval card).
