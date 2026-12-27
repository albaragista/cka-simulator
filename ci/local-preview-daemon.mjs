#!/usr/bin/env node
import { execFile as execFileCallback, spawn as spawnChild } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_PREVIEW_TUNNEL_PROXY_PORT,
  TRYCLOUDFLARE_URL_PATTERN,
  TUNNEL_COOKIE_NAME,
  TUNNEL_MAX_TTL_MS,
  TUNNEL_SECURITY_HEADERS,
  UNLOCK_PAGE_CSP,
  buildCloudflaredArgs,
  buildScrubbedCloudflaredEnv,
  canonicalizeTunnelRequestTarget,
  createPreviewTunnelController,
  createPreviewTunnelProxy,
  extractTryCloudflareUrlFromOutput,
  isAllowedWorktreeNodeModulesFsPath,
  isBlockedTunnelPath,
  isCloudflareTunnelEnabled,
  parseScryptPassphraseHash,
  redactTunnelLogText,
  resolveCloudflaredBinary,
  resolveTunnelPassphraseHash,
  stripTunnelGateCookie,
  validateTryCloudflareUrl,
  verifyScryptPassphrase,
} from './preview-tunnel-proxy.mjs';

export {
  DEFAULT_PREVIEW_TUNNEL_PROXY_PORT,
  TRYCLOUDFLARE_URL_PATTERN,
  TUNNEL_COOKIE_NAME,
  TUNNEL_MAX_TTL_MS,
  TUNNEL_SECURITY_HEADERS,
  UNLOCK_PAGE_CSP,
  buildCloudflaredArgs,
  buildScrubbedCloudflaredEnv,
  canonicalizeTunnelRequestTarget,
  createPreviewTunnelController,
  createPreviewTunnelProxy,
  extractTryCloudflareUrlFromOutput,
  isAllowedWorktreeNodeModulesFsPath,
  isBlockedTunnelPath,
  isCloudflareTunnelEnabled,
  parseScryptPassphraseHash,
  redactTunnelLogText,
  resolveCloudflaredBinary,
  resolveTunnelPassphraseHash,
  stripTunnelGateCookie,
  validateTryCloudflareUrl,
  verifyScryptPassphrase,
};

export const DEFAULT_LISTEN_HOST = '127.0.0.1';
export const DEFAULT_LISTEN_PORT = 15175;
export const DEFAULT_PRIMARY_REPO_DIR = '/Users/abay/Documents/dotwarp/cka-simulator';
export const DEFAULT_READY_TIMEOUT_MS = 45_000;
export const DEFAULT_STOP_GRACE_MS = 5_000;
export const DEFAULT_HEALTH_POLL_MS = 500;
export const MAX_BODY_BYTES = 4096;
export const MAX_DB_BACKUPS = 5;
export const MAX_QUEUE_DEPTH = 8;
export const MIN_TOKEN_LENGTH = 32;

export const ALLOWED_LISTEN_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
export const VALID_MODES = new Set(['pr-preview', 'post-merge', 'rollback-development']);

const SHA_PATTERN = /^[0-9a-f]{40}$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const STRIPPED_PREVIEW_ENV_LINE_PATTERN =
  /^\s*(?:export\s+)?(?:CKA_DB_PATH|CKA_PUBLIC_MODE|CKA_PREVIEW_AUTH_BYPASS|CKA_ENVIRONMENT|CKA_PREVIEW_MOCK_RUNNER|CKA_PREVIEW_RUNNER_SIGNING_SECRET|CKA_PREVIEW_CALLBACK_SIGNING_SECRET|LOCAL_PREVIEW_HOOK_TOKEN[A-Za-z0-9_]*|CKA_PREVIEW_TUNNEL_[A-Za-z0-9_]*)\s*=/;
const STRIPPED_TUNNEL_SANDBOX_ENV_LINE_PATTERN =
  /^\s*(?:export\s+)?(?:CKA_LOCKSCREEN_[A-Za-z0-9_]*|CKA_TERMINAL_ADMIN_[A-Za-z0-9_]*|CKA_TERMINAL_SANDBOX_MODE)\s*=/;
const PREVIEW_TUNNEL_ENV_KEY_PATTERN = /^CKA_PREVIEW_TUNNEL_[A-Za-z0-9_]*$/;
const LOCKSCREEN_OR_TERMINAL_ADMIN_ENV_KEY_PATTERN = /^(?:CKA_LOCKSCREEN_[A-Za-z0-9_]*|CKA_TERMINAL_ADMIN_[A-Za-z0-9_]*)$/;

export function redactSecrets(text, secrets = []) {
  let result = redactTunnelLogText(text, secrets);
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      result = result.split(secret).join('[REDACTED]');
    }
  }
  return result;
}

export function validateListenHost(raw) {
  const host = (raw == null || raw === '') ? DEFAULT_LISTEN_HOST : String(raw).trim();
  if (!ALLOWED_LISTEN_HOSTS.has(host)) {
    throw new Error(
      `Refusing to bind non-loopback host '${host}'. Allowed hosts: 127.0.0.1, ::1, localhost.`
    );
  }
  return host;
}

