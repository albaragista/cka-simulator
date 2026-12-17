import { useState } from 'react';

import { CheckResultList } from '../components/CheckResultList.tsx';
import { LockButton } from '../components/LockScreenGate.tsx';
import { formatElapsed, formatWhen } from '../lib/history.ts';
import type { CheckResultWire, HistoryDetail } from '../lib/types.ts';

/** The compact summary the backend writes into an exercise attempt's `detail`. */
interface ExerciseAttemptDetail {
  total: number;
  passedChecks: number;
  note: string;
  elapsedMs: number;
  results: { title: string; passed: boolean; command: string; observed: string; expected: string }[];
}

function isExerciseDetail(value: unknown): value is ExerciseAttemptDetail {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { results?: unknown; total?: unknown };
  return Array.isArray(candidate.results) && typeof candidate.total === 'number';
}

interface HistoryDetailScreenProps {
  detail: HistoryDetail;
  onBack: () => void;
  onLock?: () => void;
  locking?: boolean;
}

/**
 * A past attempt, read from history. An exam opens to the per-question
 * breakdown (with a suggestion per question); a lab opens to a collapsed
 * summary that expands to its per-task checks and the learner's note.
 */
export function HistoryDetailScreen({ detail, onBack, onLock, locking = false }: HistoryDetailScreenProps) {
  return (
    <div className="min-h-full bg-ink px-6 py-10 sm:px-10 sm:py-14">
      <div className="mx-auto max-w-3xl">
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={onBack}
            className="rounded border border-ink-3 px-2.5 py-1 text-[12px] text-inv-muted transition-colors hover:bg-white/5 hover:text-inv"
          >
            ← Back to history
          </button>
          {onLock ? <LockButton onLock={onLock} locking={locking} /> : null}
        </div>

        <header className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2">
          <span className="font-mono text-[11px] uppercase tracking-[0.16em] text-inv-muted">
            {detail.kind === 'exam' ? 'Mock exam' : 'Practice lab'}
          </span>
          {detail.domain ? <span className="text-[12px] text-inv-muted">{detail.domain}</span> : null}
          <span
            className={`rounded px-2 py-0.5 text-[11px] font-semibold ${
              detail.passed ? 'bg-green/15 text-green' : 'bg-critical/15 text-critical'
            }`}
          >
            {detail.passed ? 'PASS' : 'FAIL'}
          </span>
        </header>

        <h1 className="mt-2 text-[24px] font-semibold leading-snug text-inv sm:text-[28px]">{detail.title}</h1>

        <dl className="mt-4 flex flex-wrap gap-x-6 gap-y-1 text-[12.5px] text-inv-muted">
          {detail.score !== null ? (
            <div className="flex gap-1.5">
              <dt>Score</dt>
              <dd className="font-mono text-inv">{detail.score}%</dd>
            </div>
          ) : null}
          {detail.durationMs !== null ? (
            <div className="flex gap-1.5">
              <dt>Took</dt>
              <dd className="font-mono text-inv">{formatElapsed(detail.durationMs)}</dd>
            </div>
          ) : null}
          <div className="flex gap-1.5">
            <dt>Submitted</dt>
            <dd className="text-inv">{formatWhen(detail.submittedAt)}</dd>
          </div>
        </dl>

        {detail.kind === 'exam' ? <ExamBreakdown detail={detail} /> : <ExerciseSummary detail={detail} />}
      </div>
    </div>
  );
}

