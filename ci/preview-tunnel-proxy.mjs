#!/usr/bin/env node
import { spawn as spawnChild } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_PREVIEW_TUNNEL_PROXY_HOST = '127.0.0.1';
export const DEFAULT_PREVIEW_TUNNEL_PROXY_PORT = 15177;
export const DEFAULT_WEB_UPSTREAM_HOST = '127.0.0.1';
export const DEFAULT_WEB_UPSTREAM_PORT = 5173;
export const DEFAULT_API_UPSTREAM_HOST = '127.0.0.1';
export const DEFAULT_API_UPSTREAM_PORT = 5174;

export const TUNNEL_COOKIE_NAME = '__Host-cka_tunnel_gate';
export const TUNNEL_COOKIE_MAX_AGE_SECONDS = 3900;
export const TUNNEL_MAX_TTL_MS = 3_900_000; // 65 minutes
export const TUNNEL_STARTUP_TIMEOUT_MS = 20_000;
export const TUNNEL_READINESS_POLL_MS = 150;
export const TUNNEL_READY_REQUEST_TIMEOUT_MS = 1_500;
export const TUNNEL_STOP_GRACE_MS = 2_000;
export const TUNNEL_UNLOCK_PATH = '/__cka_tunnel_unlock';
export const TUNNEL_UNLOCK_MAX_BODY_BYTES = 4096;
export const TUNNEL_UNLOCK_CSRF_TTL_MS = 15 * 60 * 1000; // 15 minutes (900_000ms)
export const TUNNEL_PASSPHRASE_MIN_BYTES = 1;
export const TUNNEL_PASSPHRASE_MAX_BYTES = 256;
export const TUNNEL_LOCKOUT_MAX_FAILURES = 5;
export const TUNNEL_LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes (900s)
export const TUNNEL_LOCKOUT_MAX_ENTRIES = 4096;
export const TUNNEL_SESSION_MAX_ENTRIES = 1024;
export const TUNNEL_CIRCUIT_BREAKER_FAILURES = 25;
export const TUNNEL_MAX_CONCURRENT_SCRYPT = 2;

export const TUNNEL_SCRYPT_MIN_N = 16_384;
export const TUNNEL_SCRYPT_MAX_N = 65_536;
export const TUNNEL_SCRYPT_MIN_R = 8;
export const TUNNEL_SCRYPT_MAX_R = 16;
export const TUNNEL_SCRYPT_MIN_P = 1;
export const TUNNEL_SCRYPT_MAX_P = 2;
export const TUNNEL_SCRYPT_MAX_MEM_BYTES = 64 * 1024 * 1024; // 64 MiB
export const TUNNEL_SCRYPT_KEYLEN = 32;
export const TUNNEL_SCRYPT_MIN_SALT_BYTES = 16;
export const TUNNEL_SCRYPT_MAX_SALT_BYTES = 32;

export const TRYCLOUDFLARE_URL_PATTERN = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/;

export const TUNNEL_SECURITY_HEADERS = Object.freeze({
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'content-security-policy': "frame-ancestors 'none'",
  'referrer-policy': 'same-origin',
  'x-robots-tag': 'noindex, nofollow',
});

export const UNLOCK_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const CSP_NONCE_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function assertValidCspNonce(nonce) {
  if (typeof nonce !== 'string' || !CSP_NONCE_BASE64_RE.test(nonce)) {
    throw new Error('Unlock page CSP nonce must be valid base64.');
  }
  const decoded = Buffer.from(nonce, 'base64');
  if (decoded.length < 16 || decoded.toString('base64') !== nonce) {
    throw new Error('Unlock page CSP nonce must be canonical base64 with at least 128 bits of entropy.');
  }
  return nonce;
}

export function buildUnlockPageCsp(nonce) {
  const validNonce = assertValidCspNonce(nonce);
  return `default-src 'none'; script-src 'nonce-${validNonce}'; style-src 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;
}

const SCRYPT_HASH_RE =
  /^scrypt\$N=(\d+),r=(\d+),p=(\d+)\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MALFORMED_PERCENT_RE = /%(?![0-9a-fA-F]{2})/;
const FORBIDDEN_ENCODED_RE = /%(?:00|2f|5c)/i;
const RAW_DOT_SEGMENT_RE = /^(?:\.|%2e){1,2}$/i;
const SCRYPT_LOG_REDACT_RE = /scrypt\$[^\s'"`]+/g;
const TUNNEL_COOKIE_LOG_REDACT_RE = /__Host-cka_tunnel_gate=[^;\s'"`]+/g;
const COOKIE_HEADER_LOG_REDACT_RE = /\b(?:set-cookie|cookie)\s*:\s*[^\r\n]+/gi;

const BLOCKED_PREFIX_PATTERNS = [
  /^\/@vite\/env(?:\/|$)/i,
  /^\/@id\/.*@fs/i,
  /^\/\.(?!well-known(?:\/|$))/i,
];
const FS_PREFIX_RE = /^\/@fs(?:\/|$)/i;
const BLOCKED_ENV_SEGMENT_RE = /^\.env(?:$|\.)/i;
const BLOCKED_FS_ENV_SEGMENT_RE = /^\.env(?:$|\.|-)/i;

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const STRIPPED_UPSTREAM_HEADERS = new Set([
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'true-client-ip',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
]);

// Process-wide async scrypt concurrency semaphore (CTG-EDGE-02: <= 2 concurrent checks)
let processInFlightScrypt = 0;

export function getProcessInFlightScryptCount() {
  return processInFlightScrypt;
}

export function validateTryCloudflareUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!TRYCLOUDFLARE_URL_PATTERN.test(trimmed)) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.origin !== trimmed) return null;
  return trimmed;
}

export function extractTryCloudflareUrlFromOutput(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const regex = /(?:^|[\s|"'(<])(https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com)(?=$|[\s|"')>])/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const candidate = match[1];
    if (candidate === 'https://api.trycloudflare.com') continue;
    const valid = validateTryCloudflareUrl(candidate);
    if (valid) return valid;
  }
  return null;
}

const CLOUDFLARED_METRICS_ADDR_RE = /\bStarting metrics server on (?:https?:\/\/)?127\.0\.0\.1:([1-9][0-9]{0,4})\/metrics\b/i;
const CLOUDFLARED_REGISTERED_RE = /\bRegistered tunnel connection\b/i;

export function extractCloudflaredMetricsPort(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const match = CLOUDFLARED_METRICS_ADDR_RE.exec(text);
  if (!match) return null;
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

export function extractCloudflaredRegisteredFromOutput(text) {
  if (typeof text !== 'string' || text.length === 0) return false;
  return CLOUDFLARED_REGISTERED_RE.test(text);
}

export async function probeCloudflaredReady(
  metricsPort,
  { fetchImpl = fetch, timeoutMs = TUNNEL_READY_REQUEST_TIMEOUT_MS } = {}
) {
  if (!Number.isInteger(metricsPort) || metricsPort < 1 || metricsPort > 65535) {
    return false;
  }
  const boundedTimeoutMs = Math.max(50, Math.min(TUNNEL_READY_REQUEST_TIMEOUT_MS, Number(timeoutMs) || TUNNEL_READY_REQUEST_TIMEOUT_MS));
  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(), boundedTimeoutMs);
  if (typeof abortTimer.unref === 'function') abortTimer.unref();
  try {
    const res = await fetchImpl(`http://127.0.0.1:${metricsPort}/ready`, {
      method: 'GET',
      redirect: 'error',
      signal: controller.signal,
    });
    if (!res || res.status !== 200) {
      await Promise.resolve(res?.body?.cancel?.()).catch(() => {});
      return false;
    }
    const data = await res.json();
    return (
      data !== null &&
      typeof data === 'object' &&
      typeof data.readyConnections === 'number' &&
      Number.isFinite(data.readyConnections) &&
      data.readyConnections >= 1
    );
  } catch {
    return false;
  } finally {
    clearTimeout(abortTimer);
  }
}

export function redactTunnelLogText(text, extraSecrets = []) {
  let result = String(text ?? '');
  result = result.replace(SCRYPT_LOG_REDACT_RE, '[REDACTED_SCRYPT_HASH]');
  result = result.replace(TUNNEL_COOKIE_LOG_REDACT_RE, `${TUNNEL_COOKIE_NAME}=[REDACTED]`);
  result = result.replace(COOKIE_HEADER_LOG_REDACT_RE, '[REDACTED_COOKIE_HEADER]');
  const uniqueSecrets = [...new Set(extraSecrets.filter((s) => typeof s === 'string' && s.length > 0))]
    .sort((a, b) => b.length - a.length);
  for (const secret of uniqueSecrets) {
    result = result.split(secret).join('[REDACTED]');
  }
  return result;
}

export function effectiveOpenSslMaxMem(N, r, p) {
  const nominal = 128 * N * r * p;
  if (nominal < TUNNEL_SCRYPT_MAX_MEM_BYTES) {
    return TUNNEL_SCRYPT_MAX_MEM_BYTES;
  }
  // Matches packages/backend/src/lockscreen.ts: OpenSSL checks 128*r*(N+p+2) <= maxmem.
  return TUNNEL_SCRYPT_MAX_MEM_BYTES + 128 * r * (p + 4);
}

/**
 * Strictly parse a scrypt$ passphrase hash matching packages/backend/src/lockscreen.ts:
 * `scrypt$N=<N>,r=<r>,p=<p>$<base64url-salt>$<base64url-hash>`
 * with 16384 <= N <= 65536 (power of 2), 8 <= r <= 16, 1 <= p <= 2, 128*N*r*p <= 64MiB.
 * Never echoes the raw hash in thrown error messages.
 */
export function parseScryptPassphraseHash(raw) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error('Passphrase hash is missing.');
  }
  const trimmed = raw.trim();
  const match = SCRYPT_HASH_RE.exec(trimmed);
  if (!match) {
    throw new Error('Passphrase hash must match scrypt$N=<N>,r=<r>,p=<p>$<base64url-salt>$<base64url-hash>.');
  }

  const [, nStr, rStr, pStr, saltB64, hashB64] = match;
  const N = Number(nStr);
  const r = Number(rStr);
  const p = Number(pStr);

  if (
    String(N) !== nStr ||
    !Number.isSafeInteger(N) ||
    N < TUNNEL_SCRYPT_MIN_N ||
    N > TUNNEL_SCRYPT_MAX_N ||
    (N & (N - 1)) !== 0
  ) {
    throw new Error(
      `Passphrase hash N must be a power of two between ${TUNNEL_SCRYPT_MIN_N} and ${TUNNEL_SCRYPT_MAX_N}.`
    );
  }
  if (
    String(r) !== rStr ||
    !Number.isSafeInteger(r) ||
    r < TUNNEL_SCRYPT_MIN_R ||
    r > TUNNEL_SCRYPT_MAX_R
  ) {
    throw new Error(`Passphrase hash r must be between ${TUNNEL_SCRYPT_MIN_R} and ${TUNNEL_SCRYPT_MAX_R}.`);
  }
  if (
    String(p) !== pStr ||
    !Number.isSafeInteger(p) ||
    p < TUNNEL_SCRYPT_MIN_P ||
    p > TUNNEL_SCRYPT_MAX_P
  ) {
    throw new Error(`Passphrase hash p must be between ${TUNNEL_SCRYPT_MIN_P} and ${TUNNEL_SCRYPT_MAX_P}.`);
  }
  if (128 * N * r * p > TUNNEL_SCRYPT_MAX_MEM_BYTES) {
    throw new Error('Passphrase hash exceeds 64 MiB scrypt memory limit.');
  }

  const salt = Buffer.from(saltB64, 'base64url');
  if (
    salt.toString('base64url') !== saltB64 ||
    salt.length < TUNNEL_SCRYPT_MIN_SALT_BYTES ||
    salt.length > TUNNEL_SCRYPT_MAX_SALT_BYTES
  ) {
    throw new Error(
      `Passphrase hash salt must be canonical unpadded base64url (${TUNNEL_SCRYPT_MIN_SALT_BYTES}..${TUNNEL_SCRYPT_MAX_SALT_BYTES} bytes).`
    );
  }

  const hash = Buffer.from(hashB64, 'base64url');
  if (hash.toString('base64url') !== hashB64 || hash.length !== TUNNEL_SCRYPT_KEYLEN) {
    throw new Error(
      `Passphrase hash digest must be canonical unpadded base64url (${TUNNEL_SCRYPT_KEYLEN} bytes).`
    );
  }

  return { N, r, p, salt, hash };
}