export function validateListenPort(raw, { allowZero = false } = {}) {
  if (raw == null || raw === '') return DEFAULT_LISTEN_PORT;
  const str = String(raw).trim();
  if (!/^[0-9]+$/.test(str)) {
    throw new Error(`Invalid LOCAL_PREVIEW_PORT '${str}': expected an integer port.`);
  }
  const port = Number(str);
  const minPort = allowZero ? 0 : 1;
  if (!Number.isInteger(port) || port < minPort || port > 65535) {
    throw new Error(`Invalid LOCAL_PREVIEW_PORT '${str}': must be between ${minPort} and 65535.`);
  }
  return port;
}

export function validateHookToken(raw) {
  const token = typeof raw === 'string' ? raw.trim() : '';
  if (token.length < MIN_TOKEN_LENGTH || /[\r\n\s]/.test(token)) {
    throw new Error(
      `LOCAL_PREVIEW_HOOK_TOKEN is required and must be at least ${MIN_TOKEN_LENGTH} non-whitespace characters.`
    );
  }
  return token;
}

export function resolveHookToken(env = process.env, { fsModule = fs } = {}) {
  if (typeof env.LOCAL_PREVIEW_HOOK_TOKEN === 'string' && env.LOCAL_PREVIEW_HOOK_TOKEN.trim().length > 0) {
    return validateHookToken(env.LOCAL_PREVIEW_HOOK_TOKEN);
  }
  const tokenFile = typeof env.LOCAL_PREVIEW_HOOK_TOKEN_FILE === 'string'
    ? env.LOCAL_PREVIEW_HOOK_TOKEN_FILE.trim()
    : '';
  if (tokenFile) {
    if (!fsModule.existsSync(tokenFile)) {
      throw new Error(`LOCAL_PREVIEW_HOOK_TOKEN_FILE does not exist: ${tokenFile}`);
    }
    const raw = fsModule.readFileSync(tokenFile, 'utf8');
    return validateHookToken(raw);
  }
  return validateHookToken('');
}

export function verifyBearerToken(authHeader, expectedToken) {
  if (typeof authHeader !== 'string' || typeof expectedToken !== 'string' || expectedToken.length < MIN_TOKEN_LENGTH) {
    return false;
  }
  const match = /^Bearer\s+(\S+)$/.exec(authHeader.trim());
  if (!match) return false;
  const provided = match[1];
  const expectedDigest = crypto.createHash('sha256').update(expectedToken, 'utf8').digest();
  const providedDigest = crypto.createHash('sha256').update(provided, 'utf8').digest();
  return crypto.timingSafeEqual(expectedDigest, providedDigest);
}

export function validateDeployPayload(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Request body must be a JSON object.');
  }
  const keys = Object.keys(body);
  for (const key of keys) {
    if (key !== 'mode' && key !== 'sha') {
      throw new Error(`Unexpected field '${key}'. Only 'mode' and 'sha' are permitted.`);
    }
  }
  const mode = body.mode;
  if (typeof mode !== 'string' || CONTROL_CHAR_PATTERN.test(mode) || !VALID_MODES.has(mode)) {
    throw new Error("Invalid 'mode': must be one of 'pr-preview', 'post-merge', 'rollback-development'.");
  }
  const rawSha = body.sha;
  if (mode === 'pr-preview') {
    if (typeof rawSha !== 'string' || CONTROL_CHAR_PATTERN.test(rawSha) || !SHA_PATTERN.test(rawSha)) {
      throw new Error("Invalid 'sha': required 40-character lowercase hexadecimal SHA for 'pr-preview'.");
    }
    return { mode, sha: rawSha };
  }
  if (rawSha === undefined || rawSha === null || rawSha === '') {
    return { mode, sha: '' };
  }
  if (typeof rawSha !== 'string' || CONTROL_CHAR_PATTERN.test(rawSha) || !SHA_PATTERN.test(rawSha)) {
    throw new Error("Invalid 'sha': when provided, must be a 40-character lowercase hexadecimal SHA.");
  }
  return { mode, sha: rawSha };
}

function parsePositiveInt(raw, fallback, label) {
  if (raw == null || raw === '') return fallback;
  const str = String(raw).trim();
  if (!/^[1-9][0-9]*$/.test(str)) {
    throw new Error(`Invalid ${label}: must be a positive integer.`);
  }
  return Number(str);
}

export function defaultExecFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFileCallback(
      file,
      args,
      {
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
        ...options,
        shell: false,
      },
      (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout;
          error.stderr = stderr;
          reject(error);
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      }
    );
  });
}

function ensurePrivateDir(dirPath, fsModule = fs) {
  fsModule.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fsModule.chmodSync(dirPath, 0o700);
  } catch {
    // Best-effort permission tightening on non-POSIX or restricted filesystems.
  }
}

