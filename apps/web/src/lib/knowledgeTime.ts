/**
 * Pure state machine, formatters, and DOM listener binder for the Knowledge
 * Reading Running Timer Window.
 *
 * Kept free of React so every timing rule (OS sleep clamp, idle auto-pause,
 * passive scroll resume, visibility/pagehide keepalive flush, 15s periodic
 * flush, >60s delta splitting, and offline retry buffering) can be tested
 * deterministically with fake clocks.
 */

import type { KnowledgeIdleTimeoutMs, KnowledgeReadingTime } from './types.ts';

export type KnowledgeTimerStatus = 'counting' | 'paused_idle' | 'paused_away';

export const KNOWLEDGE_STATUS_LABEL: Record<KnowledgeTimerStatus, string> = {
  counting: 'Counting',
  paused_idle: 'Paused (Idle)',
  paused_away: 'Paused (Away)',
};

export const DEFAULT_IDLE_TIMEOUT_MS: KnowledgeIdleTimeoutMs = 300_000;
export const ALLOWED_IDLE_TIMEOUTS: readonly KnowledgeIdleTimeoutMs[] = [300_000, 600_000];

/** 1-second UI tick cadence. */
export const TICK_INTERVAL_MS = 1_000;
/** Single tick elapsed delta ceiling for OS sleep protection. */
export const MAX_SINGLE_TICK_MS = 5_000;
/** Periodic flush cadence while actively counting. */
export const FLUSH_INTERVAL_MS = 15_000;
/** Backend contract cap per POST /api/study/knowledge-time/tick call. */
export const MAX_TICK_DELTA_MS = 60_000;
/** Safe in-memory cap for buffered offline deltas (1 hour). */
export const MAX_BUFFERED_OFFLINE_MS = 3_600_000;
/** Minimum throttle interval for passive scroll / wheel / touchmove listeners. */
export const ACTIVITY_THROTTLE_MS = 500;

const READING_KEYS = new Set([
  'ArrowDown',
  'ArrowUp',
  'PageDown',
  'PageUp',
  ' ',
  'Space',
  'Spacebar',
]);

/** Returns true if a keyboard event key/code represents a reading navigation key. */
export function isReadingKey(key: string, code?: string): boolean {
  return READING_KEYS.has(key) || code === 'Space';
}

/**
 * Format reading duration as `MM:SS` under one hour and `HH:MM:SS` at or above
 * one hour. Negative / non-finite values clamp to `00:00`.
 */
