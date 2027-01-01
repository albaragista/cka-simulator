import {
  isDirectTryCloudflarePreviewTerminal,
  isLockscreenRequiredError,
  notifyLockscreenRequired,
  requestTerminalTicket,
  runtimeEnvironment,
  terminalTicketFrame,
  terminalUrl,
  type RuntimeEnv,
  type TerminalTicketResponse,
  type WebRuntime,
} from './api.ts';
import { canMeasureTerminalHost } from './mobileMode.ts';
import {
  parseServerTerminalFrame,
  type ServerTerminalFrame,
  type TerminalAdminOverrideState,
  type TerminalPolicyDisconnectReason,
  type TerminalPolicyNotice,
} from './terminalPolicy.ts';

export type {
  ServerTerminalFrame,
  TerminalAdminOverrideState,
  TerminalPolicyDisconnectReason,
  TerminalPolicyNotice,
};
export { parseServerTerminalFrame };

export const RESIZE_DEBOUNCE_MS = 100;
export const TERMINAL_HANDSHAKE_TIMEOUT_MS = 15_000;
export const TERMINAL_HEARTBEAT_INTERVAL_MS = 30_000;

export type TerminalStatus = 'connecting' | 'open' | 'closed' | 'error' | 'policy_locked';

export interface TerminalDisconnectDetail {
  code: number | null;
  reason: string;
  suppressed: boolean;
}

export type TerminalDisconnectReason =
  | 'rate_limited'
  | 'revalidation_required'
  | 'sandbox_unavailable'
  | 'sandbox_capacity_exceeded';

/** Map backend close reasons to stable, user-facing terminal error categories. */
export function classifyTerminalDisconnect(
  code: number | null,
  reason: string,
): TerminalDisconnectReason | null {
  const normalized = reason.toLowerCase();
  if (normalized.includes('rate_limited') || normalized.includes('rate limit')) return 'rate_limited';
  if (normalized.includes('revalidation_required') || normalized.includes('revalidation')) return 'revalidation_required';
  if (code === 1013 || normalized.includes('sandbox_capacity_exceeded')) return 'sandbox_capacity_exceeded';
  if (code === 1011 || normalized.includes('sandbox_unavailable')) return 'sandbox_unavailable';
  return null;
}

export interface ResizeDimensions {
  cols: number;
  rows: number;
}

export interface TerminalMessage {
  type: 'input' | 'resize';
  data?: string;
  cols?: number;
  rows?: number;
}

export interface TerminalSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface TerminalLike {
  readonly cols: number;
  readonly rows: number;
  write(data: string): void;
}

export type TimeoutHandle = ReturnType<typeof setTimeout>;

export interface TerminalConnectionOptions {
  sessionId: string;
  term: TerminalLike;
  refit: () => void;
  onStatus?: (status: TerminalStatus) => void;
  onDisconnect?: (detail: TerminalDisconnectDetail) => void;
  shouldSuppressTransientDisconnect?: () => boolean;
  onLockRequired?: () => void;
  onPolicyNotice?: (notice: TerminalPolicyNotice) => void;
  onAdminOverride?: (state: TerminalAdminOverrideState) => void;
  onPolicyDisconnect?: (reason: TerminalPolicyDisconnectReason) => void;
  currentOrigin?: string;
  env?: RuntimeEnv;
  getEnvironment?: (origin?: string, env?: RuntimeEnv) => WebRuntime;
  requestTicket?: (
    sessionId: string,
    origin?: string,
    env?: RuntimeEnv,
  ) => Promise<TerminalTicketResponse>;
  buildTerminalUrl?: (sessionId: string, origin?: string, env?: RuntimeEnv) => string;
  createWebSocket?: (url: string) => TerminalSocketLike;
  openReadyState?: number;
  /** Trailing debounce delay in ms for subsequent dimension changes after initial resize (default: 100ms). */
  resizeDebounceMs?: number;
  /** Optional timer injection for deterministic unit tests. */
  setTimeoutFn?: (fn: () => void, ms: number) => TimeoutHandle;
  clearTimeoutFn?: (handle: TimeoutHandle) => void;
  /** Maximum time to wait for the first server frame proving sandbox readiness. */
  handshakeTimeoutMs?: number;
  /** Keep an open, otherwise-quiet sandbox lease alive. */
  heartbeatIntervalMs?: number;
}

