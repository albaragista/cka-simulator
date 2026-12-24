/**
 * Google OAuth 2.0 + PKCE (S256) + OIDC ID token verification (JWKS).
 *
 * Uses only Node built-ins (`node:crypto` + global `fetch`), zero external
 * OAuth/Google SDKs. All network calls accept an injectable `fetch` for tests.
 */

import { createPublicKey, verify as cryptoVerify, type JsonWebKey } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

import { parseEncryptionKey, sha256Base64Url, timingSafeEqualStrings } from '../crypto.ts';

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';

export const PROFILE_SCOPES = 'openid email profile';
export const DRIVE_APPDATA_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
export const DRIVE_SCOPES = `${PROFILE_SCOPES} ${DRIVE_APPDATA_SCOPE}`;

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
export const SESSION_COOKIE_NAME = 'cka_session';
export const SESSION_MAX_AGE_SECONDS = 604800; // 7 days
export const DEFAULT_SYNC_DEBOUNCE_MS = 5000;

const RETURN_TO_RE = /^\/[a-zA-Z0-9/_-]*(?:#[a-zA-Z0-9_-]+)?$/;
const VALID_GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);

export type FetchLike = typeof fetch;

export interface AuthEnvInput {
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REDIRECT_URI?: string;
  CKA_TOKEN_ENCRYPTION_KEY?: string;
  CKA_SYNC_DEBOUNCE_MS?: string;
  CKA_ALLOWED_ORIGINS?: string;
  CKA_ALLOWED_PREVIEW_ORIGINS?: string;
  VITE_ALLOWED_PREVIEW_ORIGINS?: string;
  CKA_AUTH_ALLOWED_EMAILS?: string;
  CKA_PUBLIC_MODE?: string;
  CKA_ENVIRONMENT?: string;
  CKA_PRODUCTION_BOUNDARY?: string;
  CKA_PREVIEW_MOCK_RUNNER?: string;
  CKA_PREVIEW_AUTH_BYPASS?: string;
  CKA_TRUST_PROXY?: string;
  NEON_AUTH_BASE_URL?: string;
  NEON_AUTH_JWKS_URL?: string;
  VERCEL?: string;
  VERCEL_ENV?: string;
  VERCEL_URL?: string;
  VERCEL_BRANCH_URL?: string;
}

export interface ConfiguredAuthConfig {
  configured: true;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  encryptionKey: Buffer;
  syncDebounceMs: number;
  allowedOrigins: Set<string>;
  allowedEmails: Set<string>;
}

export interface UnconfiguredAuthConfig {
  configured: false;
  syncDebounceMs: number;
  allowedOrigins: Set<string>;
  allowedEmails: Set<string>;
}

export function parseAllowedEmails(raw: string | undefined): Set<string> {
  return new Set((raw ?? '').split(',').map((email) => email.trim().toLowerCase()).filter(Boolean));
}

export type AuthConfig = ConfiguredAuthConfig | UnconfiguredAuthConfig;

function parseSyncDebounceMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_SYNC_DEBOUNCE_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) return DEFAULT_SYNC_DEBOUNCE_MS;
  return n;
}

const PRODUCTION_ORIGIN = 'https://cka-simulator.just-abay.com';
const LEGACY_PRODUCTION_ORIGINS = new Set(['https://cka-simulator.duckdns.org']);
const STRICT_DNS_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const IPV4_LITERAL_RE = /^\d+(?:\.\d+)+$/;

