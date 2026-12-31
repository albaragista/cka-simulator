/**
 * Typed fetch client for the backend. Every call goes through `request`, which
 * turns a non-2xx response into an ApiRequestError preferring the server's
 * human-readable `{ message }` over `{ error }` while preserving the machine
 * error code on `error.code`.
 */

import type { TerminalAdminOverrideState } from './terminalPolicy.ts';
import type {
  AuthSessionWire,
  CalendarPlannerReport,
  ChangelogResponse,
  CoverageMode,
  DayActivity,
  DriveInitRequest,
  DriveInitResponse,
  DrivePreviewWire,
  DriveSyncRequest,
  DriveSyncResponse,
  DriveSyncSettingsPatch,
  DriveSyncStateWire,
  ExamCalendarConfigPatch,
  ExamPrepWire,
  ExamTiming,
  ExerciseSummary,
  GoogleAuthScope,
  GradeReportWire,
  HistoryDetail,
  HistoryEntry,
  InsightReport,
  KnowledgeIdleTimeoutMs,
  KnowledgeReadingTime,
  LearnerProfileWire,
  MappingReport,
  MockExamDetail,
  MockExamSummary,
  PathProgressWire,
  QuestionResultWire,
  ResetResult,
  ResetScope,
  ScorePredictionReport,
  SessionListWire,
  SessionStatus,
  SessionView,
  SetupReportWire,
  WorkspaceRestoreResponse,
  WorkspacePreflightResponse,
  WorkspaceConflict,
  WorkspaceSyncResponse,
  SolutionBlock,
  StudyPathSummary,
  StudyPathView,
  SubmitReason,
  TaskVerifyResultWire,
  UsageSummary,
} from './types.ts';

export class ApiRequestError extends Error {
  readonly status: number;
  /** Optional machine-readable error code from the server's `{ code }` or `{ error }` payload. */
  readonly code?: string;
  /** Optional positive integer retry-after delay in seconds (e.g., 429 rate limits). */
  readonly retryAfterSeconds?: number;
  /** Optional non-negative integer remaining attempts before lockout (e.g., 401 admin unlock). */
  readonly remainingAttempts?: number;
  readonly details?: { conflicts?: WorkspaceConflict[]; remoteRevision?: string };
  /** Set when the backend no longer knows the session (it restarted). */
  sessionsLost = false;

  constructor(
    message: string,
    status: number,
    code?: string,
    retryAfterSeconds?: number,
    remainingAttempts?: number,
    details?: { conflicts?: WorkspaceConflict[]; remoteRevision?: string },
  ) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
    this.remainingAttempts = remainingAttempts;
    this.details = details;
  }
}

const lockscreenRequiredListeners = new Set<() => void>();

/** Subscribe to global `423 LOCKSCREEN_REQUIRED` (or WS `1008 LOCKSCREEN_REQUIRED`) events. */
export function onLockscreenRequired(listener: () => void): () => void {
  lockscreenRequiredListeners.add(listener);
  return () => {
    lockscreenRequiredListeners.delete(listener);
  };
}

/** Notify all registered listeners that the server requires the lock screen gate. */
export function notifyLockscreenRequired(): void {
  for (const listener of [...lockscreenRequiredListeners]) {
    try {
      listener();
    } catch {
      // Isolate listener exceptions so every registered lock handler still runs.
    }
  }
}

/** True when an error represents an HTTP 423 / `LOCKSCREEN_REQUIRED` lock response. */
export function isLockscreenRequiredError(error: unknown): boolean {
  return (
    error instanceof ApiRequestError &&
    (error.status === 423 || error.code === 'LOCKSCREEN_REQUIRED')
  );
}

/** True when an error represents an HTTP 403 / `ACCOUNT_BANNED` rejection. */
export function isAccountBannedError(error: unknown): boolean {
  return (
    error instanceof ApiRequestError &&
    (error.code === 'ACCOUNT_BANNED' || (error.status === 403 && error.code === 'ACCOUNT_BANNED'))
  );
}

/** True when an error represents an HTTP 403 / `LAB_ACCESS_PENDING_APPROVAL` rejection. */
export function isLabAccessPendingApprovalError(error: unknown): boolean {
  return (
    error instanceof ApiRequestError &&
    error.status === 403 &&
    error.code === 'LAB_ACCESS_PENDING_APPROVAL'
  );
}

/** True only for the server's non-sensitive global learner capacity rejection. */
export function isResourceCapacityReachedError(error: unknown): boolean {
  return error instanceof ApiRequestError && error.code === 'RESOURCE_CAPACITY_REACHED';
}

function parsePositiveRetryAfterSeconds(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.ceil(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.ceil(parsed);
      }
    }
  }
  return undefined;
}

export async function request<T>(
  path: string,
  init?: RequestInit,
  currentOrigin = browserOrigin(),
  env: RuntimeEnv = runtimeEnv(),
): Promise<T> {
  const mergedHeaders = new Headers(init?.headers);
  if (init?.body && !mergedHeaders.has('content-type')) {
    mergedHeaders.set('content-type', 'application/json');
  }
  const headerEntries = Object.fromEntries(mergedHeaders.entries());
  const headers = Object.keys(headerEntries).length > 0 ? headerEntries : undefined;
  const response = await fetch(apiUrl(path, currentOrigin, env), {
    ...init,
    headers,
    credentials: 'include',
  });

  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text) as unknown;
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    const obj =
      payload && typeof payload === 'object'
        ? (payload as {
            message?: unknown;
            error?: unknown;
            code?: unknown;
            retryAfterSeconds?: unknown;
            remainingAttempts?: unknown;
            conflicts?: unknown;
            remoteRevision?: unknown;
          })
        : null;
    const rawMessage =
      obj && typeof obj.message === 'string' && obj.message.trim().length > 0
        ? obj.message.trim()
        : null;
    const rawCode =
      obj && typeof obj.code === 'string' && obj.code.trim().length > 0
        ? obj.code.trim()
        : null;
    const rawError =
      obj && 'error' in obj && obj.error !== undefined && obj.error !== null && String(obj.error).trim().length > 0
        ? String(obj.error).trim()
        : null;
    const code = rawCode ?? rawError ?? undefined;
    const payloadRetryAfter = parsePositiveRetryAfterSeconds(obj?.retryAfterSeconds);
    const headerRetryAfter =
      response.status === 429
        ? parsePositiveRetryAfterSeconds(response.headers.get('retry-after'))
        : undefined;
    const retryAfterSeconds = payloadRetryAfter ?? headerRetryAfter;
    const remainingAttempts =
      typeof obj?.remainingAttempts === 'number' &&
      Number.isFinite(obj.remainingAttempts) &&
      obj.remainingAttempts >= 0
        ? Math.floor(obj.remainingAttempts)
        : undefined;
    const details = {
      ...(Array.isArray(obj?.conflicts) ? {
        conflicts: obj.conflicts.filter((item): item is WorkspaceConflict => {
          if (!item || typeof item !== 'object' || typeof (item as { path?: unknown }).path !== 'string') return false;
          const row = item as { local?: unknown; drive?: unknown };
          const validMeta = (value: unknown): boolean => value === null || (typeof value === 'object' && typeof (value as { sha256?: unknown }).sha256 === 'string' && typeof (value as { modifiedAt?: unknown }).modifiedAt === 'string');
          return validMeta(row.local) && validMeta(row.drive);
        }),
      } : {}),
      ...(typeof obj?.remoteRevision === 'string' ? { remoteRevision: obj.remoteRevision } : {}),
    };
    const statusText = response.statusText?.trim();
    const statusFallback = statusText
      ? `request failed (${response.status} ${statusText})`
      : `request failed (${response.status})`;
    const message = rawMessage ?? rawError ?? statusFallback;

    const error = new ApiRequestError(
      message,
      response.status,
      code,
      retryAfterSeconds,
      remainingAttempts,
      details,
    );

    // The backend keeps sessions in memory: a restart makes every held session
    // id 404. The flag lets the screen start over instead of ticking at zero.
    if (response.status === 404 && response.headers.has('x-sessions-since-restart')) {
      error.sessionsLost = true;
    }

    // Any 423 LOCKSCREEN_REQUIRED response immediately re-locks the app shell.
    if (response.status === 423 || code === 'LOCKSCREEN_REQUIRED') {
      notifyLockscreenRequired();
    }

    throw error;
  }

  return payload as T;
}

