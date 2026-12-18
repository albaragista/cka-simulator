import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { getKnowledgeRead, setKnowledgeRead } from '../lib/api.ts';
import { ALL_KNOWLEDGE_ENTRIES } from '../lib/knowledgeBase.ts';
import { getMatchedLessonsForArticle, type SourceTag } from '../lib/knowledgeMerged.ts';
import { formatReadingClock } from '../lib/knowledgeTime.ts';
import { KnowledgeArticleCard } from './KnowledgeArticleCard.tsx';
import { KnowledgeReadingTimer } from './KnowledgeReadingTimer.tsx';
import { MarkdownReader } from './MarkdownReader.tsx';

type FilterMode = 'all' | 'fundamental' | 'lab' | 'unread';
type SourceFilter = 'all' | 'matched' | 'simulator-only';

const SOURCE_BADGE_STYLES: Record<SourceTag, string> = {
  'CKA Simulator': 'border-emerald-500/40 bg-emerald-500/10 text-emerald-400',
  Udemy: 'border-amber-500/40 bg-amber-500/10 text-amber-400',
  KodeKloud: 'border-sky-500/40 bg-sky-500/10 text-sky-400',
};

interface KnowledgeViewProps {
  refreshToken?: number;
  onProgressChanged?: () => void;
  /** Optional initial total reading ms for SSR/unit tests. */
  initialReadingTotalMs?: number;
}

