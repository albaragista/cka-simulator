import { useEffect, useMemo, useState } from 'react';

import { getSession, getStudyPlan, getStudyProgress, listSessions } from '../lib/api.ts';
import { domainName } from '../lib/domains.ts';
import {
  computeLabWeights,
  domainNextSteps,
  isDone,
  pathExerciseList,
  pathProgress,
  pathSegments,
  readinessLabel,
} from '../lib/studyPath.ts';
import { PAGE_SIZE, Pagination, paginateSlice } from './Pagination.tsx';
import type { DomainId, ExerciseSummary, PathProgressWire, StudyPathView } from '../lib/types.ts';

interface PlanPathViewProps {
  exercises?: ExerciseSummary[];
  onStartLab: (exerciseNumber: number) => void;
  startingLab: number | null;
  onStartPlanPath?: (planPath: number[], initialLab?: number) => void;
  startingPlanPath?: boolean;
  busy: boolean;
}

export function PlanPathView({
  exercises = [],
  onStartLab,
  startingLab,
  onStartPlanPath,
  startingPlanPath = false,
  busy,
}: PlanPathViewProps) {
  const [view, setView] = useState<StudyPathView | null>(null);
  const [progress, setProgress] = useState<PathProgressWire>({ pathId: null, done: [] });
  const [hasPlanPathSession, setHasPlanPathSession] = useState(false);
  const [page, setPage] = useState(1);
  const [runNumber, setRunNumber] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    Promise.all([
      getStudyProgress(),
      listSessions({ kind: 'exercise', status: ['running', 'preparing', 'paused'] }).catch(() => ({
        sessions: [],
      })),
    ])
      .then(async ([prog, sessRes]) => {
        const plan = await getStudyPlan(prog.progress.pathId ?? undefined);
        let foundPlanPath = false;
        for (const row of sessRes.sessions) {
          try {
            const detail = await getSession(row.id);
            if (detail.planPath && detail.planPath.length > 0) {
              foundPlanPath = true;
              break;
            }
          } catch {
            // ignore
          }
        }
        if (!active) return;
        setProgress(prog.progress);
        setView(plan);
        setHasPlanPathSession(foundPlanPath);
      })
      .catch((cause: unknown) => {
        if (active) setError((cause as Error).message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const titleByNumber = useMemo(() => {
    const map = new Map<number, string>();
    for (const ex of exercises) map.set(ex.number, ex.title);
    return map;
  }, [exercises]);

  const segments = useMemo(() => (view ? pathSegments(view) : []), [view]);
  const labs = useMemo(() => (view ? pathExerciseList(view) : []), [view]);
  const agg = useMemo(() => (view ? pathProgress(view, progress) : null), [view, progress]);
  const labWeights = useMemo(() => (view ? computeLabWeights(view) : new Map<number, number>()), [view]);
  const nextByDomain = useMemo(() => (view ? domainNextSteps(view, progress) : []), [view, progress]);
  const totalWeightPercent = useMemo(
    () => [...labWeights.values()].reduce((sum, n) => sum + n, 0),
    [labWeights],
  );

  const orderedRows = useMemo(() => {
    const rows: { number: number; domain: DomainId; domainWeight: number }[] = [];
    for (const seg of segments) {
      for (const n of [...seg.exercises].sort((a, b) => a - b)) {
        rows.push({ number: n, domain: seg.domain, domainWeight: seg.domainWeight });
      }
    }
    return rows;
  }, [segments]);

  const pagedRows = useMemo(() => paginateSlice(orderedRows, page, PAGE_SIZE), [orderedRows, page]);

  if (loading) {
    return <p className="font-mono text-[12.5px] text-inv-muted">Loading plan…</p>;
  }

  if (error || !view || !agg) {
    return (
      <p className="rounded-lg border border-critical/40 bg-critical/12 px-4 py-3 text-[13px] text-critical">
        {error ?? 'No plan could be built. Set your profile in Usage & Settings.'}
      </p>
    );
  }

  const readiness = readinessLabel(view.readiness);
  const nextGoalLab = labs.find((n) => !isDone(progress, n)) ?? labs[0];

  return (
    <div className="space-y-6">
      {/* Minimalist Goal & Progress Hero */}
      <section className="rounded-lg border border-ink-line bg-ink-2 p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded bg-green/15 px-2 py-0.5 font-mono text-[10.5px] font-semibold uppercase tracking-wider text-green">
                Current Goal
              </span>
              <span
                data-testid="plan-readiness-badge"
                className={`rounded border border-ink-3 bg-ink px-2 py-0.5 font-mono text-[10.5px] font-medium ${readiness.className}`}
              >
                {readiness.label}
              </span>
            </div>
            <h2 className="text-[17px] font-semibold text-inv">{view.pathTitle}</h2>
            <p className="text-[12.5px] text-inv-muted">
              {labs.length > 0
                ? `Complete ${labs.length} prioritized labs${nextGoalLab ? ` · Next up: Lab ${nextGoalLab}` : ''}`
                : view.timeline ?? 'Domain-focused study plan'}
            </p>
          </div>

          {onStartPlanPath && labs.length > 0 ? (
            <button
              type="button"
              data-testid="start-learning-path-button"
              disabled={busy || startingPlanPath}
              onClick={() => onStartPlanPath(labs, nextGoalLab)}
              className="shrink-0 rounded-md bg-green px-4 py-2 text-[12.5px] font-semibold text-ink transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {startingPlanPath
                ? 'Starting…'
                : hasPlanPathSession
                  ? 'Continue Learning Path'
                  : 'Start Learning Path'}
            </button>
          ) : null}
        </div>

        {/* Clean Overall Progress Bar */}
        <div className="mt-4 space-y-1.5">
          <div className="flex items-baseline justify-between font-mono text-[11.5px]">
            <span className="text-inv-muted">
              {agg.done} of {agg.total} labs completed{runNumber > 1 ? ` · Run #${runNumber}` : ''}
            </span>
            <span className="font-semibold tabular-nums text-inv" data-testid="plan-weight-sum">
              {agg.percent}% · {totalWeightPercent}% plan weight
            </span>
          </div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-ink">
            <div
              className="h-full rounded-full bg-green transition-all duration-300"
              style={{ width: `${agg.percent}%` }}
            />
          </div>
        </div>

        {agg.percent === 100 && agg.total > 0 ? (
          <div
            role="status"
            aria-live="polite"
            data-testid="path-complete-banner"
            className="mt-4 flex flex-wrap items-center justify-between gap-4 rounded-card border border-green/40 bg-green/10 p-4"
          >
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span className="rounded bg-green/20 px-2 py-0.5 font-mono text-[10.5px] font-semibold uppercase tracking-wider text-green">
                  Path Complete!
                </span>
                <span className="font-mono text-[11.5px] tabular-nums text-inv-muted">
                  100% · {agg.done}/{agg.total} labs passed · Run #{runNumber}
                </span>
              </div>
              <p className="text-[13px] text-inv">
                All labs in <span className="font-semibold">{view.pathTitle}</span> are passed. Your attempt history and streaks are preserved.
              </p>
            </div>
            {onStartPlanPath && labs.length > 0 ? (
              <button
                type="button"
                disabled={busy || startingPlanPath}
                onClick={() => {
                  setRunNumber((n) => n + 1);
                  onStartPlanPath(labs, labs[0]);
                }}
                className="shrink-0 rounded-md border border-green/50 bg-ink px-3.5 py-1.5 text-[12.5px] font-medium text-green transition-colors hover:bg-green/15 focus-visible:outline-2 focus-visible:outline-green disabled:opacity-45"
              >
                Start Run #{runNumber + 1}
              </button>
            ) : null}
          </div>
        ) : null}

        {/* Domain Completion Graph */}
        {nextByDomain.length > 0 ? (
          <div className="mt-5 grid gap-3 border-t border-ink-line pt-4 sm:grid-cols-2 lg:grid-cols-3">
            {nextByDomain.map((item) => {
              const pct = item.totalCount > 0 ? Math.round((item.completedCount / item.totalCount) * 100) : 0;
              return (
                <div key={item.domain} className="rounded-md border border-ink-line bg-ink/70 p-3">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="truncate text-[12px] font-medium text-inv">{domainName(item.domain)}</span>
                    <span className="shrink-0 font-mono text-[10.5px] text-inv-muted">{item.weightPercent}%</span>
                  </div>
                  <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-ink-2">
                    <div className="h-full rounded-full bg-green transition-all" style={{ width: `${pct}%` }} />
                  </div>
                  <div className="mt-1.5 flex items-center justify-between font-mono text-[10.5px] text-inv-muted">
                    <span>
                      {item.completedCount}/{item.totalCount} ({pct}%)
                    </span>
                    <span className="text-green">
                      {item.nextExercise != null ? `Next: Lab ${item.nextExercise}` : 'Done'}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}
      </section>

      {/* Paginated Ordered Labs */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-[12px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
            Ordered Lab Sequence ({orderedRows.length})
          </h3>
        </div>
        {orderedRows.length === 0 ? (
          <p className="text-[13px] text-inv-muted">
            This path is a time-boxed plan over whole domains. Follow the domain priorities above.
          </p>
        ) : (
          <>
            <div className="overflow-hidden rounded-lg border border-ink-line bg-ink-2">
              <ol className="divide-y divide-ink-line">
                {pagedRows.map(({ number, domain }) => {
                  const done = isDone(progress, number);
                  const isStarting = startingLab === number;
                  const title = titleByNumber.get(number);
                  const labWeight = labWeights.get(number) ?? 0;
                  return (
                    <li key={`${domain}-${number}`} className="flex flex-wrap items-center gap-3 px-4 py-2.5">
                      <span
                        aria-hidden
                        className={`grid h-6 w-6 shrink-0 place-items-center rounded font-mono text-[12px] font-semibold ${
                          done ? 'bg-green text-ink' : 'border border-ink-3 text-inv-muted'
                        }`}
                      >
                        {done ? '✓' : number}
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[13.5px] text-inv">
                          <span className="font-mono text-inv-muted">Lab {number}</span>
                          {title ? ` · ${title}` : ''}
                        </p>
                        <p className="text-[11px] text-inv-muted">{domainName(domain)}</p>
                      </div>
                      {done ? (
                        <span className="rounded border border-green/40 bg-green/15 px-2 py-0.5 font-mono text-[10.5px] font-medium tabular-nums text-green">
                          Passed
                        </span>
                      ) : null}
                      <span className="font-mono text-[11px] tabular-nums text-inv-muted">{labWeight}%</span>
                      <button
                        type="button"
                        onClick={() => onStartLab(number)}
                        disabled={busy}
                        className="h-8 shrink-0 rounded-md border border-ink-3 px-3 text-[12px] font-medium text-inv transition-colors hover:bg-white/5 focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        {isStarting ? 'Provisioning…' : done ? 'Revisit' : 'Start'}
                      </button>
                    </li>
                  );
                })}
              </ol>
            </div>
            <Pagination page={page} totalItems={orderedRows.length} pageSize={PAGE_SIZE} onPageChange={setPage} />
          </>
        )}
      </section>
    </div>
  );
}
