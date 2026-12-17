/**
 * Server-enforced Admin Passphrase Lock Screen & pluggable LockscreenStore.
 *
 * Uses only Node built-ins (`node:crypto`, global `fetch`, `AbortSignal.timeout`)
 * and zero external dependencies.
 *
 * Security invariants:
 * - `CKA_LOCKSCREEN_ENABLED`, `CKA_LOCKSCREEN_PASSPHRASE_HASH`,
 *   `CKA_LOCKSCREEN_SIGNING_SECRET`, and `CKA_AUTH_ALLOWED_EMAILS` are strictly
 *   env-only trust anchors; KV can only tighten (`emergency_freeze`, lower TTL).
 * - Steady-state requests (`GET /api/lockscreen/status`, `POST /api/lockscreen/lock`,
 *   locked `423` / WS `1008`, unlocked verified API calls) execute 0 DB/KV queries.
 * - Passphrase verification uses async `node:crypto.scrypt` ONLY (never `scryptSync`),
 *   bounded by a process-wide KDF concurrency semaphore (`max = 2` in-flight).
 * - Only `sha256Hex('lockscreen-ip:' + ip)` is stored; raw IPs, passphrases, cookies,
 *   hashes, DSNs, and Upstash tokens are never persisted or logged.
 */

import {
  createHmac,
  randomBytes,
  scrypt as cryptoScrypt,
  timingSafeEqual,
} from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

import { isHttpsRequest, type FetchLike } from './auth/google.ts';
import { sha256Hex, timingSafeEqualStrings } from './crypto.ts';
import {
  NeonSchemaBootstrapper,
  assertAllowedNeonSchema,
  type PgPoolLike,
} from './neonBoundary.ts';
import {
  assertDistinctSigningSecrets,
  requireStrongSecret,
  type NeonSchema,
} from './productionBoundary.ts';
import type { Store } from './store.ts';

export const LOCKSCREEN_COOKIE_NAME = 'cka_unlock';
export const LOCKSCREEN_DEFAULT_TTL_SECONDS = 28_800; // 8 hours
export const LOCKSCREEN_MIN_TTL_SECONDS = 60;
export const LOCKSCREEN_MAX_TTL_SECONDS = 86_400;
export const LOCKSCREEN_KV_MIN_TTL_SECONDS = 300;
export const LOCKSCREEN_KV_MAX_TTL_SECONDS = 86_400;

export const LOCKSCREEN_MIN_PASSPHRASE_CHARS = 16;
export const LOCKSCREEN_MAX_PASSPHRASE_BYTES = 256;

export const LOCKSCREEN_SCRYPT_MIN_N = 16_384;
export const LOCKSCREEN_SCRYPT_MAX_N = 65_536;
export const LOCKSCREEN_SCRYPT_MIN_R = 8;
export const LOCKSCREEN_SCRYPT_MAX_R = 16;
export const LOCKSCREEN_SCRYPT_MIN_P = 1;
export const LOCKSCREEN_SCRYPT_MAX_P = 2;
export const LOCKSCREEN_SCRYPT_MAX_MEM_BYTES = 64 * 1024 * 1024; // 64 MiB
export const LOCKSCREEN_SCRYPT_KEYLEN = 32;
export const LOCKSCREEN_SCRYPT_MIN_SALT_BYTES = 16;
export const LOCKSCREEN_SCRYPT_MAX_SALT_BYTES = 32;
export const LOCKSCREEN_DEFAULT_SCRYPT_N = 16_384;
export const LOCKSCREEN_DEFAULT_SCRYPT_R = 8;
export const LOCKSCREEN_DEFAULT_SCRYPT_P = 1;

export const LOCKSCREEN_BURST_MAX_REQUESTS = 5;
export const LOCKSCREEN_BURST_WINDOW_MS = 10_000;
export const LOCKSCREEN_BURST_MAX_KEYS = 4096;

export const LOCKSCREEN_MAX_FAILED_ATTEMPTS = 5;
export const LOCKSCREEN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const LOCKSCREEN_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes
export const LOCKSCREEN_ATTEMPT_TTL_SECONDS = 900; // 15 minutes

export const LOCKSCREEN_MAX_CONCURRENT_KDF = 2;
export const LOCKSCREEN_UPSTASH_DEFAULT_TIMEOUT_MS = 2500;

export type LockscreenEnvironment = 'production' | 'preview' | 'local';

export interface ParsedScryptHash {
  N: number;
  r: number;
  p: number;
  salt: Buffer;
  hash: Buffer;
  raw: string;
}

export interface DisabledLockscreenConfig {
  enabled: false;
  configured: false;
  environment: LockscreenEnvironment;
  ttlSeconds: number;
}

export interface MisconfiguredLockscreenConfig {
  enabled: true;
  configured: false;
  environment: LockscreenEnvironment;
  ttlSeconds: number;
  reason: string;
}

export interface EnabledLockscreenConfig {
  enabled: true;
  configured: true;
  environment: LockscreenEnvironment;
  passphraseHash: ParsedScryptHash;
  signingSecret: string;
  epoch: string;
  ttlSeconds: number;
}

export type LockscreenConfig =
  | DisabledLockscreenConfig
  | MisconfiguredLockscreenConfig
  | EnabledLockscreenConfig;

export interface UpstashConfig {
  url: string;
  hostname: string;
  token: string;
  environment: LockscreenEnvironment;
}

export interface UnlockTokenClaims {
  v: 1;
  aud: string;
  iat: number;
  exp: number;
  jti: string;
  epoch: string;
}

export type LockscreenAuditEvent =
  | 'lockscreen_unlock_succeeded'
  | 'lockscreen_unlock_failed'
  | 'lockscreen_rate_limited'
  | 'lockscreen_locked'
  | 'lockscreen_store_error';

export interface LockscreenAuditEntry {
  event: LockscreenAuditEvent;
  env: LockscreenEnvironment;
  ipHashPrefix: string;
  outcome: string;
  retryAfterSeconds?: number;
}

export type LockscreenAuditLogger = (entry: LockscreenAuditEntry) => void;

export interface LockscreenPreCheckResult {
  lockedUntilMs: number | null;
  emergencyFreeze: boolean;
  ttlSecondsOverride: number | null;
}

export interface LockscreenFailureResult {
  failedCount: number;
  lockedUntilMs: number | null;
}

export interface LockscreenStore {
  checkBeforeUnlock(ipHash: string, nowMs: number): Promise<LockscreenPreCheckResult>;
  recordFailure(ipHash: string, nowMs: number): Promise<LockscreenFailureResult>;
  clearFailures(ipHash: string, nowMs: number): Promise<void>;
}