export interface RuntimeEnv {
  PROD?: boolean;
  VITE_API_BASE_URL?: string;
  VITE_WS_BASE_URL?: string;
  VITE_PREVIEW_API_BASE_URL?: string;
  VITE_PREVIEW_WS_BASE_URL?: string;
  VITE_ALLOWED_PREVIEW_ORIGINS?: string;
  VITE_VERCEL_URL?: string;
  VITE_VERCEL_BRANCH_URL?: string;
  VITE_NEON_AUTH_URL?: string;
  /** Optional override for `<meta name="cka-preview-origins" content="...">` in tests. */
  META_ALLOWED_PREVIEW_ORIGINS?: string;
}

const PRODUCTION_ORIGIN = 'https://cka-simulator.just-abay.com';
const PRODUCTION_WS_ORIGIN = 'wss://cka-simulator.just-abay.com';
const LEGACY_PRODUCTION_ORIGINS = new Set(['https://cka-simulator.duckdns.org']);
const LEGACY_PRODUCTION_WS_ORIGINS = new Set(['wss://cka-simulator.duckdns.org']);
const STATIC_PREVIEW_ORIGINS = [
  'https://cka-sigma.vercel.app',
  'https://v0-cka-simulator.vercel.app',
] as const;

export const TRYCLOUDFLARE_PREVIEW_ORIGIN_RE =
  /^https:\/\/(?!api\.trycloudflare\.com$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/;

/**
 * Strict single-label `https://<subdomain>.trycloudflare.com` preview origin
 * validator (PBG-EDGE-05): requires exact HTTPS origin without explicit port,
 * uppercase, whitespace, credentials, path, query, or fragment, and rejects
 * `https://api.trycloudflare.com`.
 */
export function isTryCloudflarePreviewOrigin(rawOrigin: string): boolean {
  if (typeof rawOrigin !== 'string') return false;
  if (!TRYCLOUDFLARE_PREVIEW_ORIGIN_RE.test(rawOrigin)) return false;
  if (rawOrigin === 'https://api.trycloudflare.com') return false;
  try {
    return new URL(rawOrigin).origin === rawOrigin;
  } catch {
    return false;
  }
}

function isLocalHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function isLocalOriginUrl(url: URL): boolean {
  return (url.protocol === 'http:' || url.protocol === 'https:') && isLocalHostname(url.hostname);
}

function isLocalBaseUrl(origin: string): boolean {
  try {
    return isLocalHostname(new URL(origin).hostname);
  } catch {
    return false;
  }
}

function toWsOrigin(origin: string): string {
  const url = new URL(origin);
  const wsProtocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${wsProtocol}//${url.host}`;
}

function wsToHttpsOrigin(wsOrigin: string): string {
  const url = new URL(wsOrigin);
  return `https://${url.host}`;
}

function parseStrictOrigin(raw: string): URL | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || trimmed.includes('?') || trimmed.includes('#') || trimmed.includes('*')) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  ) {
    return null;
  }
  return url;
}

function validatePreviewOrigin(raw: string, sourceLabel: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('*') || trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error(`Invalid preview origin in ${sourceLabel}: ${raw}`);
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`Invalid preview origin in ${sourceLabel}: ${raw}`);
  }
  if (
    url.protocol !== 'https:' ||
    !url.hostname ||
    url.hostname.includes('*') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  ) {
    throw new Error(`Invalid preview origin in ${sourceLabel}: ${raw}`);
  }
  const normalized = `${url.protocol}//${url.host}`;
  if (
    normalized === PRODUCTION_ORIGIN ||
    LEGACY_PRODUCTION_ORIGINS.has(normalized) ||
    isLocalHostname(url.hostname)
  ) {
    throw new Error(`Preview origin in ${sourceLabel} cannot be a production or local origin: ${normalized}`);
  }
  return normalized;
}

function normalizeVercelPreviewOrigin(raw: string | undefined, sourceLabel: string): string | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes('://')) {
    return validatePreviewOrigin(trimmed, sourceLabel);
  }
  if (/[*/\\?#@\s]/.test(trimmed)) {
    throw new Error(`Invalid preview origin in ${sourceLabel}: ${raw}`);
  }
  return validatePreviewOrigin(`https://${trimmed}`, sourceLabel);
}

function readPreviewOriginsMeta(): string | undefined {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
    return undefined;
  }
  const meta = document.querySelector('meta[name="cka-preview-origins"]');
  const content = meta?.getAttribute('content')?.trim();
  return content || undefined;
}

