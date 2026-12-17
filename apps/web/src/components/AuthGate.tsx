import { ApiRequestError, buildGoogleAuthStartUrl, runtimeEnvironment, type RuntimeEnv, type WebRuntime } from '../lib/api.ts';
import type { AuthSessionWire } from '../lib/types.ts';
import type { AuthNoticeBanner } from './GoogleDriveSyncCard.tsx';
import { LockButton } from './LockScreenGate.tsx';

export interface AuthGateProps {
  authSession: AuthSessionWire | null;
  authLoading: boolean;
  authNotice?: AuthNoticeBanner | null;
  authSessionError?: string | null;
  onDismissAuthNotice?: () => void;
  onLock?: () => void;
  locking?: boolean;
  returnTo?: string;
  /** Optional origin/env overrides for SSR and unit tests. */
  currentOrigin?: string;
  env?: RuntimeEnv;
}

export function isUnauthorizedApiError(cause: unknown): boolean {
  return cause instanceof ApiRequestError && cause.status === 401;
}

export function shouldRequireInitialAuthGate(currentOrigin?: string, env?: RuntimeEnv): boolean {
  try {
    return runtimeEnvironment(currentOrigin, env) === 'production';
  } catch {
    return false;
  }
}

export function shouldShowAuthGate(params: {
  authRequired: boolean;
  authSession: AuthSessionWire | null;
}): boolean {
  if (!params.authRequired) return false;
  if (params.authSession?.authenticated) return false;
  return true;
}

export function formatBootstrapError(cause: unknown, environment?: WebRuntime): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  let resolvedEnv = environment;
  if (!resolvedEnv) {
    try {
      resolvedEnv = runtimeEnvironment();
    } catch {
      resolvedEnv = undefined;
    }
  }
  if (resolvedEnv === 'local') {
    return `Could not reach the backend. Is it running on 127.0.0.1:5174? (${message})`;
  }
  return `Could not reach the backend (${message})`;
}

export function AuthGate({
  authSession,
  authLoading,
  authNotice,
  authSessionError,
  onDismissAuthNotice,
  onLock,
  locking = false,
  returnTo = '/',
  currentOrigin,
  env,
}: AuthGateProps) {
  let signInHref: string | null = null;
  let originConfigError: string | null = null;
  try {
    signInHref = buildGoogleAuthStartUrl('profile', returnTo, currentOrigin, env);
  } catch (err) {
    originConfigError = err instanceof Error ? err.message : 'Unable to determine sign-in URL.';
  }

  const oauthUnconfigured = !authLoading && authSession?.configured === false;
  const displayError = authNotice?.tone === 'error'
    ? authNotice.message
    : authSessionError ?? originConfigError;

  return (
    <main
      data-testid="auth-sign-in-gate"
      className="flex min-h-full items-center justify-center bg-ink px-4 py-12 text-inv"
    >
      <div className="w-full max-w-md rounded-2xl border border-ink-line bg-ink-2 p-7 shadow-lift">
        <div className="flex items-center gap-2.5">
          <span
            aria-hidden
            className="grid h-7 w-7 place-items-center rounded-md bg-green text-[12px] font-bold text-ink"
          >
            K8s
          </span>
          <span className="font-mono text-[11px] font-semibold tracking-[0.16em] text-inv">
            CKA SIMULATOR
          </span>
          {onLock ? <LockButton onLock={onLock} locking={locking} className="ml-auto" /> : null}
        </div>

        <h1 className="mt-5 text-[22px] font-semibold tracking-tight text-inv">
          Sign in to continue
        </h1>
        <p className="mt-2 text-[13px] leading-relaxed text-inv-muted">
          This CKA Simulator environment requires Google sign-in with an allowlisted account before loading labs, mock exams, or terminal sessions.
        </p>

        {displayError ? (
          <div
            role="alert"
            data-testid="auth-gate-error"
            className="mt-4 flex items-start justify-between gap-3 rounded-lg border border-critical/40 bg-critical/12 px-3.5 py-2.5 text-[12px] text-critical"
          >
            <span>{displayError}</span>
            {authNotice && onDismissAuthNotice ? (
              <button
                type="button"
                onClick={onDismissAuthNotice}
                className="shrink-0 font-mono text-[11px] underline hover:opacity-80"
              >
                Dismiss
              </button>
            ) : null}
          </div>
        ) : authNotice ? (
          <div
            role="status"
            data-testid="auth-gate-notice"
            className="mt-4 rounded-lg border border-accent/40 bg-accent/12 px-3.5 py-2.5 text-[12px] text-inv"
          >
            {authNotice.message}
          </div>
        ) : null}

        <div className="mt-6">
          {authLoading && !authSession ? (
            <div
              data-testid="auth-gate-loading"
              className="rounded-lg border border-ink-line bg-ink px-4 py-3 text-center font-mono text-[12px] text-inv-muted"
            >
              Checking session…
            </div>
          ) : oauthUnconfigured ? (
            <div
              data-testid="auth-gate-unconfigured"
              className="rounded-lg border border-ink-line bg-ink px-4 py-3 text-[12px] text-inv-muted"
            >
              Google OAuth is not configured on this server. Contact the deployment administrator to finish configuring Google sign-in.
            </div>
          ) : signInHref ? (
            <a
              href={signInHref}
              data-testid="auth-gate-google-signin"
              className="flex w-full items-center justify-center gap-2.5 rounded-lg bg-green px-4 py-2.5 text-[14px] font-semibold text-ink transition-opacity hover:opacity-90"
            >
              Sign in with Google
            </a>
          ) : null}
        </div>
      </div>
    </main>
  );
}
