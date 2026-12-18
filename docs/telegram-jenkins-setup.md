# Jenkins (`/job/sample`) ↔ Telegram Bot Setup Guide

This guide connects your local Docker Jenkins (`/job/sample`) pipeline to a private 1:1 Telegram DM bot so you receive build notifications (`build_started`, `approval_requested`, `build_verdict`) and can **Approve & Merge** or **Cancel Merge** (including optional cancel reasons) directly from Telegram inline buttons — with **zero inbound internet ports**.

## Architecture & Security Properties

- **Outbound-Only Long Polling:** The host daemon (`ci/telegram-jenkins-bridge.mjs`) binds strictly to loopback (`127.0.0.1:15176`) and polls `https://api.telegram.org` outbound via `getUpdates`.
- **Private 1:1 DM Lock:** Startup fails closed unless `TELEGRAM_CHAT_ID === TELEGRAM_ALLOWED_USER_ID` and both are positive numeric user IDs (groups, supergroups, and channels are rejected).
- **Scoped Strictly to `/job/sample`:** Events or callbacks for any other Jenkins job are rejected.
- **Cryptographic Single-Use Inline Buttons:** Every inline button signs `v1|<job>|<buildNumber>|<actionCode>|<headSha>|<baseBranch>|<expiresAtMs>|<nonce>` with HMAC-SHA256 (`<= 64` bytes `callback_data`), single-use nonces, and max 60-minute TTL.
- **2-Tap Production Guard:** PRs targeting `main` (or builds with `ENABLE_SSM_DEPLOY=true`) require tapping **Step 1/2** (`⚠️ Approve PROD Merge (Step 1/2)`) before arming **Step 2/2** (`🚨 CONFIRM PROD MERGE & DEPLOY`).
- **Dual-UI Race Safety:** Answering in the Jenkins Web UI or Telegram immediately locks the other surface (`HTTP 409 Conflict` handled atomically).

---

## Step 1 — Create & Lock Down Your Bot in `@BotFather`