export function defaultScryptDerive(passphrase, salt, keylen, options) {
  return new Promise((resolve, reject) => {
    try {
      crypto.scrypt(passphrase, salt, keylen, options, (err, derivedKey) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(derivedKey);
      });
    } catch (error) {
      reject(error);
    }
  });
}

export async function verifyScryptPassphrase(passphrase, parsedHash, deriveFn = defaultScryptDerive) {
  const maxmem = effectiveOpenSslMaxMem(parsedHash.N, parsedHash.r, parsedHash.p);
  const derived = await deriveFn(passphrase, parsedHash.salt, TUNNEL_SCRYPT_KEYLEN, {
    N: parsedHash.N,
    r: parsedHash.r,
    p: parsedHash.p,
    maxmem,
  });
  if (!Buffer.isBuffer(derived) || derived.length !== parsedHash.hash.length) {
    return false;
  }
  return crypto.timingSafeEqual(derived, parsedHash.hash);
}

export function parseDotEnvContent(rawContent) {
  const result = {};
  const raw = String(rawContent ?? '');
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const withoutExport = trimmed.startsWith('export ')
      ? trimmed.slice('export '.length).trim()
      : trimmed;
    const eqIdx = withoutExport.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = withoutExport.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = withoutExport.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

export function readDotEnvFileSafe(filePath, fsModule = fs) {
  if (!filePath || !fsModule.existsSync(filePath)) return {};
  try {
    return parseDotEnvContent(fsModule.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
}

export function isCloudflareTunnelEnabled({ env = process.env, primaryEnvPath = '', fsModule = fs } = {}) {
  const fileEnv = readDotEnvFileSafe(primaryEnvPath, fsModule);
  const raw = env.CLOUDFLARE_PREVIEW_TUNNEL_ENABLED ?? fileEnv.CLOUDFLARE_PREVIEW_TUNNEL_ENABLED;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return true;
  }
  return String(raw).trim().toLowerCase() !== 'false';
}

export function resolveTunnelPassphraseHash({ env = process.env, primaryEnvPath = '', fsModule = fs } = {}) {
  const fileEnv = readDotEnvFileSafe(primaryEnvPath, fsModule);
  const dedicatedRaw =
    (typeof env.CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH === 'string' && env.CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH.trim() !== '')
      ? env.CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH
      : (typeof fileEnv.CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH === 'string' && fileEnv.CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH.trim() !== '')
        ? fileEnv.CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH
        : '';

  if (dedicatedRaw) {
    try {
      return {
        configured: true,
        valid: true,
        source: 'CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH',
        parsed: parseScryptPassphraseHash(dedicatedRaw),
        reason: null,
      };
    } catch (error) {
      return {
        configured: true,
        valid: false,
        source: 'CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH',
        parsed: null,
        reason: `Invalid CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH: ${error.message}`,
      };
    }
  }

  const fallbackRaw =
    (typeof env.CKA_LOCKSCREEN_PASSPHRASE_HASH === 'string' && env.CKA_LOCKSCREEN_PASSPHRASE_HASH.trim() !== '')
      ? env.CKA_LOCKSCREEN_PASSPHRASE_HASH
      : (typeof fileEnv.CKA_LOCKSCREEN_PASSPHRASE_HASH === 'string' && fileEnv.CKA_LOCKSCREEN_PASSPHRASE_HASH.trim() !== '')
        ? fileEnv.CKA_LOCKSCREEN_PASSPHRASE_HASH
        : '';

  if (!fallbackRaw) {
    return {
      configured: false,
      valid: false,
      source: null,
      parsed: null,
      reason: 'Neither CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH nor CKA_LOCKSCREEN_PASSPHRASE_HASH is configured.',
    };
  }

  try {
    return {
      configured: true,
      valid: true,
      source: 'CKA_LOCKSCREEN_PASSPHRASE_HASH',
      parsed: parseScryptPassphraseHash(fallbackRaw),
      reason: null,
    };
  } catch (error) {
    return {
      configured: true,
      valid: false,
      source: 'CKA_LOCKSCREEN_PASSPHRASE_HASH',
      parsed: null,
      reason: `Invalid CKA_LOCKSCREEN_PASSPHRASE_HASH: ${error.message}`,
    };
  }
}

function isExecutableFile(filePath, fsModule = fs) {
  if (typeof filePath !== 'string' || filePath.trim() === '' || CONTROL_CHAR_RE.test(filePath)) {
    return false;
  }
  try {
    if (typeof fsModule.accessSync === 'function') {
      fsModule.accessSync(filePath, fs.constants.X_OK);
    } else if (!fsModule.existsSync(filePath)) {
      return false;
    }
    if (typeof fsModule.statSync === 'function') {
      return fsModule.statSync(filePath).isFile();
    }
    return true;
  } catch {
    return false;
  }
}

export function resolveCloudflaredBinary({ cloudflaredBin, env = process.env, fsModule = fs } = {}) {
  const explicit =
    typeof cloudflaredBin === 'string' && cloudflaredBin.trim() !== ''
      ? cloudflaredBin.trim()
      : typeof env.CLOUDFLARED_BIN === 'string' && env.CLOUDFLARED_BIN.trim() !== ''
        ? env.CLOUDFLARED_BIN.trim()
        : '';

  if (explicit) {
    return isExecutableFile(explicit, fsModule) ? explicit : null;
  }

  const pathDirs = String(env.PATH || '')
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter(Boolean);

  const candidates = [
    ...pathDirs.map((dir) => path.join(dir, 'cloudflared')),
    '/opt/homebrew/bin/cloudflared',
    '/usr/local/bin/cloudflared',
  ];

  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (isExecutableFile(candidate, fsModule)) {
      return candidate;
    }
  }
  return null;
}

export function buildScrubbedCloudflaredEnv(baseEnv = process.env) {
  return {
    PATH: typeof baseEnv.PATH === 'string' && baseEnv.PATH.trim() !== ''
      ? baseEnv.PATH
      : '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
    HOME: typeof baseEnv.HOME === 'string' && baseEnv.HOME.trim() !== ''
      ? baseEnv.HOME
      : os.homedir(),
    TMPDIR: typeof baseEnv.TMPDIR === 'string' && baseEnv.TMPDIR.trim() !== ''
      ? baseEnv.TMPDIR
      : os.tmpdir(),
  };
}

export function buildCloudflaredArgs(proxyPort) {
  if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) {
    throw new Error(`Invalid proxyPort for cloudflared: ${proxyPort}`);
  }
  return [
    'tunnel',
    '--no-autoupdate',
    '--protocol',
    'http2',
    '--metrics',
    '127.0.0.1:0',
    '--url',
    `http://127.0.0.1:${proxyPort}`,
  ];
}

export function validateProxyPort(raw, { allowZero = false } = {}) {
  if (raw == null || raw === '') return DEFAULT_PREVIEW_TUNNEL_PROXY_PORT;
  const str = String(raw).trim();
  if (!/^[0-9]+$/.test(str)) {
    throw new Error(`Invalid PREVIEW_TUNNEL_PROXY_PORT '${str}': expected an integer port.`);
  }
  const port = Number(str);
  const minPort = allowZero ? 0 : 1;
  if (!Number.isInteger(port) || port < minPort || port > 65535) {
    throw new Error(`Invalid PREVIEW_TUNNEL_PROXY_PORT '${str}': must be between ${minPort} and 65535.`);
  }
  return port;
}

