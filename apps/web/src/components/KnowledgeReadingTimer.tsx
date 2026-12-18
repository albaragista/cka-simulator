import { useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import {
  getKnowledgeTime,
  tickKnowledgeTime,
  updateKnowledgeTimeSettings,
} from '../lib/api.ts';
import {
  ALLOWED_IDLE_TIMEOUTS,
  DEFAULT_IDLE_TIMEOUT_MS,
  KNOWLEDGE_STATUS_LABEL,
  bindKnowledgeReadingListeners,
  createKnowledgeTimerController,
  formatReadingClock,
  type KnowledgeTimerController,
  type KnowledgeTimerSnapshot,
  type KnowledgeTimerStatus,
} from '../lib/knowledgeTime.ts';
import { useMobileMode } from '../lib/mobileMode.ts';
import type { KnowledgeIdleTimeoutMs } from '../lib/types.ts';

export interface KnowledgeReadingTimerProps {
  /** Current scroll-spy active knowledge entry ID. */
  activeId: string;
  /** Human-readable title for the active knowledge entry. */
  activeTitle?: string;
  /** Container ref for KnowledgeView so clicks inside KnowledgeView count as reading activity. */
  containerRef?: RefObject<HTMLElement | null>;
  /** Bump to re-hydrate persisted totals (e.g. after Drive sync or workspace reset). */
  refreshToken?: number;
  /** Called after a successful server flush or settings update so Drive auto-sync stays current. */
  onProgressChanged?: () => void;
  /** Reports live total reading ms back to KnowledgeView's header summary. */
  onTotalMsChange?: (totalMs: number) => void;
  /** Optional initial snapshot for SSR / deterministic component tests. */
  initialSnapshot?: Partial<KnowledgeTimerSnapshot>;
  /** Optional initial minimized state (defaults to expanded on desktop, compact pill on mobile). */
  initialMinimized?: boolean;
  /** Optional mobile-mode override for deterministic SSR/unit tests. */
  mobileMode?: boolean;
}

const STATUS_DOT_CLASS: Record<KnowledgeTimerStatus, string> = {
  counting: 'bg-green',
  paused_idle: 'bg-caution',
  paused_away: 'bg-inv-muted',
};

const STATUS_TEXT_CLASS: Record<KnowledgeTimerStatus, string> = {
  counting: 'text-emerald-300',
  paused_idle: 'text-amber-300',
  paused_away: 'text-inv-muted',
};

function createInitialSnapshot(
  activeId: string,
  overrides?: Partial<KnowledgeTimerSnapshot>,
): KnowledgeTimerSnapshot {
  const status: KnowledgeTimerStatus = overrides?.status ?? 'counting';
  const normalizedId = activeId.trim() || 'knowledge-overview';
  const byEntryMs = overrides?.byEntryMs ?? {};
  return {
    loading: overrides?.loading ?? true,
    status,
    statusLabel: overrides?.statusLabel ?? KNOWLEDGE_STATUS_LABEL[status],
    totalMs: overrides?.totalMs ?? 0,
    currentEntryId: overrides?.currentEntryId ?? normalizedId,
    currentEntryMs: overrides?.currentEntryMs ?? byEntryMs[normalizedId] ?? 0,
    byEntryMs,
    byDayMs: overrides?.byDayMs ?? {},
    idleTimeoutMs: overrides?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    effectiveIdleTimeoutMs: overrides?.effectiveIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    updatedAt: overrides?.updatedAt ?? null,
    announcement: overrides?.announcement ?? '',
    savingSettings: overrides?.savingSettings ?? false,
    error: overrides?.error ?? null,
  };
}

/**
 * Floating bottom-right Knowledge Reading Running Timer Window.
 *
 * Positioned at `fixed bottom-20 right-6 z-40` above the `Back to top` button
 * (`bottom-6 right-6 z-50`), rendered via portal to `document.body` so ancestor
 * transform animations never trap `position: fixed`.
 */
export function KnowledgeReadingTimer({
  activeId,
  activeTitle,
  containerRef,
  refreshToken = 0,
  onProgressChanged,
  onTotalMsChange,
  initialSnapshot,
  initialMinimized,
  mobileMode,
}: KnowledgeReadingTimerProps) {
  const { isMobileMode: detectedMobileMode } = useMobileMode();
  const isMobileMode = mobileMode ?? detectedMobileMode;
  const [minimized, setMinimized] = useState<boolean>(() => initialMinimized ?? isMobileMode);
  const [snapshot, setSnapshot] = useState<KnowledgeTimerSnapshot>(() =>
    createInitialSnapshot(activeId, initialSnapshot),
  );

  const prevMobileModeRef = useRef(isMobileMode);
  useEffect(() => {
    if (prevMobileModeRef.current === isMobileMode) return;
    prevMobileModeRef.current = isMobileMode;
    setMinimized(isMobileMode);
  }, [isMobileMode]);

  const controllerRef = useRef<KnowledgeTimerController | null>(null);
  const onProgressChangedRef = useRef(onProgressChanged);
  onProgressChangedRef.current = onProgressChanged;
  const onTotalMsChangeRef = useRef(onTotalMsChange);
  onTotalMsChangeRef.current = onTotalMsChange;
  const mountedRefreshRef = useRef(refreshToken);

  useEffect(() => {
    const initialHidden =
      typeof document !== 'undefined' && document.visibilityState === 'hidden';

    const controller = createKnowledgeTimerController({
      initialEntryId: activeId,
      initialHidden,
      getTime: getKnowledgeTime,
      tickTime: tickKnowledgeTime,
      updateSettings: updateKnowledgeTimeSettings,
      onProgressChanged: () => onProgressChangedRef.current?.(),
      onStateChange: (next) => {
        setSnapshot(next);
        onTotalMsChangeRef.current?.(next.totalMs);
      },
    });

    controllerRef.current = controller;
    controller.start();
    const initial = controller.getSnapshot();
    setSnapshot(initial);
    onTotalMsChangeRef.current?.(initial.totalMs);

    const detachListeners =
      typeof window !== 'undefined' && typeof document !== 'undefined'
        ? bindKnowledgeReadingListeners({
            windowTarget: window,
            documentTarget: document,
            containerTarget: containerRef?.current ?? null,
            onActivity: () => controller.recordActivity(),
            onHidden: () => controller.handleVisibilityHidden(),
            onVisible: () => controller.handleVisibilityVisible(),
            onPageHide: () => controller.handlePageHide(),
          })
        : null;

    return () => {
      detachListeners?.();
      controller.dispose();
      controllerRef.current = null;
    };
    // Mount lifecycle only; activeId and refreshToken are synced in dedicated effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    controllerRef.current?.setActiveEntry(activeId);
  }, [activeId]);

  useEffect(() => {
    if (mountedRefreshRef.current === refreshToken) return;
    mountedRefreshRef.current = refreshToken;
    void controllerRef.current?.hydrate();
  }, [refreshToken]);

  const handleSelectIdleTimeout = (nextMs: KnowledgeIdleTimeoutMs) => {
    void controllerRef.current?.setIdleTimeout(nextMs);
  };

  const formattedTotal = formatReadingClock(snapshot.totalMs);
  const formattedCurrent = formatReadingClock(snapshot.currentEntryMs);
  const resourceLabel = activeTitle?.trim() || snapshot.currentEntryId;

  const content = (
    <section
      role="region"
      aria-label="Knowledge reading timer"
      data-testid="knowledge-reading-timer"
      data-status={snapshot.status}
      className={isMobileMode ? 'fixed bottom-20 right-3 z-40' : 'fixed bottom-20 right-6 z-40'}
    >
      {/* Transition-only polite live announcer: never announces 1-second ticks. */}
      <span
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="knowledge-timer-live"
        className="sr-only"
      >
        {snapshot.announcement}
      </span>

      {minimized ? (
        isMobileMode ? (
          <button
            type="button"
            onClick={() => setMinimized(false)}
            aria-expanded={false}
            aria-label="Expand knowledge reading timer"
            data-testid="knowledge-timer-mobile-pill"
            className="inline-flex min-h-[36px] items-center gap-2 rounded-full border border-ink-line bg-ink-2/95 px-3 py-1.5 text-inv shadow-lift backdrop-blur transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-green"
          >
            <span
              aria-hidden="true"
              className={`h-2 w-2 shrink-0 rounded-full ${STATUS_DOT_CLASS[snapshot.status]} ${
                snapshot.status === 'counting' ? 'animate-pulse' : ''
              }`}
            />
            <span className="sr-only">{snapshot.statusLabel}</span>
            <span
              data-testid="knowledge-timer-total"
              className="font-mono text-xs font-semibold tabular-nums text-inv"
            >
              {formattedTotal}
            </span>
          </button>
        ) : (
          <div
            data-testid="knowledge-timer-minimized"
            className="flex items-center gap-2 rounded-full border border-ink-line bg-ink-2/95 px-3 py-1.5 text-inv shadow-lift backdrop-blur"
          >
            <span
              aria-hidden="true"
              className={`h-2 w-2 shrink-0 rounded-full ${STATUS_DOT_CLASS[snapshot.status]} ${
                snapshot.status === 'counting' ? 'animate-pulse' : ''
              }`}
            />
            <span className="sr-only">{snapshot.statusLabel}</span>
            <span
              data-testid="knowledge-timer-total"
              className="font-mono text-xs font-semibold tabular-nums text-inv"
            >
              {formattedTotal}
            </span>
            <button
              type="button"
              onClick={() => setMinimized(false)}
              aria-expanded={false}
              aria-label="Expand knowledge reading timer"
              title="Expand reading timer"
              data-testid="knowledge-timer-toggle"
              className="ml-0.5 grid h-6 w-6 place-items-center rounded-full border border-ink-line bg-ink text-inv-muted transition-colors hover:bg-surface-hover hover:text-inv focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-green"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
                className="h-3.5 w-3.5"
                aria-hidden="true"
              >
                <path d="M18 15l-6-6-6 6" />
              </svg>
            </button>
          </div>
        )
      ) : (
        <div
          data-testid="knowledge-timer-expanded"
          className="w-64 rounded-card border border-ink-line bg-ink-2/95 p-3.5 text-inv shadow-lift backdrop-blur"
        >
          <div className="flex items-center justify-between gap-2 border-b border-ink-line pb-2">
            <div className="flex min-w-0 items-center gap-2">
              <span
                aria-hidden="true"
                className={`h-2 w-2 shrink-0 rounded-full ${STATUS_DOT_CLASS[snapshot.status]} ${
                  snapshot.status === 'counting' ? 'animate-pulse' : ''
                }`}
              />
              <span
                data-testid="knowledge-timer-status"
                className={`truncate font-mono text-[11px] font-semibold uppercase tracking-[0.08em] ${STATUS_TEXT_CLASS[snapshot.status]}`}
              >
                {snapshot.statusLabel}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setMinimized(true)}
              aria-expanded={true}
              aria-label="Minimize knowledge reading timer"
              title="Minimize reading timer"
              data-testid="knowledge-timer-toggle"
              className="grid h-6 w-6 shrink-0 place-items-center rounded-md border border-ink-line bg-ink text-inv-muted transition-colors hover:bg-surface-hover hover:text-inv focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-green"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
                className="h-3.5 w-3.5"
                aria-hidden="true"
              >
                <path d="M6 9l6 6 6-6" />
              </svg>
            </button>
          </div>

          <div className="mt-2.5 space-y-2">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-[11px] font-medium text-inv-muted">Total reading</span>
              <span
                data-testid="knowledge-timer-total"
                className="font-mono text-lg font-semibold leading-none tabular-nums text-inv"
              >
                {formattedTotal}
              </span>
            </div>

            <div className="flex items-baseline justify-between gap-2">
              <span
                className="min-w-0 flex-1 truncate text-[11px] text-inv-muted"
                title={resourceLabel}
              >
                {resourceLabel}
              </span>
              <span
                data-testid="knowledge-timer-current"
                className="shrink-0 font-mono text-xs font-medium tabular-nums text-inv"
              >
                {formattedCurrent}
              </span>
            </div>
          </div>

          {snapshot.status === 'paused_idle' ? (
            <p className="mt-2 rounded-md border border-ink-line bg-ink px-2 py-1 text-[11px] text-inv-muted">
              Scroll, click, or press a key to resume.
            </p>
          ) : null}

          <div className="mt-3 flex items-center justify-between gap-2 border-t border-ink-line pt-2.5">
            <span className="text-[11px] font-medium text-inv-muted">Idle pause</span>
            <div
              role="group"
              aria-label="Idle pause threshold"
              className="inline-flex items-center gap-1"
            >
              {ALLOWED_IDLE_TIMEOUTS.map((timeoutMs) => {
                const minutes = timeoutMs / 60_000;
                const isSelected = snapshot.idleTimeoutMs === timeoutMs;
                return (
                  <button
                    key={timeoutMs}
                    type="button"
                    disabled={snapshot.savingSettings}
                    aria-pressed={isSelected}
                    aria-label={`Idle pause after ${minutes} minutes`}
                    data-testid={`knowledge-timer-idle-${minutes}m`}
                    onClick={() => handleSelectIdleTimeout(timeoutMs)}
                    className={`rounded-md border px-2 py-0.5 font-mono text-[11px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-60 ${
                      isSelected
                        ? 'border-green bg-ink-3 font-semibold text-inv'
                        : 'border-ink-line bg-ink text-inv-muted hover:bg-surface-hover hover:text-inv'
                    }`}
                  >
                    {minutes}m
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </section>
  );

  if (typeof document !== 'undefined') {
    return createPortal(content, document.body);
  }
  return content;
}
