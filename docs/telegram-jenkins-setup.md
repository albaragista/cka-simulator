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
   - At Stage 5 (`Owner Preview Approval Gate`), you receive `🟡 APPROVAL REQUIRED · Jenkins #N` with inline buttons:
     - **`✅ Approve & Merge`** (or **`⚠️ Approve PROD Merge (Step 1/2)`** → **`🚨 CONFIRM PROD MERGE & DEPLOY`** for `main` / `ENABLE_SSM_DEPLOY=true`).
     - **`❌ Cancel (Add Reason)`** (sends a `ForceReply` prompt with a 5-minute window and `≤ 500` char limit, while keeping **`🚫 Cancel Without Reason`** available).
     - **`🚫 Cancel Immediately`** (cancels merge and rolls back localhost immediately).
   - When the build completes (whether approved/cancelled via Telegram or the Jenkins Web UI), open approval buttons are locked and you receive a clear final verdict card (`✅ BUILD SUCCESS & MERGED`, `🚫 MERGE CANCELLED (ABORTED)`, or `❌ BUILD FAILED`).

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