function isLoopbackOrLocalHost(hostname: string): boolean {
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
 * Strictly parse a single HTTP(S) URL.
 * Rejects comma-delimited lists, any whitespace, control characters, wildcards,
 * userinfo, fragments, and multiple embedded URLs so malformed values like
 * `http://127.0.0.1:5173/cb,https://...` fail closed instead of being glued
 * onto a URL pathname by WHATWG `URL`.
 */
function parseHttpUrl(raw: string | undefined): URL | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (
    raw.includes(',') ||
    /\s/.test(raw) ||
    /[\x00-\x1f\x7f]/.test(raw) ||
    raw.includes('*') ||
    raw.includes(';') ||
    raw.includes('|') ||
    raw.includes('\\')
  ) {
    return null;
  }
  const firstScheme = raw.indexOf('://');
  if (firstScheme === -1 || firstScheme !== raw.lastIndexOf('://')) {
    return null;
  }
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!url.hostname || url.username || url.password || url.hash) return null;
    if (/https?:\/\//i.test(url.pathname) || /https?:\/\//i.test(url.search)) return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * Strictly validate a Vercel preview hostname (`VERCEL_URL` / `VERCEL_BRANCH_URL`)
 * and normalize it to `https://<hostname>`.
 * Rejects schemes, paths, ports, userinfo, wildcards, whitespace, localhost/loopback,
 * IP literals, and the Production origin.
 */
export function parseVercelPreviewOrigin(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw) return null;
  if (
    trimmed.includes('://') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes(':') ||
    trimmed.includes('@') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('*') ||
    trimmed.includes(',') ||
    /\s/.test(trimmed) ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    return null;
  }
  if (!STRICT_DNS_HOST_RE.test(trimmed) || IPV4_LITERAL_RE.test(trimmed)) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (isLoopbackOrLocalHost(lower)) return null;
  let url: URL;
  try {
    url = new URL(`https://${lower}`);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'https:' ||
    url.port !== '' ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.hostname !== lower ||
    isLoopbackOrLocalHost(url.hostname) ||
    url.origin === PRODUCTION_ORIGIN ||
    LEGACY_PRODUCTION_ORIGINS.has(url.origin)
  ) {
    return null;
  }
  return url.origin;
}

/**
 * Strictly validate an `https://` origin entry for Preview HTML meta injection.
 * Rejects non-HTTPS, paths/query/hash/userinfo, wildcards, localhost/loopback,
 * and Production origin.
 */
function parseStrictHttpsPreviewOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = parseHttpUrl(trimmed);
  if (!parsed || parsed.protocol !== 'https:') return null;
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return null;
  if (
    isLoopbackOrLocalHost(parsed.hostname) ||
    parsed.origin === PRODUCTION_ORIGIN ||
    LEGACY_PRODUCTION_ORIGINS.has(parsed.origin)
  ) {
    return null;
  }
  return parsed.origin;
}

/**
 * Return the sorted, deduplicated list of validated Preview origins safe to
 * embed in `<meta name="cka-preview-origins">`.
 * Returns an empty array outside `CKA_ENVIRONMENT === 'preview'`.
 */
export function resolveSanitizedPreviewOrigins(env: AuthEnvInput = process.env): string[] {
  if (env.CKA_ENVIRONMENT !== 'preview') return [];
  const origins = new Set<string>();
  if (typeof env.CKA_ALLOWED_ORIGINS === 'string' && env.CKA_ALLOWED_ORIGINS.trim()) {
    for (const part of env.CKA_ALLOWED_ORIGINS.split(',')) {
      const valid = parseStrictHttpsPreviewOrigin(part);
      if (valid) origins.add(valid);
    }
  }
  if (env.VERCEL_ENV === 'preview') {
    const vercelOrigin = parseVercelPreviewOrigin(env.VERCEL_URL);
    if (vercelOrigin) origins.add(vercelOrigin);
    const branchOrigin = parseVercelPreviewOrigin(env.VERCEL_BRANCH_URL);
    if (branchOrigin) origins.add(branchOrigin);
  }
  return [...origins].sort();
}

function parseAllowedOrigins(env: AuthEnvInput, redirectUrl: URL | null): Set<string> {
  const origins = new Set<string>();
  if (redirectUrl && redirectUrl.protocol === 'https:') {
    origins.add(redirectUrl.origin);
  }
  if (typeof env.CKA_ALLOWED_ORIGINS === 'string' && env.CKA_ALLOWED_ORIGINS.trim()) {
    for (const part of env.CKA_ALLOWED_ORIGINS.split(',')) {
      const parsed = parseHttpUrl(part.trim());
      if (parsed && parsed.protocol === 'https:') origins.add(parsed.origin);
    }
  }
  if (env.CKA_ENVIRONMENT === 'preview' && env.VERCEL_ENV === 'preview') {
    const vercelOrigin = parseVercelPreviewOrigin(env.VERCEL_URL);
    if (vercelOrigin) origins.add(vercelOrigin);
    const branchOrigin = parseVercelPreviewOrigin(env.VERCEL_BRANCH_URL);
    if (branchOrigin) origins.add(branchOrigin);
  }
  return origins;
}