export function filterPreviewEnvContent(rawContent, { tunnelEnabled = false } = {}) {
  const raw = String(rawContent ?? '');
  const endsWithNewline = raw.endsWith('\n');
  const lines = raw === '' ? [] : raw.split(/\r?\n/);
  if (endsWithNewline && lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  const kept = lines.filter((line) => {
    if (STRIPPED_PREVIEW_ENV_LINE_PATTERN.test(line)) return false;
    if (tunnelEnabled && STRIPPED_TUNNEL_SANDBOX_ENV_LINE_PATTERN.test(line)) return false;
    return true;
  });
  if (tunnelEnabled) {
    kept.push('CKA_TERMINAL_SANDBOX_MODE=container');
  }
  if (kept.length === 0) return '';
  return `${kept.join('\n')}\n`;
}

export function syncPreviewEnvFile(
  primaryEnvPath,
  worktreeEnvPath,
  { mode = 0o600, fsModule = fs, tunnelEnabled = false } = {}
) {
  const primaryExists = fsModule.existsSync(primaryEnvPath);
  if (!primaryExists && !tunnelEnabled) {
    if (fsModule.existsSync(worktreeEnvPath)) {
      fsModule.unlinkSync(worktreeEnvPath);
    }
    return false;
  }
  const dir = path.dirname(worktreeEnvPath);
  fsModule.mkdirSync(dir, { recursive: true });
  const rawContent = primaryExists ? fsModule.readFileSync(primaryEnvPath, 'utf8') : '';
  const filteredContent = filterPreviewEnvContent(rawContent, { tunnelEnabled });
  const nonce = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `.${path.basename(worktreeEnvPath)}.tmp.${process.pid}.${nonce}`);
  try {
    fsModule.writeFileSync(tmpPath, filteredContent, { encoding: 'utf8', mode });
    fsModule.chmodSync(tmpPath, mode);
    fsModule.renameSync(tmpPath, worktreeEnvPath);
  } catch (error) {
    try {
      if (fsModule.existsSync(tmpPath)) fsModule.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure.
    }
    throw error;
  }
  return true;
}

export function snapshotSqliteAtomic(srcPath, destPath, { mode = 0o600, fsModule = fs, removeSidecars = false } = {}) {
  const dir = path.dirname(destPath);
  ensurePrivateDir(dir, fsModule);
  const nonce = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `.${path.basename(destPath)}.tmp.${process.pid}.${nonce}`);
  if (tmpPath.includes('\0') || CONTROL_CHAR_PATTERN.test(tmpPath)) {
    throw new Error('Refusing SQLite snapshot into destination path containing control characters.');
  }

  let db = null;
  try {
    db = new DatabaseSync(srcPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000;');
    db.prepare('VACUUM INTO ?').run(tmpPath);
  } catch (error) {
    try {
      if (fsModule.existsSync(tmpPath)) fsModule.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure.
    }
    throw error;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close failure.
      }
    }
  }

  try {
    fsModule.chmodSync(tmpPath, mode);
    if (removeSidecars) {
      for (const ext of ['-wal', '-shm']) {
        const sidecar = `${destPath}${ext}`;
        if (fsModule.existsSync(sidecar)) {
          fsModule.unlinkSync(sidecar);
        }
      }
    }
    fsModule.renameSync(tmpPath, destPath);
  } catch (error) {
    try {
      if (fsModule.existsSync(tmpPath)) fsModule.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure.
    }
    throw error;
  }
}

let backupSequence = 0;

export function backupPrimarySqliteDb({
  primaryRepoDir,
  dbBackupsDir,
  now = () => new Date(),
  maxBackups = MAX_DB_BACKUPS,
  fsModule = fs,
}) {
  const primaryDbPath = path.join(primaryRepoDir, '.cka', 'simulator.db');
  if (!fsModule.existsSync(primaryDbPath)) {
    return null;
  }
  ensurePrivateDir(dbBackupsDir, fsModule);
  const stamp = now().toISOString().replace(/[:.]/g, '-');
  backupSequence += 1;
  const seq = String(backupSequence).padStart(6, '0');
  const backupPath = path.join(dbBackupsDir, `simulator.db.${stamp}.${seq}.bak`);
  snapshotSqliteAtomic(primaryDbPath, backupPath, { mode: 0o600, fsModule });

  const entries = fsModule
    .readdirSync(dbBackupsDir)
    .filter((name) => name.startsWith('simulator.db.') && name.endsWith('.bak'))
    .sort();
  if (entries.length > maxBackups) {
    const toDelete = entries.slice(0, entries.length - maxBackups);
    for (const stale of toDelete) {
      try {
        fsModule.unlinkSync(path.join(dbBackupsDir, stale));
      } catch {
        // Ignore prune race.
      }
    }
  }
  return backupPath;
}

function stripTunnelSecretsFromEnv(envObj, { stripLockscreenAndSandbox = false } = {}) {
  delete envObj.LOCAL_PREVIEW_HOOK_TOKEN;
  delete envObj.LOCAL_PREVIEW_HOOK_TOKEN_FILE;
  for (const key of Object.keys(envObj)) {
    if (PREVIEW_TUNNEL_ENV_KEY_PATTERN.test(key)) {
      delete envObj[key];
      continue;
    }
    if (stripLockscreenAndSandbox && LOCKSCREEN_OR_TERMINAL_ADMIN_ENV_KEY_PATTERN.test(key)) {
      delete envObj[key];
    }
  }
  if (stripLockscreenAndSandbox) {
    delete envObj.CKA_TERMINAL_SANDBOX_MODE;
  }
  return envObj;
}

