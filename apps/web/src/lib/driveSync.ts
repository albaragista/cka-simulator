import { ApiRequestError } from './api.ts';
import type {
  AuthSessionWire,
  DriveSyncResponse,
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
  return Boolean(
    session?.authenticated &&
      session.drive.scopeGranted &&
      session.drive.enabled &&
      session.drive.autoSync,
  );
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
  isPending: () => boolean;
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
 * error or offline state, and supports cancellation (used on workspace reset).
 */
export function createDebouncedAutoSync(options: AutoSyncOptions): AutoSyncController {
  const defaultDebounceMs = options.defaultDebounceMs ?? DEFAULT_SYNC_DEBOUNCE_MS;
  const setTimer = options.setTimer ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle) => globalThis.clearTimeout(handle));

  let timerHandle: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let pendingFollowUp = false;

  const clearPendingTimer = () => {
    if (timerHandle !== null) {
      clearTimer(timerHandle);
      timerHandle = null;
    }
  };

  const execute = async () => {
    timerHandle = null;
    const session = options.getSession();
    if (!canAutoSync(session)) {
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
      options.onSyncSuccess?.(response);
    } catch (err) {
      // Non-blocking: offline or server failures must never break local saves.
      options.onSyncError?.(err);
    } finally {
      inFlight = false;
      if (pendingFollowUp && canAutoSync(options.getSession())) {
        pendingFollowUp = false;
        schedule();
      }
    }
  };

  const schedule = () => {
    const session = options.getSession();
    if (!canAutoSync(session)) {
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

  return {
    schedule,
    cancel,
    isPending: () => timerHandle !== null,
  };
}
