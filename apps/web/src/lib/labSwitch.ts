/**
 * Pure, React-free controllers and helpers for frontend lab-switch ordering,
 * preparing-tab gating, and overlapping async request cancellation.
 */

import { isLockscreenRequiredError, type ApiRequestError } from './api.ts';
import type { SessionSummaryWire, SessionView } from './types.ts';

/** True when a caught error came from an aborted fetch / AbortController. */
export function isAbortError(cause: unknown): boolean {
  if (!cause || typeof cause !== 'object') return false;
  return (cause as { name?: unknown }).name === 'AbortError';
}

/** True when a session tab is still provisioning and must not be selected. */
export function isSessionTabPreparing(session: Pick<SessionSummaryWire, 'status'>): boolean {
  return session.status === 'preparing';
}

/** Whether a session tab button may be activated by click or keyboard. */
export function isSessionTabSelectable(
  session: Pick<SessionSummaryWire, 'id' | 'status'>,
  currentSessionId: string,
  switchingId: string | null,
): boolean {
  if (session.id === currentSessionId) return false;
  if (isSessionTabPreparing(session)) return false;
  if (switchingId === session.id) return false;
  return true;
}

/** True when a fetched SessionView is ready to be opened in the workspace. */
export function canOpenSessionView(view: Pick<SessionView, 'status'>): boolean {
  return view.status !== 'preparing';
}

export interface LatestRequestTicket {
  readonly seq: number;
  readonly signal: AbortSignal;
  isCurrent(): boolean;
}

export interface LatestRequestGuard {
  next(): LatestRequestTicket;
  invalidate(): void;
  dispose(): void;
}

/**
 * Monotonic sequence + AbortController guard so an older overlapping fetch
 * response can never overwrite state written by a newer request or after unmount.
 */
export function createLatestRequestGuard(): LatestRequestGuard {
  let seq = 0;
  let disposed = false;
  let controller: AbortController | null = null;

  const abortActive = (): void => {
    if (controller) {
      controller.abort();
      controller = null;
    }
  };

  return {
    next(): LatestRequestTicket {
      abortActive();
      seq += 1;
      const ticketSeq = seq;
      const ticketController = new AbortController();
      if (disposed) {
        ticketController.abort();
      } else {
        controller = ticketController;
      }
      return {
        seq: ticketSeq,
        signal: ticketController.signal,
        isCurrent(): boolean {
          return !disposed && ticketSeq === seq && !ticketController.signal.aborted;
        },
      };
    },
    invalidate(): void {
      seq += 1;
      abortActive();
    },
    dispose(): void {
      disposed = true;
      seq += 1;
      abortActive();
    },
  };
}

export interface LabSwitchState {
  selectedLab: number | null;
  confirmedLab: number | null;
  inFlightLab: number | null;
  pendingLab: number | null;
  error: string | null;
  failedLab: number | null;
}

export interface LabSwitchControllerOptions {
  initialLab: number | null;
  persistToServer: boolean;
  patchExercise: (exerciseNumber: number) => Promise<SessionView>;
  onConfirmed?: (updated: SessionView, confirmedLab: number) => void;
  onSessionLost?: () => void;
}

export interface LabSwitchController {
  getState(): LabSwitchState;
  subscribe(listener: (state: LabSwitchState) => void): () => void;
  selectLab(nextLab: number): Promise<void>;
  retryFailed(): Promise<void>;
  clearError(): void;
  syncInitialLab(nextLab: number | null): void;
  dispose(): void;
}

function formatPatchError(cause: unknown, targetLab: number): string {
  const detail =
    cause instanceof Error && cause.message.trim().length > 0 ? cause.message.trim() : '';
  return detail
    ? `Could not switch to Lab ${targetLab}: ${detail}`
    : `Could not switch to Lab ${targetLab}.`;
}