export type ScryptDeriveFn = (
  passphrase: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const SCRYPT_HASH_RE =
  /^scrypt\$N=(\d+),r=(\d+),p=(\d+)\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/;
const STRICT_DNS_HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const IPV4_LITERAL_RE = /^\d+(?:\.\d+)+$/;
const WEAK_PASSPHRASE_WORDS = [
  'administrator',
  'cka-simulator',
  'passphrase',
  'password',
  'changeme',
  'default',
  'admin',
];

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower === '127.0.0.1' ||
    lower === '0.0.0.0' ||
    lower === '::1' ||
    lower === '[::1]' ||
    lower.startsWith('127.')
  );
}

/**
 * Strictly parse `CKA_LOCKSCREEN_ENABLED`:
 * - `undefined` -> `false`
 * - `'false'` -> `false`
 * - `'true'` -> `true`
 * - Any other value (including `""`, `"1"`, `"0"`, `"yes"`, `"no"`, whitespace) -> throws.
 */
export function parseLockscreenEnabled(raw: string | undefined): boolean {
  if (raw === undefined || raw === 'false') return false;
  if (raw === 'true') return true;
  throw new Error(
    `CKA_LOCKSCREEN_ENABLED must be "true", "false", or unset (received invalid value)`,
  );
}

/**
 * Strictly parse `CKA_LOCKSCREEN_TTL_SECONDS`:
 * - `undefined` -> `28800` (8h)
 * - Set -> must match `/^\d+$/` and parse to integer in `60..86400`.
 */
export function parseLockscreenTtlSeconds(raw: string | undefined): number {
  if (raw === undefined) return LOCKSCREEN_DEFAULT_TTL_SECONDS;
  if (!/^\d+$/.test(raw)) {
    throw new Error(
      `CKA_LOCKSCREEN_TTL_SECONDS must be an integer between ${LOCKSCREEN_MIN_TTL_SECONDS} and ${LOCKSCREEN_MAX_TTL_SECONDS}`,
    );
  }
  const parsed = Number(raw);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < LOCKSCREEN_MIN_TTL_SECONDS ||
    parsed > LOCKSCREEN_MAX_TTL_SECONDS
  ) {
    throw new Error(
      `CKA_LOCKSCREEN_TTL_SECONDS must be an integer between ${LOCKSCREEN_MIN_TTL_SECONDS} and ${LOCKSCREEN_MAX_TTL_SECONDS}`,
    );
  }
  return parsed;
}

/**
 * Strictly parse `CKA_LOCKSCREEN_PASSPHRASE_HASH`:
 * `scrypt$N=<N>,r=<r>,p=<p>$<base64url-salt>$<base64url-hash>`
 */
export function parsePassphraseHash(raw: string | undefined): ParsedScryptHash {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error(
      'CKA_LOCKSCREEN_PASSPHRASE_HASH is required when CKA_LOCKSCREEN_ENABLED=true',
    );
  }
  const match = SCRYPT_HASH_RE.exec(raw);
  if (!match) {
    throw new Error(
      'CKA_LOCKSCREEN_PASSPHRASE_HASH must match scrypt$N=<N>,r=<r>,p=<p>$<base64url-salt>$<base64url-hash>',
    );
  }

  const [, nStr, rStr, pStr, saltB64, hashB64] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const N = Number(nStr);
  const r = Number(rStr);
  const p = Number(pStr);

  if (
    String(N) !== nStr ||
    !Number.isSafeInteger(N) ||
    N < LOCKSCREEN_SCRYPT_MIN_N ||
    N > LOCKSCREEN_SCRYPT_MAX_N ||
    (N & (N - 1)) !== 0
  ) {
    throw new Error(
      `CKA_LOCKSCREEN_PASSPHRASE_HASH N must be a power of two in ${LOCKSCREEN_SCRYPT_MIN_N}..${LOCKSCREEN_SCRYPT_MAX_N}`,
    );
  }
  if (
    String(r) !== rStr ||
    !Number.isSafeInteger(r) ||
    r < LOCKSCREEN_SCRYPT_MIN_R ||
    r > LOCKSCREEN_SCRYPT_MAX_R
  ) {
    throw new Error(
      `CKA_LOCKSCREEN_PASSPHRASE_HASH r must be an integer in ${LOCKSCREEN_SCRYPT_MIN_R}..${LOCKSCREEN_SCRYPT_MAX_R}`,
    );
  }
  if (
    String(p) !== pStr ||
    !Number.isSafeInteger(p) ||
    p < LOCKSCREEN_SCRYPT_MIN_P ||
    p > LOCKSCREEN_SCRYPT_MAX_P
  ) {
    throw new Error(
      `CKA_LOCKSCREEN_PASSPHRASE_HASH p must be an integer in ${LOCKSCREEN_SCRYPT_MIN_P}..${LOCKSCREEN_SCRYPT_MAX_P}`,
    );
  }
  if (128 * N * r * p > LOCKSCREEN_SCRYPT_MAX_MEM_BYTES) {
    throw new Error(
      `CKA_LOCKSCREEN_PASSPHRASE_HASH exceeds 64 MiB scrypt memory bound (128 * N * r * p <= ${LOCKSCREEN_SCRYPT_MAX_MEM_BYTES})`,
    );
  }

  const salt = Buffer.from(saltB64, 'base64url');
  if (
    salt.toString('base64url') !== saltB64 ||
    salt.length < LOCKSCREEN_SCRYPT_MIN_SALT_BYTES ||
    salt.length > LOCKSCREEN_SCRYPT_MAX_SALT_BYTES
  ) {
    throw new Error(
      `CKA_LOCKSCREEN_PASSPHRASE_HASH salt must be canonical unpadded base64url decoding to ${LOCKSCREEN_SCRYPT_MIN_SALT_BYTES}..${LOCKSCREEN_SCRYPT_MAX_SALT_BYTES} bytes`,
    );
  }

  const hash = Buffer.from(hashB64, 'base64url');
  if (
    hash.toString('base64url') !== hashB64 ||
    hash.length !== LOCKSCREEN_SCRYPT_KEYLEN
  ) {
    throw new Error(
      `CKA_LOCKSCREEN_PASSPHRASE_HASH hash must be canonical unpadded base64url decoding to ${LOCKSCREEN_SCRYPT_KEYLEN} bytes`,
    );
  }

  return { N, r, p, salt, hash, raw };
}

/**
 * Validate passphrase strength for `cli.ts hash-passphrase`.
 * Enforces `>= 16` chars, `<= 256` UTF-8 bytes, and rejects weak/default/placeholder
 * passphrases and single-repeated-character strings.
 */
