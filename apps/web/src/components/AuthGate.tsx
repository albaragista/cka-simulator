import { useState } from 'react';

import {
  ApiRequestError,
  buildGoogleAuthStartUrl,
  bypassPreviewGoogleAuth,
  runtimeEnvironment,
  type RuntimeEnv,
  type WebRuntime,
} from '../lib/api.ts';
import { buildNeonAuthRedirectUrl, type AuthCallbackViewState } from '../lib/neonAuth.ts';
import type { AuthSessionWire } from '../lib/types.ts';
import { AuthCallbackBanner } from './AuthCallbackBanner.tsx';
import { BrandLogo } from './BrandLogo.tsx';
import type { AuthNoticeBanner } from './GoogleDriveSyncCard.tsx';
import { LegalFooter } from './LegalFooter.tsx';
import { LockButton } from './LockScreenGate.tsx';

export interface AuthGateProps {
  authSession: AuthSessionWire | null;
  authLoading: boolean;
  authNotice?: AuthNoticeBanner | null;
  authSessionError?: string | null;
  callbackState?: AuthCallbackViewState | null;
  onDismissCallback?: () => void;
  onRetryCallback?: () => void;
  onDismissAuthNotice?: () => void;
  onPreviewBypass?: () => Promise<void> | void;
  previewBypassing?: boolean;
  onEnterPreview?: () => void;
  onAuthSessionChange?: (next: AuthSessionWire) => void;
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
    const runtime = runtimeEnvironment(currentOrigin, env);
    return runtime === 'production' || runtime === 'preview';
  } catch {
    return false;
  }
}

/**
 * Strict dual-gated Preview Bypass check (PBG-EDGE-05):
 * renders strictly when the frontend origin resolves to `'preview'` AND the
 * server explicitly advertises `authSession?.previewBypassAvailable === true`.
 * Always returns `false` in `'production'`, `'local'`, or invalid origins.
 */