/**
 * Serializes same-session `PATCH /api/sessions/:id` exercise switches so rapid
 * A -> B -> A selections never issue overlapping PATCH calls, intermediate
 * responses never clobber a newer desired selection, the final target (A) is
 * always persisted, and errors surface cleanly with rollback to confirmed state.
 */
export function createLabSwitchController(
  options: LabSwitchControllerOptions,
): LabSwitchController {
  const { initialLab, persistToServer, patchExercise, onConfirmed, onSessionLost } = options;

  let state: LabSwitchState = {
    selectedLab: initialLab,
    confirmedLab: initialLab,
    inFlightLab: null,
    pendingLab: null,
    error: null,
    failedLab: null,
  };
  let disposed = false;
  let draining = false;
  let drainPromise: Promise<void> | null = null;
  const listeners = new Set<(next: LabSwitchState) => void>();

  const emit = (next: LabSwitchState): void => {
    if (disposed) return;
    state = next;
    for (const listener of [...listeners]) {
      listener(state);
    }
  };

  const drainQueue = async (): Promise<void> => {
    if (draining) return;
    draining = true;
    try {
      while (!disposed && state.pendingLab !== null) {
        const target = state.pendingLab;
        emit({
          ...state,
          inFlightLab: target,
          pendingLab: null,
        });

        try {
          const updated = await patchExercise(target);
          if (disposed) break;
          const serverLab =
            typeof updated?.exerciseNumber === 'number' && Number.isInteger(updated.exerciseNumber)
              ? updated.exerciseNumber
              : target;

          if (state.pendingLab !== null) {
            // A newer selection arrived while this PATCH was in flight; never
            // clobber `selectedLab` with the intermediate server response.
            if (state.pendingLab === serverLab) {
              emit({
                ...state,
                selectedLab: serverLab,
                confirmedLab: serverLab,
                inFlightLab: null,
                pendingLab: null,
                error: null,
                failedLab: null,
              });
              onConfirmed?.(updated, serverLab);
              break;
            }
            emit({
              ...state,
              confirmedLab: serverLab,
              inFlightLab: null,
              error: null,
              failedLab: null,
            });
            onConfirmed?.(updated, serverLab);
            continue;
          }

          emit({
            ...state,
            selectedLab: serverLab,
            confirmedLab: serverLab,
            inFlightLab: null,
            pendingLab: null,
            error: null,
            failedLab: null,
          });
          onConfirmed?.(updated, serverLab);
          break;
        } catch (cause: unknown) {
          if (disposed) break;
          if (isLockscreenRequiredError(cause)) {
            emit({
              ...state,
              selectedLab: state.confirmedLab,
              inFlightLab: null,
              pendingLab: null,
              error: null,
              failedLab: null,
            });
            break;
          }
          if (Boolean((cause as ApiRequestError | null | undefined)?.sessionsLost)) {
            emit({
              ...state,
              selectedLab: state.confirmedLab,
              inFlightLab: null,
              pendingLab: null,
              error: formatPatchError(cause, target),
              failedLab: target,
            });
            onSessionLost?.();
            break;
          }
          if (state.pendingLab !== null) {
            // Continue draining so the user's newer queued target (e.g. A in
            // A -> B -> A) still runs to reconcile server state.
            emit({
              ...state,
              inFlightLab: null,
            });
            continue;
          }
          emit({
            ...state,
            selectedLab: state.confirmedLab,
            inFlightLab: null,
            pendingLab: null,
            error: formatPatchError(cause, target),
            failedLab: target,
          });
          break;
        }
      }
    } finally {
      draining = false;
      drainPromise = null;
    }
  };

  const selectLab = (nextLab: number): Promise<void> => {
    if (disposed || !Number.isInteger(nextLab) || nextLab <= 0) {
      return Promise.resolve();
    }

    if (!persistToServer) {
      emit({
        ...state,
        selectedLab: nextLab,
        confirmedLab: nextLab,
        error: null,
        failedLab: null,
      });
      return Promise.resolve();
    }

    if (!draining) {
      if (nextLab === state.confirmedLab) {
        emit({
          ...state,
          selectedLab: nextLab,
          error: null,
          failedLab: null,
        });
        return Promise.resolve();
      }
      emit({
        ...state,
        selectedLab: nextLab,
        pendingLab: nextLab,
        error: null,
        failedLab: null,
      });
      drainPromise = drainQueue();
      return drainPromise;
    }

    const nextPending = nextLab === state.inFlightLab ? null : nextLab;
    emit({
      ...state,
      selectedLab: nextLab,
      pendingLab: nextPending,
      error: null,
      failedLab: null,
    });
    return drainPromise ?? Promise.resolve();
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    selectLab,
    retryFailed(): Promise<void> {
      if (disposed || state.failedLab === null) {
        return Promise.resolve();
      }
      return selectLab(state.failedLab);
    },
    clearError(): void {
      if (disposed) return;
      emit({
        ...state,
        error: null,
        failedLab: null,
      });
    },
    syncInitialLab(nextLab: number | null): void {
      if (
        disposed ||
        draining ||
        state.inFlightLab !== null ||
        state.pendingLab !== null ||
        nextLab === null ||
        nextLab === state.selectedLab
      ) {
        return;
      }
      void selectLab(nextLab);
    },
    dispose(): void {
      disposed = true;
      listeners.clear();
    },
  };
}

