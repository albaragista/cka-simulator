# EC2 SSM Parameter Store (`SecureString`) + `tmpfs` Boot Render Runbook

This runbook documents the **Item 88 Phase 1** migration of AWS EC2 Production (`ap-southeast-2`, Ubuntu 24.04 `t3.small`) from plaintext EBS environment files (`/etc/cka-simulator/{cka.env,api.env}`, `/etc/cka-alloy/alloy.env`, `/var/backups/cka-simulator/*.env.bak.*`) to:

1. **AWS SSM Parameter Store (`SecureString`)** under `/cka-simulator/production/*`.
2. **RAM-backed `tmpfs` boot rendering** (`0700 root:root` directories, `0400 root:root` files at `/run/cka-simulator/cka.env` and `/run/cka-alloy/alloy.env`) via dedicated oneshot systemd units (`cka-ssm-secrets.service` and `cka-alloy-ssm-secrets.service`) ordered strictly **before** systemd evaluates `EnvironmentFile=`.
3. **Least-privilege EC2 IAM instance profile** validated with IAM Access Analyzer before attachment, combining `AmazonSSMManagedInstanceCore` (required because attaching a custom instance profile overrides AWS SSM Default Host Management Configuration / DHMC) with scoped `ssm:GetParametersByPath` + `ssm:GetParameters` (covering both `/cka-simulator/production` and `/cka-simulator/production/*`) + `kms:Decrypt` (`kms:ViaService = ssm.ap-southeast-2.amazonaws.com` and `kms:EncryptionContext:PARAMETER_ARN`).
4. **IMDSv2 + `kind` container + non-root host UID isolation**: EC2 `HttpTokens=required`, `HttpPutResponseHopLimit=1`, `HttpProtocolIpv6=disabled`, plus persistent `iptables` & `ip6tables` rules (`cka-imds-isolation.service`) blocking:
   - All Docker/`kind` container bridges (`DOCKER-USER` `DROP` ahead of `RETURN`/`ACCEPT`) from `169.254.169.254/32`, `fd00:ec2::254/128`, and `::ffff:169.254.169.254/128`.
   - All non-root host UIDs (`OUTPUT` `--uid-owner 1-4294967294` `REJECT`, blocking `cka`, `alloy`, `www-data`, etc.) while preserving UID `0` (`amazon-ssm-agent`, `cka-ssm-secrets.service`, `cka-alloy-ssm-secrets.service`) and socketless kernel TCP teardown packets.

---

## Architecture & Boot Ordering

```text
network-online.target
   ├──► cka-imds-isolation.service (After=docker.service)
   │       ├─► iptables/ip6tables DOCKER-USER DROP (169.254.169.254/32, fd00:ec2::254/128, ::ffff:169.254.169.254/128)
   │       └─► iptables/ip6tables OUTPUT --uid-owner 1-4294967294 REJECT (non-root host UIDs blocked; UID 0 root preserved)
   ├──► cka-ssm-secrets.service (Type=oneshot, RemainAfterExit=yes, User=root)
   │       └─► /usr/local/sbin/render-ssm-env.sh --target cka-simulator
   │             ├─► Verifies /run/cka-simulator is tmpfs (0700 root:root)
   │             ├─► Fetches /cka-simulator/production/ (--with-decryption, handles --next-token)
   │             ├─► Validates 26 required keys + 7 Production safety invariants + strict ^[A-Z_][A-Z0-9_]*$ + no CR/LF/NUL + SecureString for secrets
   │             └─► Atomically writes /run/cka-simulator/cka.env (0400 root:root; excludes GRAFANA_*)
   │       └─► Requires/After cka-ssm-secrets.service & cka-imds-isolation.service ──► cka-simulator.service (drop-in ssm-tmpfs.conf; kind.conf preserved)
   └──► cka-alloy-ssm-secrets.service (Type=oneshot, RemainAfterExit=yes, User=root)
           └─► /usr/local/sbin/render-ssm-env.sh --target cka-alloy
                 ├─► Verifies /run/cka-alloy is tmpfs (0700 root:root)
                 ├─► Validates 6 Grafana/metrics keys (allowlisted; zero backend DB/OAuth secrets)
                 └─► Atomically writes /run/cka-alloy/alloy.env (0400 root:root)
           └─► Requires/After cka-alloy-ssm-secrets.service & cka-imds-isolation.service ──► cka-alloy.service (EnvironmentFile=/run/cka-alloy/alloy.env)
```

