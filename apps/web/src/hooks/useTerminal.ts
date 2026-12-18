import { useCallback, useEffect, useMemo, useRef, type RefObject } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';

import {
  connectTerminalSession,
  type TerminalAdminOverrideState,
  type TerminalConnectionHandle,
  type TerminalPolicyDisconnectReason,
  type TerminalPolicyNotice,
  type TerminalStatus,
} from '../lib/terminalConnection.ts';

export type {
  TerminalAdminOverrideState,
  TerminalPolicyDisconnectReason,
  TerminalPolicyNotice,
  TerminalStatus,
};

export interface UseTerminalPolicyCallbacks {
  onPolicyNotice?: (notice: TerminalPolicyNotice) => void;
  onAdminOverride?: (state: TerminalAdminOverrideState) => void;
  onPolicyDisconnect?: (reason: TerminalPolicyDisconnectReason) => void;
}

export interface TerminalSessionControl {
  focusTerminal: () => void;
  refitTerminal: () => void;
}

const THEME = {
  background: '#1b1e24',
  foreground: '#d4d7dd',
  cursor: '#7bd88f',
  cursorAccent: '#1b1e24',
  selectionBackground: '#2c313a',
  black: '#1b1e24',
  red: '#ff6b6b',
  green: '#7bd88f',
  yellow: '#e8912d',
  blue: '#74a7e0',
  magenta: '#c792ea',
  cyan: '#7fd8d8',
  white: '#d4d7dd',
  brightBlack: '#5c626d',
  brightRed: '#ff8787',
  brightGreen: '#95e0a5',
  brightYellow: '#f0b354',
  brightBlue: '#95bdf0',
  brightMagenta: '#d7aef0',
  brightCyan: '#a0e8e8',
  brightWhite: '#f1f3f6',
} as const;

const FONT = "'SF Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

/**
 * Binds an xterm.js instance to the session's PTY over `/ws/terminal`.
 *
 * Keyed on `sessionId` and `reconnectKey`, so switching sessions or reconnecting
 * tears down the emulator and the socket together. Input and resize frames use
 * the JSON envelope the backend `attachTerminal` expects, while server frames
 * are demultiplexed cleanly between PTY output and policy/override control events.
 */
export function useTerminalSession(
  host: RefObject<HTMLDivElement | null>,
  sessionId: string | null,
  onStatus?: (status: TerminalStatus) => void,
  reconnectKey = 0,
  callbacks?: UseTerminalPolicyCallbacks,
): TerminalSessionControl {
  const statusRef = useRef(onStatus);
  statusRef.current = onStatus;

  const policyNoticeRef = useRef(callbacks?.onPolicyNotice);
  policyNoticeRef.current = callbacks?.onPolicyNotice;

  const adminOverrideRef = useRef(callbacks?.onAdminOverride);
  adminOverrideRef.current = callbacks?.onAdminOverride;

  const policyDisconnectRef = useRef(callbacks?.onPolicyDisconnect);
  policyDisconnectRef.current = callbacks?.onPolicyDisconnect;

  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const connectionRef = useRef<TerminalConnectionHandle | null>(null);

  const focusTerminal = useCallback(() => {
    termRef.current?.focus();
  }, []);

  const refitTerminal = useCallback(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term || !fit) return;
    try {
      fit.fit();
    } catch {
      /* pane is mid-layout; the next resize will settle it */
    }
    connectionRef.current?.sendResize(term.cols, term.rows);
  }, []);

  useEffect(() => {
    const container = host.current;
    if (!container || !sessionId) return;

    const term = new Terminal({
      fontFamily: FONT,
      fontSize: 13,
      lineHeight: 1.35,
      cursorBlink: true,
      cursorStyle: 'bar',
      scrollback: 5000,
      theme: THEME,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(container);

    termRef.current = term;
    fitRef.current = fit;

    const refit = () => {
      try {
        fit.fit();
      } catch {
        /* pane is mid-layout; the next resize will settle it */
      }
    };
    refit();

    const connection = connectTerminalSession({
      sessionId,
      term,
      refit,
      onStatus: (status) => statusRef.current?.(status),
      onPolicyNotice: (notice) => policyNoticeRef.current?.(notice),
      onAdminOverride: (state) => adminOverrideRef.current?.(state),
      onPolicyDisconnect: (reason) => policyDisconnectRef.current?.(reason),
    });
    connectionRef.current = connection;

    const inputDisposable = term.onData((data) => connection.sendInput(data));

    const observer = new ResizeObserver(() => {
      refit();
      connection.sendResize(term.cols, term.rows);
    });
    observer.observe(container);

    term.focus();

    return () => {
      observer.disconnect();
      inputDisposable.dispose();
      connection.dispose();
      term.dispose();
      if (connectionRef.current === connection) connectionRef.current = null;
      if (fitRef.current === fit) fitRef.current = null;
      if (termRef.current === term) termRef.current = null;
    };
  }, [host, sessionId, reconnectKey]);

  return useMemo(
    () => ({ focusTerminal, refitTerminal }),
    [focusTerminal, refitTerminal],
  );
}
