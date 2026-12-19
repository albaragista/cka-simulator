import { ApiRequestError, runDriveSync } from './api.ts';
import type {
  AuthSessionWire,
  ClientLocalStoragePayload,
  DriveSyncRequest,
  DriveSyncResponse,
  DriveSyncStateWire,
  DriveSyncStatus,
  DriveSyncStrategy,
} from './types.ts';

export const DEFAULT_SYNC_DEBOUNCE_MS = 5000;

export const RESET_DRIVE_SAFEGUARD_TEXT =
  'Local reset does not delete your Google Drive backup or sign you out.';

export interface AuthCallbackResult {
  status: 'ok' | 'drive_connected' | 'error';
  reason?: string;
}

export interface LocationLike {
  pathname: string;
  search: string;
  hash: string;
}

function parseAuthParamsFromSearch(search: string): AuthCallbackResult | null {
  if (!search) return null;
  const params = new URLSearchParams(search.startsWith('?') ? search : `?${search}`);
  const auth = params.get('auth');
  if (auth === 'ok') return { status: 'ok' };
  if (auth === 'drive_connected') return { status: 'drive_connected' };
  if (auth === 'error') {
    const reason = params.get('reason') ?? undefined;
    return reason ? { status: 'error', reason } : { status: 'error' };
  }
  return null;
}

/**
 * Extract OAuth callback parameters (`?auth=ok`, `?auth=drive_connected`,
 * `?auth=error&reason=...`) from either `location.search` or a query fragment
 * appended inside `location.hash`.
 */
export function parseAuthCallbackParams(location: Pick<LocationLike, 'search' | 'hash'>): AuthCallbackResult | null {
  const fromSearch = parseAuthParamsFromSearch(location.search);
  if (fromSearch) return fromSearch;

  const hash = location.hash ?? '';
  const qIndex = hash.indexOf('?');
  if (qIndex !== -1) {
    return parseAuthParamsFromSearch(hash.slice(qIndex + 1));
  }
  return null;
}

/** Remove `auth` and `reason` query params while preserving other params and hash. */
export function stripAuthQueryParams(location: LocationLike): string {
  const pathname = location.pathname || '/';
  const searchParams = new URLSearchParams(location.search.startsWith('?') ? location.search.slice(1) : location.search);
  searchParams.delete('auth');
  searchParams.delete('reason');
  const nextSearch = searchParams.toString();

  let nextHash = location.hash ?? '';
  const qIndex = nextHash.indexOf('?');
  if (qIndex !== -1) {
    const hashBase = nextHash.slice(0, qIndex);
    const hashParams = new URLSearchParams(nextHash.slice(qIndex + 1));
    hashParams.delete('auth');
    hashParams.delete('reason');
    const cleanHashQuery = hashParams.toString();
    nextHash = cleanHashQuery ? `${hashBase}?${cleanHashQuery}` : hashBase;
  }

  return `${pathname}${nextSearch ? `?${nextSearch}` : ''}${nextHash}`;
}

/**
 * Consume OAuth callback query params from `window.location` and clean the URL
 * with `window.history.replaceState` so reloads don't re-trigger notices/modals.
 */
export function consumeAuthCallbackFromLocation(
  loc: LocationLike | undefined = typeof window !== 'undefined' ? window.location : undefined,
  replaceState: ((data: unknown, unused: string, url?: string | URL | null) => void) | undefined =
    typeof window !== 'undefined' ? window.history.replaceState.bind(window.history) : undefined,
): AuthCallbackResult | null {
  if (!loc) return null;
  const parsed = parseAuthCallbackParams(loc);
  if (!parsed) return null;
  const cleaned = stripAuthQueryParams(loc);
  try {
    replaceState?.(null, '', cleaned);
  } catch {
    // ignore history errors in restricted environments
  }
  return parsed;
}

export function formatAuthErrorReason(reason?: string): string {
  if (!reason) return 'Google sign-in could not be completed. Please try again.';
  switch (reason) {
    case 'access_denied':
      return 'Google sign-in was cancelled or access was denied.';
    case 'not_allowed':
      return 'This Google account is not authorized to access this environment.';
    case 'rate_limited':
      return 'Too many sign-in attempts. Please wait a moment and try again.';
    case 'invalid_state':
    case 'state_mismatch':
      return 'Sign-in verification expired or did not match. Please try signing in again.';
    case 'not_configured':
      return 'Google OAuth is not configured on this server.';
    case 'exchange_failed':
    case 'token_exchange_failed':
      return 'Could not complete token exchange with Google. Please try again.';
    case 'missing_code':
      return 'Google did not return an authorization code. Please try again.';
    default:
      return `Google sign-in failed (${reason.replace(/[_-]+/g, ' ')}). Please try again.`;
  }
}

