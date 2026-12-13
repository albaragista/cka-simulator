import { useRef, useState } from 'react';

import { useTerminalSession, type TerminalStatus } from '../hooks/useTerminal.ts';

interface TerminalPaneProps {
  sessionId: string | null;
  cluster: string | null;
  onBackHome?: () => void;
}

const STATUS_LABEL: Record<TerminalStatus, string> = {
  connecting: 'connecting',
  open: 'connected',
  closed: 'closed',
  error: 'error',
};

const STATUS_CLASS: Record<TerminalStatus, string> = {
  connecting: 'bg-caution/15 text-caution',
  open: 'bg-green/15 text-green',
  closed: 'bg-ink-3 text-inv-muted',
  error: 'bg-critical/20 text-critical',
};

/** The right-hand pane: a title strip over a live xterm bound to the session. */
export function TerminalPane({ sessionId, cluster, onBackHome }: TerminalPaneProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<TerminalStatus>('connecting');
  const [reconnectKey, setReconnectKey] = useState(0);

  useTerminalSession(hostRef, sessionId, setStatus, reconnectKey);

  const disconnected = Boolean(sessionId) && (status === 'closed' || status === 'error');

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-term">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-ink-line bg-ink-2 px-3">
        <span className="flex items-center gap-1.5" aria-hidden>
          <span className="h-2.5 w-2.5 rounded-full bg-critical/80" />
          <span className="h-2.5 w-2.5 rounded-full bg-time/80" />
          <span className="h-2.5 w-2.5 rounded-full bg-green/80" />
        </span>
        <span className="ml-1 font-mono text-[11.5px] text-inv-muted">
          bash — {cluster ?? 'session'}
        </span>
        <span
          className={`ml-auto rounded px-1.5 py-0.5 font-mono text-[10.5px] uppercase tracking-[0.12em] ${STATUS_CLASS[status]}`}
        >
          {STATUS_LABEL[status]}
        </span>
      </div>

      <div className="relative min-h-0 flex-1">
        <div ref={hostRef} className="absolute inset-0 px-2 py-2" />
        {disconnected ? (
          <div
            role="status"
            aria-live="polite"
            className="absolute inset-x-3 bottom-3 z-20 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-ink-line bg-ink-2/95 px-3.5 py-2.5 shadow-lift backdrop-blur"
          >
            <span className="font-mono text-[12px] text-inv">
              Terminal {status === 'error' ? 'connection error' : 'session closed'}.
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setReconnectKey((k) => k + 1)}
                className="rounded-md bg-green px-2.5 py-1 text-[11.5px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-green"
              >
                Reconnect
              </button>
              {onBackHome ? (
                <button
                  type="button"
                  onClick={onBackHome}
                  className="rounded-md border border-ink-line bg-ink px-2.5 py-1 text-[11.5px] font-medium text-inv-muted transition-colors hover:text-inv focus-visible:outline-2 focus-visible:outline-green"
                >
                  Back to home
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
        {sessionId ? null : (
          <div className="absolute inset-0 grid place-items-center bg-term">
            <p className="font-mono text-[12px] text-inv-muted">Waiting for a cluster session…</p>
          </div>
        )}
      </div>
    </section>
  );
}
