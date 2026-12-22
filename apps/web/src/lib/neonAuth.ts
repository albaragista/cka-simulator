import { formatAuthErrorReason, type LocationLike } from './driveSync.ts';
import type { AuthSessionWire } from './types.ts';

export type NeonAuthMode = 'signin' | 'signup';

export type AuthCallbackViewState =
  | { kind: 'idle' }
  | { kind: 'processing'; mode: NeonAuthMode; message: string }
  | { kind: 'signed_in'; message: string }
  | { kind: 'signed_up'; message: string; pendingApproval: boolean }
  | { kind: 'pending_approval'; message: string; reason: string | null }
  | { kind: 'drive_connected'; message: string }
  | { kind: 'banned'; message: string; reason: string | null }
  | { kind: 'error'; reason?: string; message: string; retryable: boolean };

export interface ParsedNeonAuthCallback {
  provider: 'google' | 'neon';
  status: 'ok' | 'signup_ok' | 'pending_approval' | 'drive_connected' | 'processing' | 'error';
  mode: NeonAuthMode;
  reason?: string;
  /** Transient Neon Auth JWT extracted solely for immediate POST to `/api/auth/neon/session`. Never store! */
  neonJwt?: string;
}

const SENSITIVE_CALLBACK_PARAMS = [
  'auth',
  'reason',
  'neon_auth',
  'neon_auth_verifier',
  'neon_auth_token',
  'jwt',
  'token',
  'code',
  'state',
  'mode',
] as const;

/**
 * Format user-facing messages for both legacy Google OAuth and Neon Auth
 * callback error reason codes. Never echoes raw tokens or stack traces.
 */
export function formatNeonAuthErrorReason(reason?: string): string {
  if (!reason) return formatAuthErrorReason(undefined);
  switch (reason) {
    case 'account_banned':
    case 'ACCOUNT_BANNED':
      return 'This account has been banned from accessing CKA Simulator. Contact agista.albar1@gmail.com if you believe this is a mistake.';
    case 'pending_approval':
    case 'LAB_ACCESS_PENDING_APPROVAL':
      return 'Your account is signed in, but live lab access is pending owner approval. You can browse the curriculum in read-only mode.';
    case 'email_unverified':
      return 'Your Google email address must be verified before signing in.';
    case 'invalid_token':
    case 'expired_token':
      return 'Your sign-in verification token expired or could not be verified. Please sign in again.';
    case 'neon_auth_unavailable':
      return 'Neon Auth is temporarily unavailable. Please try again in a moment.';
    default:
      return formatAuthErrorReason(reason);
  }
}

function parseMode(raw: string | null): NeonAuthMode {
  return raw === 'signup' ? 'signup' : 'signin';
}

function readParams(search: string): URLSearchParams | null {
  if (!search) return null;
  const trimmed = search.startsWith('?') ? search.slice(1) : search;
  return trimmed ? new URLSearchParams(trimmed) : null;
}

function parseFromParams(params: URLSearchParams): ParsedNeonAuthCallback | null {
  const mode = parseMode(params.get('mode'));
  const neonAuth = params.get('neon_auth');
  const auth = params.get('auth');
  const reason = params.get('reason') ?? undefined;
  const neonJwt = params.get('neon_auth_token') ?? params.get('jwt') ?? undefined;
  const hasVerifier = Boolean(params.get('neon_auth_verifier'));

  if (neonAuth === 'error' || auth === 'error') {
    return {
      provider: neonAuth ? 'neon' : 'google',
      status: 'error',
      mode,
      ...(reason ? { reason } : {}),
    };
  }

  if (auth === 'pending_approval' || neonAuth === 'pending_approval') {
    return {
      provider: neonAuth ? 'neon' : 'google',
      status: 'pending_approval',
      mode,
      ...(reason ? { reason } : {}),
    };
  }

  if (auth === 'signup_ok' || neonAuth === 'signup_ok') {
    return {
      provider: neonAuth ? 'neon' : 'google',
      status: 'signup_ok',
      mode: 'signup',
    };
  }

  if (neonJwt && neonJwt.trim().length > 0) {
    return {
      provider: 'neon',
      status: 'processing',
      mode,
      neonJwt: neonJwt.trim(),
    };
  }

  if (neonAuth === 'processing' || (hasVerifier && !neonAuth && !auth)) {
    return {
      provider: 'neon',
      status: 'processing',
      mode,
    };
  }

  if (neonAuth === 'ok' || auth === 'neon_ok') {
    return {
      provider: 'neon',
      status: mode === 'signup' ? 'signup_ok' : 'ok',
      mode,
    };
  }

  if (auth === 'ok') {
    return { provider: 'google', status: 'ok', mode };
  }

  if (auth === 'drive_connected') {
    return { provider: 'google', status: 'drive_connected', mode: 'signin' };
  }

  return null;
}