export function validatePassphraseStrength(passphrase: string): void {
  if (typeof passphrase !== 'string' || passphrase.length < LOCKSCREEN_MIN_PASSPHRASE_CHARS) {
    throw new Error(
      `Passphrase must be at least ${LOCKSCREEN_MIN_PASSPHRASE_CHARS} characters long`,
    );
  }
  if (Buffer.byteLength(passphrase, 'utf8') > LOCKSCREEN_MAX_PASSPHRASE_BYTES) {
    throw new Error(
      `Passphrase must not exceed ${LOCKSCREEN_MAX_PASSPHRASE_BYTES} UTF-8 bytes`,
    );
  }
  const chars = [...passphrase];
  if (new Set(chars).size <= 1) {
    throw new Error('Passphrase must not consist of a single repeated character');
  }
  const lower = passphrase.trim().toLowerCase();
  if (WEAK_PASSPHRASE_WORDS.includes(lower)) {
    throw new Error('Passphrase is too weak or uses a disallowed default/placeholder word');
  }
  let stripped = lower;
  for (const word of WEAK_PASSPHRASE_WORDS) {
    stripped = stripped.split(word).join('');
  }
  stripped = stripped.replace(/[\d\s\-_.!@#$%^&*+=]+/g, '');
  if (stripped.length === 0) {
    throw new Error('Passphrase is too weak or consists only of disallowed placeholder words');
  }
}

export function defaultScryptDerive(
  passphrase: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    try {
      cryptoScrypt(passphrase, salt, keylen, options, (err, derivedKey) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(derivedKey);
      });
    } catch (err) {
      reject(err);
    }
  });
}

function effectiveOpenSslMaxMem(N: number, r: number, p: number): number {
  const nominal = 128 * N * r * p;
  if (nominal < LOCKSCREEN_SCRYPT_MAX_MEM_BYTES) {
    return LOCKSCREEN_SCRYPT_MAX_MEM_BYTES;
  }
  // OpenSSL checks `128 * r * (N + p + 2) <= maxmem`, which exceeds 64 MiB by a
  // few KiB at exact `128 * N * r * p == 64 MiB` (e.g., N=65536, r=8, p=1).
  return LOCKSCREEN_SCRYPT_MAX_MEM_BYTES + 128 * r * (p + 4);
}

/**
 * Hash a validated passphrase asynchronously with `node:crypto.scrypt`
 * (`N=16384, r=8, p=1, keylen=32, maxmem=64MiB`) and a 16-byte CSPRNG salt.
 */
export async function hashPassphrase(
  passphrase: string,
  options?: {
    salt?: Buffer;
    N?: number;
    r?: number;
    p?: number;
    deriveFn?: ScryptDeriveFn;
  },
): Promise<string> {
  validatePassphraseStrength(passphrase);
  const N = options?.N ?? LOCKSCREEN_DEFAULT_SCRYPT_N;
  const r = options?.r ?? LOCKSCREEN_DEFAULT_SCRYPT_R;
  const p = options?.p ?? LOCKSCREEN_DEFAULT_SCRYPT_P;
  const salt = options?.salt ?? randomBytes(LOCKSCREEN_SCRYPT_MIN_SALT_BYTES);
  const deriveFn = options?.deriveFn ?? defaultScryptDerive;
  const maxmem = effectiveOpenSslMaxMem(N, r, p);
  const derived = await deriveFn(passphrase, salt, LOCKSCREEN_SCRYPT_KEYLEN, {
    N,
    r,
    p,
    maxmem,
  });
  const encoded = `scrypt$N=${N},r=${r},p=${p}$${salt.toString('base64url')}$${derived.toString('base64url')}`;
  // Sanity-check against our strict parser before returning.
  parsePassphraseHash(encoded);
  return encoded;
}

/**
 * Verify a candidate passphrase against a parsed scrypt hash asynchronously
 * with constant-time comparison (`crypto.timingSafeEqual`).
 */
export async function verifyPassphrase(
  passphrase: string,
  parsedHash: ParsedScryptHash,
  deriveFn: ScryptDeriveFn = defaultScryptDerive,
): Promise<boolean> {
  const maxmem = effectiveOpenSslMaxMem(parsedHash.N, parsedHash.r, parsedHash.p);
  const derived = await deriveFn(
    passphrase,
    parsedHash.salt,
    LOCKSCREEN_SCRYPT_KEYLEN,
    { N: parsedHash.N, r: parsedHash.r, p: parsedHash.p, maxmem },
  );
  if (derived.length !== parsedHash.hash.length) return false;
  return timingSafeEqual(derived, parsedHash.hash);
}

/**
 * Compute keyed epoch bound to the current passphrase hash:
 * rotating `CKA_LOCKSCREEN_PASSPHRASE_HASH` immediately invalidates all active
 * `cka_unlock` cookies with 0 DB/KV queries.
 */
export function computeLockscreenEpoch(
  signingSecret: string,
  rawPassphraseHash: string,
): string {
  return createHmac('sha256', signingSecret)
    .update(`epoch:${rawPassphraseHash}`)
    .digest('base64url')
    .slice(0, 24);
}

export function resolveLockscreenEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  productionBoundaryOverride?: boolean,
): LockscreenEnvironment {
  const prodBoundary =
    productionBoundaryOverride ?? env.CKA_PRODUCTION_BOUNDARY === 'true';
  if (prodBoundary || env.CKA_ENVIRONMENT === 'production') return 'production';
  if (env.CKA_ENVIRONMENT === 'preview') return 'preview';
  return 'local';
}

/**
 * Strictly resolve and validate lockscreen configuration from env.
 * Fails startup closed (throws) on any invalid setting.
 */
export function resolveLockscreenConfig(
  env: NodeJS.ProcessEnv = process.env,
  environment?: LockscreenEnvironment,
): DisabledLockscreenConfig | EnabledLockscreenConfig {
  const resolvedEnv = environment ?? resolveLockscreenEnvironment(env);
  const enabled = parseLockscreenEnabled(env.CKA_LOCKSCREEN_ENABLED);
  if (!enabled) {
    return {
      enabled: false,
      configured: false,
      environment: resolvedEnv,
      ttlSeconds: LOCKSCREEN_DEFAULT_TTL_SECONDS,
    };
  }

  const passphraseHash = parsePassphraseHash(env.CKA_LOCKSCREEN_PASSPHRASE_HASH);
  const signingSecret = requireStrongSecret(
    'CKA_LOCKSCREEN_SIGNING_SECRET',
    env.CKA_LOCKSCREEN_SIGNING_SECRET,
  );
  assertDistinctSigningSecrets(env);
  const ttlSeconds = parseLockscreenTtlSeconds(env.CKA_LOCKSCREEN_TTL_SECONDS);
  const epoch = computeLockscreenEpoch(signingSecret, passphraseHash.raw);

  return {
    enabled: true,
    configured: true,
    environment: resolvedEnv,
    passphraseHash,
    signingSecret,
    epoch,
    ttlSeconds,
  };
}

/**
 * Non-throwing lockscreen config resolver for direct `buildServer()` fixtures:
 * if `CKA_LOCKSCREEN_ENABLED` is enabled (or malformed) with invalid parameters,
 * fails closed as `MisconfiguredLockscreenConfig` so routes return 503.
 */
