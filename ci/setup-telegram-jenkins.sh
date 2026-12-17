#!/usr/bin/env bash
set -euo pipefail

umask 077

usage() {
  cat <<'EOF'
Usage: ./ci/setup-telegram-jenkins.sh

Interactive setup for the CKA Simulator Jenkins (/job/sample) <-> Telegram Bot bridge.
Secrets are read strictly from hidden TTY prompts (CLI secret flags are forbidden).

Optional non-secret environment overrides:
  PRIMARY_REPO_DIR       Repo directory containing ci/telegram-jenkins-bridge.mjs
  BRIDGE_ROOT_DIR        Secret & state directory (default: $HOME/.orca/cka-telegram-bridge)
  JENKINS_BASE_URL       Loopback Jenkins URL (default: http://127.0.0.1:8080)
  JENKINS_APPROVAL_USER  Jenkins owner username (default: admin)
EOF
}

# Refuse CLI secret flags or unexpected positional arguments so secrets never land in argv / shell history.
if [[ $# -gt 0 ]]; then
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Refusing CLI flags/arguments ('$1'). Secrets must never be passed on the command line." >&2
      echo "Run './ci/setup-telegram-jenkins.sh' interactively with no arguments." >&2
      exit 2
      ;;
  esac
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: This LaunchAgent setup script is for macOS (Darwin) only." >&2
  exit 1
fi

if [[ ! -t 0 ]]; then
  echo "Error: Interactive TTY stdin is required to prompt for secrets safely." >&2
  exit 1
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "Error: node (Node.js 22+) binary not found in PATH." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
LABEL="com.cka-simulator.telegram-jenkins-bridge"
PRIMARY_REPO_DIR="${PRIMARY_REPO_DIR:-$REPO_ROOT}"
BRIDGE_ROOT_DIR="${BRIDGE_ROOT_DIR:-$HOME/.orca/cka-telegram-bridge}"
LOGS_DIR="$BRIDGE_ROOT_DIR/logs"
LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"
PLIST_PATH="$LAUNCH_AGENTS_DIR/$LABEL.plist"
DAEMON_SCRIPT="$PRIMARY_REPO_DIR/ci/telegram-jenkins-bridge.mjs"
JENKINS_BASE_URL="${JENKINS_BASE_URL:-http://127.0.0.1:8080}"
JENKINS_BASE_URL="${JENKINS_BASE_URL%/}"
JENKINS_APPROVAL_USER="${JENKINS_APPROVAL_USER:-admin}"

if [[ ! -f "$DAEMON_SCRIPT" ]]; then
  DAEMON_SCRIPT="$SCRIPT_DIR/telegram-jenkins-bridge.mjs"
fi
if [[ ! -f "$DAEMON_SCRIPT" ]]; then
  echo "Error: ci/telegram-jenkins-bridge.mjs not found." >&2
  exit 1
fi

# Validate JENKINS_BASE_URL is strictly loopback.
export JENKINS_BASE_URL
JENKINS_BASE_URL="$JENKINS_BASE_URL" "$NODE_BIN" -e '
  const raw = process.env.JENKINS_BASE_URL || "";
  const u = new URL(raw);
  const okHosts = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password || u.search || u.hash || !okHosts.has(u.hostname.toLowerCase())) {
    console.error("Error: JENKINS_BASE_URL must be a loopback http(s) URL without credentials, query, or fragment.");
    process.exit(1);
  }
'

BOT_TOKEN_FILE="$BRIDGE_ROOT_DIR/bot.token"
JENKINS_TOKEN_FILE="$BRIDGE_ROOT_DIR/jenkins.token"
HOOK_TOKEN_FILE="$BRIDGE_ROOT_DIR/hook.token"
CALLBACK_SECRET_FILE="$BRIDGE_ROOT_DIR/callback.secret"
CONFIG_ENV_FILE="$BRIDGE_ROOT_DIR/config.env"

echo "=== CKA Simulator Jenkins (/job/sample) <-> Telegram Bot Setup ==="
echo "Local Jenkins URL : $JENKINS_BASE_URL"
echo "Bridge State Dir  : $BRIDGE_ROOT_DIR"
echo ""

# 1. Hidden TTY prompts (zero secret output)
read -r -p "Jenkins owner username [${JENKINS_APPROVAL_USER}]: " INPUT_JENKINS_USER
if [[ -n "$INPUT_JENKINS_USER" ]]; then
  JENKINS_APPROVAL_USER="$INPUT_JENKINS_USER"
fi

if [[ "$JENKINS_APPROVAL_USER" =~ [[:space:]:] ]]; then
  echo "Error: Jenkins username must not contain whitespace or colons." >&2
  exit 1
fi

read -r -s -p "Telegram Bot Token (from @BotFather, input hidden): " TELEGRAM_BOT_TOKEN
echo ""
if [[ ! "$TELEGRAM_BOT_TOKEN" =~ ^[0-9]{6,15}:[A-Za-z0-9_-]{30,60}$ ]]; then
  echo "Error: Invalid Telegram Bot Token format." >&2
  exit 1
fi

read -r -s -p "Jenkins API Token for '${JENKINS_APPROVAL_USER}' (input hidden): " JENKINS_APPROVAL_API_TOKEN
echo ""
if [[ "${#JENKINS_APPROVAL_API_TOKEN}" -lt 16 ]] || [[ "$JENKINS_APPROVAL_API_TOKEN" =~ [[:space:]] ]]; then
  echo "Error: Jenkins API Token must be at least 16 non-whitespace characters." >&2
  exit 1
fi

export TELEGRAM_BOT_TOKEN
export JENKINS_APPROVAL_API_TOKEN
export JENKINS_BASE_URL
export JENKINS_APPROVAL_USER

cleanup_secrets() {
  unset TELEGRAM_BOT_TOKEN JENKINS_APPROVAL_API_TOKEN HOOK_TOKEN_VAL CALLBACK_SECRET_VAL || true
}
trap cleanup_secrets EXIT

# 2. Verify bot via getMe + deleteWebhook(drop_pending_updates=false)
echo ""
echo "Verifying Telegram bot credentials (getMe & deleteWebhook)..."
BOT_USERNAME="$("$NODE_BIN" --input-type=module -e '
  const token = process.env.TELEGRAM_BOT_TOKEN || "";
  const scrub = (raw) => {
    let out = String(raw ?? "").replace(/(?:\bbot|\b)([0-9]{6,15}:[A-Za-z0-9_-]{30,60})(?![A-Za-z0-9_-])/g, "[REDACTED_TELEGRAM_TOKEN]");
    for (const s of [token, process.env.JENKINS_APPROVAL_API_TOKEN, process.env.HOOK_TOKEN_VAL, process.env.CALLBACK_SECRET_VAL]) {
      if (typeof s === "string" && s.length > 0) out = out.split(s).join("[REDACTED]");
    }
    return out.replace(/[\r\n]+/g, " ");
  };
  (async () => {
    const call = async (method, body) => {
      const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body || {}),
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        throw new Error(`Telegram ${method} failed (HTTP ${res.status}): ${json?.description || "unknown error"}`);
      }
      return json.result;
    };
    const me = await call("getMe", {});
    await call("deleteWebhook", { drop_pending_updates: false });
    process.stdout.write(String(me.username || ""));
  })().catch((err) => {
    const detail = err?.cause?.message ? `${err?.message || err} (${err.cause.message})` : (err?.message || String(err));
    process.stderr.write(`Error: ${scrub(detail)}\n`);
    process.exit(1);
  });