export function formatReadingClock(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '00:00';
  const totalSeconds = Math.floor(ms / 1_000);
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hours > 0) {
    return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${pad(minutes)}:${pad(seconds)}`;
}

/** Always format reading duration as `HH:MM:SS`, clamped at `00:00:00`. */
export function formatReadingDurationHMS(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '00:00:00';
  const totalSeconds = Math.floor(ms / 1_000);
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

/** Calendar day (`YYYY-MM-DD`) in Asia/Shanghai matching backend `summary.ts`. */
export function shanghaiDay(now: Date | number = new Date()): string {
  const date = typeof now === 'number' ? new Date(now) : now;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/**
 * Format Usage & Settings knowledge reading KPI using optional `knowledgeHours`
 * and `knowledgeMinutes` from `GET /api/usage`.
 */
export function formatKnowledgeUsageMetric(
  knowledgeHours?: number,
  knowledgeMinutes?: number,
): { primary: string; detail?: string } {
  const hasHours = typeof knowledgeHours === 'number' && Number.isFinite(knowledgeHours);
  const hasMinutes = typeof knowledgeMinutes === 'number' && Number.isFinite(knowledgeMinutes);

  if (hasHours) {
    const roundedHours = Math.round(Math.max(0, knowledgeHours) * 10) / 10;
    return {
      primary: `${roundedHours.toFixed(1)}h`,
      ...(hasMinutes ? { detail: `${Math.max(0, Math.round(knowledgeMinutes))}m` } : {}),
    };
  }

  if (hasMinutes) {
    const mins = Math.max(0, Math.round(knowledgeMinutes));
    const roundedHours = Math.round((mins / 60) * 10) / 10;
    return {
      primary: `${roundedHours.toFixed(1)}h`,
      detail: `${mins}m`,
    };
  }

  return { primary: '0.0h' };
}

/**
 * Clamp a single 1s UI tick elapsed delta for OS sleep protection.
 * If the gap exceeds `effectiveIdleTimeoutMs`, signals `sleepDetected` and
 * yields `deltaMs: 0` so sleep time is never counted.
 */
export function clampTickDelta(
  rawElapsedMs: number,
  effectiveIdleTimeoutMs: number,
  maxSingleTickMs: number = MAX_SINGLE_TICK_MS,
): { deltaMs: number; sleepDetected: boolean } {
  if (!Number.isFinite(rawElapsedMs) || rawElapsedMs <= 0) {
    return { deltaMs: 0, sleepDetected: false };
  }
  const safeTimeout = Math.max(1, effectiveIdleTimeoutMs);
  if (rawElapsedMs > safeTimeout) {
    return { deltaMs: 0, sleepDetected: true };
  }
  return {
    deltaMs: Math.min(Math.round(rawElapsedMs), maxSingleTickMs),
    sleepDetected: false,
  };
}

/** Split an arbitrary positive delta into integer chunks of `1..maxChunkMs`. */
export function splitDeltaChunks(
  deltaMs: number,
  maxChunkMs: number = MAX_TICK_DELTA_MS,
): number[] {
  if (!Number.isFinite(deltaMs) || deltaMs < 1) return [];
  const cap = Math.max(1, Math.floor(maxChunkMs));
  let remaining = Math.floor(deltaMs);
  const chunks: number[] = [];
  while (remaining > 0) {
    const chunk = Math.min(remaining, cap);
    chunks.push(chunk);
    remaining -= chunk;
  }
  return chunks;
}

export interface PendingDeltaBucket {
  entryId: string;
  day: string;
  deltaMs: number;
}

function normalizeEntryId(entryId: string): string {
  const trimmed = entryId.trim();
  return trimmed.length > 0 ? trimmed : 'knowledge-overview';
}

function sumBuckets(buckets: readonly PendingDeltaBucket[]): number {
  let total = 0;
  for (const b of buckets) total += b.deltaMs;
  return total;
}

function appendBucket(
  queue: PendingDeltaBucket[],
  entryId: string,
  day: string,
  deltaMs: number,
  maxBufferedMs: number,
): number {
  const intDelta = Math.floor(deltaMs);
  if (intDelta <= 0) return 0;
  const used = sumBuckets(queue);
  const allowed = Math.min(intDelta, Math.max(0, maxBufferedMs - used));
  if (allowed <= 0) return 0;
  const last = queue[queue.length - 1];
  if (last && last.entryId === entryId && last.day === day) {
    last.deltaMs += allowed;
  } else {
    queue.push({ entryId, day, deltaMs: allowed });
  }
  return allowed;
}

function mergeFrontBuckets(
  failed: PendingDeltaBucket[],
  existing: PendingDeltaBucket[],
  maxBufferedMs: number,
): PendingDeltaBucket[] {
  const next: PendingDeltaBucket[] = [];
  for (const bucket of [...failed, ...existing]) {
    appendBucket(next, bucket.entryId, bucket.day, bucket.deltaMs, maxBufferedMs);
  }
  return next;
}

export interface KnowledgeTimerSnapshot {
  loading: boolean;
  status: KnowledgeTimerStatus;
  statusLabel: string;
  totalMs: number;
  currentEntryId: string;
  currentEntryMs: number;
  byEntryMs: Record<string, number>;
  byDayMs: Record<string, number>;
  idleTimeoutMs: KnowledgeIdleTimeoutMs;
  effectiveIdleTimeoutMs: number;
  updatedAt: string | null;
  /** Transition-only polite announcement: '', 'Paused (Idle)', 'Paused (Away)', or 'Resumed'. */
  announcement: string;
  savingSettings: boolean;
  error: string | null;
}

export interface KnowledgeTimerControllerOptions {
  initialEntryId: string;
  initialHidden?: boolean;
  getTime: () => Promise<KnowledgeReadingTime>;
  tickTime: (
    body: { deltaMs: number; entryId: string; day: string },
    options?: { keepalive?: boolean },
  ) => Promise<KnowledgeReadingTime>;
  updateSettings: (idleTimeoutMs: KnowledgeIdleTimeoutMs) => Promise<KnowledgeReadingTime>;
  onProgressChanged?: () => void;
  onStateChange?: (snapshot: KnowledgeTimerSnapshot) => void;
  now?: () => number;
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (handle: ReturnType<typeof setInterval>) => void;
  flushIntervalMs?: number;
  maxBufferedOfflineMs?: number;
}

export interface KnowledgeTimerController {
  start(): void;
  hydrate(): Promise<void>;
  tick(): void;
  recordActivity(): void;
  setActiveEntry(nextEntryId: string): void;
  handleVisibilityHidden(): void;
  handleVisibilityVisible(): void;
  handlePageHide(): void;
  setIdleTimeout(idleTimeoutMs: KnowledgeIdleTimeoutMs): Promise<void>;
  flush(options?: { keepalive?: boolean }): Promise<void>;
  getSnapshot(): KnowledgeTimerSnapshot;
  dispose(): void;
}

export function createKnowledgeTimerController(
  options: KnowledgeTimerControllerOptions,
): KnowledgeTimerController {
  const now = options.now ?? (() => Date.now());
  const setIntervalFn = options.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
  const clearIntervalFn = options.clearIntervalFn ?? ((h) => clearInterval(h));
  const flushIntervalMs = options.flushIntervalMs ?? FLUSH_INTERVAL_MS;
  const maxBufferedOfflineMs = options.maxBufferedOfflineMs ?? MAX_BUFFERED_OFFLINE_MS;

  let serverTotalMs = 0;
  let serverByEntryMs: Record<string, number> = {};
  let serverByDayMs: Record<string, number> = {};
  let idleTimeoutMs: KnowledgeIdleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS;
  let effectiveIdleTimeoutMs: number = DEFAULT_IDLE_TIMEOUT_MS;
  let updatedAt: string | null = null;

  let loading = true;
  let status: KnowledgeTimerStatus = options.initialHidden ? 'paused_away' : 'counting';
  let currentEntryId = normalizeEntryId(options.initialEntryId);
  let announcement = '';
  let savingSettings = false;
  let error: string | null = null;

  let pendingQueue: PendingDeltaBucket[] = [];
  let inFlightQueue: PendingDeltaBucket[] = [];
  let normalFlushInFlight = false;
  let queuedImmediateFlush = false;

  const startedAt = now();
  let lastTickAt = startedAt;
  let lastActivityAt = startedAt;
  let lastFlushAt = startedAt;

  let intervalHandle: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  function buildSnapshot(): KnowledgeTimerSnapshot {
    const byEntryMs: Record<string, number> = { ...serverByEntryMs };
    const byDayMs: Record<string, number> = { ...serverByDayMs };
    let extraTotal = 0;

    for (const bucket of inFlightQueue) {
      extraTotal += bucket.deltaMs;
      byEntryMs[bucket.entryId] = (byEntryMs[bucket.entryId] ?? 0) + bucket.deltaMs;
      byDayMs[bucket.day] = (byDayMs[bucket.day] ?? 0) + bucket.deltaMs;
    }
    for (const bucket of pendingQueue) {
      extraTotal += bucket.deltaMs;
      byEntryMs[bucket.entryId] = (byEntryMs[bucket.entryId] ?? 0) + bucket.deltaMs;
      byDayMs[bucket.day] = (byDayMs[bucket.day] ?? 0) + bucket.deltaMs;
    }

    const totalMs = serverTotalMs + extraTotal;
    return {
      loading,
      status,
      statusLabel: KNOWLEDGE_STATUS_LABEL[status],
      totalMs,
      currentEntryId,
      currentEntryMs: byEntryMs[currentEntryId] ?? 0,
      byEntryMs,
      byDayMs,
      idleTimeoutMs,
      effectiveIdleTimeoutMs,
      updatedAt,
      announcement,
      savingSettings,
      error,
    };
  }

  function emit(): void {
    options.onStateChange?.(buildSnapshot());
  }

  function applyServerState(data: KnowledgeReadingTime): void {
    serverTotalMs = Math.max(0, data.totalMs);
    serverByEntryMs = { ...data.byEntryMs };
    serverByDayMs = { ...data.byDayMs };
    if (data.idleTimeoutMs === 300_000 || data.idleTimeoutMs === 600_000) {
      idleTimeoutMs = data.idleTimeoutMs;
    }
    if (typeof data.effectiveIdleTimeoutMs === 'number' && data.effectiveIdleTimeoutMs > 0) {
      effectiveIdleTimeoutMs = data.effectiveIdleTimeoutMs;
    } else {
      effectiveIdleTimeoutMs = idleTimeoutMs;
    }
    updatedAt = data.updatedAt ?? null;
  }

  function transitionTo(nextStatus: KnowledgeTimerStatus): boolean {
    if (status === nextStatus) return false;
    status = nextStatus;
    if (nextStatus === 'paused_idle') {
      announcement = KNOWLEDGE_STATUS_LABEL.paused_idle;
    } else if (nextStatus === 'paused_away') {
      announcement = KNOWLEDGE_STATUS_LABEL.paused_away;
    } else {
      announcement = 'Resumed';
    }
    return true;
  }

  function expandToChunks(buckets: PendingDeltaBucket[]): PendingDeltaBucket[] {
    const expanded: PendingDeltaBucket[] = [];
    for (const b of buckets) {
      for (const deltaMs of splitDeltaChunks(b.deltaMs, MAX_TICK_DELTA_MS)) {
        expanded.push({ entryId: b.entryId, day: b.day, deltaMs });
      }
    }
    return expanded;
  }

  async function flush(flushOptions: { keepalive?: boolean } = {}): Promise<void> {
    const keepalive = Boolean(flushOptions.keepalive);
    if (pendingQueue.length === 0) return;

    if (keepalive) {
      const chunks = expandToChunks(pendingQueue);
      pendingQueue = [];
      lastFlushAt = now();
      if (chunks.length === 0) return;

      // Fire keepalive requests immediately without waiting sequentially so the
      // browser captures all payloads before pagehide / unmount completes.
      inFlightQueue = [...inFlightQueue, ...chunks];
      const requests = chunks.map((chunk) =>
        options
          .tickTime(chunk, { keepalive: true })
          .then((res) => ({ ok: true as const, chunk, res }))
          .catch(() => ({ ok: false as const, chunk })),
      );
      const results = await Promise.all(requests);
      const failed: PendingDeltaBucket[] = [];
      let latestRes: KnowledgeReadingTime | null = null;
      for (const outcome of results) {
        const idx = inFlightQueue.indexOf(outcome.chunk);
        if (idx >= 0) inFlightQueue.splice(idx, 1);
        if (outcome.ok) {
          latestRes = outcome.res;
        } else {
          failed.push(outcome.chunk);
        }
      }
      if (latestRes) {
        applyServerState(latestRes);
        error = null;
        options.onProgressChanged?.();
      }
      if (failed.length > 0 && !disposed) {
        pendingQueue = mergeFrontBuckets(failed, pendingQueue, maxBufferedOfflineMs);
      }
      if (!disposed) emit();
      return;
    }

    if (normalFlushInFlight) {
      queuedImmediateFlush = true;
      return;
    }
    normalFlushInFlight = true;
    queuedImmediateFlush = false;
    lastFlushAt = now();

    const chunks = expandToChunks(pendingQueue);
    pendingQueue = [];
    if (chunks.length === 0) {
      normalFlushInFlight = false;
      return;
    }

    inFlightQueue = [...inFlightQueue, ...chunks];
    let anySucceeded = false;
    const failed: PendingDeltaBucket[] = [];

    try {
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i]!;
        try {
          const res = await options.tickTime(chunk, { keepalive: false });
          const idx = inFlightQueue.indexOf(chunk);
          if (idx >= 0) inFlightQueue.splice(idx, 1);
          applyServerState(res);
          error = null;
          anySucceeded = true;
        } catch (cause) {
          // Stop on first failure and return this chunk + remaining chunks to
          // pendingQueue so the timer continues smoothly and retries next cycle.
          for (let j = i; j < chunks.length; j++) {
            const rem = chunks[j]!;
            const idx = inFlightQueue.indexOf(rem);
            if (idx >= 0) inFlightQueue.splice(idx, 1);
            failed.push(rem);
          }
          error = cause instanceof Error ? cause.message : 'Failed to save reading time';
          break;
        }
      }
    } finally {
      normalFlushInFlight = false;
      if (failed.length > 0 && !disposed) {
        pendingQueue = mergeFrontBuckets(failed, pendingQueue, maxBufferedOfflineMs);
        queuedImmediateFlush = false;
      }
      if (anySucceeded) {
        options.onProgressChanged?.();
      }
      if (!disposed) emit();
      if (queuedImmediateFlush && failed.length === 0 && pendingQueue.length > 0 && !disposed) {
        queuedImmediateFlush = false;
        void flush({ keepalive: false });
      }
    }
  }

  function settlePartialElapsed(currentNow: number): void {
    if (status !== 'counting') return;
    const prevTickAt = lastTickAt;
    const rawElapsed = Math.max(0, currentNow - prevTickAt);
    lastTickAt = currentNow;
    if (rawElapsed <= 0) return;

    const { deltaMs, sleepDetected } = clampTickDelta(rawElapsed, effectiveIdleTimeoutMs);
    if (sleepDetected || deltaMs <= 0) return;

    const prevIdleFor = Math.max(0, prevTickAt - lastActivityAt);
    const remainingBeforeIdle = Math.max(0, effectiveIdleTimeoutMs - prevIdleFor);
    const credit = Math.min(deltaMs, remainingBeforeIdle);
    if (credit > 0) {
      appendBucket(pendingQueue, currentEntryId, shanghaiDay(currentNow), credit, maxBufferedOfflineMs);
    }
  }

  function tick(): void {
    if (disposed) return;
    const currentNow = now();
    if (status !== 'counting') {
      lastTickAt = currentNow;
      return;
    }

    const prevTickAt = lastTickAt;
    const rawElapsed = Math.max(0, currentNow - prevTickAt);
    lastTickAt = currentNow;

    const { deltaMs, sleepDetected } = clampTickDelta(rawElapsed, effectiveIdleTimeoutMs);
    if (sleepDetected) {
      // OS wake after a gap longer than idle threshold: pause without adding sleep time.
      transitionTo('paused_idle');
      emit();
      void flush({ keepalive: false });
      return;
    }

    const idleFor = Math.max(0, currentNow - lastActivityAt);
    const prevIdleFor = Math.max(0, prevTickAt - lastActivityAt);
    const hitIdle = idleFor >= effectiveIdleTimeoutMs;

    if (deltaMs > 0) {
      const credit = hitIdle
        ? Math.min(deltaMs, Math.max(0, effectiveIdleTimeoutMs - prevIdleFor))
        : deltaMs;
      if (credit > 0) {
        appendBucket(pendingQueue, currentEntryId, shanghaiDay(currentNow), credit, maxBufferedOfflineMs);
      }
    }

    if (hitIdle) {
      transitionTo('paused_idle');
      emit();
      void flush({ keepalive: false });
      return;
    }

    emit();

    const pendingTotal = sumBuckets(pendingQueue);
    if (pendingTotal > 0 && currentNow - lastFlushAt >= flushIntervalMs) {
      void flush({ keepalive: false });
    }
  }

  function recordActivity(): void {
    if (disposed) return;
    const currentNow = now();
    lastActivityAt = currentNow;
    if (status === 'paused_idle') {
      lastTickAt = currentNow;
      lastFlushAt = currentNow;
      transitionTo('counting');
      emit();
    }
  }

  function setActiveEntry(nextEntryId: string): void {
    if (disposed) return;
    const normalized = normalizeEntryId(nextEntryId);
    if (normalized === currentEntryId) return;

    const currentNow = now();
    if (status === 'counting') {
      settlePartialElapsed(currentNow);
    }
    const hadPending = pendingQueue.length > 0;
    if (hadPending) {
      void flush({ keepalive: false });
    }
    currentEntryId = normalized;
    emit();
  }

  function handleVisibilityHidden(): void {
    if (disposed) return;
    const currentNow = now();
    if (status === 'counting') {
      settlePartialElapsed(currentNow);
    }
    const changed = transitionTo('paused_away');
    if (changed) emit();
    void flush({ keepalive: true });
  }

  function handleVisibilityVisible(): void {
    if (disposed) return;
    const currentNow = now();
    if (status === 'paused_away') {
      lastTickAt = currentNow;
      lastActivityAt = currentNow;
      lastFlushAt = currentNow;
      transitionTo('counting');
      emit();
    }
  }

  function handlePageHide(): void {
    handleVisibilityHidden();
  }

  async function hydrate(): Promise<void> {
    if (disposed) return;
    try {
      const data = await options.getTime();
      if (disposed) return;
      applyServerState(data);
      error = null;
    } catch (cause) {
      if (disposed) return;
      error = cause instanceof Error ? cause.message : 'Could not load reading time';
    } finally {
      if (!disposed) {
        loading = false;
        emit();
      }
    }
  }

  async function setIdleTimeout(nextMs: KnowledgeIdleTimeoutMs): Promise<void> {
    if (disposed) return;
    if (nextMs !== 300_000 && nextMs !== 600_000) return;

    const previousIdle = idleTimeoutMs;
    const previousEffective = effectiveIdleTimeoutMs;
    const currentNow = now();
    lastActivityAt = currentNow;

    idleTimeoutMs = nextMs;
    if (effectiveIdleTimeoutMs === previousIdle) {
      effectiveIdleTimeoutMs = nextMs;
    }
    savingSettings = true;
    error = null;
    emit();

    try {
      const res = await options.updateSettings(nextMs);
      if (disposed) return;
      applyServerState(res);
      savingSettings = false;
      error = null;
      emit();
      options.onProgressChanged?.();
    } catch (cause) {
      if (disposed) return;
      idleTimeoutMs = previousIdle;
      effectiveIdleTimeoutMs = previousEffective;
      savingSettings = false;
      error = cause instanceof Error ? cause.message : 'Failed to update idle timeout';
      emit();
    }
  }

  function start(): void {
    if (disposed || intervalHandle !== null) return;
    const currentNow = now();
    lastTickAt = currentNow;
    lastActivityAt = currentNow;
    lastFlushAt = currentNow;
    intervalHandle = setIntervalFn(() => {
      tick();
    }, TICK_INTERVAL_MS);
    void hydrate();
  }

  function dispose(): void {
    if (disposed) return;
    const currentNow = now();
    if (status === 'counting') {
      settlePartialElapsed(currentNow);
    }
    disposed = true;
    if (intervalHandle !== null) {
      clearIntervalFn(intervalHandle);
      intervalHandle = null;
    }
    if (pendingQueue.length > 0) {
      void flush({ keepalive: true });
    }
  }

  return {
    start,
    hydrate,
    tick,
    recordActivity,
    setActiveEntry,
    handleVisibilityHidden,
    handleVisibilityVisible,
    handlePageHide,
    setIdleTimeout,
    flush,
    getSnapshot: buildSnapshot,
    dispose,
  };
}

export interface EventTargetLike {
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ): void;
}

export interface DocumentLike extends EventTargetLike {
  readonly visibilityState: string;
}

export interface BindKnowledgeListenersOptions {
  windowTarget: EventTargetLike;
  documentTarget: DocumentLike;
  containerTarget?: EventTargetLike | null;
  onActivity: () => void;
  onHidden: () => void;
  onVisible: () => void;
  onPageHide: () => void;
  now?: () => number;
  throttleMs?: number;
}

/**
 * Bind passive scroll/wheel/touchmove (throttled >= 500 ms), reading keyboard
 * navigation keys, clicks inside KnowledgeView, visibilitychange, and pagehide.
 * Returns a cleanup callback that detaches all listeners cleanly.
 */
export function bindKnowledgeReadingListeners(
  options: BindKnowledgeListenersOptions,
): () => void {
  const now = options.now ?? (() => Date.now());
  const throttleMs = Math.max(ACTIVITY_THROTTLE_MS, options.throttleMs ?? ACTIVITY_THROTTLE_MS);
  let lastThrottledAt = -Infinity;

  const onPassiveScrollActivity: EventListener = () => {
    const currentNow = now();
    if (currentNow - lastThrottledAt < throttleMs) return;
    lastThrottledAt = currentNow;
    options.onActivity();
  };

  const onKeyDown: EventListener = (event) => {
    const kb = event as KeyboardEvent;
    if (isReadingKey(kb.key, kb.code)) {
      options.onActivity();
    }
  };

  const onContainerClick: EventListener = () => {
    options.onActivity();
  };

  const onVisibilityChange: EventListener = () => {
    if (options.documentTarget.visibilityState === 'hidden') {
      options.onHidden();
    } else {
      options.onVisible();
    }
  };

  const onPageHide: EventListener = () => {
    options.onPageHide();
  };

  options.windowTarget.addEventListener('scroll', onPassiveScrollActivity, {
    passive: true,
    capture: true,
  });
  options.windowTarget.addEventListener('wheel', onPassiveScrollActivity, { passive: true });
  options.windowTarget.addEventListener('touchmove', onPassiveScrollActivity, { passive: true });
  options.windowTarget.addEventListener('keydown', onKeyDown);
  options.windowTarget.addEventListener('pagehide', onPageHide);
  options.documentTarget.addEventListener('visibilitychange', onVisibilityChange);
  options.containerTarget?.addEventListener('click', onContainerClick, { passive: true });

  return () => {
    options.windowTarget.removeEventListener('scroll', onPassiveScrollActivity, { capture: true });
    options.windowTarget.removeEventListener('wheel', onPassiveScrollActivity);
    options.windowTarget.removeEventListener('touchmove', onPassiveScrollActivity);
    options.windowTarget.removeEventListener('keydown', onKeyDown);
    options.windowTarget.removeEventListener('pagehide', onPageHide);
    options.documentTarget.removeEventListener('visibilitychange', onVisibilityChange);
    options.containerTarget?.removeEventListener('click', onContainerClick);
  };
}
