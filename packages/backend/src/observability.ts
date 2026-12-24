/**
 * Zero-DB Prometheus 0.0.4 Metrics Registry + Opt-In Redacted Loki HTTP Batch Shipper.
 *
 * Uses only Node built-ins (`node:crypto`, `node:perf_hooks`, global `fetch`,
 * `AbortSignal.timeout`) — zero external npm dependencies.
 *
 * Security & Free-Tier invariants:
 * - `GET /api/metrics` executes 0 SQL queries and 0 Neon pool initializations.
 * - Constant-time SHA-256 + `crypto.timingSafeEqual` Bearer verification prevents
 *   both content and length timing leaks.
 * - All metric labels belong to closed TypeScript union enums (bounded cardinality,
 *   zero raw URLs, UUIDs, emails, tokens, passphrases, or IPs).
 * - Loki HTTP shipper is opt-in (auto-enabled on `preview` only when all 3
 *   `GRAFANA_LOKI_*` vars are configured; disabled by default on `local`/`production`
 *   to avoid duplicate ingestion alongside host Grafana Alloy).
 * - Every log record is deeply redacted BEFORE entering the bounded drop-oldest
 *   ring buffer; network/timeout/5xx errors are swallowed and never fail API calls.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';

import type { FetchLike } from './auth/google.ts';
import {
  assertDistinctSigningSecrets,
  requireStrongSecret,
  type Environment,
} from './productionBoundary.ts';

export const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

export const HTTP_DURATION_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const;

export const LAB_PROVISION_DURATION_BUCKETS = [
  0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120,
] as const;

export const LOKI_DEFAULT_MAX_BUFFER_SIZE = 256;
export const LOKI_DEFAULT_MAX_BATCH_SIZE = 50;
export const LOKI_DEFAULT_FLUSH_INTERVAL_MS = 200;
export const LOKI_DEFAULT_TIMEOUT_MS = 2_000;
export const LOKI_MAX_TIMEOUT_MS = 2_500;

export type ObservabilityEnvironment = 'local' | 'preview' | 'production';

export type HttpMethodLabel =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE'
  | 'HEAD'
  | 'OPTIONS'
  | 'OTHER';

export type HttpStatusClass = '2xx' | '3xx' | '4xx' | '5xx';

export type RouteGroup =
  | 'health'
  | 'metrics'
  | 'lockscreen'
  | 'auth'
  | 'drive_sync'
  | 'sessions'
  | 'labs'
  | 'exams'
  | 'study'
  | 'history'
  | 'usage_insight'
  | 'prerequisites'
  | 'content'
  | 'production_boundary'
  | 'runner'
  | 'admin'
  | 'static_spa'
  | 'not_found'
  | 'other';

export type WsRejectionReason =
  | 'invalid_session'
  | 'origin_forbidden'
  | 'lockscreen_locked'
  | 'unauthorized'
  | 'connection_limit'
  | 'invalid_ticket'
  | 'ticket_timeout'
  | 'message_limit'
  | 'payload_too_large'
  | 'policy_violation'
  | 'admin_lockout'
  | 'sandbox_capacity_exceeded'
  | 'sandbox_unavailable'
  | 'lab_access_pending'
  | 'account_banned';

export type LabAccessDenialReason = 'pending_approval' | 'banned';

export type TerminalPolicySeverityLabel = 'warning' | 'blocked';

export type TerminalPolicyCodeLabel =
  | 'HOST_POWER_CONTROL'
  | 'CONTAINER_OR_HOST_ESCAPE'
  | 'NETWORK_OR_IMDS_ABUSE'
  | 'DESTRUCTIVE_OR_RESOURCE_BOMB'
  | 'NODE_TOOL_ON_WORKSTATION';

export type LabProvisionResult = 'success' | 'error';

export type ExamGradeMode = 'exercise' | 'exam';
export type ExamGradeResult = 'passed' | 'failed' | 'error';

export type DriveSyncStrategy =
  | 'upload_local'
  | 'restore_drive'
  | 'merge'
  | 'push'
  | 'pull'
  | 'delete_remote';

export type DriveSyncResult =
  | 'success'
  | 'conflict_409'
  | 'auth_error'
  | 'upstream_error'
  | 'error';

export type DriveCleanupFailureKind = 'legacy' | 'duplicate';

export type LockscreenUnlockResult =
  | 'success'
  | 'invalid_401'
  | 'rate_limited_429'
  | 'error_503';

export type AuthLoginResult =
  | 'success'
  | 'not_allowed'
  | 'invalid_state'
  | 'rate_limited'
  | 'access_denied'
  | 'exchange_failed';

export type StorageAdapterLabel = 'neon' | 'sqlite' | 'upstash';

export type StorageOperationLabel =
  | 'hydrate'
  | 'flush'
  | 'oauth_state'
  | 'boundary_job'
  | 'boundary_nonce'
  | 'boundary_ticket'
  | 'lockscreen'
  | 'other';

export interface MetricsModeFlags {
  publicMode?: boolean;
  productionBoundary?: boolean;
  previewMockRunner?: boolean;
  neonStoreSync?: boolean;
  boundaryEnvironment?: Environment;
}

export interface MetricsConfig {
  enabled: boolean;
  explicitlyDisabled?: boolean;
  bearerToken: string | null;
  cloudOrPublicMode: boolean;
  environment: ObservabilityEnvironment;
  misconfigured?: boolean;
}

export type MetricsAccessDecision =
  | { allowed: true }
  | {
      allowed: false;
      statusCode: 401 | 404;
      error: 'UNAUTHORIZED' | 'Not Found';
      wwwAuthenticate?: 'Bearer';
    };

export interface DisabledLokiShipperConfig {
  enabled: false;
  environment: ObservabilityEnvironment;
}

export interface EnabledLokiShipperConfig {
  enabled: true;
  environment: ObservabilityEnvironment;
  pushUrl: string;
  user: string;
  apiKey: string;
  extraSecrets: string[];
}

export type LokiShipperConfig = DisabledLokiShipperConfig | EnabledLokiShipperConfig;

// ---------------------------------------------------------------------------
// Metrics Startup Validation & Fail-Closed Auth Helpers
// ---------------------------------------------------------------------------

const BEARER_HEADER_RE = /^Bearer ([!-~]+)$/;
const CONTROL_OR_SPACE_RE = /[\x00-\x20\x7f]/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const STRICT_DNS_HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const IPV4_LITERAL_RE = /^\d+(?:\.\d+)+$/;
const RAW_ENCODED_FORBIDDEN_RE = /%00|%5c|%2f|%25(?:2e|2f|5c|00)/i;
const RAW_DOT_SEGMENT_RE = /(?:^|\/)(?:\.\.|\.|%2e%2e|%2e\.|\.%2e|%2e)(?:\/|$)/i;

const SKIPPED_LOG_PATHS = new Set([
  '/health',
  '/ready',
  '/api/health',
  '/api/ready',
  '/api/metrics',
]);

/**
 * Strictly canonicalize an HTTP request target's pathname before security gating
 * (`onRequest`) and observability (`onResponse`).
 *
 * Returns `null` when the request target is malformed or contains raw/encoded
 * traversal segments, null bytes, backslashes, encoded slashes, double-encoded
 * path characters, or control characters.
 */
