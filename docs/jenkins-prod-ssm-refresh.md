# Production AWS SSM Refresh Jenkins Job (`prod-ssm-refresh`)

Dedicated, fail-closed Jenkins Pipeline (`ci/Jenkinsfile.ssm-refresh`) and runner (`ci/refresh-prod-ssm.sh`) for refreshing Production AWS SSM Parameter Store secrets (`/cka-simulator/production/*`) into RAM (`tmpfs`) and restarting Production EC2 systemd service(s) on demand at `http://localhost:8080/job/prod-ssm-refresh/`.

---

## Execution Flow & Safety Guardrails

1. **Validate Target & Parameters**
   - `disableConcurrentBuilds()` prevents overlapping Production restarts (`timeout: 20m` outer pipeline, `timestamps()`).
   - Every Bash `sh '''` block explicitly starts at line 1, column 1 with `#!/usr/bin/env bash` so `jenkins-ci-cd` never executes `set -euo pipefail` under `/bin/sh` (`dash`).
   - Strict allowlist validation on `TARGET` (`all | cka-simulator | cka-alloy`), `AWS_REGION`, `SSM_PATH`, `EC2_INSTANCE_ID` (`^i-[0-9a-f]{8,17}$`), optional `EXPECTED_AWS_ACCOUNT_ID` (`^[0-9]{12}$` checked via `aws sts get-caller-identity`), and `REASON` (local audit log only; never interpolated into remote shell code).
   - Explicit `set +x` everywhere; zero secret values, bare/prefixed `scrypt` hashes, `Bearer` tokens, `glc_`/`glsa_` Grafana tokens, `GOCSPX-` OAuth secrets, or database DSNs are ever logged or placed on remote argv.
   - Emits a non-fatal `build_started` Telegram notification via `ci/jenkins-github-flow.mjs telegram-notify`.
2. **Owner Production Refresh Confirmation (2-Tap Gate)**
   - Bounded by `timeout(time: 8, unit: 'MINUTES')` covering both `askInteractive` and the automatic Jenkins `input` fallback (restricted to `cka-simulator-owners`) so live EC2 is never touched until confirmed.
   - Emits `approval_requested` to the local Telegram-Jenkins bridge (`ci/telegram-jenkins-bridge.mjs`), which enforces **2-tap Production confirmation** for `prod-ssm-refresh`:
     - **Tap 1 (`⚠️ Confirm PROD Refresh (Step 1/2)`):** arms Step 2/2 and edits the card inline (serialized via `enqueueGateCardUpdate`).
     - **Tap 2 (`✅ Confirm Refresh (<target>)`):** submits `DECISION="Confirm Production Refresh"` to Jenkins `askInteractive`.
     - **Cancel (`❌ Cancel (Add Reason)` / `🚫 Cancel Immediately`):** submits `DECISION="Cancel Refresh"` (leaving live EC2 untouched).
     - Gate state is namespaced by `${job}:${buildNumber}` (`prod-ssm-refresh:<n>` vs `sample:<n>`) with compact <= 64-byte signed callback tokens (`cka2:ssm:...`), preventing any collision with concurrent `sample` PR builds.
3. **Zero-Downtime 3-Phase Remote SSM Execution (`AWS-RunShellScript`)**
   - Remote command list starts with `#!/usr/bin/env bash` (`REMOTE_COMMANDS[0]`), uses `trap cleanup_prev_backups EXIT INT TERM`, and defaults to `SSM_COMMAND_TIMEOUT_SECONDS=300` / `SSM_POLL_TIMEOUT_SECONDS=360` so rollback and `shred -u` always complete safely.
   - **Phase A (Pre-Validate & Stage Backup BEFORE Restart):** When targeting `cka-simulator` or `all`, verifies `systemctl is-active --quiet cka-imds-isolation.service` before touching anything. Verifies `/run/cka-simulator` and/or `/run/cka-alloy` are `0700 root:root` RAM-backed `tmpfs` (`stat -c '%a %U:%G'`, `stat -f -c '%T'`, and `findmnt`), stages a `0400 root:root` `tmpfs` backup (`.cka.env.prev.$$` / `.alloy.env.prev.$$`), then executes `/usr/local/sbin/render-ssm-env.sh` with the exact `--region` and `--ssm-path`. If SSM is unreachable or any parameter fails validation/invariants, the script restores the untouched `tmpfs` state and exits non-zero **without restarting any running service**.
   - **Phase B (Systemd Restart):** Runs `systemctl reset-failed <service> || true` (protecting against `StartLimitBurst`) and `systemctl restart --job-mode=ignore-dependencies <service>` so Phase A's pre-validated atomic render is used directly without triggering redundant `PartOf=` SSM fetches during downtime.
   - **Phase C (Verify + Automatic Rollback):** Verifies `systemctl is-active` (including `cka-imds-isolation.service` for `cka-simulator`), `0700 root:root` `tmpfs` dir, non-empty `0400 root:root` env file (logging only metadata and key count), and deadline-bounded (`60s` wall-clock cap) localhost health (`http://127.0.0.1:5174/api/health` requiring both HTTP `200` and `"ok":true`, and/or `http://127.0.0.1:12345/-/ready` HTTP `200`). If any check fails, `rollback_service` atomically restores `.prev.$$`, verifies `tmpfs` + permissions, runs `systemctl reset-failed` + `systemctl restart --job-mode=ignore-dependencies <service>`, re-verifies `is-active` + `cka-imds-isolation.service` + health, shreds `.prev.$$`, and exits non-zero.