/**
 * Parse Neon Auth or Google OAuth callback parameters from `location.search`
 * or query params nested inside `location.hash`.
 */
export function parseNeonAuthCallback(
  location: Pick<LocationLike, 'search' | 'hash'>,
): ParsedNeonAuthCallback | null {
  const searchParams = readParams(location.search);
  if (searchParams) {
    const parsed = parseFromParams(searchParams);
    if (parsed) return parsed;
  }

  const hash = location.hash ?? '';
  const qIndex = hash.indexOf('?');
  if (qIndex !== -1) {
    const hashParams = readParams(hash.slice(qIndex + 1));
    if (hashParams) {
      return parseFromParams(hashParams);
    }
  }

  return null;
}

/**
 * Strip all OAuth / Neon Auth callback query parameters (including transient
 * tokens, codes, and verifiers) while keeping unrelated query params and hash.
 */
export function stripNeonAuthCallbackParams(location: LocationLike): string {
  const pathname = location.pathname || '/';
  const searchParams = new URLSearchParams(
    location.search.startsWith('?') ? location.search.slice(1) : location.search,
  );
  for (const key of SENSITIVE_CALLBACK_PARAMS) {
    searchParams.delete(key);
  }
  const nextSearch = searchParams.toString();

  let nextHash = location.hash ?? '';
  const qIndex = nextHash.indexOf('?');
  if (qIndex !== -1) {
    const hashBase = nextHash.slice(0, qIndex);
    const hashParams = new URLSearchParams(nextHash.slice(qIndex + 1));
    for (const key of SENSITIVE_CALLBACK_PARAMS) {
      hashParams.delete(key);
    }
    const cleanHashQuery = hashParams.toString();
    nextHash = cleanHashQuery ? `${hashBase}?${cleanHashQuery}` : hashBase;
  }

  return `${pathname}${nextSearch ? `?${nextSearch}` : ''}${nextHash}`;
}

/**
 * Consume and immediately strip OAuth / Neon Auth callback parameters from the
 * browser URL so reloads never re-submit tokens or re-trigger stale notices.
 */
export function consumeNeonAuthCallback(
  loc: LocationLike | undefined = typeof window !== 'undefined' ? window.location : undefined,
  replaceState: ((data: unknown, unused: string, url?: string | URL | null) => void) | undefined =
    typeof window !== 'undefined' ? window.history.replaceState.bind(window.history) : undefined,
): ParsedNeonAuthCallback | null {
  if (!loc) return null;
  const parsed = parseNeonAuthCallback(loc);
  if (!parsed) return null;
  const cleaned = stripNeonAuthCallbackParams(loc);
  try {
    replaceState?.(null, '', cleaned);
  } catch {
    // Ignore history API errors in restricted environments.
  }
  return parsed;
}

/**
 * Convert a parsed callback + resolved session into a deterministic UI banner state.
 */
