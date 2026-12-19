import { useEffect, useRef, useState } from 'react';

import { getPrep } from '../lib/api.ts';
import { LockButton } from '../components/LockScreenGate.tsx';
import { scaledPrepPercent, scaledStepPercent } from '../lib/prepProgress.ts';
import type { ExamPrepWire, MockExamDetail, PrepStepStatus, SessionView } from '../lib/types.ts';

interface PrepScreenProps {
  session: SessionView;
  exam: MockExamDetail | null;
  prep: ExamPrepWire | null;
  /** Called on every successful poll so the caller can store the newest progress. */
  onRefresh: (prep: ExamPrepWire) => void;
  /** User pressed Enter exam; the caller refetches the session and swaps to the exam screen. */
  onEnter: () => void;
  /** User pressed Back to home (e.g., if prep fails or session is lost). */
  onBack: () => void;
  /** Present when the server admin passphrase lock screen is enabled and unlocked. */
  onLock?: () => void;
  locking?: boolean;
}

const BADGE_TONE: Record<PrepStepStatus, string> = {
  pending: 'text-inv-muted',
  running: 'text-caution',
  ok: 'text-green',
  failed: 'text-critical',
};

/**
 * Shown after a mock exam is picked while the backend seeds the per-question
 * broken environments. The 120-minute clock does not start until this finishes.
 *
 * Compact layout with overall scaled percentage, live active question summary,
 * and an itemized list showing per-question scaled percentages & progress bars.
 */
