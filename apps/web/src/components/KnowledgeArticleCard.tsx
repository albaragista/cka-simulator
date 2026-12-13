import type { KnowledgeEntry } from '../lib/knowledgeBase.ts';
import { KnowledgeDiagram } from './KnowledgeDiagram.tsx';

interface KnowledgeArticleCardProps {
  entry: KnowledgeEntry;
  read: boolean;
  onToggleRead: (id: string) => void;
  compact?: boolean;
}

export function KnowledgeArticleCard({
  entry,
  read,
  onToggleRead,
  compact = false,
}: KnowledgeArticleCardProps) {
  return (
    <article id={`kw-${entry.id}`} className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <span
              className={`rounded px-2 py-0.5 text-[10.5px] font-semibold uppercase tracking-wide ${
                entry.kind === 'fundamental'
                  ? 'bg-violet-500/15 text-violet-300'
                  : 'bg-sky-500/15 text-sky-300'
              }`}
            >
              {entry.kind === 'fundamental' ? 'Fundamental' : `Lab ${entry.labNumber}`}
            </span>
            <span className="text-xs text-slate-400">{entry.domain}</span>
          </div>
          <h3 className={`mt-1 font-semibold text-slate-100 ${compact ? 'text-base' : 'text-lg'}`}>
            {entry.kind === 'lab' ? `Lab ${entry.labNumber}: ${entry.title}` : entry.title}
          </h3>
        </div>

        <button
          type="button"
          onClick={() => onToggleRead(entry.id)}
          aria-pressed={read}
          className={`shrink-0 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
            read
              ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
              : 'border-slate-700 bg-slate-800/80 text-slate-200 hover:border-slate-600 hover:bg-slate-800'
          }`}
        >
          {read ? '✓ Read' : 'Mark as read'}
        </button>
      </div>

      <KnowledgeDiagram kind={entry.diagram} />

      <div className="space-y-3 text-xs leading-relaxed text-slate-300">
        <div>
          <p className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-400">Study Case</p>
          <p className="mt-1 text-slate-200">{entry.studyCase}</p>
        </div>

        {entry.componentsUsage.length > 0 && (
          <div className="rounded-md border border-slate-800/80 bg-slate-900/50 p-3">
            <p className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-400">
              Components & Usage
            </p>
            <dl className="mt-2 space-y-1.5">
              {entry.componentsUsage.map((item) => (
                <div key={item.component} className="grid gap-1 sm:grid-cols-[170px_1fr]">
                  <dt className="font-mono font-semibold text-sky-300">{item.component}</dt>
                  <dd className="text-slate-300">{item.usage}</dd>
                </div>
              ))}
            </dl>
          </div>
        )}

        <div className="rounded-md border border-emerald-500/25 bg-emerald-500/5 p-3">
          <p className="text-[10.5px] font-semibold uppercase tracking-wider text-emerald-300">
            Exam Hint & Shortcut
          </p>
          <p className="mt-1 text-slate-200">{entry.hintShortcut}</p>
        </div>

        <div>
          <p className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-400">Main Commands</p>
          <pre className="mt-1 overflow-x-auto rounded-md border border-slate-800 bg-slate-950/80 p-2.5 font-mono text-[11.5px] text-sky-300">
            {entry.mainCommands.join('\n')}
          </pre>
        </div>

        <div className={`grid gap-3 ${compact ? 'grid-cols-1' : 'md:grid-cols-2'}`}>
          <div className="rounded-md border border-slate-800/80 bg-slate-900/50 p-3">
            <p className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-400">
              Helper Flags & Options
            </p>
            <ul className="mt-1.5 list-disc space-y-1 pl-4 text-slate-300">
              {entry.helperFlags.map((flag, i) => (
                <li key={i} className="font-mono text-[11px]">
                  {flag}
                </li>
              ))}
            </ul>
          </div>

          <div className="space-y-2 rounded-md border border-slate-800/80 bg-slate-900/50 p-3">
            <div>
              <p className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-400">
                Selector & Field Functions
              </p>
              <p className="mt-1 text-slate-300">{entry.selectorFunctions}</p>
            </div>
            <div>
              <p className="text-[10.5px] font-semibold uppercase tracking-wider text-amber-400/90">
                Operational Impact
              </p>
              <p className="mt-1 text-slate-300">{entry.impact}</p>
            </div>
          </div>
        </div>

        <details open={!compact} className="rounded-md border border-slate-800 bg-slate-950/60 p-3">
          <summary className="cursor-pointer select-none text-[10.5px] font-semibold uppercase tracking-wider text-slate-300">
            Sample YAML Spec
          </summary>
          <pre className="mt-2 overflow-x-auto rounded border border-slate-800/80 bg-slate-950 p-2.5 font-mono text-[11px] leading-relaxed text-emerald-300">
            {entry.sampleYaml}
          </pre>
        </details>

        {entry.troubleshootingSteps.length > 0 && (
          <details open={!compact} className="rounded-md border border-rose-500/25 bg-rose-950/15 p-3">
            <summary className="cursor-pointer select-none text-[10.5px] font-semibold uppercase tracking-wider text-rose-300">
              Possible Issues & Step-by-Step Troubleshooting
            </summary>
            <div className="mt-2 space-y-3">
              {entry.troubleshootingSteps.map((tc, idx) => (
                <div key={idx} className="space-y-1">
                  <p className="font-semibold text-rose-200">{tc.issue}</p>
                  <ol className="list-decimal space-y-1 pl-4 text-slate-300">
                    {tc.steps.map((step, sIdx) => (
                      <li key={sIdx}>{step}</li>
                    ))}
                  </ol>
                </div>
              ))}
            </div>
          </details>
        )}

        <div className="rounded-md border border-slate-800/80 bg-slate-900/40 p-3 space-y-2">
          <p className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-400">
            Official Reference Key Takeaways
          </p>
          <ul className="space-y-2">
            {entry.references.map((ref) => (
              <li key={ref.url} className="space-y-0.5">
                <a
                  href={ref.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-medium text-sky-300 underline decoration-sky-400/40 hover:text-sky-200"
                >
                  {ref.label} ↗
                </a>
                <p className="text-slate-300">{ref.summary}</p>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </article>
  );
}