export function resolveAuthCallbackViewState(
  callback: ParsedNeonAuthCallback | null,
  session?: AuthSessionWire | null,
): AuthCallbackViewState {
  if (!callback) return { kind: 'idle' };

  if (callback.status === 'processing') {
    return {
      kind: 'processing',
      mode: callback.mode,
      message:
        callback.mode === 'signup'
          ? 'Completing Google sign-up and verifying your session…'
          : 'Completing Google sign-in and verifying your session…',
    };
  }

  if (callback.status === 'error') {
    const banned = callback.reason === 'account_banned' || callback.reason === 'ACCOUNT_BANNED';
    if (banned) {
      return {
        kind: 'banned',
        reason: callback.reason ?? null,
        message: formatNeonAuthErrorReason(callback.reason),
      };
    }
    return {
      kind: 'error',
      ...(callback.reason ? { reason: callback.reason } : {}),
      message: formatNeonAuthErrorReason(callback.reason),
      retryable:
        callback.reason !== 'not_configured' &&
        callback.reason !== 'not_allowed' &&
        callback.reason !== 'account_banned' &&
        callback.reason !== 'ACCOUNT_BANNED',
    };
  }

  if (callback.status === 'pending_approval') {
    return {
      kind: 'pending_approval',
      reason: session?.labAccessReason ?? callback.reason ?? null,
      message: formatNeonAuthErrorReason('pending_approval'),
    };
  }

  if (callback.status === 'drive_connected') {
    const needsSetup = Boolean(
      session?.authenticated && session.drive.scopeGranted && !session.drive.enabled,
    );
    return {
      kind: 'drive_connected',
      message: needsSetup
        ? 'Google Drive connected. Review your initial sync setup below.'
        : 'Google Drive connected.',
    };
  }

  if (callback.status === 'signup_ok') {
    const pendingApproval = session?.authenticated === true && session.labAccessApproved === false;
    return {
      kind: 'signed_up',
      pendingApproval,
      message: pendingApproval
        ? 'Google account created. Read-only curriculum is available now; live lab access is pending owner approval.'
        : 'Google account created and signed in.',
    };
  }

  const pendingApproval = session?.authenticated === true && session.labAccessApproved === false;
  if (pendingApproval) {
    return {
      kind: 'pending_approval',
      reason: session?.labAccessReason ?? null,
      message: formatNeonAuthErrorReason('pending_approval'),
    };
  }

  return {
    kind: 'signed_in',
    message: 'Signed in with Google.',
  };
}

/**
 * Validate and build a safe HTTPS Neon Auth Google sign-in / sign-up URL.
 * Rejects non-HTTPS origins (except loopback HTTP for local testing), paths
 * escaping the configured base URL, or unsafe schemes like `javascript:`.
 */
export function buildNeonAuthRedirectUrl(params: {
  baseUrl: string | undefined;
  mode: NeonAuthMode;
  callbackUrl: string;
}): string | null {
  const rawBase = params.baseUrl?.trim();
  if (!rawBase) return null;

  let base: URL;
  try {
    base = new URL(rawBase);
  } catch {
    return null;
  }

  const isLoopback =
    base.hostname === 'localhost' || base.hostname === '127.0.0.1' || base.hostname === '[::1]';
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && isLoopback)) {
    return null;
  }
  if (base.username || base.password) return null;

  let callback: URL;
  try {
    callback = new URL(params.callbackUrl);
  } catch {
    return null;
  }
  const callbackLoopback =
    callback.hostname === 'localhost' ||
    callback.hostname === '127.0.0.1' ||
    callback.hostname === '[::1]';
  if (callback.protocol !== 'https:' && !(callback.protocol === 'http:' && callbackLoopback)) {
    return null;
  }

  const target = new URL(base.toString());
  const normalizedPath = target.pathname.replace(/\/+$/, '');
  target.pathname = `${normalizedPath}/sign-in/social`;
  target.searchParams.set('provider', 'google');
  target.searchParams.set('mode', params.mode);
  target.searchParams.set('callbackURL', callback.toString());
  return target.toString();
}