export interface DriveSyncErrorAction {
  message: string;
  canRetry: boolean;
  needsReconnect: boolean;
  isSnapshotCorrupt?: boolean;
  canOverwriteRemote?: boolean;
}

const SNAPSHOT_CORRUPT_MESSAGE_RE =
  /failed integrity constraints|SNAPSHOT_CORRUPT|owned by another account|corrupt|invalid snapshot|checksum|schemaVersion|snapshot json is malformed|snapshot root must be a json object|snapshot missing data object|snapshot data arrays are missing or invalid|in snapshot payload|disallowed learnerstate key|invalid or missing |invalid nullable |invalid number field|invalid boolean |invalid accountid field|invalid session entry|invalid session kind|invalid session status|invalid attempt entry|invalid attempt kind|invalid attempt passed flag|invalid questionresult |invalid learnerstate entry|invalid clientpreferences|invalid knowledge reading time|in knowledge reading time|invalid value for "byentryms\.|invalid value for "bydayms\.|invalid study:knowledge_reading_time|invalid study:exam_calendar|in study:exam_calendar|unsupported or missing schemaversion/i;

const AUTH_RECONNECT_MESSAGE_RE =
  /401|403|revoked|expired|reconnect|unauthorized|forbidden|drive_scope_required|permission is required/i;

const TRAILING_RECONNECT_HINT_RE =
  /\s*reconnect google drive to resume syncing\.\s*local data is intact\.?\s*$/i;
const TRAILING_RETRY_HINT_RE = /\s*local data is intact\s*[—-]\s*retry in a moment\.?\s*$/i;
const TRAILING_LOCAL_DATA_INTACT_RE = /\s*local data is intact\.?\s*$/i;

export function isSnapshotCorruptMessage(raw: string | null | undefined): boolean {
  return typeof raw === 'string' && SNAPSHOT_CORRUPT_MESSAGE_RE.test(raw);
}

export function isSnapshotCorruptError(error: unknown): boolean {
  if (!(error instanceof ApiRequestError)) return false;
  return (
    error.status === 409 ||
    error.code === 'SNAPSHOT_CORRUPT' ||
    isSnapshotCorruptMessage(error.message)
  );
}

export function normalizeDriveErrorForSignature(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .replace(TRAILING_RECONNECT_HINT_RE, '')
    .replace(TRAILING_RETRY_HINT_RE, '')
    .replace(TRAILING_LOCAL_DATA_INTACT_RE, '')
    .trim();
}

export function buildPersistedDriveErrorSignature(
  drive: Pick<DriveSyncStateWire, 'lastError' | 'lastSyncedAt'> | null | undefined,
): string {
  return `${normalizeDriveErrorForSignature(drive?.lastError)}::${drive?.lastSyncedAt ?? ''}`;
}

export function resolvePersistedDriveError(
  session: AuthSessionWire | null | undefined,
  dismissedSignature?: string | null,
): DriveSyncErrorAction | null {
  if (
    !session?.authenticated ||
    Boolean(session.isPreviewBypass) ||
    !session.drive.enabled ||
    session.drive.lastStatus !== 'error'
  ) {
    return null;
  }
  if (
    dismissedSignature &&
    dismissedSignature === buildPersistedDriveErrorSignature(session.drive)
  ) {
    return null;
  }
  const rawErr = session.drive.lastError?.trim() || 'Last Google Drive sync failed.';
  const needsReconnect = AUTH_RECONNECT_MESSAGE_RE.test(rawErr);
  const isCorrupt = !needsReconnect && isSnapshotCorruptMessage(rawErr);
  return {
    message: /local data is intact/i.test(rawErr) ? rawErr : `${rawErr} Local data is intact.`,
    canRetry: !needsReconnect,
    needsReconnect,
    ...(isCorrupt ? { isSnapshotCorrupt: true, canOverwriteRemote: true } : {}),
  };
}