/**
 * CTG-EDGE-01 + SEC-44-01(a,c,d): Strict single-decode URL canonicalization.
 * Rejects NUL (\0 / %00), backslashes (\ / %5c), encoded slashes (%2f),
 * dot-segments (. / .. / %2e) before or after single percent-decoding,
 * double-percent-encoding (decoded '%'), malformed % encodings, control chars,
 * protocol-relative paths (//...), and unsafe query strings (# / whitespace / control chars).
 */
export function canonicalizeTunnelRequestTarget(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || !rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
    return null;
  }

  const queryIdx = rawUrl.indexOf('?');
  const rawPath = queryIdx === -1 ? rawUrl : rawUrl.slice(0, queryIdx);
  const rawSearch = queryIdx === -1 ? '' : rawUrl.slice(queryIdx);

  if (rawSearch.length > 0) {
    if (
      rawSearch.includes('#') ||
      CONTROL_CHAR_RE.test(rawSearch) ||
      /\s/.test(rawSearch) ||
      MALFORMED_PERCENT_RE.test(rawSearch) ||
      /%00/i.test(rawSearch)
    ) {
      return null;
    }
    let decodedSearch;
    try {
      decodedSearch = decodeURIComponent(rawSearch.slice(1));
    } catch {
      return null;
    }
    if (decodedSearch.includes('\0')) {
      return null;
    }
  }

  if (
    rawPath.includes('#') ||
    rawPath.includes('\0') ||
    rawPath.includes('\\') ||
    CONTROL_CHAR_RE.test(rawPath) ||
    MALFORMED_PERCENT_RE.test(rawPath) ||
    FORBIDDEN_ENCODED_RE.test(rawPath)
  ) {
    return null;
  }

  for (const seg of rawPath.split('/')) {
    if (seg === '.' || seg === '..' || RAW_DOT_SEGMENT_RE.test(seg)) {
      return null;
    }
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return null;
  }

  if (
    decodedPath.includes('%') ||
    decodedPath.includes('\0') ||
    decodedPath.includes('\\') ||
    CONTROL_CHAR_RE.test(decodedPath)
  ) {
    return null;
  }

  for (const seg of decodedPath.split('/')) {
    if (seg === '.' || seg === '..') {
      return null;
    }
  }

  const normalizedPathname = decodedPath.replace(/\/{2,}/g, '/');
  if (!normalizedPathname.startsWith('/')) {
    return null;
  }

  return {
    pathname: normalizedPathname,
    search: rawSearch,
  };
}

function hasDisallowedNodeModulesSegments(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) return true;
  const segments = relPath.split(/[\\/]/).filter(Boolean);
  if (segments.length === 0) return true;
  for (let idx = 0; idx < segments.length; idx += 1) {
    const seg = segments[idx];
    if (BLOCKED_FS_ENV_SEGMENT_RE.test(seg)) return true;
    const lower = seg.toLowerCase();
    if (lower === '.git' || lower === '.cka') return true;
    // Reject hidden dot-segments inside node_modules except Vite's top-level node_modules/.vite/ cache.
    if (seg.startsWith('.') && !(idx === 0 && seg === '.vite')) {
      return true;
    }
  }
  return false;
}

/**
 * QA P0-1 + SEC-44-01(b): Allowlist /@fs/<absPath> strictly when it resolves via
 * fs.realpathSync inside realpathSync(<worktreeDir>/node_modules) with zero
 * disallowed hidden/dotfile segments and points to an existing regular file.
 */
export function isAllowedWorktreeNodeModulesFsPath(canonicalPathname, { worktreeDir, fsModule = fs } = {}) {
  if (typeof canonicalPathname !== 'string' || !/^\/@fs\//i.test(canonicalPathname)) {
    return false;
  }
  if (typeof worktreeDir !== 'string' || worktreeDir.trim() === '') {
    return false;
  }

  let allowedNodeModulesDir;
  try {
    allowedNodeModulesDir = fsModule.realpathSync(path.join(worktreeDir, 'node_modules'));
  } catch {
    return false;
  }
  const allowedNodeModulesPrefix = allowedNodeModulesDir.endsWith(path.sep)
    ? allowedNodeModulesDir
    : `${allowedNodeModulesDir}${path.sep}`;

  const rawFsSubpath = canonicalPathname.slice('/@fs'.length);
  const candidateAbsPath = path.resolve('/', rawFsSubpath);

  const lexicalNodeModulesDir = path.resolve(worktreeDir, 'node_modules');
  const lexicalPrefix = lexicalNodeModulesDir.endsWith(path.sep)
    ? lexicalNodeModulesDir
    : `${lexicalNodeModulesDir}${path.sep}`;
  if (candidateAbsPath.startsWith(lexicalPrefix)) {
    if (hasDisallowedNodeModulesSegments(candidateAbsPath.slice(lexicalPrefix.length))) {
      return false;
    }
  } else if (candidateAbsPath.startsWith(allowedNodeModulesPrefix)) {
    if (hasDisallowedNodeModulesSegments(candidateAbsPath.slice(allowedNodeModulesPrefix.length))) {
      return false;
    }
  }

  let resolvedRealPath;
  try {
    resolvedRealPath = fsModule.realpathSync(candidateAbsPath);
  } catch {
    return false;
  }

  if (!resolvedRealPath.startsWith(allowedNodeModulesPrefix)) {
    return false;
  }

  const relRealPath = resolvedRealPath.slice(allowedNodeModulesPrefix.length);
  if (hasDisallowedNodeModulesSegments(relRealPath)) {
    return false;
  }

  try {
    if (typeof fsModule.statSync === 'function' && !fsModule.statSync(resolvedRealPath).isFile()) {
      return false;
    }
  } catch {
    return false;
  }

  return true;
}

/**
 * CTG-EDGE-01 + QA P0-1 + SEC-44-01(b): Hard-block Vite dev-filesystem (except strict
 * worktree node_modules realpath allowlist), /@vite/env, /@id/*@fs, and hidden dotfiles.
 */
export function isBlockedTunnelPath(canonicalPathname, { worktreeDir = '', fsModule = fs } = {}) {
  if (typeof canonicalPathname !== 'string' || !canonicalPathname.startsWith('/')) {
    return true;
  }
  for (const pattern of BLOCKED_PREFIX_PATTERNS) {
    if (pattern.test(canonicalPathname)) {
      return true;
    }
  }
  for (const segment of canonicalPathname.split('/')) {
    if (BLOCKED_ENV_SEGMENT_RE.test(segment)) {
      return true;
    }
  }
  if (FS_PREFIX_RE.test(canonicalPathname)) {
    return !isAllowedWorktreeNodeModulesFsPath(canonicalPathname, { worktreeDir, fsModule });
  }
  return false;
}

function serializeUpstreamPath(canonical) {
  const encodedPath = encodeURI(canonical.pathname)
    .replace(/#/g, '%23')
    .replace(/\?/g, '%3F');
  return `${encodedPath}${canonical.search}`;
}

export function extractCookieValue(cookieHeader, targetName) {
  if (typeof cookieHeader !== 'string' || cookieHeader.trim() === '') return null;
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    if (name === targetName) {
      return trimmed.slice(eqIdx + 1).trim();
    }
  }
  return null;
}

export function stripTunnelGateCookie(cookieHeader) {
  if (typeof cookieHeader !== 'string' || cookieHeader.trim() === '') return undefined;
  const kept = [];
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    const name = eqIdx === -1 ? trimmed : trimmed.slice(0, eqIdx).trim();
    if (name === TUNNEL_COOKIE_NAME) continue;
    kept.push(trimmed);
  }
  return kept.length > 0 ? kept.join('; ') : undefined;
}

function getSingleHeader(headers, name) {
  if (!headers) return '';
  const val = headers[name];
  if (Array.isArray(val)) return String(val[0] ?? '').trim();
  if (typeof val === 'string') return val.trim();
  return '';
}

function isCrossSiteForbidden(headers, activeTunnelOrigin, requireOrigin) {
  if (!activeTunnelOrigin) return true;
  const origin = getSingleHeader(headers, 'origin');
  const secFetchSite = getSingleHeader(headers, 'sec-fetch-site').toLowerCase();

  if (requireOrigin) {
    if (!origin || origin !== activeTunnelOrigin) return true;
    if (secFetchSite === 'cross-site') return true;
    return false;
  }

  // GET / HEAD / OPTIONS: reject any non-empty Origin that does not match activeTunnelOrigin
  if (origin !== '' && origin !== activeTunnelOrigin) {
    return true;
  }
  return false;
}

function isFormUrlEncodedContentType(headers) {
  const raw = getSingleHeader(headers, 'content-type').toLowerCase();
  if (!raw) return false;
  const mediaType = raw.split(';', 1)[0].trim();
  return mediaType === 'application/x-www-form-urlencoded';
}

function classifyUnlockPostOrigin(headers, activeTunnelOrigin) {
  if (!activeTunnelOrigin) return { allowed: false, requireCsrf: false };
  const origin = getSingleHeader(headers, 'origin');
  const secFetchSite = getSingleHeader(headers, 'sec-fetch-site').toLowerCase();

  // Always reject cross-site and sibling-subdomain same-site (*.trycloudflare.com shares eTLD+1).
  if (secFetchSite === 'cross-site' || secFetchSite === 'same-site') {
    return { allowed: false, requireCsrf: false };
  }

  // Explicit non-null Origin header must strictly match activeTunnelOrigin.
  if (origin !== '' && origin.toLowerCase() !== 'null') {
    if (origin !== activeTunnelOrigin) {
      return { allowed: false, requireCsrf: false };
    }
    if (secFetchSite !== '' && secFetchSite !== 'same-origin') {
      return { allowed: false, requireCsrf: false };
    }
    return { allowed: true, requireCsrf: false };
  }

  // Origin: null or omitted Origin (WebKit / iOS WebView fallback):
  // Require Sec-Fetch-Site: same-origin, application/x-www-form-urlencoded, and valid HMAC CSRF token.
  if (secFetchSite !== 'same-origin') {
    return { allowed: false, requireCsrf: false };
  }
  if (!isFormUrlEncodedContentType(headers)) {
    return { allowed: false, requireCsrf: false };
  }
  return { allowed: true, requireCsrf: true };
}