/** SPEC 2: every graded question with its score, checks and a suggestion. */
function ExamBreakdown({ detail }: { detail: HistoryDetail }) {
  const [open, setOpen] = useState<number | null>(null);
  const results = detail.questionResults;
  const total = results.reduce((sum, q) => sum + q.awarded, 0);

  if (results.length === 0) {
    return (
      <p className="mt-8 rounded-lg border border-ink-line bg-ink-2 px-4 py-6 text-center text-[13px] text-inv-muted">
        No per-question results were recorded for this attempt.
      </p>
    );
  }

  return (
    <div className="mt-8 space-y-3">
      <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-inv-muted">Question breakdown</p>
      <ol className="divide-y divide-ink-line overflow-hidden rounded-lg border border-ink-line bg-ink-2">
        {results.map((question) => {
          const isOpen = open === question.questionNumber;
          return (
            <li key={question.questionNumber}>
              <button
                type="button"
                onClick={() => setOpen(isOpen ? null : question.questionNumber)}
                aria-expanded={isOpen}
                className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-left transition-colors hover:bg-white/5 sm:px-5"
              >
                <span className="grid h-7 w-7 shrink-0 place-items-center rounded border border-ink-3 font-mono text-[12px] text-inv-muted">
                  {question.questionNumber}
                </span>
                <span className="min-w-0 flex-1 truncate text-[13.5px] text-inv">
                  {question.awarded}/{question.points} pts
                </span>
                <span
                  className={`rounded px-2 py-0.5 text-[11px] font-semibold ${
                    question.passed ? 'bg-green/15 text-green' : 'bg-critical/15 text-critical'
                  }`}
                >
                  {question.passed ? 'Passed' : 'Failed'}
                </span>
                <span className="font-mono text-[12px] text-inv-muted">{question.score}%</span>
              </button>
              {isOpen ? (
                <div className="border-t border-ink-line bg-ink/40 px-4 py-4 sm:px-5">
                  {question.suggestion ? (
                    <p className="rounded-md border border-time/30 bg-time/10 px-3 py-2 text-[12.5px] leading-5 text-caution">
                      <span className="font-semibold">Suggestion: </span>
                      {question.suggestion}
                    </p>
                  ) : null}
                  <CheckResultList results={question.report.results satisfies CheckResultWire[]} />
                </div>
              ) : null}
            </li>
          );
        })}
        <li className="flex items-center justify-between bg-ink/10 px-4 py-3 text-[13px] font-semibold sm:px-5">
          <span className="text-inv">Total</span>
          <span className="font-mono text-inv">
            {total} pts · {detail.score}%
          </span>
        </li>
      </ol>
    </div>
  );
}

/** SPEC 2: a lab attempt collapses to a summary that expands to per-task detail. */
function ExerciseSummary({ detail }: { detail: HistoryDetail }) {
  const [expanded, setExpanded] = useState(false);

  if (!isExerciseDetail(detail.detail)) {
    return (
      <p className="mt-8 rounded-lg border border-ink-line bg-ink-2 px-4 py-6 text-center text-[13px] text-inv-muted">
        No task detail was recorded for this attempt.
      </p>
    );
  }

  const summary = detail.detail;
  const passed = summary.results.filter((r) => r.passed).length;

  return (
    <div className="mt-8 space-y-3">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        className="w-full rounded-lg border border-ink-line bg-ink-2 px-4 py-4 text-left transition-colors hover:bg-white/5"
      >
        <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-[12.5px] text-inv-muted">
          <span className="font-mono text-[13px] text-inv">
            {passed}/{summary.total} checks
          </span>
          {summary.elapsedMs > 0 ? (
            <span className="flex gap-1.5">
              <span>Timer</span>
              <span className="font-mono text-inv">{formatElapsed(summary.elapsedMs)}</span>
            </span>
          ) : null}
          <span className="ml-auto text-[11.5px] text-inv-muted">{expanded ? 'Hide detail ▲' : 'Show detail ▼'}</span>
        </div>
        {summary.note ? (
          <p className="mt-3 line-clamp-2 text-[13px] leading-6 text-inv">
            <span className="font-semibold text-inv-muted">Note: </span>
            {summary.note}
          </p>
        ) : null}
      </button>

      {expanded ? (
        <div className="space-y-4">
          <CheckResultList
            results={summary.results.map(
              (r, idx): CheckResultWire => ({ id: `check-${idx}`, weight: 1, ...r }),
            )}
          />
          {summary.note ? (
            <div className="rounded-lg border border-ink-line bg-ink-2 px-4 py-3">
              <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-inv-muted">Note</p>
              <p className="mt-2 whitespace-pre-wrap text-[13px] leading-6 text-inv">{summary.note}</p>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
