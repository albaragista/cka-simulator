# cka-simulator

## Local development

Local QA remains native: copy `.env.example` to `.env`, fill only the values
needed for the scenario, and run `./run.sh`. The launcher sources `.env`, runs
typecheck, and starts the backend and web dev server. `compose.yaml` is a
local convenience for inspecting build artifacts; it is not a deployment
mechanism for the backend or labs.

## Private Jenkins pipeline & GitHub-authoritative CI

GitHub Actions is the single authoritative runner for heavy CI validation (shell/config policy, `npm ci`, typecheck, unit tests, topology acceptance matrix, production web build, Docker backend/web image builds + container health check, Gitleaks secret scan, and `npm audit --audit-level=high`) across pull requests and pushes to `development` and `main`. The Dockerfile is a build and health artifact; it is not a deployment contract.

`Jenkinsfile` is intended for a private/local Jenkins controller (`agent any` with `tools { nodejs 'NodeJS' }`, no `docker`/`jq`/`gh` required) and orchestrates dynamic parameterized (`PR`, `BRANCH_NAME`) preflight, GitHub/Vercel check verification, owner preview approval, and SHA-locked merging via `ci/jenkins-github-flow.mjs`:

For CI-only localhost preview recovery, set `FORCE_PREVIEW_SHA=true` and provide
`PREVIEW_SHA` as a full 40-character lowercase commit SHA. The requested SHA is
used only by the localhost preview checkout, is logged alongside the checked-out
SHA, and the owner-gate/merge/post-merge substitution path is disabled. Missing
or malformed `PREVIEW_SHA` fails closed; leave the flag false for normal open-PR
behavior.

1. **Resolve PR / BRANCH_NAME & Pin SHA**: validates `PR` and `BRANCH_NAME` (failing closed if both are provided and mismatch `headRefName`), resolves open PRs or standalone branch commits via the GitHub API using the `github-pat-cka` Jenkins Secret Text credential (overridable via `GITHUB_CREDENTIAL_ID`), checks out the exact pinned 40-char `HEAD_SHA`, and initializes the content submodule.
2. **Jenkins-First Preflight & Preview Smoke**: verifies Node runtime, content submodule fixture, `./ci/validate-shell-config.sh`, and opt-in `./ci/preview-mock-runner-smoke.sh` (zero duplicate `npm ci` / Gitleaks / Docker builds).
3. **Verify GitHub CI & Vercel Preview Checks**: polls GitHub Check Runs (`Typecheck, Test & Build`, `Docker Build & Health Validation`, `Secret & Token Leak Scan`, `Dependency & Security Patch Audit`) and Vercel status contexts (`Vercel`, `Vercel CI`) on exact `HEAD_SHA`, failing fast on check failures, merge conflicts, or SHA drift.
4. **Owner Preview Approval Gate** (`FLOW_MODE=pr` only): presents the consolidated check summary and live Vercel Preview URL to `cka-simulator-owners` with `Approve & Merge` or `Cancel Merge` plus optional `CANCEL_REASON`. Cancelling or aborting executes zero merge/deploy, records the cancellation (and prompts for a reason if blank) on the PR and optional `ORCA_WEBHOOK_URL`, and marks the build `ABORTED`.
5. **SHA-Locked PR Merge** (only after owner approval): merges the exact pinned `HEAD_SHA` via `squash` into `development` (with best-effort source branch cleanup) or `merge` into `main` (preserving `development -> main` ancestry).
6. **AWS SSM deploy from main (explicit opt-in)** & **Post-deploy smoke gates (mandatory for production)**: production deployment only runs when explicitly enabled (`ENABLE_SSM_DEPLOY=true`) from `main` through AWS SSM using short-lived least-privilege credentials (OIDC or role assumption; never static keys). Development maps to a Vercel Preview with isolated state and mock-runner-only smoke tests.

### Remaining prerequisites and gates

Before enabling deployment, owners must record the exact Vercel/API/WSS aliases,
AWS SSM document and IAM role/policy setup, separate Neon project identifiers,
mock-runner isolation and reset policy, Jenkins concurrency cap, and named
owner approvals. Post-deploy gates must independently check HTTP health,
authentication, job execution, and WSS connectivity. App rollback gates must
remain separate from Neon/database recovery gates; this repository performs no
deployment or recovery actions.