export async function executeDrivePushOverwrite(
  session: AuthSessionWire,
  clientLocalStorage: ClientLocalStoragePayload,
  syncFn: (req: DriveSyncRequest) => Promise<DriveSyncResponse> = runDriveSync,
): Promise<{
  result: DriveSyncResponse;
  nextSession: AuthSessionWire;
  statusMessage: string;
}> {
  const result = await syncFn({
    direction: 'push',
    clientLocalStorage,
  });
  return {
    result,
    nextSession: {
      ...session,
      drive: {
        ...session.drive,
        lastSyncedAt: result.syncedAt,
        lastStatus: 'synced',
        lastError: null,
      },
    },
    statusMessage: `Replaced Google Drive backup with local progress (${result.summary.attempts} attempt(s), ${result.summary.completedExercises} exercise(s), ${result.summary.knowledgeRead} article(s)).`,
  };
}

export function classifyDriveError(
  error: unknown,
  isOffline: boolean = typeof navigator !== 'undefined' && navigator.onLine === false,
): DriveSyncErrorAction {
  if (isOffline) {
    return {
      message: 'You appear to be offline. Local workspace data is safe and unchanged.',
      canRetry: true,
      needsReconnect: false,
    };
  }

  if (error instanceof ApiRequestError) {
    const isAuthReconnectError =
      error.status === 401 ||
      error.code === 'DRIVE_SCOPE_REQUIRED' ||
      error.code === 'TOKEN_EXPIRED' ||
      error.code === 'UNAUTHORIZED' ||
      (error.status === 403 && error.code !== 'CSRF_FORBIDDEN');
    if (isAuthReconnectError) {
      return {
        message:
          error.message && !error.message.startsWith('request failed')
            ? `${error.message} Reconnect Google Drive to resume syncing. Local data is intact.`
            : 'Google Drive authorization expired or was revoked. Reconnect Google Drive to resume syncing. Local data is intact.',
        canRetry: false,
        needsReconnect: true,
      };
    }
    if (isSnapshotCorruptError(error)) {
      return {
        message:
          error.message && !error.message.startsWith('request failed')
            ? /local data is intact/i.test(error.message)
              ? error.message
              : `${error.message} Local data is intact.`
            : 'Remote snapshot failed integrity constraints and was rolled back without modifying local data. Local data is intact.',
        canRetry: true,
        needsReconnect: false,
        isSnapshotCorrupt: true,
        canOverwriteRemote: true,
      };
    }
    if (error.status === 502 || error.status === 503 || error.status === 504) {
      return {
        message:
          error.message && !error.message.startsWith('request failed')
            ? `${error.message} Local data is intact — retry in a moment.`
            : 'Google Drive is temporarily unreachable. Local data is intact — retry in a moment.',
        canRetry: true,
        needsReconnect: false,
      };
    }
    return {
      message: `${error.message || 'Google Drive sync failed.'} Local data is intact.`,
      canRetry: true,
      needsReconnect: false,
    };
  }

  if (error instanceof TypeError) {
    return {
      message: 'Network error while reaching the server. Local workspace data is safe and unchanged.',
      canRetry: true,
      needsReconnect: false,
    };
  }

  const rawMessage = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return {
    message: rawMessage
      ? `${rawMessage} Local data is intact.`
      : 'Google Drive sync failed. Local data is intact.',
    canRetry: true,
    needsReconnect: false,
  };
}

export const DRIVE_SYNC_STATUS_LABEL: Record<DriveSyncStatus, string> = {
  idle: 'Idle',
  syncing: 'Syncing…',
  synced: 'Synced',
  error: 'Sync failed',
};

export const DRIVE_STRATEGY_META: Record<
  DriveSyncStrategy,
  { title: string; badge?: string; description: string; ctaLabel: string }
> = {
  merge: {
    title: 'Smart Merge (Recommended)',
    badge: 'Recommended',
    description:
      'Combines attempts, completed labs, and read articles from this device and Drive, keeping the most recent study profile and theme.',
    ctaLabel: 'Enable sync with Smart Merge',
  },
  upload_local: {
    title: 'Keep Local (Overwrite Drive)',
    description:
      'Uploads this device’s current workspace progress to Google Drive and replaces any older remote backup.',
    ctaLabel: 'Upload local progress to Drive',
  },
  restore_drive: {
    title: 'Restore from Drive (Overwrite Local)',
    description:
      'Downloads the Google Drive backup and replaces this device’s current local progress and theme.',
    ctaLabel: 'Restore progress from Drive',
  },
};