export function prepareDatabaseEnvironment({
  mode,
  primaryRepoDir,
  worktreeDir,
  baseEnv = process.env,
  fsModule = fs,
  tunnelEnabled = false,
}) {
  const childEnv = { ...baseEnv };
  // Never expose hook token, tunnel credentials, public-mode override, or inherited preview auth bypass to child code.
  stripTunnelSecretsFromEnv(childEnv, {
    stripLockscreenAndSandbox: mode === 'pr-preview' && Boolean(tunnelEnabled),
  });
  delete childEnv.CKA_PUBLIC_MODE;
  delete childEnv.CKA_PREVIEW_AUTH_BYPASS;

  const primaryDbPath = path.join(primaryRepoDir, '.cka', 'simulator.db');
  const worktreeCkaDir = path.join(worktreeDir, '.cka');
  ensurePrivateDir(worktreeCkaDir, fsModule);

  if (mode === 'pr-preview') {
    // A PR preview is its own Neon preview boundary. The copied .env may
    // select the Neon adapter, but must not leave the runtime environment
    // ambiguous (the backend fails closed in that case).
    childEnv.CKA_ENVIRONMENT = 'preview';
    childEnv.CKA_PREVIEW_MOCK_RUNNER = 'true';
    // Preview-only signing material is ephemeral and stays in the child
    // process environment; never persist or log it.
    childEnv.CKA_PREVIEW_RUNNER_SIGNING_SECRET = crypto.randomBytes(32).toString('hex');
    childEnv.CKA_PREVIEW_CALLBACK_SIGNING_SECRET = crypto.randomBytes(32).toString('hex');
    const isolatedDbPath = path.join(worktreeCkaDir, 'simulator.db');
    if (fsModule.existsSync(primaryDbPath)) {
      snapshotSqliteAtomic(primaryDbPath, isolatedDbPath, {
        mode: 0o600,
        fsModule,
        removeSidecars: true,
      });
    } else {
      for (const ext of ['', '-wal', '-shm']) {
        const targetFile = `${isolatedDbPath}${ext}`;
        if (fsModule.existsSync(targetFile)) {
          fsModule.unlinkSync(targetFile);
        }
      }
    }
    childEnv.CKA_DB_PATH = isolatedDbPath;
    childEnv.CKA_PREVIEW_AUTH_BYPASS = 'true';
    if (tunnelEnabled) {
      childEnv.CKA_TERMINAL_SANDBOX_MODE = 'container';
    }
    return { childEnv, dbPath: isolatedDbPath };
  }

  // post-merge or rollback-development: standard local single-user mode against primary SQLite DB.
  childEnv.CKA_DB_PATH = primaryDbPath;
  return { childEnv, dbPath: primaryDbPath };
}

