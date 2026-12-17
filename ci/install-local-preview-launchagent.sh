#!/usr/bin/env bash
set -euo pipefail

LABEL="com.cka-simulator.local-preview"
PRIMARY_REPO_DIR="${PRIMARY_REPO_DIR:-/Users/abay/Documents/dotwarp/cka-simulator}"
PREVIEW_ROOT_DIR="${PREVIEW_ROOT_DIR:-$HOME/.orca/cka-local-preview}"
TOKEN_FILE="$PREVIEW_ROOT_DIR/hook.token"
LOGS_DIR="$PREVIEW_ROOT_DIR/logs"
LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"
PLIST_PATH="$LAUNCH_AGENTS_DIR/$LABEL.plist"
DAEMON_SCRIPT="$PRIMARY_REPO_DIR/ci/local-preview-daemon.mjs"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This LaunchAgent installer is for macOS (Darwin) only." >&2
  exit 1
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "Error: node binary not found in PATH." >&2
  exit 1
fi

if [[ ! -f "$DAEMON_SCRIPT" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  DAEMON_SCRIPT="$SCRIPT_DIR/local-preview-daemon.mjs"
fi

if [[ ! -f "$DAEMON_SCRIPT" ]]; then
  echo "Error: local-preview-daemon.mjs not found." >&2
  exit 1
fi

mkdir -p "$PREVIEW_ROOT_DIR" "$LOGS_DIR" "$LAUNCH_AGENTS_DIR"
chmod 700 "$PREVIEW_ROOT_DIR" "$LOGS_DIR"

if [[ ! -s "$TOKEN_FILE" ]]; then
  (
    umask 077
    if command -v openssl >/dev/null 2>&1; then
      openssl rand -hex 32 > "$TOKEN_FILE"
    else
      "$NODE_BIN" -e 'const c = require("node:crypto"); process.stdout.write(c.randomBytes(32).toString("hex") + "\n");' > "$TOKEN_FILE"
    fi
  )
  chmod 600 "$TOKEN_FILE"
  echo "Generated new 64-hex CSPRNG hook token at $TOKEN_FILE (mode 0600)."
else
  chmod 600 "$TOKEN_FILE"
  echo "Reusing existing hook token at $TOKEN_FILE (mode 0600)."
fi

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
PRIMARY_REPO_ESC="$(xml_escape "$PRIMARY_REPO_DIR")"
PREVIEW_ROOT_ESC="$(xml_escape "$PREVIEW_ROOT_DIR")"
TOKEN_FILE_ESC="$(xml_escape "$TOKEN_FILE")"
STDOUT_LOG_ESC="$(xml_escape "$LOGS_DIR/daemon.stdout.log")"
STDERR_LOG_ESC="$(xml_escape "$LOGS_DIR/daemon.stderr.log")"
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
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN_ESC</string>
    <string>$DAEMON_SCRIPT_ESC</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>LOCAL_PREVIEW_HOST</key>
    <string>127.0.0.1</string>
    <key>LOCAL_PREVIEW_PORT</key>
    <string>15175</string>
    <key>PRIMARY_REPO_DIR</key>
    <string>$PRIMARY_REPO_ESC</string>
    <key>PREVIEW_ROOT_DIR</key>
    <string>$PREVIEW_ROOT_ESC</string>
    <key>LOCAL_PREVIEW_HOOK_TOKEN_FILE</key>
    <string>$TOKEN_FILE_ESC</string>
    <key>PATH</key>
    <string>$LAUNCH_PATH_ESC</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$STDOUT_LOG_ESC</string>
  <key>StandardErrorPath</key>
  <string>$STDERR_LOG_ESC</string>
</dict>
</plist>
EOF
)
chmod 600 "$PLIST_PATH"

USER_UID="$(id -u)"
launchctl bootout "gui/$USER_UID" "$PLIST_PATH" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$USER_UID" "$PLIST_PATH"
launchctl kickstart -k "gui/$USER_UID/$LABEL" >/dev/null 2>&1 || true

echo "Installed and started LaunchAgent $LABEL ($PLIST_PATH) on 127.0.0.1:15175."
echo "Store the secret from $TOKEN_FILE into Jenkins Secret Text credential 'local-preview-hook-token'."