function resolveAllowedPreviewOrigins(env: RuntimeEnv): Set<string> {
  const allowed = new Set<string>(STATIC_PREVIEW_ORIGINS);
  const configured = env.VITE_ALLOWED_PREVIEW_ORIGINS;
  if (configured !== undefined && configured.trim().length > 0) {
    for (const part of configured.split(',')) {
      const entry = part.trim();
      if (!entry) continue;
      allowed.add(validatePreviewOrigin(entry, 'VITE_ALLOWED_PREVIEW_ORIGINS'));
    }
  }
  const metaOrigins =
    env.META_ALLOWED_PREVIEW_ORIGINS !== undefined
      ? env.META_ALLOWED_PREVIEW_ORIGINS
      : readPreviewOriginsMeta();
  if (metaOrigins !== undefined && metaOrigins.trim().length > 0) {
    for (const part of metaOrigins.split(',')) {
      const entry = part.trim();
      if (!entry) continue;
      allowed.add(validatePreviewOrigin(entry, 'meta[name="cka-preview-origins"]'));
    }
  }
  const vercelUrl = normalizeVercelPreviewOrigin(env.VITE_VERCEL_URL, 'VITE_VERCEL_URL');
  if (vercelUrl) allowed.add(vercelUrl);
  const vercelBranchUrl = normalizeVercelPreviewOrigin(env.VITE_VERCEL_BRANCH_URL, 'VITE_VERCEL_BRANCH_URL');
  if (vercelBranchUrl) allowed.add(vercelBranchUrl);
  return allowed;
}

export function validateBaseUrl(value: string, kind: 'api' | 'ws'): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('?') || trimmed.includes('#') || trimmed.includes('*')) {
    throw new Error(`Invalid ${kind.toUpperCase()} base URL configuration.`);
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${kind.toUpperCase()} base URL configuration.`);
  }
  const protocol = kind === 'api' ? 'https:' : 'wss:';
  if (
    url.protocol !== protocol ||
    !url.hostname ||
    url.hostname.includes('*') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  ) {
    throw new Error(
      `${kind.toUpperCase()} base URL must be an origin-only ${protocol.slice(0, -1).toUpperCase()} URL with no path, credentials, query, or fragment.`,
    );
  }
  return `${url.protocol}//${url.host}`;
}

export function configuredBaseUrl(value: string | undefined, kind: 'api' | 'ws', production: boolean): string {
  const trimmed = value?.trim();
  const label = kind === 'api' ? 'API' : 'WebSocket';
  if (!trimmed) {
    if (production) throw new Error(`Missing production ${label} base URL configuration.`);
    return '';
  }
  return validateBaseUrl(trimmed, kind);
}

function runtimeEnv(): RuntimeEnv {
  const metaEnv = (import.meta as ImportMeta & { env?: RuntimeEnv }).env;
  if (!metaEnv) return {};
  return {
    PROD: import.meta.env.PROD,
    VITE_API_BASE_URL: import.meta.env.VITE_API_BASE_URL,
    VITE_WS_BASE_URL: import.meta.env.VITE_WS_BASE_URL,
    VITE_PREVIEW_API_BASE_URL: import.meta.env.VITE_PREVIEW_API_BASE_URL,
    VITE_PREVIEW_WS_BASE_URL: import.meta.env.VITE_PREVIEW_WS_BASE_URL,
    VITE_ALLOWED_PREVIEW_ORIGINS: import.meta.env.VITE_ALLOWED_PREVIEW_ORIGINS,
    VITE_VERCEL_URL: import.meta.env.VITE_VERCEL_URL,
    VITE_VERCEL_BRANCH_URL: import.meta.env.VITE_VERCEL_BRANCH_URL,
    VITE_NEON_AUTH_URL: import.meta.env.VITE_NEON_AUTH_URL,
  };
}

function browserOrigin(): string {
  if (typeof window === 'undefined' || typeof window.location?.origin !== 'string') {
    return 'http://localhost:5173';
  }
  return window.location.origin;
}

export type WebRuntime = 'production' | 'preview' | 'local';

interface ResolvedRuntime {
  origin: string;
  environment: WebRuntime;
  previewOrigins: Set<string>;
}

function resolveRuntime(currentOrigin: string, env: RuntimeEnv): ResolvedRuntime {
  const previewOrigins = resolveAllowedPreviewOrigins(env);
  const url = parseStrictOrigin(currentOrigin);
  if (!url) {
    throw new Error(`Unsupported frontend origin: ${currentOrigin}`);
  }
  const normalized = `${url.protocol}//${url.host}`;
  if (normalized === PRODUCTION_ORIGIN) {
    return { origin: PRODUCTION_ORIGIN, environment: 'production', previewOrigins };
  }
  if (previewOrigins.has(normalized) || isTryCloudflarePreviewOrigin(currentOrigin)) {
    return { origin: normalized, environment: 'preview', previewOrigins };
  }
  if (isLocalOriginUrl(url)) {
    return { origin: normalized, environment: 'local', previewOrigins };
  }
  throw new Error(`Unsupported frontend origin: ${currentOrigin}`);
}

/** Resolve the only API origins the frontend is allowed to use. */
export function runtimeOrigin(currentOrigin = browserOrigin(), env: RuntimeEnv = runtimeEnv()): string {
  return resolveRuntime(currentOrigin, env).origin;
}

export function runtimeEnvironment(currentOrigin = browserOrigin(), env: RuntimeEnv = runtimeEnv()): WebRuntime {
  return resolveRuntime(currentOrigin, env).environment;
}

/**
 * Stage 4 Cloudflare Quick Tunnel preview proxies `./run.sh` (where the
 * production boundary ticket route is not mounted) on the same
 * `https://<subdomain>.trycloudflare.com` origin. Returns `true` only for
 * valid single-label `*.trycloudflare.com` preview origins with neither
 * `VITE_PREVIEW_API_BASE_URL` nor `VITE_PREVIEW_WS_BASE_URL` configured.
 */
export function isDirectTryCloudflarePreviewTerminal(
  currentOrigin = browserOrigin(),
  env: RuntimeEnv = runtimeEnv(),
): boolean {
  try {
    const resolved = resolveRuntime(currentOrigin, env);
    if (resolved.environment !== 'preview') return false;
    if (!isTryCloudflarePreviewOrigin(currentOrigin)) return false;
    const previewApiBase = env.VITE_PREVIEW_API_BASE_URL?.trim();
    const previewWsBase = env.VITE_PREVIEW_WS_BASE_URL?.trim();
    return !previewApiBase && !previewWsBase;
  } catch {
    return false;
  }
}

function validateApiPath(path: string): string {
  if (!path.startsWith('/') || path.startsWith('//') || path.startsWith('/\\')) {
    throw new Error(`API path must be a root-relative path starting with a single '/': ${path}`);
  }
  return path;
}

function tryValidateConfiguredBase(value: string | undefined, kind: 'api' | 'ws'): string {
  const trimmed = value?.trim();
  if (!trimmed) return '';
  return validateBaseUrl(trimmed, kind);
}

