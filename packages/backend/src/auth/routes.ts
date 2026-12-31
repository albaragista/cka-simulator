/**
 * Fastify route registration for Google Login (OAuth 2.0 + PKCE + OIDC) and
 * Google Drive `appDataFolder` progress sync.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createPublicKey, verify as verifySignature } from 'node:crypto';

import { decryptToken, encryptToken, parseEncryptionKey, randomToken, sha256Hex } from '../crypto.ts';
import type { AuthAccountRow, OAuthStateRow, Store, SyncStateRow } from '../store.ts';
import {
  buildClearSessionCookie,
  buildGoogleAuthorizationUrl,
  buildReturnToRedirectUrl,
  buildSessionCookie,
  exchangeGoogleCode,
  GoogleJwksCache,
  hasDriveScope,
  isAllowedCsrfOrigin,
  isHttpsRequest,
  OAUTH_STATE_TTL_MS,
  parseCookies,
  PROFILE_SCOPES,
  refreshGoogleAccessToken,
  resolveAuthConfig,
  revokeGoogleToken,
  sanitizeReturnTo,
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_SECONDS,
  verifyGoogleIdToken,
  type AuthConfig,
  type AuthEnvInput,
  type ConfiguredAuthConfig,
  type FetchLike,
} from './google.ts';
import {
  hasProductionHostname,
  isAllowedPreviewBypassOrigin,
  isPreviewAuthBypassAvailable,
  isPreviewBypassAccount,
  isPreviewProviderAccount,
  PREVIEW_BYPASS_EMAIL,
  PREVIEW_BYPASS_NAME,
  PREVIEW_BYPASS_PROVIDER,
  PREVIEW_BYPASS_PROVIDER_SUB,
  PREVIEW_BYPASS_RATE_LIMIT,
  PREVIEW_BYPASS_SESSION_MAX_AGE_SECONDS,
  PREVIEW_BYPASS_SESSION_TTL_MS,
  PREVIEW_BYPASS_TOKEN_EXPIRES_AT,
  shouldSetSecurePreviewSessionCookie,
  type PreviewBypassBoundaryContext,
} from './previewBypass.ts';
import { resolveClientIp } from '../lockscreen.ts';
import {
  deleteDriveFile,
  DriveApiError,
  downloadDriveSnapshot,
  listDriveSnapshotFiles,
  uploadDriveSnapshot,
  type DriveFileMeta,
} from '../sync/drive.ts';
import {
  buildSnapshot,
  clientLocalStorageFromPreferences,
  extractLocalSnapshotData,
  hasMeaningfulData,
  mergeSnapshotData,
  LEGACY_DRIVE_SNAPSHOT_FILENAME,
  SnapshotCorruptError,
  SnapshotTooLargeError,
  summarizeSnapshotData,
  validateClientLocalStorage,
  type ClientLocalStoragePayload,
  type SnapshotCorruptReason,
  type SyncSnapshotData,
} from '../sync/snapshot.ts';
import { workspaceRevision, type WorkspaceFileRecord, type WorkspaceSnapshot } from '../sync/workspace.ts';

import type {
  AuthLoginResult,
  DriveCleanupFailureKind,
  DriveSyncResult,
  DriveSyncStrategy,
  StorageAdapterLabel,
  StorageOperationLabel,
} from '../observability.ts';

export interface AuthSyncObservabilityHooks {
  recordAuthLogin?: (result: AuthLoginResult) => void;
  recordDriveSync?: (strategy: DriveSyncStrategy, result: DriveSyncResult) => void;
  recordDriveCleanupFailure?: (kind: DriveCleanupFailureKind) => void;
  recordStorageError?: (adapter: StorageAdapterLabel, operation: StorageOperationLabel) => void;
  emitAuditLog?: (record: Record<string, unknown>) => void;
}

export interface AuthSyncRouteDeps {
  store?: Store;
  /** Optional lazy store hydration hook (Neon mode), invoked only after zero-DB pre-checks pass. */
  ensureStoreHydrated?: () => Promise<void>;
  /** Optional atomic single-use PKCE OAuth state consumer (Neon mode). */
  consumeOAuthStateAtomic?: (state: string, nowIso: string) => Promise<OAuthStateRow | null>;
  /** Optional env override for tests; defaults to `process.env`. */
  authEnv?: AuthEnvInput;
  /** Optional `fetch` override for tests; defaults to `globalThis.fetch`. */
  fetchFn?: FetchLike;
  /** Optional Google Drive upstream fetch timeout override (ms) for tests; defaults to 10s. */
  driveTimeoutMs?: number;
  /** Optional clock for deterministic timestamps in tests. */
  now?: () => Date;
  /** Explicitly disable single-user local SQLite pre-login adoption (e.g. Preview/Production/Neon). */
  disableLocalAdoption?: boolean;
  /** Optional boundary environment context for Preview Bypass isolation. */
  productionBoundary?: PreviewBypassBoundaryContext;
  /** Optional observability hooks for Prometheus metrics & redacted Loki audit logs. */
  observability?: AuthSyncObservabilityHooks;
  neonAuthUserLookup?: (subject: string, email: string) => Promise<{ email?: string | null; role?: string | null; banned?: boolean; emailVerified?: boolean } | null>;
  /** Optional active terminal workspace bridge. Kept injectable so sync routes remain hermetic in tests. */
  workspaceSandbox?: {
    captureWorkspace: (sessionId: string, labNumber: number) => Promise<WorkspaceSnapshot>;
    restoreWorkspace: (sessionId: string, labNumber: number, files: readonly WorkspaceFileRecord[]) => Promise<void>;
    clearRetainedWorkspaceSnapshot?: (sessionId: string) => void;
  };
}

/**
 * Neon hydration is a dependency of authenticated auth operations, but its
 * database errors must not escape as Fastify's generic `internal_server_error`.
 * Keep the response deliberately opaque and fail closed while allowing the
 * caller to retry after the storage boundary recovers.
 */
function sendAuthStorageUnavailable(reply: FastifyReply) {
  return reply.code(503).send({ error: 'AUTH_STORAGE_UNAVAILABLE' });
}

function decodeJwtPart(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch { return null; }
}

async function verifyNeonAuthJwt(token: string, env: AuthEnvInput, fetchFn: FetchLike): Promise<{ sub: string; email: string } | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const header = decodeJwtPart(parts[0]!);
  const claims = decodeJwtPart(parts[1]!);
  if (!header || !claims || header.alg !== 'EdDSA' || typeof header.kid !== 'string') return null;
  const base = env.NEON_AUTH_BASE_URL;
  const jwksUrl = env.NEON_AUTH_JWKS_URL;
  if (!base || !jwksUrl) return null;
  if (claims.iss !== base || typeof claims.exp !== 'number' || claims.exp <= Math.floor(Date.now() / 1000)) return null;
  if (typeof claims.sub !== 'string' || !claims.sub || typeof claims.email !== 'string' || !claims.email || claims.email_verified !== true) return null;
  try {
    const response = await fetchFn(jwksUrl, { method: 'GET' });
    if (!response.ok) return null;
    const body = (await response.json()) as { keys?: unknown };
    const key = Array.isArray(body.keys)
      ? body.keys.find((candidate) => candidate && typeof candidate === 'object' && (candidate as Record<string, unknown>).kid === header.kid)
      : null;
    if (!key || typeof (key as Record<string, unknown>).x !== 'string') return null;
    const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: (key as Record<string, string>).x }, format: 'jwk' });
    if (!verifySignature(null, Buffer.from(`${parts[0]}.${parts[1]}`), publicKey, Buffer.from(parts[2]!, 'base64url'))) return null;
    return { sub: claims.sub, email: claims.email.trim().toLowerCase() };
  } catch { return null; }
}

export const OAUTH_START_LIMIT = 10;
export const OAUTH_CALLBACK_LIMIT = 20;
export const OAUTH_WINDOW_MS = 60_000;
const LIMITER_MAX_KEYS = 4096;

class FixedWindowLimiter {
  private readonly buckets = new Map<string, { start: number; count: number }>();

  consume(key: string, limit: number, now: number): { allowed: boolean; retryAfterSeconds: number } {
    const prior = this.buckets.get(key);
    if (!prior || now - prior.start >= OAUTH_WINDOW_MS) {
      if (!prior && this.buckets.size >= LIMITER_MAX_KEYS) {
        for (const [k, entry] of this.buckets) {
          if (now - entry.start >= OAUTH_WINDOW_MS) {
            this.buckets.delete(k);
          }
          if (this.buckets.size < LIMITER_MAX_KEYS) break;
        }
        if (this.buckets.size >= LIMITER_MAX_KEYS) {
          const oldestKey = this.buckets.keys().next().value;
          if (oldestKey !== undefined) this.buckets.delete(oldestKey);
        }
      }
      this.buckets.set(key, { start: now, count: 1 });
      return { allowed: true, retryAfterSeconds: 0 };
    }
    if (prior.count >= limit) {
      const remainingMs = Math.max(1, prior.start + OAUTH_WINDOW_MS - now);
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)) };
    }
    prior.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }

  allow(key: string, limit: number, now: number): boolean {
    return this.consume(key, limit, now).allowed;
  }
}

class TokenExpiredError extends Error {
  constructor(message = 'Google access token expired; please sign in again.') {
    super(message);
    this.name = 'TokenExpiredError';
  }
}

const UPSTREAM_NETWORK_ERROR_CODES = new Set([
  'DRIVE_UPSTREAM_ERROR',
  'ABORT_ERR',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ECONNABORTED',
  'ESOCKETTIMEDOUT',
  'ERR_NETWORK',
]);

const UPSTREAM_NETWORK_ERROR_NAMES = new Set([
  'AbortError',
  'TimeoutError',
  'FetchError',
  'DriveUpstreamError',
]);

const UPSTREAM_NETWORK_MESSAGE_RE =
  /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ECONNABORTED|ESOCKETTIMEDOUT|DRIVE_UPSTREAM_ERROR|fetch failed|network(?:\s+error|\s+offline)?|offline|timed?\s*out|socket hang up)\b/i;

function isUpstreamNetworkError(err: unknown, depth = 0): boolean {
  if (depth > 3 || err === null || err === undefined) return false;
  if (err instanceof TypeError) return true;
  if (typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    if (typeof rec.name === 'string' && UPSTREAM_NETWORK_ERROR_NAMES.has(rec.name)) {
      return true;
    }
    if (typeof rec.code === 'string') {
      if (UPSTREAM_NETWORK_ERROR_CODES.has(rec.code) || rec.code.startsWith('UND_ERR_')) {
        return true;
      }
    }
    if (typeof rec.message === 'string' && UPSTREAM_NETWORK_MESSAGE_RE.test(rec.message)) {
      return true;
    }
    if ('cause' in rec && rec.cause !== undefined && rec.cause !== err) {
      return isUpstreamNetworkError(rec.cause, depth + 1);
    }
  }
  return false;
}