function computeFileSha256(filePath, fsModule = fs) {
  const data = fsModule.readFileSync(filePath);
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function createPreviewDeployer(config = {}) {
  const primaryRepoDir = path.resolve(config.primaryRepoDir || DEFAULT_PRIMARY_REPO_DIR);
  const previewRootDir = path.resolve(
    config.previewRootDir || path.join(os.homedir(), '.orca', 'cka-local-preview')
  );
  const worktreeDir = path.join(previewRootDir, 'worktree');
  const dbBackupsDir = path.join(previewRootDir, 'db-backups');
  const readyTimeoutMs = config.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const stopGraceMs = config.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
  const healthPollMs = config.healthPollMs ?? DEFAULT_HEALTH_POLL_MS;
  const apiHealthCheckUrl = config.apiHealthCheckUrl || 'http://127.0.0.1:5174/api/health';
  const webHealthCheckUrl = config.webHealthCheckUrl || 'http://127.0.0.1:5173/';
  const localWebUrl = config.localWebUrl || 'http://localhost:5173';
  const localApiHealthUrl = config.localApiHealthUrl || 'http://localhost:5174/api/health';
  const ports = config.ports || [5173, 5174];
  const rawBaseEnv = config.baseEnv || process.env;
  const tunnelEnv = { ...rawBaseEnv };
  delete tunnelEnv.LOCAL_PREVIEW_HOOK_TOKEN;
  delete tunnelEnv.LOCAL_PREVIEW_HOOK_TOKEN_FILE;

  const baseEnv = stripTunnelSecretsFromEnv({ ...rawBaseEnv }, { stripLockscreenAndSandbox: false });

  const execFileAsync = config.execFileAsync || defaultExecFileAsync;
  const spawnImpl = config.spawnImpl || spawnChild;
  const killImpl = config.killImpl || ((pid, signal) => process.kill(pid, signal));
  const fetchImpl = config.fetchImpl || fetch;
  const sleep = config.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = config.now || (() => Date.now());
  const nowDate = config.nowDate || (() => new Date(now()));
  const fsModule = config.fsModule || fs;
  const currentUid = config.currentUid ?? (typeof process.getuid === 'function' ? process.getuid() : null);

  let activeChild = null;
  const state = {
    activeMode: null,
    activeSha: null,
    busy: false,
    tunnelStatus: 'inactive',
    tunnelUrl: null,
  };

  const tunnelController =
    config.tunnelController ||
    createPreviewTunnelController({
      ...(config.tunnelConfig || {}),
      fsModule: config.tunnelConfig?.fsModule || fsModule,
      now: config.tunnelConfig?.now || now,
      sleep: config.tunnelConfig?.sleep || sleep,
      onStateChange: ({ tunnelStatus, tunnelUrl }) => {
        state.tunnelStatus = tunnelStatus;
        state.tunnelUrl = validateTryCloudflareUrl(tunnelUrl);
      },
    });

  async function stopPreviewTunnel(reason = 'stopped') {
    await tunnelController.stop(reason);
    state.tunnelUrl = null;
  }

  async function findOwnedPortPids() {
    const args = ['-nP'];
    if (currentUid !== null) {
      args.push('-a', '-u', String(currentUid));
    }
    args.push(`-iTCP:${ports.join(',')}`, '-sTCP:LISTEN', '-t');
    try {
      const { stdout } = await execFileAsync('lsof', args, { env: baseEnv });
      const pids = new Set();
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (/^[1-9][0-9]*$/.test(trimmed)) {
          const pid = Number(trimmed);
          if (pid > 1 && pid !== process.pid) {
            pids.add(pid);
          }
        }
      }
      return [...pids];
    } catch (error) {
      // lsof exits with status 1 when no matching sockets are open.
      if (error && (error.code === 1 || error.status === 1)) {
        return [];
      }
      // If lsof is unavailable (e.g., minimal container test), treat as none rather than crashing.
      if (error && error.code === 'ENOENT') {
        return [];
      }
      throw error;
    }
  }

  function safeKill(pid, signal) {
    try {
      killImpl(pid, signal);
      return true;
    } catch (error) {
      if (error && (error.code === 'ESRCH' || error.code === 'EPERM')) {
        return false;
      }
      throw error;
    }
  }

  async function stopExistingPreview() {
    // CTG-EDGE-05: Always tear down any active Cloudflare tunnel and loopback proxy first.
    await stopPreviewTunnel('stopped');

    if (activeChild && !activeChild.exited && Number.isInteger(activeChild.pid) && activeChild.pid > 1) {
      const targetPid = activeChild.pid;
      safeKill(-targetPid, 'SIGTERM');
      const deadline = now() + stopGraceMs;
      while (!activeChild.exited && now() < deadline) {
        await sleep(Math.min(100, stopGraceMs));
      }
      if (!activeChild.exited) {
        safeKill(-targetPid, 'SIGKILL');
        await sleep(Math.min(100, stopGraceMs));
      }
    }
    activeChild = null;

    // Also terminate any remaining current-user TCP listeners on 5173/5174 (e.g. earlier manual ./run.sh).
    let listeners = await findOwnedPortPids();
    if (listeners.length > 0) {
      for (const pid of listeners) {
        safeKill(pid, 'SIGTERM');
      }
      const deadline = now() + stopGraceMs;
      while (now() < deadline) {
        await sleep(Math.min(150, stopGraceMs));
        listeners = await findOwnedPortPids();
        if (listeners.length === 0) break;
      }
      if (listeners.length > 0) {
        for (const pid of listeners) {
          safeKill(pid, 'SIGKILL');
        }
        const killDeadline = now() + Math.min(2000, stopGraceMs);
        while (now() < killDeadline) {
          await sleep(Math.min(100, stopGraceMs));
          listeners = await findOwnedPortPids();
          if (listeners.length === 0) break;
        }
      }
    }
  }

  async function ensureWorktreeAndCheckout(mode, requestedSha, { tunnelEnabled = false } = {}) {
    ensurePrivateDir(previewRootDir, fsModule);
    ensurePrivateDir(dbBackupsDir, fsModule);
    const gitEnv = stripTunnelSecretsFromEnv(
      { ...baseEnv, GIT_TERMINAL_PROMPT: '0' },
      { stripLockscreenAndSandbox: true }
    );

    if (!fsModule.existsSync(path.join(worktreeDir, '.git'))) {
      if (fsModule.existsSync(worktreeDir)) {
        fsModule.rmSync(worktreeDir, { recursive: true, force: true });
      }
      await execFileAsync('git', ['-C', primaryRepoDir, 'worktree', 'prune'], { env: gitEnv });
      await execFileAsync(
        'git',
        ['-C', primaryRepoDir, 'worktree', 'add', '--detach', worktreeDir, 'HEAD'],
        { env: gitEnv }
      );
    }

    let resolvedSha;
    if (mode === 'pr-preview') {
      try {
        await execFileAsync('git', ['fetch', '--no-tags', 'origin', requestedSha], {
          cwd: worktreeDir,
          env: gitEnv,
        });
      } catch {
        await execFileAsync('git', ['fetch', '--no-tags', 'origin'], {
          cwd: worktreeDir,
          env: gitEnv,
        });
      }
      await execFileAsync('git', ['cat-file', '-e', `${requestedSha}^{commit}`], {
        cwd: worktreeDir,
        env: gitEnv,
      });
      await execFileAsync('git', ['checkout', '--force', '--detach', requestedSha], {
        cwd: worktreeDir,
        env: gitEnv,
      });
      resolvedSha = requestedSha;
    } else {
      await execFileAsync('git', ['fetch', '--no-tags', 'origin', 'development'], {
        cwd: worktreeDir,
        env: gitEnv,
      });
      const rev = await execFileAsync('git', ['rev-parse', 'origin/development'], {
        cwd: worktreeDir,
        env: gitEnv,
      });
      const candidateSha = rev.stdout.trim();
      if (!SHA_PATTERN.test(candidateSha)) {
        throw new Error(`Resolved origin/development SHA is invalid: '${candidateSha}'.`);
      }
      await execFileAsync('git', ['checkout', '--force', '--detach', candidateSha], {
        cwd: worktreeDir,
        env: gitEnv,
      });
      resolvedSha = candidateSha;
    }

    await execFileAsync('git', ['submodule', 'update', '--init', '--recursive'], {
      cwd: worktreeDir,
      env: gitEnv,
    });

    // Sync .env atomically (mode 0600) while stripping keys that would override preview DB/mode isolation
    // or expose hook/tunnel/lockscreen secrets (CTG-EDGE-04), without ever logging .env contents.
    const primaryEnvPath = path.join(primaryRepoDir, '.env');
    const worktreeEnvPath = path.join(worktreeDir, '.env');
    syncPreviewEnvFile(primaryEnvPath, worktreeEnvPath, { mode: 0o600, fsModule, tunnelEnabled });

    return resolvedSha;
  }

  async function ensureDependenciesInstalled() {
    const lockFile = path.join(worktreeDir, 'package-lock.json');
    const nodeModulesDir = path.join(worktreeDir, 'node_modules');
    const worktreeCkaDir = path.join(worktreeDir, '.cka');
    const lockHashFile = path.join(worktreeCkaDir, '.lock-hash');

    const currentLockHash = fsModule.existsSync(lockFile)
      ? computeFileSha256(lockFile, fsModule)
      : '';
    const savedLockHash = fsModule.existsSync(lockHashFile)
      ? fsModule.readFileSync(lockHashFile, 'utf8').trim()
      : '';
    const needsInstall = !fsModule.existsSync(nodeModulesDir) || (currentLockHash !== '' && currentLockHash !== savedLockHash);

    if (needsInstall) {
      const npmEnv = stripTunnelSecretsFromEnv({ ...baseEnv }, { stripLockscreenAndSandbox: true });
      await execFileAsync('npm', ['ci', '--prefer-offline', '--no-audit', '--no-fund'], {
        cwd: worktreeDir,
        env: npmEnv,
      });
      if (currentLockHash) {
        ensurePrivateDir(worktreeCkaDir, fsModule);
        fsModule.writeFileSync(lockHashFile, `${currentLockHash}\n`, { encoding: 'utf8', mode: 0o600 });
      }
    }
    return needsInstall;
  }

  async function checkHttp200(url) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(3000, readyTimeoutMs));
      try {
        const res = await fetchImpl(url, { method: 'GET', signal: controller.signal });
        return res.status === 200;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return false;
    }
  }

  async function waitForHealthReady(childTracker) {
    const deadline = now() + readyTimeoutMs;
    while (true) {
      if (childTracker.exited) {
        throw Object.assign(
          new Error(
            `Local preview process exited early (code=${childTracker.exitCode}, signal=${childTracker.exitSignal || 'none'}).`
          ),
          { statusCode: 502, errorCode: 'HEALTH_CHECK_FAILED' }
        );
      }
      const [apiOk, webOk] = await Promise.all([
        checkHttp200(apiHealthCheckUrl),
        checkHttp200(webHealthCheckUrl),
      ]);
      if (apiOk && webOk) {
        return;
      }
      if (now() >= deadline) {
        throw Object.assign(
          new Error(
            `Timed out after ${readyTimeoutMs}ms waiting for localhost preview health checks (api=${apiOk}, web=${webOk}).`
          ),
          { statusCode: 502, errorCode: 'HEALTH_CHECK_FAILED' }
        );
      }
      await sleep(healthPollMs);
    }
  }

  async function deploy({ mode, sha }) {
    const primaryEnvPath = path.join(primaryRepoDir, '.env');
    const tunnelEnabled =
      mode === 'pr-preview' &&
      isCloudflareTunnelEnabled({ env: tunnelEnv, primaryEnvPath, fsModule });

    // 1. Update isolated worktree without mutating primaryRepoDir.
    const resolvedSha = await ensureWorktreeAndCheckout(mode, sha, { tunnelEnabled });

    // 2. Stop existing tunnel + preview process group & any stale user-owned 5173/5174 listeners
    //    BEFORE snapshotting SQLite so active processes release locks and flush WAL state.
    await stopExistingPreview();

    // 3. Create WAL-consistent snapshot of primary SQLite DB before starting ./run.sh.
    backupPrimarySqliteDb({
      primaryRepoDir,
      dbBackupsDir,
      now: nowDate,
      fsModule,
    });

    // 4. Prepare isolated WAL-consistent DB copy (pr-preview) or primary DB single-user env (post-merge/rollback),
    //    stripping sensitive secrets and enforcing CKA_TERMINAL_SANDBOX_MODE=container when tunnel is enabled (CTG-EDGE-04).
    const { childEnv } = prepareDatabaseEnvironment({
      mode,
      primaryRepoDir,
      worktreeDir,
      baseEnv,
      fsModule,
      tunnelEnabled,
    });

    // 5. Install dependencies if node_modules missing or package-lock.json hash changed.
    await ensureDependenciesInstalled();

    // 6. Spawn ./run.sh detached with log redirected to .cka/logs/local-preview.log (0o600).
    const logsDir = path.join(worktreeDir, '.cka', 'logs');
    ensurePrivateDir(logsDir, fsModule);
    const logPath = path.join(logsDir, 'local-preview.log');
    const logFd = fsModule.openSync(logPath, 'a', 0o600);
    try {
      fsModule.chmodSync(logPath, 0o600);
    } catch {
      // Best-effort chmod.
    }

    let child;
    try {
      child = spawnImpl('./run.sh', [], {
        cwd: worktreeDir,
        env: childEnv,
        detached: true,
        stdio: ['ignore', logFd, logFd],
        shell: false,
      });
    } finally {
      try {
        fsModule.closeSync(logFd);
      } catch {
        // Ignore close error.
      }
    }

    const tracker = {
      pid: child?.pid ?? null,
      exited: false,
      exitCode: null,
      exitSignal: null,
    };
    if (child && typeof child.on === 'function') {
      child.on('exit', (code, signal) => {
        tracker.exited = true;
        tracker.exitCode = code;
        tracker.exitSignal = signal;
      });
      child.on('error', () => {
        tracker.exited = true;
      });
    }
    if (child && typeof child.unref === 'function') {
      child.unref();
    }
    activeChild = tracker;

    // 7. Verify both backend API health and web frontend return HTTP 200.
    try {
      await waitForHealthReady(tracker);
    } catch (error) {
      await stopExistingPreview();
      throw error;
    }

    // 8. Start ephemeral scrypt-gated Cloudflare HTTPS preview tunnel ONLY in pr-preview mode (fail-closed, non-fatal).
    if (mode === 'pr-preview') {
      const tunnelResult = await tunnelController.start({
        baseEnv: tunnelEnv,
        primaryRepoDir,
        worktreeDir,
      });
      state.tunnelStatus = tunnelResult.status;
      state.tunnelUrl = validateTryCloudflareUrl(tunnelResult.url);
    } else {
      state.tunnelStatus = 'inactive';
      state.tunnelUrl = null;
    }

    state.activeMode = mode;
    state.activeSha = resolvedSha;

    return {
      ok: true,
      mode,
      sha: resolvedSha,
      localWebUrl,
      localApiHealthUrl,
      tunnelStatus: state.tunnelStatus,
      tunnelUrl: state.tunnelUrl,
    };
  }

  return {
    deploy,
    getState: () => ({ ...state }),
    setBusy: (busy) => { state.busy = Boolean(busy); },
    stopExistingPreview,
    stopPreviewTunnel,
    tunnelController,
    paths: { primaryRepoDir, previewRootDir, worktreeDir, dbBackupsDir },
  };
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function readBoundedBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader !== undefined) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        reject(Object.assign(new Error('Request payload exceeds maximum allowed size.'), { statusCode: 413, errorCode: 'PAYLOAD_TOO_LARGE' }));
        req.resume();
        return;
      }
    }

    const chunks = [];
    let totalBytes = 0;
    let rejected = false;

    req.on('data', (chunk) => {
      if (rejected) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        rejected = true;
        reject(Object.assign(new Error('Request payload exceeds maximum allowed size.'), { statusCode: 413, errorCode: 'PAYLOAD_TOO_LARGE' }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (!rejected) {
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    });

    req.on('error', (error) => {
      if (!rejected) {
        rejected = true;
        reject(error);
      }
    });
  });
}