export interface TerminalConnectionHandle {
  sendInput(data: string): void;
  sendResize(cols: number, rows: number): void;
  dispose(): void;
}

export interface TerminalRefitSchedulerOptions {
  getContainer: () => { clientWidth: number; clientHeight: number } | null | undefined;
  fit: () => void;
  getTerminalSize: () => { cols: number; rows: number } | null;
  onResize: (cols: number, rows: number) => void;
  requestFrame?: (cb: () => void) => number;
  cancelFrame?: (id: number) => void;
}

export interface TerminalRefitScheduler {
  /** Synchronously measure & fit if host is measurable (and changed or forced). */
  refitNow(options?: { force?: boolean; emitResize?: boolean }): boolean;
  /** Coalesce refit requests into a single tracked requestAnimationFrame. */
  scheduleRefit(options?: { force?: boolean }): void;
  /** Cancel any queued animation frame. */
  cancel(): void;
  /** Cancel queued animation frame and disable future work on unmount. */
  dispose(): void;
}

export function normalizeResizeDimensions(cols: number, rows: number): ResizeDimensions | null {
  if (!Number.isFinite(cols) || !Number.isFinite(rows)) return null;
  const normalizedCols = Math.trunc(cols);
  const normalizedRows = Math.trunc(rows);
  if (normalizedCols <= 0 || normalizedRows <= 0) return null;
  return { cols: normalizedCols, rows: normalizedRows };
}

/**
 * Single coalesced rAF refit controller for xterm hosts.
 *
 * Enforces PR #46 `canMeasureTerminalHost` zero-pixel protection, skips
 * redundant `fit()` passes when host `(clientWidth, clientHeight)` has not
 * changed (unless forced on open/visibility transitions), coalesces stacked
 * refit requests into one animation frame, and cancels pending frames on dispose.
 */
export function createTerminalRefitScheduler(
  options: TerminalRefitSchedulerOptions,
): TerminalRefitScheduler {
  const {
    getContainer,
    fit,
    getTerminalSize,
    onResize,
    requestFrame =
      typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
        ? (cb: () => void) => window.requestAnimationFrame(cb)
        : undefined,
    cancelFrame =
      typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function'
        ? (id: number) => window.cancelAnimationFrame(id)
        : undefined,
  } = options;

  let rafId: number | null = null;
  let lastMeasuredHost: { width: number; height: number } | null = null;
  let pendingForce = false;
  let disposed = false;

  const cancel = (): void => {
    if (rafId !== null) {
      cancelFrame?.(rafId);
      rafId = null;
    }
    pendingForce = false;
  };

  const refitNow = (opts?: { force?: boolean; emitResize?: boolean }): boolean => {
    if (disposed) return false;
    const container = getContainer();
    if (!canMeasureTerminalHost(container)) return false;

    const width = container!.clientWidth;
    const height = container!.clientHeight;
    const hostChanged =
      lastMeasuredHost === null ||
      lastMeasuredHost.width !== width ||
      lastMeasuredHost.height !== height;

    if (!opts?.force && !hostChanged) {
      return false;
    }

    lastMeasuredHost = { width, height };
    try {
      fit();
    } catch {
      /* pane is mid-layout; the next resize will settle it */
    }

    if (opts?.emitResize !== false) {
      const size = getTerminalSize();
      if (size) {
        const dims = normalizeResizeDimensions(size.cols, size.rows);
        if (dims) {
          onResize(dims.cols, dims.rows);
        }
      }
    }
    return true;
  };

  const scheduleRefit = (opts?: { force?: boolean }): void => {
    if (disposed) return;
    if (opts?.force) {
      pendingForce = true;
    }
    if (rafId !== null) return;
    if (requestFrame) {
      rafId = requestFrame(() => {
        rafId = null;
        const force = pendingForce;
        pendingForce = false;
        refitNow({ force, emitResize: true });
      });
      return;
    }
    const force = pendingForce;
    pendingForce = false;
    refitNow({ force, emitResize: true });
  };

  return {
    refitNow,
    scheduleRefit,
    cancel,
    dispose() {
      disposed = true;
      cancel();
      lastMeasuredHost = null;
    },
  };
}

