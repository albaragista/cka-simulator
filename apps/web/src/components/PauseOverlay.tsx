import { useEffect, useRef, useState } from 'react';

interface PauseOverlayProps {
  /** Frozen time remaining, pre-formatted `HH:MM:SS` by the caller. */
  remainingLabel: string;
  onResume: () => void;
}

/**
 * Full-area scrim shown while a lab is paused. The underlying screen is blurred
 * (~30%) and dimmed so on-screen work is obscured; a centered card offers
 * Resume (ends the pause) and an Unblur toggle (clears the blur while staying
 * paused — the clock never moves during a peek).
 */
export function PauseOverlay({ remainingLabel, onResume }: PauseOverlayProps) {
  // Peek toggles the blur off while paused. A toggle (not press-and-hold) keeps
  // the unblur readable and hands-free; the clock is untouched either way.
  const [peeking, setPeeking] = useState(false);
  const resumeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    resumeRef.current?.focus();
  }, []);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Practice paused"
      data-testid="pause-overlay"
      className="fixed inset-0 z-50 flex items-center justify-center"
    >
      {/* Blurred, dimmed layer above the lab content. pointer-events-none so
          clicks cannot reach the underlying UI while paused. During a peek the
          blur is dropped (content readable) but the scrim and card remain and
          the clock is untouched. */}
      <div
        aria-hidden
        className={`absolute inset-0 bg-ink/60 ${peeking ? '' : 'backdrop-blur-[3px]'}`}
        style={peeking ? { backdropFilter: 'none' } : undefined}
      />

      <div
        className="relative z-10 w-[min(24rem,90vw)] rounded-xl2 border border-ink-line bg-panel p-6 text-center shadow-lift"
      >
        <p className="text-[11px] uppercase tracking-[0.16em] text-inv-muted">Practice paused</p>
        <h2 className="mt-2 text-lg font-semibold text-fg">Take your time</h2>
        <p className="mt-2 text-[13px] leading-relaxed text-inv-muted">
          The clock is frozen at{' '}
          <span className="font-mono font-semibold text-fg tabular-nums">{remainingLabel}</span>. Your
          work is blurred until you resume.
        </p>

        <div className="mt-6 flex flex-col gap-2">
          <button
            ref={resumeRef}
            type="button"
            onClick={onResume}
            data-testid="resume-button"
            className="flex h-10 items-center justify-center gap-1.5 rounded-md bg-green px-4 text-[13px] font-semibold text-white transition-colors hover:bg-green-2"
          >
            <svg aria-hidden viewBox="0 0 12 12" className="h-3 w-3 fill-current">
              <path d="M3 1.5 L10.5 6 L3 10.5 Z" />
            </svg>
            Resume
          </button>

          <button
            type="button"
            data-testid="peek-button"
            aria-pressed={peeking}
            onClick={() => setPeeking((value) => !value)}
            className="flex h-9 items-center justify-center rounded-md border border-ink-line px-4 text-[12.5px] font-medium text-inv-muted transition-colors hover:bg-white/5 hover:text-inv"
          >
            {peeking ? 'Unblur off (re-blur)' : 'Unblur (peek)'}
          </button>
        </div>
      </div>
    </div>
  );
}
