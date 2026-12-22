import type { AuthCallbackViewState } from '../lib/neonAuth.ts';

export interface AuthCallbackBannerProps {
  state: AuthCallbackViewState;
  onDismiss?: () => void;
  onRetry?: () => void;
  className?: string;
}

/**
 * Accessible status/alert banner for Neon Auth & Google OAuth callback states:
 * processing, signed_in, signed_up, pending_approval, drive_connected, banned, error.
 */
export function AuthCallbackBanner({
  state,
  onDismiss,
  onRetry,
  className = '',
}: AuthCallbackBannerProps) {
  if (state.kind === 'idle') return null;

  const isAlert = state.kind === 'error' || state.kind === 'banned';
  const toneClass =
    state.kind === 'error' || state.kind === 'banned'
      ? 'border-critical/40 bg-critical/12 text-critical'
      : state.kind === 'pending_approval' || (state.kind === 'signed_up' && state.pendingApproval)
        ? 'border-caution/50 bg-caution/12 text-caution'
        : state.kind === 'signed_in' || state.kind === 'signed_up'
          ? 'border-green/40 bg-green/12 text-green'
          : 'border-accent/40 bg-accent/12 text-inv';

  const heading =
    state.kind === 'processing'
      ? state.mode === 'signup'
        ? 'Creating account…'
        : 'Signing in…'
      : state.kind === 'pending_approval'
        ? 'Approval pending'
        : state.kind === 'banned'
          ? 'Account banned'
          : state.kind === 'error'
            ? 'Authentication failed'
            : null;

  const detailReason =
    (state.kind === 'pending_approval' || state.kind === 'banned') && state.reason
      ? state.reason
      : null;

  return (
    <div
      role={isAlert ? 'alert' : 'status'}
      aria-live={isAlert ? 'assertive' : 'polite'}
      aria-busy={state.kind === 'processing' ? true : undefined}
      data-testid="auth-callback-banner"
      data-callback-state={state.kind}
      className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-[12.5px] leading-relaxed ${toneClass} ${className}`.trim()}
    >
      <div className="min-w-0 flex-1">
        {heading ? <p className="font-semibold">{heading}</p> : null}
        <p className={heading ? 'mt-0.5 text-inv' : undefined}>{state.message}</p>
        {detailReason ? (
          <p className="mt-1 font-mono text-[11px] text-inv-muted">Reason: {detailReason}</p>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {state.kind === 'error' && state.retryable && onRetry ? (
          <button
            type="button"
            data-testid="auth-callback-retry"
            onClick={onRetry}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-ink-line bg-ink-2 px-3 py-2 text-[12px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            Try again
          </button>
        ) : null}
        {onDismiss && state.kind !== 'processing' ? (
          <button
            type="button"
            data-testid="auth-callback-dismiss"
            onClick={onDismiss}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-ink-line bg-ink-2 px-3 py-2 text-[12px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            Dismiss
          </button>
        ) : null}
      </div>
    </div>
  );
}