const NOOP_HANDLE: TerminalConnectionHandle = {
  sendInput() {},
  sendResize() {},
  dispose() {},
};

/**
 * Pure WebSocket terminal connection & ticket handshake state machine used by
 * `useTerminalSession`.
 *
 * - In `'local'` mode (or Stage 4 same-origin `*.trycloudflare.com` preview
 *   proxying `./run.sh` with neither `VITE_PREVIEW_API_BASE_URL` nor
 *   `VITE_PREVIEW_WS_BASE_URL` configured): connects directly to
 *   `/ws/terminal?session=...` without requesting a ticket or sending a ticket
 *   frame, but waits for the first server frame before emitting `'open'` and
 *   restoring the Drive workspace. This prevents workspace restore from racing
 *   the backend sandbox/container attach.
 * - In `'production'` and all other `'preview'` modes (Vercel Preview,
 *   `VITE_ALLOWED_PREVIEW_ORIGINS`, or configured `VITE_PREVIEW_*_BASE_URL`):
 *   requests a one-use ticket first, sends ONLY `{ type: 'ticket', ticket }` on
 *   `socket.onopen`, and gates `'open'` plus all outbound `resize`/`input`
 *   frames until the first server PTY/control message arrives on
 *   `socket.onmessage` (proving the backend terminal is attached and avoiding
 *   both the ticket redemption race and the local workspace-restore race).
 * - Deduplicates unchanged `(cols, rows)` resize frames per connection, sends
 *   the initial resize immediately upon open/handshake readiness, and applies a
 *   trailing debounce (`RESIZE_DEBOUNCE_MS = 100`) to subsequent dimension
 *   changes while clearing timers cleanly on close/error/dispose.
 */
