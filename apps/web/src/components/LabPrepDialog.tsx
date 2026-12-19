import { useEffect, useRef, useState } from 'react';

import {
  advanceLabPrepSnapshot,
  computeLabPrepSnapshot,
  formatElapsedSeconds,
  type LabPrepItemStatus,
  type LabPrepPhase,
  type LabPrepSnapshot,
  type LabPrepTarget,
} from '../lib/labPrepProgress.ts';
import type { ExamPrepWire } from '../lib/types.ts';

export interface LabPrepDialogProps {
  target: LabPrepTarget;
  phase?: LabPrepPhase;
  /** Optional server-reported prep state when `SessionView.prep` is available. */
  serverPrep?: ExamPrepWire | null;
  /** Optional deterministic snapshot for SSR/unit tests (disables internal timer). */
  initialSnapshot?: LabPrepSnapshot;
  /** Internal progress tick interval in ms (defaults to 150ms). */
  tickMs?: number;
}

function StatusIcon({ status }: { status: LabPrepItemStatus }) {
  if (status === 'done') {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 16 16"
        fill="none"
        className="h-3.5 w-3.5 shrink-0 text-green"
      >
        <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.5" />
        <path
          d="M5.2 8.2L7.1 10.1L10.9 6.1"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (status === 'active') {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 16 16"
        fill="none"
        className="h-3.5 w-3.5 shrink-0 animate-spin text-green motion-reduce:animate-none"
      >
        <circle cx="8" cy="8" r="6" stroke="currentColor" strokeOpacity="0.28" strokeWidth="1.75" />
        <path
          d="M8 2a6 6 0 0 1 6 6"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      fill="none"
      className="h-3.5 w-3.5 shrink-0 text-inv-muted"
    >
      <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeOpacity="0.45" strokeWidth="1.4" />
      <circle cx="8" cy="8" r="1.5" fill="currentColor" fillOpacity="0.55" />
    </svg>
  );
}

/**
 * Compact, high-visibility preparation modal shown while provisioning a lab or
 * Learning Path session (`POST /api/sessions`).
 *
 * Displays overall scaled percentage, live active-stage subtitle, elapsed time,
 * and itemized per-stage progress bars with individual 0..100% readouts.
 */
export function LabPrepDialog({
  target,
  phase = 'provisioning',
  serverPrep = null,
  initialSnapshot,
  tickMs = 150,
}: LabPrepDialogProps) {
  const targetKey =
    target.kind === 'plan-path' ? `plan-path:${target.labNumber ?? ''}` : `lab:${target.labNumber}`;

  const startedAtRef = useRef<number>(Date.now());
  const hydratingAtRef = useRef<number | null>(phase === 'hydrating' ? Date.now() : null);
  const lastTargetKeyRef = useRef<string>(targetKey);

  const [snapshot, setSnapshot] = useState<LabPrepSnapshot>(
    () =>
      initialSnapshot ??
      computeLabPrepSnapshot({
        target,
        phase,
        elapsedMs: 0,
        hydratingElapsedMs: 0,
        serverPrep,
      }),
  );

  useEffect(() => {
    if (initialSnapshot) {
      setSnapshot(initialSnapshot);
      return;
    }

    if (lastTargetKeyRef.current !== targetKey) {
      lastTargetKeyRef.current = targetKey;
      startedAtRef.current = Date.now();
      hydratingAtRef.current = phase === 'hydrating' ? Date.now() : null;
      setSnapshot(
        computeLabPrepSnapshot({
          target,
          phase,
          elapsedMs: 0,
          hydratingElapsedMs: 0,
          serverPrep,
        }),
      );
    }

    if (phase === 'hydrating' && hydratingAtRef.current === null) {
      hydratingAtRef.current = Date.now();
    }

    const update = () => {
      const now = Date.now();
      const elapsedMs = Math.max(0, now - startedAtRef.current);
      const hydratingElapsedMs =
        hydratingAtRef.current !== null ? Math.max(0, now - hydratingAtRef.current) : 0;
      setSnapshot((prev) =>
        advanceLabPrepSnapshot(prev, {
          target,
          phase,
          elapsedMs,
          hydratingElapsedMs,
          serverPrep,
        }),
      );
    };

    update();
    if (phase === 'ready') return;

    const intervalMs = Number.isFinite(tickMs) && tickMs >= 50 ? Math.floor(tickMs) : 150;
    const timer = setInterval(update, intervalMs);
    return () => {
      clearInterval(timer);
    };
  }, [initialSnapshot, target, targetKey, phase, serverPrep, tickMs]);

  const activeSnapshot = initialSnapshot ?? snapshot;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="lab-prep-dialog-title"
      data-testid="lab-prep-dialog"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-3 backdrop-blur-xs"
    >
      <div className="w-full max-w-sm rounded-xl border border-ink-line bg-ink-2 p-3.5 shadow-lift sm:p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden="true"
              className="grid h-5 w-5 shrink-0 place-items-center rounded bg-green text-[10px] font-bold leading-none text-ink"
            >
              K8s
            </span>
            <h2
              id="lab-prep-dialog-title"
              className="truncate text-sm font-semibold text-inv"
            >
              {activeSnapshot.title}
            </h2>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <span
              data-testid="lab-prep-elapsed"
              className="font-mono text-[11px] tabular-nums text-inv-muted"
            >
              {formatElapsedSeconds(activeSnapshot.elapsedMs)}
            </span>
            <span
              data-testid="lab-prep-overall-percent"
              className="font-mono text-xs font-semibold tabular-nums text-inv"
            >
              {activeSnapshot.overallPercent}%
            </span>
          </div>
        </div>

        <div
          role="progressbar"
          aria-label="Overall lab preparation progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={activeSnapshot.overallPercent}
          data-testid="lab-prep-overall-bar"
          className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-ink-3"
        >
          <div
            className="h-full rounded-full bg-green transition-[width] duration-200 ease-out motion-reduce:transition-none"
            style={{ width: `${activeSnapshot.overallPercent}%` }}
          />
        </div>

        <p
          aria-live="polite"
          data-testid="lab-prep-active-step"
          className="mt-1.5 truncate text-xs text-inv-muted"
        >
          {activeSnapshot.activeDetail}
        </p>

        <ul
          role="list"
          data-testid="lab-prep-items"
          className="mt-2.5 space-y-1"
        >
          {activeSnapshot.items.map((item) => {
            const isActive = item.status === 'active';
            const isPending = item.status === 'pending';
            return (
              <li
                key={item.id}
                role="listitem"
                data-testid={`lab-prep-item-${item.id}`}
                data-status={item.status}
                className={`flex items-center justify-between gap-2 rounded-lg border px-2 py-1 text-xs ${
                  isActive
                    ? 'border-ink-line bg-ink-3/70'
                    : 'border-transparent'
                }`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <StatusIcon status={item.status} />
                  <span
                    className={
                      isPending
                        ? 'truncate text-inv-muted'
                        : 'truncate font-medium text-inv'
                    }
                  >
                    {item.label}
                  </span>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <div
                    aria-hidden="true"
                    className={`h-1 w-12 overflow-hidden rounded-full ${
                      isActive ? 'bg-ink-line' : 'bg-ink-3'
                    }`}
                  >
                    <div
                      data-testid={`lab-prep-item-bar-${item.id}`}
                      className="h-full rounded-full bg-green transition-[width] duration-200 ease-out motion-reduce:transition-none"
                      style={{ width: `${item.percent}%` }}
                    />
                  </div>
                  <span
                    data-testid={`lab-prep-item-percent-${item.id}`}
                    className={`w-8 text-right font-mono text-[11px] tabular-nums ${
                      isPending ? 'text-inv-muted' : 'text-inv'
                    }`}
                  >
                    {item.percent}%
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