/**
 * Resolve OAuth + encryption configuration from environment (or explicit override).
 * Fails closed (`configured: false`) if any required secret/key is missing or invalid.
 */
export function resolveAuthConfig(env: AuthEnvInput = process.env): AuthConfig {
  const syncDebounceMs = parseSyncDebounceMs(env.CKA_SYNC_DEBOUNCE_MS);
  const redirectUrl = parseHttpUrl(env.GOOGLE_REDIRECT_URI);
  const allowedOrigins = parseAllowedOrigins(env, redirectUrl);
  const allowedEmails = parseAllowedEmails(env.CKA_AUTH_ALLOWED_EMAILS);

  const clientId = env.GOOGLE_CLIENT_ID?.trim() ?? '';
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim() ?? '';
  const encryptionKey = parseEncryptionKey(env.CKA_TOKEN_ENCRYPTION_KEY);

  if (!clientId || !clientSecret || !redirectUrl || !encryptionKey) {
    return { configured: false, syncDebounceMs, allowedOrigins, allowedEmails };
  }

  return {
    configured: true,
    clientId,
    clientSecret,
    redirectUri: redirectUrl.toString(),
    encryptionKey,
    syncDebounceMs,
    allowedOrigins,
    allowedEmails,
  };
}

/** Strict validation for post-auth relative redirect paths (with optional safe `#fragment`). */
export function isValidReturnTo(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value.includes('//') || value.includes('\\')) return false;
  return RETURN_TO_RE.test(value);
}

/** Sanitize `returnTo` to a safe relative path, defaulting to `'/'`. */
export function sanitizeReturnTo(value: string | undefined): string {
  if (typeof value !== 'string') return '/';
  return isValidReturnTo(value) ? value : '/';
}

/**
 * Append query parameters (without leading `?`) to a sanitized `returnTo` path,
 * preserving any `#fragment` after the query string per RFC 3986
 * (e.g. `/#settings` + `auth=ok` -> `/?auth=ok#settings`).
 */
export function buildReturnToRedirectUrl(returnTo: string | undefined, query: string): string {
  const safe = sanitizeReturnTo(returnTo);
  const hashIdx = safe.indexOf('#');
  const pathPart = hashIdx === -1 ? safe : safe.slice(0, hashIdx);
  const hashPart = hashIdx === -1 ? '' : safe.slice(hashIdx);
  const cleanQuery = query.startsWith('?') ? query.slice(1) : query;
  return cleanQuery ? `${pathPart}?${cleanQuery}${hashPart}` : safe;
}

/** Check whether a space-delimited scope string includes `drive.appdata`. */
export function hasDriveScope(scopes: string): boolean {
  return scopes
    .split(/\s+/)
    .map((s) => s.trim())
    .includes(DRIVE_APPDATA_SCOPE);
}

/** Build the Google OAuth 2.0 + PKCE (S256) + OIDC authorization URL. */
export function buildGoogleAuthorizationUrl(params: {
  clientId: string;
  redirectUri: string;
  requestedScope: 'profile' | 'drive';
  state: string;
  nonce: string;
  codeVerifier: string;
}): string {
  const url = new URL(GOOGLE_AUTH_URL);
  const scope = params.requestedScope === 'drive' ? DRIVE_SCOPES : PROFILE_SCOPES;
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', scope);
  url.searchParams.set('state', params.state);
  url.searchParams.set('nonce', params.nonce);
  url.searchParams.set('code_challenge', sha256Base64Url(params.codeVerifier));
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('include_granted_scopes', 'true');
  if (params.requestedScope === 'drive') {
    url.searchParams.set('prompt', 'consent');
  } else {
    url.searchParams.set('prompt', 'select_account');
  }
  return url.toString();
}