### Why Dedicated Oneshot Units (Not `ExecStartPre=`)?
Systemd reads non-optional `EnvironmentFile=/run/...` **before** running `ExecStartPre=` of the same service. Using dedicated oneshot units (`cka-ssm-secrets.service` and `cka-alloy-ssm-secrets.service`) with `Requires=` + `After=` + `PartOf=`, together with `Requires=cka-imds-isolation.service` + `After=cka-imds-isolation.service`, guarantees:
- **Zero `ENOENT` boot race**: `/run/<service>/<file>.env` is atomically created on `tmpfs` before systemd parses `EnvironmentFile=`.
- **IMDS block active before app startup**: Neither `cka-simulator.service` (`User=cka`) nor `cka-alloy.service` (`User=alloy`) can start until `cka-imds-isolation.service` has installed the `DOCKER-USER` and non-root `OUTPUT` IMDS firewall rules.
- **Fail-closed startup**: If AWS SSM is unreachable, any required key is missing/empty, any Production safety invariant is violated, a sensitive key is not `SecureString`, a value contains CR/LF/NUL, or `/run` is not `tmpfs`, the oneshot unit fails and systemd refuses to start the dependent service.
- **Blast-radius isolation**: A missing Grafana Cloud key blocks `cka-alloy.service` only; Production `cka-simulator.service` continues running unaffected.
- **Zero persistent plaintext secrets on EBS**: Nothing is written to `/etc/cka-simulator/*.env` or `/etc/cka-alloy/alloy.env`; `/run` lives strictly in RAM (`tmpfs`) and vanishes on power-off.

---

## Required SSM Parameters (`/cka-simulator/production/*`)

Store sensitive parameters as `Type=SecureString` in `ap-southeast-2`; non-sensitive values such as the verified sender address may use `Type=String`. Sensitive keys are strictly enforced to be `SecureString` by `render-ssm-env.sh`.

### `cka-simulator.service` (26 Required Production Keys)
`render-ssm-env.sh` enforces all 26 keys below **and** asserts the 7 Production safety invariants marked in bold (`CKA_ENVIRONMENT=production`, `CKA_PRODUCTION_BOUNDARY=true`, `CKA_PUBLIC_MODE=true`, `CKA_STORAGE_ADAPTER=neon`, `NODE_ENV=production`, `CKA_LOCKSCREEN_ENABLED=true`, `HOST=127.0.0.1`):

| Parameter Path | Required | Enforced Invariant / Notes |
|---|---|---|
| `/cka-simulator/production/CKA_ALLOWED_ORIGINS` | Yes | Comma-separated allowed origins |
| `/cka-simulator/production/CKA_AUTH_ALLOWED_EMAILS` | Yes | OAuth allowlist emails |
| `/cka-simulator/production/CKA_CALLBACK_SIGNING_SECRET` | Yes (`SecureString`) | Callback HMAC signing secret |
| `/cka-simulator/production/CKA_DB_PATH` | Yes | Local DB fallback path |
| `/cka-simulator/production/CKA_ENVIRONMENT` | Yes | **Must equal `production`** |
| `/cka-simulator/production/CKA_KUBECTL` | Yes | `kubectl` binary path |
| `/cka-simulator/production/CKA_LOCKSCREEN_ENABLED` | Yes | **Must equal `true`** |
| `/cka-simulator/production/CKA_LOCKSCREEN_PASSPHRASE_HASH` | Yes (`SecureString`) | Admin lockscreen scrypt hash |
| `/cka-simulator/production/CKA_LOCKSCREEN_SIGNING_SECRET` | Yes (`SecureString`) | Admin lockscreen cookie HMAC signing secret |
| `/cka-simulator/production/CKA_PRODUCTION_BOUNDARY` | Yes | **Must equal `true`** |
| `/cka-simulator/production/CKA_PUBLIC_MODE` | Yes | **Must equal `true`** |
| `/cka-simulator/production/CKA_RUNNER_SIGNING_SECRET` | Yes (`SecureString`) | Runner HMAC signing secret |
| `/cka-simulator/production/CKA_STORAGE_ADAPTER` | Yes | **Must equal `neon`** |
| `/cka-simulator/production/CKA_TOKEN_ENCRYPTION_KEY` | Yes (`SecureString`) | Token encryption key |
| `/cka-simulator/production/CKA_WORK_DIR` | Yes | Lab workspace path |
| `/cka-simulator/production/GOOGLE_CLIENT_ID` | Yes | Google OAuth client ID |
| `/cka-simulator/production/GOOGLE_CLIENT_SECRET` | Yes (`SecureString`) | Google OAuth client secret |
| `/cka-simulator/production/GOOGLE_REDIRECT_URI` | Yes | Production OAuth callback URL |
| `/cka-simulator/production/HOST` | Yes | **Must equal `127.0.0.1`** |
| `/cka-simulator/production/NEON_AUTH_BASE_URL` | Yes | Neon Auth issuer/base URL |
| `/cka-simulator/production/NEON_DATABASE_URL_PRODUCTION` | Yes (`SecureString`) | Neon PostgreSQL DSN |
| `/cka-simulator/production/NEON_AUTH_JWKS_URL` | Yes | Neon Auth JWKS endpoint URL |
| `/cka-simulator/production/NODE_ENV` | Yes | **Must equal `production`** |
| `/cka-simulator/production/PORT` | Yes | Backend port (`5174`) |
| `/cka-simulator/production/RESEND_API_KEY` | Yes (`SecureString`) | Sending-only Resend API credential for approval notifications |
| `/cka-simulator/production/RESEND_FROM_EMAIL` | Yes (`String`) | Verified Resend sender address/name |