export function connectTerminalSession(
  options: TerminalConnectionOptions,
): TerminalConnectionHandle {
  const {
    sessionId,
    term,
    refit,
    onStatus,
    onDisconnect,
    shouldSuppressTransientDisconnect,
    onLockRequired = notifyLockscreenRequired,
    onPolicyNotice,
    onAdminOverride,
    onPolicyDisconnect,
    currentOrigin,
    env,
    getEnvironment = runtimeEnvironment,
    requestTicket = requestTerminalTicket,
    buildTerminalUrl = terminalUrl,
    createWebSocket = (url: string) => new WebSocket(url) as unknown as TerminalSocketLike,
    openReadyState = typeof WebSocket !== 'undefined' ? WebSocket.OPEN : 1,
    resizeDebounceMs = RESIZE_DEBOUNCE_MS,
    setTimeoutFn = (fn: () => void, ms: number) => globalThis.setTimeout(fn, ms),
    clearTimeoutFn = (handle: TimeoutHandle) => globalThis.clearTimeout(handle),
    handshakeTimeoutMs = TERMINAL_HANDSHAKE_TIMEOUT_MS,
    heartbeatIntervalMs = TERMINAL_HEARTBEAT_INTERVAL_MS,
  } = options;

  const debounceMs =
    typeof resizeDebounceMs === 'number' &&
    Number.isFinite(resizeDebounceMs) &&
    resizeDebounceMs >= 0
      ? resizeDebounceMs
      : RESIZE_DEBOUNCE_MS;

  onStatus?.('connecting');

  let runtime: WebRuntime;
  try {
    runtime = getEnvironment(currentOrigin, env);
  } catch {
    onStatus?.('error');
    return NOOP_HANDLE;
  }

  let cancelled = false;
  let closed = false;
  let handshakeComplete = false;
  let socket: TerminalSocketLike | null = null;
  let lastSentResize: ResizeDimensions | null = null;
  let pendingResize: ResizeDimensions | null = null;
  let resizeTimer: TimeoutHandle | null = null;
  let handshakeTimer: TimeoutHandle | null = null;
  let heartbeatTimer: TimeoutHandle | null = null;

  const handshakeTimeout =
    typeof handshakeTimeoutMs === 'number' && Number.isFinite(handshakeTimeoutMs) && handshakeTimeoutMs >= 0
      ? handshakeTimeoutMs
      : TERMINAL_HANDSHAKE_TIMEOUT_MS;

  const clearPendingResizeTimer = (): void => {
    if (resizeTimer !== null) {
      clearTimeoutFn(resizeTimer);
      resizeTimer = null;
    }
  };

  const resetResizeState = (): void => {
    clearPendingResizeTimer();
    lastSentResize = null;
    pendingResize = null;
  };

  const clearHandshakeTimer = (): void => {
    if (handshakeTimer !== null) {
      clearTimeoutFn(handshakeTimer);
      handshakeTimer = null;
    }
  };

  const clearHeartbeatTimer = (): void => {
    if (heartbeatTimer !== null) {
      clearTimeoutFn(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const heartbeatInterval =
    typeof heartbeatIntervalMs === 'number' && Number.isFinite(heartbeatIntervalMs) && heartbeatIntervalMs > 0
      ? heartbeatIntervalMs
      : TERMINAL_HEARTBEAT_INTERVAL_MS;

  const scheduleHeartbeat = (): void => {
    clearHeartbeatTimer();
    heartbeatTimer = setTimeoutFn(() => {
      heartbeatTimer = null;
      if (isSocketReady()) {
        socket!.send(JSON.stringify({ type: 'heartbeat' }));
        scheduleHeartbeat();
      }
    }, heartbeatInterval);
  };

  const isSocketReady = (): boolean =>
    !cancelled && !closed && handshakeComplete && socket !== null && socket.readyState === openReadyState;

  const send = (message: TerminalMessage): void => {
    if (!isSocketReady()) return;
    socket!.send(JSON.stringify(message));
  };

  const emitResizeNow = (dims: ResizeDimensions): void => {
    if (!isSocketReady()) return;
    clearPendingResizeTimer();
    pendingResize = null;
    lastSentResize = dims;
    socket!.send(JSON.stringify({ type: 'resize', cols: dims.cols, rows: dims.rows }));
  };

  const sendResize = (cols: number, rows: number): void => {
    if (cancelled || closed) return;
    const dims = normalizeResizeDimensions(cols, rows);
    if (!dims) return;

    // Before the socket is open & handshake-ready, retain the latest valid
    // dimensions so they flush once immediately upon open / post-ticket handshake.
    if (!isSocketReady()) {
      if (!handshakeComplete) {
        pendingResize = dims;
      }
      return;
    }

    // Deduplicate identical dimensions and cancel any pending oscillation back to lastSentResize.
    if (
      lastSentResize !== null &&
      lastSentResize.cols === dims.cols &&
      lastSentResize.rows === dims.rows
    ) {
      clearPendingResizeTimer();
      pendingResize = null;
      return;
    }

    // First resize on this open connection (or 0ms debounce): emit immediately once.
    if (lastSentResize === null || debounceMs === 0) {
      emitResizeNow(dims);
      return;
    }

    // If identical dimensions are already queued on an active timer, let that timer fire without starving it.
    if (
      resizeTimer !== null &&
      pendingResize !== null &&
      pendingResize.cols === dims.cols &&
      pendingResize.rows === dims.rows
    ) {
      return;
    }

    // Trailing debounce for subsequent dimension changes.
    pendingResize = dims;
    clearPendingResizeTimer();
    resizeTimer = setTimeoutFn(() => {
      resizeTimer = null;
      const next = pendingResize;
      pendingResize = null;
      if (!next || !isSocketReady()) return;
      if (
        lastSentResize !== null &&
        lastSentResize.cols === next.cols &&
        lastSentResize.rows === next.rows
      ) {
        return;
      }
      emitResizeNow(next);
    }, debounceMs);
  };

  const completeHandshake = (): void => {
    clearHandshakeTimer();
    scheduleHeartbeat();
    handshakeComplete = true;
    clearPendingResizeTimer();
    lastSentResize = null;
    onStatus?.('open');
    const colsBeforeRefit = term.cols;
    const rowsBeforeRefit = term.rows;
    refit();
    const refitChangedTerm = term.cols !== colsBeforeRefit || term.rows !== rowsBeforeRefit;
    if (lastSentResize !== null) {
      pendingResize = null;
      return;
    }
    const initialDims = refitChangedTerm
      ? normalizeResizeDimensions(term.cols, term.rows)
      : (pendingResize ?? normalizeResizeDimensions(term.cols, term.rows));
    pendingResize = null;
    if (initialDims) {
      emitResizeNow(initialDims);
    }
  };

  const attachSocket = (ticket: string | null): void => {
    if (cancelled || closed) return;
    clearPendingResizeTimer();
    lastSentResize = null;

    let url: string;
    try {
      url = buildTerminalUrl(sessionId, currentOrigin, env);
    } catch {
      onStatus?.('error');
      return;
    }

    let ws: TerminalSocketLike;
    try {
      ws = createWebSocket(url);
    } catch {
      onStatus?.('error');
      return;
    }
    socket = ws;
    clearHandshakeTimer();

    ws.onopen = () => {
      if (cancelled || closed || socket !== ws) return;
      clearHandshakeTimer();
      handshakeTimer = setTimeoutFn(() => {
        if (cancelled || closed || socket !== ws || handshakeComplete) return;
        handshakeTimer = null;
        handshakeComplete = false;
        closed = true;
        socket = null;
        onDisconnect?.({ code: null, reason: 'terminal_handshake_timeout', suppressed: false });
        onStatus?.('error');
        ws.onopen = null;
        ws.onmessage = null;
        ws.onclose = null;
        ws.onerror = null;
        ws.close(1000, 'terminal_handshake_timeout');
      }, handshakeTimeout);
      clearPendingResizeTimer();
      lastSentResize = null;
      if (ticket !== null) {
        // One-use ticket is sent as the sole first frame; never in the URL.
        // Do not emit 'open' or send resize/input while async server ticket
        // redemption is still in flight. Unticketed localhost connections also
        // wait for the server's first frame below so backend sandbox setup is
        // complete before Drive restoration starts.
        ws.send(terminalTicketFrame(ticket));
        return;
      }
    };

    ws.onmessage = (event) => {
      if (cancelled || closed || socket !== ws) return;
      if (typeof event.data !== 'string') return;
      if (!handshakeComplete) {
        completeHandshake();
      }
      const frame = parseServerTerminalFrame(event.data);
      switch (frame.kind) {
        case 'output':
        case 'raw_output':
          term.write(frame.data);
          break;
        case 'policy_notice':
          onPolicyNotice?.(frame.notice);
          break;
        case 'admin_override':
          onAdminOverride?.(frame.state);
          break;
      }
    };

    ws.onclose = (event) => {
      if (cancelled || socket !== ws) return;
      clearHandshakeTimer();
      clearHeartbeatTimer();
      closed = true;
      resetResizeState();
      const closeCode = typeof event?.code === 'number' ? event.code : null;
      const reason = typeof event?.reason === 'string' ? event.reason : '';
      if (closeCode === 1008) {
        if (reason.includes('LOCKSCREEN_REQUIRED')) {
          cancelled = true;
          handshakeComplete = false;
          socket = null;
          onDisconnect?.({ code: 1008, reason, suppressed: false });
          onStatus?.('closed');
          onLockRequired();
          return;
        }
        if (reason.includes('POLICY_VIOLATION')) {
          cancelled = true;
          handshakeComplete = false;
          socket = null;
          onDisconnect?.({ code: 1008, reason, suppressed: false });
          onPolicyDisconnect?.('policy_violation');
          onStatus?.('policy_locked');
          term.write('\r\n\x1b[31m[terminal disconnected: 5/5 blocked commands]\x1b[0m\r\n');
          return;
        }
        if (reason.includes('ADMIN_UNLOCK_LOCKOUT')) {
          cancelled = true;
          handshakeComplete = false;
          socket = null;
          onDisconnect?.({ code: 1008, reason, suppressed: false });
          onPolicyDisconnect?.('admin_lockout');
          onStatus?.('policy_locked');
          term.write('\r\n\x1b[31m[terminal disconnected: admin override locked out]\x1b[0m\r\n');
          return;
        }
        handshakeComplete = false;
        onDisconnect?.({ code: 1008, reason, suppressed: false });
        onStatus?.('error');
        term.write('\r\n\x1b[2m[session closed]\x1b[0m\r\n');
        return;
      }
      const failedBeforeHandshake = ticket !== null && !handshakeComplete;
      handshakeComplete = false;
      const suppressTransient = Boolean(shouldSuppressTransientDisconnect?.());
      onDisconnect?.({ code: closeCode, reason, suppressed: suppressTransient });
      if (suppressTransient) {
        onStatus?.('closed');
        return;
      }
      if (failedBeforeHandshake) {
        onStatus?.('error');
      } else {
        onStatus?.('closed');
      }
      term.write('\r\n\x1b[2m[session closed]\x1b[0m\r\n');
    };

    ws.onerror = () => {
      if (cancelled || socket !== ws) return;
      clearHandshakeTimer();
      clearHeartbeatTimer();
      clearPendingResizeTimer();
      if (shouldSuppressTransientDisconnect?.()) {
        return;
      }
      onStatus?.('error');
    };
  };

  const directTryCloudflarePreview =
    runtime === 'preview' && isDirectTryCloudflarePreviewTerminal(currentOrigin, env);

  if (runtime === 'local' || directTryCloudflarePreview) {
    attachSocket(null);
  } else {
    void requestTicket(sessionId, currentOrigin, env)
      .then((response) => {
        if (cancelled || closed) return;
        const ticket = response?.ticket;
        if (typeof ticket !== 'string' || ticket.length === 0) {
          onStatus?.('error');
          return;
        }
        attachSocket(ticket);
      })
      .catch((cause: unknown) => {
        if (cancelled || closed) return;
        resetResizeState();
        if (isLockscreenRequiredError(cause)) {
          cancelled = true;
          closed = true;
          handshakeComplete = false;
          onStatus?.('closed');
          onLockRequired();
          return;
        }
        if (shouldSuppressTransientDisconnect?.()) {
          onStatus?.('closed');
          return;
        }
        onStatus?.('error');
      });
  }

  return {
    sendInput(data: string) {
      send({ type: 'input', data });
    },
    sendResize(cols: number, rows: number) {
      sendResize(cols, rows);
    },
    dispose() {
      cancelled = true;
      closed = true;
      handshakeComplete = false;
      clearHandshakeTimer();
      clearHeartbeatTimer();
      resetResizeState();
      const activeSocket = socket;
      socket = null;
      if (activeSocket) {
        activeSocket.onopen = null;
        activeSocket.onmessage = null;
        activeSocket.onclose = null;
        activeSocket.onerror = null;
        activeSocket.close(1000, 'client_dispose');
      }
    },
  };
}
