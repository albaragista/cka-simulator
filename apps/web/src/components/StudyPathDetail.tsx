import type { HistoryEntry, PathProgressWire, StudyPathView } from '../lib/types.ts';
import { domainName } from '../lib/domains.ts';
import { pathExerciseList, passedPathProgress, readinessLabel } from '../lib/studyPath.ts';
import { passingExerciseNumbers } from '../lib/history.ts';

interface StudyPathDetailProps {
  view: StudyPathView;
  progress: PathProgressWire;
  history: HistoryEntry[];
  /** Lab currently being provisioned (busy state on its Start button). */
  startingLab: number | null;
  busy: boolean;
  saving: boolean;
  onToggleDone: (exerciseNumber: number) => void;
  onStartLab: (exerciseNumber: number) => void;
  onStartPath: () => void;
  onClose: () => void;
}

/**
 * Full laid-out view of one pre-built path: readiness verdict, the engine's
 * priority-ordered segments, and a per-lab checklist the learner ticks off.
 */
export function StudyPathDetail({
  view,
  progress,
  history,
  startingLab,
  busy,
  saving,
  onToggleDone,
  onStartLab,
  onStartPath,
  onClose,
}: StudyPathDetailProps) {
  const labs = pathExerciseList(view);
  const agg = passedPathProgress(view, passingExerciseNumbers(history));
  const readiness = readinessLabel(view.readiness);
  const onThisPath = progress.pathId === view.pathId;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Study path: ${view.pathTitle}`}
      className="fixed inset-0 z-50 overflow-y-auto bg-ink/85 backdrop-blur-sm"
    >
      <div className="mx-auto my-8 w-[min(52rem,92vw)] rounded-xl border border-ink-line bg-ink-2 shadow-2xl">
        <div className="flex items-start justify-between gap-4 border-b border-ink-line px-6 py-5">
          <div className="min-w-0">
            <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-inv-muted">
              Pre-built study path
            </p>
            <h2 className="mt-1.5 text-[20px] font-semibold leading-snug text-inv">{view.pathTitle}</h2>
            {view.timeline ? (
              <p className="mt-1 text-[12.5px] text-inv-muted">{view.timeline}</p>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 rounded-md border border-ink-3 px-2.5 py-1 text-[12.5px] text-inv-muted transition-colors hover:bg-white/5 hover:text-inv"
          >
            Close
          </button>
        </div>

        <div className="space-y-6 px-6 py-5">
          {/* Why this path + readiness */}
          <div className="rounded-lg border border-ink-line bg-ink p-4">
            <div className="flex flex-wrap items-center gap-3">
              <span className={`text-[13px] font-semibold ${readiness.className}`}>{readiness.label}</span>
              <span className="font-mono text-[12px] text-inv-muted">
                {labs.length > 0 ? `${agg.done}/${labs.length} labs · ${agg.percent}%` : 'No timed labs — follow the notes'}
              </span>
            </div>
            {view.matchedCondition ? (
              <p className="mt-2 text-[12.5px] text-inv-muted">
                Matched: <span className="text-inv">{view.matchedCondition}</span>
              </p>
            ) : null}
            {view.reasons.length > 0 ? (
              <ul className="mt-2 list-inside list-disc space-y-0.5 text-[12.5px] text-inv-muted">
                {view.reasons.map((reason, i) => (
                  <li key={i}>{reason}</li>
                ))}
              </ul>
            ) : null}
          </div>

          {/* Segments + lab checklist */}
          {view.segments.length === 0 ? (
            <p className="text-[13px] text-inv-muted">
              This path is a time-boxed plan over whole domains. Set your profile and follow the priority order it
              recommends.
            </p>
          ) : (
            <ol className="space-y-5">
              {view.segments.map((segment, si) => (
                <li key={`${segment.domain}-${si}`}>
                  <div className="mb-2 flex flex-wrap items-baseline gap-x-3">
                    <p className="text-[13.5px] font-semibold text-inv">
                      {si + 1}. {domainName(segment.domain)}
                    </p>
                    <span className="font-mono text-[11.5px] text-inv-muted">
                      weight {Math.round(segment.domainWeight * 100)}% · {segment.exercises.length} lab
                      {segment.exercises.length === 1 ? '' : 's'}
                    </span>
                  </div>
                  <ul className="divide-y divide-ink-line overflow-hidden rounded-lg border border-ink-line">
                    {segment.exercises.map((n) => {
                      const done = progress.done.includes(n);
                      const isStarting = startingLab === n;
                      return (
                        <li key={n} className="flex items-center gap-3 px-4 py-2.5">
                          <button
                            type="button"
                            aria-pressed={done}
                            aria-label={`Mark lab ${n} ${done ? 'not done' : 'done'}`}
                            onClick={() => onToggleDone(n)}
                            disabled={saving || !onThisPath}
                            className={`grid h-6 w-6 shrink-0 place-items-center rounded font-mono text-[12px] font-semibold transition-colors disabled:cursor-not-allowed ${
                              done
                                ? 'bg-green text-ink'
                                : 'border border-ink-3 text-inv-muted hover:border-green disabled:opacity-45'
                            }`}
                          >
                            {done ? '✓' : n}
                          </button>
                          <span className="min-w-0 flex-1 truncate text-[13.5px] text-inv">Lab {n}</span>
                          <button
                            type="button"
                            onClick={() => onStartLab(n)}
                            disabled={busy}
                            className="h-8 shrink-0 rounded-md border border-ink-3 px-3 text-[12.5px] font-medium text-inv transition-colors hover:bg-white/5 disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            {isStarting ? 'Provisioning…' : 'Start'}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                  {segment.notes.length > 0 ? (
                    <ul className="mt-1.5 list-inside list-disc text-[12px] text-inv-muted">
                      {segment.notes.map((note, i) => (
                        <li key={i}>{note}</li>
                      ))}
                    </ul>
                  ) : null}
                </li>
              ))}
            </ol>
          )}
        </div>

        <div className="flex items-center justify-end border-t border-ink-line px-6 py-4">
          {onThisPath ? (
            <span className="rounded-md bg-green/15 px-3 py-1.5 text-[12.5px] font-semibold text-green">
              This is your active path
            </span>
          ) : (
            <button
              type="button"
              onClick={onStartPath}
              className="h-9 rounded-md bg-green px-4 text-[13px] font-semibold text-white transition-colors hover:bg-green-2"
            >
              Start this path
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
