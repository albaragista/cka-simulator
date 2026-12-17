import { useEffect, useState } from 'react';

import { getPrep } from '../lib/api.ts';
import { LockButton } from '../components/LockScreenGate.tsx';
import { prepPercent, stepPercent } from '../lib/prepProgress.ts';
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
 * The wait is intentionally calm: one overall percentage, the question being
 * prepared right now, and the full step list folded behind a disclosure so the
 * screen never reads as a wall of moving rows.
 */
export function PrepScreen({ session, exam, prep, onRefresh, onEnter, onBack, onLock, locking = false }: PrepScreenProps) {
  const [pollError, setPollError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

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

  const steps = prep?.steps ?? [];
  const totalSteps = steps.length;
  const settledCount = steps.filter((step) => step.status === 'ok' || step.status === 'failed').length;
  const failedSteps = steps.filter((step) => step.status === 'failed');
  const done = prep?.status === 'done';
  const percent = prepPercent(steps);

  // The question being prepared right now, then the next pending, then the last
  // one so the summary always has something concrete to show.
  const current =
    steps.find((step) => step.status === 'running') ??
    steps.find((step) => step.status === 'pending') ??
    steps[steps.length - 1];
  const currentPercent = current ? stepPercent(current.status) : null;

  return (
    <div className="min-h-full bg-ink px-6 py-10 sm:px-10 sm:py-14">
      <div className="mx-auto max-w-4xl">
        <div className="flex items-center gap-2">
          <span aria-hidden className="grid h-7 w-7 place-items-center rounded bg-green text-[12px] font-bold text-ink">
            K8s
          </span>
          <span className="font-mono text-[12px] font-semibold tracking-[0.18em] text-inv">CKA SIMULATOR</span>
          {onLock ? <LockButton onLock={onLock} locking={locking} className="ml-auto" /> : null}
        </div>

        <h1 className="mt-8 text-[30px] font-semibold leading-tight text-inv sm:text-[34px]">
          Preparing your environment
        </h1>
        <p className="mt-3 max-w-2xl text-[14px] leading-6 text-inv-muted">
          {exam
            ? `Seeding the 15 broken clusters states for ${exam.title}.`
            : 'Seeding the 15 broken clusters states for this attempt.'}
        </p>
        <p className="mt-1 max-w-2xl text-[14px] leading-6 text-inv-muted">
          The exam clock does not start until preparation finishes.
        </p>

        <div className="mt-8 rounded-lg border border-ink-line bg-ink-2 p-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-inv-muted">Preparation</p>
            <span data-testid="prep-percent" className="font-mono text-[22px] font-semibold leading-none text-inv">
              {percent}%
            </span>
          </div>

          <div
            role="progressbar"
            aria-valuenow={percent}
            aria-valuemin={0}
            aria-valuemax={100}
            className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-ink-3"
          >
            <div
              className="h-full rounded-full bg-green transition-[width] duration-500"
              style={{ width: `${percent}%` }}
            />
          </div>

          <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <p data-testid="prep-progress" className="font-mono text-[12px] text-inv-muted">
              {settledCount} / {totalSteps} prepared
            </p>
            {!done && current ? (
              <p data-testid="prep-current" className="flex min-w-0 items-baseline gap-2 text-[12px] text-inv-muted">
                <span className="font-mono text-[11px] font-semibold text-inv-muted">Q{current.questionNumber}</span>
                <span className="truncate">{current.title}</span>
                <span data-testid="prep-step-percent" className="font-mono text-[11px] text-caution">
                  {currentPercent === null ? '…' : `${currentPercent}%`}
                </span>
              </p>
            ) : null}
          </div>

          {failedSteps.length > 0 ? (
            <p data-testid="prep-failures" className="mt-3 break-words font-mono text-[11.5px] leading-5 text-critical">
              {failedSteps.length} step{failedSteps.length === 1 ? '' : 's'} failed ·{' '}
              {failedSteps.map((step) => `Q${step.questionNumber}`).join(', ')}
            </p>
          ) : null}

          {pollError ? (
            <p className="mt-3 font-mono text-[11.5px] text-critical">Progress check failed: {pollError}</p>
          ) : null}

          <button
            type="button"
            data-testid="prep-details-toggle"
            onClick={() => setOpen((prev) => !prev)}
            aria-expanded={open}
            className="mt-4 rounded border border-ink-line px-2 py-0.5 text-[11.5px] text-inv-muted transition-colors hover:bg-white/5 hover:text-inv"
          >
            {open ? 'Hide details' : 'Show details'}
          </button>

          {open ? (
            <ul className="mt-3 space-y-2">
              {steps.map((step) => {
                const p = stepPercent(step.status);
                return (
                  <li
                    key={step.questionNumber}
                    data-testid="prep-step"
                    className="rounded-md border border-ink-line bg-ink px-4 py-3"
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                      <div className="flex min-w-0 items-baseline gap-2.5">
                        <span className="font-mono text-[12px] font-semibold text-inv-muted">Q{step.questionNumber}</span>
                        <span className="break-words text-[13px] leading-5 text-inv">{step.title}</span>
                      </div>
                      <div className="flex items-baseline gap-2.5">
                        <span data-testid="prep-step-percent" className="font-mono text-[11px] text-inv-muted">
                          {p === null ? '…' : `${p}%`}
                        </span>
                        <span className={`font-mono text-[11px] uppercase tracking-[0.12em] ${BADGE_TONE[step.status]}`}>
                          {step.status}
                        </span>
                      </div>
                    </div>
                    {step.status === 'failed' && step.error ? (
                      <p className="mt-1.5 break-words font-mono text-[11.5px] leading-5 text-critical">{step.error}</p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>

        {done && prep?.ok === false ? (
          <div role="alert" className="mt-6 rounded-lg border border-critical/40 bg-critical/12 px-4 py-3 text-[13px] text-critical">
            <p className="font-semibold">Some environments could not be prepared.</p>
            <ul className="mt-2 space-y-1 font-mono text-[12px]">
              {failedSteps.map((step) => (
                <li key={step.questionNumber}>
                  Q{step.questionNumber} · {step.title}
                </li>
              ))}
            </ul>
            <p className="mt-2">
              The exam will still start, but those questions may not be solvable as intended.
            </p>
          </div>
        ) : null}

        <div className="mt-8 flex items-center gap-3">
          <button
            type="button"
            data-testid="enter-exam"
            onClick={onEnter}
            disabled={!done}
            className="h-9 rounded-md bg-green px-4 text-[13px] font-semibold text-white transition-colors hover:bg-green-2 disabled:cursor-not-allowed disabled:bg-ink-3 disabled:text-inv-muted"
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