The Jenkins post-deploy smoke stage is opt-in only (`POST_DEPLOY_SMOKE=true`)
and requires the exact `APP_BASE_URL`, `AUTH_SMOKE_URL`, `JOB_SMOKE_URL`, and
`WSS_SMOKE_URL` aliases. Authenticated WSS coverage additionally requires
`WSS_TICKET_URL` and `WSS_TICKET_TOKEN`; the ticket is fetched with a POST and
sent as the first WebSocket frame. If both are absent, WSS authenticated
coverage is explicitly skipped; partial configuration fails closed. Empty
stdin is never treated as authenticated coverage. The content submodule is
initialized by Jenkins and must provide
`vendor/CKA-Certified-Kubernetes-Administrator/cheatsheet/cka-cheatsheet.md`,
which reconciles the `/api/docs/cheatsheet/cka-cheatsheet.md` fixture instead
of weakening the 404 check. It contains no deployment credentials or defaults.

### PR #18 security release blockers

The checked-in fixtures do not prove production configuration. Owners must
attach the actual Jenkins role in AWS and retain redacted read-only IAM
attachment evidence. Run `ci/verify-ssm-iam-live.sh` only with
`LIVE_SECURITY_EVIDENCE=true`, `DEPLOY_ENV=staging`, and approved role,
account, region, document, target, and evidence-file values. It fails closed,
performs no IAM/SSM changes, and records denied simulations for another SSM
document, account, region, and an untagged instance.

Run `ci/wss-negative-smoke.sh` only against isolated staging with
`STAGING_SECURITY_LIVE=true`. It must reject disallowed Origin/CSRF,
foreign/expired/replayed tickets, and demonstrate no PTY attach. It is never a
production check and does not provision resources or create credentials.

The checked-in IAM denied-action fixtures and WSS negative script are evidence
tooling and policy harnesses only; passing them is not proof of the live AWS IAM
or staging WSS configuration. Live IAM and WSS runs remain required before an
authorized release, but must not be run without explicit owner authorization,
the documented staging/account/role/target inputs, and the live opt-in flags.

Post-deploy smoke also requires `RELEASE_IDENTITY_URL`, which must be an HTTPS
URL on the exact approved `APP_BASE_URL` origin (no redirects to another host),
and Jenkins must bind `RELEASE_IDENTITY_TOKEN` from its secret store. The token
is sent only as an Authorization header through curl's config stdin; it is never
checked in or put in command arguments. The target-side, read-only response must
be exactly `{commitSha,artifactDigest}`, reporting the running artifact, with an
immutable `artifactDigest` matching owner-approved `GIT_COMMIT` and
`APPROVED_ARTIFACT_DIGEST`; Jenkins/SSM command or deployment metadata alone is
insufficient. Missing, cross-origin, unauthenticated, redirected, or mismatched
identity fails closed.

## Deployment boundary and Neon PostgreSQL persistence (Option B)

`cka-simulator` uses **Option B (Neon PostgreSQL)** via a pure-JS `pg` adapter (`CKA_STORAGE_ADAPTER=neon`) for Production and Preview durable state, while local development (`./run.sh`, unset/`sqlite` adapter) remains on local SQLite with zero Neon credentials required.

### Two separate Neon Free projects (mandatory isolation)

Production and Preview **must** use two completely separate Neon Free projects provisioned in the matching AWS region so each environment gets its own 100 CU-hours/month + 1 GB quota and strict credential/data isolation:

- **Production (AWS EC2)**: set `CKA_PRODUCTION_BOUNDARY=true`, `CKA_STORAGE_ADAPTER=neon`, and `NEON_DATABASE_URL_PRODUCTION` (schema `cka_production`), plus strong (>=32-char) `CKA_RUNNER_SIGNING_SECRET` and `CKA_CALLBACK_SIGNING_SECRET`.
- **Preview (Vercel Preview)**: set `CKA_ENVIRONMENT=preview`, `CKA_PREVIEW_MOCK_RUNNER=true`, and isolated Preview signing credentials (`CKA_PREVIEW_RUNNER_SIGNING_SECRET`, `CKA_PREVIEW_CALLBACK_SIGNING_SECRET`). Enable Neon persistence with `CKA_STORAGE_ADAPTER=neon` and `NEON_DATABASE_URL_PREVIEW` (schema `cka_preview`).
- **Fail-closed startup checks**:
  - Neon connection URLs must use `postgres://` or `postgresql://` with a non-empty database name and enforced TLS (`sslmode=require`, `sslmode=verify-ca`, `sslmode=verify-full`, `ssl=true`, or `.neon.tech` without downgrade params; `sslmode=no-verify`/`disable`/`allow`/`prefer`, `ssl=false`, `uselibpqcompat=true` without `sslmode=verify-full`, and SQLite paths are rejected).
  - If both `NEON_DATABASE_URL_PRODUCTION` and `NEON_DATABASE_URL_PREVIEW` are set and resolve to the same Neon compute host/project (including direct vs `-pooler` endpoints or different database names on the same compute host), startup fails closed.
  - Runner and callback signing secrets must be strong (>=32 chars) and strictly distinct both within each environment and across Production vs Preview.
  - Production never falls back to local disk SQLite or in-memory boundary stores. Both `cli.ts serve` and `main.ts` share the same fail-closed `createMainServer()` bootstrap path.

### Cryptographic runner boundaries & idempotent DDL

- Production and Preview runner/callback envelopes are cryptographically audience-bound (`cka-runner:<environment>` and `cka-callback:<environment>`), with replay nonces persisted durably in `<schema>.boundary_nonces`.
- Single-use terminal tickets (`POST /api/sessions/:id/terminal-ticket` and `POST /api/production/sessions/:id/terminal-ticket`, TTL <= 30s) store only SHA-256 hashes (`ticket_hash`) in `<schema>.boundary_terminal_tickets` and are redeemed atomically via `DELETE ... RETURNING` on the first `/ws/terminal` frame (with a bounded 5s ticket handshake timeout).
- Single-schema idempotent DDL migrations live in [001_neon_preview.sql](packages/backend/migrations/001_neon_preview.sql) (`cka_preview` only) and [001_neon_production.sql](packages/backend/migrations/001_neon_production.sql) (`cka_production` only), and schemas are also bootstrapped lazily on the first actual database operation.

### Lightweight `/health`, `/ready`, `/api/health` and Neon auto-suspend

Neon Free suspends idle compute after 5 minutes of inactivity. To preserve the 100 CU-hours/month Free Tier quota:

- `GET /health`, `GET /ready`, `GET /api/health`, `GET /api/ready`, non-API static paths, bad-HMAC runner requests, missing/disallowed CSRF Origin requests, and unauthenticated requests without a `cka_session` cookie execute **zero** PostgreSQL queries and **never** instantiate a `pg.Pool`.
- The Neon `pg.Pool` is created lazily on the first actual database operation with `min: 0`, short `idleTimeoutMillis` (default `10000` ms via `CKA_PG_IDLE_TIMEOUT_MS`, capped `<= 30000` ms), `max: 5` (`CKA_PG_POOL_MAX`), `connectionTimeoutMillis: 5000` (`CKA_PG_CONNECTION_TIMEOUT_MS`), `allowExitOnIdle: true`, and strict `ssl: { rejectUnauthorized: true }` (with query-string `sslmode`/`ssl`/`uselibpqcompat` stripped before passing to `pg`).
- Expired nonces and terminal tickets are pruned opportunistically during write operations (`consume`, `issue`) with zero `setInterval`/cron DB polling so idle instances issue zero queries and let Neon auto-suspend cleanly.

## All-Environment Grafana Cloud Observability

`cka-simulator` ships redacted logs and zero-DB Prometheus metrics to Grafana Cloud across all three environments without waking idle Neon databases or opening new public ports:

| Environment | Logs Pipeline | Metrics Pipeline | Cost & RAM Guardrails |
| :--- | :--- | :--- | :--- |
| **Local (`environment="local"`)** | `./run.sh` tees to `.cka/logs/{backend,web}.log` (10 MiB startup rotation, `chmod 700`), tailed alongside allowlisted Docker containers (`^/(jenkins-ci-cd\|cka-simulator.*\|cka-.*)$`) by local Grafana Alloy ([grafana-docker-compose.yaml](grafana-docker-compose.yaml) + [alloy-config.alloy](alloy-config.alloy)). | Alloy scrapes `http://host.docker.internal:5174/api/metrics` every `30s`. | Pinned `grafana/alloy:v1.11.2`, loopback-only `127.0.0.1:12345`, `mem_limit: 192m`, `167h` stale-log drop + pre-egress secret redaction. |
| **Vercel Preview (`environment="preview"`)** | Backend opt-in redacted Loki HTTP batch shipper pushes directly to Grafana Cloud Loki when `GRAFANA_LOKI_*` env vars are configured. | Optional `300s` HTTPS scrape of `cka-sigma.vercel.app/api/metrics` (using distinct `CKA_PREVIEW_METRICS_BEARER_TOKEN`) from local Alloy. | `300s` scrape interval + zero-DB `/api/metrics` protects Vercel Hobby Fluid Compute and Neon 5-minute auto-suspend. |
| **AWS EC2 Production (`environment="production"`)** | Hardened systemd Alloy ([alloy-production.alloy](infra/grafana/ec2/alloy-production.alloy)) tails `systemd-journal` for `cka-simulator.service` and Nginx `/var/log/nginx/{access,error}.log` (`service_name="cka-nginx"`) with client-IP anonymization, `167h` drop, and pre-egress secret redaction. | Alloy scrapes loopback `http://127.0.0.1:5174/api/metrics` every `60s` (`CKA_METRICS_BEARER_TOKEN` from `0600` `/etc/cka-alloy/alloy.env`) and drops duplicate `exported_environment`. | Zero new EC2 Security Group / UFW ports; [cka-alloy.service](infra/grafana/ec2/cka-alloy.service) enforces `MemoryHigh=96M`, `MemoryMax=128M`, `CPUQuota=15%`, and `-`-prefixed optional `ReadOnlyPaths` to protect `kind` + `kube-apiserver` on `t3.small`. |

### Provisioning, Dashboards, Alerts & Validation

- **Dashboard**: [infra/grafana/dashboards/cka-simulator-overview.json](infra/grafana/dashboards/cka-simulator-overview.json) (`uid: cka-simulator-overview`) uses `[$__rate_interval]` and `$environment` to cover API availability, request rate/status breakdown, HTTP p95 latency, RSS vs budget, Neon zero-DB idle-wake guard (`cka_neon_pool_initialized`), Lock Screen `429`/`423` activity, `kind`/lab provisioning outcomes, and live redacted Loki logs (`cka-backend`, `cka-web`, `cka-nginx`, `jenkins-ci-cd`).
- **Unified Alerting (6 rules)**: [infra/grafana/alerts/cka-simulator-alerts.yaml](infra/grafana/alerts/cka-simulator-alerts.yaml) defines `CKAApiDown`, `CKAHigh5xxErrorRate`, `CKAHighMemoryUsage`, `CKALockscreenRateLimitSpike`, `CKAKindProvisionFailures`, and `CKANeonIdleWakeRegression` (`unless`-based zero-DB guard with `[15m]` preview-safe windows).
- **Provisioning & EC2 Installer**: Env-substituted datasource provisioning ([grafana-cloud.yaml](infra/grafana/provisioning/datasources/grafana-cloud.yaml)) uses Grafana Cloud **query** base URLs (`GRAFANA_PROMETHEUS_QUERY_URL` such as `https://prometheus-prod-XX-prod-XX.grafana.net/api/prom` and `GRAFANA_LOKI_QUERY_URL` such as `https://logs-prod-XX.grafana.net`, never `/push` ingestion endpoints). The idempotent Ubuntu 24.04 SSM installer lives at [infra/grafana/ec2/install-alloy-systemd.sh](infra/grafana/ec2/install-alloy-systemd.sh) and verifies Grafana's APT GPG key fingerprint before trusting the keyring.
- **Local stack & validation**:
  - Start local Alloy (after setting `GRAFANA_*` and `CKA_METRICS_BEARER_TOKEN` in gitignored `.env`): `docker compose -f grafana-docker-compose.yaml up -d`
  - Validate observability artifacts locally: `node ./infra/grafana/validate-grafana.mjs`