')"
if [[ -z "$BOT_USERNAME" ]]; then
  echo "Error: Could not verify Telegram bot username." >&2
  exit 1
fi
echo "Verified bot: @${BOT_USERNAME} (webhook cleared with drop_pending_updates=false)."

# 3. Discover Private 1:1 DM owner ID via getUpdates
DISCOVERED_LINE=""
while [[ -z "$DISCOVERED_LINE" ]]; do
  DISCOVERED_LINE="$("$NODE_BIN" --input-type=module -e '
    const token = process.env.TELEGRAM_BOT_TOKEN || "";
    const scrub = (raw) => {
      let out = String(raw ?? "").replace(/(?:\bbot|\b)([0-9]{6,15}:[A-Za-z0-9_-]{30,60})(?![A-Za-z0-9_-])/g, "[REDACTED_TELEGRAM_TOKEN]");
      for (const s of [token, process.env.JENKINS_APPROVAL_API_TOKEN, process.env.HOOK_TOKEN_VAL, process.env.CALLBACK_SECRET_VAL]) {
        if (typeof s === "string" && s.length > 0) out = out.split(s).join("[REDACTED]");
      }
      return out.replace(/[\r\n]+/g, " ");
    };
    (async () => {
      const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ timeout: 2, allowed_updates: ["message", "callback_query"] }),
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        throw new Error(`Telegram getUpdates failed (HTTP ${res.status}): ${json?.description || "unknown error"}`);
      }
      const updates = Array.isArray(json.result) ? [...json.result].reverse() : [];
      for (const u of updates) {
        const msg = u.message || u.callback_query?.message;
        const from = u.message?.from || u.callback_query?.from;
        const chat = msg?.chat;
        if (chat?.type === "private" && from && !from.is_bot && String(chat.id) === String(from.id)) {
          const id = String(chat.id);
          if (/^[1-9][0-9]{0,19}$/.test(id)) {
            const displayName = [from.first_name, from.last_name].filter(Boolean).join(" ").replace(/[\r\n\t|]+/g, " ").trim() || "(no display name)";
            const username = from.username ? `@${from.username.replace(/[\r\n\t|]+/g, "")}` : "(no username)";
            process.stdout.write(`${id}|${displayName}|${username}`);
            process.exit(0);
          }
        }
      }
    })().catch((err) => {
      const detail = err?.cause?.message ? `${err?.message || err} (${err.cause.message})` : (err?.message || String(err));
      process.stderr.write(`Error: ${scrub(detail)}\n`);
      process.exit(1);
    });
  ')"

  if [[ -z "$DISCOVERED_LINE" ]]; then
    echo ""
    echo "No private 1:1 DM found yet for @${BOT_USERNAME}."
    echo "Please open Telegram, start a 1:1 chat with @${BOT_USERNAME}, tap Start (/start), then press Enter to retry."
    read -r -p "Press Enter once you have sent /start to @${BOT_USERNAME} (or Ctrl+C to abort): " _
  fi