Additional optional backend parameters under `/cka-simulator/production/*` are automatically rendered into `/run/cka-simulator/cka.env` (while `GRAFANA_*` keys are excluded):
- `CKA_TRUST_PROXY=true` (when behind Nginx reverse proxy)
- `UPSTASH_REDIS_REST_URL_PRODUCTION`
- `UPSTASH_REDIS_REST_TOKEN_PRODUCTION` (`SecureString`)
- `CKA_METRICS_ENABLED=true`
- `CKA_METRICS_BEARER_TOKEN` (`SecureString`, shared with `cka-alloy.service`)

### `cka-alloy.service` (6 Required Grafana/Metrics Keys — Strictly Allowlisted)
| Parameter Path | Required | Notes |
|---|---|---|
| `/cka-simulator/production/GRAFANA_LOKI_URL` | Yes | Grafana Cloud Loki push URL |
| `/cka-simulator/production/GRAFANA_LOKI_USER` | Yes | Grafana Cloud Loki numeric user |
| `/cka-simulator/production/GRAFANA_PROMETHEUS_URL` | Yes | Grafana Cloud Prometheus remote_write URL |
| `/cka-simulator/production/GRAFANA_PROMETHEUS_USER` | Yes | Grafana Cloud Prometheus numeric user |
| `/cka-simulator/production/GRAFANA_API_KEY` | Yes (`SecureString`) | Grafana Cloud write API key |
| `/cka-simulator/production/CKA_METRICS_BEARER_TOKEN` | Yes (`SecureString`) | Loopback `/api/metrics` bearer token |

---

## Step-by-Step Production Cutover

### Step 1 — Seed `/cka-simulator/production/*` in AWS SSM Parameter Store
Seed all 26 `cka-simulator` keys (and the 6 Alloy keys if deploying `cka-alloy.service`) in `ap-southeast-2` via `--cli-input-json file:///dev/stdin`, using `SecureString` for sensitive values, so **zero secret values ever appear in `/proc/<pid>/cmdline`, shell history, stdout, or SSM output**, and AWS CLI `cli_follow_urlparam` never attempts to fetch `https://` values (such as `CKA_ALLOWED_ORIGINS` or `GOOGLE_REDIRECT_URI`).

Example (run directly on EC2 as `root` via interactive SSM Session Manager before removing `/etc/cka-simulator/api.env`, or from an operator workstation reading a local encrypted source):

