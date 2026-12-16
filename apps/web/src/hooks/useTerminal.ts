import { useEffect, useRef, type RefObject } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';

import { connectTerminalSession, type TerminalStatus } from '../lib/terminalConnection.ts';

export type { TerminalStatus };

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
 * Keyed on `sessionId`, so switching sessions tears down the emulator and the
 * socket together. Input and resize frames use the JSON envelope the backend
 * `attachTerminal` expects.
 */
export function useTerminalSession(
  host: RefObject<HTMLDivElement | null>,
  sessionId: string | null,
  onStatus?: (status: TerminalStatus) => void,
  reconnectKey = 0,
): void {
  const statusRef = useRef(onStatus);
  statusRef.current = onStatus;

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
    });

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
    };
  }, [host, sessionId, reconnectKey]);
}