export function canonicalizeRequestPathname(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string') return null;
  const rawPath = rawUrl.split('?', 1)[0] ?? '';
  if (!rawPath.startsWith('/')) return null;

  if (
    rawPath.includes('\0') ||
    rawPath.includes('\\') ||
    CONTROL_CHAR_RE.test(rawPath) ||
    RAW_ENCODED_FORBIDDEN_RE.test(rawPath) ||
    RAW_DOT_SEGMENT_RE.test(rawPath)
  ) {
    return null;
  }

  const rawSegments = rawPath.split('/');
  const decodedSegments: string[] = new Array<string>(rawSegments.length);
  for (let i = 0; i < rawSegments.length; i += 1) {
    const rawSegment = rawSegments[i]!;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      return null;
    }
    if (
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0') ||
      CONTROL_CHAR_RE.test(decoded)
    ) {
      return null;
    }
    decodedSegments[i] = decoded;
  }

  return decodedSegments.join('/');
}

/**
 * Strictly parse `CKA_METRICS_ENABLED`:
 * - `undefined` -> `false`
 * - `'false'` -> `false`
 * - `'true'` -> `true`
 * - Any other value -> throws fail-closed.
 */
export function parseMetricsEnabled(raw: string | undefined): boolean {
  if (raw === undefined || raw === 'false') return false;
  if (raw === 'true') return true;
  throw new Error(
    'CKA_METRICS_ENABLED must be "true", "false", or unset (received invalid value)',
  );
}

/**
 * Validate `CKA_METRICS_BEARER_TOKEN` (or env-specific metrics bearer token).
 * When defined (including empty string `""`), rejects whitespace/control chars
 * and enforces `requireStrongSecret` (>= 32 chars, no weak/placeholder values).
 */
export function validateMetricsBearerToken(
  name: string,
  raw: string | undefined,
): string | null {
  if (raw === undefined) return null;
  if (raw.length === 0 || CONTROL_OR_SPACE_RE.test(raw)) {
    throw new Error(
      `${name} must be a strong secret (at least 32 printable ASCII characters without whitespace or control characters)`,
    );
  }
  return requireStrongSecret(name, raw);
}

export function resolveObservabilityEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  flags: MetricsModeFlags = {},
): ObservabilityEnvironment {
  if (
    flags.productionBoundary ||
    flags.boundaryEnvironment === 'production' ||
    env.CKA_PRODUCTION_BOUNDARY === 'true' ||
    env.CKA_ENVIRONMENT === 'production'
  ) {
    return 'production';
  }
  if (
    flags.previewMockRunner ||
    flags.boundaryEnvironment === 'preview' ||
    env.CKA_ENVIRONMENT === 'preview' ||
    env.CKA_PREVIEW_MOCK_RUNNER === 'true'
  ) {
    return 'preview';
  }
  return 'local';
}

export function isCloudOrPublicMode(
  env: NodeJS.ProcessEnv = process.env,
  flags: MetricsModeFlags = {},
): boolean {
  return (
    Boolean(flags.publicMode) ||
    env.CKA_PUBLIC_MODE === 'true' ||
    env.CKA_PRODUCTION_BOUNDARY === 'true' ||
    env.CKA_PREVIEW_MOCK_RUNNER === 'true' ||
    env.CKA_STORAGE_ADAPTER === 'neon' ||
    env.CKA_ENVIRONMENT === 'preview' ||
    env.CKA_ENVIRONMENT === 'production' ||
    Boolean(flags.productionBoundary) ||
    Boolean(flags.previewMockRunner) ||
    Boolean(flags.neonStoreSync)
  );
}

/**
 * Strictly resolve and validate metrics configuration at server startup.
 * Fails closed (throws) on invalid `CKA_METRICS_ENABLED`, weak/empty/whitespace
 * `CKA_METRICS_BEARER_TOKEN`, or secret reuse against signing secrets.
 */
export function resolveMetricsConfig(
  env: NodeJS.ProcessEnv = process.env,
  flags: MetricsModeFlags = {},
): MetricsConfig {
  const environment = resolveObservabilityEnvironment(env, flags);
  const enabled = parseMetricsEnabled(env.CKA_METRICS_ENABLED);
  const explicitlyDisabled = env.CKA_METRICS_ENABLED === 'false';
  const sharedBearerToken = validateMetricsBearerToken(
    'CKA_METRICS_BEARER_TOKEN',
    env.CKA_METRICS_BEARER_TOKEN,
  );
  const previewBearerToken = validateMetricsBearerToken(
    'CKA_PREVIEW_METRICS_BEARER_TOKEN',
    env.CKA_PREVIEW_METRICS_BEARER_TOKEN,
  );
  const productionBearerToken = validateMetricsBearerToken(
    'CKA_PRODUCTION_METRICS_BEARER_TOKEN',
    env.CKA_PRODUCTION_METRICS_BEARER_TOKEN,
  );
  assertDistinctSigningSecrets(env);

  const bearerToken =
    environment === 'preview'
      ? (previewBearerToken ?? sharedBearerToken)
      : environment === 'production'
        ? (productionBearerToken ?? sharedBearerToken)
        : sharedBearerToken;

  return {
    enabled,
    explicitlyDisabled,
    bearerToken,
    cloudOrPublicMode: isCloudOrPublicMode(env, flags),
    environment,
  };
}

/**
 * Non-throwing metrics config resolver for direct `buildServer()` fixtures:
 * fails closed if env contains invalid metrics config.
 */
export function resolveMetricsConfigSafe(
  env: NodeJS.ProcessEnv = process.env,
  flags: MetricsModeFlags = {},
): MetricsConfig {
  try {
    return resolveMetricsConfig(env, flags);
  } catch {
    return {
      enabled: false,
      explicitlyDisabled: true,
      bearerToken: null,
      cloudOrPublicMode: isCloudOrPublicMode(env, flags),
      environment: resolveObservabilityEnvironment(env, flags),
      misconfigured: true,
    };
  }
}

/**
 * Constant-time `Authorization: Bearer <token>` verification:
 * - Strictly parses `/^Bearer ([!-~]+)$/`.
 * - Hashes both supplied and configured tokens with SHA-256 (32 bytes each)
 *   and compares via `crypto.timingSafeEqual` to prevent content & length leaks.
 */
export function verifyMetricsBearerAuth(
  authorizationHeader: string | string[] | undefined,
  expectedToken: string,
): boolean {
  if (typeof authorizationHeader !== 'string' || expectedToken.length === 0) {
    return false;
  }
  const match = BEARER_HEADER_RE.exec(authorizationHeader);
  if (!match || !match[1]) return false;

  const suppliedDigest = createHash('sha256').update(match[1], 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expectedToken, 'utf8').digest();
  return timingSafeEqual(suppliedDigest, expectedDigest);
}