done

IFS='|' read -r DISCOVERED_ID DISCOVERED_NAME DISCOVERED_USERNAME <<< "$DISCOVERED_LINE"

if [[ ! "$DISCOVERED_ID" =~ ^[1-9][0-9]{0,19}$ ]]; then
  echo "Error: Discovered Telegram ID is not a valid positive numeric private user ID." >&2
  exit 1
fi

echo ""
echo "Discovered Telegram Private 1:1 DM owner:"
echo "  Display Name : ${DISCOVERED_NAME}"
echo "  Username     : ${DISCOVERED_USERNAME}"
echo "  Numeric ID   : ${DISCOVERED_ID}"
read -r -p "Confirm binding Private 1:1 DM to this Telegram user ID? [y/N] " CONFIRM_DM
if [[ "$CONFIRM_DM" != "y" && "$CONFIRM_DM" != "Y" ]]; then
  echo "Aborted by user." >&2
  exit 1
fi

TELEGRAM_CHAT_ID="$DISCOVERED_ID"
TELEGRAM_ALLOWED_USER_ID="$DISCOVERED_ID"

# 4. Write 0700 directory & 0600 secret files
mkdir -p "$BRIDGE_ROOT_DIR" "$LOGS_DIR" "$LAUNCH_AGENTS_DIR"
chmod 700 "$BRIDGE_ROOT_DIR" "$LOGS_DIR"