export function canAutoSync(session: AuthSessionWire | null | undefined): boolean {
  if (
    !session?.authenticated ||
    Boolean(session.isPreviewBypass) ||
    !session.drive.scopeGranted ||
    !session.drive.enabled ||
    !session.drive.autoSync
  ) {
    return false;
  }
  if (session.drive.lastStatus === 'error' && isSnapshotCorruptMessage(session.drive.lastError)) {
    return false;
  }
  return true;
}

export function shouldResumeAutoSync(session: AuthSessionWire | null | undefined): boolean {
  if (!session) return false;
  if (!session.authenticated) return true;
  if (session.drive.lastStatus === 'idle' && !session.drive.lastError) {
    return true;
  }
  return Boolean(session.drive.enabled && session.drive.lastStatus === 'synced');
}

export function resolveSyncDebounceMs(
  session: AuthSessionWire | null | undefined,
  fallbackMs: number = DEFAULT_SYNC_DEBOUNCE_MS,
): number {
  const configured = session?.drive.syncDebounceMs;
  if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 0) {
    return configured;
  }
  return fallbackMs;
}

export interface AutoSyncController {
  schedule: () => void;
  cancel: () => void;
  resume: () => void;
  isPending: () => boolean;
  isPausedOnConflict: () => boolean;
}

export interface AutoSyncOptions {
  getSession: () => AuthSessionWire | null;
  syncFn: () => Promise<DriveSyncResponse>;
  onSyncStart?: () => void;
  onSyncSuccess?: (res: DriveSyncResponse) => void;
  onSyncError?: (error: unknown) => void;
  defaultDebounceMs?: number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

/**
 * Configurable debounced background auto-sync controller (US-5).
 * Coalesces rapid profile/progress milestones into a single non-blocking sync,
 * respects `drive.syncDebounceMs ?? 5000`, never throws/blocks local saves on
 * error or offline state, pauses background merges on 409/SNAPSHOT_CORRUPT
 * conflicts until explicitly resumed, and supports cancellation (used on workspace reset).
 */
export function createDebouncedAutoSync(options: AutoSyncOptions): AutoSyncController {
  const defaultDebounceMs = options.defaultDebounceMs ?? DEFAULT_SYNC_DEBOUNCE_MS;
  const setTimer = options.setTimer ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle) => globalThis.clearTimeout(handle));

  let timerHandle: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let pendingFollowUp = false;
  let pausedOnConflict = false;

  const clearPendingTimer = () => {
    if (timerHandle !== null) {
      clearTimer(timerHandle);
      timerHandle = null;
    }
  };

  const execute = async () => {
    timerHandle = null;
    const session = options.getSession();
    if (pausedOnConflict || !canAutoSync(session)) {
      clearPendingTimer();
      pendingFollowUp = false;
      return;
    }
    if (inFlight) {
      pendingFollowUp = true;
      return;
    }
    inFlight = true;
    pendingFollowUp = false;
    options.onSyncStart?.();
    try {
      const response = await options.syncFn();
      pausedOnConflict = false;
      options.onSyncSuccess?.(response);
    } catch (err) {
      if (isSnapshotCorruptError(err)) {
        pausedOnConflict = true;
        pendingFollowUp = false;
        clearPendingTimer();
      }
      // Non-blocking: offline or server failures must never break local saves.
      options.onSyncError?.(err);
    } finally {
      inFlight = false;
      if (!pausedOnConflict && pendingFollowUp && canAutoSync(options.getSession())) {
        pendingFollowUp = false;
        schedule();
      } else if (pausedOnConflict) {
        pendingFollowUp = false;
      }
    }
  };

  const schedule = () => {
    const session = options.getSession();
    if (pausedOnConflict || !canAutoSync(session)) {
      clearPendingTimer();
      pendingFollowUp = false;
      return;
    }
    clearPendingTimer();
    const delayMs = resolveSyncDebounceMs(session, defaultDebounceMs);
    timerHandle = setTimer(() => {
      void execute();
    }, delayMs);
  };

  const cancel = () => {
    clearPendingTimer();
    pendingFollowUp = false;
  };

  const resume = () => {
    pausedOnConflict = false;
  };

  return {
    schedule,
    cancel,
    resume,
    isPending: () => timerHandle !== null,
    isPausedOnConflict: () => pausedOnConflict,
  };
}