/**
 * Strict socket-level loopback check. NEVER trusts `X-Forwarded-For` or `X-Real-IP`.
 */
export function isStrictLoopbackRemoteAddress(remoteAddress: string | undefined): boolean {
  if (typeof remoteAddress !== 'string') return false;
  return LOOPBACK_ADDRESSES.has(remoteAddress);
}

/**
 * Evaluate fail-closed access control for `GET`/`HEAD /api/metrics`.
 */
export function evaluateMetricsAccess(params: {
  config: MetricsConfig;
  authorizationHeader: string | string[] | undefined;
  remoteAddress: string | undefined;
}): MetricsAccessDecision {
  const { config, authorizationHeader, remoteAddress } = params;
  if (config.misconfigured || config.explicitlyDisabled) {
    return { allowed: false, statusCode: 404, error: 'Not Found' };
  }

  if (config.cloudOrPublicMode) {
    if (!config.bearerToken) {
      return { allowed: false, statusCode: 404, error: 'Not Found' };
    }
    if (verifyMetricsBearerAuth(authorizationHeader, config.bearerToken)) {
      return { allowed: true };
    }
    return {
      allowed: false,
      statusCode: 401,
      error: 'UNAUTHORIZED',
      wwwAuthenticate: 'Bearer',
    };
  }

  // Local non-public mode
  if (config.bearerToken) {
    if (verifyMetricsBearerAuth(authorizationHeader, config.bearerToken)) {
      return { allowed: true };
    }
    return {
      allowed: false,
      statusCode: 401,
      error: 'UNAUTHORIZED',
      wwwAuthenticate: 'Bearer',
    };
  }

  if (config.enabled) {
    if (isStrictLoopbackRemoteAddress(remoteAddress)) {
      return { allowed: true };
    }
    return {
      allowed: false,
      statusCode: 401,
      error: 'UNAUTHORIZED',
      wwwAuthenticate: 'Bearer',
    };
  }

  return { allowed: false, statusCode: 404, error: 'Not Found' };
}

// ---------------------------------------------------------------------------
// Bounded-Cardinality HTTP Normalizers
// ---------------------------------------------------------------------------

export function normalizeHttpMethod(method: string | undefined): HttpMethodLabel {
  switch ((method ?? '').toUpperCase()) {
    case 'GET':
      return 'GET';
    case 'POST':
      return 'POST';
    case 'PUT':
      return 'PUT';
    case 'PATCH':
      return 'PATCH';
    case 'DELETE':
      return 'DELETE';
    case 'HEAD':
      return 'HEAD';
    case 'OPTIONS':
      return 'OPTIONS';
    default:
      return 'OTHER';
  }
}

export function normalizeStatusClass(statusCode: number): HttpStatusClass {
  if (statusCode >= 200 && statusCode < 300) return '2xx';
  if (statusCode >= 300 && statusCode < 400) return '3xx';
  if (statusCode >= 400 && statusCode < 500) return '4xx';
  if (statusCode >= 500) return '5xx';
  return '2xx';
}

export function isSkippedLogPath(rawUrlOrPath: string): boolean {
  const canonical = canonicalizeRequestPathname(rawUrlOrPath);
  if (canonical === null) return false;
  return SKIPPED_LOG_PATHS.has(canonical);
}

/**
 * Map a request pathname + response status + optional Fastify matched route
 * template into a strictly bounded `RouteGroup` enum.
 *
 * Unmatched 404 routes ALWAYS collapse into `'not_found'` so scanner URLs
 * cannot cause label cardinality explosion.
 */