export function resolveLockscreenConfigSafe(
  env: NodeJS.ProcessEnv = process.env,
  environment?: LockscreenEnvironment,
): LockscreenConfig {
  const resolvedEnv = environment ?? resolveLockscreenEnvironment(env);
  try {
    return resolveLockscreenConfig(env, resolvedEnv);
  } catch (err) {
    return {
      enabled: true,
      configured: false,
      environment: resolvedEnv,
      ttlSeconds: LOCKSCREEN_DEFAULT_TTL_SECONDS,
      reason: err instanceof Error ? err.message : 'invalid_lockscreen_config',
    };
  }
}

/**
 * Strictly validate an Upstash Redis REST URL:
 * - `https:` only
 * - Non-empty DNS hostname (rejects localhost and IP literals)
 * - No userinfo (`username`/`password`), no query string, no fragment
 */
export function parseUpstashUrl(
  envVarName: string,
  raw: string | undefined,
): { url: string; hostname: string } {
  if (typeof raw !== 'string') {
    throw new Error(`${envVarName} must be a valid https:// URL`);
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed !== raw ||
    /\s/.test(trimmed) ||
    /[\x00-\x1f\x7f]/.test(trimmed) ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('@')
  ) {
    throw new Error(
      `${envVarName} must be a clean https:// URL without whitespace, userinfo, query string, or fragment`,
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${envVarName} must be a valid https:// URL`);
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(`${envVarName} must use https:// protocol only`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(`${envVarName} must not contain username or password userinfo`);
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error(`${envVarName} must not contain query string or fragment`);
  }
  const hostname = parsed.hostname.trim().toLowerCase();
  if (
    !hostname ||
    isLoopbackHostname(hostname) ||
    IPV4_LITERAL_RE.test(hostname) ||
    hostname.includes(':') ||
    !STRICT_DNS_HOST_RE.test(hostname)
  ) {
    throw new Error(`${envVarName} must contain a valid non-local DNS hostname`);
  }

  const normalizedUrl = trimmed.replace(/\/+$/, '');
  return { url: normalizedUrl, hostname };
}

export function parseUpstashToken(envVarName: string, raw: string | undefined): string {
  if (typeof raw !== 'string') {
    throw new Error(`${envVarName} must be configured when its paired Upstash URL is set`);
  }
  const trimmed = raw.trim();
  if (trimmed.length < 16 || /\s/.test(trimmed)) {
    throw new Error(
      `${envVarName} must be a non-empty token of at least 16 characters with no whitespace`,
    );
  }
  return trimmed;
}

const UPSTASH_ENV_KEYS: Record<
  LockscreenEnvironment,
  { urlKey: string; tokenKey: string }
> = {
  production: {
    urlKey: 'UPSTASH_REDIS_REST_URL_PRODUCTION',
    tokenKey: 'UPSTASH_REDIS_REST_TOKEN_PRODUCTION',
  },
  preview: {
    urlKey: 'UPSTASH_REDIS_REST_URL_PREVIEW',
    tokenKey: 'UPSTASH_REDIS_REST_TOKEN_PREVIEW',
  },
  local: {
    urlKey: 'UPSTASH_REDIS_REST_URL_LOCAL',
    tokenKey: 'UPSTASH_REDIS_REST_TOKEN_LOCAL',
  },
};

function readUpstashPair(
  env: NodeJS.ProcessEnv,
  targetEnv: LockscreenEnvironment,
): UpstashConfig | null {
  const { urlKey, tokenKey } = UPSTASH_ENV_KEYS[targetEnv];
  const rawUrl = env[urlKey];
  const rawToken = env[tokenKey];
  const hasUrl = typeof rawUrl === 'string' && rawUrl.trim().length > 0;
  const hasToken = typeof rawToken === 'string' && rawToken.trim().length > 0;

  if (!hasUrl && !hasToken) {
    return null;
  }
  if (!hasUrl || !hasToken) {
    throw new Error(`${urlKey} and ${tokenKey} must both be set together`);
  }

  const parsedUrl = parseUpstashUrl(urlKey, rawUrl);
  const token = parseUpstashToken(tokenKey, rawToken);
  return {
    url: parsedUrl.url,
    hostname: parsedUrl.hostname,
    token,
    environment: targetEnv,
  };
}

/**
 * Enforce 2-environment Upstash isolation whenever `_PREVIEW` and `_PRODUCTION`
 * Upstash credentials or URLs are both present in `env`.
 */
export function assertSeparateUpstashEnvironments(
  env: NodeJS.ProcessEnv = process.env,
): void {
  const prodUrlRaw = env.UPSTASH_REDIS_REST_URL_PRODUCTION;
  const previewUrlRaw = env.UPSTASH_REDIS_REST_URL_PREVIEW;
  const hasProdUrl = typeof prodUrlRaw === 'string' && prodUrlRaw.trim().length > 0;
  const hasPreviewUrl = typeof previewUrlRaw === 'string' && previewUrlRaw.trim().length > 0;

  if (hasProdUrl && hasPreviewUrl) {
    const prod = parseUpstashUrl('UPSTASH_REDIS_REST_URL_PRODUCTION', prodUrlRaw);
    const preview = parseUpstashUrl('UPSTASH_REDIS_REST_URL_PREVIEW', previewUrlRaw);
    if (prod.hostname === preview.hostname) {
      throw new Error(
        'UPSTASH_REDIS_REST_URL_PRODUCTION and UPSTASH_REDIS_REST_URL_PREVIEW must reference two separate Upstash databases',
      );
    }
  }

  const prodTokenRaw = env.UPSTASH_REDIS_REST_TOKEN_PRODUCTION;
  const previewTokenRaw = env.UPSTASH_REDIS_REST_TOKEN_PREVIEW;
  const hasProdToken = typeof prodTokenRaw === 'string' && prodTokenRaw.trim().length > 0;
  const hasPreviewToken = typeof previewTokenRaw === 'string' && previewTokenRaw.trim().length > 0;

  if (hasProdToken && hasPreviewToken) {
    if (prodTokenRaw.trim() === previewTokenRaw.trim()) {
      throw new Error(
        'UPSTASH_REDIS_REST_TOKEN_PRODUCTION and UPSTASH_REDIS_REST_TOKEN_PREVIEW must be distinct',
      );
    }
  }
}

/**
 * Validate all configured Upstash env pairs, enforce 2-env isolation, and return
 * the active environment's `UpstashConfig` (or `null` when not configured).
 */
export function resolveUpstashConfig(
  env: NodeJS.ProcessEnv = process.env,
  environment: LockscreenEnvironment = resolveLockscreenEnvironment(env),
): UpstashConfig | null {
  assertSeparateUpstashEnvironments(env);
  const prod = readUpstashPair(env, 'production');
  const preview = readUpstashPair(env, 'preview');
  const local = readUpstashPair(env, 'local');

  if (environment === 'production') return prod;
  if (environment === 'preview') return preview;
  return local;
}

// ---------------------------------------------------------------------------
// Stateless Signed `cka_unlock` Cookie
// ---------------------------------------------------------------------------

export function signUnlockToken(
  config: EnabledLockscreenConfig,
  nowMs: number,
  ttlSeconds = config.ttlSeconds,
): { token: string; claims: UnlockTokenClaims } {
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + ttlSeconds;
  const claims: UnlockTokenClaims = {
    v: 1,
    aud: `cka-lockscreen:${config.environment}`,
    iat,
    exp,
    jti: randomBytes(16).toString('base64url'),
    epoch: config.epoch,
  };
  const payloadB64Url = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const sigB64Url = createHmac('sha256', config.signingSecret)
    .update(payloadB64Url)
    .digest('base64url');
  return { token: `${payloadB64Url}.${sigB64Url}`, claims };
}

/**
 * Verify a stateless signed `cka_unlock` token with 0 DB/KV queries.
 * Rejects tampered signatures, wrong version, wrong audience, expired tokens,
 * and stale epochs (immediately invalidating cookies on passphrase rotation).
 */
export function verifyUnlockToken(
  token: string,
  config: EnabledLockscreenConfig,
  nowMs: number,
): UnlockTokenClaims | null {
  if (typeof token !== 'string' || token.length === 0) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64Url, sigB64Url] = parts as [string, string];
  if (
    !payloadB64Url ||
    !sigB64Url ||
    !BASE64URL_RE.test(payloadB64Url) ||
    !BASE64URL_RE.test(sigB64Url)
  ) {
    return null;
  }

  const expectedSig = createHmac('sha256', config.signingSecret)
    .update(payloadB64Url)
    .digest();
  const suppliedSig = Buffer.from(sigB64Url, 'base64url');
  if (
    suppliedSig.toString('base64url') !== sigB64Url ||
    suppliedSig.length !== expectedSig.length ||
    !timingSafeEqual(suppliedSig, expectedSig)
  ) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64Url, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  const expectedAud = `cka-lockscreen:${config.environment}`;
  if (record.v !== 1) return null;
  if (record.aud !== expectedAud) return null;
  if (
    typeof record.iat !== 'number' ||
    !Number.isSafeInteger(record.iat) ||
    typeof record.exp !== 'number' ||
    !Number.isSafeInteger(record.exp) ||
    record.exp <= record.iat
  ) {
    return null;
  }
  const nowSec = Math.floor(nowMs / 1000);
  if (nowSec >= record.exp) return null;
  if (typeof record.jti !== 'string' || record.jti.length === 0) return null;
  if (
    typeof record.epoch !== 'string' ||
    !timingSafeEqualStrings(record.epoch, config.epoch)
  ) {
    return null;
  }

  return {
    v: 1,
    aud: expectedAud,
    iat: record.iat,
    exp: record.exp,
    jti: record.jti,
    epoch: record.epoch,
  };
}

export function shouldSetSecureLockscreenCookie(
  protocol: string | undefined,
  headers: IncomingHttpHeaders,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    isHttpsRequest(protocol, headers) ||
    env.CKA_PUBLIC_MODE === 'true' ||
    env.CKA_PRODUCTION_BOUNDARY === 'true' ||
    env.CKA_ENVIRONMENT === 'preview'
  );
}