export interface GoogleTokenResponse {
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number;
  scope: string;
  idToken: string | null;
}

/** Exchange authorization code + PKCE `code_verifier` for tokens. */
export async function exchangeGoogleCode(params: {
  code: string;
  codeVerifier: string;
  config: ConfiguredAuthConfig;
  fetchFn?: FetchLike;
}): Promise<GoogleTokenResponse> {
  const fetchFn = params.fetchFn ?? fetch;
  const body = new URLSearchParams({
    code: params.code,
    client_id: params.config.clientId,
    client_secret: params.config.clientSecret,
    redirect_uri: params.config.redirectUri,
    grant_type: 'authorization_code',
    code_verifier: params.codeVerifier,
  });

  const res = await fetchFn(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!res.ok) {
    throw new Error(`Google token exchange failed with status ${res.status}`);
  }

  const json = (await res.json()) as Record<string, unknown>;
  const accessToken = typeof json.access_token === 'string' ? json.access_token : '';
  if (!accessToken) {
    throw new Error('Google token exchange response missing access_token');
  }

  const refreshToken = typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : null;
  const expiresIn =
    typeof json.expires_in === 'number' && Number.isFinite(json.expires_in) && json.expires_in > 0
      ? json.expires_in
      : 3600;
  const scope = typeof json.scope === 'string' ? json.scope : '';
  const idToken = typeof json.id_token === 'string' && json.id_token ? json.id_token : null;

  return { accessToken, refreshToken, expiresIn, scope, idToken };
}

/** Refresh an expired Google access token using the stored refresh token. */
export async function refreshGoogleAccessToken(params: {
  refreshToken: string;
  config: ConfiguredAuthConfig;
  fetchFn?: FetchLike;
}): Promise<{ accessToken: string; refreshToken: string | null; expiresIn: number; scope: string | null }> {
  const fetchFn = params.fetchFn ?? fetch;
  const body = new URLSearchParams({
    refresh_token: params.refreshToken,
    client_id: params.config.clientId,
    client_secret: params.config.clientSecret,
    grant_type: 'refresh_token',
  });

  const res = await fetchFn(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!res.ok) {
    throw new Error(`Google token refresh failed with status ${res.status}`);
  }

  const json = (await res.json()) as Record<string, unknown>;
  const accessToken = typeof json.access_token === 'string' ? json.access_token : '';
  if (!accessToken) {
    throw new Error('Google token refresh response missing access_token');
  }
  const refreshToken = typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : null;
  const expiresIn =
    typeof json.expires_in === 'number' && Number.isFinite(json.expires_in) && json.expires_in > 0
      ? json.expires_in
      : 3600;
  const scope = typeof json.scope === 'string' && json.scope ? json.scope : null;

  return { accessToken, refreshToken, expiresIn, scope };
}

