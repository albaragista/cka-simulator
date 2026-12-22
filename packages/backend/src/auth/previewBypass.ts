/**
 * Preview-only Google Sign-In Bypass policy & fail-closed Production isolation.
 *
 * Security invariants (US-3, US-4, PBG-EDGE-01..04):
 * - Hard fail-closed at startup if `CKA_PREVIEW_AUTH_BYPASS` is invalid or if
 *   `CKA_PREVIEW_AUTH_BYPASS=true` is combined with any Production signal.
 * - Hard fail-closed at request time on Production env, Production boundary,
 *   non-preview public mode, explicit kill-switch (`CKA_PREVIEW_AUTH_BYPASS=false`),
 *   or any `Host` / `X-Forwarded-Host` / `Origin` / `Referer` resolving to
 *   `cka-simulator.just-abay.com` (or legacy `cka-simulator.duckdns.org`).
 * - Strict CSRF validation (`PBG-EDGE-01`): requires explicit `Origin` (zero
 *   `Referer` fallback), rejects `Origin: "null"` and `Sec-Fetch-Site` in
 *   `{"cross-site", "same-site"}`, requires loopback `Host` for loopback
 *   `Origin`, and enforces exact host match for dynamic single-label
 *   `*.trycloudflare.com` (excluding `api.trycloudflare.com`) and `*.vercel.app`.
 */

import type { IncomingHttpHeaders } from 'node:http';

import type { Environment } from '../productionBoundary.ts';
import type { AuthAccountRow } from '../store.ts';
import { isHttpsRequest } from './google.ts';

export const PREVIEW_BYPASS_PROVIDER = 'preview';
export const PREVIEW_BYPASS_PROVIDER_SUB = 'preview-local-learner';
export const PREVIEW_BYPASS_EMAIL = 'preview@cka-simulator.local';
export const PREVIEW_BYPASS_NAME = 'Preview Learner';
export const PREVIEW_BYPASS_TOKEN_EXPIRES_AT = '1970-01-01T00:00:00.000Z';
export const PREVIEW_BYPASS_SESSION_MAX_AGE_SECONDS = 7200; // 2 hours
export const PREVIEW_BYPASS_SESSION_TTL_MS = PREVIEW_BYPASS_SESSION_MAX_AGE_SECONDS * 1000;
export const PREVIEW_BYPASS_RATE_LIMIT = 20;

export const PRODUCTION_HOSTNAME = 'cka-simulator.just-abay.com';
export const LEGACY_PRODUCTION_HOSTNAMES = ['cka-simulator.duckdns.org'] as const;
const PRODUCTION_HOSTNAMES = new Set<string>([
  PRODUCTION_HOSTNAME,
  ...LEGACY_PRODUCTION_HOSTNAMES,
]);