export function buildUnlockCookie(
  token: string,
  ttlSeconds: number,
  secure: boolean,
): string {
  const attrs = [
    `${LOCKSCREEN_COOKIE_NAME}=${token}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${ttlSeconds}`,
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export function buildClearUnlockCookie(secure: boolean): string {
  const attrs = [
    `${LOCKSCREEN_COOKIE_NAME}=`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    'Max-Age=0',
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

// ---------------------------------------------------------------------------
// Proxy-Safe Client IP Resolution & Hashing
// ---------------------------------------------------------------------------

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums as [number, number, number, number];
}

function expandIpv6FirstHextet(ip: string): { isLoopback: boolean; firstHextet: number } | null {
  const withoutZone = ip.split('%', 1)[0] ?? ip;
  if (!withoutZone.includes(':')) return null;
  const doubleColonParts = withoutZone.split('::');
  if (doubleColonParts.length > 2) return null;

  const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
  const right = doubleColonParts.length === 2 && doubleColonParts[1] ? doubleColonParts[1].split(':') : [];

  let groups: string[];
  if (doubleColonParts.length === 1) {
    if (left.length !== 8) return null;
    groups = left;
  } else {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  }

  const parsed: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    parsed.push(parseInt(g, 16));
  }
  const isLoopback =
    parsed[0] === 0 &&
    parsed[1] === 0 &&
    parsed[2] === 0 &&
    parsed[3] === 0 &&
    parsed[4] === 0 &&
    parsed[5] === 0 &&
    parsed[6] === 0 &&
    parsed[7] === 1;
  return { isLoopback, firstHextet: parsed[0]! };
}

/**
 * Check whether an IP address is loopback or RFC1918 / IPv6 ULA / link-local
 * (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`,
 * `::1`, `fc00::/7`, `fe80::/10`, including `::ffff:` IPv4-mapped forms).
 */
export function isPrivateOrLoopbackIp(rawIp: string | undefined | null): boolean {
  if (typeof rawIp !== 'string') return false;
  const trimmed = rawIp.trim();
  if (!trimmed) return false;

  const mappedMatch = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(trimmed);
  const candidateV4 = mappedMatch ? mappedMatch[1]! : trimmed;
  const octets = parseIpv4Octets(candidateV4);
  if (octets) {
    const [a, b] = octets;
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }

  const v6 = expandIpv6FirstHextet(trimmed);
  if (!v6) return false;
  if (v6.isLoopback) return true;
  if ((v6.firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((v6.firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10
  return false;
}

function firstHeaderString(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return typeof value === 'string' ? value : '';
}

/**
 * Anti-spoofing client IP extraction:
 * - `VERCEL === '1'`: first non-empty IP from `x-vercel-forwarded-for`, fallback `socket.remoteAddress`.
 * - `CKA_TRUST_PROXY === 'true'` AND loopback/private `socket.remoteAddress`: single `x-real-ip`
 *   (ignoring client-appendable `x-forwarded-for`), fallback `socket.remoteAddress`.
 * - Otherwise (untrusted direct socket): ignore all proxy headers and use `socket.remoteAddress`.
 */
export function resolveClientIp(
  request: {
    headers: IncomingHttpHeaders;
    socket?: { remoteAddress?: string | null } | null;
  },
  env: NodeJS.ProcessEnv = process.env,
): string {
  const remoteAddress = request.socket?.remoteAddress?.trim() || '';

  if (env.VERCEL === '1') {
    const xvf = firstHeaderString(request.headers['x-vercel-forwarded-for']);
    const first = xvf
      .split(',')
      .map((part) => part.trim())
      .find((part) => part.length > 0);
    if (first) return first;
    return remoteAddress || 'unknown';
  }

  if (env.CKA_TRUST_PROXY === 'true' && isPrivateOrLoopbackIp(remoteAddress)) {
    const xRealIp = firstHeaderString(request.headers['x-real-ip']).trim();
    if (xRealIp && !xRealIp.includes(',') && !/\s/.test(xRealIp)) {
      return xRealIp;
    }
    return remoteAddress || 'unknown';
  }

  return remoteAddress || 'unknown';
}

export function hashClientIp(ip: string): string {
  return sha256Hex(`lockscreen-ip:${ip}`);
}

// ---------------------------------------------------------------------------
// Bounded In-Memory Burst Limiter & Process-Wide KDF Semaphore
// ---------------------------------------------------------------------------

interface BurstEntry {
  count: number;
  windowStartMs: number;
}

export class LockscreenBurstLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly entries = new Map<string, BurstEntry>();

  constructor(
    maxRequests = LOCKSCREEN_BURST_MAX_REQUESTS,
    windowMs = LOCKSCREEN_BURST_WINDOW_MS,
    maxKeys = LOCKSCREEN_BURST_MAX_KEYS,
  ) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
  }

  consume(
    key: string,
    nowMs: number,
  ): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
    const existing = this.entries.get(key);
    if (existing) {
      // Refresh LRU recency.
      this.entries.delete(key);
      if (nowMs - existing.windowStartMs < this.windowMs) {
        if (existing.count >= this.maxRequests) {
          this.entries.set(key, existing);
          const resetAtMs = existing.windowStartMs + this.windowMs;
          const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));
          return { allowed: false, retryAfterSeconds };
        }
        existing.count += 1;
        this.entries.set(key, existing);
        return { allowed: true };
      }
    }

    // Evict oldest LRU keys when at capacity.
    while (this.entries.size >= this.maxKeys) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
    this.entries.set(key, { count: 1, windowStartMs: nowMs });
    return { allowed: true };
  }

  get size(): number {
    return this.entries.size;
  }
}

export class KdfConcurrencySemaphore {
  private inFlight = 0;
  private readonly maxConcurrent: number;

  constructor(maxConcurrent = LOCKSCREEN_MAX_CONCURRENT_KDF) {
    this.maxConcurrent = maxConcurrent;
  }

  tryAcquire(): (() => void) | null {
    if (this.inFlight >= this.maxConcurrent) {
      return null;
    }
    this.inFlight += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlight = Math.max(0, this.inFlight - 1);
    };
  }

  get activeCount(): number {
    return this.inFlight;
  }
}

