import { useCallback, useEffect, useState } from 'react';
import { getPrerequisites, type PrerequisiteCheck } from '../lib/api';

const POLL_INTERVAL_MS = 20_000;

export function PrerequisiteChecklist() {
  const [checks, setChecks] = useState<PrerequisiteCheck[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async (manual = false) => {
    if (manual) {
      setRefreshing(true);
    }
    try {
      const data = await getPrerequisites();
      setChecks(data.checks);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Check failed');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load(false);

    const interval = window.setInterval(() => {
      if (!document.hidden) {
        void load(false);
      }
    }, POLL_INTERVAL_MS);

    const handleVisible = () => {
      if (!document.hidden) {
        void load(false);
      }
    };

    document.addEventListener('visibilitychange', handleVisible);
    window.addEventListener('focus', handleVisible);

    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisible);
      window.removeEventListener('focus', handleVisible);
    };
  }, [load]);

  return (
    <div className="rounded-lg border border-ink-line bg-ink/40 px-2.5 py-2">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-ink-soft">
          Prerequisites
        </span>
        <button
          type="button"
          onClick={() => void load(true)}
          disabled={refreshing}
          aria-label="Refresh prerequisites"
          title="Refresh prerequisites (auto-checks every 20s)"
          className="grid h-5 w-5 place-items-center rounded text-ink-soft transition-colors hover:bg-ink-soft/15 hover:text-inv disabled:opacity-50"
        >
          <svg
            aria-hidden
            viewBox="0 0 24 24"
            className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`}
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M21 12a9 9 0 1 1-2.64-6.36" />
            <polyline points="21 3 21 9 15 9" />
          </svg>
        </button>
      </div>

      {loading && !checks ? (
        <div className="font-mono text-[11px] text-ink-soft">Checking environment…</div>
      ) : error && !checks ? (
        <div className="flex items-center gap-2 font-mono text-[11px] text-red">
          <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-red" />
          <span className="truncate">Backend unreachable</span>
        </div>
      ) : (
        <ul className="space-y-1">
          {checks?.map((item) => (
            <li
              key={item.id}
              className="flex items-center justify-between gap-2 font-mono text-[11px] leading-tight"
              title={item.detail}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span
                  aria-hidden
                  className={`h-2 w-2 shrink-0 rounded-full ${item.ok ? 'bg-green' : 'bg-red'}`}
                />
                <span className={item.ok ? 'truncate text-inv' : 'truncate text-red'}>
                  {item.label}
                </span>
              </span>
              <span className="shrink-0 truncate max-w-[96px] text-[10px] text-ink-soft">
                {item.detail}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