export function classifyRouteGroup(
  rawUrlOrPath: string,
  statusCode: number,
  matchedRouteUrl?: string,
): RouteGroup {
  if (matchedRouteUrl === '/api/metrics') return 'metrics';
  const pathname = canonicalizeRequestPathname(rawUrlOrPath);
  if (pathname === null) {
    return statusCode === 404 ? 'not_found' : 'other';
  }

  if (pathname === '/api/metrics') return 'metrics';
  if (
    pathname === '/health' ||
    pathname === '/ready' ||
    pathname === '/api/health' ||
    pathname === '/api/ready'
  ) {
    return 'health';
  }

  // Unmatched routes returning 404 (or caught by the wildcard SPA fallback returning 404)
  // MUST collapse into a single `not_found` time series.
  if (statusCode === 404 && (!matchedRouteUrl || matchedRouteUrl === '/*')) {
    return 'not_found';
  }

  if (pathname.startsWith('/api/lockscreen')) return 'lockscreen';
  if (pathname.startsWith('/api/auth/')) return 'auth';
  if (pathname.startsWith('/api/sync/drive/')) return 'drive_sync';
  if (pathname.startsWith('/api/production/')) return 'production_boundary';
  if (pathname.startsWith('/api/runner/')) return 'runner';
  if (pathname.startsWith('/api/admin/')) return 'admin';
  if (pathname === '/api/prerequisites') return 'prerequisites';
  if (pathname === '/api/usage' || pathname === '/api/insight') return 'usage_insight';
  if (
    pathname === '/api/history' ||
    pathname.startsWith('/api/history/') ||
    pathname === '/api/attempts' ||
    pathname === '/api/attendance'
  ) {
    return 'history';
  }
  if (pathname.startsWith('/api/study/')) return 'study';
  if (
    pathname === '/api/exercises' ||
    pathname === '/api/changelog' ||
    pathname.startsWith('/api/docs/')
  ) {
    return 'content';
  }
  if (pathname === '/api/mock-exams' || pathname.startsWith('/api/mock-exams/')) {
    return 'exams';
  }
  if (pathname.startsWith('/api/sessions') || pathname.startsWith('/api/session/')) {
    if (/^\/api\/sessions\/[^/]+\/labs\//.test(pathname)) return 'labs';
    if (/^\/api\/sessions\/[^/]+\/(?:setup|grade|verify-task)$/.test(pathname)) return 'labs';
    if (/^\/api\/sessions\/[^/]+\/(?:submit|reveal|prep)$/.test(pathname)) return 'exams';
    return 'sessions';
  }

  if (matchedRouteUrl === '/' || matchedRouteUrl === '/*') {
    return 'static_spa';
  }

  return 'other';
}

// ---------------------------------------------------------------------------
// Prometheus 0.0.4 Metrics Registry
// ---------------------------------------------------------------------------

function escapePromLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function formatPromLabels(labels: ReadonlyArray<readonly [string, string]>): string {
  if (labels.length === 0) return '';
  const parts = labels.map(([k, v]) => `${k}="${escapePromLabelValue(v)}"`);
  return `{${parts.join(',')}}`;
}

function formatPromValue(value: number): string {
  if (!Number.isFinite(value)) return '0';
  return String(value);
}

interface HistogramSample {
  buckets: number[];
  sum: number;
  count: number;
}

class BoundedHistogram {
  readonly bounds: readonly number[];
  private readonly series = new Map<string, { labels: ReadonlyArray<readonly [string, string]>; sample: HistogramSample }>();

  constructor(bounds: readonly number[]) {
    this.bounds = bounds;
  }

  ensureSeries(key: string, labels: ReadonlyArray<readonly [string, string]>): HistogramSample {
    let entry = this.series.get(key);
    if (!entry) {
      entry = {
        labels,
        sample: {
          buckets: new Array<number>(this.bounds.length).fill(0),
          sum: 0,
          count: 0,
        },
      };
      this.series.set(key, entry);
    }
    return entry.sample;
  }

  observe(key: string, labels: ReadonlyArray<readonly [string, string]>, valueSeconds: number): void {
    const safeVal = Number.isFinite(valueSeconds) && valueSeconds >= 0 ? valueSeconds : 0;
    const sample = this.ensureSeries(key, labels);
    for (let i = 0; i < this.bounds.length; i += 1) {
      if (safeVal <= this.bounds[i]!) {
        sample.buckets[i] = (sample.buckets[i] ?? 0) + 1;
      }
    }
    sample.sum += safeVal;
    sample.count += 1;
  }

  renderLines(metricName: string): string[] {
    const lines: string[] = [];
    for (const { labels, sample } of this.series.values()) {
      for (let i = 0; i < this.bounds.length; i += 1) {
        const bucketLabels = [...labels, ['le', String(this.bounds[i]!)] as const];
        lines.push(`${metricName}_bucket${formatPromLabels(bucketLabels)} ${sample.buckets[i] ?? 0}`);
      }
      const infLabels = [...labels, ['le', '+Inf'] as const];
      lines.push(`${metricName}_bucket${formatPromLabels(infLabels)} ${sample.count}`);
      lines.push(`${metricName}_sum${formatPromLabels(labels)} ${formatPromValue(sample.sum)}`);
      lines.push(`${metricName}_count${formatPromLabels(labels)} ${sample.count}`);
    }
    return lines;
  }
}

class BoundedCounter {
  private readonly series = new Map<string, { labels: ReadonlyArray<readonly [string, string]>; value: number }>();

  init(key: string, labels: ReadonlyArray<readonly [string, string]>): void {
    if (!this.series.has(key)) {
      this.series.set(key, { labels, value: 0 });
    }
  }

  inc(key: string, labels: ReadonlyArray<readonly [string, string]>, delta = 1): void {
    const existing = this.series.get(key);
    if (existing) {
      existing.value += delta;
    } else {
      this.series.set(key, { labels, value: delta });
    }
  }

  renderLines(metricName: string): string[] {
    const lines: string[] = [];
    for (const { labels, value } of this.series.values()) {
      lines.push(`${metricName}${formatPromLabels(labels)} ${formatPromValue(value)}`);
    }
    return lines;
  }
}

export interface MetricsRegistryOptions {
  environment: ObservabilityEnvironment;
  getActiveLabSessions?: () => number;
  isNeonPoolInitialized?: () => boolean;
}

export class MetricsRegistry {
  readonly environment: ObservabilityEnvironment;
  private readonly getActiveLabSessions: () => number;
  private readonly isNeonPoolInitialized: () => boolean;
  private readonly eventLoopDelay: IntervalHistogram;
  private readonly resolutionNs = 20_000_000; // 20ms
  private lastEventLoopLagSeconds = 0;
  private closed = false;

  private wsConnectionsActive = 0;

  private readonly httpRequests = new BoundedCounter();
  private readonly httpDuration = new BoundedHistogram(HTTP_DURATION_BUCKETS);
  private readonly wsRejections = new BoundedCounter();
  private readonly labProvisions = new BoundedCounter();
  private readonly labProvisionDuration = new BoundedHistogram(LAB_PROVISION_DURATION_BUCKETS);
  private readonly examGrades = new BoundedCounter();
  private readonly driveSyncs = new BoundedCounter();
  private readonly driveCleanupFailures = new BoundedCounter();
  private readonly lockscreenUnlocks = new BoundedCounter();
  private readonly authLogins = new BoundedCounter();
  private readonly storageErrors = new BoundedCounter();
  private readonly terminalPolicyEvents = new BoundedCounter();
  private readonly labAccessDenials = new BoundedCounter();

  constructor(options: MetricsRegistryOptions) {
    this.environment = options.environment;
    this.getActiveLabSessions = options.getActiveLabSessions ?? (() => 0);
    this.isNeonPoolInitialized = options.isNeonPoolInitialized ?? (() => false);

    this.eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
    this.eventLoopDelay.enable();

    // Pre-initialize key counters to 0 so Grafana Cloud dashboards and alert
    // rules see valid 0-valued series immediately at startup.
    const lockscreenResults: readonly LockscreenUnlockResult[] = [
      'success',
      'invalid_401',
      'rate_limited_429',
      'error_503',
    ];
    for (const result of lockscreenResults) {
      this.lockscreenUnlocks.init(result, [['result', result]]);
    }

    const authLoginResults: readonly AuthLoginResult[] = [
      'success',
      'not_allowed',
      'invalid_state',
      'rate_limited',
      'access_denied',
      'exchange_failed',
    ];
    for (const result of authLoginResults) {
      this.authLogins.init(result, [['result', result]]);
    }

    const labProvisionResults: readonly LabProvisionResult[] = ['success', 'error'];
    for (const result of labProvisionResults) {
      this.labProvisions.init(result, [['result', result]]);
    }
    this.labProvisionDuration.ensureSeries('', []);

    const gradeModes: readonly ExamGradeMode[] = ['exercise', 'exam'];
    const gradeResults: readonly ExamGradeResult[] = ['passed', 'failed', 'error'];
    for (const mode of gradeModes) {
      for (const result of gradeResults) {
        this.examGrades.init(`${mode}|${result}`, [
          ['mode', mode],
          ['result', result],
        ]);
      }
    }
  }

  recordHttpRequest(
    method: HttpMethodLabel,
    routeGroup: RouteGroup,
    statusCode: number,
    durationSeconds: number,
  ): void {
    const statusClass = normalizeStatusClass(statusCode);
    this.httpRequests.inc(`${method}|${routeGroup}|${statusClass}`, [
      ['method', method],
      ['route_group', routeGroup],
      ['status_class', statusClass],
    ]);
    this.httpDuration.observe(routeGroup, [['route_group', routeGroup]], durationSeconds);
  }

  incrementWsConnections(): void {
    this.wsConnectionsActive += 1;
  }

  decrementWsConnections(): void {
    this.wsConnectionsActive = Math.max(0, this.wsConnectionsActive - 1);
  }

  recordWsRejection(reason: WsRejectionReason): void {
    this.wsRejections.inc(reason, [['reason', reason]]);
  }

  recordLabAccessDenied(reason: LabAccessDenialReason): void {
    this.labAccessDenials.inc(reason, [['reason', reason]]);
  }

  recordLabProvision(result: LabProvisionResult, durationSeconds: number): void {
    this.labProvisions.inc(result, [['result', result]]);
    this.labProvisionDuration.observe('', [], durationSeconds);
  }

  recordExamGrade(mode: ExamGradeMode, result: ExamGradeResult): void {
    this.examGrades.inc(`${mode}|${result}`, [
      ['mode', mode],
      ['result', result],
    ]);
  }

  recordDriveSync(strategy: DriveSyncStrategy, result: DriveSyncResult): void {
    this.driveSyncs.inc(`${strategy}|${result}`, [
      ['strategy', strategy],
      ['result', result],
    ]);
  }

  recordDriveCleanupFailure(kind: DriveCleanupFailureKind): void {
    this.driveCleanupFailures.inc(kind, [['kind', kind]]);
  }

  recordLockscreenUnlock(result: LockscreenUnlockResult): void {
    this.lockscreenUnlocks.inc(result, [['result', result]]);
  }

  recordAuthLogin(result: AuthLoginResult): void {
    this.authLogins.inc(result, [['result', result]]);
  }

  recordStorageError(adapter: StorageAdapterLabel, operation: StorageOperationLabel): void {
    this.storageErrors.inc(`${adapter}|${operation}`, [
      ['adapter', adapter],
      ['operation', operation],
    ]);
  }

  recordTerminalPolicyEvent(
    severity: TerminalPolicySeverityLabel,
    code: TerminalPolicyCodeLabel,
  ): void {
    this.terminalPolicyEvents.inc(`${this.environment}|${severity}|${code}`, [
      ['environment', this.environment],
      ['severity', severity],
      ['code', code],
    ]);
  }

  private sampleEventLoopLagSeconds(): number {
    if (!this.closed && this.eventLoopDelay.count > 0) {
      const meanNs = this.eventLoopDelay.mean;
      if (Number.isFinite(meanNs) && meanNs >= 0) {
        this.lastEventLoopLagSeconds = Math.max(0, (meanNs - this.resolutionNs) / 1e9);
      }
      if (this.eventLoopDelay.count > 50) {
        this.eventLoopDelay.reset();
      }
    }
    return this.lastEventLoopLagSeconds;
  }

  /**
   * Render all metrics in strict Prometheus exposition format `0.0.4`.
   * Passive and allocation-light: 0 SQL queries, 0 network calls.
   */
  renderPrometheusText(): string {
    const mem = process.memoryUsage();
    const uptimeSeconds = process.uptime();
    const lagSeconds = this.sampleEventLoopLagSeconds();
    const activeLabSessions = Math.max(0, this.getActiveLabSessions());
    const neonPoolInit = this.isNeonPoolInitialized() ? 1 : 0;

    const out: string[] = [];
    const pushFamily = (help: string, type: 'gauge' | 'counter' | 'histogram', name: string, lines: string[]) => {
      out.push(`# HELP ${name} ${help}`);
      out.push(`# TYPE ${name} ${type}`);
      for (const line of lines) out.push(line);
    };

    // 1. Runtime
    pushFamily(
      'Build and runtime environment information for the CKA Simulator backend.',
      'gauge',
      'cka_build_info',
      [`cka_build_info${formatPromLabels([['environment', this.environment]])} 1`],
    );
    pushFamily(
      'Node.js process uptime in seconds.',
      'gauge',
      'process_uptime_seconds',
      [`process_uptime_seconds ${formatPromValue(uptimeSeconds)}`],
    );
    pushFamily(
      'Resident memory size in bytes.',
      'gauge',
      'process_resident_memory_bytes',
      [`process_resident_memory_bytes ${formatPromValue(mem.rss)}`],
    );
    pushFamily(
      'Node.js V8 heap used size in bytes.',
      'gauge',
      'nodejs_heap_used_bytes',
      [`nodejs_heap_used_bytes ${formatPromValue(mem.heapUsed)}`],
    );
    pushFamily(
      'Mean Node.js event loop lag in seconds.',
      'gauge',
      'nodejs_eventloop_lag_seconds',
      [`nodejs_eventloop_lag_seconds ${formatPromValue(lagSeconds)}`],
    );

    // 2. HTTP & WebSocket
    pushFamily(
      'Total HTTP requests handled, labeled by method, bounded route_group, and status_class.',
      'counter',
      'cka_http_requests_total',
      this.httpRequests.renderLines('cka_http_requests_total'),
    );
    pushFamily(
      'HTTP request duration in seconds, labeled by bounded route_group.',
      'histogram',
      'cka_http_request_duration_seconds',
      this.httpDuration.renderLines('cka_http_request_duration_seconds'),
    );
    pushFamily(
      'Currently active terminal WebSocket connections.',
      'gauge',
      'cka_ws_terminal_connections_active',
      [`cka_ws_terminal_connections_active ${this.wsConnectionsActive}`],
    );
    pushFamily(
      'Total rejected or terminated terminal WebSocket connections by reason.',
      'counter',
      'cka_ws_terminal_rejections_total',
      this.wsRejections.renderLines('cka_ws_terminal_rejections_total'),
    );

    // 3. Domain & Security
    pushFamily(
      'Currently active (running or preparing) lab and exam sessions.',
      'gauge',
      'cka_lab_sessions_active',
      [`cka_lab_sessions_active ${activeLabSessions}`],
    );
    pushFamily(
      'Total lab and cluster provisioning attempts by outcome.',
      'counter',
      'cka_lab_provision_total',
      this.labProvisions.renderLines('cka_lab_provision_total'),
    );
    pushFamily(
      'Lab and cluster provisioning duration in seconds.',
      'histogram',
      'cka_lab_provision_duration_seconds',
      this.labProvisionDuration.renderLines('cka_lab_provision_duration_seconds'),
    );
    pushFamily(
      'Total lab access denials by bounded moderation reason.',
      'counter',
      'cka_lab_access_denials_total',
      this.labAccessDenials.renderLines('cka_lab_access_denials_total'),
    );
    pushFamily(
      'Total exercise and exam grading outcomes by mode and result.',
      'counter',
      'cka_exam_grades_total',
      this.examGrades.renderLines('cka_exam_grades_total'),
    );
    pushFamily(
      'Total Google Drive sync operations by strategy and result.',
      'counter',
      'cka_drive_sync_total',
      this.driveSyncs.renderLines('cka_drive_sync_total'),
    );
    pushFamily(
      'Total Google Drive snapshot cleanup failures by bounded file kind.',
      'counter',
      'cka_drive_cleanup_failures_total',
      this.driveCleanupFailures.renderLines('cka_drive_cleanup_failures_total'),
    );
    pushFamily(
      'Total Admin Passphrase Lock Screen unlock attempts by outcome.',
      'counter',
      'cka_lockscreen_unlock_total',
      this.lockscreenUnlocks.renderLines('cka_lockscreen_unlock_total'),
    );
    pushFamily(
      'Total Google OAuth login callback outcomes.',
      'counter',
      'cka_auth_login_total',
      this.authLogins.renderLines('cka_auth_login_total'),
    );
    pushFamily(
      'Whether the lazy Neon PostgreSQL pool has been initialized (0 or 1).',
      'gauge',
      'cka_neon_pool_initialized',
      [`cka_neon_pool_initialized ${neonPoolInit}`],
    );
    pushFamily(
      'Total storage adapter errors by adapter and operation.',
      'counter',
      'cka_storage_errors_total',
      this.storageErrors.renderLines('cka_storage_errors_total'),
    );
    pushFamily(
      'Total learner terminal command policy events by environment, severity, and code.',
      'counter',
      'cka_terminal_policy_events_total',
      this.terminalPolicyEvents.renderLines('cka_terminal_policy_events_total'),
    );

    return `${out.join('\n')}\n`;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.eventLoopDelay.disable();
  }
}

// ---------------------------------------------------------------------------
// Opt-In Redacted Loki HTTP Batch Shipper (Vercel Hobby Preview)
// ---------------------------------------------------------------------------

/**
 * Strictly parse `CKA_LOKI_HTTP_SHIPPER_ENABLED`:
 * - `undefined` -> `undefined` (auto policy: preview=auto, local/production=off)
 * - `'false'` -> `false`
 * - `'true'` -> `true`
 * - Any other value -> throws fail-closed.
 */
export function parseLokiShipperEnabled(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'false') return false;
  if (raw === 'true') return true;
  throw new Error(
    'CKA_LOKI_HTTP_SHIPPER_ENABLED must be "true", "false", or unset (received invalid value)',
  );
}

function isDisallowedLokiHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  if (!lower) return true;
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal')
  ) {
    return true;
  }
  if (
    lower.includes(':') ||
    lower.startsWith('[') ||
    lower.endsWith(']') ||
    IPV4_LITERAL_RE.test(lower) ||
    isIP(lower) !== 0
  ) {
    return true;
  }
  return !STRICT_DNS_HOST_RE.test(lower);
}

/**
 * Validate `GRAFANA_LOKI_URL` and normalize its push path:
 * - Strictly `https:` only
 * - No whitespace/control chars, no userinfo (`username`/`password`), no query, no fragment
 * - Strict public DNS hostname only (rejects `localhost`, `*.localhost`, `*.local`,
 *   `*.internal`, and all IPv4/IPv6 literals including link-local / RFC1918 / IPv4-mapped IPv6)
 * - Pathname strictly restricted to `""`, `"/"`, `"/loki/api/v1/push"`, or `"/loki/api/v1/push/"`,
 *   all normalized to `"/loki/api/v1/push"`
 */
export function parseGrafanaLokiUrl(raw: string | undefined): string {
  if (typeof raw !== 'string') {
    throw new Error('GRAFANA_LOKI_URL must be a valid https:// URL');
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
      'GRAFANA_LOKI_URL must be a clean https:// URL without whitespace, userinfo, query string, or fragment',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('GRAFANA_LOKI_URL must be a valid https:// URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('GRAFANA_LOKI_URL must use https:// protocol only');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('GRAFANA_LOKI_URL must not contain username or password userinfo');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error('GRAFANA_LOKI_URL must not contain query string or fragment');
  }
  const hostname = parsed.hostname.trim().toLowerCase();
  if (isDisallowedLokiHostname(hostname)) {
    throw new Error('GRAFANA_LOKI_URL must contain a valid public DNS hostname');
  }

  if (
    parsed.pathname !== '' &&
    parsed.pathname !== '/' &&
    parsed.pathname !== '/loki/api/v1/push' &&
    parsed.pathname !== '/loki/api/v1/push/'
  ) {
    throw new Error(
      'GRAFANA_LOKI_URL pathname must be empty, "/", or "/loki/api/v1/push"',
    );
  }
  parsed.pathname = '/loki/api/v1/push';
  return parsed.toString();
}

function validateGrafanaLokiCredential(name: string, raw: string | undefined, disallowColon = false): string {
  if (typeof raw !== 'string' || raw.length === 0 || CONTROL_OR_SPACE_RE.test(raw)) {
    throw new Error(`${name} must be a non-empty value without whitespace or control characters`);
  }
  if (disallowColon && raw.includes(':')) {
    throw new Error(`${name} must not contain ":"`);
  }
  return raw;
}

/**
 * Resolve Loki HTTP batch shipper configuration with fail-closed startup validation.
 */
export function resolveLokiShipperConfig(
  env: NodeJS.ProcessEnv = process.env,
  environment: ObservabilityEnvironment = resolveObservabilityEnvironment(env),
): LokiShipperConfig {
  const override = parseLokiShipperEnabled(env.CKA_LOKI_HTTP_SHIPPER_ENABLED);
  if (override === false) {
    return { enabled: false, environment };
  }

  const rawUrl = env.GRAFANA_LOKI_URL;
  const rawUser = env.GRAFANA_LOKI_USER;
  const rawApiKey = env.GRAFANA_API_KEY;
  const hasUrl = typeof rawUrl === 'string' && rawUrl.trim().length > 0;
  const hasUser = typeof rawUser === 'string' && rawUser.trim().length > 0;
  const hasApiKey = typeof rawApiKey === 'string' && rawApiKey.trim().length > 0;

  let shouldEnable = false;
  if (override === true) {
    if (!hasUrl || !hasUser || !hasApiKey) {
      throw new Error(
        'CKA_LOKI_HTTP_SHIPPER_ENABLED=true requires GRAFANA_LOKI_URL, GRAFANA_LOKI_USER, and GRAFANA_API_KEY',
      );
    }
    shouldEnable = true;
  } else if (environment === 'preview') {
    if (!hasUrl && !hasUser && !hasApiKey) {
      return { enabled: false, environment };
    }
    if (!hasUrl || !hasUser || !hasApiKey) {
      throw new Error(
        'Partial Grafana Loki configuration on preview: GRAFANA_LOKI_URL, GRAFANA_LOKI_USER, and GRAFANA_API_KEY must all be set together',
      );
    }
    shouldEnable = true;
  } else {
    // Local & production default to host Alloy log shipping to avoid duplicate ingestion.
    return { enabled: false, environment };
  }

  if (!shouldEnable) {
    return { enabled: false, environment };
  }

  const pushUrl = parseGrafanaLokiUrl(rawUrl);
  const user = validateGrafanaLokiCredential('GRAFANA_LOKI_USER', rawUser, true);
  const apiKey = validateGrafanaLokiCredential('GRAFANA_API_KEY', rawApiKey, false);

  const extraSecretsSet = new Set<string>();
  const extraSecretEnvKeys = [
    'GRAFANA_API_KEY',
    'CKA_METRICS_BEARER_TOKEN',
    'CKA_PREVIEW_METRICS_BEARER_TOKEN',
    'CKA_PRODUCTION_METRICS_BEARER_TOKEN',
    'CKA_RELEASE_IDENTITY_TOKEN',
    'CKA_RUNNER_SIGNING_SECRET',
    'CKA_CALLBACK_SIGNING_SECRET',
    'CKA_PREVIEW_RUNNER_SIGNING_SECRET',
    'CKA_PREVIEW_CALLBACK_SIGNING_SECRET',
    'CKA_LOCKSCREEN_SIGNING_SECRET',
    'CKA_LOCKSCREEN_PASSPHRASE_HASH',
    'CKA_TERMINAL_ADMIN_PASSPHRASE_HASH',
    'CKA_TOKEN_ENCRYPTION_KEY',
    'CKA_AUTH_SIGNING_SECRET',
    'GOOGLE_CLIENT_SECRET',
    'UPSTASH_REDIS_REST_TOKEN_PREVIEW',
    'UPSTASH_REDIS_REST_TOKEN_PRODUCTION',
    'UPSTASH_REDIS_REST_TOKEN_LOCAL',
  ] as const;
  if (apiKey.length >= 8) extraSecretsSet.add(apiKey);
  for (const key of extraSecretEnvKeys) {
    const val = env[key];
    if (typeof val === 'string' && val.length >= 8) {
      extraSecretsSet.add(val);
    }
  }
  const extraSecrets = [...extraSecretsSet];

  return {
    enabled: true,
    environment,
    pushUrl,
    user,
    apiKey,
    extraSecrets,
  };
}

export function resolveLokiShipperConfigSafe(
  env: NodeJS.ProcessEnv = process.env,
  environment: ObservabilityEnvironment = resolveObservabilityEnvironment(env),
): LokiShipperConfig {
  try {
    return resolveLokiShipperConfig(env, environment);
  } catch {
    return { enabled: false, environment };
  }
}

// ---------------------------------------------------------------------------
// Deep Pre-Queue Redaction (`redactForLoki`)
// ---------------------------------------------------------------------------

const REDACTED = '[REDACTED]';

const SENSITIVE_KEYS_NORMALIZED = new Set([
  'authorization',
  'cookie',
  'setcookie',
  'passphrase',
  'passphrasehash',
  'password',
  'passwordhash',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'sessiontoken',
  'bearertoken',
  'unlocktoken',
  'csrftoken',
  'upstashtoken',
  'releaseidentitytoken',
  'ckareleaseidentitytoken',
  'terminalticket',
  'ticket',
  'code',
  'codeverifier',
  'clientsecret',
  'signingsecret',
  'secret',
  'apikey',
  'encryptionkey',
  'privatekey',
  'ckaunlock',
  'ckasession',
  'databaseurl',
  'neondatabaseurl',
  'dsn',
  'connectionstring',
]);

const SENSITIVE_KEY_SUFFIXES = [
  'token',
  'ticket',
] as const;

const SENSITIVE_KEY_SUBSTRINGS = [
  'passphrase',
  'password',
  'authorization',
  'cookie',
  'databaseurl',
  'connectionstring',
  'codeverifier',
  'ckaunlock',
  'ckasession',
  'secret',
  'apikey',
  'encryptionkey',
  'privatekey',
  'signingkey',
] as const;

const SENSITIVE_TOKEN_WORD_RE = /(?:^|[-_])(?:token|ticket)(?:$|[-_])/i;

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[-_\s]/g, '');
  if (SENSITIVE_KEYS_NORMALIZED.has(normalized)) return true;
  for (const suffix of SENSITIVE_KEY_SUFFIXES) {
    if (normalized.endsWith(suffix)) return true;
  }
  for (const sub of SENSITIVE_KEY_SUBSTRINGS) {
    if (normalized.includes(sub)) return true;
  }
  return SENSITIVE_TOKEN_WORD_RE.test(key);
}