generate_hex32() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  else
    "$NODE_BIN" -e 'const c = require("node:crypto"); process.stdout.write(c.randomBytes(32).toString("hex") + "\n");'
  fi
}

(
  umask 077
  printf '%s\n' "$TELEGRAM_BOT_TOKEN" > "$BOT_TOKEN_FILE"
  printf '%s\n' "$JENKINS_APPROVAL_API_TOKEN" > "$JENKINS_TOKEN_FILE"
  if [[ ! -s "$HOOK_TOKEN_FILE" ]]; then
    generate_hex32 > "$HOOK_TOKEN_FILE"
  fi
  if [[ ! -s "$CALLBACK_SECRET_FILE" ]]; then
    generate_hex32 > "$CALLBACK_SECRET_FILE"
  fi
  cat > "$CONFIG_ENV_FILE" <<EOF
TELEGRAM_BRIDGE_HOST=127.0.0.1
TELEGRAM_BRIDGE_PORT=15176
TELEGRAM_CHAT_ID=${TELEGRAM_CHAT_ID}
TELEGRAM_ALLOWED_USER_ID=${TELEGRAM_ALLOWED_USER_ID}
JENKINS_BASE_URL=${JENKINS_BASE_URL}
JENKINS_APPROVAL_USER=${JENKINS_APPROVAL_USER}
EOF
)
chmod 600 "$BOT_TOKEN_FILE" "$JENKINS_TOKEN_FILE" "$HOOK_TOKEN_FILE" "$CALLBACK_SECRET_FILE" "$CONFIG_ENV_FILE"

HOOK_TOKEN_VAL="$(tr -d '\r\n' < "$HOOK_TOKEN_FILE")"
CALLBACK_SECRET_VAL="$(tr -d '\r\n' < "$CALLBACK_SECRET_FILE")"
export HOOK_TOKEN_VAL
export CALLBACK_SECRET_VAL

# Ensure pairwise distinct secrets before wiring Jenkins / LaunchAgent
"$NODE_BIN" --input-type=module -e '
  const set = new Set([
    process.env.TELEGRAM_BOT_TOKEN,
    process.env.JENKINS_APPROVAL_API_TOKEN,
    process.env.HOOK_TOKEN_VAL,
    process.env.CALLBACK_SECRET_VAL,
  ]);
  if (set.size !== 4) {
    console.error("Error: Bridge secrets must be pairwise distinct.");
    process.exit(1);
  }
'

echo "Stored 0600 secrets and config under ${BRIDGE_ROOT_DIR}."

