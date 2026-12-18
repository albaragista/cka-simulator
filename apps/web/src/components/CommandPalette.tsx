import { useEffect, useMemo, useRef, useState } from 'react';
import { ALL_KNOWLEDGE_ENTRIES } from '../lib/knowledgeBase.ts';
import type { MainView } from './Sidebar.tsx';

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onSelectView: (view: MainView) => void;
}

interface PaletteItem {
  id: string;
  group: 'Navigation' | 'Knowledge';
  label: string;
  sublabel?: string;
  action: () => void;
}

const VIEW_ITEMS: Array<{ id: MainView; label: string; sublabel: string }> = [
  { id: 'dashboard', label: 'Dashboard', sublabel: 'Overview, stats & active sessions' },
  { id: 'practice', label: 'Practice', sublabel: '34 hands-on CKA labs' },
  { id: 'session', label: 'Session', sublabel: 'Active, paused & Docker containers' },
  { id: 'plan', label: 'Plan Path', sublabel: 'Guided learning path & readiness' },
  { id: 'calendar', label: 'Calendar Planner Exam', sublabel: 'Exam 1 & Killer.sh timeline, daily pace & coverage' },
  { id: 'prediction', label: 'Score Prediction', sublabel: 'Weighted CKA pass forecast, domains & top actions' },
  { id: 'insight', label: 'Insight', sublabel: 'Weak domains & score trends' },
  { id: 'mapping', label: 'Mapping', sublabel: 'Topic & domain coverage' },
  { id: 'knowledge', label: 'Knowledge reading', sublabel: 'Fundamentals, labs 1–34 & KodeKloud notes' },
  { id: 'progress', label: 'Progress', sublabel: 'Domain scores & study paths' },
  { id: 'history', label: 'History', sublabel: 'Past attempts & scores' },
  { id: 'changelog', label: 'Changelog', sublabel: 'Recent updates' },
  { id: 'settings', label: 'Usage & Settings', sublabel: 'Plan reset & workspace controls' },
];

export function CommandPalette({ open, onClose, onSelectView }: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const [domain, setDomain] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setCursor(0);
    setDomain(null);
    const id = window.setTimeout(() => inputRef.current?.focus(), 10);
    return () => window.clearTimeout(id);
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const nav: PaletteItem[] = VIEW_ITEMS.map((v) => ({
      id: `view:${v.id}`,
      group: 'Navigation',
      label: v.label,
      sublabel: v.sublabel,
      action: () => {
        onSelectView(v.id);
        onClose();
      },
    }));

    const knowledge: PaletteItem[] = ALL_KNOWLEDGE_ENTRIES.map((entry) => ({
      id: `kw:${entry.id}`,
      group: 'Knowledge',
      label: entry.kind === 'lab' ? `Lab ${entry.labNumber}: ${entry.title}` : entry.title,
      sublabel: entry.domain,
      action: () => {
        onSelectView('knowledge');
        onClose();
        window.setTimeout(() => {
          document.getElementById(`kw-${entry.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 80);
      },
    }));

    return [...nav, ...knowledge];
  }, [onSelectView, onClose]);

  const domains = useMemo(
    () => [...new Set(ALL_KNOWLEDGE_ENTRIES.map((e) => e.domain))].sort(),
    [],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const pool = domain
      ? items.filter((item) => item.group === 'Knowledge' && item.sublabel === domain)
      : items;
    if (!q) return domain ? pool : pool.slice(0, Math.max(14, VIEW_ITEMS.length));
    return pool
      .filter(
        (item) =>
          item.label.toLowerCase().includes(q) ||
          (item.sublabel?.toLowerCase().includes(q) ?? false),
      )
      .slice(0, domain ? 40 : 16);
  }, [items, query, domain]);

  useEffect(() => {
    setCursor(0);
  }, [query, domain]);

  if (!open) return null;

  const safeCursor = Math.min(cursor, Math.max(0, filtered.length - 1));

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setCursor((c) => (filtered.length === 0 ? 0 : (c + 1) % filtered.length));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setCursor((c) => (filtered.length === 0 ? 0 : (c - 1 + filtered.length) % filtered.length));
    } else if (e.key === 'Enter' && filtered[safeCursor]) {
      e.preventDefault();
      filtered[safeCursor].action();
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Quick jump command palette"
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/55 px-4 pt-20 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg overflow-hidden rounded-xl border border-ink-line bg-ink-2 shadow-lift overscroll-contain"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="flex items-center gap-2 border-b border-ink-line px-3.5 py-2.5">
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.75}
            className="h-4 w-4 shrink-0 text-inv-muted"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <input
            ref={inputRef}
            type="search"
            name="command-palette-search"
            aria-label="Jump to view or lab"
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Jump to view, Lab 1–34, topic, or domain…"
            className="w-full bg-transparent text-base sm:text-[13.5px] text-inv placeholder:text-ink-soft focus:outline-none"
          />
          <kbd className="shrink-0 rounded border border-ink-line bg-ink px-1.5 py-0.5 font-mono text-[10px] text-inv-muted">
            ESC
          </kbd>
        </div>

        <div
          role="group"
          aria-label="Filter by domain"
          className="flex flex-wrap gap-1.5 border-b border-ink-line px-3.5 py-2"
        >
          {[null, ...domains].map((d) => {
            const active = domain === d;
            return (
              <button
                key={d ?? 'all'}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setDomain(d);
                  inputRef.current?.focus();
                }}
                className={`rounded-md border px-2 py-0.5 text-[11px] transition-colors focus-visible:outline-2 focus-visible:outline-green ${
                  active
                    ? 'border-green/40 bg-green/15 text-green'
                    : 'border-ink-line bg-ink text-inv-muted hover:text-inv'
                }`}
              >
                {d ?? 'All'}
              </button>
            );
          })}
        </div>

        <ul className="max-h-80 overflow-y-auto p-1.5">
          {filtered.length === 0 ? (
            <li className="px-3 py-6 text-center text-[13px] text-inv-muted">
              No matching views or labs.
            </li>
          ) : (
            filtered.map((item, idx) => {
              const active = idx === safeCursor;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={item.action}
                    onMouseEnter={() => setCursor(idx)}
                    className={`flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left transition-colors ${
                      active ? 'bg-ink-3 text-inv' : 'text-inv-muted hover:bg-ink-3/60'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="truncate text-[13px] font-medium text-inv">{item.label}</div>
                      {item.sublabel ? (
                        <div className="truncate text-[11px] text-inv-muted">{item.sublabel}</div>
                      ) : null}
                    </div>
                    <span className="shrink-0 rounded border border-ink-line bg-ink px-1.5 py-0.5 font-mono text-[10px] text-inv-muted">
                      {item.group}
                    </span>
                  </button>
                </li>
              );
            })
          )}
        </ul>
      </div>
    </div>
  );
}