export function createPreviewHttpHandler({
  hookToken,
  deployer,
  maxQueueDepth = MAX_QUEUE_DEPTH,
}) {
  const validatedToken = validateHookToken(hookToken);
  if (!deployer || typeof deployer.deploy !== 'function') {
    throw new Error('A deployer with a deploy() function is required.');
  }

  let queueTail = Promise.resolve();
  let queuedCount = 0;

  function enqueueDeploy(payload) {
    if (queuedCount >= maxQueueDepth) {
      const err = new Error('Too many deploy requests queued.');
      err.statusCode = 409;
      err.errorCode = 'DEPLOY_IN_PROGRESS';
      return Promise.reject(err);
    }
    queuedCount += 1;
    if (typeof deployer.setBusy === 'function') {
      deployer.setBusy(true);
    }

    const run = async () => {
      try {
        return await deployer.deploy(payload);
      } finally {
        queuedCount -= 1;
        if (typeof deployer.setBusy === 'function') {
          deployer.setBusy(queuedCount > 0);
        }
      }
    };

    const resultPromise = queueTail.then(run, run);
    queueTail = resultPromise.then(() => undefined, () => undefined);
    return resultPromise;
  }

  return async function handleRequest(req, res) {
    let pathname;
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      sendJson(res, 400, { ok: false, error: 'INVALID_REQUEST' });
      return;
    }

    const method = (req.method || 'GET').toUpperCase();

    if (pathname === '/healthz') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET' });
        return;
      }
      const st = typeof deployer.getState === 'function'
        ? deployer.getState()
        : { activeMode: null, activeSha: null, busy: queuedCount > 0, tunnelStatus: 'inactive', tunnelUrl: null };
      sendJson(res, 200, {
        ok: true,
        activeMode: st.activeMode ?? null,
        activeSha: st.activeSha ?? null,
        busy: Boolean(st.busy || queuedCount > 0),
        tunnelStatus: st.tunnelStatus ?? 'inactive',
        tunnelUrl: validateTryCloudflareUrl(st.tunnelUrl) ?? null,
      });
      return;
    }

    if (pathname === '/v1/preview-deploy') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' }, { Allow: 'POST' });
        return;
      }

      if (!verifyBearerToken(req.headers.authorization, validatedToken)) {
        sendJson(res, 401, { ok: false, error: 'UNAUTHORIZED' });
        return;
      }

      const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (contentType !== 'application/json') {
        sendJson(res, 415, { ok: false, error: 'UNSUPPORTED_MEDIA_TYPE' });
        return;
      }

      let rawBody;
      try {
        rawBody = await readBoundedBody(req, MAX_BODY_BYTES);
      } catch (error) {
        if (error?.statusCode === 413) {
          sendJson(res, 413, { ok: false, error: 'PAYLOAD_TOO_LARGE' });
          return;
        }
        sendJson(res, 400, { ok: false, error: 'INVALID_REQUEST' });
        return;
      }

      let parsedBody;
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        sendJson(res, 400, { ok: false, error: 'INVALID_REQUEST', message: 'Malformed JSON body.' });
        return;
      }

      let validatedPayload;
      try {
        validatedPayload = validateDeployPayload(parsedBody);
      } catch (error) {
        sendJson(res, 400, { ok: false, error: 'INVALID_REQUEST', message: error.message });
        return;
      }

      try {
        const result = await enqueueDeploy(validatedPayload);
        sendJson(res, 200, result);
      } catch (error) {
        const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
        const errorCode = error?.errorCode || (statusCode === 502 ? 'HEALTH_CHECK_FAILED' : 'DEPLOY_FAILED');
        const safeMessage = redactSecrets(error?.message || 'Preview deploy failed.', [validatedToken]);
        sendJson(res, statusCode, { ok: false, error: errorCode, message: safeMessage });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
  };
}