export function PrepScreen({ session, exam, prep, onRefresh, onEnter, onBack, onLock, locking = false }: PrepScreenProps) {
  const [pollError, setPollError] = useState<string | null>(null);
  const [open, setOpen] = useState(true);
  const [runningElapsedMs, setRunningElapsedMs] = useState(0);

  const steps = prep?.steps ?? [];
  const runningQuestionNumber = steps.find((step) => step.status === 'running')?.questionNumber ?? null;
  const runningStartRef = useRef<number>(Date.now());

  useEffect(() => {
    if (runningQuestionNumber === null || prep?.status === 'done') {
      setRunningElapsedMs(0);
      return;
    }
    runningStartRef.current = Date.now();
    setRunningElapsedMs(0);
    const interval = setInterval(() => {
      setRunningElapsedMs(Math.max(0, Date.now() - runningStartRef.current));
    }, 250);
    return () => clearInterval(interval);
  }, [runningQuestionNumber, prep?.status]);

  useEffect(() => {
    if (prep?.status === 'done') return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const tick = async () => {
      try {
        const result = await getPrep(session.id);
        if (!active) return;
        setPollError(null);
        if (result.prep) onRefresh(result.prep);
        if (result.prep?.status === 'done') return;
      } catch (cause) {
        if (!active) return;
        // A transient proxy hiccup should not kill the poll; surface it instead.
        setPollError((cause as Error).message);
      }
      if (active) {
        timer = setTimeout(() => void tick(), 1000);
      }
    };

    timer = setTimeout(() => void tick(), 1000);
    return () => {
      active = false;
      if (timer !== null) clearTimeout(timer);
    };
  }, [session.id, prep?.status, onRefresh]);

  const totalSteps = steps.length;
  const settledCount = steps.filter((step) => step.status === 'ok' || step.status === 'failed').length;
  const failedSteps = steps.filter((step) => step.status === 'failed');
  const done = prep?.status === 'done';
  const percent = scaledPrepPercent(steps, runningElapsedMs);

  // The question being prepared right now, then the next pending, then the last
  // one so the summary always has something concrete to show.
  const current =
    steps.find((step) => step.status === 'running') ??
    steps.find((step) => step.status === 'pending') ??
    steps[steps.length - 1];
  const currentPercent = current ? scaledStepPercent(current.status, runningElapsedMs) : null;

  return (
    <div className="min-h-full bg-ink px-4 py-6 sm:px-8 sm:py-10">
      <div className="mx-auto max-w-2xl">
        <div className="flex items-center gap-2">
          <span aria-hidden="true" className="grid h-6 w-6 place-items-center rounded bg-green text-[11px] font-bold text-ink">
            K8s
          </span>
          <span className="font-mono text-[11px] font-semibold tracking-[0.16em] text-inv">CKA SIMULATOR</span>
          {onLock ? <LockButton onLock={onLock} locking={locking} className="ml-auto" /> : null}
        </div>

        <h1 className="mt-5 text-xl font-semibold leading-tight text-inv sm:text-2xl">
          Preparing your environment
        </h1>
        <p className="mt-1.5 text-[13px] leading-5 text-inv-muted">
          {exam
            ? `Seeding the ${totalSteps || 15} cluster states for ${exam.title}.`
            : `Seeding the ${totalSteps || 15} cluster states for this attempt.`}{' '}
          The exam clock starts only once preparation finishes.
        </p>

        <div className="mt-5 rounded-xl border border-ink-line bg-ink-2 p-4 shadow-lift">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-inv-muted">Preparation</p>
            <span data-testid="prep-percent" className="font-mono text-lg font-semibold leading-none tabular-nums text-inv">
              {percent}%
            </span>
          </div>

          <div
            role="progressbar"
            aria-label="Mock exam preparation progress"
            aria-valuenow={percent}
            aria-valuemin={0}
            aria-valuemax={100}
            className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-ink-3"
          >
            <div
              className="h-full rounded-full bg-green transition-[width] duration-300 motion-reduce:transition-none"
              style={{ width: `${percent}%` }}
            />
          </div>

          <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <p data-testid="prep-progress" className="font-mono text-[11.5px] tabular-nums text-inv-muted">
              {settledCount} / {totalSteps} prepared
            </p>
            {!done && current ? (
              <p data-testid="prep-current" className="flex min-w-0 items-baseline gap-1.5 text-[11.5px] text-inv-muted">
                <span className="font-mono text-[11px] font-semibold text-inv">Q{current.questionNumber}</span>
                <span className="truncate">{current.title}</span>
                <span data-testid="prep-step-percent" className="font-mono text-[11px] tabular-nums text-caution">
                  {currentPercent === null ? '0%' : `${currentPercent}%`}
                </span>
              </p>
            ) : null}
          </div>

          {failedSteps.length > 0 ? (
            <p data-testid="prep-failures" className="mt-2.5 break-words font-mono text-[11.5px] leading-5 text-critical">
              {failedSteps.length} step{failedSteps.length === 1 ? '' : 's'} failed ·{' '}
              {failedSteps.map((step) => `Q${step.questionNumber}`).join(', ')}
            </p>
          ) : null}

          {pollError ? (
            <p className="mt-2.5 font-mono text-[11.5px] text-critical">Progress check failed: {pollError}</p>
          ) : null}

          <button
            type="button"
            data-testid="prep-details-toggle"
            onClick={() => setOpen((prev) => !prev)}
            aria-expanded={open}
            className="mt-3 rounded border border-ink-line px-2 py-0.5 text-[11px] text-inv-muted transition-colors hover:bg-surface-hover hover:text-inv"
          >
            {open ? 'Hide details' : 'Show details'}
          </button>

          {open ? (
            <ul className="mt-2.5 max-h-64 space-y-1 overflow-y-auto pr-1 scroll-slim">
              {steps.map((step) => {
                const p = scaledStepPercent(step.status, runningElapsedMs);
                const isRunning = step.status === 'running';
                const isPending = step.status === 'pending';
                return (
                  <li
                    key={step.questionNumber}
                    data-testid="prep-step"
                    data-status={step.status}
                    className={`rounded-lg border px-2.5 py-1.5 ${
                      isRunning ? 'border-ink-line bg-ink-3/70' : 'border-transparent bg-ink/50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-baseline gap-2">
                        <span className="shrink-0 font-mono text-[11px] font-semibold text-inv-muted">
                          Q{step.questionNumber}
                        </span>
                        <span
                          className={`truncate text-xs ${
                            isPending ? 'text-inv-muted' : 'font-medium text-inv'
                          }`}
                        >
                          {step.title}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <div
                          aria-hidden="true"
                          className={`h-1 w-10 overflow-hidden rounded-full ${
                            isRunning ? 'bg-ink-line' : 'bg-ink-3'
                          }`}
                        >
                          <div
                            data-testid={`prep-step-bar-${step.questionNumber}`}
                            className={`h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none ${
                              step.status === 'failed' ? 'bg-critical' : 'bg-green'
                            }`}
                            style={{ width: `${p}%` }}
                          />
                        </div>
                        <span
                          data-testid="prep-step-percent"
                          className={`w-8 text-right font-mono text-[11px] tabular-nums ${
                            isPending ? 'text-inv-muted' : 'text-inv'
                          }`}
                        >
                          {p}%
                        </span>
                        <span className={`w-14 text-right font-mono text-[10px] uppercase tracking-[0.1em] ${BADGE_TONE[step.status]}`}>
                          {step.status}
                        </span>
                      </div>
                    </div>
                    {step.status === 'failed' && step.error ? (
                      <p className="mt-1 break-words font-mono text-[11px] leading-4 text-critical">{step.error}</p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>

        {done && prep?.ok === false ? (
          <div role="alert" className="mt-4 rounded-lg border border-critical/40 bg-critical/12 px-3.5 py-2.5 text-xs text-critical">
            <p className="font-semibold">Some environments could not be prepared.</p>
            <ul className="mt-1.5 space-y-0.5 font-mono text-[11px]">
              {failedSteps.map((step) => (
                <li key={step.questionNumber}>
                  Q{step.questionNumber} · {step.title}
                </li>
              ))}
            </ul>
            <p className="mt-1.5">
              The exam will still start, but those questions may not be solvable as intended.
            </p>
          </div>
        ) : null}

        <div className="mt-5 flex items-center gap-3">
          <button
            type="button"
            data-testid="enter-exam"
            onClick={onEnter}
            disabled={!done}
            className="h-9 rounded-md bg-green px-4 text-[13px] font-semibold text-ink transition-colors hover:bg-green-2 disabled:cursor-not-allowed disabled:bg-ink-3 disabled:text-inv-muted"
          >
            {done ? 'Enter exam' : 'Preparing…'}
          </button>
          <button
            type="button"
            data-testid="prep-back-home"
            onClick={onBack}
            className="h-9 rounded-md border border-ink-line bg-ink-2 px-4 text-[13px] font-medium text-inv-muted transition-colors hover:border-inv-muted hover:text-inv"
          >
            Back to home
          </button>
        </div>
      </div>
    </div>
  );
}