/** Best-effort Google token revocation; never throws. */
export async function revokeGoogleToken(params: {
  token: string;
  fetchFn?: FetchLike;
}): Promise<boolean> {
  const fetchFn = params.fetchFn ?? fetch;
  try {
    const body = new URLSearchParams({ token: params.token });
    const res = await fetchFn(GOOGLE_REVOKE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(4000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface JwksEntry extends JsonWebKey {
  kid?: string;
  use?: string;
  alg?: string;
}

export class GoogleJwksCache {
  private keys: JwksEntry[] = [];
  private expiresAtMs = 0;

  async getKey(kid: string, fetchFn: FetchLike, nowMs: number): Promise<JwksEntry | null> {
    if (nowMs < this.expiresAtMs && this.keys.length > 0) {
      const cached = this.keys.find((k) => k.kid === kid);
      if (cached) return cached;
    }
    // Cache miss, expired, or unknown kid (key rotation) — fetch fresh JWKS.
    await this.refresh(fetchFn, nowMs);
    return this.keys.find((k) => k.kid === kid) ?? null;
  }

  private async refresh(fetchFn: FetchLike, nowMs: number): Promise<void> {
    const res = await fetchFn(GOOGLE_JWKS_URL, {
      method: 'GET',
      headers: { accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch Google JWKS (${res.status})`);
    }
    const json = (await res.json()) as { keys?: unknown };
    if (!Array.isArray(json.keys)) {
      throw new Error('Malformed Google JWKS response');
    }
    this.keys = json.keys.filter((k): k is JwksEntry => typeof k === 'object' && k !== null);

    const cc = res.headers?.get?.('cache-control') ?? '';
    const match = /max-age=(\d+)/i.exec(cc);
    const maxAgeSec = match ? Math.min(3600, Math.max(30, Number(match[1]))) : 300;
    this.expiresAtMs = nowMs + maxAgeSec * 1000;
  }
}

export interface VerifiedGoogleClaims {
  sub: string;
  email: string;
  name: string | null;
  picture: string | null;
  emailVerified: boolean;
}

const JWT_ALG_SPEC: Record<string, { digest: string; isEc: boolean }> = {
  RS256: { digest: 'RSA-SHA256', isEc: false },
  RS384: { digest: 'RSA-SHA384', isEc: false },
  RS512: { digest: 'RSA-SHA512', isEc: false },
  ES256: { digest: 'SHA256', isEc: true },
  ES384: { digest: 'SHA384', isEc: true },
  ES512: { digest: 'SHA512', isEc: true },
};

function decodeBase64UrlJson(segment: string): Record<string, unknown> {
  const raw = Buffer.from(segment, 'base64url').toString('utf8');
  const parsed = JSON.parse(raw) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('JWT segment is not a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/**
 * Cryptographically verify a Google OIDC `id_token` against Google's JWKS and
 * strictly validate `iss`, `aud`, `exp`, and `nonce`.
 */
export async function verifyGoogleIdToken(params: {
  idToken: string;
  clientId: string;
  expectedNonce: string;
  nowMs?: number;
  fetchFn?: FetchLike;
  jwksCache?: GoogleJwksCache;
}): Promise<VerifiedGoogleClaims> {
  const parts = params.idToken.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed ID token');
  }
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
  if (!headerB64 || !payloadB64 || !sigB64) {
    throw new Error('Malformed ID token segments');
  }

  const header = decodeBase64UrlJson(headerB64);
  const payload = decodeBase64UrlJson(payloadB64);

  const alg = typeof header.alg === 'string' ? header.alg : '';
  const algSpec = JWT_ALG_SPEC[alg];
  if (!algSpec) {
    throw new Error(`Unsupported ID token algorithm: ${alg || 'none'}`);
  }

  const kid = typeof header.kid === 'string' ? header.kid : '';
  if (!kid) {
    throw new Error('ID token header missing kid');
  }

  const nowMs = params.nowMs ?? Date.now();
  const fetchFn = params.fetchFn ?? fetch;
  const cache = params.jwksCache ?? new GoogleJwksCache();
  const jwk = await cache.getKey(kid, fetchFn, nowMs);
  if (!jwk) {
    throw new Error('No matching Google JWKS key found for kid');
  }

  const publicKey = createPublicKey({ key: jwk, format: 'jwk' });
  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
  const signature = Buffer.from(sigB64, 'base64url');
  const validSig = algSpec.isEc
    ? cryptoVerify(algSpec.digest, signingInput, { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature)
    : cryptoVerify(algSpec.digest, signingInput, publicKey, signature);

  if (!validSig) {
    throw new Error('Invalid ID token signature');
  }

  // Strict OIDC claim validation
  const iss = typeof payload.iss === 'string' ? payload.iss : '';
  if (!VALID_GOOGLE_ISSUERS.has(iss)) {
    throw new Error('Invalid ID token issuer');
  }

  const aud = payload.aud;
  const audValid =
    typeof aud === 'string'
      ? aud === params.clientId
      : Array.isArray(aud) && aud.includes(params.clientId) && payload.azp === params.clientId;
  if (!audValid) {
    throw new Error('Invalid ID token audience');
  }

  const exp = payload.exp;
  const nowSec = Math.floor(nowMs / 1000);
  if (typeof exp !== 'number' || !Number.isFinite(exp) || nowSec >= exp) {
    throw new Error('ID token expired');
  }

  const nonce = typeof payload.nonce === 'string' ? payload.nonce : '';
  if (!nonce || !timingSafeEqualStrings(nonce, params.expectedNonce)) {
    throw new Error('Invalid ID token nonce');
  }

  const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  if (!sub || !email || payload.email_verified !== true) {
    throw new Error('ID token missing required sub or email claim');
  }

  return {
    sub,
    email,
    name: typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : null,
    picture: typeof payload.picture === 'string' && payload.picture.trim() ? payload.picture.trim() : null,
    emailVerified: true,
  };
}

/** Parse HTTP `Cookie` header into a key/value map. */
export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

/** Detect whether the incoming request arrived over HTTPS (directly or via proxy). */
export function isHttpsRequest(protocol: string | undefined, headers: IncomingHttpHeaders): boolean {
  if (protocol?.toLowerCase() === 'https') return true;
  const xfp = headers['x-forwarded-proto'];
  const first = (Array.isArray(xfp) ? xfp[0] : xfp)?.split(',')[0]?.trim().toLowerCase();
  return first === 'https';
}

export function buildSessionCookie(
  rawToken: string,
  secure: boolean,
  maxAgeSeconds: number = SESSION_MAX_AGE_SECONDS,
): string {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${rawToken}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export function buildClearSessionCookie(secure: boolean): string {
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    'Max-Age=0',
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

function isLocalHttpOrigin(url: URL): boolean {
  if (url.protocol !== 'http:') return false;
  return url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
}

/**
 * Strict localhost CSRF check for state-mutating auth/sync routes.
 * Enforces an allowlist on `Origin` (or fallback `Referer`):
 * matches `http://localhost:<port>`, `http://127.0.0.1:<port>`, `http://[::1]:<port>`,
 * or explicitly configured origins. Rejects missing/disallowed origins.
 */
export function isAllowedCsrfOrigin(
  headers: IncomingHttpHeaders,
  configuredOrigins: ReadonlySet<string> = new Set(),
): boolean {
  const rawOrigin = Array.isArray(headers.origin) ? headers.origin[0] : headers.origin;
  if (typeof rawOrigin === 'string' && rawOrigin.trim().length > 0) {
    const trimmed = rawOrigin.trim();
    if (trimmed === 'null') return false;
    try {
      const parsed = new URL(trimmed);
      // An Origin header must not include path, query, or fragment.
      if (parsed.origin !== trimmed) return false;
      return isLocalHttpOrigin(parsed) || configuredOrigins.has(parsed.origin);
    } catch {
      return false;
    }
  }

  const rawReferer = Array.isArray(headers.referer) ? headers.referer[0] : headers.referer;
  if (typeof rawReferer === 'string' && rawReferer.trim().length > 0) {
    try {
      const parsed = new URL(rawReferer.trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      return isLocalHttpOrigin(parsed) || configuredOrigins.has(parsed.origin);
    } catch {
      return false;
    }
  }

  return false;
}

/**
 * Strictly resolve an allowed CORS `Origin` header value against `allowedOrigins`.
 * Never returns `*`; rejects missing, `null`, malformed, path-bearing, or unlisted origins.
 */
export function resolveAllowedCorsOrigin(
  headers: IncomingHttpHeaders,
  allowedOrigins: ReadonlySet<string> = new Set(),
): string | null {
  const rawOrigin = Array.isArray(headers.origin) ? headers.origin[0] : headers.origin;
  if (typeof rawOrigin !== 'string' || rawOrigin.trim().length === 0) return null;
  const trimmed = rawOrigin.trim();
  if (trimmed === 'null' || trimmed === '*' || /\s/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin !== trimmed) return null;
    if (!allowedOrigins.has(parsed.origin)) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}