function resolveApiBase(resolved: ResolvedRuntime, env: RuntimeEnv): string {
  if (resolved.environment === 'local') return '';

  if (resolved.environment === 'preview') {
    const previewBase = configuredBaseUrl(env.VITE_PREVIEW_API_BASE_URL, 'api', false);
    if (!previewBase) return resolved.origin;
    const prodApiBase = tryValidateConfiguredBase(env.VITE_API_BASE_URL, 'api');
    const prodWsBase = tryValidateConfiguredBase(env.VITE_WS_BASE_URL, 'ws');
    if (
      isLocalBaseUrl(previewBase) ||
      previewBase === PRODUCTION_ORIGIN ||
      LEGACY_PRODUCTION_ORIGINS.has(previewBase) ||
      (prodApiBase && previewBase === prodApiBase) ||
      (prodWsBase && previewBase === wsToHttpsOrigin(prodWsBase))
    ) {
      throw new Error('Preview API base URL cannot share or target a production or local origin.');
    }
    return previewBase;
  }

  const prodApiBase = configuredBaseUrl(env.VITE_API_BASE_URL, 'api', true);
  const previewApiBase = tryValidateConfiguredBase(env.VITE_PREVIEW_API_BASE_URL, 'api');
  const previewWsBase = tryValidateConfiguredBase(env.VITE_PREVIEW_WS_BASE_URL, 'ws');
  if (
    isLocalBaseUrl(prodApiBase) ||
    resolved.previewOrigins.has(prodApiBase) ||
    isTryCloudflarePreviewOrigin(prodApiBase) ||
    (previewApiBase && prodApiBase === previewApiBase) ||
    (previewWsBase && prodApiBase === wsToHttpsOrigin(previewWsBase))
  ) {
    throw new Error('Production API base URL cannot share or target a preview or local origin.');
  }
  return prodApiBase;
}

function resolveWsBase(resolved: ResolvedRuntime, env: RuntimeEnv): string {
  if (resolved.environment === 'local') {
    return toWsOrigin(resolved.origin);
  }

  if (resolved.environment === 'preview') {
    const previewWsBase = configuredBaseUrl(env.VITE_PREVIEW_WS_BASE_URL, 'ws', false);
    if (!previewWsBase) return toWsOrigin(resolved.origin);
    const prodWsBase = tryValidateConfiguredBase(env.VITE_WS_BASE_URL, 'ws');
    const prodApiBase = tryValidateConfiguredBase(env.VITE_API_BASE_URL, 'api');
    const previewAsHttps = wsToHttpsOrigin(previewWsBase);
    if (
      isLocalBaseUrl(previewWsBase) ||
      previewWsBase === PRODUCTION_WS_ORIGIN ||
      LEGACY_PRODUCTION_WS_ORIGINS.has(previewWsBase) ||
      previewAsHttps === PRODUCTION_ORIGIN ||
      LEGACY_PRODUCTION_ORIGINS.has(previewAsHttps) ||
      (prodWsBase && previewWsBase === prodWsBase) ||
      (prodApiBase && previewAsHttps === prodApiBase)
    ) {
      throw new Error('Preview WebSocket base URL cannot share or target a production or local origin.');
    }
    return previewWsBase;
  }

  const prodWsBase = configuredBaseUrl(env.VITE_WS_BASE_URL, 'ws', true);
  const previewWsBase = tryValidateConfiguredBase(env.VITE_PREVIEW_WS_BASE_URL, 'ws');
  const previewApiBase = tryValidateConfiguredBase(env.VITE_PREVIEW_API_BASE_URL, 'api');
  const prodAsHttps = wsToHttpsOrigin(prodWsBase);
  if (
    isLocalBaseUrl(prodWsBase) ||
    resolved.previewOrigins.has(prodAsHttps) ||
    isTryCloudflarePreviewOrigin(prodAsHttps) ||
    (previewWsBase && prodWsBase === previewWsBase) ||
    (previewApiBase && prodAsHttps === previewApiBase)
  ) {
    throw new Error('Production WebSocket base URL cannot share or target a preview or local origin.');
  }
  return prodWsBase;
}

export function apiUrl(path: string, currentOrigin = browserOrigin(), env: RuntimeEnv = runtimeEnv()): string {
  const resolved = resolveRuntime(currentOrigin, env);
  const safePath = validateApiPath(path);
  const base = resolveApiBase(resolved, env);
  if (!base) return safePath;
  const target = new URL(safePath, base);
  const expectedOrigin = new URL(base).origin;
  if (target.origin !== expectedOrigin) {
    throw new Error(`Resolved API URL escaped configured origin: ${expectedOrigin}`);
  }
  return target.toString();
}

export interface TerminalTicketResponse {
  ticket: string;
}

/** First WebSocket frame: ticket only, before any resize/input frames. */
export function terminalTicketFrame(ticket: string): string {
  if (!ticket) throw new Error('Terminal ticket is required');
  return JSON.stringify({ type: 'ticket', ticket });
}

/** Request a one-use ticket for an owned session; the ticket is never persisted. */
export function requestTerminalTicket(
  sessionId: string,
  currentOrigin = browserOrigin(),
  env: RuntimeEnv = runtimeEnv(),
): Promise<TerminalTicketResponse> {
  return request<TerminalTicketResponse>(
    `/api/production/sessions/${encodeURIComponent(sessionId)}/terminal-ticket`,
    {
      method: 'POST',
      body: JSON.stringify({ runner: runtimeEnvironment(currentOrigin, env) === 'preview' ? 'mock' : 'production' }),
    },
    currentOrigin,
    env,
  );
}

export function listMockExams(): Promise<MockExamSummary[]> {
  return request<MockExamSummary[]>('/api/mock-exams');
}

export function getMockExam(
  id: string,
  options: { withSolutions?: boolean; signal?: AbortSignal } = {},
): Promise<MockExamDetail> {
  const suffix = options.withSolutions ? '?solutions=1' : '';
  const path = `/api/mock-exams/${encodeURIComponent(id)}${suffix}`;
  return options.signal ? request<MockExamDetail>(path, { signal: options.signal }) : request<MockExamDetail>(path);
}

export function createSession(
  body: { examId?: string; durationMinutes?: number; exerciseNumber?: number; planPath?: number[] } = {},
): Promise<SessionView> {
  return request<SessionView>('/api/sessions', { method: 'POST', body: JSON.stringify(body) });
}

export function getSession(id: string, options?: { signal?: AbortSignal }): Promise<SessionView> {
  const path = `/api/sessions/${encodeURIComponent(id)}`;
  return options?.signal ? request<SessionView>(path, { signal: options.signal }) : request<SessionView>(path);
}

export interface PrepResponse {
  sessionId: string;
  prep: ExamPrepWire | null;
  exam: ExamTiming | null;
}

