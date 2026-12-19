import { useEffect, useState } from 'react';
import { getMappingReport } from '../lib/api.ts';
import { domainName } from '../lib/domains.ts';
import { formatOfficialWeightPercent } from '../lib/scorePrediction.ts';
import { PAGE_SIZE, Pagination, paginateSlice } from './Pagination.tsx';
import type { DomainId, MappingReport } from '../lib/types.ts';

type KindFilter = 'all' | 'practice' | 'mock';

export interface MappingViewProps {
  onStartLab?: (exerciseNumber: number) => void;
  onStartMock?: (examId: string) => void;
}

export function MappingView({ onStartLab, onStartMock }: MappingViewProps) {
  const [report, setReport] = useState<MappingReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [domainFilter, setDomainFilter] = useState<DomainId | 'all'>('all');
  const [page, setPage] = useState(1);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    getMappingReport()
      .then((data) => {
        if (!cancelled) {
          setReport(data);
          setError(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load mapping report');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (loading) {
    return (
      <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-6 text-sm text-slate-400">
        Loading practice &amp; mock exam mapping...
      </div>
    );
  }

  if (error || !report) {
    return (
      <div className="rounded-lg border border-rose-800/60 bg-rose-950/30 p-6 text-sm text-rose-200">
        {error ?? 'No mapping data available.'}
      </div>
    );
  }

  const { summary, domains } = report;
  const visibleDomains = domainFilter === 'all' ? domains : domains.filter((d) => d.domain === domainFilter);

  return (
    <div className="space-y-6">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-4">
          <div className="text-xs uppercase tracking-wide text-slate-400">Overall Completion</div>
          <div className="mt-1 text-2xl font-semibold text-slate-100">{summary.overallCompletionPercent}%</div>
          <div className="mt-1 text-xs text-slate-400">
            {summary.practicePassed + summary.mockPassed} / {summary.practiceTotal + summary.mockTotal} items done
          </div>
        </div>
        <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-4">
          <div className="text-xs uppercase tracking-wide text-slate-400">Domains Covered</div>
          <div className="mt-1 text-2xl font-semibold text-slate-100">
            {summary.domainsCovered} / {summary.totalDomains}
          </div>
          <div className="mt-1 text-xs text-slate-400">Domains with at least 1 pass</div>
        </div>
        <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-4">
          <div className="text-xs uppercase tracking-wide text-slate-400">Practice Labs</div>
          <div className="mt-1 text-2xl font-semibold text-emerald-300">{summary.practiceCompletionPercent}%</div>
          <div className="mt-1 text-xs text-slate-400">
            {summary.practicePassed} / {summary.practiceTotal} labs passed
          </div>
        </div>
        <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-4">
          <div className="text-xs uppercase tracking-wide text-slate-400">Mock Exam Questions</div>
          <div className="mt-1 text-2xl font-semibold text-sky-300">{summary.mockCompletionPercent}%</div>
          <div className="mt-1 text-xs text-slate-400">
            {summary.mockPassed} / {summary.mockTotal} questions covered
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-900/60 p-3">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-slate-400">Source:</span>
          {(['all', 'practice', 'mock'] as const).map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => setKindFilter(k)}
              className={`rounded px-2.5 py-1 text-xs font-medium transition ${
                kindFilter === k
                  ? 'bg-sky-500/20 text-sky-300 ring-1 ring-sky-500/40'
                  : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
              }`}
            >
              {k === 'all' ? 'All' : k === 'practice' ? 'Practice' : 'Mock Exam'}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-slate-400">Domain:</span>
          <select
            value={domainFilter}
            onChange={(e) => setDomainFilter(e.target.value as DomainId | 'all')}
            className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1 text-base sm:text-xs text-slate-200 focus:border-sky-500 focus:outline-none"
          >
            <option value="all">All domains</option>
            {domains.map((d) => (
              <option key={d.domain} value={d.domain}>
                {domainName(d.domain)} ({formatOfficialWeightPercent(d.officialWeight)}%)
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="space-y-3">
        {(() => {
          const flatRows = visibleDomains.flatMap((dom) =>
            dom.topics.flatMap((topicGroup) =>
              topicGroup.items
                .filter((item) => (kindFilter === 'all' ? true : item.kind === kindFilter))
                .map((item) => ({ dom, topic: topicGroup.topic, item })),
            ),
          );
          const paged = paginateSlice(flatRows, page, PAGE_SIZE);
          return (
            <>
              <div className="overflow-hidden rounded-lg border border-slate-800 bg-slate-900/60">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-slate-800/80 bg-slate-950/40 text-slate-400">
                      <tr>
                        <th className="px-4 py-2 font-medium">Domain</th>
                        <th className="px-4 py-2 font-medium">Sub-domain Topic</th>
                        <th className="px-4 py-2 font-medium">Type</th>
                        <th className="px-4 py-2 font-medium">Lab / Module</th>
                        <th className="px-4 py-2 font-medium">Item</th>
                        <th className="px-4 py-2 font-medium text-right">Completion</th>
                        <th className="px-4 py-2 font-medium text-center">Status</th>
                        {(onStartLab || onStartMock) && <th className="px-4 py-2 font-medium text-right">Action</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60">
                      {paged.map(({ dom, topic, item }) => (
                        <tr key={`${dom.domain}-${item.id}`} className="hover:bg-slate-800/30">
                          <td className="px-4 py-2 text-slate-300">
                            {domainName(dom.domain)} <span className="text-slate-500">({formatOfficialWeightPercent(dom.officialWeight)}%)</span>
                          </td>
                          <td className="px-4 py-2 text-slate-300">{topic}</td>
                          <td className="px-4 py-2">
                            <span
                              className={`inline-block rounded px-1.5 py-0.5 text-[11px] font-medium ${
                                item.kind === 'practice'
                                  ? 'bg-emerald-500/15 text-emerald-300'
                                  : 'bg-sky-500/15 text-sky-300'
                              }`}
                            >
                              {item.kind === 'practice' ? 'Practice' : 'Mock'}
                            </span>
                          </td>
                          <td className="px-4 py-2 font-mono text-slate-400">
                            {item.kind === 'practice' ? `Lab ${item.number}` : `Mock #${item.number}`}
                          </td>
                          <td className="px-4 py-2 text-slate-200">{item.title}</td>
                          <td className="px-4 py-2 text-right font-mono text-slate-300">{item.completionPercent}%</td>
                          <td className="px-4 py-2 text-center">
                            {item.done ? (
                              <span className="inline-flex items-center rounded bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
                                Passed
                              </span>
                            ) : item.attempts > 0 ? (
                              <span className="inline-flex items-center rounded bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-300">
                                Attempted ({item.completionPercent}%)
                              </span>
                            ) : (
                              <span className="inline-flex items-center rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-400">
                                Not started
                              </span>
                            )}
                          </td>
                          {(onStartLab || onStartMock) && (
                            <td className="px-4 py-2 text-right">
                              {item.kind === 'practice' && onStartLab ? (
                                <button
                                  type="button"
                                  onClick={() => onStartLab(item.number)}
                                  className="rounded border border-sky-500/40 bg-sky-500/10 px-2 py-0.5 text-[11px] font-medium text-sky-300 transition hover:bg-sky-500/20"
                                >
                                  {item.done || item.attempts > 0 ? 'Retry' : 'Start'}
                                </button>
                              ) : item.kind === 'mock' && onStartMock ? (
                                <button
                                  type="button"
                                  onClick={() => onStartMock(`mock-${item.number}`)}
                                  className="rounded border border-sky-500/40 bg-sky-500/10 px-2 py-0.5 text-[11px] font-medium text-sky-300 transition hover:bg-sky-500/20"
                                >
                                  {item.done || item.attempts > 0 ? 'Retry' : 'Start'}
                                </button>
                              ) : null}
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
              <Pagination page={page} totalItems={flatRows.length} pageSize={PAGE_SIZE} onPageChange={setPage} />
            </>
          );
        })()}
      </div>
    </div>
  );
}