export interface TabSwitchState {
  switchingId: string | null;
  error: string | null;
}

export interface TabSwitchControllerOptions {
  currentSessionId: string;
  fetchSession: (target: SessionSummaryWire, signal: AbortSignal) => Promise<SessionView>;
  onSwitch: (view: SessionView) => void;
  onRefreshSessions?: () => void;
}

export interface TabSwitchController {
  getState(): TabSwitchState;
  subscribe(listener: (state: TabSwitchState) => void): () => void;
  selectTab(target: SessionSummaryWire): Promise<boolean>;
  clearError(): void;
  dispose(): void;
}

/**
 * Guards overlapping session-tab fetch requests with monotonic sequence tracking
 * and AbortController cancellation so slow/stale tab fetches never overwrite a
 * newer active tab or switch after unmount.
 */
export function createTabSwitchController(
  options: TabSwitchControllerOptions,
): TabSwitchController {
  const { currentSessionId, fetchSession, onSwitch, onRefreshSessions } = options;
  const guard = createLatestRequestGuard();
  let state: TabSwitchState = { switchingId: null, error: null };
  let disposed = false;
  const listeners = new Set<(next: TabSwitchState) => void>();

  const emit = (next: TabSwitchState): void => {
    if (disposed) return;
    state = next;
    for (const listener of [...listeners]) {
      listener(state);
    }
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async selectTab(target: SessionSummaryWire): Promise<boolean> {
      if (disposed || target.id === currentSessionId || isSessionTabPreparing(target)) {
        return false;
      }

      const ticket = guard.next();
      emit({ switchingId: target.id, error: null });

      try {
        const view = await fetchSession(target, ticket.signal);
        if (!ticket.isCurrent()) {
          return false;
        }
        if (!canOpenSessionView(view)) {
          emit({ switchingId: null, error: null });
          onRefreshSessions?.();
          return false;
        }
        emit({ switchingId: null, error: null });
        onSwitch(view);
        return true;
      } catch (cause: unknown) {
        if (!ticket.isCurrent() || isAbortError(cause)) {
          return false;
        }
        if (isLockscreenRequiredError(cause)) {
          emit({ switchingId: null, error: null });
          return false;
        }
        const message =
          cause instanceof Error && cause.message.trim().length > 0
            ? cause.message.trim()
            : 'Could not switch session tab.';
        emit({ switchingId: null, error: message });
        onRefreshSessions?.();
        return false;
      }
    },
    clearError(): void {
      if (disposed) return;
      emit({ ...state, error: null });
    },
    dispose(): void {
      disposed = true;
      guard.dispose();
      listeners.clear();
    },
  };
}