function hasViteHmrProtocol(headers) {
  const raw = getSingleHeader(headers, 'sec-websocket-protocol');
  if (!raw) return false;
  return raw
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .some((p) => p === 'vite-hmr');
}

export function mergeProxyResponseHeaders(upstreamHeaders = {}) {
  const hopByHop = new Set(HOP_BY_HOP_REQUEST_HEADERS);
  for (const [rawKey, rawVal] of Object.entries(upstreamHeaders)) {
    if (rawVal === undefined) continue;
    if (rawKey.toLowerCase() !== 'connection') continue;
    const values = Array.isArray(rawVal) ? rawVal : [rawVal];
    for (const val of values) {
      for (const token of String(val).split(',')) {
        const normalized = token.trim().toLowerCase();
        if (normalized) hopByHop.add(normalized);
      }
    }
  }

  const out = {};
  for (const [rawKey, rawVal] of Object.entries(upstreamHeaders)) {
    if (rawVal === undefined) continue;
    const key = rawKey.toLowerCase();
    if (hopByHop.has(key)) continue;
    out[key] = rawVal;
  }

  out['cache-control'] = TUNNEL_SECURITY_HEADERS['cache-control'];
  out['x-content-type-options'] = TUNNEL_SECURITY_HEADERS['x-content-type-options'];
  out['x-frame-options'] = TUNNEL_SECURITY_HEADERS['x-frame-options'];
  out['referrer-policy'] = TUNNEL_SECURITY_HEADERS['referrer-policy'];
  out['x-robots-tag'] = TUNNEL_SECURITY_HEADERS['x-robots-tag'];

  const existingCsp = typeof out['content-security-policy'] === 'string'
    ? out['content-security-policy'].trim()
    : '';
  if (!existingCsp) {
    out['content-security-policy'] = TUNNEL_SECURITY_HEADERS['content-security-policy'];
  } else if (/frame-ancestors\s+[^;]+/i.test(existingCsp)) {
    out['content-security-policy'] = existingCsp.replace(/frame-ancestors\s+[^;]+/i, "frame-ancestors 'none'");
  } else {
    out['content-security-policy'] = `${existingCsp}; frame-ancestors 'none'`;
  }

  return out;
}