export function canShowPreviewAuthBypass(params: {
  authSession: AuthSessionWire | null;
  currentOrigin?: string;
  env?: RuntimeEnv;
}): boolean {
  if (params.authSession?.previewBypassAvailable !== true) {
    return false;
  }
  try {
    return runtimeEnvironment(params.currentOrigin, params.env) === 'preview';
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
  callbackState = null,
  onDismissCallback,
  onRetryCallback,
  onDismissAuthNotice,
  onPreviewBypass,
  previewBypassing,
  onEnterPreview,
  onAuthSessionChange,
  onLock,
  locking = false,
  returnTo = '/',
  currentOrigin,
  env,
}: AuthGateProps) {
  const [internalBypassing, setInternalBypassing] = useState(false);
  const [bypassError, setBypassError] = useState<string | null>(null);

  let signInHref: string | null = null;
  let originConfigError: string | null = null;
  try {
    signInHref = buildGoogleAuthStartUrl('profile', returnTo, currentOrigin, env);
  } catch (err) {
    originConfigError = err instanceof Error ? err.message : 'Unable to determine sign-in URL.';
  }

  const effectiveOrigin =
    currentOrigin ?? (typeof window !== 'undefined' ? window.location.origin : undefined);
  const neonBaseUrl =
    env?.VITE_NEON_AUTH_URL ??
    (typeof import.meta !== 'undefined'
      ? (import.meta as ImportMeta & { env?: RuntimeEnv }).env?.VITE_NEON_AUTH_URL
      : undefined);

  const useNeonAuth = Boolean(authSession?.neonAuthConfigured && neonBaseUrl && effectiveOrigin);
  const neonSignInHref = useNeonAuth && effectiveOrigin
    ? buildNeonAuthRedirectUrl({
        baseUrl: neonBaseUrl,
        mode: 'signin',
        callbackUrl: `${effectiveOrigin}/?neon_auth=ok&mode=signin`,
      })
    : null;
  const neonSignUpHref = useNeonAuth && effectiveOrigin
    ? buildNeonAuthRedirectUrl({
        baseUrl: neonBaseUrl,
        mode: 'signup',
        callbackUrl: `${effectiveOrigin}/?neon_auth=signup_ok&mode=signup`,
      })
    : null;

  const activeSignInHref = neonSignInHref ?? signInHref;
  const showCallbackBanner = Boolean(callbackState && callbackState.kind !== 'idle');

  const bypassing = previewBypassing ?? internalBypassing;
  const showPreviewBypass = canShowPreviewAuthBypass({ authSession, currentOrigin, env });
  const oauthUnconfigured =
    !authLoading &&
    authSession?.configured === false &&
    authSession?.neonAuthConfigured !== true;
  const displayError =
    bypassError ??
    (authNotice?.tone === 'error'
      ? authNotice.message
      : authSessionError ?? originConfigError);

  const handlePreviewBypassClick = async () => {
    if (bypassing || !showPreviewBypass) return;
    setBypassError(null);
    if (onPreviewBypass) {
      setInternalBypassing(true);
      try {
        await onPreviewBypass();
      } catch (cause) {
        setBypassError(
          cause instanceof Error && cause.message.trim().length > 0
            ? cause.message
            : 'Could not enter Preview Mode. Please try again.',
        );
      } finally {
        setInternalBypassing(false);
      }
      return;
    }

    setInternalBypassing(true);
    try {
      const nextSession = await bypassPreviewGoogleAuth(currentOrigin, env);
      onAuthSessionChange?.(nextSession);
    } catch (cause) {
      setBypassError(
        cause instanceof Error && cause.message.trim().length > 0
          ? cause.message
          : 'Could not enter Preview Mode. Please try again.',
      );
    } finally {
      setInternalBypassing(false);
    }
  };

  return (
    <main
      data-testid="auth-sign-in-gate"
      className="flex min-h-full items-center justify-center bg-ink px-4 py-12 text-inv"
    >
      <div className="w-full max-w-md rounded-2xl border border-ink-line bg-ink-2 p-7 shadow-lift">
        <div className="flex items-center gap-2.5">
          <BrandLogo size="md" variant="full" />
          {onLock ? <LockButton onLock={onLock} locking={locking} className="ml-auto" /> : null}
        </div>

        <h1 className="mt-5 text-[22px] font-semibold tracking-tight text-inv sm:text-[28px]">
          Hands-on CKA practice, in your browser
        </h1>
        <p className="mt-2 text-[13px] leading-relaxed text-inv-muted">
          CKA Simulator is a focused study environment for Certified Kubernetes Administrator preparation. Explore the curriculum, review exam-focused notes, and sign in when you are ready to track progress and launch live practice labs.
        </p>

        <div className="mt-5 grid gap-2 text-[12px] text-inv-muted sm:grid-cols-3">
          <div className="rounded-lg border border-ink-line bg-ink px-3 py-2.5">
            <p className="font-semibold text-inv">Learn the domains</p>
            <p className="mt-1 leading-relaxed">Structured CKA topics and practical notes.</p>
          </div>
          <div className="rounded-lg border border-ink-line bg-ink px-3 py-2.5">
            <p className="font-semibold text-inv">Practice the tasks</p>
            <p className="mt-1 leading-relaxed">Exam-style exercises with guided preparation.</p>
          </div>
          <div className="rounded-lg border border-ink-line bg-ink px-3 py-2.5">
            <p className="font-semibold text-inv">Track your progress</p>
            <p className="mt-1 leading-relaxed">Personal history and live terminals after sign-in.</p>
          </div>
        </div>

        {showCallbackBanner && callbackState ? (
          <AuthCallbackBanner
            state={callbackState}
            onDismiss={onDismissCallback}
            onRetry={onRetryCallback}
            className="mt-4"
          />
        ) : displayError ? (
          <div
            role="alert"
            data-testid="auth-gate-error"
            className="mt-4 flex items-center justify-between gap-3 rounded-lg border border-critical/40 bg-critical/12 px-3.5 py-2.5 text-[12px] text-critical"
          >
            <span>{displayError}</span>
            {authNotice && onDismissAuthNotice && !bypassError ? (
              <button
                type="button"
                data-testid="auth-gate-error-dismiss"
                onClick={onDismissAuthNotice}
                className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-md border border-critical/50 bg-ink-2 px-3 py-2 text-[12px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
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

        <div className="mt-6 space-y-3">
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
          ) : activeSignInHref ? (
            <>
              <a
                href={activeSignInHref}
                data-testid="auth-gate-google-signin"
                className="flex min-h-[44px] min-w-[44px] w-full items-center justify-center gap-2.5 rounded-lg bg-green px-4 py-2.5 text-[14px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-green"
              >
                Sign in with Google
              </a>
              {neonSignUpHref ? (
                <a
                  href={neonSignUpHref}
                  data-testid="auth-gate-google-signup"
                  className="flex min-h-[44px] min-w-[44px] w-full items-center justify-center gap-2.5 rounded-lg border border-ink-line bg-ink-3 px-4 py-2.5 text-[14px] font-semibold text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                >
                  Sign up with Google
                </a>
              ) : (
                <a
                  href={activeSignInHref}
                  data-testid="auth-gate-google-signup"
                  className="flex min-h-[44px] min-w-[44px] w-full items-center justify-center gap-2.5 rounded-lg border border-ink-line bg-ink-3 px-4 py-2.5 text-[14px] font-semibold text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                >
                  Create an account with Google
                </a>
              )}
            </>
          ) : null}

          {onEnterPreview ? (
            <button
              type="button"
              data-testid="auth-gate-preview-curriculum"
              onClick={onEnterPreview}
              className="flex min-h-[44px] min-w-[44px] w-full items-center justify-center gap-2 rounded-lg border border-ink-line bg-ink px-4 py-2.5 text-[13px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              Browse curriculum (read-only)
            </button>
          ) : null}

          {showPreviewBypass ? (
            <div className="border-t border-ink-line pt-3">
              <button
                type="button"
                data-testid="auth-gate-preview-bypass"
                disabled={bypassing}
                aria-busy={bypassing}
                onClick={() => void handlePreviewBypassClick()}
                className="flex min-h-[44px] min-w-[44px] w-full items-center justify-center gap-2 rounded-lg border border-accent bg-ink-3 px-4 py-2.5 text-[14px] font-semibold text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-60"
              >
                {bypassing ? 'Entering Preview Mode…' : 'Bypass Google Sign-In (Preview Mode)'}
              </button>
              <p className="mt-2 text-[12px] leading-relaxed text-inv-muted">
                Ephemeral preview URLs cannot use Google OAuth redirect URIs. Preview Mode starts an isolated temporary learner session without Google Drive sync.
              </p>
            </div>
          ) : null}
        </div>

        <LegalFooter compact />
      </div>
    </main>
  );
}
