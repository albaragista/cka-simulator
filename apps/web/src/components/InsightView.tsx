import { useEffect, useMemo, useState } from 'react';

import { getInsight } from '../lib/api.ts';
import { domainName } from '../lib/domains.ts';
import { PAGE_SIZE, Pagination, paginateSlice } from './Pagination.tsx';
import {
  computeInsightStats,
  computeTrendScale,
  formatDomainComparison,
} from '../lib/insight.ts';
import type { InsightReport } from '../lib/types.ts';

interface InsightViewProps {
  /** Optional callback so the parent can refresh alongside this view. */
  onLoaded?: (report: InsightReport) => void;
  onStartLab?: (exerciseNumber: number) => void;
  onStartMock?: (examId: string) => void;
}

/**
 * SPEC 5 (Task 8) — Insight: analytics dashboard over exam + practice history.
 *
 * Renders headline stat tiles, an effort-over-time chart, ordered lab completion
 * bars with a documented metric caption, official-weight vs. practice-share
 * comparison bars + accessible table on a shared 0–100% scale, weak-domain
 * ranking, study-focus notes, and a next-step checklist.
 */
export function InsightView({ onLoaded, onStartLab, onStartMock }: InsightViewProps) {
  const [report, setReport] = useState<InsightReport | null>(null);
  const [labPage, setLabPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    getInsight()
      .then((next) => {
        if (!active) return;
        setReport(next);
        onLoaded?.(next);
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
  }, [onLoaded]);

  const stats = useMemo(() => (report ? computeInsightStats(report) : null), [report]);
  const trendScale = useMemo(() => (report ? computeTrendScale(report.trend) : null), [report]);
  const domainRows = useMemo(
    () => (report ? formatDomainComparison(report.domainBreakdown) : []),
    [report],
  );

  if (loading) return <p className="font-mono text-[12.5px] text-inv-muted">Loading insight…</p>;

  if (error || !report || !stats || !trendScale) {
    return (
      <p className="rounded-lg border border-critical/40 bg-critical/12 px-4 py-3 text-[13px] text-critical">
        {error ?? 'No insight data available yet.'}
      </p>
    );
  }

  const topWeak = report.weakDomains[0];

  return (
    <div className="space-y-6">
      {/* 1. Headline stat tiles */}
      <section
        aria-label="Insight headline metrics"
        className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4"
        data-testid="insight-stat-tiles"
      >
        <StatTile
          label="Labs attempted"
          value={String(stats.labsAttempted)}
          detail={`${stats.totalAttempts} graded run${stats.totalAttempts === 1 ? '' : 's'}`}
        />
        <StatTile
          label="Pass rate"
          value={stats.passRatePercent !== null ? `${stats.passRatePercent}%` : '—'}
          detail="Across graded lab attempts"
        />
        <StatTile
          label="Avg duration"
          value={stats.avgDurationMinutes !== null ? `${stats.avgDurationMinutes}m` : '—'}
          detail="Mean time per lab attempt"
        />
        <StatTile
          label="Active days"
          value={String(stats.activeDays)}
          detail="Days with graded practice"
        />
      </section>

      {/* Dominant weak-domain callout */}
      {topWeak ? (
        <section className="rounded-lg border border-caution/35 bg-caution/10 px-4 py-3 text-[13px]">
          <p className="font-medium text-inv">
            Highest-priority weak domain:{' '}
            <span className="text-caution">{domainName(topWeak.domain)}</span>{' '}
            <span className="font-mono text-[12px] text-inv-muted">
              (priority score {topWeak.rank.toFixed(2)})
            </span>
          </p>
        </section>
      ) : null}

      {/* 2. Effort over time: attempted vs passed per day (shared baseline + text list) */}
      <section className="rounded-lg border border-ink-line bg-ink-2 p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-[13px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
            Effort over time (lab trend)
          </h2>
          <span className="font-mono text-[11px] text-inv-muted">
            Shared scale 0–{trendScale.maxAttempted} labs/day
          </span>
        </div>
        {trendScale.points.length === 0 ? (
          <p className="mt-2 text-[13px] text-inv-muted">No lab activity yet.</p>
        ) : (
          <>
            <svg
              viewBox={`0 0 ${Math.max(240, trendScale.points.length * 48)} 120`}
              className="mt-4 h-32 w-full overflow-visible"
              role="img"
              aria-label="Daily labs attempted and passed"
            >
              {trendScale.points.map((point, idx) => {
                const slotWidth = Math.max(240, trendScale.points.length * 48) / trendScale.points.length;
                const barWidth = Math.max(8, Math.min(18, slotWidth * 0.32));
                const xBase = idx * slotWidth + (slotWidth - barWidth * 2 - 4) / 2;
                const attemptedH = (point.attemptedPercent / 100) * 100;
                const passedH = (point.passedPercent / 100) * 100;
                return (
                  <g key={point.date}>
                    <rect
                      x={xBase}
                      y={108 - attemptedH}
                      width={barWidth}
                      height={Math.max(2, attemptedH)}
                      rx={2}
                      className="fill-inv/30"
                    >
                      <title>{`${point.date}: ${point.labsAttempted} attempted`}</title>
                    </rect>
                    <rect
                      x={xBase + barWidth + 4}
                      y={108 - passedH}
                      width={barWidth}
                      height={point.labsPassed > 0 ? Math.max(2, passedH) : 0}
                      rx={2}
                      className="fill-green"
                    >
                      <title>{`${point.date}: ${point.labsPassed} passed`}</title>
                    </rect>
                  </g>
                );
              })}
              <line x1={0} y1={108} x2="100%" y2={108} className="stroke-ink-line" strokeWidth={1} />
            </svg>
            <ul className="mt-3 grid gap-x-4 gap-y-1 font-mono text-[11px] text-inv-muted sm:grid-cols-2 lg:grid-cols-3">
              {trendScale.points.map((point) => (
                <li key={point.date}>
                  {point.date}: {point.labsAttempted} attempted / {point.labsPassed} passed
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      {/* 3. Lab completion ordering */}
      <section className="rounded-lg border border-ink-line bg-ink-2 p-5">
        <h2 className="text-[13px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
          Labs by completion
        </h2>
        <p className="mt-1 text-[11.5px] text-inv-muted">
          Metric: share of graded attempts per lab that fully passed all checks (passed / attempts), ordered highest completion first.
        </p>
        {report.labOrder.length === 0 ? (
          <p className="mt-2 text-[13px] text-inv-muted">No graded labs yet.</p>
        ) : (
          <>
            <ol className="mt-3 space-y-2">
              {paginateSlice(report.labOrder, labPage, PAGE_SIZE).map((lab) => (
                <li key={lab.exerciseNumber} className="flex items-center gap-3">
                  <span className="min-w-0 flex-1 truncate text-[13px] text-inv">
                    Lab {lab.exerciseNumber}
                    {lab.title ? <span className="text-inv-muted"> · {lab.title}</span> : null}
                  </span>
                  <span className="h-2 w-32 shrink-0 overflow-hidden rounded-full bg-ink-3" aria-hidden>
                    <span
                      className="block h-full rounded-full bg-green"
                      style={{ width: `${lab.percent}%` }}
                    />
                  </span>
                  <span className="w-28 shrink-0 text-right font-mono text-[12px] text-inv-muted">
                    {lab.percent}% ({lab.passed}/{lab.attempts})
                  </span>
                </li>
              ))}
            </ol>
            <Pagination page={labPage} totalItems={report.labOrder.length} pageSize={PAGE_SIZE} onPageChange={setLabPage} />
          </>
        )}
      </section>

      {/* 4. Domain breakdown: paired comparison bars (0-100% shared scale) + data table */}
      <section className="rounded-lg border border-ink-line bg-ink-2 p-5">
        <h2 className="text-[13px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
          Domain breakdown · Official weight vs. practice share
        </h2>
        <p className="mt-1 text-[11.5px] text-inv-muted">
          Both bars share a 0–100% baseline so official exam weight and actual practice time compare directly.
        </p>

        <ul className="mt-4 space-y-3" aria-hidden>
          {domainRows.map((row) => (
            <li key={row.domain ?? 'none'} className="space-y-1">
              <div className="flex items-baseline justify-between text-[12.5px]">
                <span className="text-inv">
                  {row.domain ? domainName(row.domain) : 'Unassigned (exam)'}
                </span>
                <span className="font-mono text-[11.5px] text-inv-muted">
                  official {row.officialPercent}% · practiced {row.practicePercent}%
                </span>
              </div>
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span className="w-16 font-mono text-[10.5px] text-inv-muted">Official</span>
                  <div className="h-2 flex-1 overflow-hidden rounded bg-ink-3">
                    <div
                      className="h-full rounded bg-inv/55"
                      style={{ width: `${row.officialPercent}%` }}
                    />
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span className="w-16 font-mono text-[10.5px] text-inv-muted">Practice</span>
                  <div className="h-2 flex-1 overflow-hidden rounded bg-ink-3">
                    <div
                      className="h-full rounded bg-green"
                      style={{ width: `${row.practicePercent}%` }}
                    />
                  </div>
                </div>
              </div>
            </li>
          ))}
        </ul>

        <div className="mt-4 overflow-x-auto rounded border border-ink-line">
          <table className="w-full text-left text-[12px]">
            <thead className="bg-ink text-[10.5px] uppercase tracking-[0.12em] text-inv-muted">
              <tr>
                <th className="px-3 py-2 font-medium">Domain</th>
                <th className="px-3 py-2 font-medium text-right">Official</th>
                <th className="px-3 py-2 font-medium text-right">Practice share</th>
                <th className="px-3 py-2 font-medium text-right">Attempts</th>
                <th className="px-3 py-2 font-medium text-right">Hours</th>
                <th className="px-3 py-2 font-medium text-right">Self-score</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ink-line">
              {domainRows.map((row) => (
                <tr key={row.domain ?? 'none'}>
                  <td className="px-3 py-2 text-inv">
                    {row.domain ? domainName(row.domain) : 'Unassigned (exam)'}
                  </td>
                  <td className="px-3 py-2 text-right font-mono text-inv-muted">{row.officialPercent}%</td>
                  <td className="px-3 py-2 text-right font-mono text-inv">{row.practicePercent}%</td>
                  <td className="px-3 py-2 text-right font-mono text-inv-muted">{row.attempts}</td>
                  <td className="px-3 py-2 text-right font-mono text-inv-muted">{row.hours.toFixed(1)}h</td>
                  <td className="px-3 py-2 text-right font-mono text-inv-muted">
                    {row.selfScore !== null ? `${row.selfScore}/10` : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* 5. Weakest domains + Study focus */}
      <section className="grid gap-5 lg:grid-cols-2">
        <div className="rounded-lg border border-ink-line bg-ink-2 p-5">
          <h2 className="text-[13px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
            Weakest domains
          </h2>
          <p className="mt-1 text-[11.5px] text-inv-muted">
            Ranked by (10 − self-score) × official weight, descending.
          </p>
          <ol className="mt-3 space-y-1.5">
            {report.weakDomains.map((weak, i) => (
              <li key={weak.domain} className="flex items-center gap-3 text-[13px]">
                <span className="font-mono text-[12px] text-inv-muted">{i + 1}.</span>
                <span className="min-w-0 flex-1 truncate text-inv">{domainName(weak.domain)}</span>
                <span className="font-mono text-[11.5px] text-inv-muted">
                  rank {weak.rank.toFixed(2)}
                </span>
                {onStartLab && report.labOrder.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => {
                      const next = report.labOrder.find((l) => l.passed === 0) ?? report.labOrder[0];
                      if (next) onStartLab(next.exerciseNumber);
                    }}
                    className="rounded border border-sky-500/40 bg-sky-500/10 px-2 py-0.5 text-[11px] font-medium text-sky-300 transition hover:bg-sky-500/20"
                  >
                    Practice
                  </button>
                ) : null}
              </li>
            ))}
          </ol>
        </div>

        <div className="rounded-lg border border-ink-line bg-ink-2 p-5">
          <h2 className="text-[13px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
            Study focus notes
          </h2>
          {report.studyFocus.length === 0 ? (
            <p className="mt-2 text-[13px] text-inv-muted">
              All self-scored domains are at 7/10 or higher. Keep running mock exams to stay sharp.
            </p>
          ) : (
            <ul className="mt-3 space-y-2">
              {report.studyFocus.map((focus) => (
                <li key={focus.domain} className="text-[13px]">
                  <p className="font-medium text-inv">{domainName(focus.domain)}</p>
                  <p className="text-inv-muted">{focus.note}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {/* 6. Next-step checklist */}
      <section className="rounded-lg border border-ink-line bg-ink-2 p-5">
        <h2 className="text-[13px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
          What should I do next?
        </h2>
        {report.checklist.length === 0 ? (
          <p className="mt-2 text-[13px] text-inv-muted">Nothing flagged yet — keep practising.</p>
        ) : (
          <ul className="mt-3 space-y-2">
            {report.checklist.map((item, i) => {
              const labMatch = /\bLab\s+(\d+)\b/i.exec(item.title);
              const mockMatch = /\bMock\s*#?(\d+)\b/i.exec(item.title);
              return (
                <li key={i} className="flex items-start gap-3">
                  <span
                    aria-hidden
                    className={`mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded font-mono text-[11px] font-semibold ${
                      item.done ? 'bg-green text-ink' : 'border border-ink-3 text-inv-muted'
                    }`}
                  >
                    {item.done ? '✓' : ''}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-[13px] text-inv">{item.title}</p>
                    {item.detail ? <p className="text-[12px] text-inv-muted">{item.detail}</p> : null}
                  </div>
                  <span className="font-mono text-[12px] text-inv-muted">{item.percent}%</span>
                  {labMatch && onStartLab ? (
                    <button
                      type="button"
                      onClick={() => onStartLab(Number(labMatch[1]))}
                      className="rounded border border-sky-500/40 bg-sky-500/10 px-2 py-0.5 text-[11px] font-medium text-sky-300 transition hover:bg-sky-500/20"
                    >
                      {item.done ? 'Retry' : 'Start'}
                    </button>
                  ) : mockMatch && onStartMock ? (
                    <button
                      type="button"
                      onClick={() => onStartMock(`mock-${mockMatch[1]}`)}
                      className="rounded border border-sky-500/40 bg-sky-500/10 px-2 py-0.5 text-[11px] font-medium text-sky-300 transition hover:bg-sky-500/20"
                    >
                      {item.done ? 'Retry' : 'Start'}
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

function StatTile({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="rounded-lg border border-ink-line bg-ink-2 p-4">
      <p className="text-[10.5px] font-medium uppercase tracking-[0.14em] text-inv-muted">{label}</p>
      <p className="mt-1 font-mono text-[22px] font-light text-inv">{value}</p>
      <p className="mt-0.5 text-[11.5px] text-inv-muted">{detail}</p>
    </div>
  );
}
