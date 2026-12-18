import { TIMER_TONE_CLASS, TIMER_TONE_LABEL, formatDuration, timerTone } from '../lib/timer.ts';
import { LockButton } from './LockScreenGate.tsx';
import { ThemeToggle } from './ThemeToggle.tsx';
import { ViewModeToggle } from './ViewModeToggle.tsx';

export type Mode = 'exam' | 'exercise';

interface TopBarProps {
  mode: Mode;
  onModeChange: (mode: Mode) => void;
  visibleModes?: Mode[];
  remainingMs: number;
  cluster: string | null;
  submitted: boolean;
  /** Text, disabled and dot come from the submit-phase rules in `examState`. */
  submitLabel: string;
  submitDisabled: boolean;
  showDoneDot: boolean;
  allDone: boolean;
  onSubmit: () => void;
  /**
   * Present only for a lab-only practice session, which has no submit step:
   * this tears the session down and returns to the start screen.
   */
  onEnd?: () => void;
  /**
   * Server-side session pause for lab-only sessions: detaches the terminal,
   * keeps the kind cluster and workloads running, and returns to Practice.
   */
  onPauseSession?: () => void;
  pausingSession?: boolean;
  /** Client-only pause of the practice clock (lab-only exercise sessions). */
  paused?: boolean;
  onTogglePause?: () => void;
  /** Present when the server admin passphrase lock screen is enabled and unlocked. */
  onLock?: () => void;
  locking?: boolean;
}

/**
 * Exam chrome: wordmark, mode control, the server-synced clock and the single
 * primary action. The clock is the only place a strong colour appears at rest.
 */