export function KnowledgeView({
  refreshToken = 0,
  onProgressChanged,
  initialReadingTotalMs = 0,
}: KnowledgeViewProps = {}) {
  const [readIds, setReadIds] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState<FilterMode>('all');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [expandedLessonId, setExpandedLessonId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [activeId, setActiveId] = useState<string>(ALL_KNOWLEDGE_ENTRIES[0]?.id ?? '');
  const [readingTotalMs, setReadingTotalMs] = useState<number>(initialReadingTotalMs);
  const topRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    getKnowledgeRead()
      .then((res) => {
        if (!cancelled) setReadIds(new Set(res.readIds));
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [refreshToken]);

  const toggleRead = (id: string) => {
    const next = new Set(readIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setReadIds(next);
    void setKnowledgeRead([...next])
      .then(() => {
        onProgressChanged?.();
      })
      .catch(() => {});
  };

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return ALL_KNOWLEDGE_ENTRIES.filter((entry) => {
      if (filter === 'fundamental' && entry.kind !== 'fundamental') return false;
      if (filter === 'lab' && entry.kind !== 'lab') return false;
      if (filter === 'unread' && readIds.has(entry.id)) return false;
      if (sourceFilter !== 'all') {
        const { lessons } = getMatchedLessonsForArticle(entry);
        if (sourceFilter === 'matched' && lessons.length === 0) return false;
        if (sourceFilter === 'simulator-only' && lessons.length > 0) return false;
      }
      if (!q) return true;
      return (
        entry.title.toLowerCase().includes(q) ||
        entry.domain.toLowerCase().includes(q) ||
        entry.studyCase.toLowerCase().includes(q) ||
        entry.mainCommands.some((c) => c.toLowerCase().includes(q)) ||
        (entry.labNumber != null && `lab ${entry.labNumber}`.includes(q))
      );
    });
  }, [filter, sourceFilter, query, readIds]);

  const activeEntry = useMemo(
    () => visible.find((e) => e.id === activeId) ?? visible[0] ?? null,
    [visible, activeId],
  );

  // Scroll-spy for sticky right-side TOC
  useEffect(() => {
    if (visible.length === 0) return;
    setActiveId((prev) => (visible.some((e) => e.id === prev) ? prev : (visible[0]?.id ?? '')));

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const id = entry.target.id.replace(/^kw-/, '');
            setActiveId(id);
            break;
          }
        }
      },
      { rootMargin: '-12% 0px -72% 0px', threshold: 0 },
    );

    for (const item of visible) {
      const el = document.getElementById(`kw-${item.id}`);
      if (el) observer.observe(el);
    }

    return () => observer.disconnect();
  }, [visible]);

  const readCount = ALL_KNOWLEDGE_ENTRIES.filter((e) => readIds.has(e.id)).length;
  const totalCount = ALL_KNOWLEDGE_ENTRIES.length;
  const readPct = Math.round((readCount / totalCount) * 100);

  const scrollToSection = (id: string) => {
    setActiveId(id);
    const el = document.getElementById(`kw-${id}`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <div ref={topRef} className="space-y-5">
      {/* Progress & Filter Header */}
      <div className="space-y-3 rounded-lg border border-ink-line bg-ink-2 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <p className="text-xs font-medium text-inv-muted">
                Reading progress: <span className="font-mono text-green">{readCount}/{totalCount}</span> ({readPct}%)
              </p>
              <p
                data-testid="knowledge-header-reading-time"
                className="text-xs font-medium text-inv-muted"
              >
                Reading time:{' '}
                <span className="font-mono tabular-nums text-inv">
                  {formatReadingClock(readingTotalMs)}
                </span>
              </p>
            </div>
            <div className="mt-1.5 h-1.5 w-56 overflow-hidden rounded-full bg-ink">
              <div className="h-full bg-green transition-all" style={{ width: `${readPct}%` }} />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search topic, command, lab…"
              className="rounded-md border border-ink-line bg-ink px-3 py-1.5 text-base sm:text-xs text-inv placeholder:text-ink-soft focus:border-green focus:outline-none"
            />
            {(['all', 'fundamental', 'lab', 'unread'] as FilterMode[]).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => setFilter(mode)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium capitalize transition-colors ${
                  filter === mode
                    ? 'border border-green/40 bg-green/15 text-green'
                    : 'border border-ink-line bg-ink text-inv-muted hover:text-inv'
                }`}
              >
                {mode === 'lab' ? 'Labs 1–34' : mode}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ['all', 'All Sources'],
                ['matched', 'Udemy + KodeKloud'],
                ['simulator-only', 'Simulator Only'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setSourceFilter(id)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                  sourceFilter === id
                    ? 'border border-green/40 bg-green/15 text-green'
                    : 'border border-ink-line bg-ink text-inv-muted hover:text-inv'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* Quick-jump Wiki Index (always available on mobile/tablet) */}
        <div className="flex flex-wrap gap-1.5 border-t border-slate-800/80 pt-3 lg:hidden">
          {visible.map((entry) => {
            const isRead = readIds.has(entry.id);
            return (
              <button
                key={entry.id}
                type="button"
                onClick={() => scrollToSection(entry.id)}
                className={`rounded px-2 py-0.5 text-[11px] transition-colors ${
                  isRead
                    ? 'bg-emerald-500/10 text-emerald-300/80 hover:bg-emerald-500/20'
                    : 'bg-slate-800/80 text-slate-300 hover:bg-slate-700'
                }`}
              >
                {entry.kind === 'lab' ? `L${entry.labNumber}` : entry.title.split(' ')[0]}
              </button>
            );
          })}
        </div>
      </div>

      {loading ? (
        <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-6 text-sm text-slate-400">
          Loading knowledge wiki…
        </div>
      ) : visible.length === 0 ? (
        <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-6 text-sm text-slate-400">
          No knowledge entries match your filter.
        </div>
      ) : (
        <div className="lg:grid lg:grid-cols-[1fr_240px] lg:items-start lg:gap-6">
          <div className="min-w-0 rounded-lg border border-ink-line bg-ink-2 p-6 sm:p-8">
            {activeEntry ? (
              <div
                data-testid="knowledge-frozen-header"
                className="sticky top-0 z-20 -mx-6 -mt-6 mb-6 flex items-center justify-between gap-4 rounded-t-lg border-b border-ink-line bg-ink-2/95 px-6 py-3 backdrop-blur sm:-mx-8 sm:-mt-8 sm:px-8"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded border border-ink-line bg-ink px-1.5 py-0.5 font-mono text-[10px] font-medium text-green">
                      {activeEntry.kind === 'lab' ? `Lab ${activeEntry.labNumber}` : 'Fundamental'}
                    </span>
                    <span className="font-mono text-[10px] text-ink-soft">
                      {activeEntry.domain}
                    </span>
                  </div>
                  <div className="mt-0.5 truncate text-[14px] font-semibold text-inv">
                    {activeEntry.title}
                  </div>
                  {activeEntry.studyCase ? (
                    <div className="truncate text-[11.5px] text-inv-muted">
                      {activeEntry.studyCase}
                    </div>
                  ) : null}
                </div>
                <button
                  type="button"
                  onClick={() => toggleRead(activeEntry.id)}
                  className={`shrink-0 rounded-md border px-2.5 py-1 font-mono text-[11px] transition-colors ${
                    readIds.has(activeEntry.id)
                      ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-400'
                      : 'border-ink-line bg-ink text-inv-muted hover:border-green hover:text-inv'
                  }`}
                >
                  {readIds.has(activeEntry.id) ? 'Read ✓' : 'Mark as read'}
                </button>
              </div>
            ) : null}
            {visible.map((entry, idx) => {
              const { lessons, sources } = getMatchedLessonsForArticle(entry);
              return (
                <div key={entry.id}>
                  {idx > 0 && <hr className="my-8 border-slate-800" />}
                  <div className="mb-3 flex flex-wrap items-center gap-1.5">
                    {sources.map((src) => (
                      <span
                        key={src}
                        className={`rounded border px-2 py-0.5 font-mono text-[10px] font-medium ${SOURCE_BADGE_STYLES[src]}`}
                      >
                        {src}
                      </span>
                    ))}
                  </div>
                  <KnowledgeArticleCard
                    entry={entry}
                    read={readIds.has(entry.id)}
                    onToggleRead={toggleRead}
                  />
                  {lessons.length > 0 ? (
                    <div className="mt-4 rounded-lg border border-ink-line bg-ink/40 p-4">
                      <div className="mb-2.5 font-mono text-[11px] font-semibold uppercase tracking-[0.12em] text-inv-muted">
                        Matched Udemy &amp; KodeKloud Lessons ({lessons.length})
                      </div>
                      <ul className="space-y-2">
                        {lessons.map((lesson) => {
                          const key = `${entry.id}:${lesson.id}`;
                          const isOpen = expandedLessonId === key;
                          return (
                            <li
                              key={lesson.id}
                              className="overflow-hidden rounded-md border border-ink-line bg-ink-2/60"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                                <div className="min-w-0 flex-1">
                                  <div className="truncate text-[12.5px] font-medium text-inv">
                                    {lesson.title}
                                  </div>
                                  <div className="truncate font-mono text-[10.5px] text-inv-muted">
                                    {lesson.sectionTitle}
                                    {lesson.duration ? ` · ${lesson.duration}` : ''}
                                  </div>
                                </div>
                                <div className="flex shrink-0 items-center gap-2">
                                  {lesson.markdown ? (
                                    <button
                                      type="button"
                                      onClick={() => setExpandedLessonId(isOpen ? null : key)}
                                      className="rounded border border-ink-line bg-ink px-2.5 py-1 font-mono text-[11px] text-green transition-colors hover:border-green"
                                    >
                                      {isOpen ? 'Hide notes' : 'Read notes'}
                                    </button>
                                  ) : null}
                                  {lesson.kodekloudUrl ? (
                                    <a
                                      href={lesson.kodekloudUrl}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="rounded border border-ink-line bg-ink px-2 py-1 font-mono text-[11px] text-inv-muted transition-colors hover:text-inv"
                                    >
                                      ↗
                                    </a>
                                  ) : null}
                                </div>
                              </div>
                              {isOpen && lesson.markdown ? (
                                <div className="border-t border-ink-line bg-ink-2 p-4">
                                  <MarkdownReader markdown={lesson.markdown} />
                                </div>
                              ) : null}
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>

          {/* Sticky Right-Side Reading Progress Navigation */}
          <aside
            aria-label="Reading navigation"
            className="hidden lg:sticky lg:top-4 lg:flex lg:max-h-[calc(100vh-2rem)] lg:flex-col lg:rounded-lg lg:border lg:border-ink-line lg:bg-ink-2 lg:p-3"
          >
            <div className="mb-2 flex items-center justify-between border-b border-ink-line pb-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-inv-muted">
                On This Page
              </span>
              <span className="font-mono text-[11px] text-green">
                {readCount}/{totalCount} read
              </span>
            </div>
            <nav className="min-h-0 flex-1 space-y-1 overflow-y-auto pr-1">
              {visible.map((entry) => {
                const isActive = activeId === entry.id;
                const isRead = readIds.has(entry.id);
                return (
                  <button
                    key={entry.id}
                    type="button"
                    onClick={() => scrollToSection(entry.id)}
                    aria-current={isActive ? 'location' : undefined}
                    className={`w-full rounded-md border px-2.5 py-1.5 text-left transition-all ${
                      isActive
                        ? 'border-green/50 bg-green/12'
                        : 'border-transparent hover:bg-surface-hover'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`text-[10px] font-semibold uppercase tracking-wider ${
                          isActive ? 'text-green' : 'text-inv-muted'
                        }`}
                      >
                        {entry.kind === 'fundamental' ? 'Fundamental' : `Lab ${entry.labNumber}`} · {entry.domain}
                      </span>
                      {isRead ? <span className="text-[10px] text-green">✓</span> : null}
                    </div>
                    <p
                      className={`mt-0.5 truncate text-xs font-medium ${
                        isActive ? 'text-inv' : 'text-inv-muted'
                      }`}
                    >
                      {entry.title}
                    </p>
                  </button>
                );
              })}
            </nav>
          </aside>
        </div>
      )}

      <KnowledgeReadingTimer
        activeId={activeEntry?.id ?? activeId}
        activeTitle={activeEntry?.title}
        containerRef={topRef}
        refreshToken={refreshToken}
        onProgressChanged={onProgressChanged}
        onTotalMsChange={setReadingTotalMs}
        initialSnapshot={initialReadingTotalMs > 0 ? { totalMs: initialReadingTotalMs } : undefined}
      />

      {typeof document !== 'undefined'
        ? createPortal(
            <button
              type="button"
              onClick={() => {
                topRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              aria-label="Back to top"
              title="Back to top"
              className="fixed bottom-6 right-6 z-50 flex h-10 w-10 items-center justify-center rounded-full border border-sky-500/40 bg-slate-900/95 text-sky-300 shadow-lg backdrop-blur transition-all hover:border-sky-400 hover:bg-sky-500/20 hover:text-sky-200"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
                <path d="M12 19V5M5 12l7-7 7 7" />
              </svg>
            </button>,
            document.body,
          )
        : null}
    </div>
  );
}