/** Poll environment-preparation progress for a session. */
export function getPrep(sessionId: string): Promise<PrepResponse> {
  return request<PrepResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/prep`);
}

export function destroySession(id: string): Promise<{ deleted: boolean }> {
  return request<{ deleted: boolean }>(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// ---- Durable practice sessions --------------------------------------------

/** All persisted sessions, newest activity first (`GET /api/sessions`). */
export function listSessions(
  filter?: {
    kind?: 'exam' | 'exercise';
    status?: SessionStatus[];
  },
  options?: { signal?: AbortSignal },
): Promise<SessionListWire> {
  const params = new URLSearchParams();
  if (filter?.kind) params.set('kind', filter.kind);
  if (filter?.status && filter.status.length > 0) params.set('status', filter.status.join(','));
  const query = params.toString();
  const path = query ? `/api/sessions?${query}` : '/api/sessions';
  return options?.signal ? request<SessionListWire>(path, { signal: options.signal }) : request<SessionListWire>(path);
}

/** Detach the terminal but keep workloads alive (`POST /api/sessions/:id/pause`). */
export function updateSessionExercise(id: string, exerciseNumber: number): Promise<SessionView> {
  return request<SessionView>(`/api/sessions/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ exerciseNumber }),
  });
}

export function pauseSession(id: string): Promise<SessionView> {
  return request<SessionView>(`/api/sessions/${encodeURIComponent(id)}/pause`, { method: 'POST' });
}

/** Re-attach the terminal to the same cluster (`POST /api/sessions/:id/resume`). */
export function resumeSession(id: string, options?: { signal?: AbortSignal }): Promise<SessionView> {
  const init: RequestInit = options?.signal ? { method: 'POST', signal: options.signal } : { method: 'POST' };
  return request<SessionView>(`/api/sessions/${encodeURIComponent(id)}/resume`, init);
}

/** Rehydrate a session marked interrupted after backend restart, if its cluster survives. */
export function recoverInterruptedSession(id: string): Promise<SessionView> {
  return request<SessionView>(`/api/sessions/${encodeURIComponent(id)}/recover`, { method: 'POST' });
}

// ---- Usage, insight & admin reset -----------------------------------------

/** Aggregated study usage (totals + per-day activity). */
export function getUsage(): Promise<UsageSummary> {
  return request<UsageSummary>('/api/usage');
}

/** Aggregated analytics: trend, lab completion, domain breakdown, focus. */
export function getInsight(): Promise<InsightReport> {
  return request<InsightReport>('/api/insight');
}

/** Destructive, scope-limited reset of persisted workspace data. */
export function resetState(scopes: ResetScope[]): Promise<ResetResult> {
  return request<ResetResult>('/api/admin/reset', { method: 'POST', body: JSON.stringify({ scopes }) });
}

export interface AdminClusterItem {
  name: string;
  sessionId: string | null;
  status: string;
  dockerState?: string;
}

export function listAdminClusters(prefix = 'cka-*'): Promise<{ clusters: AdminClusterItem[] }> {
  return request<{ clusters: AdminClusterItem[] }>(
    `/api/admin/clusters?prefix=${encodeURIComponent(prefix)}`,
  );
}

export function attachCluster(name: string): Promise<SessionView> {
  return request<SessionView>(`/api/admin/clusters/${encodeURIComponent(name)}/attach`, {
    method: 'POST',
  });
}

export function stopCluster(name: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/admin/clusters/${encodeURIComponent(name)}/stop`, {
    method: 'POST',
  });
}

export function startCluster(name: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/admin/clusters/${encodeURIComponent(name)}/start`, {
    method: 'POST',
  });
}

export function deleteCluster(name: string): Promise<{ removed: string[]; warnings: string[] }> {
  return request<{ removed: string[]; warnings: string[] }>(
    `/api/admin/clusters/${encodeURIComponent(name)}/delete`,
    { method: 'POST' },
  );
}

export function cleanupClusters(
  prefix = 'cka-*',
  names?: string[],
): Promise<{ removed: string[]; warnings: string[] }> {
  return request<{ removed: string[]; warnings: string[] }>('/api/admin/cleanup-clusters', {
    method: 'POST',
    body: JSON.stringify({ prefix, names }),
  });
}

export interface SubmitExamResult {
  sessionId: string;
  exam: ExamTiming;
  alreadySubmitted: boolean;
  attemptId: string | null;
  score: number;
  passingScore: number;
  passed: boolean;
  questionResults: QuestionResultWire[];
}

/**
 * Submit an exam. The backend grades **every** question server-side and returns
 * the full breakdown, so the caller renders results from this response directly.
 */
export function submitExam(id: string, reason: SubmitReason): Promise<SubmitExamResult> {
  return request<SubmitExamResult>(
    `/api/sessions/${encodeURIComponent(id)}/submit`,
    { method: 'POST', body: JSON.stringify({ reason }) },
  );
}

/**
 * The graded review for an exam that was already submitted (a reload of the
 * attempt). Same payload as `submitExam`'s response.
 */
export function getSubmittedExam(id: string): Promise<SubmitExamResult> {
  return request<SubmitExamResult>(`/api/sessions/${encodeURIComponent(id)}/submit`);
}

/** WebSocket URL for the interactive terminal of a session. */
export function terminalUrl(
  sessionId: string,
  currentOrigin = browserOrigin(),
  env: RuntimeEnv = runtimeEnv(),
): string {
  const resolved = resolveRuntime(currentOrigin, env);
  const base = resolveWsBase(resolved, env);
  return `${base}/ws/terminal?session=${encodeURIComponent(sessionId)}`;
}

export function listExercises(): Promise<ExerciseSummary[]> {
  return request<ExerciseSummary[]>('/api/exercises');
}

export function setupExercise(sessionId: string, exerciseNumber: number): Promise<SetupReportWire> {
  return request<SetupReportWire>(`/api/sessions/${encodeURIComponent(sessionId)}/setup`, {
    method: 'POST',
    body: JSON.stringify({ exerciseNumber }),
  });
}

export function gradeExercise(sessionId: string, exerciseNumber: number): Promise<GradeReportWire> {
  return request<GradeReportWire>(`/api/sessions/${encodeURIComponent(sessionId)}/grade`, {
    method: 'POST',
    body: JSON.stringify({ exerciseNumber }),
  });
}

/** Grade a single mock-exam question against the live cluster state. */
export function gradeExam(sessionId: string, questionNumber: number): Promise<GradeReportWire> {
  return request<GradeReportWire>(`/api/sessions/${encodeURIComponent(sessionId)}/grade`, {
    method: 'POST',
    body: JSON.stringify({ questionNumber }),
  });
}