function renderUnlockHtml({ errorMessage = '', csrfToken = '', cspNonce } = {}) {
  const validNonce = assertValidCspNonce(cspNonce);
  const safeError = errorMessage
    ? `<p class="err" role="alert">${errorMessage.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`
    : '';
  const safeCsrfInput = csrfToken
    ? `<input type="hidden" name="csrf" value="${csrfToken.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}" />\n      `
    : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>CKA Preview Gate</title>
  <style>
    :root { color-scheme: dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #0d1117; color: #e6edf3; padding: 16px; }
    .card { width: 100%; max-width: 380px; background: #161b22; border: 1px solid #30363d; border-radius: 12px; padding: 24px; box-sizing: border-box; }
    h1 { margin: 0 0 8px; font-size: 1.25rem; }
    p { margin: 0 0 16px; color: #8b949e; font-size: 0.9rem; line-height: 1.45; }
    label { display: block; font-size: 0.85rem; margin-bottom: 6px; color: #c9d1d9; }
    .passphrase-row { display: flex; align-items: stretch; gap: 8px; margin-bottom: 14px; }
    .passphrase-row input { flex: 1 1 auto; min-width: 0; box-sizing: border-box; min-height: 44px; padding: 10px 12px; border-radius: 8px; border: 1px solid #30363d; background: #0d1117; color: #e6edf3; font-size: 16px; }
    .toggle-btn { flex: 0 0 auto; min-width: 44px; min-height: 44px; padding: 0 14px; border-radius: 8px; border: 1px solid #30363d; background: #21262d; color: #c9d1d9; font-weight: 600; font-size: 0.9rem; cursor: pointer; white-space: nowrap; }
    .toggle-btn:hover { background: #30363d; color: #ffffff; }
    .toggle-btn:focus-visible, .passphrase-row input:focus-visible, .submit-btn:focus-visible { outline: 2px solid #58a6ff; outline-offset: 2px; }
    .submit-btn { width: 100%; min-height: 44px; padding: 12px; border-radius: 8px; border: 0; background: #238636; color: #ffffff; font-weight: 600; font-size: 1rem; cursor: pointer; }
    .err { color: #ff7b72; background: #3c1e22; border: 1px solid #6e2b32; border-radius: 8px; padding: 10px 12px; }
  </style>
</head>
<body>
  <main class="card">
    <h1>CKA Stage 4 Preview</h1>
    <p>Enter the preview passphrase to unlock this ephemeral HTTPS tunnel.</p>
    ${safeError}
    <form method="POST" action="${TUNNEL_UNLOCK_PATH}">
      ${safeCsrfInput}<label for="passphrase">Passphrase</label>
      <div class="passphrase-row">
        <input id="passphrase" name="passphrase" type="password" required minlength="1" maxlength="256" autocomplete="current-password" autofocus />
        <button id="toggle-passphrase" class="toggle-btn" type="button" aria-pressed="false" aria-label="Show passphrase" aria-controls="passphrase">Show</button>
      </div>
      <button class="submit-btn" type="submit">Unlock Preview</button>
    </form>
  </main>
  <script nonce="${validNonce}">
    (() => {
      const input = document.getElementById('passphrase');
      const toggle = document.getElementById('toggle-passphrase');
      const form = input && input.form;
      if (!input || !toggle) return;
      const setVisible = (visible) => {
        input.type = visible ? 'text' : 'password';
        toggle.setAttribute('aria-pressed', visible ? 'true' : 'false');
        toggle.setAttribute('aria-label', visible ? 'Hide passphrase' : 'Show passphrase');
        toggle.textContent = visible ? 'Hide' : 'Show';
      };
      toggle.addEventListener('click', () => {
        setVisible(input.type === 'password');
      });
      if (form) {
        form.addEventListener('submit', () => {
          setVisible(false);
        });
      }
      window.addEventListener('pageshow', () => {
        setVisible(false);
      });
    })();
  </script>
</body>
</html>
`;
}

function readBoundedTextBody(req, maxBytes = TUNNEL_UNLOCK_MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader !== undefined) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        reject(Object.assign(new Error('Payload too large.'), { statusCode: 413 }));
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
        reject(Object.assign(new Error('Payload too large.'), { statusCode: 413 }));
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

function writeRawWsError(socket, statusCode, reasonPhrase) {
  if (!socket || socket.destroyed) return;
  try {
    socket.end(
      `HTTP/1.1 ${statusCode} ${reasonPhrase}\r\n` +
      'Connection: close\r\n' +
      'Cache-Control: no-store\r\n' +
      'X-Content-Type-Options: nosniff\r\n' +
      '\r\n'
    );
  } catch {
    // Ignore write failure on already-closed socket.
  }
  socket.destroy();
}

export function createPreviewTunnelProxy(options = {}) {
  const parsedHash = options.parsedHash;
  if (!parsedHash || !Buffer.isBuffer(parsedHash.salt) || !Buffer.isBuffer(parsedHash.hash)) {
    throw new Error('createPreviewTunnelProxy requires a validated parsedHash.');
  }

  const proxyPort = validateProxyPort(options.proxyPort ?? DEFAULT_PREVIEW_TUNNEL_PROXY_PORT, {
    allowZero: Boolean(options.allowZeroPort),
  });
  const webUpstreamHost = options.webUpstreamHost || DEFAULT_WEB_UPSTREAM_HOST;
  const webUpstreamPort = options.webUpstreamPort ?? DEFAULT_WEB_UPSTREAM_PORT;
  const apiUpstreamHost = options.apiUpstreamHost || DEFAULT_API_UPSTREAM_HOST;
  const apiUpstreamPort = options.apiUpstreamPort ?? DEFAULT_API_UPSTREAM_PORT;
  const webHostHeader = options.webHostHeader || `127.0.0.1:${webUpstreamPort}`;
  const apiHostHeader = options.apiHostHeader || `127.0.0.1:${apiUpstreamPort}`;
  const upstreamOrigin = options.upstreamOrigin || `http://127.0.0.1:${webUpstreamPort}`;
  const upstreamReferer = `${upstreamOrigin}/`;
  const hasTerminalSandboxOnDisk = Boolean(options.hasTerminalSandboxOnDisk);
  const worktreeDir = typeof options.worktreeDir === 'string' ? options.worktreeDir : '';
  const fsModule = options.fsModule || fs;

  const maxFailuresPerIp = options.maxFailuresPerIp ?? TUNNEL_LOCKOUT_MAX_FAILURES;
  const lockoutDurationMs = options.lockoutDurationMs ?? TUNNEL_LOCKOUT_DURATION_MS;
  const lockoutMaxEntries = options.lockoutMaxEntries ?? TUNNEL_LOCKOUT_MAX_ENTRIES;
  const maxTotalTunnelFailures = options.maxTotalTunnelFailures ?? TUNNEL_CIRCUIT_BREAKER_FAILURES;
  const maxConcurrentScrypt = options.maxConcurrentScrypt ?? TUNNEL_MAX_CONCURRENT_SCRYPT;
  const cookieMaxAgeSeconds = options.cookieMaxAgeSeconds ?? TUNNEL_COOKIE_MAX_AGE_SECONDS;
  const unlockCsrfTtlMs = options.unlockCsrfTtlMs ?? TUNNEL_UNLOCK_CSRF_TTL_MS;
  const scryptDeriveFn = options.scryptDeriveFn || defaultScryptDerive;
  const now = options.now || (() => Date.now());
  const onCircuitBreaker = typeof options.onCircuitBreaker === 'function' ? options.onCircuitBreaker : null;
  const logger = options.logger || {
    warn: (msg) => console.warn(msg),
    info: (msg) => console.log(msg),
  };

  let ephemeralTunnelSecret = crypto.randomBytes(32);
  let activeTunnelOrigin = options.initialTunnelOrigin
    ? validateTryCloudflareUrl(options.initialTunnelOrigin)
    : null;
  let closed = false;
  let totalTunnelFailures = 0;

  const activeSockets = new Set();
  const sessions = new Map(); // sessionId -> { expiresAtMs }
  const lockouts = new Map(); // hmacHex(ip) -> { failures, lockedUntilMs, updatedAtMs }

  function computeIpKey(req) {
    if (!ephemeralTunnelSecret) return null;
    // CTG-EDGE-02: Trust CF-Connecting-IP ONLY; fallback to socket remoteAddress only if absent. Never read X-Forwarded-For.
    const cfIp = getSingleHeader(req.headers, 'cf-connecting-ip');
    const rawIp = cfIp || String(req.socket?.remoteAddress || 'unknown').trim();
    const normalizedIp = rawIp.toLowerCase();
    return crypto.createHmac('sha256', ephemeralTunnelSecret).update(normalizedIp, 'utf8').digest('hex');
  }

  function evictLockoutsIfFull(nowMs) {
    if (lockouts.size < lockoutMaxEntries) return;
    for (const [key, entry] of lockouts.entries()) {
      if (
        (entry.lockedUntilMs !== null && nowMs >= entry.lockedUntilMs) ||
        nowMs - entry.updatedAtMs >= lockoutDurationMs
      ) {
        lockouts.delete(key);
      }
      if (lockouts.size < lockoutMaxEntries) return;
    }
    while (lockouts.size >= lockoutMaxEntries) {
      const oldestKey = lockouts.keys().next().value;
      if (oldestKey === undefined) break;
      lockouts.delete(oldestKey);
    }
  }

  function issueSessionCookie(nowMs) {
    if (!ephemeralTunnelSecret) return null;
    if (sessions.size >= TUNNEL_SESSION_MAX_ENTRIES) {
      for (const [sid, entry] of sessions.entries()) {
        if (nowMs >= entry.expiresAtMs) sessions.delete(sid);
      }
      while (sessions.size >= TUNNEL_SESSION_MAX_ENTRIES) {
        const oldest = sessions.keys().next().value;
        if (oldest === undefined) break;
        sessions.delete(oldest);
      }
    }
    const sessionId = crypto.randomBytes(32).toString('base64url');
    const sig = crypto.createHmac('sha256', ephemeralTunnelSecret).update(sessionId, 'utf8').digest('base64url');
    sessions.set(sessionId, { expiresAtMs: nowMs + cookieMaxAgeSeconds * 1000 });
    return `${TUNNEL_COOKIE_NAME}=${sessionId}.${sig}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${cookieMaxAgeSeconds}`;
  }

  function verifySessionCookie(req, nowMs) {
    if (!ephemeralTunnelSecret) return false;
    const rawCookieVal = extractCookieValue(req.headers.cookie, TUNNEL_COOKIE_NAME);
    if (!rawCookieVal) return false;
    const parts = rawCookieVal.split('.');
    if (parts.length !== 2) return false;
    const [sessionId, providedSig] = parts;
    if (!sessionId || !providedSig || !BASE64URL_RE.test(sessionId) || !BASE64URL_RE.test(providedSig)) {
      return false;
    }
    const expectedSigBuf = crypto.createHmac('sha256', ephemeralTunnelSecret).update(sessionId, 'utf8').digest();
    const providedSigBuf = Buffer.from(providedSig, 'base64url');
    if (
      providedSigBuf.toString('base64url') !== providedSig ||
      providedSigBuf.length !== expectedSigBuf.length ||
      !crypto.timingSafeEqual(providedSigBuf, expectedSigBuf)
    ) {
      return false;
    }
    const entry = sessions.get(sessionId);
    if (!entry) return false;
    if (nowMs >= entry.expiresAtMs) {
      sessions.delete(sessionId);
      return false;
    }
    return true;
  }

  function issueUnlockCsrfToken(nowMs) {
    if (!ephemeralTunnelSecret || !activeTunnelOrigin) return '';
    const issuedAtMs = Math.floor(nowMs);
    if (!Number.isSafeInteger(issuedAtMs) || issuedAtMs < 0) return '';
    const sig = crypto
      .createHmac('sha256', ephemeralTunnelSecret)
      .update(`unlock-csrf|${activeTunnelOrigin}|${issuedAtMs}`, 'utf8')
      .digest('base64url');
    return `${issuedAtMs}.${sig}`;
  }

  function verifyUnlockCsrfToken(rawToken, nowMs) {
    if (!ephemeralTunnelSecret || !activeTunnelOrigin) return false;
    if (typeof rawToken !== 'string' || rawToken.length === 0 || rawToken.length > 128) {
      return false;
    }
    const parts = rawToken.split('.');
    if (parts.length !== 2) return false;
    const [issuedAtStr, providedSig] = parts;
    if (!/^\d+$/.test(issuedAtStr) || !providedSig || !BASE64URL_RE.test(providedSig)) {
      return false;
    }
    const issuedAtMs = Number(issuedAtStr);
    if (!Number.isSafeInteger(issuedAtMs) || String(issuedAtMs) !== issuedAtStr) {
      return false;
    }
    if (issuedAtMs > nowMs + 5_000 || nowMs - issuedAtMs >= unlockCsrfTtlMs) {
      return false;
    }
    const expectedSigBuf = crypto
      .createHmac('sha256', ephemeralTunnelSecret)
      .update(`unlock-csrf|${activeTunnelOrigin}|${issuedAtStr}`, 'utf8')
      .digest();
    const providedSigBuf = Buffer.from(providedSig, 'base64url');
    if (
      providedSigBuf.toString('base64url') !== providedSig ||
      providedSigBuf.length !== expectedSigBuf.length ||
      !crypto.timingSafeEqual(providedSigBuf, expectedSigBuf)
    ) {
      return false;
    }
    return true;
  }

  function sendTextResponse(res, statusCode, contentType, body, extraHeaders = {}, method = 'GET') {
    const headers = {
      ...TUNNEL_SECURITY_HEADERS,
      'content-type': contentType,
      ...extraHeaders,
    };
    res.writeHead(statusCode, headers);
    res.end(method === 'HEAD' ? '' : body);
  }

  function sendJsonResponse(res, statusCode, payload, extraHeaders = {}, method = 'GET') {
    sendTextResponse(
      res,
      statusCode,
      'application/json; charset=utf-8',
      `${JSON.stringify(payload)}\n`,
      extraHeaders,
      method
    );
  }

  function sendUnlockForm(res, statusCode, { errorMessage = '', extraHeaders = {}, method = 'GET' } = {}) {
    const csrfToken = issueUnlockCsrfToken(now());
    const cspNonce = crypto.randomBytes(16).toString('base64');
    sendTextResponse(
      res,
      statusCode,
      'text/html; charset=utf-8',
      renderUnlockHtml({ errorMessage, csrfToken, cspNonce }),
      {
        'content-security-policy': buildUnlockPageCsp(cspNonce),
        ...extraHeaders,
      },
      method
    );
  }

  async function handleUnlockPost(req, res) {
    if (closed || !ephemeralTunnelSecret || !activeTunnelOrigin) {
      sendJsonResponse(res, 403, { error: 'TUNNEL_CLOSED' });
      return;
    }

    const originCheck = classifyUnlockPostOrigin(req.headers, activeTunnelOrigin);
    if (!originCheck.allowed) {
      sendJsonResponse(res, 403, { error: 'ORIGIN_FORBIDDEN' });
      return;
    }

    let rawBody;
    try {
      rawBody = await readBoundedTextBody(req, TUNNEL_UNLOCK_MAX_BODY_BYTES);
    } catch (error) {
      if (error?.statusCode === 413) {
        sendJsonResponse(res, 413, { error: 'PAYLOAD_TOO_LARGE' });
        return;
      }
      sendJsonResponse(res, 400, { error: 'INVALID_REQUEST' });
      return;
    }

    const nowMs = now();
    const params = new URLSearchParams(rawBody);
    const csrfValues = params.getAll('csrf');
    if (originCheck.requireCsrf || csrfValues.length > 0) {
      if (csrfValues.length !== 1 || !verifyUnlockCsrfToken(csrfValues[0], nowMs)) {
        sendJsonResponse(res, 403, { error: 'ORIGIN_FORBIDDEN' });
        return;
      }
    }

    const ipKey = computeIpKey(req);
    if (!ipKey) {
      sendJsonResponse(res, 403, { error: 'TUNNEL_CLOSED' });
      return;
    }

    const existing = lockouts.get(ipKey);
    if (existing && existing.lockedUntilMs !== null) {
      if (nowMs < existing.lockedUntilMs) {
        const retryAfter = Math.max(1, Math.ceil((existing.lockedUntilMs - nowMs) / 1000));
        sendJsonResponse(
          res,
          429,
          { error: 'TOO_MANY_ATTEMPTS', retryAfterSeconds: retryAfter },
          { 'retry-after': String(retryAfter) }
        );
        return;
      }
      lockouts.delete(ipKey);
    }

    if (processInFlightScrypt >= maxConcurrentScrypt) {
      sendJsonResponse(
        res,
        429,
        { error: 'UNLOCK_BUSY' },
        { 'retry-after': '2' }
      );
      return;
    }

    const candidatePassphrase = params.get('passphrase') ?? '';
    const byteLen = Buffer.byteLength(candidatePassphrase, 'utf8');
    const lengthValid = byteLen >= TUNNEL_PASSPHRASE_MIN_BYTES && byteLen <= TUNNEL_PASSPHRASE_MAX_BYTES;

    let verified = false;
    processInFlightScrypt += 1;
    try {
      if (lengthValid) {
        verified = await verifyScryptPassphrase(candidatePassphrase, parsedHash, scryptDeriveFn);
      } else {
        // Constant-time dummy async scrypt parity for out-of-range passphrase lengths (CTG-EDGE-02).
        const maxmem = effectiveOpenSslMaxMem(parsedHash.N, parsedHash.r, parsedHash.p);
        await scryptDeriveFn('cka-dummy-passphrase-timing-parity', parsedHash.salt, TUNNEL_SCRYPT_KEYLEN, {
          N: parsedHash.N,
          r: parsedHash.r,
          p: parsedHash.p,
          maxmem,
        });
        verified = false;
      }
    } catch {
      verified = false;
    } finally {
      processInFlightScrypt = Math.max(0, processInFlightScrypt - 1);
    }

    if (closed || !ephemeralTunnelSecret) {
      sendJsonResponse(res, 403, { error: 'TUNNEL_CLOSED' });
      return;
    }

    const postCheckNowMs = now();
    if (verified) {
      lockouts.delete(ipKey);
      const setCookie = issueSessionCookie(postCheckNowMs);
      if (!setCookie) {
        sendJsonResponse(res, 403, { error: 'TUNNEL_CLOSED' });
        return;
      }
      res.writeHead(303, {
        ...TUNNEL_SECURITY_HEADERS,
        location: '/',
        'set-cookie': setCookie,
      });
      res.end();
      return;
    }

    // Record failure per IP HMAC key (bounded <= 4096) and global circuit breaker (>= 25)
    let entry = lockouts.get(ipKey);
    if (!entry) {
      evictLockoutsIfFull(postCheckNowMs);
      entry = { failures: 0, lockedUntilMs: null, updatedAtMs: postCheckNowMs };
      lockouts.set(ipKey, entry);
    }
    entry.failures += 1;
    entry.updatedAtMs = postCheckNowMs;
    totalTunnelFailures += 1;

    if (totalTunnelFailures >= maxTotalTunnelFailures) {
      logger.warn(
        `[WARN: CLOUDFLARE_TUNNEL_CIRCUIT_BREAKER] Reached ${maxTotalTunnelFailures} failed unlock attempts; tearing down preview tunnel.`
      );
      const retryAfter = Math.ceil(lockoutDurationMs / 1000);
      res.writeHead(429, {
        ...TUNNEL_SECURITY_HEADERS,
        'content-type': 'application/json; charset=utf-8',
        'retry-after': String(retryAfter),
      });
      res.end(`${JSON.stringify({ error: 'TUNNEL_CIRCUIT_BREAKER_TRIPPED' })}\n`, () => {
        if (onCircuitBreaker) {
          onCircuitBreaker('circuit_breaker_25_failures');
        } else {
          void close('circuit_breaker_25_failures');
        }
      });
      return;
    }

    if (entry.failures >= maxFailuresPerIp) {
      entry.lockedUntilMs = postCheckNowMs + lockoutDurationMs;
      const retryAfter = Math.max(1, Math.ceil(lockoutDurationMs / 1000));
      sendJsonResponse(
        res,
        429,
        { error: 'TOO_MANY_ATTEMPTS', retryAfterSeconds: retryAfter },
        { 'retry-after': String(retryAfter) }
      );
      return;
    }

    sendUnlockForm(res, 401, { errorMessage: 'Invalid passphrase. Please try again.' });
  }

  function proxyHttpUpstream(req, res, canonical) {
    const isApi = canonical.pathname === '/api' || canonical.pathname.startsWith('/api/');
    const targetHost = isApi ? apiUpstreamHost : webUpstreamHost;
    const targetPort = isApi ? apiUpstreamPort : webUpstreamPort;
    const hostHeader = isApi ? apiHostHeader : webHostHeader;

    const forwardedHeaders = {};
    for (const [rawKey, rawVal] of Object.entries(req.headers)) {
      if (rawVal === undefined) continue;
      const key = rawKey.toLowerCase();
      if (HOP_BY_HOP_REQUEST_HEADERS.has(key) || STRIPPED_UPSTREAM_HEADERS.has(key)) continue;
      if (key === 'host' || key === 'cookie' || key === 'origin' || key === 'referer') continue;
      forwardedHeaders[key] = rawVal;
    }

    forwardedHeaders.host = hostHeader;

    const strippedCookie = stripTunnelGateCookie(req.headers.cookie);
    if (strippedCookie) {
      forwardedHeaders.cookie = strippedCookie;
    }
    if (req.headers.origin !== undefined) {
      forwardedHeaders.origin = upstreamOrigin;
    }
    if (req.headers.referer !== undefined) {
      forwardedHeaders.referer = upstreamReferer;
    }

    const proxyReq = http.request(
      {
        hostname: targetHost,
        port: targetPort,
        method: req.method,
        path: serializeUpstreamPath(canonical),
        headers: forwardedHeaders,
      },
      (proxyRes) => {
        const mergedHeaders = mergeProxyResponseHeaders(proxyRes.headers);
        res.writeHead(proxyRes.statusCode || 502, mergedHeaders);
        proxyRes.pipe(res);
      }
    );

    proxyReq.on('error', () => {
      if (!res.headersSent) {
        sendJsonResponse(res, 502, { error: 'UPSTREAM_UNAVAILABLE' }, {}, (req.method || 'GET').toUpperCase());
      } else {
        res.destroy();
      }
    });

    req.on('aborted', () => {
      proxyReq.destroy();
    });

    req.pipe(proxyReq);
  }

  async function handleHttpRequest(req, res) {
    const method = (req.method || 'GET').toUpperCase();

    // 1. CTG-EDGE-01: Strict URL canonicalization before anything else
    const canonical = canonicalizeTunnelRequestTarget(req.url || '');
    if (!canonical) {
      sendJsonResponse(res, 400, { error: 'BAD_REQUEST' }, {}, method);
      return;
    }

    // 2. CTG-EDGE-01 + QA P0-1 + SEC-44-01(b): Hard-block Vite dev filesystem (outside worktree node_modules) & hidden dotfiles (404)
    if (isBlockedTunnelPath(canonical.pathname, { worktreeDir, fsModule })) {
      sendJsonResponse(res, 404, { error: 'NOT_FOUND' }, {}, method);
      return;
    }

    // 3. CTG-EDGE-01: Serve static /robots.txt without auth (GET/HEAD)
    if (canonical.pathname === '/robots.txt' && (method === 'GET' || method === 'HEAD')) {
      if (activeTunnelOrigin && isCrossSiteForbidden(req.headers, activeTunnelOrigin, false)) {
        sendJsonResponse(res, 403, { error: 'ORIGIN_FORBIDDEN' }, {}, method);
        return;
      }
      sendTextResponse(res, 200, 'text/plain; charset=utf-8', 'User-agent: *\nDisallow: /\n', {}, method);
      return;
    }

    // 4. Fail closed if tunnel is closed or origin not yet assigned
    if (closed || !ephemeralTunnelSecret || !activeTunnelOrigin) {
      sendJsonResponse(res, 503, { error: 'TUNNEL_NOT_READY' }, {}, method);
      return;
    }

    // 5. CTG-EDGE-02: Unlock endpoint
    if (canonical.pathname === TUNNEL_UNLOCK_PATH) {
      if (method === 'POST') {
        await handleUnlockPost(req, res);
        return;
      }
      if (method === 'GET' || method === 'HEAD') {
        if (isCrossSiteForbidden(req.headers, activeTunnelOrigin, false)) {
          sendJsonResponse(res, 403, { error: 'ORIGIN_FORBIDDEN' }, {}, method);
          return;
        }
        sendUnlockForm(res, 401, { method });
        return;
      }
      sendJsonResponse(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { allow: 'GET, HEAD, POST' }, method);
      return;
    }

    // 6. CTG-EDGE-03 + SEC-44-02: Strict Origin & Sec-Fetch-Site enforcement (GET/HEAD-only safe reads)
    const isSafeRead = method === 'GET' || method === 'HEAD';
    if (isCrossSiteForbidden(req.headers, activeTunnelOrigin, !isSafeRead)) {
      sendJsonResponse(res, 403, { error: 'ORIGIN_FORBIDDEN' }, {}, method);
      return;
    }

    // 7. CTG-EDGE-03: Require valid __Host-cka_tunnel_gate session cookie on every other path
    const authenticated = verifySessionCookie(req, now());
    if (!authenticated) {
      const isApi = canonical.pathname === '/api' || canonical.pathname.startsWith('/api/');
      if (isApi || (method !== 'GET' && method !== 'HEAD')) {
        sendJsonResponse(res, 401, { error: 'TUNNEL_AUTH_REQUIRED' }, {}, method);
        return;
      }
      sendUnlockForm(res, 401, { method });
      return;
    }

    // 8. Authenticated upstream proxy to 127.0.0.1:5174 (/api*) or 127.0.0.1:5173 (SPA)
    proxyHttpUpstream(req, res, canonical);
  }

  function handleUpgrade(req, socket, head) {
    activeSockets.add(socket);
    socket.once('close', () => activeSockets.delete(socket));

    // 1. CTG-EDGE-01: Strict URL canonicalization
    const canonical = canonicalizeTunnelRequestTarget(req.url || '');
    if (!canonical) {
      writeRawWsError(socket, 400, 'Bad Request');
      return;
    }

    // 2. CTG-EDGE-01: Hard-block hidden/Vite dev paths
    if (isBlockedTunnelPath(canonical.pathname, { worktreeDir, fsModule })) {
      writeRawWsError(socket, 404, 'Not Found');
      return;
    }

    // 3. CTG-EDGE-01: Strictly restrict WS to /ws/terminal and block vite-hmr
    if (hasViteHmrProtocol(req.headers) || canonical.pathname !== '/ws/terminal') {
      writeRawWsError(socket, 403, 'Forbidden');
      return;
    }

    // 4. Fail closed if tunnel closed or origin unassigned
    if (closed || !ephemeralTunnelSecret || !activeTunnelOrigin) {
      writeRawWsError(socket, 503, 'Service Unavailable');
      return;
    }

    // 5. CTG-EDGE-03: Strict Origin === activeTunnelOrigin and Sec-Fetch-Site !== cross-site
    if (isCrossSiteForbidden(req.headers, activeTunnelOrigin, true)) {
      writeRawWsError(socket, 403, 'Forbidden');
      return;
    }

    // 6. CTG-EDGE-03: Require valid __Host-cka_tunnel_gate session cookie
    if (!verifySessionCookie(req, now())) {
      writeRawWsError(socket, 401, 'Unauthorized');
      return;
    }

    // 7. CTG-EDGE-04: Fail closed on /ws/terminal if terminalSandbox.ts is absent on disk
    if (!hasTerminalSandboxOnDisk) {
      writeRawWsError(socket, 403, 'Forbidden');
      return;
    }

    // 8. Raw TCP duplex WS relay to 127.0.0.1:5174 with normalized headers
    const upstreamSocket = net.connect({ host: apiUpstreamHost, port: apiUpstreamPort });
    activeSockets.add(upstreamSocket);
    upstreamSocket.once('close', () => activeSockets.delete(upstreamSocket));

    const headerLines = [`GET ${serializeUpstreamPath(canonical)} HTTP/1.1`];
    const allowedForwardHeaders = [
      'upgrade',
      'connection',
      'sec-websocket-key',
      'sec-websocket-version',
      'sec-websocket-extensions',
      'sec-websocket-protocol',
      'user-agent',
    ];
    headerLines.push(`Host: ${apiHostHeader}`);
    headerLines.push(`Origin: ${upstreamOrigin}`);
    headerLines.push(`Referer: ${upstreamReferer}`);

    const strippedCookie = stripTunnelGateCookie(req.headers.cookie);
    if (strippedCookie && !/[\r\n]/.test(strippedCookie)) {
      headerLines.push(`Cookie: ${strippedCookie}`);
    }

    for (const key of allowedForwardHeaders) {
      const val = getSingleHeader(req.headers, key);
      if (!val || /[\r\n]/.test(val)) continue;
      headerLines.push(`${key}: ${val}`);
    }

    upstreamSocket.once('connect', () => {
      if (closed || socket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      upstreamSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`);
      if (head && head.length > 0) {
        upstreamSocket.write(head);
      }
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
    });

    upstreamSocket.on('error', () => {
      if (!socket.destroyed) {
        writeRawWsError(socket, 502, 'Bad Gateway');
      }
      upstreamSocket.destroy();
    });

    socket.on('error', () => {
      upstreamSocket.destroy();
    });
    socket.on('close', () => {
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    });
    upstreamSocket.on('close', () => {
      if (!socket.destroyed) socket.destroy();
    });
  }

  const server = http.createServer((req, res) => {
    handleHttpRequest(req, res).catch(() => {
      if (!res.headersSent) {
        sendJsonResponse(res, 500, { error: 'INTERNAL_ERROR' });
      }
    });
  });

  server.on('connection', (socket) => {
    activeSockets.add(socket);
    socket.once('close', () => activeSockets.delete(socket));
  });

  server.on('upgrade', handleUpgrade);

  let boundPort = null;
  let closePromise = null;

  function wipeSecrets() {
    if (ephemeralTunnelSecret) {
      ephemeralTunnelSecret.fill(0);
      ephemeralTunnelSecret = null;
    }
    sessions.clear();
    lockouts.clear();
    totalTunnelFailures = 0;
    activeTunnelOrigin = null;
  }

  async function close() {
    if (closePromise) return closePromise;
    closed = true;
    wipeSecrets();
    for (const socket of activeSockets) {
      try {
        socket.destroy();
      } catch {
        // Ignore socket destroy error.
      }
    }
    activeSockets.clear();
    closePromise = new Promise((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });
    return closePromise;
  }

  return {
    server,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(proxyPort, DEFAULT_PREVIEW_TUNNEL_PROXY_HOST, () => {
          server.off('error', reject);
          const addr = server.address();
          boundPort = typeof addr === 'object' && addr ? addr.port : proxyPort;
          resolve({ host: DEFAULT_PREVIEW_TUNNEL_PROXY_HOST, port: boundPort });
        });
      }),
    close,
    setActiveTunnelOrigin: (origin) => {
      const valid = validateTryCloudflareUrl(origin);
      if (!valid) {
        throw new Error('Refusing invalid trycloudflare.com tunnel origin.');
      }
      activeTunnelOrigin = valid;
    },
    getActiveTunnelOrigin: () => activeTunnelOrigin,
    getBoundPort: () => boundPort,
    isSecretWiped: () => ephemeralTunnelSecret === null,
    getStats: () => ({
      activeSocketCount: activeSockets.size,
      sessionCount: sessions.size,
      lockoutCount: lockouts.size,
      totalTunnelFailures,
      hasTerminalSandboxOnDisk,
      inFlightScrypt: processInFlightScrypt,
      closed,
    }),
  };
}

export function createPreviewTunnelController(options = {}) {
  const spawnImpl = options.spawnImpl || spawnChild;
  const killImpl = options.killImpl || ((pid, signal) => process.kill(pid, signal));
  const fsModule = options.fsModule || fs;
  const now = options.now || (() => Date.now());
  const sleep = options.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const fetchImpl = options.fetchImpl || fetch;
  const scryptDeriveFn = options.scryptDeriveFn || defaultScryptDerive;
  const startupTimeoutMs = options.startupTimeoutMs ?? TUNNEL_STARTUP_TIMEOUT_MS;
  const readinessPollMs = Math.max(10, options.readinessPollMs ?? TUNNEL_READINESS_POLL_MS);
  const maxTtlMs = options.maxTtlMs ?? TUNNEL_MAX_TTL_MS;
  const stopGraceMs = options.stopGraceMs ?? TUNNEL_STOP_GRACE_MS;
  const proxyPort = options.proxyPort;
  const allowZeroProxyPort = Boolean(options.allowZeroProxyPort);
  const webUpstreamHost = options.webUpstreamHost || DEFAULT_WEB_UPSTREAM_HOST;
  const webUpstreamPort = options.webUpstreamPort ?? DEFAULT_WEB_UPSTREAM_PORT;
  const apiUpstreamHost = options.apiUpstreamHost || DEFAULT_API_UPSTREAM_HOST;
  const apiUpstreamPort = options.apiUpstreamPort ?? DEFAULT_API_UPSTREAM_PORT;
  const webHostHeader = options.webHostHeader || `127.0.0.1:${webUpstreamPort}`;
  const apiHostHeader = options.apiHostHeader || `127.0.0.1:${apiUpstreamPort}`;
  const upstreamOrigin = options.upstreamOrigin || `http://127.0.0.1:${webUpstreamPort}`;
  const maxFailuresPerIp = options.maxFailuresPerIp ?? TUNNEL_LOCKOUT_MAX_FAILURES;
  const lockoutDurationMs = options.lockoutDurationMs ?? TUNNEL_LOCKOUT_DURATION_MS;
  const maxTotalTunnelFailures = options.maxTotalTunnelFailures ?? TUNNEL_CIRCUIT_BREAKER_FAILURES;
  const cloudflaredBinOverride = options.cloudflaredBin;
  const onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;
  const logger = options.logger || {
    info: (msg) => console.log(msg),
    warn: (msg) => console.warn(msg),
    error: (msg) => console.error(msg),
  };

  let activeProxy = null;
  let activeCloudflared = null;
  let ttlTimer = null;
  let stopInFlight = null;

  const state = {
    tunnelStatus: 'inactive',
    tunnelUrl: null,
    proxyPort: null,
    hasTerminalSandboxOnDisk: false,
  };

  function emitState(nextStatus, nextUrl) {
    state.tunnelStatus = nextStatus;
    state.tunnelUrl = nextUrl;
    if (onStateChange) {
      onStateChange({ tunnelStatus: state.tunnelStatus, tunnelUrl: state.tunnelUrl });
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

  async function terminateCloudflared(tracker) {
    if (!tracker || tracker.exited) return;
    if (Number.isInteger(tracker.pid) && tracker.pid > 1) {
      safeKill(tracker.pid, 'SIGTERM');
      const deadline = now() + stopGraceMs;
      while (!tracker.exited && now() < deadline) {
        await sleep(Math.min(50, stopGraceMs));
      }
      if (!tracker.exited) {
        safeKill(tracker.pid, 'SIGKILL');
        await sleep(Math.min(50, stopGraceMs));
      }
    } else if (typeof tracker.child?.kill === 'function') {
      try {
        tracker.child.kill('SIGTERM');
      } catch {
        // Ignore kill error.
      }
    }
  }

  async function stop(reason = 'stopped') {
    if (stopInFlight) {
      await stopInFlight;
      return;
    }
    const runStop = async () => {
      if (ttlTimer) {
        clearTimeout(ttlTimer);
        ttlTimer = null;
      }

      const proxyToClose = activeProxy;
      const cfToStop = activeCloudflared;
      activeProxy = null;
      activeCloudflared = null;
      state.proxyPort = null;

      await Promise.all([
        proxyToClose ? proxyToClose.close(reason) : Promise.resolve(),
        terminateCloudflared(cfToStop),
      ]);

      const nextStatus =
        reason === 'circuit_breaker_25_failures'
          ? 'circuit_breaker'
          : reason === 'ttl_expired'
            ? 'ttl_expired'
            : reason === 'disabled'
              ? 'disabled'
              : reason === 'skipped'
                ? 'skipped'
                : reason === 'unavailable'
                  ? 'unavailable'
                  : 'inactive';
      emitState(nextStatus, null);
    };

    stopInFlight = runStop().finally(() => {
      stopInFlight = null;
    });
    await stopInFlight;
  }

  function waitForCloudflaredReady(child, tracker) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let stdoutBuf = '';
      let stderrBuf = '';
      let assignedUrl = null;
      let metricsPort = null;
      let registeredInLog = false;
      let pollTimer = null;
      let timer = null;
      let polling = false;
      const deadline = now() + startupTimeoutMs;

      const cleanupListeners = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (pollTimer) {
          clearTimeout(pollTimer);
          pollTimer = null;
        }
        child?.stdout?.off?.('data', onStdout);
        child?.stderr?.off?.('data', onStderr);
        child?.off?.('error', onError);
        child?.off?.('exit', onExit);
        // Drain cloudflared stdio after startup completes so pipe buffers never stall the child.
        child?.stdout?.resume?.();
        child?.stderr?.resume?.();
      };

      const finish = (err, url) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        if (err) reject(err);
        else resolve(url);
      };

      const scheduleNextPoll = () => {
        if (settled || pollTimer || metricsPort === null) return;
        pollTimer = setTimeout(() => {
          pollTimer = null;
          void pollMetricsReady();
        }, readinessPollMs);
        if (typeof pollTimer.unref === 'function') pollTimer.unref();
      };

      const pollMetricsReady = async () => {
        if (settled || polling || metricsPort === null) return;
        polling = true;
        try {
          const remainingMs = Math.max(50, deadline - now());
          const ready = await probeCloudflaredReady(metricsPort, {
            fetchImpl,
            timeoutMs: Math.min(TUNNEL_READY_REQUEST_TIMEOUT_MS, remainingMs),
          });
          if (settled) return;
          if (ready && assignedUrl) {
            finish(null, assignedUrl);
            return;
          }
          scheduleNextPoll();
        } finally {
          polling = false;
        }
      };

      const evaluateReadiness = () => {
        if (settled) return;
        if (metricsPort !== null) {
          void pollMetricsReady();
          return;
        }
        if (assignedUrl && registeredInLog) {
          finish(null, assignedUrl);
        }
      };

      const inspectLine = (line) => {
        if (!assignedUrl) {
          const found = extractTryCloudflareUrlFromOutput(line);
          if (found) assignedUrl = found;
        }
        if (metricsPort === null) {
          const parsedPort = extractCloudflaredMetricsPort(line);
          if (parsedPort !== null) metricsPort = parsedPort;
        }
        if (!registeredInLog && extractCloudflaredRegisteredFromOutput(line)) {
          registeredInLog = true;
        }
      };

      const scanBuffer = (buf) => {
        const lines = buf.split(/\r?\n/);
        const remainder = lines.pop() ?? '';
        for (const line of lines) {
          inspectLine(line);
        }
        if (remainder) {
          inspectLine(remainder);
        }
        evaluateReadiness();
        // Cap retained buffer length so noisy output never grows unbounded
        return remainder.slice(-1024);
      };

      const onStdout = (chunk) => {
        if (settled) return;
        stdoutBuf = scanBuffer(stdoutBuf + String(chunk));
      };
      const onStderr = (chunk) => {
        if (settled) return;
        stderrBuf = scanBuffer(stderrBuf + String(chunk));
      };
      const onError = (error) => {
        tracker.exited = true;
        finish(new Error(`cloudflared spawn error: ${error?.code || error?.message || 'unknown'}`));
      };
      const onExit = (code, signal) => {
        tracker.exited = true;
        finish(new Error(`cloudflared exited before tunnel became ready (code=${code}, signal=${signal || 'none'}).`));
      };

      child?.stdout?.on?.('data', onStdout);
      child?.stderr?.on?.('data', onStderr);
      child?.once?.('error', onError);
      child?.once?.('exit', onExit);

      timer = setTimeout(() => {
        const stage = assignedUrl ? 'cloudflared edge connection readiness' : 'cloudflared tunnel URL';
        finish(new Error(`Timed out after ${startupTimeoutMs}ms waiting for ${stage}.`));
      }, startupTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
  }

  async function start({ baseEnv = process.env, primaryRepoDir, worktreeDir }) {
    await stop('restart');

    const primaryEnvPath = primaryRepoDir ? path.join(primaryRepoDir, '.env') : '';

    if (!isCloudflareTunnelEnabled({ env: baseEnv, primaryEnvPath, fsModule })) {
      logger.warn('[WARN: CLOUDFLARE_TUNNEL_SKIPPED] CLOUDFLARE_PREVIEW_TUNNEL_ENABLED=false; serving localhost preview only.');
      emitState('disabled', null);
      return { status: 'disabled', url: null };
    }

    const hashResolution = resolveTunnelPassphraseHash({ env: baseEnv, primaryEnvPath, fsModule });
    if (!hashResolution.valid || !hashResolution.parsed) {
      logger.warn(
        `[WARN: CLOUDFLARE_TUNNEL_SKIPPED] ${redactTunnelLogText(hashResolution.reason || 'Valid scrypt passphrase hash required.')} Serving localhost preview only.`
      );
      emitState('skipped', null);
      return { status: 'skipped', url: null };
    }

    const cloudflaredPath = resolveCloudflaredBinary({
      cloudflaredBin: cloudflaredBinOverride,
      env: baseEnv,
      fsModule,
    });
    if (!cloudflaredPath) {
      logger.warn('[WARN: CLOUDFLARE_TUNNEL_UNAVAILABLE] cloudflared binary not found; serving localhost preview only.');
      emitState('unavailable', null);
      return { status: 'unavailable', url: null };
    }

    const sandboxPath = path.join(worktreeDir, 'packages', 'backend', 'src', 'terminalSandbox.ts');
    const hasTerminalSandboxOnDisk = fsModule.existsSync(sandboxPath);
    state.hasTerminalSandboxOnDisk = hasTerminalSandboxOnDisk;

    const resolvedProxyPort = validateProxyPort(
      proxyPort ?? baseEnv.PREVIEW_TUNNEL_PROXY_PORT ?? DEFAULT_PREVIEW_TUNNEL_PROXY_PORT,
      { allowZero: allowZeroProxyPort }
    );

    const proxy = createPreviewTunnelProxy({
      parsedHash: hashResolution.parsed,
      proxyPort: resolvedProxyPort,
      allowZeroPort: allowZeroProxyPort,
      webUpstreamHost,
      webUpstreamPort,
      apiUpstreamHost,
      apiUpstreamPort,
      webHostHeader,
      apiHostHeader,
      upstreamOrigin,
      hasTerminalSandboxOnDisk,
      worktreeDir,
      fsModule,
      maxFailuresPerIp,
      lockoutDurationMs,
      maxTotalTunnelFailures,
      scryptDeriveFn,
      now,
      logger,
      onCircuitBreaker: (reason) => {
        void stop(reason);
      },
    });

    let bound;
    try {
      bound = await proxy.listen();
      activeProxy = proxy;
      state.proxyPort = bound.port;
    } catch (error) {
      await proxy.close('listen_failed');
      logger.warn(
        `[WARN: CLOUDFLARE_TUNNEL_UNAVAILABLE] Failed to bind loopback tunnel proxy: ${redactTunnelLogText(error?.message || error)}`
      );
      emitState('unavailable', null);
      return { status: 'unavailable', url: null };
    }

    const cfArgs = buildCloudflaredArgs(bound.port);
    const cfEnv = buildScrubbedCloudflaredEnv(baseEnv);

    let child;
    try {
      child = spawnImpl(cloudflaredPath, cfArgs, {
        env: cfEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      });
    } catch (error) {
      await stop('unavailable');
      logger.warn(
        `[WARN: CLOUDFLARE_TUNNEL_UNAVAILABLE] Failed to spawn cloudflared: ${redactTunnelLogText(error?.message || error)}`
      );
      return { status: 'unavailable', url: null };
    }

    const tracker = {
      pid: child?.pid ?? null,
      child,
      exited: false,
    };
    activeCloudflared = tracker;

    let assignedUrl;
    try {
      assignedUrl = await waitForCloudflaredReady(child, tracker);
    } catch (error) {
      await stop('unavailable');
      logger.warn(
        `[WARN: CLOUDFLARE_TUNNEL_UNAVAILABLE] ${redactTunnelLogText(error?.message || error)} Serving localhost preview only.`
      );
      return { status: 'unavailable', url: null };
    }

    const validatedUrl = validateTryCloudflareUrl(assignedUrl);
    if (!validatedUrl) {
      await stop('unavailable');
      logger.warn('[WARN: CLOUDFLARE_TUNNEL_UNAVAILABLE] Assigned tunnel URL failed strict trycloudflare.com validation.');
      return { status: 'unavailable', url: null };
    }

    // Monitor unexpected cloudflared exit after startup so proxy never stays orphaned
    child?.once?.('exit', () => {
      tracker.exited = true;
      if (activeCloudflared === tracker) {
        logger.warn('[WARN: CLOUDFLARE_TUNNEL_UNAVAILABLE] cloudflared exited unexpectedly; tearing down loopback proxy.');
        void stop('unavailable');
      }
    });

    proxy.setActiveTunnelOrigin(validatedUrl);

    ttlTimer = setTimeout(() => {
      logger.warn('[WARN: CLOUDFLARE_TUNNEL_TTL_EXPIRED] Preview tunnel reached max TTL (65m); tearing down.');
      void stop('ttl_expired');
    }, maxTtlMs);
    if (typeof ttlTimer.unref === 'function') {
      ttlTimer.unref();
    }

    emitState('active', validatedUrl);
    return { status: 'active', url: validatedUrl, proxyPort: bound.port };
  }

  return {
    start,
    stop,
    getState: () => ({ ...state }),
    getActiveProxy: () => activeProxy,
  };
}