export function TopBar({
  mode,
  onModeChange,
  visibleModes = ['exam', 'exercise'],
  remainingMs,
  cluster,
  submitted,
  submitLabel,
  submitDisabled,
  showDoneDot,
  allDone,
  onSubmit,
  onEnd,
  onPauseSession,
  pausingSession = false,
  paused = false,
  onTogglePause,
  onLock,
  locking = false,
}: TopBarProps) {
  const tone = timerTone(remainingMs);

  return (
    <header className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-ink-line bg-ink px-2.5 py-1.5 sm:gap-x-3 sm:px-4">
      <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
        <span aria-hidden className="grid h-6 w-6 shrink-0 place-items-center rounded bg-green text-[11px] font-bold text-ink">
          K8s
        </span>
        <span className="truncate font-mono text-[11px] font-semibold tracking-[0.12em] text-inv sm:text-[12px] sm:tracking-[0.16em]">
          CKA SIMULATOR
        </span>
      </div>

      <ModeControl mode={mode} onChange={onModeChange} visibleModes={visibleModes} />

      <div className="ml-auto flex flex-wrap items-center gap-1.5 sm:gap-2.5">
        {cluster ? (
          <span className="hidden font-mono text-[11px] text-inv-muted md:inline" title="Disposable kind cluster">
            {cluster}
          </span>
        ) : null}

        {onPauseSession ? (
          <button
            type="button"
            onClick={onPauseSession}
            disabled={pausingSession}
            data-testid="pause-session-button"
            title="Pause session (keep cluster & workloads alive) and return to Practice"
            className="flex h-8 items-center rounded-md border border-green/40 bg-green/10 px-2 text-[12px] font-medium text-green transition-colors hover:bg-green/20 disabled:cursor-not-allowed disabled:opacity-50 sm:px-3 sm:text-[12.5px]"
          >
            {pausingSession ? 'Pausing…' : 'Pause & leave'}
          </button>
        ) : null}

        {onEnd ? (
          <button
            type="button"
            onClick={onEnd}
            data-testid="end-session-button"
            title="Tear down the lab cluster and return to the start screen"
            className="flex h-8 items-center rounded-md border border-ink-line px-2 text-[12px] font-medium text-inv-muted transition-colors hover:bg-white/5 hover:text-inv sm:px-3 sm:text-[12.5px]"
          >
            End session
          </button>
        ) : null}

        {onTogglePause ? (
          <button
            type="button"
            onClick={onTogglePause}
            data-testid="pause-button"
            aria-pressed={paused}
            title={paused ? 'Resume the practice clock' : 'Pause the practice clock and blur the screen'}
            className={`flex h-8 items-center gap-1.5 rounded-md border px-2 text-[12px] font-medium transition-colors sm:px-3 sm:text-[12.5px] ${
              paused
                ? 'border-green/40 bg-green/10 text-green hover:bg-green/20'
                : 'border-ink-line text-inv-muted hover:bg-white/5 hover:text-inv'
            }`}
          >
            {paused ? (
              <svg aria-hidden viewBox="0 0 12 12" className="h-3 w-3 fill-current">
                <path d="M3 1.5 L10.5 6 L3 10.5 Z" />
              </svg>
            ) : (
              <svg aria-hidden viewBox="0 0 12 12" className="h-3 w-3 fill-current">
                <rect x="2.5" y="1.5" width="2.6" height="9" rx="0.6" />
                <rect x="6.9" y="1.5" width="2.6" height="9" rx="0.6" />
              </svg>
            )}
            {paused ? 'Resume' : 'Pause'}
          </button>
        ) : null}

        <div className="flex items-center gap-1.5 sm:gap-2" title={TIMER_TONE_LABEL[tone]}>
          <span className="hidden text-[11px] uppercase tracking-[0.14em] text-inv-muted sm:inline">
            {submitted ? 'Finished' : 'Time left'}
          </span>
          <span
            className={`font-mono text-[14px] font-semibold tabular-nums sm:text-[15px] ${submitted ? 'text-inv-muted' : TIMER_TONE_CLASS[tone]}`}
            aria-label={`Time remaining ${formatDuration(remainingMs)}`}
          >
            {formatDuration(remainingMs)}
          </span>
        </div>

        <ViewModeToggle compact />

        <ThemeToggle compact />

        {onLock ? <LockButton onLock={onLock} locking={locking} /> : null}

        {submitLabel !== '' ? (
          <button
            type="button"
            onClick={onSubmit}
            disabled={submitDisabled}
            title={allDone ? 'All questions are marked done' : 'Submitted straight away once every question is marked done'}
            className={`flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[12px] font-semibold text-white transition-colors disabled:cursor-not-allowed sm:px-3.5 sm:text-[12.5px] ${
              submitLabel === 'Confirm submit?' ? 'bg-critical hover:bg-critical/90' : 'bg-green hover:bg-green-2'
            } disabled:bg-ink-3 disabled:text-inv-muted`}
          >
            {showDoneDot ? <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-white" /> : null}
            {submitLabel}
          </button>
        ) : null}
      </div>
    </header>
  );
}

function ModeControl({
  mode,
  onChange,
  visibleModes,
}: {
  mode: Mode;
  onChange: (mode: Mode) => void;
  visibleModes: Mode[];
}) {
  const allOptions: { id: Mode; label: string }[] = [
    { id: 'exam', label: 'Exam' },
    { id: 'exercise', label: 'Exercise' },
  ];
  const options = allOptions.filter((o) => visibleModes.includes(o.id));
  if (options.length === 0) return null;
  const activeIndex = Math.max(0, options.findIndex((o) => o.id === mode));

  return (
    <div
      role="tablist"
      aria-label="Practice mode"
      className={`relative items-center gap-0.5 rounded-md bg-ink-2 p-0.5 ${
        options.length > 1 ? 'flex sm:ml-2' : 'ml-2 hidden sm:flex'
      }`}
    >
      {/* Sliding indicator — one button-width step per mode, transform avoids layout jumps */}
      <span
        aria-hidden
        className="absolute bottom-0.5 top-0.5 rounded bg-panel transition-transform duration-200 ease-out"
        style={{
          width: `calc((100% - 4px) / ${options.length})`,
          transform: `translateX(${activeIndex * 100}%)`,
        }}
      />
      {options.map((option) => {
        const active = option.id === mode;
        return (
          <button
            key={option.id}
            role="tab"
            aria-selected={active}
            type="button"
            onClick={() => onChange(option.id)}
            style={{ width: `${100 / options.length}%` }}
            className="relative z-[1] rounded px-2.5 py-1 text-center text-[12px] font-medium transition-colors"
          >
            <span className={active ? 'text-fg' : 'text-inv-muted hover:text-inv'}>{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}