1. Open Telegram and start a chat with **[@BotFather](https://t.me/BotFather)**.
2. Create a new bot:
   - Send `/newbot`
   - Choose a display name (e.g. `CKA Jenkins Approvals`) and a username ending in `bot` (e.g. `cka_jenkins_approvals_bot`).
   - Copy the **HTTP API token** (`<BOT_ID>:<BOT_SECRET>`) — keep it private and never paste it into shell commands or git files.
3. Disable group invites so the bot can only be used in 1:1 private chats:
   - Send `/setjoingroups` → select your bot → choose **Disable**.
4. Ensure privacy mode is enabled:
   - Send `/setprivacy` → select your bot → choose **Enable**.

---

## Step 2 — Start a 1:1 Chat with Your New Bot

1. Open the link `@BotFather` gave you (`https://t.me/<your_bot_username>`) in Telegram.
2. Tap **Start** (sends `/start` in a private 1:1 DM).
3. This creates the initial private update that `./ci/setup-telegram-jenkins.sh` uses to discover and confirm your numeric Telegram user ID.

---

## Step 3 — Generate a Jenkins API Token for Your Owner (`admin`) User

1. Open your local Jenkins security page:
   - `http://localhost:8080/user/admin/security/`
2. Under **API Token**, click **Add new Token**, name it `telegram-jenkins-bridge`, and click **Generate**.
3. Copy the generated Jenkins API token once (you will paste it at a hidden prompt in Step 4).
4. Confirm your Jenkins user (`admin`) is authorized by `submitterFilter: 'cka-simulator-owners'` (or holds `Jenkins.ADMINISTER`).

---

## Step 4 — Run the Interactive Setup Script

From the repository root, run the setup script **with no arguments** (it refuses CLI secret flags and reads both tokens from hidden TTY prompts under `umask 077`):

```bash
./ci/setup-telegram-jenkins.sh
```

What the script does automatically:
1. Prompts (with hidden TTY input) for your Telegram Bot Token and Jenkins API Token.
2. Calls `getMe` and `deleteWebhook` (`drop_pending_updates=false`), discovers your private 1:1 DM via `getUpdates`, prints your display name / `@username` / numeric ID, and asks for explicit confirmation (`[y/N]`).
3. Writes `0600` secret files (`bot.token`, `jenkins.token`, CSPRNG `hook.token`, CSPRNG `callback.secret`) and `config.env` inside `~/.orca/cka-telegram-bridge/` (`0700`).
4. Enables `InteractiveInputGlobalConfig` `Features.restApi = true` on local Jenkins (`http://127.0.0.1:8080`), verifies `GET /interactive-input/api/v1/health` returns `200`, and creates/updates the masked Jenkins Global Secret Text credential `telegram-bridge-hook-token`.
5. Installs and starts macOS LaunchAgent `~/Library/LaunchAgents/com.cka-simulator.telegram-jenkins-bridge.plist` (`0600`, `KeepAlive=true`, `RunAtLoad=true`, bound to `127.0.0.1:15176`, with zero raw secrets inside the `.plist`).
6. Verifies `http://127.0.0.1:15176/healthz` returns `200` and sends a live HTML welcome card to your Telegram 1:1 DM.

---

## Step 5 — Verify Health & Test on `/job/sample`

1. Verify the bridge daemon health endpoint:

   ```bash
   curl -fsS http://127.0.0.1:15176/healthz
   ```

   Expected response (`HTTP 200`):
   - `"ok": true`
   - `"status": "nominal"`
   - `"jenkinsReachable": true`
   - `"pollLiveness.running": true` and `"pollLiveness.consecutiveFailures": 0`

2. Trigger a `/job/sample` PR build in Jenkins (`http://localhost:8080/job/sample/`):
   - After Stage 1, you receive `🔵 BUILD STARTED · Jenkins #N`.
   - At Stage 4 (`Deploy Localhost Preview & Health Check`), when configured, the local preview daemon spawns an ephemeral `trycloudflare.com` HTTPS preview tunnel fronted by its loopback `scrypt` lock-screen proxy (`127.0.0.1:15177`) and prints `Cloudflare HTTPS Preview: https://<ephemeral>.trycloudflare.com` in Jenkins console output.
   - At Stage 5 (`Owner Preview Approval Gate`), you receive `🟡 APPROVAL REQUIRED · Jenkins #N` with inline buttons:
     - **`🌐 Open HTTPS Preview`** (shown at the top of the card when the Stage 4 Cloudflare HTTPS tunnel is active for the exact pinned 40-char `headSha`, alongside a clickable HTML link with link previews disabled; automatically removed as soon as the gate resolves).
     - **`✅ Approve & Merge`** (or **`⚠️ Approve PROD Merge (Step 1/2)`** → **`🚨 CONFIRM PROD MERGE & DEPLOY`** for `main` / `ENABLE_SSM_DEPLOY=true`).
     - **`❌ Cancel (Add Reason)`** (sends a `ForceReply` prompt with a 5-minute window and `≤ 500` char limit, while keeping **`🚫 Cancel Without Reason`** available).
     - **`🚫 Cancel Immediately`** (cancels merge and rolls back localhost immediately).
   - When the build completes (whether approved/cancelled via Telegram or the Jenkins Web UI), open approval buttons (including **`🌐 Open HTTPS Preview`**) are removed, the ephemeral tunnel is torn down, and you receive a clear final verdict card (`✅ BUILD SUCCESS & MERGED`, `🚫 MERGE CANCELLED (ABORTED)`, or `❌ BUILD FAILED`).

---

## Stage 4 Cloudflare HTTPS Preview Tunnel (Optional Mobile Review)

During `pr-preview` deployments (`LOCAL_PREVIEW_MODE=pr-preview`), `ci/local-preview-daemon.mjs` can expose the isolated Stage 4 localhost preview over an ephemeral Cloudflare Quick Tunnel (`https://<ephemeral>.trycloudflare.com`) so you can review PRs from your phone directly from the Telegram approval card — while failing closed and keeping `http://localhost:5173` healthy if unconfigured or unavailable.

### Prerequisites & Configuration

1. Install `cloudflared` on the macOS host:

   ```bash
   brew install cloudflared
   ```

   The daemon resolves `cloudflared` automatically under minimal macOS `launchd` environments (`CLOUDFLARED_BIN` override → `PATH` → `/opt/homebrew/bin/cloudflared` → `/usr/local/bin/cloudflared`).

2. Configure a strong `scrypt$` passphrase hash in the daemon environment or primary repository `.env` (using the exact `scrypt$N=<N>,r=<r>,p=<p>$<base64url-salt>$<base64url-hash>` format produced by `packages/backend/src/lockscreen.ts`, with `16384 <= N <= 65536`, `r >= 8`, `p >= 1`):
   - `CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH` (preferred dedicated hash for Stage 4 preview tunnels), or
   - `CKA_LOCKSCREEN_PASSPHRASE_HASH` (automatic fallback when `CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH` is unset).

3. Optional tuning environment variables:
   - `CLOUDFLARE_PREVIEW_TUNNEL_ENABLED`: defaults to enabled (`true`) for `pr-preview`. Set `CLOUDFLARE_PREVIEW_TUNNEL_ENABLED=false` to disable the tunnel and serve `http://localhost:5173` only.
   - `PREVIEW_TUNNEL_PROXY_PORT`: loopback proxy port (default `15177`, bound strictly to `127.0.0.1`).
   - `CLOUDFLARED_BIN`: explicit path to the `cloudflared` binary.

### Security Controls (`CTG-EDGE-01` – `CTG-EDGE-06`)

The tunnel is never exposed directly to Vite (`:5173`) or the backend (`:5174`). All traffic enters `127.0.0.1:15177` first:

- **`CTG-EDGE-01` (URL Canonicalization & Vite Attack-Surface Hard-Blocks):** Every HTTP request and WebSocket upgrade undergoes strict single-decode canonicalization (rejecting NUL/`%00`, backslashes/`%5c`, encoded slashes/`%2f`, dot-segments `.`/`..`/`%2e`, double-percent-encoding where decoded paths contain `%`, unsafe query strings with `#`/whitespace/control chars, and malformed `%` encodings with `400`) and serializes upstream paths with `encodeURI()`. Static `/robots.txt` returns `Disallow: /`. Vite `/@vite/env`, `/@id/*@fs*`, hidden dotfiles (`/.env*`, `/.git*`, `/.cka*`, or any `.env*` segment), and all `/@fs/*` paths outside `realpathSync(<worktreeDir>/node_modules)` (including escaping symlinks) are hard-blocked with `404`, while legitimate hoisted module imports strictly inside `realpathSync(<worktreeDir>/node_modules)` (e.g. `@xterm/xterm`, `vite/dist/client/env.mjs`) remain reachable. WebSocket upgrades are restricted strictly to `/ws/terminal` and `vite-hmr` subprotocols are rejected.
- **`CTG-EDGE-02` (Async `scrypt` Unlock, Per-IP HMAC Lockout & 25-Failure Circuit Breaker):** `POST /__cka_tunnel_unlock` caps bodies at `4096` bytes, validates passphrases asynchronously via `crypto.scrypt` (never `scryptSync`, process-wide concurrency cap `<= 2`, constant-time dummy KDF parity for out-of-range passphrase lengths `1..256` bytes), keys per-IP lockouts by `HMAC-SHA256(ephemeralSecret, CF-Connecting-IP)` (never trusting `X-Forwarded-For`; `5` failures → `15m` `429` with `Retry-After`, map capped at `4096` entries), and triggers immediate full tunnel teardown after `25` cumulative failed attempts across all IPs while leaving `localhost:5173` running.
- **`CTG-EDGE-03` (Cookie, CSRF/Origin & Security Headers):** Successful unlock issues an ephemeral per-tunnel `__Host-cka_tunnel_gate` cookie (`Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=3900`, no `Domain`). Only `GET`/`HEAD` are treated as safe reads (cross-origin `Origin` headers rejected with `403`); unlock, `OPTIONS`, all mutating HTTP methods, and `/ws/terminal` upgrades require `Origin === activeTunnelOrigin` and `Sec-Fetch-Site !== cross-site` (`403`). Before forwarding upstream to `127.0.0.1:5173` / `127.0.0.1:5174`, `__Host-cka_tunnel_gate` is stripped from `Cookie` (preserving app cookies), `Host` is normalized, and `Origin`/`Referer` are rewritten to `http://127.0.0.1:5173`. Every response carries `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'` (strict `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'` on the unlock page), `Referrer-Policy: no-referrer`, and `X-Robots-Tag: noindex, nofollow`.
- **`CTG-EDGE-04` (Mandatory Container Sandbox & Worktree Secret Stripping):** When the tunnel is enabled for `pr-preview`, all `CKA_PREVIEW_TUNNEL_*`, `CKA_LOCKSCREEN_*` (including `CKA_LOCKSCREEN_ENABLED`, hash, and signing secret), `CKA_TERMINAL_ADMIN_*`, and `CKA_TERMINAL_SANDBOX_MODE` keys are stripped from both the preview worktree `.env` and child process environment, and `CKA_TERMINAL_SANDBOX_MODE=container` is enforced. If `packages/backend/src/terminalSandbox.ts` is absent on disk in the previewed commit, `/ws/terminal` fails closed with `403 Forbidden` before reaching `:5174`.
- **`CTG-EDGE-05` (Fail-Closed Startup, Scrubbed Process & Guaranteed Teardown):** Missing/weak hashes or missing/failing `cloudflared` fail closed with `[WARN: CLOUDFLARE_TUNNEL_SKIPPED]` or `[WARN: CLOUDFLARE_TUNNEL_UNAVAILABLE]` and zero public exposure while keeping `localhost:5173` healthy. `cloudflared` is spawned with `shell: false`, `--no-autoupdate`, `--metrics 127.0.0.1:0`, and a minimal allowlisted environment (`PATH`, `HOME`, `TMPDIR` only). All open HTTP/WS sockets are destroyed, ephemeral keys/sessions are wiped, and `cloudflared` is terminated (`SIGTERM` → `SIGKILL`) automatically on `post-merge`, `rollback-development`, a new `deploy-preview`, the `65m` max-TTL watchdog, the `25`-failure circuit breaker, or daemon `SIGINT`/`SIGTERM`.
- **`CTG-EDGE-06` (Zero-Secret Telemetry & Logs):** Daemon and bridge logs never emit passphrases, `scrypt$` hashes, `__Host-cka_tunnel_gate` cookie values, `Cookie`/`Set-Cookie` headers, or raw `CF-Connecting-IP` addresses. The Telegram bridge queries `http://127.0.0.1:15175/healthz` (`redirect: "error"`, `<= 2000ms` timeout, non-fatal fallback) and only renders the HTTPS link/button when `activeMode === "pr-preview"`, `activeSha === headSha`, and `tunnelUrl` matches `/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/`.

---

## Operations, Token Rotation & Troubleshooting

### Check LaunchAgent Status & Logs

```bash
launchctl print "gui/$(id -u)/com.cka-simulator.telegram-jenkins-bridge"
tail -n 100 ~/.orca/cka-telegram-bridge/logs/bridge.stdout.log
tail -n 100 ~/.orca/cka-telegram-bridge/logs/bridge.stderr.log
```

### Restart or Stop the Bridge Daemon

```bash
# Restart
launchctl kickstart -k "gui/$(id -u)/com.cka-simulator.telegram-jenkins-bridge"

# Stop & unload
launchctl bootout "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.cka-simulator.telegram-jenkins-bridge.plist"
```

### Rotate Secrets

- **Rotate Telegram Bot Token or Jenkins API Token:** Revoke/regenerate the token in `@BotFather` (`/revoke`) or Jenkins Security, then re-run `./ci/setup-telegram-jenkins.sh`.
- **Rotate Hook Token or Callback Signing Secret:** Remove `~/.orca/cka-telegram-bridge/hook.token` and/or `~/.orca/cka-telegram-bridge/callback.secret`, then re-run `./ci/setup-telegram-jenkins.sh` to generate fresh 64-hex CSPRNG secrets, update Jenkins credential `telegram-bridge-hook-token`, and restart the LaunchAgent.

### Common Troubleshooting

| Symptom | Cause & Fix |
|---|---|
| `/healthz` returns `503` with `jenkinsReachable: false` | Local Jenkins (`127.0.0.1:8080`) is stopped or `interactive-ci` REST API is disabled. Start Jenkins and re-run `./ci/setup-telegram-jenkins.sh`. |
| `/healthz` returns `503` with `consecutiveFailures > 3` | Outbound internet/Telegram connectivity is interrupted. The poller backs off automatically (`1s` → `30s` + jitter, honoring `429 retry_after`) and recovers once reachable. |
| Approval card says buttons are unavailable | Ensure Jenkins `interactive-ci v11` plugin has `Features.restApi = true` (`curl -fsS -u admin:<token> http://127.0.0.1:8080/interactive-input/api/v1/health`). |
| Jenkins logs `Skipping Telegram notification: credential 'telegram-bridge-hook-token' not found` | Re-run `./ci/setup-telegram-jenkins.sh` to provision the masked Jenkins Global Secret Text credential. Set `REQUIRE_TELEGRAM_BRIDGE=true` only if you want builds to fail closed when Telegram is unavailable. |