export const processKdfSemaphore = new KdfConcurrencySemaphore(
  LOCKSCREEN_MAX_CONCURRENT_KDF,
);

// ---------------------------------------------------------------------------
// Pluggable LockscreenStore Implementations
// ---------------------------------------------------------------------------

interface AttemptRecord {
  failedCount: number;
  firstFailedAtMs: number;
  lockedUntilMs: number | null;
}

function nextFailureRecord(
  existing: AttemptRecord | null,
  nowMs: number,
): AttemptRecord {
  const expired =
    !existing ||
    (existing.lockedUntilMs !== null && existing.lockedUntilMs <= nowMs) ||
    nowMs - existing.firstFailedAtMs >= LOCKSCREEN_WINDOW_MS;

  if (expired) {
    return {
      failedCount: 1,
      firstFailedAtMs: nowMs,
      lockedUntilMs: null,
    };
  }

  const failedCount = existing.failedCount + 1;
  const lockedUntilMs =
    failedCount >= LOCKSCREEN_MAX_FAILED_ATTEMPTS
      ? nowMs + LOCKSCREEN_LOCKOUT_MS
      : existing.lockedUntilMs;

  return {
    failedCount,
    firstFailedAtMs: existing.firstFailedAtMs,
    lockedUntilMs,
  };
}

function parseTimestampMs(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === 'string' && raw.length > 0) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * In-memory `LockscreenStore` fallback used only in isolated unit fixtures
 * where neither a durable SQLite/Neon store nor Upstash KV is supplied.
 */
export class InMemoryLockscreenStore implements LockscreenStore {
  private readonly records = new Map<string, AttemptRecord>();

  private pruneExpired(nowMs: number): void {
    const cutoffMs = nowMs - LOCKSCREEN_WINDOW_MS;
    for (const [key, rec] of this.records.entries()) {
      const isExpired =
        (rec.lockedUntilMs !== null && rec.lockedUntilMs <= nowMs) ||
        (rec.lockedUntilMs === null && rec.firstFailedAtMs <= cutoffMs);
      if (isExpired) {
        this.records.delete(key);
      }
    }
  }

  async checkBeforeUnlock(
    ipHash: string,
    nowMs: number,
  ): Promise<LockscreenPreCheckResult> {
    const rec = this.records.get(ipHash);
    const lockedUntilMs =
      rec && rec.lockedUntilMs !== null && rec.lockedUntilMs > nowMs
        ? rec.lockedUntilMs
        : null;
    return {
      lockedUntilMs,
      emergencyFreeze: false,
      ttlSecondsOverride: null,
    };
  }

  async recordFailure(
    ipHash: string,
    nowMs: number,
  ): Promise<LockscreenFailureResult> {
    this.pruneExpired(nowMs);
    const next = nextFailureRecord(this.records.get(ipHash) ?? null, nowMs);
    this.records.set(ipHash, next);
    return { failedCount: next.failedCount, lockedUntilMs: next.lockedUntilMs };
  }

  async clearFailures(ipHash: string, nowMs: number): Promise<void> {
    this.records.delete(ipHash);
    this.pruneExpired(nowMs);
  }
}

/**
 * Self-contained local SQLite `LockscreenStore` operating directly on `Store.db`
 * (`node:sqlite` `DatabaseSync`), creating `lockscreen_attempts` lazily on first
 * unlock operation so `store.ts` requires zero modifications.
 */
export class SqliteLockscreenStore implements LockscreenStore {
  private readonly db: Store['db'];
  private initialized = false;

  constructor(db: Store['db']) {
    this.db = db;
  }