```bash
# Reads existing key=value pairs from /etc/cka-simulator/api.env and uploads each as
# SecureString via --cli-input-json file:///dev/stdin (zero argv exposure, zero secret output).
sudo python3 - <<'PY'
import json, re, subprocess

KEY_RE = re.compile(r"^[A-Z_][A-Z0-9_]*$")
region = "ap-southeast-2"
prefix = "/cka-simulator/production"

with open("/etc/cka-simulator/api.env", "r", encoding="utf-8") as fh:
    for lineno, raw in enumerate(fh, 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if "=" not in line:
            raise SystemExit(f"Malformed line {lineno}")
        key, val = line.split("=", 1)
        key = key.strip()
        if not KEY_RE.fullmatch(key):
            raise SystemExit(f"Invalid key on line {lineno}: {key}")
        if (val.startswith('"') and val.endswith('"')) or (val.startswith("'") and val.endswith("'")):
            val = val[1:-1]
        payload = json.dumps(
            {
                "Name": f"{prefix}/{key}",
                "Type": "SecureString",
                "Value": val,
                "Overwrite": True,
            }
        ).encode("utf-8")
        res = subprocess.run(
            [
                "aws", "ssm", "put-parameter",
                "--region", region,
                "--cli-input-json", "file:///dev/stdin",
            ],
            input=payload,
            capture_output=True,
            check=False,
        )
        if res.returncode != 0:
            raise SystemExit(f"Failed to upload {key} (exit={res.returncode})")
        print(f"Seeded {prefix}/{key} (SecureString)")
PY
```

Verify only parameter **names** (never `--with-decryption` in terminal logs):
```bash
aws ssm get-parameters-by-path \
  --region ap-southeast-2 \
  --path /cka-simulator/production/ \
  --query 'Parameters[].{Name:Name,Type:Type}' \
  --output table
```

### Step 2 — Provision IAM Instance Profile & Enforce IMDSv2 (`aws-control-plane`)
Run from your operator workstation with AWS IAM & EC2 privileges. The script renders the real verified AWS Account ID, validates both IAM policies with `aws accessanalyzer validate-policy` before attachment, attaches `AmazonSSMManagedInstanceCore` (preserving SSM connectivity when overriding DHMC) alongside `cka-simulator-ec2-ssm-read`, associates the instance profile, and enforces `HttpTokens=required`, `HttpPutResponseHopLimit=1`, and `HttpProtocolIpv6=disabled`:

```bash
./infra/ec2-ssm/install-ec2-ssm-tmpfs.sh \
  --mode aws-control-plane \
  --instance-id <EC2_INSTANCE_ID> \
  --region ap-southeast-2
```

Verify SSM agent connectivity stays `Online` after attaching the custom instance profile:
```bash
aws ssm describe-instance-information \
  --region ap-southeast-2 \
  --filters "Key=InstanceIds,Values=<EC2_INSTANCE_ID>" \
  --query 'InstanceInformationList[0].{PingStatus:PingStatus,IamRole:IamRole}'
```

### Step 3 — Install `tmpfs` Renderer, Systemd Units & `DOCKER-USER` / `OUTPUT` Firewall on EC2 (`host-install`)
Run as `root` on the EC2 host (first without `--purge-ebs-secrets` to verify live health before shredding EBS backups):

```bash
sudo /opt/cka-simulator/infra/ec2-ssm/install-ec2-ssm-tmpfs.sh \
  --mode host-install \
  --region ap-southeast-2 \
  --ssm-path /cka-simulator/production
```

Safe cutover guarantees:
- Starts `cka-ssm-secrets.service` and verifies `/run/cka-simulator/cka.env` (`tmpfs`, `0400 root:root`) **before** writing `/etc/systemd/system/cka-simulator.service.d/ssm-tmpfs.conf`.
- Preserves `/etc/systemd/system/cka-simulator.service.d/kind.conf` untouched.
- If restarting `cka-simulator.service` or `http://127.0.0.1:5174/api/health` (`200 OK`) fails while `/etc/cka-simulator/cka.env` still exists, the installer **automatically removes `ssm-tmpfs.conf`, reloads systemd, and reverts `cka-simulator.service` back onto `/etc/cka-simulator/cka.env`**.

### Step 4 — Verify Security & Isolation Controls Before EBS Cleanup
Run on EC2 as `root`:

