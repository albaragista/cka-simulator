import { useEffect, useState, type FormEvent } from 'react';
import {
  canSubmitLockscreenPassphrase,
  executePassphraseSubmit,
  formatLockscreenCountdown,
  formatRateLimitMessage,
  getPassphraseInputAttributes,
  getPassphraseToggleAttributes,
  registerPassphraseVisibilityRemask,
  togglePassphraseVisibility,
} from '../lib/lockscreen.ts';

export interface LockScreenGateProps {
  /** Boot/retry status check failure message (fail-closed mode). */
  statusError?: string | null;
  /** Error message returned by unlock/lock/re-lock transitions. */
  errorMessage?: string | null;
  /** Remaining 429 rate-limit cooldown in whole seconds. */
  cooldownSeconds?: number;
  /** True while an unlock submission is in flight. */
  submitting?: boolean;
  /** True while a status check retry is in flight. */
  checkingStatus?: boolean;
  /** Initial visibility state for the passphrase input (defaults to false / masked). */
  initialShowPassphrase?: boolean;
  /** Called with the submitted passphrase; receives a callback to clear local input state immediately. */
  onUnlock: (passphrase: string, onPassphraseCleared?: () => void) => Promise<boolean> | boolean;
  /** Called when the user clicks "Retry status check" after a fail-closed status error. */
  onRetryStatus?: () => void;
}