function assertSnapshotReferentialIntegrity(data: SyncSnapshotData): void {
  const sessionIds = new Set(data.sessions.map((s) => s.id));
  for (const a of data.attempts) {
    if (a.sessionId !== null && !sessionIds.has(a.sessionId)) {
      throw new SnapshotCorruptError(
        'Remote snapshot failed integrity constraints and was rolled back without modifying local data.',
        'SNAPSHOT_INTEGRITY_CONFLICT',
      );
    }
  }
  const attemptIds = new Set(data.attempts.map((a) => a.id));
  for (const qr of data.questionResults) {
    if (!attemptIds.has(qr.attemptId)) {
      throw new SnapshotCorruptError(
        'Remote snapshot failed integrity constraints and was rolled back without modifying local data.',
        'SNAPSHOT_INTEGRITY_CONFLICT',
      );
    }
  }
}

function portableOwnerId(account: AuthAccountRow): string {
  return `${account.provider}:${account.providerSub}`;
}

function isLocalSingleUserSqliteSyncMode(
  deps: AuthSyncRouteDeps,
  store: Store,
  accountId: string,
): boolean {
  if (deps.disableLocalAdoption) {
    return false;
  }
  if (Boolean(deps.ensureStoreHydrated) || Boolean(deps.consumeOAuthStateAtomic)) {
    return false;
  }
  if (store.path.startsWith('neon:')) {
    return false;
  }
  const env = (deps.authEnv ?? process.env) as Record<string, string | undefined>;
  if (env.CKA_STORAGE_ADAPTER === 'neon') return false;
  if (env.CKA_PRODUCTION_BOUNDARY === 'true') return false;
  if (env.CKA_ENVIRONMENT === 'preview' || env.CKA_ENVIRONMENT === 'production') return false;
  if (env.CKA_PUBLIC_MODE === 'true') return false;
  if (env.CKA_PREVIEW_AUTH_BYPASS === 'true') return false;
  if (typeof store.adoptUnownedLocalData !== 'function') return false;
  const caller = store.getAuthAccount(accountId);
  if (!caller || caller.provider !== 'google') return false;
  const other = store.db
    .prepare(
      `SELECT COUNT(*) AS n FROM auth_accounts WHERE id != ? AND NOT (provider = ? AND provider_sub = ?)`,
    )
    .get(accountId, PREVIEW_BYPASS_PROVIDER, PREVIEW_BYPASS_PROVIDER_SUB) as { n: number };
  return other.n === 0;
}

function assertSnapshotOwnedByAccount(
  data: SyncSnapshotData,
  accountId: string,
  ownerKey?: string,
): void {
  const allowed = new Set<string>([accountId]);
  if (ownerKey) allowed.add(ownerKey);
  const foreign = [...data.sessions, ...data.attempts, ...data.learnerState].find(
    (row) => row.accountId !== undefined && row.accountId !== null && !allowed.has(row.accountId),
  );
  if (foreign) {
    throw new SnapshotCorruptError(
      'Remote snapshot contains rows owned by another account.',
      'FOREIGN_ACCOUNT_CONFLICT',
    );
  }
}

function assertNoLocalForeignAccountConflict(
  store: Store,
  data: SyncSnapshotData,
  accountId: string,
  allowUnownedLocal = false,
): void {
  for (const s of data.sessions) {
    const existing = store.getSession(s.id);
    if (existing) {
      if (existing.accountId !== null && existing.accountId !== undefined && existing.accountId !== accountId) {
        throw new SnapshotCorruptError(
          'Remote snapshot failed integrity constraints and was rolled back without modifying local data.',
          'FOREIGN_ACCOUNT_CONFLICT',
        );
      }
      if ((existing.accountId === null || existing.accountId === undefined) && !allowUnownedLocal) {
        throw new SnapshotCorruptError(
          'Remote snapshot failed integrity constraints and was rolled back without modifying local data.',
          'SNAPSHOT_INTEGRITY_CONFLICT',
        );
      }
    }
  }
  for (const a of data.attempts) {
    const existing = store.getAttempt(a.id);
    if (!existing) continue;
    const existingOwner =
      typeof existing.accountId === 'string' && existing.accountId.length > 0
        ? existing.accountId
        : existing.detail !== null &&
            typeof existing.detail === 'object' &&
            !Array.isArray(existing.detail) &&
            typeof (existing.detail as { accountId?: unknown }).accountId === 'string'
          ? (existing.detail as { accountId: string }).accountId
          : null;
    if (existingOwner !== null && existingOwner !== accountId) {
      throw new SnapshotCorruptError(
        'Remote snapshot failed integrity constraints and was rolled back without modifying local data.',
        'FOREIGN_ACCOUNT_CONFLICT',
      );
    }
    if (existingOwner === null && !allowUnownedLocal) {
      throw new SnapshotCorruptError(
        'Remote snapshot failed integrity constraints and was rolled back without modifying local data.',
        'SNAPSHOT_INTEGRITY_CONFLICT',
      );
    }
  }
}

function stampSnapshotOwner(data: SyncSnapshotData, ownerKey: string): SyncSnapshotData {
  return {
    ...data,
    sessions: data.sessions.map((s) => ({ ...s, accountId: ownerKey })),
    attempts: data.attempts.map((a) => ({ ...a, accountId: ownerKey })),
    learnerState: data.learnerState.map((ls) => ({ ...ls, accountId: ownerKey })),
  };
}

function applySnapshotToStore(
  store: Store,
  mode: 'replace' | 'merge',
  data: SyncSnapshotData,
  accountId?: string,
  options: { ownerKey?: string; adoptUnownedLocal?: boolean } = {},
): void {
  try {
    assertSnapshotReferentialIntegrity(data);
    if (accountId) {
      assertSnapshotOwnedByAccount(data, accountId, options.ownerKey);
    }
    store.applySyncedData({
      mode,
      accountId,
      adoptUnownedLocal: options.adoptUnownedLocal,
      sessions: data.sessions,
      attempts: data.attempts,
      questionResults: data.questionResults,
      learnerState: data.learnerState,
    });
  } catch (err) {
    if (err instanceof SnapshotCorruptError) {
      throw err;
    }
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code ?? '')
        : '';
    const msg = err instanceof Error ? err.message : '';
    if (
      code === 'ERR_SQLITE_ERROR' ||
      /constraint|foreign key|FOREIGN_ACCOUNT_CONFLICT|SNAPSHOT_INTEGRITY_CONFLICT/i.test(msg)
    ) {
      const reason: SnapshotCorruptReason =
        /FOREIGN_ACCOUNT_CONFLICT/i.test(msg) && !/ownerless/i.test(msg)
          ? 'FOREIGN_ACCOUNT_CONFLICT'
          : 'SNAPSHOT_INTEGRITY_CONFLICT';
      throw new SnapshotCorruptError(
        'Remote snapshot failed integrity constraints and was rolled back without modifying local data.',
        reason,
      );
    }
    throw err;
  }
}

function formatDriveView(
  account: AuthAccountRow | null,
  syncState: SyncStateRow | null,
  syncDebounceMs: number,
) {
  if (isPreviewProviderAccount(account)) {
    return {
      scopeGranted: false,
      enabled: false,
      autoSync: false,
      syncDebounceMs,
      lastSyncedAt: null,
      lastStatus: 'idle',
      lastError: null,
    };
  }
  return {
    scopeGranted: account ? hasDriveScope(account.scopes) : false,
    enabled: syncState ? syncState.driveEnabled === 1 : false,
    autoSync: syncState ? syncState.autoSync === 1 : true,
    syncDebounceMs,
    lastSyncedAt: syncState?.lastSyncedAt ?? null,
    lastStatus: syncState?.lastStatus ?? 'idle',
    lastError: syncState?.lastError ?? null,
  };
}

function formatUserView(account: AuthAccountRow) {
  return {
    id: account.id,
    email: account.email,
    name: account.name,
    pictureUrl: account.pictureUrl,
  };
}

function formatLabAccessView(account: AuthAccountRow | null, config: AuthConfig, env: AuthEnvInput) {
  const neonAuthConfigured = Boolean(env.NEON_AUTH_BASE_URL && env.NEON_AUTH_JWKS_URL);
  if (!account) return { authMode: 'none', neonAuthConfigured, labAccessApproved: false, labAccessReason: 'unauthenticated' };
  const approved = !account.banned && (config.allowedEmails.has(account.email.trim().toLowerCase()) || account.role === 'admin' || account.role === 'lab_approved');
  return {
    authMode: account.provider === 'neon_auth' ? 'neon_auth' : 'google',
    neonAuthConfigured,
    labAccessApproved: approved,
    labAccessReason: account.banned ? 'banned' : approved ? (config.allowedEmails.has(account.email.trim().toLowerCase()) ? 'allowlisted_email' : 'role_approved') : 'pending_approval',
  };
}

export interface ResolveAuthenticatedAccountOptions {
  allowPreviewBypass?: boolean;
}

export function resolveAuthenticatedAccount(
  request: Pick<FastifyRequest, 'headers'>,
  store: Store,
  nowMs: number,
  options?: ResolveAuthenticatedAccountOptions,
): { sessionHash: string; account: AuthAccountRow } | null {
  const cookies = parseCookies(request.headers.cookie);
  const rawToken = cookies[SESSION_COOKIE_NAME];
  if (!rawToken) return null;

  const sessionHash = sha256Hex(rawToken);
  const session = store.getAuthSession(sessionHash);
  if (!session) return null;

  const expiresMs = Date.parse(session.expiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    store.deleteAuthSession(sessionHash);
    return null;
  }

  const account = store.getAuthAccount(session.accountId);
  if (!account) {
    store.deleteAuthSession(sessionHash);
    return null;
  }

  // PBG-EDGE-02: Hard fail-closed read-time kill-switch for synthetic preview
  // bypass sessions. When preview bypass is disabled, the account does not
  // match the canonical synthetic sub, or the request targets Production,
  // delete the auth_sessions row immediately and return null.
  if (isPreviewProviderAccount(account)) {
    if (
      !options?.allowPreviewBypass ||
      !isPreviewBypassAccount(account) ||
      hasProductionHostname(request.headers)
    ) {
      store.deleteAuthSession(sessionHash);
      return null;
    }
  }

  store.touchAuthSession(sessionHash, new Date(nowMs).toISOString());
  return { sessionHash, account };
}

async function refreshAccountTokens(params: {
  store: Store;
  account: AuthAccountRow;
  config: ConfiguredAuthConfig;
  fetchFn: FetchLike;
  nowMs: number;
}): Promise<string> {
  if (!params.account.refreshTokenEnc) {
    throw new TokenExpiredError();
  }
  let refreshToken: string;
  try {
    refreshToken = decryptToken(params.account.refreshTokenEnc, params.config.encryptionKey);
  } catch {
    throw new TokenExpiredError();
  }

  let refreshed;
  try {
    refreshed = await refreshGoogleAccessToken({
      refreshToken,
      config: params.config,
      fetchFn: params.fetchFn,
    });
  } catch (err) {
    if (isUpstreamNetworkError(err)) {
      throw err;
    }
    throw new TokenExpiredError();
  }

  const nowIso = new Date(params.nowMs).toISOString();
  const expiresAt = new Date(params.nowMs + refreshed.expiresIn * 1000).toISOString();
  const newAccessEnc = encryptToken(refreshed.accessToken, params.config.encryptionKey);
  const newRefreshEnc = refreshed.refreshToken
    ? encryptToken(refreshed.refreshToken, params.config.encryptionKey)
    : null;

  params.store.updateAuthAccountTokens(params.account.id, {
    accessTokenEnc: newAccessEnc,
    refreshTokenEnc: newRefreshEnc,
    tokenExpiresAt: expiresAt,
    scopes: refreshed.scope ?? undefined,
    updatedAt: nowIso,
  });

  return refreshed.accessToken;
}