```bash
# 1. Confirm tmpfs backing and strict 0700 / 0400 root:root permissions
findmnt -no FSTYPE --target /run/cka-simulator
stat -c '%a %U:%G %n' /run/cka-simulator /run/cka-simulator/cka.env

# 2. Confirm systemd unit uses ONLY /run/cka-simulator/cka.env (and kind.conf is still loaded)
systemctl show -p EnvironmentFiles,DropInPaths,Requires,After cka-simulator.service

# 3. Confirm health endpoint returns 200 OK
curl -fsS http://127.0.0.1:5174/api/health

# 4. Confirm IPv4 & IPv6 DOCKER-USER + non-root OUTPUT IMDS isolation rules are present and ordered first
/usr/local/sbin/cka-imds-isolation.sh --verify

# 5. Negative container test: kind / Docker container MUST NOT reach IMDS (expect timeout/failure)
docker run --rm --network kind curlimages/curl:8.11.1 \
  -sS --connect-timeout 3 -X PUT \
  -H "X-aws-ec2-metadata-token-ttl-seconds: 60" \
  http://169.254.169.254/latest/api/token && echo "FAIL: container reached IMDS!" || echo "PASS: container blocked from IMDS"

# 6. Negative non-root host UID test: User=cka MUST NOT reach IMDS, while UID 0 root CAN (without printing token)
sudo -u cka curl -sS --connect-timeout 3 -X PUT \
  -H "X-aws-ec2-metadata-token-ttl-seconds: 60" \
  http://169.254.169.254/latest/api/token >/dev/null && echo "FAIL: non-root cka user reached IMDS!" || echo "PASS: non-root cka user blocked from IMDS"

root_imds_code="$(sudo curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 3 -X PUT \
  -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' \
  http://169.254.169.254/latest/api/token)"
test "$root_imds_code" = "200" && echo "PASS: root UID 0 IMDSv2 token request returned HTTP 200" || echo "FAIL: root IMDSv2 returned HTTP ${root_imds_code}"
```

### Step 5 — Gated Persistent-EBS Cleanup
Once Step 4 passes, re-run with `--purge-ebs-secrets` to securely unlink symlinks and `shred -u -z` `/etc/cka-simulator/cka.env`, `/etc/cka-simulator/api.env`, `/etc/cka-alloy/alloy.env`, and `/var/backups/cka-simulator/*.env.bak.*`:

```bash
sudo /opt/cka-simulator/infra/ec2-ssm/install-ec2-ssm-tmpfs.sh \
  --mode host-install \
  --region ap-southeast-2 \
  --ssm-path /cka-simulator/production \
  --purge-ebs-secrets
```

Confirm zero plaintext env files remain on EBS:
```bash
ls -la /etc/cka-simulator /etc/cka-alloy /var/backups/cka-simulator 2>/dev/null || true
```

### Step 6 — Reboot Survival Verification
Reboot EC2 during a maintenance window and confirm after boot:
```bash
systemctl is-active cka-imds-isolation.service cka-ssm-secrets.service cka-simulator.service
curl -fsS http://127.0.0.1:5174/api/health
/usr/local/sbin/cka-imds-isolation.sh --verify
```

---

## Deploying Grafana Alloy on `tmpfs` (When Ready)
Once the 6 Grafana/metrics parameters are seeded in SSM `/cka-simulator/production/*`:
```bash
sudo /opt/cka-simulator/infra/grafana/ec2/install-alloy-systemd.sh
```
`install-alloy-systemd.sh` installs `cka-imds-isolation.service`, `cka-alloy-ssm-secrets.service`, and `cka-alloy.service` reading exclusively from `/run/cka-alloy/alloy.env` (`0400 root:root` on `tmpfs`) with zero plaintext secrets on EBS.

---

## Secret Rotation Procedure
1. Update the `SecureString` parameter in AWS SSM Parameter Store (`ap-southeast-2`) via `--cli-input-json file:///dev/stdin`.
2. Refresh `tmpfs` and restart dependent services (bidirectional `PartOf=` ensures restarting **either** the consumer service or the oneshot secrets unit re-fetches SSM and reloads fresh values):
   ```bash
   sudo systemctl restart cka-simulator.service
   # Equivalent: sudo systemctl restart cka-ssm-secrets.service

   # If rotating Grafana/metrics secrets and cka-alloy.service is active:
   sudo systemctl restart cka-alloy.service
   ```
3. Confirm `curl -fsS http://127.0.0.1:5174/api/health` returns `200 OK`.

---

## Emergency Rollback (Before Step 5 EBS Purge)
If cutover fails or must be reverted before `--purge-ebs-secrets`, run the explicit rollback mode (removes `ssm-tmpfs.conf`, runs `systemctl daemon-reload`, restarts `cka-simulator.service` back onto `/etc/cka-simulator/cka.env`, and verifies HTTP `200` on `/api/health`):
```bash
sudo /opt/cka-simulator/infra/ec2-ssm/install-ec2-ssm-tmpfs.sh --mode rollback
```
