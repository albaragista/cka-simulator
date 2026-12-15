# cka-simulator

## Local development

Local QA remains native: copy `.env.example` to `.env`, fill only the values
needed for the scenario, and run `./run.sh`. The launcher sources `.env`, runs
typecheck, and starts the backend and web dev server. `compose.yaml` is a
local convenience for inspecting build artifacts; it is not a deployment
mechanism for the backend or labs.

## Private Jenkins pipeline

`Jenkinsfile` is intended for a private/local Jenkins controller and agents
only (no public ingress). It runs secret/leak scanning, `npm ci`, high-severity
dependency audit, tests, typecheck, production web build, Docker backend/web
builds, backend health verification, and shell/config validation. The
Dockerfile is a build and health artifact; it is not a deployment contract.

The pipeline deliberately does not provision AWS/Vercel/DNS, merge branches,
publish images, or deploy Compose. Development should map to a Vercel Preview
with isolated state and mock-runner-only smoke tests. Promotion from
development to main requires owner approval and protected-branch controls.
Production deployment, when separately enabled by an owner, must run from
main through AWS SSM using short-lived least-privilege credentials (OIDC or
role assumption; never static keys).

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

## Deployment boundary note

Production and Preview runner envelopes are cryptographically audience-bound (`cka-runner:<environment>` and `cka-callback:<environment>`), and Preview must explicitly opt into its isolated mock runner with `CKA_ENVIRONMENT=preview` and `CKA_PREVIEW_MOCK_RUNNER=true`. Preview uses separate signing credentials, in-memory jobs, and ticket-gated WebSockets; it never enables the production adapter or production credentials/endpoints.

The true Neon adapter and durable production persistence remain a separate blocker. They require an approved provider contract and integration access; this repository intentionally does not invent a Neon schema, transaction implementation, migration, or deployment.