4. **External HTTPS Smoke Check**
   - When `TARGET` includes `cka-simulator`, verifies `https://cka-simulator.duckdns.org/api/health` (or `PROD_HEALTH_URL`) returns HTTP `200`.
5. **Post-Build Verdict**
   - Emits `build_verdict` to the Telegram bridge (automatically locking the approval card if still open) and cleans up the workspace via `deleteDir()`.

---

## One-Time Prerequisites on Local Jenkins (`jenkins-ci-cd`)

### 1. Install AWS CLI v2 in Persisted Jenkins Home (with GPG Verification)
The stock `jenkins-ci-cd` container does not include `aws` CLI by default. Install AWS CLI v2 under `/var/jenkins_home/tools/aws-cli` using `unzip` and official AWS GPG signature verification so it persists across container restarts (`ci/Jenkinsfile.ssm-refresh` prepends both `/var/jenkins_home/tools/aws-cli/bin` and `/var/jenkins_home/tools/aws-cli/v2/current/bin` to `PATH`):

```bash
# Detect architecture (aarch64 on Apple Silicon, x86_64 on Intel/AMD)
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

### 2. Verify Required Jenkins Plugins
Ensure the **`aws-credentials`** plugin is installed and active in Jenkins (**Manage Jenkins -> Plugins**). Live provisioning via `ci/setup-jenkins-ssm-refresh-job.mjs` automatically queries `/pluginManager/api/json?depth=1` and fails closed if `aws-credentials` is missing or inactive.

### 3. Create Least-Privilege AWS IAM Permissions for Jenkins
Scope the IAM identity used by Jenkins strictly to `ap-southeast-2`, `AWS-RunShellScript`, and the single Production EC2 instance ARN:
- `ssm:SendCommand` on `arn:aws:ssm:ap-southeast-2::document/AWS-RunShellScript` and `arn:aws:ec2:ap-southeast-2:<ACCOUNT_ID>:instance/<EC2_INSTANCE_ID>`
- `ssm:GetCommandInvocation` on `*` conditioned on `aws:RequestedRegion = ap-southeast-2`
- `sts:GetCallerIdentity` (when `prod-aws-account-id` is configured)

> **EC2 Production Operational Note (`i-0676792f5c528e88d`):** `aws ssm send-command` (`AWS-RunShellScript`) currently returns `StatusDetails=AccessDenied` on `i-0676792f5c528e88d` while AWS SSM Session Manager (`AWS-StartSSHSession`) works cleanly. Until the `AWS-RunShellScript` `AccessDenied` permission is resolved on the instance/IAM side, keep `ENABLE_SSM_DEPLOY=false` on `/job/sample` for merge-only `development -> main` releases (see `docs/telegram-jenkins-setup.md` for `/job/sample` parameter details and UI reload steps). Do **not** weaken `ci/deploy-ssm.sh` or `ci/refresh-prod-ssm.sh` fail-closed SSM policy guards.

### 4. Add Jenkins Credentials
In **Manage Jenkins -> Credentials -> System -> Global credentials**:

| Credential ID | Kind | Required | Purpose |
|---|---|---|---|
| `aws-prod-ssm-refresh` | **AWS Credentials** (`aws-credentials` plugin) | Yes | Binds `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` |
| `prod-ec2-instance-id` | **Secret text** | Yes | Production EC2 instance ID (`i-0123456789abcdef0`) |
| `prod-aws-account-id` | **Secret text** | Recommended | 12-digit AWS account ID verified via `sts get-caller-identity` before `send-command` |
| `telegram-bridge-hook-token` | **Secret text** | Optional | Enables 2-tap Telegram approval cards & build verdicts via `ci/telegram-jenkins-bridge.mjs` |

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
4. Keep `CONFIRM_PROD_RESTART` checked and enter an optional audit `REASON` (e.g., `Rotated Google OAuth client secret`).
5. Click **Build**, then confirm at the **Owner Production Refresh Confirmation** gate (either in Jenkins Web UI or via the 2-tap Telegram approval card).
