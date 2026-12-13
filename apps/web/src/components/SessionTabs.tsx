import type { SessionStatus, SessionSummaryWire } from '../lib/types.ts';

interface SessionTabsProps {
  currentSessionId: string;
  sessions: SessionSummaryWire[];
  exerciseTitles: Record<number, string>;
  switchingId: string | null;
  onSelect: (session: SessionSummaryWire) => void;
}

const ACTIVE_STATUSES = new Set<SessionStatus>(['running', 'paused', 'preparing']);

function statusDotClass(status: SessionStatus): string {
  switch (status) {
    case 'running':
      return 'bg-green';
    case 'paused':
      return 'bg-caution';
    case 'preparing':
      return 'bg-inv-muted animate-pulse';
    default:
      return 'bg-inv-muted';
  }
}

function statusLabel(status: SessionStatus): string {
  switch (status) {
    case 'running':
      return 'Running';
    case 'paused':
      return 'Paused';
    case 'preparing':
      return 'Preparing';
    default:
      return status;
  }
}

function sessionSourceTag(session: SessionSummaryWire): { label: string; className: string } | null {
  if (session.kind !== 'exercise') return null;
  if (session.exerciseNumber === null) {
    return { label: 'Blank', className: 'bg-slate-700/70 text-slate-300' };
  }
  if (session.planPath && session.planPath.length > 0) {
    return { label: 'Path', className: 'bg-sky-500/20 text-sky-300' };
  }
  return { label: 'Standalone', className: 'bg-slate-700/70 text-slate-300' };
}

function formatTabTitle(session: SessionSummaryWire, exerciseTitles: Record<number, string>): string {
  if (session.kind === 'exercise') {
    if (session.exerciseNumber !== null) {
      const title = exerciseTitles[session.exerciseNumber];
      return title ? `Lab ${session.exerciseNumber}: ${title}` : `Lab ${session.exerciseNumber}`;
    }
    return session.title || 'Blank Cluster';
  }
  return session.exerciseNumber !== null ? `Mock Exam #${session.exerciseNumber}` : 'Mock Exam';
}

/**
 * Compact Chrome-style tab strip below TopBar listing all active/paused
 * sessions. Switch-only (no close button).
 */
export function SessionTabs({
  currentSessionId,
  sessions,
  exerciseTitles,
  switchingId,
  onSelect,
}: SessionTabsProps) {
  const activeSessions = sessions.filter((s) => ACTIVE_STATUSES.has(s.status));
  if (activeSessions.length === 0) return null;

  return (
    <nav
      aria-label="Active sessions"
      className="flex shrink-0 items-end gap-1 overflow-x-auto border-b border-ink-line bg-ink-2 px-2 pt-1"
    >
      {activeSessions.map((s) => {
        const isCurrent = s.id === currentSessionId;
        const isSwitching = switchingId === s.id;
        const label = formatTabTitle(s, exerciseTitles);
        const stateText = statusLabel(s.status);
        const sourceTag = sessionSourceTag(s);

        return (
          <button
            key={s.id}
            type="button"
            onClick={() => {
              if (!isCurrent && !isSwitching) onSelect(s);
            }}
            disabled={isSwitching}
            aria-current={isCurrent ? 'page' : undefined}
            title={`${label}${sourceTag ? ` · ${sourceTag.label}` : ''} (${stateText})`}
            className={`group flex h-7 max-w-[280px] shrink-0 items-center gap-1.5 rounded-t-md border-x border-t px-2.5 text-[11.5px] font-medium transition-colors ${
              isCurrent
                ? 'border-ink-line bg-ink text-inv'
                : 'border-transparent bg-ink-2/60 text-inv-muted hover:border-ink-line/60 hover:bg-ink/50 hover:text-inv'
            } disabled:cursor-wait disabled:opacity-60`}
          >
            <span
              aria-hidden
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusDotClass(s.status)}`}
            />
            <span className="truncate">{isSwitching ? `Switching…` : label}</span>
            {sourceTag && (
              <span className={`shrink-0 rounded px-1 py-0.2 text-[9.5px] font-semibold uppercase tracking-wide ${sourceTag.className}`}>
                {sourceTag.label}
              </span>
            )}
          </button>
        );
      })}
    </nav>
  );
}
