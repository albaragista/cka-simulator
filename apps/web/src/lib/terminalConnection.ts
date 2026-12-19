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

export type TerminalStatus = 'connecting' | 'open' | 'closed' | 'error' | 'policy_locked';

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
  close(): void;
}

export interface TerminalLike {
  readonly cols: number;
  readonly rows: number;
  write(data: string): void;
}

export interface TerminalConnectionOptions {
  sessionId: string;
  term: TerminalLike;
  refit: () => void;
  onStatus?: (status: TerminalStatus) => void;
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
}

export interface TerminalConnectionHandle {
  sendInput(data: string): void;
  sendResize(cols: number, rows: number): void;
  dispose(): void;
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
 *   frame, emitting `'open'` and the initial `resize` frame on `socket.onopen`.
 * - In `'production'` and all other `'preview'` modes (Vercel Preview,
 *   `VITE_ALLOWED_PREVIEW_ORIGINS`, or configured `VITE_PREVIEW_*_BASE_URL`):
 *   requests a one-use ticket first, sends ONLY `{ type: 'ticket', ticket }` on
 *   `socket.onopen`, and gates `'open'` plus all outbound `resize`/`input`
 *   frames until the first server PTY message arrives on `socket.onmessage`
 *   (proving async ticket redemption completed on the backend and avoiding the
 *   `1008 invalid terminal ticket` handshake race).
 */
export function connectTerminalSession(
  options: TerminalConnectionOptions,
): TerminalConnectionHandle {
  const {
    sessionId,
    term,
    refit,
    onStatus,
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
  } = options;

  onStatus?.('connecting');

  let runtime: WebRuntime;
  try {
    runtime = getEnvironment(currentOrigin, env);
  } catch {
    onStatus?.('error');
    return NOOP_HANDLE;
  }

  let cancelled = false;
  let handshakeComplete = false;
  let socket: TerminalSocketLike | null = null;

  const send = (message: TerminalMessage): void => {
    if (cancelled || !handshakeComplete) return;
    if (socket && socket.readyState === openReadyState) {
      socket.send(JSON.stringify(message));
    }
  };

  const attachSocket = (ticket: string | null): void => {
    if (cancelled) return;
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

    ws.onopen = () => {
      if (cancelled || socket !== ws) return;
      if (ticket !== null) {
        // One-use ticket is sent as the sole first frame; never in the URL.
        // Do not emit 'open' or send resize/input while async server ticket
        // redemption is still in flight.
        ws.send(terminalTicketFrame(ticket));
        return;
      }
      handshakeComplete = true;
      onStatus?.('open');
      refit();
      send({ type: 'resize', cols: term.cols, rows: term.rows });
    };

    ws.onmessage = (event) => {
      if (cancelled || socket !== ws) return;
      if (typeof event.data !== 'string') return;
      if (!handshakeComplete && ticket !== null) {
        handshakeComplete = true;
        onStatus?.('open');
        refit();
        send({ type: 'resize', cols: term.cols, rows: term.rows });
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
      if (event?.code === 1008) {
        const reason = typeof event.reason === 'string' ? event.reason : '';
        if (reason.includes('LOCKSCREEN_REQUIRED')) {
          cancelled = true;
          handshakeComplete = false;
          socket = null;
          onStatus?.('closed');
          onLockRequired();
          return;
        }
        if (reason.includes('POLICY_VIOLATION')) {
          cancelled = true;
          handshakeComplete = false;
          socket = null;
          onPolicyDisconnect?.('policy_violation');
          onStatus?.('policy_locked');
          term.write('\r\n\x1b[31m[terminal disconnected: 5/5 blocked commands]\x1b[0m\r\n');
          return;
        }
        if (reason.includes('ADMIN_UNLOCK_LOCKOUT')) {
          cancelled = true;
          handshakeComplete = false;
          socket = null;
          onPolicyDisconnect?.('admin_lockout');
          onStatus?.('policy_locked');
          term.write('\r\n\x1b[31m[terminal disconnected: admin override locked out]\x1b[0m\r\n');
          return;
        }
      }
      const failedBeforeHandshake = ticket !== null && !handshakeComplete;
      handshakeComplete = false;
      if (failedBeforeHandshake || event?.code === 1008) {
        onStatus?.('error');
      } else {
        onStatus?.('closed');
      }
      term.write('\r\n\x1b[2m[session closed]\x1b[0m\r\n');
    };

    ws.onerror = () => {
      if (cancelled || socket !== ws) return;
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
        if (cancelled) return;
        const ticket = response?.ticket;
        if (typeof ticket !== 'string' || ticket.length === 0) {
          onStatus?.('error');
          return;
        }
        attachSocket(ticket);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        if (isLockscreenRequiredError(cause)) {
          cancelled = true;
          handshakeComplete = false;
          onStatus?.('closed');
          onLockRequired();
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
      send({ type: 'resize', cols, rows });
    },
    dispose() {
      cancelled = true;
      handshakeComplete = false;
      socket?.close();
      socket = null;
    },
  };
}