/** Reveal a mock-exam question's solution after it has been submitted. */
export function revealAnswer(
  sessionId: string,
  questionNumber: number,
): Promise<{
  sessionId: string;
  exam: ExamTiming;
  questionNumber: number;
  solution: { prose: string[]; blocks: SolutionBlock[] } | null;
}> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/reveal`, {
    method: 'POST',
    body: JSON.stringify({ questionNumber }),
  });
}

/** Run one task check against the live cluster (Precheck and Check task both use it). */
export function verifyTask(
  sessionId: string,
  target: { questionNumber?: number; exerciseNumber?: number; index: number },
): Promise<TaskVerifyResultWire> {
  return request<TaskVerifyResultWire>(`/api/sessions/${encodeURIComponent(sessionId)}/verify-task`, {
    method: 'POST',
    body: JSON.stringify(target),
  });
}

/** Persisted attempt history, newest first. Optional kind filter. */
export function listHistory(kind?: 'exam' | 'exercise'): Promise<HistoryEntry[]> {
  const query = kind ? `?kind=${kind}` : '';
  return request<HistoryEntry[]>(`/api/history${query}`);
}

/** Full attempt detail (exam breakdown with suggestions, or exercise summary). */
export function getHistoryDetail(id: string): Promise<HistoryDetail> {
  return request<HistoryDetail>(`/api/history/${encodeURIComponent(id)}`);
}

/** Per-day study activity (Asia/Shanghai) powering the attendance dashboard. */
export function getAttendance(): Promise<{ days: DayActivity[] }> {
  return request<{ days: DayActivity[] }>('/api/attendance');
}

/** A lab's persisted progress: its free-text note and the elapsed timer. */
export interface LabProgress {
  note: string;
  elapsedMs: number;
  noteUpdatedAt?: string | null;
}

export interface LabNoteSummary {
  exerciseNumber: number;
  note: string;
  updatedAt: string;
}

/** The lab's persisted progress (note + elapsed timer); zeroes when unset. */
export function getLabProgress(sessionId: string, exerciseNumber: number): Promise<LabProgress> {
  return request<LabProgress>(labProgressPath(sessionId, exerciseNumber));
}

/** Save a lab's note and/or elapsed timer (server merges with what is stored). */
export function saveLabProgress(
  sessionId: string,
  exerciseNumber: number,
  patch: { note?: string; elapsedMs?: number },
): Promise<LabProgress> {
  return request<LabProgress>(labProgressPath(sessionId, exerciseNumber), {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
}

/** List durable account-scoped notes for the current learner session. */
export function getLabNotes(sessionId: string): Promise<{ notes: LabNoteSummary[] }> {
  return request<{ notes: LabNoteSummary[] }>(`/api/sessions/${encodeURIComponent(sessionId)}/lab-notes`);
}

function labProgressPath(sessionId: string, exerciseNumber: number): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/labs/${encodeURIComponent(exerciseNumber)}/progress`;
}

// ---- Pre-built study paths -------------------------------------------------

/** The five pre-built paths (engine-backed) with focus domains + total time. */
export function listStudyPaths(): Promise<StudyPathSummary[]> {
  return request<StudyPathSummary[]>('/api/study/paths');
}

/** One path laid out for the learner; omit pathId to let the engine auto-pick. */
export function getStudyPlan(pathId?: string): Promise<StudyPathView> {
  const query = pathId ? `?pathId=${encodeURIComponent(pathId)}` : '';
  return request<StudyPathView>(`/api/study/plan${query}`);
}

/** The learner's self-assessment profile (domain scores, hours remaining). */
export function getStudyProfile(): Promise<{ profile: LearnerProfileWire }> {
  return request<{ profile: LearnerProfileWire }>('/api/study/profile');
}

/** Save the learner's self-assessment profile. */
export function saveStudyProfile(profile: LearnerProfileWire): Promise<{ profile: LearnerProfileWire }> {
  return request<{ profile: LearnerProfileWire }>('/api/study/profile', {
    method: 'PUT',
    body: JSON.stringify(profile),
  });
}

/** The active path + which labs the learner checked off. */
export function getStudyProgress(): Promise<{ progress: PathProgressWire }> {
  return request<{ progress: PathProgressWire }>('/api/study/progress');
}

/** Save the active path + the set of labs checked off. */
export function saveStudyProgress(progress: PathProgressWire): Promise<{ progress: PathProgressWire }> {
  return request<{ progress: PathProgressWire }>('/api/study/progress', {
    method: 'PUT',
    body: JSON.stringify(progress),
  });
}

export function getMappingReport(): Promise<MappingReport> {
  return request<MappingReport>('/api/study/mapping');
}

export function getChangelog(): Promise<ChangelogResponse> {
  return request<ChangelogResponse>('/api/changelog');
}


export function getKnowledgeRead(): Promise<{ readIds: string[] }> {
  return request<{ readIds: string[] }>('/api/study/knowledge-read');
}

export function setKnowledgeRead(readIds: string[]): Promise<{ readIds: string[] }> {
  return request<{ readIds: string[] }>('/api/study/knowledge-read', {
    method: 'PUT',
    body: JSON.stringify({ readIds }),
  });
}

export function getKnowledgeTime(): Promise<KnowledgeReadingTime> {
  return request<KnowledgeReadingTime>('/api/study/knowledge-time');
}

export function tickKnowledgeTime(
  body: { deltaMs: number; entryId: string; day: string },
  options: { keepalive?: boolean } = {},
): Promise<KnowledgeReadingTime> {
  return request<KnowledgeReadingTime>('/api/study/knowledge-time/tick', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    ...(options.keepalive ? { keepalive: true } : {}),
  });
}

export function updateKnowledgeTimeSettings(
  idleTimeoutMs: KnowledgeIdleTimeoutMs,
): Promise<KnowledgeReadingTime> {
  return request<KnowledgeReadingTime>('/api/study/knowledge-time/settings', {
    method: 'PATCH',
    body: JSON.stringify({ idleTimeoutMs }),
  });
}

export function pauseAllSessions(): Promise<{ pausedIds: string[] }> {
  return request<{ pausedIds: string[] }>('/api/admin/pause-all', { method: 'POST' });
}

export function createBlankCluster(
  title?: string,
): Promise<{ id: string; name: string; context: string; kubeconfig: string; title: string }> {
  return request<{ id: string; name: string; context: string; kubeconfig: string; title: string }>(
    '/api/admin/blank-cluster',
    {
      method: 'POST',
      body: JSON.stringify({ title }),
    },
  );
}