const BEARER_SUBSTRING_RE = /\b(Bearer)\s+[^\s"',;}\]]+/gi;
const BASIC_SUBSTRING_RE = /\b(Basic)\s+[^\s"',;}\]]+/gi;
const COOKIE_SUBSTRING_RE = /\b(cka_unlock|cka_session)=[^;\s"',&}\]]+/gi;
const SCRYPT_HASH_SUBSTRING_RE = /scrypt\$[^\s"'<>]+/gi;
const POSTGRES_DSN_RE = /\bpostgres(?:ql)?:\/\/(?:[^\s"'<>/@]*@)?[^\s"',;<>}\]]+/gi;
const QUERY_PARAM_SECRET_RE =
  /(^|[?&\s,;])(code|access_token|refresh_token|id_token|token|passphrase|client_secret|cka_release_identity_token)=([^&\s"',;}\]]*)/gi;
const JSON_STRING_FIELD_RE = /"([A-Za-z0-9_.-]{1,80})"\s*:\s*"(?:[^"\\]|\\.)*"/g;

export function redactStringForLoki(
  input: string,
  extraSecrets: readonly string[] = [],
): string {
  let out = input;
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 8 && out.includes(secret)) {
      out = out.split(secret).join(REDACTED);
    }
  }
  out = out.replace(POSTGRES_DSN_RE, `postgresql://${REDACTED}`);
  out = out.replace(SCRYPT_HASH_SUBSTRING_RE, REDACTED);
  out = out.replace(BEARER_SUBSTRING_RE, `$1 ${REDACTED}`);
  out = out.replace(BASIC_SUBSTRING_RE, `$1 ${REDACTED}`);
  out = out.replace(COOKIE_SUBSTRING_RE, `$1=${REDACTED}`);
  out = out.replace(QUERY_PARAM_SECRET_RE, `$1$2=${REDACTED}`);
  out = out.replace(JSON_STRING_FIELD_RE, (match, key: string) =>
    isSensitiveKey(key) ? `"${key}":"${REDACTED}"` : match,
  );
  return out;
}

function redactRecursive(
  value: unknown,
  extraSecrets: readonly string[],
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (depth > 8) return REDACTED;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return redactStringForLoki(value, extraSecrets);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactStringForLoki(value.message, extraSecrets),
    };
  }
  if (typeof value !== 'object') {
    return String(value);
  }
  if (seen.has(value)) {
    return '[CIRCULAR]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactRecursive(item, extraSecrets, depth + 1, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(k)) {
      out[k] = REDACTED;
    } else {
      out[k] = redactRecursive(v, extraSecrets, depth + 1, seen);
    }
  }
  return out;
}

/**
 * Recursively sanitize any log record before queuing for Loki push.
 */
export function redactForLoki(
  value: unknown,
  extraSecrets: readonly string[] = [],
): unknown {
  return redactRecursive(value, extraSecrets, 0, new WeakSet<object>());
}

// ---------------------------------------------------------------------------
// Non-Blocking Bounded Ring-Buffer Loki HTTP Batch Shipper
// ---------------------------------------------------------------------------

export interface LokiShipperOptions {
  pushUrl: string;
  user: string;
  apiKey: string;
  environment: ObservabilityEnvironment;
  extraSecrets?: readonly string[];
  fetchFn?: FetchLike;
  nowMs?: () => number;
  maxBufferSize?: number;
  maxBatchSize?: number;
  flushIntervalMs?: number;
  timeoutMs?: number;
}

export interface LokiLogEntry {
  ts: string;
  line: string;
}

export class LokiHttpBatchShipper {
  readonly pushUrl: string;
  readonly environment: ObservabilityEnvironment;
  private readonly authHeader: string;
  private readonly extraSecrets: readonly string[];
  private readonly fetchFn: FetchLike;
  private readonly nowMs: () => number;
  private readonly maxBufferSize: number;
  private readonly maxBatchSize: number;
  private readonly flushIntervalMs: number;
  private readonly timeoutMs: number;

  private readonly buffer: LokiLogEntry[] = [];
  private lastTimestampNs = 0n;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private activeFlush: Promise<void> | null = null;

  private _droppedCount = 0;
  private _sentBatchCount = 0;
  private _failedBatchCount = 0;

  constructor(options: LokiShipperOptions) {
    this.pushUrl = options.pushUrl;
    this.environment = options.environment;
    this.authHeader = `Basic ${Buffer.from(`${options.user}:${options.apiKey}`, 'utf8').toString('base64')}`;
    const secrets = new Set<string>();
    if (options.apiKey.length >= 8) secrets.add(options.apiKey);
    for (const s of options.extraSecrets ?? []) {
      if (typeof s === 'string' && s.length >= 8) secrets.add(s);
    }
    this.extraSecrets = [...secrets];
    this.fetchFn = options.fetchFn ?? fetch;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.maxBufferSize = Math.max(1, options.maxBufferSize ?? LOKI_DEFAULT_MAX_BUFFER_SIZE);
    this.maxBatchSize = Math.max(1, options.maxBatchSize ?? LOKI_DEFAULT_MAX_BATCH_SIZE);
    this.flushIntervalMs = Math.max(1, options.flushIntervalMs ?? LOKI_DEFAULT_FLUSH_INTERVAL_MS);
    this.timeoutMs = Math.min(
      LOKI_MAX_TIMEOUT_MS,
      Math.max(1, options.timeoutMs ?? LOKI_DEFAULT_TIMEOUT_MS),
    );
  }

  get bufferedCount(): number {
    return this.buffer.length;
  }

  get droppedCount(): number {
    return this._droppedCount;
  }

  get sentBatchCount(): number {
    return this._sentBatchCount;
  }

  get failedBatchCount(): number {
    return this._failedBatchCount;
  }

  private nextTimestampNs(): string {
    const nowNs = BigInt(Math.max(0, Math.trunc(this.nowMs()))) * 1_000_000n;
    const next = nowNs > this.lastTimestampNs ? nowNs : this.lastTimestampNs + 1n;
    this.lastTimestampNs = next;
    return next.toString();
  }

  private clearTimer(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private scheduleOneShotFlush(): void {
    if (this.flushTimer !== null || this.buffer.length === 0) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.triggerAsyncFlush();
    }, this.flushIntervalMs);
    this.flushTimer.unref?.();
  }

  /**
   * Sanitize and enqueue a log record into the bounded drop-oldest ring buffer.
   * Skips `/health`, `/ready`, `/api/health`, `/api/ready`, and `/api/metrics`.
   */
  enqueue(record: Record<string, unknown>, pathname?: string): boolean {
    if (pathname !== undefined && isSkippedLogPath(pathname)) {
      return false;
    }

    let line: string;
    try {
      const sanitized = redactForLoki(record, this.extraSecrets);
      line = redactStringForLoki(JSON.stringify(sanitized), this.extraSecrets);
    } catch {
      return false;
    }

    if (this.buffer.length >= this.maxBufferSize) {
      this.buffer.shift();
      this._droppedCount += 1;
    }

    this.buffer.push({ ts: this.nextTimestampNs(), line });

    if (this.buffer.length >= this.maxBatchSize) {
      this.triggerAsyncFlush();
    } else {
      this.scheduleOneShotFlush();
    }
    return true;
  }

  /**
   * Fire-and-forget async flush (used after `onResponse` or on batch threshold).
   * Never throws or produces unhandled promise rejections.
   */
  triggerAsyncFlush(): void {
    void this.flush().catch(() => {
      // Never propagate shipper errors.
    });
  }

  /**
   * Drain and push all currently buffered records in bounded batches.
   * Swallows all fetch/timeout/non-2xx errors cleanly.
   */
  flush(): Promise<void> {
    if (this.activeFlush) {
      return this.activeFlush.then(() => {
        if (this.buffer.length > 0) {
          return this.flush();
        }
      });
    }
    if (this.buffer.length === 0) {
      return Promise.resolve();
    }

    this.clearTimer();
    const run = this.drainBatches().finally(() => {
      this.activeFlush = null;
      if (this.buffer.length > 0) {
        this.scheduleOneShotFlush();
      }
    });
    this.activeFlush = run;
    return run;
  }

  private async drainBatches(): Promise<void> {
    while (this.buffer.length > 0) {
      const batch = this.buffer.splice(0, this.maxBatchSize);
      if (batch.length === 0) break;

      const payload = {
        streams: [
          {
            stream: {
              service_name: 'cka-backend',
              environment: this.environment,
            },
            values: batch.map((item) => [item.ts, item.line] as [string, string]),
          },
        ],
      };

      try {
        const res = await this.fetchFn(this.pushUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: this.authHeader,
          },
          body: JSON.stringify(payload),
          redirect: 'error',
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (res && res.ok) {
          this._sentBatchCount += 1;
        } else {
          this._failedBatchCount += 1;
        }
      } catch {
        this._failedBatchCount += 1;
      }
    }
  }

  async close(): Promise<void> {
    this.clearTimer();
    await this.flush();
  }
}

export function createLokiShipperFromConfig(
  config: LokiShipperConfig,
  options?: {
    fetchFn?: FetchLike;
    nowMs?: () => number;
    maxBufferSize?: number;
    maxBatchSize?: number;
    flushIntervalMs?: number;
    timeoutMs?: number;
  },
): LokiHttpBatchShipper | null {
  if (!config.enabled) return null;
  return new LokiHttpBatchShipper({
    pushUrl: config.pushUrl,
    user: config.user,
    apiKey: config.apiKey,
    environment: config.environment,
    extraSecrets: config.extraSecrets,
    fetchFn: options?.fetchFn,
    nowMs: options?.nowMs,
    maxBufferSize: options?.maxBufferSize,
    maxBatchSize: options?.maxBatchSize,
    flushIntervalMs: options?.flushIntervalMs,
    timeoutMs: options?.timeoutMs,
  });
}