const TRYCLOUDFLARE_PREVIEW_ORIGIN_RE =
  /^https:\/\/(?!api\.trycloudflare\.com$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/;
const VERCEL_PREVIEW_ORIGIN_RE =
  /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.vercel\.app$/;
const PRODUCTION_HOST_FALLBACK_RE =
  /(?:^|[\s,/@])(?:cka-simulator\.just-abay\.com|cka-simulator\.duckdns\.org)\.?(?::\d+)?(?:$|[\s,/?#])/i;

export interface PreviewBypassEnvInput {
  CKA_PREVIEW_AUTH_BYPASS?: string;
  CKA_ENVIRONMENT?: string;
  CKA_PRODUCTION_BOUNDARY?: string;
  CKA_PREVIEW_MOCK_RUNNER?: string;
  CKA_PUBLIC_MODE?: string;
  CKA_ALLOWED_ORIGINS?: string;
  CKA_ALLOWED_PREVIEW_ORIGINS?: string;
  VITE_ALLOWED_PREVIEW_ORIGINS?: string;
  CKA_TRUST_PROXY?: string;
  VERCEL?: string;
}

export interface PreviewBypassBoundaryContext {
  environment?: Environment;
}

export interface PreviewBypassStartupOptions {
  boundaryEnvironment?: Environment;
  productionBoundaryEnabled?: boolean;
}

export function isPreviewProviderAccount(
  account: Pick<AuthAccountRow, 'provider'> | null | undefined,
): boolean {
  return Boolean(account && account.provider === PREVIEW_BYPASS_PROVIDER);
}

export function isPreviewBypassAccount(
  account: Pick<AuthAccountRow, 'provider' | 'providerSub'> | null | undefined,
): boolean {
  return Boolean(
    account &&
      account.provider === PREVIEW_BYPASS_PROVIDER &&
      account.providerSub === PREVIEW_BYPASS_PROVIDER_SUB,
  );
}

/**
 * Strictly parse `CKA_PREVIEW_AUTH_BYPASS`:
 * - `undefined` or empty/whitespace -> `null` (default `false`)
 * - `'true'` -> `true`
 * - `'false'` -> `false`
 * - Any other value -> throws fail-closed.
 */
export function parsePreviewAuthBypassFlag(raw: string | undefined): boolean | null {
  if (raw === undefined || raw.trim() === '') {
    return null;
  }
  if (raw === 'true') {
    return true;
  }
  if (raw === 'false') {
    return false;
  }
  throw new Error(
    'CKA_PREVIEW_AUTH_BYPASS must be "true", "false", or unset (received invalid value)',
  );
}

function hasProductionEnvSignals(
  env: PreviewBypassEnvInput,
  options: PreviewBypassStartupOptions = {},
): boolean {
  const ckaEnv = env.CKA_ENVIRONMENT?.trim().toLowerCase() ?? '';
  if (ckaEnv === 'production') {
    return true;
  }
  if (options.boundaryEnvironment === 'production' || options.productionBoundaryEnabled === true) {
    return true;
  }
  if (
    env.CKA_PRODUCTION_BOUNDARY === 'true' &&
    !(ckaEnv === 'preview' && env.CKA_PREVIEW_MOCK_RUNNER === 'true')
  ) {
    return true;
  }
  if (env.CKA_PUBLIC_MODE === 'true' && ckaEnv !== 'preview') {
    return true;
  }
  return false;
}

/**
 * Fail-closed startup guard for `createMainServer`, `createCliServer`, and `buildServer`.
 */
export function assertValidPreviewAuthBypassConfig(
  env: PreviewBypassEnvInput = process.env,
  options: PreviewBypassStartupOptions = {},
): void {
  const parsed = parsePreviewAuthBypassFlag(env.CKA_PREVIEW_AUTH_BYPASS);
  if (parsed === true && hasProductionEnvSignals(env, options)) {
    throw new Error(
      'CKA_PREVIEW_AUTH_BYPASS=true is forbidden in Production or non-preview public mode',
    );
  }
}

function headerValues(raw: string | string[] | undefined): string[] {
  if (raw === undefined) return [];
  return Array.isArray(raw) ? raw : [raw];
}

function normalizeHostname(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.+$/, '');
}

function parseHostHeaderEntry(raw: string): { hostname: string; host: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\s/\\@?#]/.test(trimmed)) return null;
  try {
    const parsed = new URL(`https://${trimmed}`);
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      return null;
    }
    const hostname = normalizeHostname(parsed.hostname);
    if (!hostname) return null;
    const host = parsed.port ? `${hostname}:${parsed.port}` : hostname;
    return { hostname, host };
  } catch {
    return null;
  }
}

function isProductionHostValue(raw: string): boolean {
  const parts = raw.split(',');
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const parsed = parseHostHeaderEntry(trimmed);
    if (parsed && PRODUCTION_HOSTNAMES.has(parsed.hostname)) {
      return true;
    }
    const stripped = normalizeHostname(trimmed.replace(/:\d+$/, ''));
    if (PRODUCTION_HOSTNAMES.has(stripped) || PRODUCTION_HOST_FALLBACK_RE.test(trimmed)) {
      return true;
    }
  }
  return false;
}

function isProductionUrlValue(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (PRODUCTION_HOSTNAMES.has(normalizeHostname(parsed.hostname))) {
      return true;
    }
  } catch {
    // Fall through to raw check for malformed values.
  }
  return PRODUCTION_HOST_FALLBACK_RE.test(trimmed);
}

/**
 * Returns `true` if `Host`, `X-Forwarded-Host`, `Origin`, or `Referer`
 * resolves to a Production hostname (`cka-simulator.just-abay.com` or legacy
 * `cka-simulator.duckdns.org`).
 */