export function LockScreenGate({
  statusError = null,
  errorMessage = null,
  cooldownSeconds = 0,
  submitting = false,
  checkingStatus = false,
  initialShowPassphrase = false,
  onUnlock,
  onRetryStatus,
}: LockScreenGateProps) {
  const [passphrase, setPassphrase] = useState('');
  const [showPassphrase, setShowPassphrase] = useState(initialShowPassphrase);

  const activeError =
    cooldownSeconds > 0
      ? formatRateLimitMessage(cooldownSeconds)
      : errorMessage ?? statusError ?? null;

  const submitAllowed = canSubmitLockscreenPassphrase({ submitting, cooldownSeconds }, passphrase);
  const passphraseInputAttrs = getPassphraseInputAttributes(showPassphrase);
  const passphraseToggleAttrs = getPassphraseToggleAttributes(showPassphrase);

  useEffect(() => {
    if (!showPassphrase || typeof document === 'undefined') return;
    return registerPassphraseVisibilityRemask(document, () => {
      setShowPassphrase(false);
    });
  }, [showPassphrase]);

  const clearPassphraseState = () => {
    setPassphrase('');
    setShowPassphrase(false);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!submitAllowed) return;
    const submittedValue = passphrase;
    // Synchronously re-mask before awaiting unlock so plaintext is never exposed while in-flight.
    await executePassphraseSubmit(submittedValue, submitAllowed, {
      onRemaskBeforeSubmit: () => setShowPassphrase(false),
      onClearPassphrase: clearPassphraseState,
      onUnlock,
    });
  };

  return (
    <main
      data-testid="lockscreen-gate"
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
        </div>

        <h1 className="mt-5 text-[22px] font-semibold tracking-tight text-inv">
          Admin passphrase required
        </h1>
        <p className="mt-2 text-[13px] leading-relaxed text-inv-muted">
          This environment is locked. Enter the administrator passphrase to unlock access to labs, mock exams, and cluster terminals.
        </p>

        {activeError ? (
          <div
            id="lockscreen-error"
            data-testid="lockscreen-error-alert"
            role="alert"
            aria-live="assertive"
            className="mt-4 rounded-lg border border-critical/40 bg-critical/12 px-3.5 py-2.5 text-[12px] leading-relaxed text-critical"
          >
            {activeError}
          </div>
        ) : null}

        {statusError && onRetryStatus ? (
          <div className="mt-4">
            <button
              type="button"
              data-testid="lockscreen-retry-status-button"
              onClick={onRetryStatus}
              disabled={checkingStatus || submitting}
              aria-busy={checkingStatus}
              className="flex min-h-[44px] min-w-[44px] w-full items-center justify-center rounded-lg border border-ink-line bg-ink px-4 py-2.5 text-[13px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-50"
            >
              {checkingStatus ? 'Checking status…' : 'Retry status check'}
            </button>
          </div>
        ) : null}

        <form onSubmit={(event) => void handleSubmit(event)} noValidate className="mt-6 space-y-4">
          <div>
            <label
              htmlFor="lockscreen-passphrase"
              className="block text-[12.5px] font-medium text-inv"
            >
              Administrator passphrase
            </label>
            <div className="relative mt-1.5">
              <input
                id="lockscreen-passphrase"
                data-testid="lockscreen-passphrase-input"
                name="passphrase"
                {...passphraseInputAttrs}
                required
                value={passphrase}
                onChange={(event) => setPassphrase(event.target.value)}
                disabled={submitting}
                aria-invalid={Boolean(activeError)}
                aria-describedby={activeError ? 'lockscreen-error' : undefined}
                placeholder="Enter passphrase"
                className="block min-h-[52px] w-full rounded-lg border border-ink-line bg-ink py-3 pl-3.5 pr-24 text-base sm:text-base text-inv placeholder:text-inv-muted/70 focus:border-green focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-60"
              />
              <button
                type="button"
                data-testid="lockscreen-passphrase-toggle"
                aria-controls="lockscreen-passphrase"
                aria-pressed={passphraseToggleAttrs.ariaPressed}
                aria-label={passphraseToggleAttrs.ariaLabel}
                disabled={submitting}
                onPointerDown={(event) => event.preventDefault()}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setShowPassphrase((current) => togglePassphraseVisibility(current))}
                className="absolute right-1 top-1/2 inline-flex min-h-[44px] min-w-[44px] -translate-y-1/2 items-center justify-center gap-1.5 rounded-md px-2.5 text-[12.5px] font-medium text-inv-muted transition-colors hover:bg-surface-hover hover:text-inv focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-50"
              >
                {showPassphrase ? (
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={1.8}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="h-4 w-4 shrink-0"
                  >
                    <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49" />
                    <path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" />
                    <path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" />
                    <path d="m2 2 20 20" />
                  </svg>
                ) : (
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={1.8}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="h-4 w-4 shrink-0"
                  >
                    <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                )}
                <span>{passphraseToggleAttrs.label}</span>
              </button>
            </div>
          </div>

          <button
            type="submit"
            data-testid="lockscreen-submit-button"
            disabled={!submitAllowed}
            aria-busy={submitting}
            className="flex min-h-[44px] min-w-[44px] w-full items-center justify-center gap-2 rounded-lg bg-green px-4 py-2.5 text-[14px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-50"
          >
            {submitting
              ? 'Unlocking…'
              : cooldownSeconds > 0
                ? `Try again in ${formatLockscreenCountdown(cooldownSeconds)}`
                : 'Unlock'}
          </button>
        </form>
      </div>
    </main>
  );
}

export interface LockButtonProps {
  onLock: () => void;
  locking?: boolean;
  className?: string;
}

export function LockButton({ onLock, locking = false, className = '' }: LockButtonProps) {
  return (
    <button
      type="button"
      data-testid="lockscreen-lock-button"
      onClick={onLock}
      disabled={locking}
      aria-busy={locking}
      title="Lock this environment and require the admin passphrase"
      className={`inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-md border border-ink-line px-2.5 py-2 text-[12.5px] font-medium text-inv-muted transition-colors hover:bg-surface-hover hover:text-inv focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-50 ${className}`.trim()}
    >
      <svg
        aria-hidden
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.8}
        strokeLinecap="round"
        strokeLinejoin="round"
        className="h-3.5 w-3.5 shrink-0"
      >
        <rect x="4" y="11" width="16" height="10" rx="2" />
        <path d="M8 11V7a4 4 0 0 1 8 0v4" />
      </svg>
      <span>{locking ? 'Locking…' : 'Lock'}</span>
    </button>
  );
}
