export interface ReadOnlyPreviewBannerProps {
  onSignIn?: () => void;
  signInHref?: string | null;
  className?: string;
}

/**
 * Banner shown during unauthenticated read-only curriculum preview.
 * Explains clearly that only public zero-DB curriculum metadata is loaded and
 * personal progress, Drive sync, and live lab terminals require sign-in.
 */
export function ReadOnlyPreviewBanner({
  onSignIn,
  signInHref,
  className = '',
}: ReadOnlyPreviewBannerProps) {
  return (
    <section
      role="status"
      aria-live="polite"
      data-testid="readonly-preview-banner"
      className={`rounded-xl border border-accent/40 bg-accent/10 px-4 py-3 text-[13px] text-inv ${className}`.trim()}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center rounded-md border border-accent/50 bg-ink px-2 py-0.5 font-mono text-[10.5px] font-semibold uppercase tracking-[0.08em] text-accent">
              Read-Only Preview
            </span>
            <span className="font-semibold text-inv">
              Curriculum preview mode
            </span>
          </div>
          <p className="mt-1 text-[12.5px] leading-relaxed text-inv-muted">
            Browsing public labs, mock exam outlines, study paths, and CKA notes without signing in. Progress tracking, Google Drive sync, live lab clusters, and terminal sessions require an approved signed-in account.
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {signInHref ? (
            <a
              href={signInHref}
              data-testid="readonly-preview-signin"
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md bg-green px-4 py-2 text-[12.5px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-green"
            >
              Sign in with Google
            </a>
          ) : onSignIn ? (
            <button
              type="button"
              data-testid="readonly-preview-signin"
              onClick={onSignIn}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md bg-green px-4 py-2 text-[12.5px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-green"
            >
              Sign in with Google
            </button>
          ) : null}
        </div>
      </div>
    </section>
  );
}