async function withValidAccessToken<T>(params: {
  store: Store;
  account: AuthAccountRow;
  config: ConfiguredAuthConfig;
  fetchFn: FetchLike;
  nowMs: number;
  fn: (accessToken: string) => Promise<T>;
}): Promise<T> {
  const expiresMs = Date.parse(params.account.tokenExpiresAt);
  let accessToken: string;

  if (!Number.isFinite(expiresMs) || expiresMs - params.nowMs <= 60_000) {
    accessToken = await refreshAccountTokens(params);
  } else {
    try {
      accessToken = decryptToken(params.account.accessTokenEnc, params.config.encryptionKey);
    } catch {
      throw new TokenExpiredError();
    }
  }

  try {
    return await params.fn(accessToken);
  } catch (err) {
    if (err instanceof DriveApiError && err.status === 401 && params.account.refreshTokenEnc) {
      const refreshedToken = await refreshAccountTokens(params);
      return await params.fn(refreshedToken);
    }
    throw err;
  }
}

function classifyDriveSyncErrorResult(err: unknown): DriveSyncResult {
  if (err instanceof SnapshotCorruptError) return 'conflict_409';
  if (err instanceof TokenExpiredError) return 'auth_error';
  if (err instanceof DriveApiError) {
    if (err.status === 401 || err.status === 403) return 'auth_error';
    return 'upstream_error';
  }
  if (isUpstreamNetworkError(err)) return 'upstream_error';
  return 'error';
}

function sendSyncError(
  reply: FastifyReply,
  store: Store,
  accountId: string,
  nowIso: string,
  err: unknown,
  strategy?: DriveSyncStrategy,
  observability?: AuthSyncObservabilityHooks,
  options: { persistSyncStateError?: boolean } = {},
) {
  const persistSyncStateError = options.persistSyncStateError ?? true;
  const recordSyncError = (lastError: string): void => {
    if (!persistSyncStateError) return;
    store.upsertSyncState(accountId, {
      lastStatus: 'error',
      lastError,
      updatedAt: nowIso,
    });
  };
  const result = classifyDriveSyncErrorResult(err);
  const corruptReason = err instanceof SnapshotCorruptError ? err.reason : undefined;
  if (strategy) {
    observability?.recordDriveSync?.(strategy, result);
    observability?.emitAuditLog?.({
      event: 'drive_sync_error',
      level: result === 'conflict_409' || result === 'auth_error' ? 'warn' : 'error',
      strategy,
      result,
      ...(corruptReason ? { reason: corruptReason } : {}),
    });
  } else if (corruptReason) {
    observability?.emitAuditLog?.({
      event: 'drive_sync_error',
      level: 'warn',
      result,
      reason: corruptReason,
    });
  }
  if (err instanceof SnapshotTooLargeError) {
    recordSyncError(err.message);
    return reply.code(413).send({ error: err.code, message: err.message });
  }
  if (err instanceof SnapshotCorruptError) {
    recordSyncError(err.message);
    return reply.code(409).send({ error: err.code, reason: err.reason, message: err.message });
  }
  if (err instanceof TokenExpiredError) {
    recordSyncError(err.message);
    return reply.code(401).send({ error: 'TOKEN_EXPIRED', message: err.message });
  }
  if (err instanceof DriveApiError) {
    if (err.status === 401) {
      const safeMsg = 'Google Drive authorization expired; please reconnect Google Drive.';
      recordSyncError(safeMsg);
      return reply.code(401).send({
        error: 'TOKEN_EXPIRED',
        message: safeMsg,
      });
    }
    if (err.status === 403) {
      const safeMsg =
        'Google Drive permission was revoked or is missing required scope. Please reconnect Google Drive.';
      recordSyncError(safeMsg);
      return reply.code(403).send({
        error: 'DRIVE_SCOPE_REQUIRED',
        message: safeMsg,
      });
    }
    const safeMsg = `Google Drive request failed (HTTP ${err.status})`;
    recordSyncError(safeMsg);
    return reply.code(502).send({
      error: 'DRIVE_API_ERROR',
      message: safeMsg,
    });
  }
  if (isUpstreamNetworkError(err)) {
    const safeMsg = 'Could not reach Google Drive. Local workspace data is unchanged — please retry.';
    recordSyncError(safeMsg);
    return reply.code(502).send({
      error: 'DRIVE_UPSTREAM_ERROR',
      message: safeMsg,
    });
  }

  if ((err as { code?: unknown })?.code === 'SANDBOX_UNAVAILABLE') {
    const safeMsg = 'Terminal workspace is unavailable. Reopen the terminal and retry Drive sync; no Drive data was changed.';
    recordSyncError(safeMsg);
    return reply.code(503).send({
      error: 'WORKSPACE_UNAVAILABLE',
      message: safeMsg,
      retryable: true,
    });
  }

  const safeMsg = 'Sync operation failed cleanly without partial local changes.';
  recordSyncError(safeMsg);
  return reply.code(500).send({ error: 'SYNC_INTERNAL_ERROR', message: safeMsg });
}

function compareDriveFileId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function selectCanonicalDriveFile(files: readonly DriveFileMeta[]): {
  primaryFile: DriveFileMeta | null;
  duplicateFileIds: string[];
} {
  if (files.length === 0) {
    return { primaryFile: null, duplicateFileIds: [] };
  }
  const sorted = [...files].sort((a, b) => compareDriveFileId(a.id, b.id));
  return {
    primaryFile: sorted[0]!,
    duplicateFileIds: sorted.slice(1).map((f) => f.id),
  };
}

function canonicalUploadFileId(file: DriveFileMeta | null | undefined): string | null {
  return file && file.name === LEGACY_DRIVE_SNAPSHOT_FILENAME ? null : file?.id ?? null;
}

interface CoalescedRemoteSnapshots {
  primaryFile: DriveFileMeta;
  duplicateFileIds: string[];
  legacyFileIds: string[];
  data: SyncSnapshotData;
  exportedAt: string;
  checksumSha256: string;
}

async function loadAndCoalesceRemoteSnapshots(params: {
  accessToken: string;
  preferredFileId: string | null;
  accountId: string;
  ownerKey: string;
  fetchFn: FetchLike;
  timeoutMs?: number;
}): Promise<CoalescedRemoteSnapshots | null> {
  const candidates = await listDriveSnapshotFiles({
    accessToken: params.accessToken,
    preferredFileId: params.preferredFileId,
    fetchFn: params.fetchFn,
    timeoutMs: params.timeoutMs,
  });
  if (candidates.length === 0) return null;

  const sortedCandidates = [...candidates].sort((a, b) => compareDriveFileId(a.id, b.id));
  const loaded: Array<{ file: DriveFileMeta; data: SyncSnapshotData; exportedAt: string; checksumSha256: string }> = [];

  for (const file of sortedCandidates) {
    const snapshot = await downloadDriveSnapshot({
      accessToken: params.accessToken,
      fileId: file.id,
      fetchFn: params.fetchFn,
      timeoutMs: params.timeoutMs,
    });
    if (!snapshot) continue;
    assertSnapshotReferentialIntegrity(snapshot.data);
    assertSnapshotOwnedByAccount(snapshot.data, params.accountId, params.ownerKey);
    loaded.push({
      file,
      data: snapshot.data,
      exportedAt: snapshot.exportedAt,
      checksumSha256: snapshot.checksumSha256,
    });
  }

  if (loaded.length === 0) return null;

  const primary = loaded[0]!;
  let coalescedData = primary.data;
  let latestExportedAt = primary.exportedAt;
  for (let i = 1; i < loaded.length; i += 1) {
    const next = loaded[i]!;
    coalescedData = mergeSnapshotData(coalescedData, next.data);
    if (next.exportedAt > latestExportedAt) {
      latestExportedAt = next.exportedAt;
    }
  }
  if (loaded.length > 1) {
    assertSnapshotReferentialIntegrity(coalescedData);
  }

  return {
    primaryFile: primary.file,
    duplicateFileIds: loaded.slice(1).map((entry) => entry.file.id),
    legacyFileIds: loaded.filter((entry) => entry.file.name === LEGACY_DRIVE_SNAPSHOT_FILENAME).map((entry) => entry.file.id),
    data: coalescedData,
    exportedAt: latestExportedAt,
    checksumSha256: primary.checksumSha256,
  };
}

async function bestEffortDeleteDuplicateFiles(params: {
  accessToken: string;
  duplicateFileIds: readonly string[];
  keepFileId: string;
  fetchFn: FetchLike;
  timeoutMs?: number;
  legacyFileIds?: readonly string[];
  onDeleteFailure?: (kind: DriveCleanupFailureKind) => void;
}): Promise<void> {
  const legacyIds = new Set(params.legacyFileIds ?? []);
  for (const dupId of params.duplicateFileIds) {
    if (!dupId || dupId === params.keepFileId) continue;
    try {
      await deleteDriveFile({
        accessToken: params.accessToken,
        fileId: dupId,
        fetchFn: params.fetchFn,
        timeoutMs: params.timeoutMs,
      });
    } catch {
      // Best-effort cleanup strictly AFTER upload succeeded: never fail an
      // already-committed sync because a duplicate delete failed transiently.
      params.onDeleteFailure?.(legacyIds.has(dupId) ? 'legacy' : 'duplicate');
    }
  }
}