export function hasProductionHostname(headers: IncomingHttpHeaders): boolean {
  for (const v of headerValues(headers.host)) {
    if (isProductionHostValue(v)) return true;
  }
  for (const v of headerValues(headers['x-forwarded-host'])) {
    if (isProductionHostValue(v)) return true;
  }
  for (const v of headerValues(headers.origin)) {
    if (isProductionUrlValue(v)) return true;
  }
  for (const v of headerValues(headers.referer)) {
    if (isProductionUrlValue(v)) return true;
  }
  return false;
}

/**
 * Request-time predicate determining whether Preview Google Sign-In Bypass is
 * available for the current request. Always fails closed in Production, on
 * `cka-simulator.just-abay.com` (and legacy `cka-simulator.duckdns.org`), on
 * normal local `post-merge`, and when explicitly disabled via
 * `CKA_PREVIEW_AUTH_BYPASS=false`.
 */
export function isPreviewAuthBypassAvailable(
  request: { headers: IncomingHttpHeaders },
  env: PreviewBypassEnvInput = process.env,
  productionBoundary?: PreviewBypassBoundaryContext | null,
): boolean {
  const rawFlag = env.CKA_PREVIEW_AUTH_BYPASS;
  const normalizedFlag = rawFlag?.trim().toLowerCase() ?? '';
  if (normalizedFlag === 'false') {
    return false;
  }
  if (normalizedFlag !== '' && rawFlag !== 'true') {
    // Invalid non-boolean flag always fails closed.
    return false;
  }
  if (
    hasProductionEnvSignals(env, {
      boundaryEnvironment: productionBoundary?.environment,
    })
  ) {
    return false;
  }
  if (hasProductionHostname(request.headers)) {
    return false;
  }

  const ckaEnv = env.CKA_ENVIRONMENT?.trim().toLowerCase() ?? '';
  return ckaEnv === 'preview' || rawFlag === 'true';
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '[::1]';
}

function isLoopbackHostHeader(raw: string | string[] | undefined): boolean {
  const values = headerValues(raw).map((v) => v.trim()).filter(Boolean);
  if (values.length !== 1) return false;
  const single = values[0]!;
  if (single.includes(',')) return false;
  const parsed = parseHostHeaderEntry(single);
  return Boolean(parsed && isLoopbackHostname(parsed.hostname));
}

function parseStrictHttpsOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\s,*;|\\]/.test(trimmed) || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.origin !== trimmed) return null;
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      return null;
    }
    const hostname = normalizeHostname(parsed.hostname);
    if (!hostname || PRODUCTION_HOSTNAMES.has(hostname) || isLoopbackHostname(hostname)) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function collectConfiguredPreviewOrigins(
  baseAllowedOrigins: ReadonlySet<string>,
  env: PreviewBypassEnvInput,
): Set<string> {
  const out = new Set<string>();
  for (const origin of baseAllowedOrigins) {
    const valid = parseStrictHttpsOrigin(origin);
    if (valid) out.add(valid);
  }
  for (const rawList of [env.CKA_ALLOWED_PREVIEW_ORIGINS, env.VITE_ALLOWED_PREVIEW_ORIGINS]) {
    if (typeof rawList !== 'string' || !rawList.trim()) continue;
    for (const part of rawList.split(',')) {
      const valid = parseStrictHttpsOrigin(part);
      if (valid) out.add(valid);
    }
  }
  return out;
}

function resolveCanonicalRequestHost(
  headers: IncomingHttpHeaders,
  env: PreviewBypassEnvInput,
): string | null {
  const trustProxy = env.VERCEL === '1' || env.CKA_TRUST_PROXY === 'true';
  if (trustProxy) {
    const xfhValues = headerValues(headers['x-forwarded-host']);
    for (const raw of xfhValues) {
      const first = raw
        .split(',')
        .map((p) => p.trim())
        .find((p) => p.length > 0);
      if (first) {
        const parsed = parseHostHeaderEntry(first);
        if (parsed) return parsed.host;
        return null;
      }
    }
  }

  const hostValues = headerValues(headers.host).map((v) => v.trim()).filter(Boolean);
  if (hostValues.length !== 1 || hostValues[0]!.includes(',')) return null;
  const parsed = parseHostHeaderEntry(hostValues[0]!);
  return parsed ? parsed.host : null;
}

function hasForbiddenSecFetchSite(headers: IncomingHttpHeaders): boolean {
  for (const raw of headerValues(headers['sec-fetch-site'])) {
    const value = raw.trim().toLowerCase();
    if (value === 'cross-site' || value === 'same-site') {
      return true;
    }
  }
  return false;
}

