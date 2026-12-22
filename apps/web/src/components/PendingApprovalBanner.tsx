export interface PendingApprovalBannerProps {
  email?: string | null;
  reason?: string | null;
  checking?: boolean;
  signingOut?: boolean;
  onCheckStatus?: () => void;
  onSignOut?: () => void;
  className?: string;
}

/**
 * Accessible banner shown when a user is authenticated (`cka_session` valid)
 * but `GET /api/auth/session` reports `labAccessApproved === false`.
 * Keeps read-only curriculum accessible while disabling live labs & terminals.
 */
export function PendingApprovalBanner({
  email,
  reason,
  checking = false,
  signingOut = false,
  onCheckStatus,
  onSignOut,
  className = '',
}: PendingApprovalBannerProps) {
  const trimmedReason = reason?.trim() || null;

  return (
    <section
      role="status"
      aria-live="polite"
      data-testid="pending-approval-banner"
      data-approval-status="pending"
      className={`rounded-xl border border-caution/50 bg-caution/12 px-4 py-3.5 text-[13px] text-inv ${className}`.trim()}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center rounded-md border border-caution/60 bg-ink px-2 py-0.5 font-mono text-[10.5px] font-semibold uppercase tracking-[0.08em] text-caution">
              Pending Approval
            </span>
            <h2 className="text-[14px] font-semibold text-inv">
              Lab access pending owner approval
            </h2>
          </div>

          <p className="mt-1.5 text-[12.5px] leading-relaxed text-inv-muted">
            {email ? (
              <>
                Signed in as <span className="font-mono text-inv">{email}</span>.{' '}
              </>
            ) : null}
            You can browse the read-only curriculum, mock exam outlines, study paths, and knowledge notes now. Provisioning live Kubernetes clusters, resuming sessions, and opening terminal sessions remain disabled until an owner approves your account.
          </p>

          {trimmedReason ? (
            <p
              data-testid="pending-approval-reason"
              className="mt-1.5 font-mono text-[11.5px] text-inv-muted"
            >
              Status detail: {trimmedReason}
            </p>
          ) : null}
        </div>

        {(onCheckStatus || onSignOut) ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {onCheckStatus ? (
              <button
                type="button"
                data-testid="pending-approval-refresh"
                disabled={checking || signingOut}
                aria-busy={checking}
                onClick={onCheckStatus}
                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-ink-line bg-ink-2 px-3.5 py-2 text-[12.5px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
              >
                {checking ? 'Checking…' : 'Check status'}
              </button>
            ) : null}
            {onSignOut ? (
              <button
                type="button"
                data-testid="pending-approval-signout"
                disabled={signingOut}
                aria-busy={signingOut}
                onClick={onSignOut}
                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-ink-line bg-ink-3 px-3.5 py-2 text-[12.5px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
              >
                {signingOut ? 'Signing out…' : 'Sign out'}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