export function registerAuthAndSyncRoutes(
  app: FastifyInstance,
  deps: AuthSyncRouteDeps,
): void {
  const jwksCache = new GoogleJwksCache();
  const fetchFn: FetchLike = deps.fetchFn ?? fetch;
  const driveTimeoutMs = deps.driveTimeoutMs;
  const getNow = () => (deps.now ? deps.now() : new Date());
  const getEnv = (): AuthEnvInput => deps.authEnv ?? process.env;
  const getConfig = (): AuthConfig => resolveAuthConfig(getEnv());
  const oauthLimiter = new FixedWindowLimiter();
  const previewBypassLimiter = new FixedWindowLimiter();
  const neonSessionLimiter = new FixedWindowLimiter();
  const recordDriveCleanupFailure = (kind: DriveCleanupFailureKind): void => {
    deps.observability?.recordDriveCleanupFailure?.(kind);
    deps.observability?.emitAuditLog?.({
      event: 'drive_snapshot_cleanup_failed',
      level: 'warn',
      fileKind: kind,
    });
  };

  function enforceCsrf(request: FastifyRequest, reply: FastifyReply, config: AuthConfig): boolean {
    const env = getEnv();
    const allowed =
      isAllowedCsrfOrigin(request.headers, config.allowedOrigins) ||
      (isPreviewAuthBypassAvailable(request, env, deps.productionBoundary) &&
        isAllowedPreviewBypassOrigin(request.headers, config.allowedOrigins, env));
    if (!allowed) {
      reply.code(403).send({
        error: 'CSRF_FORBIDDEN',
        message: 'Missing or disallowed Origin/Referer header.',
      });
      return false;
    }
    return true;
  }

  function requireDriveAuth(
    request: FastifyRequest,
    reply: FastifyReply,
    config: AuthConfig,
    options: { requireDriveScope?: boolean; workspaceRequired?: boolean } = {},
  ): { store: Store; config: ConfiguredAuthConfig; account: AuthAccountRow } | null {
    const workspaceRequired = options.workspaceRequired === true;
    const sendWorkspaceRequired = (status: number, message: string, fallbackError: string): null => {
      reply.code(workspaceRequired ? 428 : status).send({
        error: workspaceRequired ? 'WORKSPACE_SYNC_REQUIRED' : fallbackError,
        message: workspaceRequired ? `Terminal workspace persistence is required: ${message}` : message,
      });
      return null;
    };
    if (!deps.store) {
      return sendWorkspaceRequired(503, 'Durable store is not configured.', 'OAUTH_NOT_CONFIGURED');
    }
    const env = getEnv();
    const previewBypassAvailable = isPreviewAuthBypassAvailable(request, env, deps.productionBoundary);
    const nowMs = getNow().getTime();
    const auth = resolveAuthenticatedAccount(request, deps.store, nowMs, {
      allowPreviewBypass: previewBypassAvailable,
    });
    if (!auth) {
      return sendWorkspaceRequired(401, 'Google authentication is required.', 'UNAUTHORIZED');
    }
    // PBG-EDGE-04: Always block Preview Bypass sessions BEFORE checking config.configured.
    if (isPreviewProviderAccount(auth.account)) {
      return sendWorkspaceRequired(403, 'Google Drive sync is disabled for Preview Bypass sessions.', 'PREVIEW_BYPASS_NO_DRIVE');
    }
    if (!config.configured) {
      return sendWorkspaceRequired(503, 'Google OAuth is not configured on this server.', 'OAUTH_NOT_CONFIGURED');
    }
    if (options.requireDriveScope !== false && !hasDriveScope(auth.account.scopes)) {
      return sendWorkspaceRequired(403, 'Google Drive appDataFolder permission is required.', 'DRIVE_SCOPE_REQUIRED');
    }
    return { store: deps.store, config, account: auth.account };
  }

  // ---- Auth endpoints -----------------------------------------------------

  app.get('/api/auth/session', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const env = getEnv();
    const config = getConfig();
    const previewBypassAvailable =
      Boolean(deps.store) && isPreviewAuthBypassAvailable(request, env, deps.productionBoundary);

    if (!deps.store) {
      return {
        configured: false,
        authenticated: false,
        previewBypassAvailable: false,
        isPreviewBypass: false,
        user: null,
        drive: formatDriveView(null, null, config.syncDebounceMs),
        ...formatLabAccessView(null, config, env),
      };
    }

    const cookies = parseCookies(request.headers.cookie);
    if (!cookies[SESSION_COOKIE_NAME]) {
      return {
        configured: config.configured,
        authenticated: false,
        previewBypassAvailable,
        isPreviewBypass: false,
        user: null,
        drive: formatDriveView(null, null, config.syncDebounceMs),
        ...formatLabAccessView(null, config, env),
      };
    }

    try {
      await deps.ensureStoreHydrated?.();
    } catch {
      return sendAuthStorageUnavailable(reply);
    }
    const nowMs = getNow().getTime();
    const nowIso = new Date(nowMs).toISOString();
    const auth = resolveAuthenticatedAccount(request, deps.store, nowMs, {
      allowPreviewBypass: previewBypassAvailable,
    });
    const isPreviewBypass = Boolean(auth && previewBypassAvailable && isPreviewBypassAccount(auth.account));
    if (!auth || (!config.configured && !isPreviewBypass)) {
      return {
        configured: config.configured,
        authenticated: false,
        previewBypassAvailable,
        isPreviewBypass: false,
        user: null,
        drive: formatDriveView(null, null, config.syncDebounceMs),
        ...formatLabAccessView(null, config, env),
      };
    }

    const syncState = isPreviewBypass ? null : deps.store.ensureSyncState(auth.account.id, nowIso);
    return {
      configured: config.configured,
      authenticated: true,
      previewBypassAvailable,
      isPreviewBypass,
      user: formatUserView(auth.account),
      drive: formatDriveView(auth.account, syncState, config.syncDebounceMs),
      ...formatLabAccessView(auth.account, config, env),
    };
  });

  app.post<{ Body?: { token?: unknown; idToken?: unknown; accessToken?: unknown } }>('/api/auth/neon/session', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const config = getConfig();
    const env = getEnv();
    if (!enforceCsrf(request, reply, config)) return reply;
    const limit = neonSessionLimiter.consume(
      `neon-session:${resolveClientIp({ headers: request.headers, socket: request.raw.socket }, env as NodeJS.ProcessEnv)}`,
      10,
      getNow().getTime(),
    );
    if (!limit.allowed) {
      reply.header('retry-after', String(limit.retryAfterSeconds));
      return reply.code(429).send({ error: 'RATE_LIMITED' });
    }
    const rawToken = request.body?.token ?? request.body?.idToken ?? request.body?.accessToken;
    const encryptionKey = config.configured ? config.encryptionKey : parseEncryptionKey(env.CKA_TOKEN_ENCRYPTION_KEY);
    if (!deps.store || !encryptionKey || typeof rawToken !== 'string' || !rawToken) {
      return reply.code(503).send({ error: 'NEON_AUTH_NOT_CONFIGURED' });
    }
    await deps.ensureStoreHydrated?.();
    const identity = await verifyNeonAuthJwt(rawToken, env, fetchFn);
    if (!identity || !deps.neonAuthUserLookup) return reply.code(401).send({ error: 'UNAUTHORIZED' });
    const liveUser = await deps.neonAuthUserLookup(identity.sub, identity.email);
    if (!liveUser) return reply.code(401).send({ error: 'UNAUTHORIZED' });
    const liveBanned = liveUser.banned === true;
    if (liveBanned) return reply.code(403).send({ error: 'ACCOUNT_BANNED' });
    const nowMs = getNow().getTime();
    const nowIso = new Date(nowMs).toISOString();
    // Neon Auth subjects are the authoritative stable identity binding. Do
    // not reuse a local account's provider_sub merely because its email
    // matches: a prior Google account can otherwise bind this Neon session to
    // the wrong subject, making live authorization fail closed with 401 (or,
    // worse, consult the wrong identity).
    const account = deps.store.upsertAuthAccount({
      provider: 'neon_auth',
      providerSub: identity.sub,
      email: identity.email,
      name: null,
      pictureUrl: null,
      scopes: 'profile',
      accessTokenEnc: encryptToken(rawToken, encryptionKey),
      refreshTokenEnc: null,
      tokenExpiresAt: new Date(nowMs + SESSION_MAX_AGE_SECONDS * 1000).toISOString(),
      nowIso,
      role: liveUser.role ?? null,
      banned: false,
    });
    // Neon Auth is authoritative for moderation, so apply its explicit state
    // through the dedicated mutation rather than the login upsert. This keeps
    // Google re-login/flush payloads from implicitly revoking moderation.
    deps.store.updateAuthAccountModeration(account.id, liveUser.role ?? null, Boolean(liveUser.banned), nowIso);
    const moderatedAccount = deps.store.getAuthAccount(account.id) ?? account;
    const rawSessionToken = randomToken();
    deps.store.createAuthSession({
      id: sha256Hex(rawSessionToken),
      accountId: moderatedAccount.id,
      expiresAt: new Date(nowMs + SESSION_MAX_AGE_SECONDS * 1000).toISOString(),
      createdAt: nowIso,
      lastSeenAt: nowIso,
    });
    const approved = !liveBanned && (
      config.allowedEmails.has(identity.email) || liveUser.role === 'admin' || liveUser.role === 'lab_approved'
    );
    reply.header('set-cookie', buildSessionCookie(rawSessionToken, isHttpsRequest(request.protocol, request.headers)));
    return {
      authenticated: true,
      user: formatUserView(moderatedAccount),
      ...formatLabAccessView(moderatedAccount, config, env),
      labAccessApproved: approved,
      labAccessReason: approved ? 'approved' : 'pending_approval',
    };
  });

  app.post('/api/auth/preview-bypass', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const env = getEnv();
    const config = getConfig();
    const previewBypassAvailable =
      Boolean(deps.store) && isPreviewAuthBypassAvailable(request, env, deps.productionBoundary);

    if (!deps.store || !previewBypassAvailable) {
      return reply.code(403).send({
        error: 'PREVIEW_BYPASS_DISABLED',
        message: 'Preview Google sign-in bypass is only available in Preview mode.',
      });
    }

    // PBG-EDGE-01: Strict Origin + Host + Sec-Fetch-Site validation (zero Referer fallback).
    if (!isAllowedPreviewBypassOrigin(request.headers, config.allowedOrigins, env)) {
      return reply.code(403).send({
        error: 'CSRF_FORBIDDEN',
        message: 'Missing or disallowed Origin header for Preview Bypass.',
      });
    }

    // PBG-EDGE-03: Bounded per-IP rate limit (evaluated after onRequest 423 Lock Screen).
    const nowMs = getNow().getTime();
    const ip = resolveClientIp(
      { headers: request.headers, socket: request.raw.socket },
      env as NodeJS.ProcessEnv,
    );
    const rate = previewBypassLimiter.consume(
      `preview-bypass:${ip}`,
      PREVIEW_BYPASS_RATE_LIMIT,
      nowMs,
    );
    if (!rate.allowed) {
      reply.header('retry-after', String(rate.retryAfterSeconds));
      return reply.code(429).send({
        error: 'RATE_LIMITED',
        message: 'Too many Preview Bypass requests. Please try again shortly.',
      });
    }

    await deps.ensureStoreHydrated?.();
    const nowIso = new Date(nowMs).toISOString();

    // Upsert isolated synthetic preview account (never binds to Google accounts or calls adoptUnownedLocalData).
    const account = deps.store.upsertAuthAccount({
      provider: PREVIEW_BYPASS_PROVIDER,
      providerSub: PREVIEW_BYPASS_PROVIDER_SUB,
      email: PREVIEW_BYPASS_EMAIL,
      name: PREVIEW_BYPASS_NAME,
      pictureUrl: null,
      scopes: '',
      accessTokenEnc: '',
      refreshTokenEnc: null,
      tokenExpiresAt: PREVIEW_BYPASS_TOKEN_EXPIRES_AT,
      nowIso,
    });

    // PBG-EDGE-03: Rotate/delete any prior cka_session cookie row before minting a new 2h session.
    const existingCookies = parseCookies(request.headers.cookie);
    if (existingCookies[SESSION_COOKIE_NAME]) {
      deps.store.deleteAuthSession(sha256Hex(existingCookies[SESSION_COOKIE_NAME]));
    }
    deps.store.pruneExpiredAuthSessions(nowIso);

    const rawSessionToken = randomToken(32);
    const sessionIdHash = sha256Hex(rawSessionToken);
    const sessionExpiresAt = new Date(nowMs + PREVIEW_BYPASS_SESSION_TTL_MS).toISOString();
    deps.store.createAuthSession({
      id: sessionIdHash,
      accountId: account.id,
      expiresAt: sessionExpiresAt,
      createdAt: nowIso,
      lastSeenAt: nowIso,
    });

    const secure = shouldSetSecurePreviewSessionCookie(request.protocol, request.headers, env);
    reply.header(
      'set-cookie',
      buildSessionCookie(rawSessionToken, secure, PREVIEW_BYPASS_SESSION_MAX_AGE_SECONDS),
    );

    deps.observability?.emitAuditLog?.({
      event: 'auth_preview_bypass_session_created',
      level: 'info',
      provider: PREVIEW_BYPASS_PROVIDER,
      ttlSeconds: PREVIEW_BYPASS_SESSION_MAX_AGE_SECONDS,
    });

    return {
      configured: config.configured,
      authenticated: true,
      previewBypassAvailable: true,
      isPreviewBypass: true,
      user: formatUserView(account),
      drive: formatDriveView(account, null, config.syncDebounceMs),
    };
  });

  app.get<{ Querystring: { scope?: string; returnTo?: string } }>(
    '/api/auth/google/start',
    async (request, reply) => {
      reply.header('cache-control', 'no-store');
      const config = getConfig();
      const ip = request.raw.socket.remoteAddress || 'unknown';
      if (!oauthLimiter.allow(`start:${ip}`, OAUTH_START_LIMIT, getNow().getTime())) {
        return reply.code(429).send({ error: 'RATE_LIMITED', message: 'Too many OAuth requests.' });
      }
      if (!deps.store || !config.configured) {
        return reply.code(503).send({
          error: 'OAUTH_NOT_CONFIGURED',
          message: 'Google OAuth is not configured. Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI, and CKA_TOKEN_ENCRYPTION_KEY.',
        });
      }

      const rawScope = request.query?.scope?.trim() ?? '';
      let requestedScope: 'profile' | 'drive';
      if (rawScope === '' || rawScope === 'profile') {
        requestedScope = 'profile';
      } else if (rawScope === 'drive') {
        requestedScope = 'drive';
      } else {
        return reply.code(400).send({
          error: 'INVALID_SCOPE',
          message: 'scope must be "profile" or "drive".',
        });
      }

      try {
        await deps.ensureStoreHydrated?.();
      } catch {
        return sendAuthStorageUnavailable(reply);
      }

      const returnTo = sanitizeReturnTo(request.query?.returnTo);
      const nowMs = getNow().getTime();
      const nowIso = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + OAUTH_STATE_TTL_MS).toISOString();

      const state = randomToken(32);
      const nonce = randomToken(32);
      const codeVerifier = randomToken(32);

      deps.store.pruneExpiredOAuthStates(nowIso);
      deps.store.createOAuthState({
        state,
        codeVerifier,
        nonce,
        requestedScope,
        returnTo,
        expiresAt,
      });

      const authUrl = buildGoogleAuthorizationUrl({
        clientId: config.clientId,
        redirectUri: config.redirectUri,
        requestedScope,
        state,
        nonce,
        codeVerifier,
      });

      return reply.redirect(authUrl, 302);
    },
  );

  const recordAuthLogin = (result: AuthLoginResult): void => {
    deps.observability?.recordAuthLogin?.(result);
    deps.observability?.emitAuditLog?.({
      event: 'auth_login_outcome',
      level: result === 'success' ? 'info' : 'warn',
      result,
    });
  };

  app.get<{
    Querystring: { code?: string; state?: string; error?: string };
  }>('/api/auth/google/callback', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const config = getConfig();
    const ip = request.raw.socket.remoteAddress || 'unknown';
    if (!oauthLimiter.allow(`callback:${ip}`, OAUTH_CALLBACK_LIMIT, getNow().getTime())) {
      recordAuthLogin('rate_limited');
      return reply.redirect('/?auth=error&reason=rate_limited', 302);
    }
    if (!deps.store || !config.configured) {
      recordAuthLogin('exchange_failed');
      return reply.redirect('/?auth=error&reason=exchange_failed', 302);
    }

    const nowMs = getNow().getTime();
    const nowIso = new Date(nowMs).toISOString();

    const stateParam = typeof request.query?.state === 'string' ? request.query.state : '';
    if (!stateParam) {
      recordAuthLogin('invalid_state');
      return reply.redirect('/?auth=error&reason=invalid_state', 302);
    }

    const code = typeof request.query?.code === 'string' ? request.query.code : '';
    const publicMode = (deps.authEnv ?? process.env).CKA_PUBLIC_MODE === 'true';
    if (publicMode && !code) {
      const reason: AuthLoginResult = request.query?.error === 'access_denied' ? 'access_denied' : 'exchange_failed';
      recordAuthLogin(reason);
      return reply.redirect(`/?auth=error&reason=${reason}`, 302);
    }

    let stateRow: OAuthStateRow | null;
    if (deps.consumeOAuthStateAtomic) {
      try {
        stateRow = await deps.consumeOAuthStateAtomic(stateParam, nowIso);
      } catch (err) {
        deps.observability?.recordStorageError?.('neon', 'oauth_state');
        deps.observability?.emitAuditLog?.({
          event: 'storage_error',
          level: 'error',
          adapter: 'neon',
          operation: 'oauth_state',
        });
        throw err;
      }
    } else {
      await deps.ensureStoreHydrated?.();
      stateRow = deps.store.consumeOAuthState(stateParam, nowIso);
    }
    if (!stateRow) {
      recordAuthLogin('invalid_state');
      return reply.redirect('/?auth=error&reason=invalid_state', 302);
    }

    const returnTo = sanitizeReturnTo(stateRow.returnTo);

    if (request.query?.error) {
      const reason: AuthLoginResult = request.query.error === 'access_denied' ? 'access_denied' : 'exchange_failed';
      recordAuthLogin(reason);
      return reply.redirect(buildReturnToRedirectUrl(returnTo, `auth=error&reason=${reason}`), 302);
    }

    if (!code) {
      recordAuthLogin('exchange_failed');
      return reply.redirect(buildReturnToRedirectUrl(returnTo, 'auth=error&reason=exchange_failed'), 302);
    }

    try {
      const tokenRes = await exchangeGoogleCode({
        code,
        codeVerifier: stateRow.codeVerifier,
        config,
        fetchFn,
      });
      if (!tokenRes.idToken) {
        recordAuthLogin('exchange_failed');
        return reply.redirect(buildReturnToRedirectUrl(returnTo, 'auth=error&reason=exchange_failed'), 302);
      }

      const claims = await verifyGoogleIdToken({
        idToken: tokenRes.idToken,
        clientId: config.clientId,
        expectedNonce: stateRow.nonce,
        nowMs,
        fetchFn,
        jwksCache,
      });
      if (!claims.emailVerified || (publicMode && !config.allowedEmails.has(claims.email))) {
        recordAuthLogin('not_allowed');
        return reply.redirect(buildReturnToRedirectUrl(returnTo, 'auth=error&reason=not_allowed'), 302);
      }

      await deps.ensureStoreHydrated?.();

      const accessTokenEnc = encryptToken(tokenRes.accessToken, config.encryptionKey);
      const refreshTokenEnc = tokenRes.refreshToken
        ? encryptToken(tokenRes.refreshToken, config.encryptionKey)
        : null;
      const tokenExpiresAt = new Date(nowMs + tokenRes.expiresIn * 1000).toISOString();
      // Never assume Drive scope unless Google actually granted it in the token response.
      const grantedScopes = tokenRes.scope.trim() || PROFILE_SCOPES;

      const account = deps.store.upsertAuthAccount({
        provider: 'google',
        providerSub: claims.sub,
        email: claims.email,
        name: claims.name,
        pictureUrl: claims.picture,
        scopes: grantedScopes,
        accessTokenEnc,
        refreshTokenEnc,
        tokenExpiresAt,
        nowIso,
      });

      const syncState = deps.store.ensureSyncState(account.id, nowIso);
      if (isLocalSingleUserSqliteSyncMode(deps, deps.store, account.id)) {
        deps.store.adoptUnownedLocalData?.(account.id);
      }
      if (syncState.driveEnabled !== 1 && (syncState.lastStatus === 'error' || syncState.lastError !== null)) {
        deps.store.upsertSyncState(account.id, {
          lastStatus: 'idle',
          lastError: null,
          updatedAt: nowIso,
        });
      }

      // Rotate any existing browser session cookie on sign-in.
      const existingCookies = parseCookies(request.headers.cookie);
      if (existingCookies[SESSION_COOKIE_NAME]) {
        deps.store.deleteAuthSession(sha256Hex(existingCookies[SESSION_COOKIE_NAME]));
      }
      deps.store.pruneExpiredAuthSessions(nowIso);

      const rawSessionToken = randomToken(32);
      const sessionIdHash = sha256Hex(rawSessionToken);
      const sessionExpiresAt = new Date(nowMs + SESSION_MAX_AGE_SECONDS * 1000).toISOString();
      deps.store.createAuthSession({
        id: sessionIdHash,
        accountId: account.id,
        expiresAt: sessionExpiresAt,
        createdAt: nowIso,
        lastSeenAt: nowIso,
      });

      const secure = isHttpsRequest(request.protocol, request.headers);
      reply.header('set-cookie', buildSessionCookie(rawSessionToken, secure));

      const authStatus =
        stateRow.requestedScope === 'drive' && hasDriveScope(account.scopes)
          ? 'drive_connected'
          : 'ok';
      recordAuthLogin('success');
      return reply.redirect(buildReturnToRedirectUrl(returnTo, `auth=${authStatus}`), 302);
    } catch {
      recordAuthLogin('exchange_failed');
      return reply.redirect(buildReturnToRedirectUrl(returnTo, 'auth=error&reason=exchange_failed'), 302);
    }
  });

  app.post('/api/auth/logout', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const env = getEnv();
    const config = getConfig();
    if (!enforceCsrf(request, reply, config)) return reply;

    const cookies = parseCookies(request.headers.cookie);
    const rawToken = cookies[SESSION_COOKIE_NAME];

    if (deps.store && rawToken) {
      await deps.ensureStoreHydrated?.();
      const sessionHash = sha256Hex(rawToken);
      const session = deps.store.getAuthSession(sessionHash);
      const account = session ? deps.store.getAuthAccount(session.accountId) : null;
      // Always delete the local session row first (works even when config.configured === false).
      deps.store.deleteAuthSession(sessionHash);

      // PBG-EDGE-04: Best-effort Google token revocation ONLY for Google OAuth accounts.
      // Never decrypt empty accessTokenEnc or call Google revoke for synthetic preview accounts.
      if (account && account.provider === 'google' && config.configured) {
        try {
          const enc = account.refreshTokenEnc ?? account.accessTokenEnc;
          const plain = decryptToken(enc, config.encryptionKey);
          await revokeGoogleToken({ token: plain, fetchFn });
        } catch {
          // Intentionally ignored — logout must succeed even if Google is unreachable.
        }
      }
    }

    const secure = shouldSetSecurePreviewSessionCookie(request.protocol, request.headers, env);
    reply.header('set-cookie', buildClearSessionCookie(secure));
    return { ok: true };
  });

  // ---- Google Drive sync endpoints ----------------------------------------

  app.get('/api/sync/drive/preview', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const config = getConfig();
    const ctx = requireDriveAuth(request, reply, config, { requireDriveScope: true });
    if (!ctx) return reply;

    const nowMs = getNow().getTime();
    const nowIso = new Date(nowMs).toISOString();
    const syncState = ctx.store.ensureSyncState(ctx.account.id, nowIso);
    const canAdoptLocal = isLocalSingleUserSqliteSyncMode(deps, ctx.store, ctx.account.id);

    const localData = extractLocalSnapshotData(ctx.store, undefined, ctx.account.id, {
      includeUnownedLocal: canAdoptLocal,
    });
    const hasLocalData = hasMeaningfulData(localData);
    const localSummary = summarizeSnapshotData(localData);

    try {
      const remoteResult = await withValidAccessToken({
        store: ctx.store,
        account: ctx.account,
        config: ctx.config,
        fetchFn,
        nowMs,
        fn: async (accessToken) =>
          loadAndCoalesceRemoteSnapshots({
            accessToken,
            preferredFileId: syncState.driveFileId,
            accountId: ctx.account.id,
            ownerKey: portableOwnerId(ctx.account),
            fetchFn,
            timeoutMs: driveTimeoutMs,
          }),
      });

      const hasRemoteData = remoteResult !== null;
      const remoteSummary = remoteResult
        ? {
            driveFileId: remoteResult.primaryFile.id,
            exportedAt: remoteResult.exportedAt,
            ...summarizeSnapshotData(remoteResult.data, remoteResult.exportedAt),
          }
        : null;
      const conflict = hasLocalData && hasRemoteData;
      const recommendedStrategy = conflict
        ? 'merge'
        : hasRemoteData
          ? 'restore_drive'
          : 'upload_local';

      return {
        hasLocalData,
        hasRemoteData,
        conflict,
        recommendedStrategy,
        localSummary,
        remoteSummary,
      };
    } catch (err) {
      return sendSyncError(reply, ctx.store, ctx.account.id, nowIso, err, undefined, deps.observability, {
        persistSyncStateError: false,
      });
    }
  });

  app.post<{
    Body?: {
      strategy?: string;
      clientLocalStorage?: unknown;
    };
  }>('/api/sync/drive/init', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const config = getConfig();
    if (!enforceCsrf(request, reply, config)) return reply;
    const ctx = requireDriveAuth(request, reply, config, { requireDriveScope: true });
    if (!ctx) return reply;

    const body = request.body ?? {};
    const strategy = body.strategy;
    if (strategy !== 'upload_local' && strategy !== 'restore_drive' && strategy !== 'merge') {
      return reply.code(400).send({
        error: 'INVALID_STRATEGY',
        message: 'strategy must be "upload_local", "restore_drive", or "merge".',
      });
    }

    let clientLocalStorage: ClientLocalStoragePayload | undefined;
    try {
      clientLocalStorage = validateClientLocalStorage(body.clientLocalStorage);
    } catch (err) {
      return reply.code(400).send({
        error: 'INVALID_CLIENT_PREFERENCES',
        message: err instanceof Error ? err.message : 'Invalid clientLocalStorage',
      });
    }

    const nowMs = getNow().getTime();
    const nowIso = new Date(nowMs).toISOString();
    const syncState = ctx.store.ensureSyncState(ctx.account.id, nowIso);
    const canAdoptLocal = isLocalSingleUserSqliteSyncMode(deps, ctx.store, ctx.account.id);
    const ownerKey = portableOwnerId(ctx.account);

    try {
      const outcome = await withValidAccessToken({
        store: ctx.store,
        account: ctx.account,
        config: ctx.config,
        fetchFn,
        nowMs,
        fn: async (accessToken) => {
          if (strategy === 'upload_local') {
            const listedFiles = await listDriveSnapshotFiles({
              accessToken,
              preferredFileId: syncState.driveFileId,
              fetchFn,
              timeoutMs: driveTimeoutMs,
            });
            const { primaryFile, duplicateFileIds } = selectCanonicalDriveFile(listedFiles);
            const legacyFileIds = listedFiles
              .filter((file) => file.name === LEGACY_DRIVE_SNAPSHOT_FILENAME)
              .map((file) => file.id);
            const localData = extractLocalSnapshotData(ctx.store, clientLocalStorage, ctx.account.id, {
              includeUnownedLocal: canAdoptLocal,
              snapshotAccountId: ownerKey,
            });
            const snapshot = buildSnapshot(localData, nowIso);
            const uploaded = await uploadDriveSnapshot({
              accessToken,
              fileId: canonicalUploadFileId(primaryFile),
              snapshot,
              fetchFn,
              timeoutMs: driveTimeoutMs,
            });
            if (canAdoptLocal) {
              ctx.store.adoptUnownedLocalData?.(ctx.account.id);
            }
            await bestEffortDeleteDuplicateFiles({
              accessToken,
              duplicateFileIds: [...new Set([...duplicateFileIds, ...legacyFileIds])],
              keepFileId: uploaded.id,
              fetchFn,
              timeoutMs: driveTimeoutMs,
              legacyFileIds,
              onDeleteFailure: recordDriveCleanupFailure,
            });
            return {
              driveFileId: uploaded.id,
              checksumSha256: snapshot.checksumSha256,
              data: snapshot.data,
            };
          }

          const coalesced = await loadAndCoalesceRemoteSnapshots({
            accessToken,
            preferredFileId: syncState.driveFileId,
            accountId: ctx.account.id,
            ownerKey,
            fetchFn,
            timeoutMs: driveTimeoutMs,
          });

          if (strategy === 'restore_drive') {
            if (!coalesced) {
              return null;
            }
            let targetFileId = coalesced.primaryFile.id;
            let finalChecksum = coalesced.checksumSha256;
            let finalData = coalesced.data;
            if (coalesced.duplicateFileIds.length > 0 || coalesced.legacyFileIds.length > 0) {
              finalData = stampSnapshotOwner(coalesced.data, ownerKey);
              assertSnapshotReferentialIntegrity(finalData);
              assertNoLocalForeignAccountConflict(ctx.store, finalData, ctx.account.id, canAdoptLocal);
              const consolidatedSnapshot = buildSnapshot(finalData, nowIso);
              const uploaded = await uploadDriveSnapshot({
                accessToken,
                fileId: canonicalUploadFileId(coalesced.primaryFile),
                snapshot: consolidatedSnapshot,
                fetchFn,
                timeoutMs: driveTimeoutMs,
              });
              targetFileId = uploaded.id;
              finalChecksum = consolidatedSnapshot.checksumSha256;
              finalData = consolidatedSnapshot.data;
            }
            applySnapshotToStore(ctx.store, 'replace', finalData, ctx.account.id, {
              ownerKey,
              adoptUnownedLocal: canAdoptLocal,
            });
            if (coalesced.duplicateFileIds.length > 0 || coalesced.legacyFileIds.length > 0) {
              await bestEffortDeleteDuplicateFiles({
                accessToken,
                duplicateFileIds: [...new Set([...coalesced.duplicateFileIds, ...coalesced.legacyFileIds])],
                keepFileId: targetFileId,
                fetchFn,
                timeoutMs: driveTimeoutMs,
                legacyFileIds: coalesced.legacyFileIds,
                onDeleteFailure: recordDriveCleanupFailure,
              });
            }
            return {
              driveFileId: targetFileId,
              checksumSha256: finalChecksum,
              data: finalData,
            };
          }

          // strategy === 'merge'
          const localData = extractLocalSnapshotData(ctx.store, clientLocalStorage, ctx.account.id, {
            includeUnownedLocal: canAdoptLocal,
            snapshotAccountId: ownerKey,
          });
          let mergedData: SyncSnapshotData = coalesced
            ? mergeSnapshotData(localData, coalesced.data)
            : localData;

          mergedData = stampSnapshotOwner(mergedData, ownerKey);
          assertSnapshotReferentialIntegrity(mergedData);
          assertNoLocalForeignAccountConflict(ctx.store, mergedData, ctx.account.id, canAdoptLocal);

          const mergedSnapshot = buildSnapshot(mergedData, nowIso);
          const uploaded = await uploadDriveSnapshot({
            accessToken,
            fileId: canonicalUploadFileId(coalesced?.primaryFile),
            snapshot: mergedSnapshot,
            fetchFn,
            timeoutMs: driveTimeoutMs,
          });

          applySnapshotToStore(ctx.store, 'merge', mergedData, ctx.account.id, {
            ownerKey,
            adoptUnownedLocal: canAdoptLocal,
          });
          if (canAdoptLocal) {
            ctx.store.adoptUnownedLocalData?.(ctx.account.id);
          }
          if (coalesced && (coalesced.duplicateFileIds.length > 0 || coalesced.legacyFileIds.length > 0)) {
            await bestEffortDeleteDuplicateFiles({
              accessToken,
              duplicateFileIds: [...new Set([...coalesced.duplicateFileIds, ...coalesced.legacyFileIds])],
              keepFileId: uploaded.id,
              fetchFn,
              timeoutMs: driveTimeoutMs,
              legacyFileIds: coalesced?.legacyFileIds,
              onDeleteFailure: recordDriveCleanupFailure,
            });
          }
          return {
            driveFileId: uploaded.id,
            checksumSha256: mergedSnapshot.checksumSha256,
            data: mergedSnapshot.data,
          };
        },
      });

      if (!outcome) {
        deps.observability?.recordDriveSync?.(strategy, 'error');
        return reply.code(404).send({
          error: 'REMOTE_SNAPSHOT_NOT_FOUND',
          message: 'No remote snapshot found in Google Drive appDataFolder.',
        });
      }

      ctx.store.upsertSyncState(ctx.account.id, {
        driveEnabled: 1,
        driveFileId: outcome.driveFileId,
        lastSyncedAt: nowIso,
        lastSnapshotSha256: outcome.checksumSha256,
        lastStatus: 'synced',
        lastError: null,
        updatedAt: nowIso,
      });

      deps.observability?.recordDriveSync?.(strategy, 'success');
      return {
        ok: true,
        strategyApplied: strategy,
        driveFileId: outcome.driveFileId,
        syncedAt: nowIso,
        summary: summarizeSnapshotData(outcome.data, nowIso),
        clientLocalStorage: clientLocalStorageFromPreferences(outcome.data.clientPreferences),
      };
    } catch (err) {
      return sendSyncError(reply, ctx.store, ctx.account.id, nowIso, err, strategy, deps.observability);
    }
  });

  app.post<{
    Body?: {
      direction?: string;
      clientLocalStorage?: unknown;
    };
  }>('/api/sync/drive/sync', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const config = getConfig();
    if (!enforceCsrf(request, reply, config)) return reply;
    const ctx = requireDriveAuth(request, reply, config, { requireDriveScope: true });
    if (!ctx) return reply;

    const nowMs = getNow().getTime();
    const nowIso = new Date(nowMs).toISOString();
    const syncState = ctx.store.ensureSyncState(ctx.account.id, nowIso);

    if (syncState.driveEnabled !== 1) {
      return reply.code(400).send({
        error: 'DRIVE_NOT_ENABLED',
        message: 'Google Drive sync is not enabled. Initialize Drive sync first.',
      });
    }

    const body = request.body ?? {};
    const direction = body.direction ?? 'merge';
    if (direction !== 'merge' && direction !== 'push' && direction !== 'pull') {
      return reply.code(400).send({
        error: 'INVALID_DIRECTION',
        message: 'direction must be "merge", "push", or "pull".',
      });
    }

    let clientLocalStorage: ClientLocalStoragePayload | undefined;
    try {
      clientLocalStorage = validateClientLocalStorage(body.clientLocalStorage);
    } catch (err) {
      return reply.code(400).send({
        error: 'INVALID_CLIENT_PREFERENCES',
        message: err instanceof Error ? err.message : 'Invalid clientLocalStorage',
      });
    }

    const canAdoptLocal = isLocalSingleUserSqliteSyncMode(deps, ctx.store, ctx.account.id);
    const ownerKey = portableOwnerId(ctx.account);

    try {
      const outcome = await withValidAccessToken({
        store: ctx.store,
        account: ctx.account,
        config: ctx.config,
        fetchFn,
        nowMs,
        fn: async (accessToken) => {
          if (direction === 'push') {
            const listedFiles = await listDriveSnapshotFiles({
              accessToken,
              preferredFileId: syncState.driveFileId,
              fetchFn,
              timeoutMs: driveTimeoutMs,
            });
            const { primaryFile, duplicateFileIds } = selectCanonicalDriveFile(listedFiles);
            const legacyFileIds = listedFiles
              .filter((file) => file.name === LEGACY_DRIVE_SNAPSHOT_FILENAME)
              .map((file) => file.id);
            const localData = extractLocalSnapshotData(ctx.store, clientLocalStorage, ctx.account.id, {
              includeUnownedLocal: canAdoptLocal,
              snapshotAccountId: ownerKey,
            });
            const snapshot = buildSnapshot(localData, nowIso);
            const uploaded = await uploadDriveSnapshot({
              accessToken,
              fileId: canonicalUploadFileId(primaryFile),
              snapshot,
              fetchFn,
              timeoutMs: driveTimeoutMs,
            });
            if (canAdoptLocal) {
              ctx.store.adoptUnownedLocalData?.(ctx.account.id);
            }
            await bestEffortDeleteDuplicateFiles({
              accessToken,
              duplicateFileIds: [...new Set([...duplicateFileIds, ...legacyFileIds])],
              keepFileId: uploaded.id,
              fetchFn,
              timeoutMs: driveTimeoutMs,
              legacyFileIds,
              onDeleteFailure: recordDriveCleanupFailure,
            });
            return {
              driveFileId: uploaded.id,
              checksumSha256: snapshot.checksumSha256,
              data: snapshot.data,
            };
          }

          const coalesced = await loadAndCoalesceRemoteSnapshots({
            accessToken,
            preferredFileId: syncState.driveFileId,
            accountId: ctx.account.id,
            ownerKey,
            fetchFn,
            timeoutMs: driveTimeoutMs,
          });

          if (direction === 'pull') {
            if (!coalesced) return null;
            let targetFileId = coalesced.primaryFile.id;
            let finalChecksum = coalesced.checksumSha256;
            let finalData = coalesced.data;
            if (coalesced.duplicateFileIds.length > 0 || coalesced.legacyFileIds.length > 0) {
              finalData = stampSnapshotOwner(coalesced.data, ownerKey);
              assertSnapshotReferentialIntegrity(finalData);
              assertNoLocalForeignAccountConflict(ctx.store, finalData, ctx.account.id, canAdoptLocal);
              const consolidatedSnapshot = buildSnapshot(finalData, nowIso);
              const uploaded = await uploadDriveSnapshot({
                accessToken,
                fileId: canonicalUploadFileId(coalesced.primaryFile),
                snapshot: consolidatedSnapshot,
                fetchFn,
                timeoutMs: driveTimeoutMs,
              });
              targetFileId = uploaded.id;
              finalChecksum = consolidatedSnapshot.checksumSha256;
              finalData = consolidatedSnapshot.data;
            }
            applySnapshotToStore(ctx.store, 'replace', finalData, ctx.account.id, {
              ownerKey,
              adoptUnownedLocal: canAdoptLocal,
            });
            if (coalesced.duplicateFileIds.length > 0 || coalesced.legacyFileIds.length > 0) {
              await bestEffortDeleteDuplicateFiles({
                accessToken,
                duplicateFileIds: [...new Set([...coalesced.duplicateFileIds, ...coalesced.legacyFileIds])],
                keepFileId: targetFileId,
                fetchFn,
                timeoutMs: driveTimeoutMs,
                legacyFileIds: coalesced.legacyFileIds,
                onDeleteFailure: recordDriveCleanupFailure,
              });
            }
            return {
              driveFileId: targetFileId,
              checksumSha256: finalChecksum,
              data: finalData,
            };
          }

          // direction === 'merge'
          const localData = extractLocalSnapshotData(ctx.store, clientLocalStorage, ctx.account.id, {
            includeUnownedLocal: canAdoptLocal,
            snapshotAccountId: ownerKey,
          });
          let mergedData: SyncSnapshotData = coalesced
            ? mergeSnapshotData(localData, coalesced.data)
            : localData;

          mergedData = stampSnapshotOwner(mergedData, ownerKey);
          assertSnapshotReferentialIntegrity(mergedData);
          assertNoLocalForeignAccountConflict(ctx.store, mergedData, ctx.account.id, canAdoptLocal);

          const mergedSnapshot = buildSnapshot(mergedData, nowIso);
          const uploaded = await uploadDriveSnapshot({
            accessToken,
            fileId: canonicalUploadFileId(coalesced?.primaryFile),
            snapshot: mergedSnapshot,
            fetchFn,
            timeoutMs: driveTimeoutMs,
          });

          applySnapshotToStore(ctx.store, 'merge', mergedData, ctx.account.id, {
            ownerKey,
            adoptUnownedLocal: canAdoptLocal,
          });
          if (canAdoptLocal) {
            ctx.store.adoptUnownedLocalData?.(ctx.account.id);
          }
          if (coalesced && (coalesced.duplicateFileIds.length > 0 || coalesced.legacyFileIds.length > 0)) {
            await bestEffortDeleteDuplicateFiles({
              accessToken,
              duplicateFileIds: [...new Set([...coalesced.duplicateFileIds, ...coalesced.legacyFileIds])],
              keepFileId: uploaded.id,
              fetchFn,
              timeoutMs: driveTimeoutMs,
              legacyFileIds: coalesced?.legacyFileIds,
              onDeleteFailure: recordDriveCleanupFailure,
            });
          }
          return {
            driveFileId: uploaded.id,
            checksumSha256: mergedSnapshot.checksumSha256,
            data: mergedSnapshot.data,
          };
        },
      });

      if (!outcome) {
        deps.observability?.recordDriveSync?.(direction, 'error');
        return reply.code(404).send({
          error: 'REMOTE_SNAPSHOT_NOT_FOUND',
          message: 'No remote snapshot found in Google Drive appDataFolder.',
        });
      }

      ctx.store.upsertSyncState(ctx.account.id, {
        driveFileId: outcome.driveFileId,
        lastSyncedAt: nowIso,
        lastSnapshotSha256: outcome.checksumSha256,
        lastStatus: 'synced',
        lastError: null,
        updatedAt: nowIso,
      });

      deps.observability?.recordDriveSync?.(direction, 'success');
      return {
        ok: true,
        syncedAt: nowIso,
        summary: summarizeSnapshotData(outcome.data, nowIso),
        clientLocalStorage: clientLocalStorageFromPreferences(outcome.data.clientPreferences),
      };
    } catch (err) {
      return sendSyncError(reply, ctx.store, ctx.account.id, nowIso, err, direction, deps.observability);
    }
  });

  app.patch<{
    Body?: {
      enabled?: unknown;
      autoSync?: unknown;
      clearError?: unknown;
    };
  }>('/api/sync/drive/settings', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const config = getConfig();
    if (!enforceCsrf(request, reply, config)) return reply;
    const ctx = requireDriveAuth(request, reply, config, { requireDriveScope: false });
    if (!ctx) return reply;

    const body =
      request.body && typeof request.body === 'object' && !Array.isArray(request.body)
        ? request.body
        : {};
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      return reply.code(400).send({
        error: 'INVALID_SETTINGS',
        message: 'enabled must be a boolean.',
      });
    }
    if (body.autoSync !== undefined && typeof body.autoSync !== 'boolean') {
      return reply.code(400).send({
        error: 'INVALID_SETTINGS',
        message: 'autoSync must be a boolean.',
      });
    }
    if (body.clearError !== undefined && typeof body.clearError !== 'boolean') {
      return reply.code(400).send({
        error: 'INVALID_SETTINGS',
        message: 'clearError must be a boolean.',
      });
    }
    if (body.enabled === undefined && body.autoSync === undefined && body.clearError === undefined) {
      return reply.code(400).send({
        error: 'INVALID_SETTINGS',
        message: 'At least one of enabled, autoSync, or clearError must be provided.',
      });
    }
    if (body.enabled === true && !hasDriveScope(ctx.account.scopes)) {
      return reply.code(403).send({
        error: 'DRIVE_SCOPE_REQUIRED',
        message: 'Google Drive appDataFolder permission is required to enable sync.',
      });
    }

    const nowIso = getNow().toISOString();
    const shouldClearError = body.enabled === false || body.clearError === true;
    const updated = ctx.store.upsertSyncState(ctx.account.id, {
      ...(body.enabled !== undefined ? { driveEnabled: body.enabled ? 1 : 0 } : {}),
      ...(body.autoSync !== undefined ? { autoSync: body.autoSync ? 1 : 0 } : {}),
      ...(shouldClearError ? { lastStatus: 'idle' as const, lastError: null } : {}),
      updatedAt: nowIso,
    });

    return {
      ok: true,
      drive: formatDriveView(ctx.account, updated, config.syncDebounceMs),
    };
  });

  app.delete('/api/sync/drive/remote', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const config = getConfig();
    if (!enforceCsrf(request, reply, config)) return reply;
    const ctx = requireDriveAuth(request, reply, config, { requireDriveScope: true });
    if (!ctx) return reply;

    const nowMs = getNow().getTime();
    const nowIso = new Date(nowMs).toISOString();
    const syncState = ctx.store.ensureSyncState(ctx.account.id, nowIso);

    try {
      const deleted = await withValidAccessToken({
        store: ctx.store,
        account: ctx.account,
        config: ctx.config,
        fetchFn,
        nowMs,
        fn: async (accessToken) => {
          const existingFiles = await listDriveSnapshotFiles({
            accessToken,
            preferredFileId: syncState.driveFileId,
            fetchFn,
            timeoutMs: driveTimeoutMs,
          });
          if (existingFiles.length === 0) return false;
          let anyDeleted = false;
          for (const file of existingFiles) {
            const removed = await deleteDriveFile({
              accessToken,
              fileId: file.id,
              fetchFn,
              timeoutMs: driveTimeoutMs,
            });
            if (removed) anyDeleted = true;
          }
          return anyDeleted;
        },
      });

      ctx.store.upsertSyncState(ctx.account.id, {
        driveFileId: null,
        lastSyncedAt: null,
        lastSnapshotSha256: null,
        lastStatus: 'idle',
        lastError: null,
        updatedAt: nowIso,
      });

      deps.observability?.recordDriveSync?.('delete_remote', 'success');
      return { ok: true, deleted };
    } catch (err) {
      return sendSyncError(reply, ctx.store, ctx.account.id, nowIso, err, 'delete_remote', deps.observability);
    }
  });

  // ---- Persistent terminal workspace -------------------------------------
  // Workspace data rides in the existing private appData snapshot. It is
  // deliberately kept separate from learner progress and filtered by lab on
  // every read/write, so a snapshot from one lab cannot become another lab's
  // terminal files.
  const resolveWorkspaceSession = (ctx: { store: Store; account: AuthAccountRow }, sessionId: string, labNumber: number, reply: FastifyReply) => {
    const session = ctx.store.getSession(sessionId);
    if (!session || session.accountId !== ctx.account.id || (session.exerciseNumber !== null && session.exerciseNumber !== labNumber)) {
      reply.code(404).send({ error: 'SESSION_NOT_FOUND' });
      return null;
    }
    return session;
  };

  app.post<{
    Params: { id: string };
    Body?: { exerciseNumber?: number };
  }>('/api/sessions/:id/workspace/preflight', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const config = getConfig();
    if (!enforceCsrf(request, reply, config)) return reply;
    const ctx = requireDriveAuth(request, reply, config, { requireDriveScope: true, workspaceRequired: true });
    if (!ctx) return reply;
    const labNumber = Number(request.body?.exerciseNumber);
    if (!Number.isInteger(labNumber) || labNumber <= 0) return reply.code(400).send({ error: 'INVALID_EXERCISE_NUMBER' });
    if (!resolveWorkspaceSession(ctx, request.params.id, labNumber, reply)) return reply;
    const nowMs = getNow().getTime();
    const nowIso = new Date(nowMs).toISOString();
    const syncState = ctx.store.ensureSyncState(ctx.account.id, nowIso);
    try {
      const result = await withValidAccessToken({
        store: ctx.store,
        account: ctx.account,
        config: ctx.config,
        fetchFn,
        nowMs,
        fn: async (accessToken) => loadAndCoalesceRemoteSnapshots({
          accessToken,
          preferredFileId: syncState.driveFileId,
          accountId: ctx.account.id,
          ownerKey: portableOwnerId(ctx.account),
          fetchFn,
          timeoutMs: driveTimeoutMs,
        }),
      });
      const files = result?.data.workspaceFiles?.filter((file) => file.labNumber === labNumber) ?? [];
      return {
        ok: true,
        status: 'ready',
        revision: result?.data.workspaceFiles ? workspaceRevision(files) : null,
        fileCount: files.length,
        byteCount: files.reduce((sum, file) => sum + Buffer.byteLength(file.contentBase64, 'base64'), 0),
      };
    } catch (err) {
      return sendSyncError(reply, ctx.store, ctx.account.id, nowIso, err, 'restore_drive', deps.observability);
    }
  });

  app.post<{
    Params: { id: string };
    Body?: { exerciseNumber?: number; resolution?: 'restore_drive' };
  }>('/api/sessions/:id/workspace/restore', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const config = getConfig();
    if (!enforceCsrf(request, reply, config)) return reply;
    const ctx = requireDriveAuth(request, reply, config, { requireDriveScope: true, workspaceRequired: true });
    if (!ctx) return reply;
    if (!deps.workspaceSandbox) return reply.code(503).send({ error: 'WORKSPACE_UNAVAILABLE' });
    const labNumber = Number(request.body?.exerciseNumber);
    if (!Number.isInteger(labNumber) || labNumber <= 0) return reply.code(400).send({ error: 'INVALID_EXERCISE_NUMBER' });
    if (!resolveWorkspaceSession(ctx, request.params.id, labNumber, reply)) return reply;
    const nowMs = getNow().getTime();
    const nowIso = new Date(nowMs).toISOString();
    const syncState = ctx.store.ensureSyncState(ctx.account.id, nowIso);
    try {
      const result = await withValidAccessToken({
        store: ctx.store,
        account: ctx.account,
        config: ctx.config,
        fetchFn,
        nowMs,
        fn: async (accessToken) => loadAndCoalesceRemoteSnapshots({
          accessToken,
          preferredFileId: syncState.driveFileId,
          accountId: ctx.account.id,
          ownerKey: portableOwnerId(ctx.account),
          fetchFn,
          timeoutMs: driveTimeoutMs,
        }),
      });
      const files = result?.data.workspaceFiles?.filter((file) => file.labNumber === labNumber) ?? [];
      await deps.workspaceSandbox!.restoreWorkspace(request.params.id, labNumber, files);
      return {
        ok: true,
        restoredFileCount: files.length,
        byteCount: files.reduce((sum, file) => sum + Buffer.byteLength(file.contentBase64, 'base64'), 0),
        revision: result?.data.workspaceFiles ? workspaceRevision(files) : null,
        status: 'synced',
      };
    } catch (err) {
      return sendSyncError(reply, ctx.store, ctx.account.id, nowIso, err, 'restore_drive', deps.observability);
    }
  });

  app.post<{
    Params: { id: string };
    Body?: { exerciseNumber?: number; baseRevision?: string; resolutions?: Array<{ path?: string; action?: 'keep_local' | 'keep_drive' | 'skip' }> };
  }>('/api/sessions/:id/workspace/sync', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const config = getConfig();
    if (!enforceCsrf(request, reply, config)) return reply;
    const ctx = requireDriveAuth(request, reply, config, { requireDriveScope: true, workspaceRequired: true });
    if (!ctx) return reply;
    if (!deps.workspaceSandbox) return reply.code(503).send({ error: 'WORKSPACE_UNAVAILABLE' });
    const labNumber = Number(request.body?.exerciseNumber);
    if (!Number.isInteger(labNumber) || labNumber <= 0) return reply.code(400).send({ error: 'INVALID_EXERCISE_NUMBER' });
    if (!resolveWorkspaceSession(ctx, request.params.id, labNumber, reply)) return reply;
    const nowMs = getNow().getTime();
    const nowIso = new Date(nowMs).toISOString();
    const syncState = ctx.store.ensureSyncState(ctx.account.id, nowIso);
    try {
      const local = await deps.workspaceSandbox.captureWorkspace(request.params.id, labNumber);
      const outcome = await withValidAccessToken({
        store: ctx.store,
        account: ctx.account,
        config: ctx.config,
        fetchFn,
        nowMs,
        fn: async (accessToken) => {
          const remote = await loadAndCoalesceRemoteSnapshots({
            accessToken,
            preferredFileId: syncState.driveFileId,
            accountId: ctx.account.id,
            ownerKey: portableOwnerId(ctx.account),
            fetchFn,
            timeoutMs: driveTimeoutMs,
          });
          const remoteFiles = remote?.data.workspaceFiles ?? [];
          const remoteLabFiles = remoteFiles.filter((file) => file.labNumber === labNumber);
          const remoteRevision = workspaceRevision(remoteLabFiles);
          const baseRevision = typeof request.body?.baseRevision === 'string' ? request.body.baseRevision : '';
          const localByPath = new Map(local.files.map((file) => [file.path, file]));
          const remoteByPath = new Map(remoteLabFiles.map((file) => [file.path, file]));
          const resolutions = new Map((request.body?.resolutions ?? []).filter((item) => typeof item.path === 'string').map((item) => [item.path!, item.action ?? 'skip']));
          const conflicts = baseRevision && baseRevision !== remoteRevision
            ? [...new Set([...localByPath.keys(), ...remoteByPath.keys()])].filter((path) => localByPath.get(path)?.sha256 !== remoteByPath.get(path)?.sha256).filter((path) => !resolutions.has(path))
            : [];
          if (conflicts.length > 0) {
            return {
              conflict: true as const,
              conflicts: conflicts.map((path) => ({
                path,
                local: localByPath.get(path) ? { sha256: localByPath.get(path)!.sha256, modifiedAt: localByPath.get(path)!.modifiedAt } : null,
                drive: remoteByPath.get(path) ? { sha256: remoteByPath.get(path)!.sha256, modifiedAt: remoteByPath.get(path)!.modifiedAt } : null,
              })),
              remoteRevision,
            };
          }
          const mergedLab = new Map(remoteByPath);
          for (const [path, file] of localByPath) {
            const action = resolutions.get(path);
            if (action === 'keep_drive' || action === 'skip') continue;
            mergedLab.set(path, file);
          }
          for (const [path, action] of resolutions) if (action === 'keep_local' && localByPath.has(path)) mergedLab.set(path, localByPath.get(path)!);
          const mergedFiles = [...remoteFiles.filter((file) => file.labNumber !== labNumber), ...mergedLab.values()];
          const ownerKey = portableOwnerId(ctx.account);
          const localData = extractLocalSnapshotData(ctx.store, undefined, ctx.account.id, { snapshotAccountId: ownerKey });
          const data: SyncSnapshotData = { ...(remote?.data ?? localData), workspaceFiles: mergedFiles };
          const snapshot = buildSnapshot(data, nowIso);
          // Apply the resolved set atomically to the active sandbox before
          // publishing it to Drive. A failed restore therefore cannot result
          // in a Drive snapshot that the learner's terminal did not receive.
          await deps.workspaceSandbox!.restoreWorkspace(request.params.id, labNumber, [...mergedLab.values()]);
          const uploaded = await uploadDriveSnapshot({ accessToken, fileId: remote ? canonicalUploadFileId(remote.primaryFile) : syncState.driveFileId, snapshot, fetchFn, timeoutMs: driveTimeoutMs });
          return { conflict: false as const, uploaded, snapshot, files: [...mergedLab.values()] };
        },
      });
      if (outcome.conflict) return reply.code(409).send({ error: 'WORKSPACE_CONFLICT', conflicts: outcome.conflicts, remoteRevision: outcome.remoteRevision });
      ctx.store.upsertSyncState(ctx.account.id, { driveEnabled: 1, driveFileId: outcome.uploaded.id, lastSyncedAt: nowIso, lastSnapshotSha256: outcome.snapshot.checksumSha256, lastStatus: 'synced', lastError: null, updatedAt: nowIso });
      deps.workspaceSandbox.clearRetainedWorkspaceSnapshot?.(request.params.id);
      return { ok: true, revision: workspaceRevision(outcome.files), syncedAt: nowIso, fileCount: outcome.files.length, byteCount: outcome.files.reduce((sum, file) => sum + Buffer.byteLength(file.contentBase64, 'base64'), 0), status: 'synced' };
    } catch (err) {
      return sendSyncError(reply, ctx.store, ctx.account.id, nowIso, err, 'merge', deps.observability);
    }
  });
}