export function createPreviewServer(options = {}) {
  const host = validateListenHost(options.host ?? DEFAULT_LISTEN_HOST);
  const port = validateListenPort(options.port ?? DEFAULT_LISTEN_PORT, { allowZero: Boolean(options.allowZeroPort) });
  const hookToken = validateHookToken(options.hookToken);
  const deployer = options.deployer || createPreviewDeployer(options.deployerConfig || {});
  const handler = createPreviewHttpHandler({
    hookToken,
    deployer,
    maxQueueDepth: options.maxQueueDepth ?? MAX_QUEUE_DEPTH,
  });

  const server = http.createServer((req, res) => {
    handler(req, res).catch((error) => {
      const safeMessage = redactSecrets(error?.message || 'Internal server error.', [hookToken]);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: 'INTERNAL_ERROR', message: safeMessage });
      }
    });
  });

  return {
    server,
    host,
    port,
    deployer,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve(server.address());
        });
      }),
    close: async () => {
      if (typeof deployer.stopPreviewTunnel === 'function') {
        await deployer.stopPreviewTunnel('server_close');
      }
      await new Promise((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

export async function startFromEnv(env = process.env) {
  const host = validateListenHost(env.LOCAL_PREVIEW_HOST ?? env.HOST ?? DEFAULT_LISTEN_HOST);
  const port = validateListenPort(env.LOCAL_PREVIEW_PORT ?? env.PORT ?? DEFAULT_LISTEN_PORT);
  const hookToken = resolveHookToken(env);
  const primaryRepoDir = env.PRIMARY_REPO_DIR || DEFAULT_PRIMARY_REPO_DIR;
  const previewRootDir = env.PREVIEW_ROOT_DIR || path.join(os.homedir(), '.orca', 'cka-local-preview');
  const readyTimeoutMs = parsePositiveInt(
    env.LOCAL_PREVIEW_READY_TIMEOUT_MS,
    DEFAULT_READY_TIMEOUT_MS,
    'LOCAL_PREVIEW_READY_TIMEOUT_MS'
  );

  const instance = createPreviewServer({
    host,
    port,
    hookToken,
    deployerConfig: {
      primaryRepoDir,
      previewRootDir,
      readyTimeoutMs,
      baseEnv: env,
    },
  });

  const address = await instance.listen();
  const boundHost = typeof address === 'object' && address ? address.address : host;
  const boundPort = typeof address === 'object' && address ? address.port : port;
  console.log(`Local preview daemon listening on http://${boundHost}:${boundPort}`);

  const shutdown = () => {
    instance.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return instance;
}

const isDirectExecution = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectExecution) {
  startFromEnv(process.env).catch((error) => {
    const safeMessage = redactSecrets(error?.message || String(error), [process.env.LOCAL_PREVIEW_HOOK_TOKEN]);
    console.error(`Local preview daemon startup failed: ${safeMessage}`);
    process.exit(1);
  });
}