# 5. Configure local Jenkins (interactive-ci REST API + masked Secret Text credential)
echo ""
echo "Configuring local Jenkins at ${JENKINS_BASE_URL}..."
"$NODE_BIN" --input-type=module -e '
  const baseUrl = process.env.JENKINS_BASE_URL || "";
  const user = process.env.JENKINS_APPROVAL_USER || "";
  const apiToken = process.env.JENKINS_APPROVAL_API_TOKEN || "";
  const hookToken = process.env.HOOK_TOKEN_VAL || "";
  const signingSecret = process.env.CALLBACK_SECRET_VAL || "";
  const botToken = process.env.TELEGRAM_BOT_TOKEN || "";
  const basicB64 = Buffer.from(`${user}:${apiToken}`, "utf8").toString("base64");
  const authHeader = `Basic ${basicB64}`;
  const hookB64 = Buffer.from(hookToken, "utf8").toString("base64");
  const scrub = (raw) => {
    let out = String(raw ?? "").replace(/(?:\bbot|\b)([0-9]{6,15}:[A-Za-z0-9_-]{30,60})(?![A-Za-z0-9_-])/g, "[REDACTED_TELEGRAM_TOKEN]");
    for (const s of [botToken, apiToken, hookToken, signingSecret, basicB64, hookB64]) {
      if (typeof s === "string" && s.length > 0) out = out.split(s).join("[REDACTED]");
    }
    return out.replace(/[\r\n]+/g, " ");
  };

  (async () => {
    async function fetchCrumb() {
      const res = await fetch(`${baseUrl}/crumbIssuer/api/json`, {
        headers: { Authorization: authHeader, Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      if (res.status === 404) return {};
      if (!res.ok) throw new Error(`Jenkins /crumbIssuer/api/json failed (HTTP ${res.status})`);
      const json = await res.json();
      const headers = {};
      if (json.crumbRequestField && json.crumb) headers[json.crumbRequestField] = json.crumb;
      const setCookie = res.headers.get("set-cookie");
      if (setCookie) {
        headers.Cookie = setCookie.split(/,(?=\s*[A-Za-z0-9_-]+=)/).map((p) => p.split(";")[0].trim()).filter(Boolean).join("; ");
      }
      return headers;
    }

    async function runGroovy(script) {
      const crumbHeaders = await fetchCrumb();
      const body = new URLSearchParams({ script }).toString();
      const res = await fetch(`${baseUrl}/scriptText`, {
        method: "POST",
        headers: {
          Authorization: authHeader,
          "Content-Type": "application/x-www-form-urlencoded",
          ...crumbHeaders,
        },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`Jenkins /scriptText failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
      return text.trim();
    }

    async function checkInteractiveHealth() {
      try {
        const res = await fetch(`${baseUrl}/interactive-input/api/v1/health`, {
          headers: { Authorization: authHeader, Accept: "application/json" },
          redirect: "error",
          signal: AbortSignal.timeout(5000),
        });
        return res.ok;
      } catch {
        return false;
      }
    }

    let healthy = await checkInteractiveHealth();
    if (!healthy) {
      console.log("Enabling InteractiveInputGlobalConfig Features.restApi = true...");
      const enableScript = [
        "import jenkins.model.GlobalConfiguration",
        "def cfg = GlobalConfiguration.all().find { it.class.simpleName == \x27InteractiveInputGlobalConfig\x27 }",
        "if (cfg == null) { throw new IllegalStateException(\x27InteractiveInputGlobalConfig not found (is interactive-ci plugin installed?)\x27) }",
        "def features = cfg.metaClass.respondsTo(cfg, \x27getFeatures\x27) ? cfg.getFeatures() : cfg.features",
        "if (features == null) { throw new IllegalStateException(\x27InteractiveInputGlobalConfig.features is null\x27) }",
        "if (features.metaClass.respondsTo(features, \x27setRestApi\x27, Boolean.TYPE) || features.metaClass.respondsTo(features, \x27setRestApi\x27, Boolean)) { features.setRestApi(true) } else { features.restApi = true }",
        "cfg.save()",
        "println \x27REST_API_ENABLED\x27",
      ].join("\n");
      const out = await runGroovy(enableScript);
      if (!out.includes("REST_API_ENABLED")) {
        throw new Error(`Unexpected response enabling interactive-ci REST API: ${out.slice(0, 200)}`);
      }
      healthy = await checkInteractiveHealth();
    }
    if (!healthy) {
      throw new Error("Jenkins /interactive-input/api/v1/health still did not return HTTP 200 after enabling restApi.");
    }
    console.log("Verified Jenkins /interactive-input/api/v1/health -> HTTP 200.");

    const credScript = [
      "import com.cloudbees.plugins.credentials.CredentialsScope",
      "import com.cloudbees.plugins.credentials.SystemCredentialsProvider",
      "import com.cloudbees.plugins.credentials.domains.Domain",
      "import hudson.util.Secret",
      "import org.jenkinsci.plugins.plaincredentials.impl.StringCredentialsImpl",
      "def credId = \x27telegram-bridge-hook-token\x27",
      `def rawSecret = new String(java.util.Base64.decoder.decode(\x27${hookB64}\x27), \x27UTF-8\x27)`,
      "def store = SystemCredentialsProvider.getInstance().getStore()",
      "def domain = Domain.global()",
      "def newCred = new StringCredentialsImpl(CredentialsScope.GLOBAL, credId, \x27CKA Simulator loopback Telegram-Jenkins bridge hook token\x27, Secret.fromString(rawSecret))",
      "def existing = store.getCredentials(domain).find { it.id == credId }",
      "if (existing != null) { store.updateCredentials(domain, existing, newCred); println \x27CREDENTIAL_UPDATED\x27 } else { store.addCredentials(domain, newCred); println \x27CREDENTIAL_CREATED\x27 }",
    ].join("\n");
    const credOut = await runGroovy(credScript);
    if (!credOut.includes("CREDENTIAL_CREATED") && !credOut.includes("CREDENTIAL_UPDATED")) {
      throw new Error(`Unexpected response configuring Jenkins credential: ${credOut.slice(0, 200)}`);
    }
    console.log(`Configured Jenkins Secret Text credential \x27telegram-bridge-hook-token\x27 (${credOut.includes("UPDATED") ? "updated" : "created"}).`);
  })().catch((err) => {
    const detail = err?.cause?.message ? `${err?.message || err} (${err.cause.message})` : (err?.message || String(err));
    process.stderr.write(`Error: ${scrub(detail)}\n`);
    process.exit(1);
  });
'

# 6. Install and start macOS LaunchAgent (zero raw secrets in plist)
xml_escape() {
  local s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  s="${s//\"/&quot;}"
  s="${s//\'/&apos;}"
  printf '%s' "$s"
}

NODE_BIN_ESC="$(xml_escape "$NODE_BIN")"
DAEMON_SCRIPT_ESC="$(xml_escape "$DAEMON_SCRIPT")"
BRIDGE_ROOT_ESC="$(xml_escape "$BRIDGE_ROOT_DIR")"
BOT_TOKEN_FILE_ESC="$(xml_escape "$BOT_TOKEN_FILE")"
JENKINS_TOKEN_FILE_ESC="$(xml_escape "$JENKINS_TOKEN_FILE")"
HOOK_TOKEN_FILE_ESC="$(xml_escape "$HOOK_TOKEN_FILE")"
CALLBACK_SECRET_FILE_ESC="$(xml_escape "$CALLBACK_SECRET_FILE")"
STDOUT_LOG_ESC="$(xml_escape "$LOGS_DIR/bridge.stdout.log")"
STDERR_LOG_ESC="$(xml_escape "$LOGS_DIR/bridge.stderr.log")"
NODE_DIR="$(dirname "$NODE_BIN")"
LAUNCH_PATH_ESC="$(xml_escape "$NODE_DIR:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")"

(
  umask 077
  cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN_ESC}</string>
    <string>${DAEMON_SCRIPT_ESC}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>TELEGRAM_BRIDGE_HOST</key>
    <string>127.0.0.1</string>
    <key>TELEGRAM_BRIDGE_PORT</key>
    <string>15176</string>
    <key>TELEGRAM_BRIDGE_HOME</key>
    <string>${BRIDGE_ROOT_ESC}</string>
    <key>TELEGRAM_BOT_TOKEN_FILE</key>
    <string>${BOT_TOKEN_FILE_ESC}</string>
    <key>JENKINS_APPROVAL_API_TOKEN_FILE</key>
    <string>${JENKINS_TOKEN_FILE_ESC}</string>
    <key>TELEGRAM_BRIDGE_HOOK_TOKEN_FILE</key>
    <string>${HOOK_TOKEN_FILE_ESC}</string>
    <key>TELEGRAM_CALLBACK_SIGNING_SECRET_FILE</key>
    <string>${CALLBACK_SECRET_FILE_ESC}</string>
    <key>PATH</key>
    <string>${LAUNCH_PATH_ESC}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${STDOUT_LOG_ESC}</string>
  <key>StandardErrorPath</key>
  <string>${STDERR_LOG_ESC}</string>
</dict>
</plist>
EOF
)
chmod 600 "$PLIST_PATH"

USER_UID="$(id -u)"
launchctl bootout "gui/$USER_UID" "$PLIST_PATH" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$USER_UID" "$PLIST_PATH"
launchctl kickstart -k "gui/$USER_UID/$LABEL" >/dev/null 2>&1 || true

# 7. Verify bridge /healthz -> HTTP 200
echo ""
echo "Waiting for bridge health check at http://127.0.0.1:15176/healthz..."
HEALTH_OK="false"
for _ in $(seq 1 20); do
  if curl -fsS http://127.0.0.1:15176/healthz >/dev/null 2>&1; then
    HEALTH_OK="true"
    break
  fi
  sleep 0.5
done

if [[ "$HEALTH_OK" != "true" ]]; then
  echo "Error: Bridge did not become healthy at http://127.0.0.1:15176/healthz." >&2
  echo "Inspect logs: tail -n 50 '$LOGS_DIR/bridge.stderr.log'" >&2
  exit 1
fi

curl -fsS http://127.0.0.1:15176/healthz
echo ""

# 8. Send live HTML welcome/test card to Private 1:1 DM
TELEGRAM_CHAT_ID="$TELEGRAM_CHAT_ID" JENKINS_BASE_URL="$JENKINS_BASE_URL" "$NODE_BIN" --input-type=module -e '
  const token = process.env.TELEGRAM_BOT_TOKEN || "";
  const chatId = process.env.TELEGRAM_CHAT_ID || "";
  const jenkinsUrl = process.env.JENKINS_BASE_URL || "";
  const scrub = (raw) => {
    let out = String(raw ?? "").replace(/(?:\bbot|\b)([0-9]{6,15}:[A-Za-z0-9_-]{30,60})(?![A-Za-z0-9_-])/g, "[REDACTED_TELEGRAM_TOKEN]");
    for (const s of [token, process.env.JENKINS_APPROVAL_API_TOKEN, process.env.HOOK_TOKEN_VAL, process.env.CALLBACK_SECRET_VAL]) {
      if (typeof s === "string" && s.length > 0) out = out.split(s).join("[REDACTED]");
    }
    return out.replace(/[\r\n]+/g, " ");
  };
  (async () => {
    const text = [
      "🤖 <b>CKA Simulator Telegram–Jenkins Bridge Connected</b>",
      "",
      "<b>Scoped Job:</b> <code>/job/sample</code>",
      `<b>Local Jenkins:</b> <code>${jenkinsUrl}</code>`,
      "<b>Bridge Health:</b> <code>http://127.0.0.1:15176/healthz</code>",
      "<b>Security Mode:</b> Private 1:1 DM lock · HMAC-SHA256 single-use buttons · 2-tap PROD guard",
    ].join("\n");
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
      }),
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    const json = await res.json();
    if (!res.ok || !json.ok) {
      throw new Error(`Failed to send welcome card (HTTP ${res.status}): ${json?.description || "unknown"}`);
    }
  })().catch((err) => {
    const detail = err?.cause?.message ? `${err?.message || err} (${err.cause.message})` : (err?.message || String(err));
    process.stderr.write(`Error: ${scrub(detail)}\n`);
    process.exit(1);
  });
'

echo ""
echo "Setup complete! LaunchAgent '${LABEL}' is running on 127.0.0.1:15176 and a welcome card was sent to your Telegram 1:1 DM."