  private ensureTable(): void {
    if (this.initialized) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS lockscreen_attempts (
        ip_hash TEXT PRIMARY KEY,
        failed_count INTEGER NOT NULL,
        first_failed_at TEXT NOT NULL,
        locked_until TEXT
      );
    `);
    this.initialized = true;
  }

  async checkBeforeUnlock(
    ipHash: string,
    nowMs: number,
  ): Promise<LockscreenPreCheckResult> {
    this.ensureTable();
    const row = this.db
      .prepare(
        `SELECT failed_count, first_failed_at, locked_until
         FROM lockscreen_attempts
         WHERE ip_hash = ?`,
      )
      .get(ipHash) as
      | {
          failed_count: number;
          first_failed_at: string;
          locked_until: string | null;
        }
      | undefined;

    const lockedUntilMs = row ? parseTimestampMs(row.locked_until) : null;
    return {
      lockedUntilMs:
        lockedUntilMs !== null && lockedUntilMs > nowMs ? lockedUntilMs : null,
      emergencyFreeze: false,
      ttlSecondsOverride: null,
    };
  }

  async recordFailure(
    ipHash: string,
    nowMs: number,
  ): Promise<LockscreenFailureResult> {
    this.ensureTable();
    const nowIso = new Date(nowMs).toISOString();
    const cutoffIso = new Date(nowMs - LOCKSCREEN_WINDOW_MS).toISOString();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `DELETE FROM lockscreen_attempts
           WHERE (locked_until IS NOT NULL AND locked_until <= ?)
              OR (locked_until IS NULL AND first_failed_at <= ?)`,
        )
        .run(nowIso, cutoffIso);

      const row = this.db
        .prepare(
          `SELECT failed_count, first_failed_at, locked_until
           FROM lockscreen_attempts
           WHERE ip_hash = ?`,
        )
        .get(ipHash) as
        | {
            failed_count: number;
            first_failed_at: string;
            locked_until: string | null;
          }
        | undefined;

      const existing: AttemptRecord | null = row
        ? {
            failedCount: Number(row.failed_count),
            firstFailedAtMs: parseTimestampMs(row.first_failed_at) ?? nowMs,
            lockedUntilMs: parseTimestampMs(row.locked_until),
          }
        : null;

      const next = nextFailureRecord(existing, nowMs);
      this.db
        .prepare(
          `INSERT INTO lockscreen_attempts (ip_hash, failed_count, first_failed_at, locked_until)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (ip_hash) DO UPDATE SET
             failed_count = excluded.failed_count,
             first_failed_at = excluded.first_failed_at,
             locked_until = excluded.locked_until`,
        )
        .run(
          ipHash,
          next.failedCount,
          new Date(next.firstFailedAtMs).toISOString(),
          next.lockedUntilMs !== null ? new Date(next.lockedUntilMs).toISOString() : null,
        );

      this.db.exec('COMMIT');
      return { failedCount: next.failedCount, lockedUntilMs: next.lockedUntilMs };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore secondary rollback error.
      }
      throw err;
    }
  }

  async clearFailures(ipHash: string, nowMs: number): Promise<void> {
    this.ensureTable();
    const nowIso = new Date(nowMs).toISOString();
    const cutoffIso = new Date(nowMs - LOCKSCREEN_WINDOW_MS).toISOString();
    this.db
      .prepare(
        `DELETE FROM lockscreen_attempts
         WHERE ip_hash = ?
            OR (locked_until IS NOT NULL AND locked_until <= ?)
            OR (locked_until IS NULL AND first_failed_at <= ?)`,
      )
      .run(ipHash, nowIso, cutoffIso);
  }
}

interface NeonAttemptRow extends Record<string, unknown> {
  failed_count: number | string;
  first_failed_at: string | Date;
  locked_until: string | Date | null;
}

/**
 * Neon PostgreSQL default `LockscreenStore`:
 * - Uses lazy `PgPoolLike` (only touched inside `POST /api/lockscreen/unlock`).
 * - Prunes expired rows inline on unlock writes (0 background timers so Neon Free
 *   auto-suspends cleanly).
 */
export class NeonLockscreenStore implements LockscreenStore {
  private readonly pool: PgPoolLike;
  private readonly schema: NeonSchema;
  private readonly bootstrapper: NeonSchemaBootstrapper;

  constructor(
    pool: PgPoolLike,
    schema: NeonSchema,
    bootstrapper = new NeonSchemaBootstrapper(pool, schema),
  ) {
    this.pool = pool;
    this.schema = assertAllowedNeonSchema(schema);
    this.bootstrapper = bootstrapper;
  }

  async checkBeforeUnlock(
    ipHash: string,
    nowMs: number,
  ): Promise<LockscreenPreCheckResult> {
    await this.bootstrapper.ensureReady();
    const table = `"${this.schema}"."lockscreen_attempts"`;
    const res = await this.pool.query<NeonAttemptRow>(
      `SELECT failed_count, first_failed_at, locked_until
       FROM ${table}
       WHERE ip_hash = $1`,
      [ipHash],
    );
    const row = res.rows[0];
    const lockedUntilMs = row ? parseTimestampMs(row.locked_until) : null;
    return {
      lockedUntilMs:
        lockedUntilMs !== null && lockedUntilMs > nowMs ? lockedUntilMs : null,
      emergencyFreeze: false,
      ttlSecondsOverride: null,
    };
  }

  async recordFailure(
    ipHash: string,
    nowMs: number,
  ): Promise<LockscreenFailureResult> {
    await this.bootstrapper.ensureReady();
    const table = `"${this.schema}"."lockscreen_attempts"`;
    const nowIso = new Date(nowMs).toISOString();
    const cutoffIso = new Date(nowMs - LOCKSCREEN_WINDOW_MS).toISOString();

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `DELETE FROM ${table}
         WHERE (locked_until IS NOT NULL AND locked_until <= $1)
            OR (locked_until IS NULL AND first_failed_at <= $2)`,
        [nowIso, cutoffIso],
      );
      const found = await client.query<NeonAttemptRow>(
        `SELECT failed_count, first_failed_at, locked_until
         FROM ${table}
         WHERE ip_hash = $1
         FOR UPDATE`,
        [ipHash],
      );
      const row = found.rows[0];
      const existing: AttemptRecord | null = row
        ? {
            failedCount: Number(row.failed_count),
            firstFailedAtMs: parseTimestampMs(row.first_failed_at) ?? nowMs,
            lockedUntilMs: parseTimestampMs(row.locked_until),
          }
        : null;

      const next = nextFailureRecord(existing, nowMs);
      await client.query(
        `INSERT INTO ${table} (ip_hash, failed_count, first_failed_at, locked_until)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (ip_hash) DO UPDATE SET
           failed_count = EXCLUDED.failed_count,
           first_failed_at = EXCLUDED.first_failed_at,
           locked_until = EXCLUDED.locked_until`,
        [
          ipHash,
          next.failedCount,
          new Date(next.firstFailedAtMs).toISOString(),
          next.lockedUntilMs !== null ? new Date(next.lockedUntilMs).toISOString() : null,
        ],
      );
      await client.query('COMMIT');
      return { failedCount: next.failedCount, lockedUntilMs: next.lockedUntilMs };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore secondary rollback error.
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async clearFailures(ipHash: string, nowMs: number): Promise<void> {
    await this.bootstrapper.ensureReady();
    const table = `"${this.schema}"."lockscreen_attempts"`;
    const nowIso = new Date(nowMs).toISOString();
    const cutoffIso = new Date(nowMs - LOCKSCREEN_WINDOW_MS).toISOString();
    await this.pool.query(
      `DELETE FROM ${table}
       WHERE ip_hash = $1
          OR (locked_until IS NOT NULL AND locked_until <= $2)
          OR (locked_until IS NULL AND first_failed_at <= $3)`,
      [ipHash, nowIso, cutoffIso],
    );
  }
}

/**
 * Optional Upstash Redis REST KV `LockscreenStore`:
 * - Keeps `POST /api/lockscreen/unlock` completely off Neon Free compute.
 * - Scopes all keys under `cka:${environment}:lockscreen:*`.
 * - Reads `emergency_freeze` and `ttl_seconds` (tightening only) during unlock.
 * - Fails closed on HTTP errors, timeouts (`AbortSignal.timeout`), or corrupt values.
 */
export class UpstashLockscreenStore implements LockscreenStore {
  private readonly baseUrl: string;
  private readonly token: string;
  readonly environment: LockscreenEnvironment;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: {
    url: string;
    token: string;
    environment: LockscreenEnvironment;
    fetchFn?: FetchLike;
    timeoutMs?: number;
  }) {
    const parsedUrl = parseUpstashUrl('UPSTASH_REDIS_REST_URL', options.url);
    const token = parseUpstashToken('UPSTASH_REDIS_REST_TOKEN', options.token);
    this.baseUrl = parsedUrl.url;
    this.token = token;
    this.environment = options.environment;
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? LOCKSCREEN_UPSTASH_DEFAULT_TIMEOUT_MS;
  }

  keyPrefix(): string {
    return `cka:${this.environment}:lockscreen:`;
  }

  attemptKey(ipHash: string): string {
    return `${this.keyPrefix()}attempts:${ipHash}`;
  }

  emergencyFreezeKey(): string {
    return `${this.keyPrefix()}emergency_freeze`;
  }

  ttlSecondsKey(): string {
    return `${this.keyPrefix()}ttl_seconds`;
  }

  private async pipeline(commands: string[][]): Promise<unknown[]> {
    const res = await this.fetchFn(`${this.baseUrl}/pipeline`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!res.ok) {
      throw new Error(`Upstash REST request failed with status ${res.status}`);
    }

    const parsed = (await res.json()) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== commands.length) {
      throw new Error('Malformed Upstash REST pipeline response');
    }

    return parsed.map((entry) => {
      if (typeof entry !== 'object' || entry === null) {
        throw new Error('Malformed Upstash REST pipeline entry');
      }
      const record = entry as { result?: unknown; error?: unknown };
      if (typeof record.error === 'string' && record.error.length > 0) {
        throw new Error('Upstash REST command error');
      }
      return record.result ?? null;
    });
  }

  private parseAttemptRecord(raw: unknown): AttemptRecord | null {
    if (raw === null || raw === undefined) return null;
    if (typeof raw !== 'string') {
      throw new Error('Corrupt Upstash lockscreen attempt payload');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('Corrupt Upstash lockscreen attempt JSON');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Corrupt Upstash lockscreen attempt object');
    }
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.failedCount !== 'number' ||
      !Number.isInteger(obj.failedCount) ||
      obj.failedCount < 0 ||
      typeof obj.firstFailedAtMs !== 'number' ||
      !Number.isFinite(obj.firstFailedAtMs) ||
      (obj.lockedUntilMs !== null &&
        (typeof obj.lockedUntilMs !== 'number' || !Number.isFinite(obj.lockedUntilMs)))
    ) {
      throw new Error('Corrupt Upstash lockscreen attempt fields');
    }
    return {
      failedCount: obj.failedCount,
      firstFailedAtMs: obj.firstFailedAtMs,
      lockedUntilMs: obj.lockedUntilMs as number | null,
    };
  }

  private parseEmergencyFreeze(raw: unknown): boolean {
    if (raw === null || raw === undefined) return false;
    if (raw === true || raw === 1 || raw === 'true' || raw === '1') return true;
    if (raw === false || raw === 0 || raw === 'false' || raw === '0') return false;
    throw new Error('Corrupt Upstash lockscreen emergency_freeze value');
  }

  private parseKvTtlSeconds(raw: unknown): number | null {
    if (raw === null || raw === undefined) return null;
    let parsed: number;
    if (typeof raw === 'number') {
      parsed = raw;
    } else if (typeof raw === 'string' && /^\d+$/.test(raw)) {
      parsed = Number(raw);
    } else {
      throw new Error('Corrupt Upstash lockscreen ttl_seconds value');
    }
    if (
      !Number.isSafeInteger(parsed) ||
      parsed < LOCKSCREEN_KV_MIN_TTL_SECONDS ||
      parsed > LOCKSCREEN_KV_MAX_TTL_SECONDS
    ) {
      throw new Error('Upstash lockscreen ttl_seconds out of allowed bounds');
    }
    return parsed;
  }

  async checkBeforeUnlock(
    ipHash: string,
    nowMs: number,
  ): Promise<LockscreenPreCheckResult> {
    const [attemptRaw, freezeRaw, ttlRaw] = await this.pipeline([
      ['GET', this.attemptKey(ipHash)],
      ['GET', this.emergencyFreezeKey()],
      ['GET', this.ttlSecondsKey()],
    ]);

    const emergencyFreeze = this.parseEmergencyFreeze(freezeRaw);
    const ttlSecondsOverride = this.parseKvTtlSeconds(ttlRaw);
    const attempt = this.parseAttemptRecord(attemptRaw);
    const lockedUntilMs =
      attempt && attempt.lockedUntilMs !== null && attempt.lockedUntilMs > nowMs
        ? attempt.lockedUntilMs
        : null;

    return {
      lockedUntilMs,
      emergencyFreeze,
      ttlSecondsOverride,
    };
  }

  async recordFailure(
    ipHash: string,
    nowMs: number,
  ): Promise<LockscreenFailureResult> {
    const key = this.attemptKey(ipHash);
    const [existingRaw] = await this.pipeline([['GET', key]]);
    const existing = this.parseAttemptRecord(existingRaw);
    const next = nextFailureRecord(existing, nowMs);
    await this.pipeline([
      ['SET', key, JSON.stringify(next), 'EX', String(LOCKSCREEN_ATTEMPT_TTL_SECONDS)],
    ]);
    return { failedCount: next.failedCount, lockedUntilMs: next.lockedUntilMs };
  }

  async clearFailures(ipHash: string, _nowMs: number): Promise<void> {
    await this.pipeline([['DEL', this.attemptKey(ipHash)]]);
  }
}