export interface PrerequisiteCheck {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface PrerequisitesResponse {
  checks: PrerequisiteCheck[];
  checkedAt: string;
}

export function getPrerequisites(): Promise<PrerequisitesResponse> {
  return request<PrerequisitesResponse>('/api/prerequisites');
}

// ---- Admin Passphrase Lock Screen ------------------------------------------

export interface LockscreenStatus {
  enabled: boolean;
  unlocked: boolean;
  expiresAt?: string;
}

export interface LockscreenUnlockResponse {
  unlocked: true;
  expiresAt: string;
}

export interface LockscreenLockResponse {
  unlocked: false;
}

export function getLockscreenStatus(
  currentOrigin = browserOrigin(),
  env: RuntimeEnv = runtimeEnv(),
): Promise<LockscreenStatus> {
  return request<LockscreenStatus>('/api/lockscreen/status', undefined, currentOrigin, env);
}

export function unlockLockscreen(
  passphrase: string,
  currentOrigin = browserOrigin(),
  env: RuntimeEnv = runtimeEnv(),
): Promise<LockscreenUnlockResponse> {
  return request<LockscreenUnlockResponse>(
    '/api/lockscreen/unlock',
    {
      method: 'POST',
      body: JSON.stringify({ passphrase }),
    },
    currentOrigin,
    env,
  );
}

export function lockLockscreen(
  currentOrigin = browserOrigin(),
  env: RuntimeEnv = runtimeEnv(),
): Promise<LockscreenLockResponse> {
  // Omit `body` so `request()` does not attach `content-type: application/json`
  // on a body-less POST (avoids Fastify FST_ERR_CTP_EMPTY_JSON_BODY).
  return request<LockscreenLockResponse>('/api/lockscreen/lock', { method: 'POST' }, currentOrigin, env);
}

// ---- Terminal Sandbox Break-Glass Admin Override ---------------------------

export function unlockTerminalAdminOverride(
  sessionId: string,
  command: string,
  currentOrigin = browserOrigin(),
  env: RuntimeEnv = runtimeEnv(),
): Promise<TerminalAdminOverrideState> {
  return (async () => {
    const review = await request<{ id: string }>(
      '/api/admin/terminal-overrides',
      { method: 'POST', body: JSON.stringify({ sessionId, command, blockReason: 'terminal policy review', adminReason: 'Interactive administrator review' }) },
      currentOrigin,
      env,
    );
    const confirmed = await request<{ token: string }>(
      `/api/admin/terminal-overrides/${encodeURIComponent(review.id)}/confirm`,
      { method: 'POST', body: JSON.stringify({ command }) },
      currentOrigin,
      env,
    );
    return request<TerminalAdminOverrideState>(
      `/api/sessions/${encodeURIComponent(sessionId)}/terminal-admin-unlock`,
      { method: 'POST', body: JSON.stringify({ overrideId: review.id, token: confirmed.token, command }) },
      currentOrigin,
      env,
    );
  })();
}

export function lockTerminalAdminOverride(
  sessionId: string,
  currentOrigin = browserOrigin(),
  env: RuntimeEnv = runtimeEnv(),
): Promise<TerminalAdminOverrideState> {
  // Omit `body` so `request()` does not attach `content-type: application/json`
  // on a body-less POST (avoids Fastify FST_ERR_CTP_EMPTY_JSON_BODY).
  return request<TerminalAdminOverrideState>(
    `/api/sessions/${encodeURIComponent(sessionId)}/terminal-admin-lock`,
    { method: 'POST' },
    currentOrigin,
    env,
  );
}

// ---- Google Login & Drive Progress Sync ------------------------------------

function normalizeRelativeReturnTo(returnTo?: string): string {
  if (!returnTo || !returnTo.startsWith('/') || returnTo.startsWith('//') || returnTo.startsWith('/\\')) {
    return '/#settings';
  }
  return returnTo;
}

/** Build the OAuth start URL routed through `apiUrl()` for a full-page browser redirect. */
export function buildGoogleAuthStartUrl(
  scope: GoogleAuthScope,
  returnTo?: string,
  currentOrigin = browserOrigin(),
  env: RuntimeEnv = runtimeEnv(),
): string {
  const params = new URLSearchParams({
    scope,
    returnTo: normalizeRelativeReturnTo(returnTo),
  });
  return apiUrl(`/api/auth/google/start?${params.toString()}`, currentOrigin, env);
}

/** Begin Google OAuth via full-page navigation (never fetch/XHR). */
export function startGoogleAuth(scope: GoogleAuthScope, returnTo?: string): void {
  window.location.assign(buildGoogleAuthStartUrl(scope, returnTo));
}

export async function getAuthSession(): Promise<AuthSessionWire> {
  const session = await request<AuthSessionWire>('/api/auth/session');
  // Keep older preview fixtures/backends usable while the Drive fields are
  // being rolled out. An authenticated session without a Drive object is
  // still authenticated; it simply cannot auto-sync or restore a workspace.
  return {
    ...session,
    drive: session.drive ?? {
      scopeGranted: false,
      enabled: false,
      autoSync: false,
      lastSyncedAt: null,
      lastStatus: 'idle',
      lastError: null,
    },
  };
}

/**
 * Exchange a verified Neon Auth Ed25519 JWT for the server-minted `cka_session`
 * cookie (`HttpOnly`, `Secure`, `SameSite=Lax`). The JWT is sent solely in the
 * POST body and is never stored in browser storage, cookies, or URLs.
 */
export function exchangeNeonAuthSession(
  token: string,
  currentOrigin = browserOrigin(),
  env: RuntimeEnv = runtimeEnv(),
): Promise<AuthSessionWire> {
  const trimmed = token.trim();
  if (!trimmed) {
    throw new Error('Neon Auth session token is required.');
  }
  return request<AuthSessionWire>(
    '/api/auth/neon/session',
    {
      method: 'POST',
      body: JSON.stringify({ token: trimmed }),
    },
    currentOrigin,
    env,
  );
}

/**
 * Establish a Preview-only bypass session without Google OAuth.
 * Defense-in-depth client guard refuses any network call outside `'preview'`.
 */
export async function bypassPreviewGoogleAuth(
  currentOrigin = browserOrigin(),
  env: RuntimeEnv = runtimeEnv(),
): Promise<AuthSessionWire> {
  if (runtimeEnvironment(currentOrigin, env) !== 'preview') {
    throw new Error('Preview Google sign-in bypass is only available in preview mode.');
  }
  // Omit `body` so `request()` does not attach `content-type: application/json`
  // on a body-less POST (avoids Fastify FST_ERR_CTP_EMPTY_JSON_BODY).
  return request<AuthSessionWire>('/api/auth/preview-bypass', { method: 'POST' }, currentOrigin, env);
}

export function logoutAuth(): Promise<{ ok: true }> {
  return request<{ ok: true }>('/api/auth/logout', { method: 'POST' });
}

export function getDriveSyncPreview(): Promise<DrivePreviewWire> {
  return request<DrivePreviewWire>('/api/sync/drive/preview');
}

export function initDriveSync(body: DriveInitRequest): Promise<DriveInitResponse> {
  return request<DriveInitResponse>('/api/sync/drive/init', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function runDriveSync(body: DriveSyncRequest): Promise<DriveSyncResponse> {
  return request<DriveSyncResponse>('/api/sync/drive/sync', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function updateDriveSyncSettings(
  patch: DriveSyncSettingsPatch,
): Promise<{ ok: true; drive: DriveSyncStateWire }> {
  return request<{ ok: true; drive: DriveSyncStateWire }>('/api/sync/drive/settings', {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function deleteDriveRemoteBackup(): Promise<{ ok: true; deleted: true }> {
  return request<{ ok: true; deleted: true }>('/api/sync/drive/remote', {
    method: 'DELETE',
  });
}

export function restoreTerminalWorkspace(sessionId: string, exerciseNumber: number, signal?: AbortSignal): Promise<WorkspaceRestoreResponse> {
  return request<WorkspaceRestoreResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/workspace/restore`, {
    method: 'POST',
    body: JSON.stringify({ exerciseNumber, resolution: 'restore_drive' }),
    signal,
  });
}

export function preflightTerminalWorkspace(sessionId: string, exerciseNumber: number): Promise<WorkspacePreflightResponse> {
  return request<WorkspacePreflightResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/workspace/preflight`, {
    method: 'POST',
    body: JSON.stringify({ exerciseNumber }),
  });
}

export function syncTerminalWorkspace(
  sessionId: string,
  body: { exerciseNumber: number; baseRevision?: string; resolutions?: Array<{ path: string; action: 'keep_local' | 'keep_drive' | 'skip' }> },
): Promise<WorkspaceSyncResponse> {
  return request<WorkspaceSyncResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/workspace/sync`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

// ---- Calendar Planner Exam & Score Prediction ------------------------------

export function getCalendarPlanner(coverageMode?: CoverageMode): Promise<CalendarPlannerReport> {
  const query = coverageMode ? `?coverageMode=${encodeURIComponent(coverageMode)}` : '';
  return request<CalendarPlannerReport>(`/api/study/calendar-planner${query}`);
}

export function updateCalendarPlanner(
  config: ExamCalendarConfigPatch,
): Promise<CalendarPlannerReport> {
  return request<CalendarPlannerReport>('/api/study/calendar-planner', {
    method: 'PUT',
    body: JSON.stringify(config),
  });
}

interface BackendScorePredictionReport {
  generatedAt: string;
  passingScore: number;
  targetScore: number;
  confidence: ScorePredictionReport['confidence'];
  confidenceNote: string;
  overall: ScorePredictionReport['overall'];
  milestones: Array<{
    label: string;
    date: string | null;
    predictedExamScore: number | null;
    predictedExerciseAvg?: number | null;
  }>;
  domains: Array<{
    domain: string;
    domainName: string;
    officialWeight: number;
    currentScore: number;
    projectedScore: number;
    attempts: number;
    attemptedExercises: number;
    mockQuestionsGraded?: number;
    selfScore: number | null;
  }>;
  mockExams: Array<{
    id: string;
    title: string;
    passingScore: number;
    latestScore: number | null;
    currentScore: number;
    projectedScore: number;
  }>;
  exercises: Array<{
    number: number;
    title: string;
    domainName: string;
    status: ScorePredictionReport['exercises'][number]['status'];
    latestScore: number | null;
    currentScore: number;
    projectedScore: number;
    estimatedGainPoints: number;
  }>;
  topActions: Array<{
    id: string;
    kind: 'exercise' | 'mock_exam';
    title: string;
    domainName: string | null;
    exerciseNumber: number | null;
    examId: string | null;
    reason: string;
    estimatedGainPoints: number;
  }>;
}

function adaptScorePredictionReport(
  raw: ScorePredictionReport | BackendScorePredictionReport,
): ScorePredictionReport {
  // The backend report uses its calculation-oriented names; the browser view
  // consumes a presentation-oriented wire model. Keep already-normalized
  // payloads intact for compatibility with API mocks and older servers.
  const firstDomain = raw.domains[0] as (typeof raw.domains)[number] & {
    attemptedExercises?: number;
  } | undefined;
  if (!firstDomain || !('attemptedExercises' in firstDomain)) {
    return raw as ScorePredictionReport;
  }

  const report = raw as BackendScorePredictionReport;
  const currentScore = report.overall.currentExamScore;
  return {
    generatedAt: report.generatedAt,
    passingScore: report.passingScore,
    targetScore: report.targetScore,
    confidence: report.confidence,
    confidenceNote: report.confidenceNote,
    overall: report.overall,
    milestones: report.milestones.map((milestone) => {
      const predictedScore = milestone.predictedExamScore ?? currentScore;
      return {
        label: milestone.label,
        date: milestone.date,
        predictedScore,
        deltaFromToday: Math.round((predictedScore - currentScore) * 10) / 10,
      };
    }),
    domains: report.domains.map((domain) => ({
      domain: domain.domain,
      domainName: domain.domainName,
      officialWeight: domain.officialWeight,
      currentScore: domain.currentScore,
      projectedScore: domain.projectedScore,
      attempts: domain.attempts,
      mockQuestionsGraded: domain.mockQuestionsGraded ?? 0,
      selfScore: domain.selfScore,
      status:
        domain.currentScore >= 80
          ? 'strong'
          : domain.currentScore >= report.passingScore
            ? 'borderline'
            : 'weak',
    })),
    mockExams: report.mockExams.map((exam) => ({
      examId: exam.id,
      title: exam.title,
      passingScore: exam.passingScore,
      latestActualScore: exam.latestScore,
      predictedCurrentScore: exam.currentScore,
      predictedGoalScore: exam.projectedScore,
      passVerdict:
        exam.projectedScore >= exam.passingScore
          ? 'likely_pass'
          : exam.projectedScore >= exam.passingScore - 5
            ? 'borderline'
            : 'at_risk',
    })),
    exercises: report.exercises.map((exercise) => ({
      exerciseNumber: exercise.number,
      title: exercise.title,
      domain: exercise.domainName,
      status: exercise.status,
      latestActualScore: exercise.latestScore,
      predictedCurrentScore: exercise.currentScore,
      predictedGoalScore: exercise.projectedScore,
      estimatedImpactPoints: exercise.estimatedGainPoints,
    })),
    topActions: report.topActions.map((action) => ({
      kind: action.kind === 'mock_exam' ? 'mock' : 'exercise',
      id: action.id,
      ...(action.exerciseNumber !== null ? { exerciseNumber: action.exerciseNumber } : {}),
      ...(action.examId !== null ? { examId: action.examId } : {}),
      title: action.title,
      domain: action.domainName ?? 'General',
      reason: action.reason,
      estimatedGainPoints: action.estimatedGainPoints,
    })),
  };
}

export async function getScorePrediction(targetScore?: number): Promise<ScorePredictionReport> {
  const query =
    targetScore !== undefined ? `?targetScore=${encodeURIComponent(String(targetScore))}` : '';
  const raw = await request<ScorePredictionReport | BackendScorePredictionReport>(
    `/api/study/score-prediction${query}`,
  );
  return adaptScorePredictionReport(raw);
}