/**
 * Strict CSRF validation for `POST /api/auth/preview-bypass` and dynamic
 * preview origins (`PBG-EDGE-01`):
 * - Rejects missing `Origin` (zero `Referer` fallback) and `Origin: "null"`.
 * - Rejects `Sec-Fetch-Site` in `{"cross-site", "same-site"}`.
 * - Rejects any `cka-simulator.just-abay.com` (or legacy `cka-simulator.duckdns.org`) host/origin.
 * - Accepts ONLY:
 *   (a) Loopback `http://127.0.0.1:*` / `http://localhost:*` / `http://[::1]:*`
 *       `Origin` WHEN incoming `Host` is ALSO loopback (blocks DNS rebinding), OR
 *   (b) HTTPS non-production `Origin` in configured allowlist (`config.allowedOrigins`,
 *       `CKA_ALLOWED_PREVIEW_ORIGINS`, `VITE_ALLOWED_PREVIEW_ORIGINS`) OR matching
 *       single-label `https://<sub_id>.trycloudflare.com` (excluding `api.trycloudflare.com`)
 *       or `https://<sub_id>.vercel.app` WITH `parsedOrigin.host === canonicalRequestHost`.
 */
export function isAllowedPreviewBypassOrigin(
  headers: IncomingHttpHeaders,
  configuredOrigins: ReadonlySet<string> = new Set(),
  env: PreviewBypassEnvInput = process.env,
): boolean {
  if (hasProductionHostname(headers)) {
    return false;
  }
  if (hasForbiddenSecFetchSite(headers)) {
    return false;
  }

  const rawOrigins = headerValues(headers.origin).map((v) => v.trim()).filter(Boolean);
  if (rawOrigins.length !== 1) {
    return false;
  }
  const trimmedOrigin = rawOrigins[0]!;
  if (trimmedOrigin === 'null') {
    return false;
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(trimmedOrigin);
  } catch {
    return false;
  }
  if (parsedOrigin.origin !== trimmedOrigin) {
    return false;
  }
  if (PRODUCTION_HOSTNAMES.has(normalizeHostname(parsedOrigin.hostname))) {
    return false;
  }

  // (a) Loopback Origin + loopback incoming Host (blocks DNS rebinding)
  if (parsedOrigin.protocol === 'http:' && isLoopbackHostname(parsedOrigin.hostname)) {
    if (!isLoopbackHostHeader(headers.host)) {
      return false;
    }
    const xfhValues = headerValues(headers['x-forwarded-host']).map((v) => v.trim()).filter(Boolean);
    if (xfhValues.length > 0 && !isLoopbackHostHeader(xfhValues)) {
      return false;
    }
    return true;
  }

  // (b) HTTPS non-production Origin
  if (parsedOrigin.protocol !== 'https:') {
    return false;
  }
  if (isLoopbackHostname(parsedOrigin.hostname)) {
    return false;
  }

  const allowlistedPreviewOrigins = collectConfiguredPreviewOrigins(configuredOrigins, env);
  if (allowlistedPreviewOrigins.has(parsedOrigin.origin)) {
    return true;
  }

  const isDynamicPreviewHost =
    TRYCLOUDFLARE_PREVIEW_ORIGIN_RE.test(parsedOrigin.origin) ||
    VERCEL_PREVIEW_ORIGIN_RE.test(parsedOrigin.origin);
  if (!isDynamicPreviewHost) {
    return false;
  }

  const canonicalHost = resolveCanonicalRequestHost(headers, env);
  if (!canonicalHost) {
    return false;
  }
  return parsedOrigin.host.toLowerCase() === canonicalHost.toLowerCase();
}

/**
 * Determine whether `cka_session` should carry the `; Secure` attribute for
 * preview bypass mint/clear operations.
 */
export function shouldSetSecurePreviewSessionCookie(
  protocol: string | undefined,
  headers: IncomingHttpHeaders,
  env: PreviewBypassEnvInput = process.env,
): boolean {
  if (isHttpsRequest(protocol, headers)) return true;
  if (env.CKA_PUBLIC_MODE === 'true') return true;
  if (env.CKA_ENVIRONMENT?.trim().toLowerCase() === 'preview') return true;
  return false;
}
