import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';

import {
  applyTerminalKeyboardMode,
  canMeasureTerminalHost,
  computeVisualViewportMetrics,
  configureTerminalTextareaForMobile,
  INITIAL_TERMINAL_KEYBOARD_STATE,
  reduceTerminalKeyboardState,
  type TerminalKeyboardState,
} from '../lib/mobileMode.ts';
import {
  connectTerminalSession,
  createTerminalRefitScheduler,
  type TerminalAdminOverrideState,
  type TerminalConnectionHandle,
  type TerminalDisconnectDetail,
  type TerminalDisconnectReason,
  type TerminalPolicyDisconnectReason,
  type TerminalPolicyNotice,
  type TerminalRefitScheduler,
  type TerminalStatus,
} from '../lib/terminalConnection.ts';

export type {
  TerminalAdminOverrideState,
  TerminalDisconnectDetail,
  TerminalDisconnectReason,
  TerminalPolicyDisconnectReason,
  TerminalPolicyNotice,
  TerminalStatus,
};

export interface UseTerminalPolicyCallbacks {
  onPolicyNotice?: (notice: TerminalPolicyNotice) => void;
  onAdminOverride?: (state: TerminalAdminOverrideState) => void;
  onPolicyDisconnect?: (reason: TerminalPolicyDisconnectReason) => void;
  onDisconnect?: (detail: TerminalDisconnectDetail) => void;
}

export interface UseTerminalSessionOptions {
  mobileMode?: boolean;
  /** Optional initial keyboardOpen override for deterministic SSR/unit tests. */
  initialKeyboardOpen?: boolean;
  /** Suppress non-1008 transient disconnect/error UI while intentionally leaving/pausing/switching. */
  suppressTransientDisconnect?: boolean;
}

export interface TerminalSessionControl {
  focusTerminal: () => void;
  refitTerminal: (options?: { force?: boolean }) => void;
  sendTerminalInput: (data: string) => void;
  keyboardOpen: boolean;
  keyboardSuppressed: boolean;
  pageUnloading: boolean;
  showKeyboard: () => void;
  hideKeyboard: () => void;
}

/** Keep pasted input below the server's per-frame byte/DoS budget. */
export const TERMINAL_INPUT_CHUNK_BYTES = 4 * 1024;
export const TERMINAL_INPUT_COALESCE_MS = 8;

export interface TerminalInputCoalescer {
  push(data: string): void;
  flush(): void;
  dispose(): void;
}

/**
 * Coalesce xterm's rapid key events and split large pastes on UTF-8 byte
 * boundaries. The server counts bytes, not JavaScript code units, so using
 * TextEncoder here keeps multibyte input within the same hard 4 KiB frame cap.
 */
export function createTerminalInputCoalescer(
  send: (data: string) => void,
  setTimeoutFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout> = (fn, ms) => setTimeout(fn, ms),
  clearTimeoutFn: (handle: ReturnType<typeof setTimeout>) => void = (handle) => clearTimeout(handle),
): TerminalInputCoalescer {
  const encoder = new TextEncoder();
  let pending = '';
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const flushChunks = (): void => {
    while (pending.length > 0) {
      let bytes = 0;
      let end = 0;
      for (const character of pending) {
        const characterBytes = encoder.encode(character).byteLength;
        if (end > 0 && bytes + characterBytes > TERMINAL_INPUT_CHUNK_BYTES) break;
        bytes += characterBytes;
        end += character.length;
        if (bytes === TERMINAL_INPUT_CHUNK_BYTES) break;
      }
      if (end === 0) end = pending.slice(0, 1).length;
      send(pending.slice(0, end));
      pending = pending.slice(end);
    }
  };

  const flush = (): void => {
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
    if (disposed || pending.length === 0) return;
    flushChunks();
  };

  return {
    push(data: string): void {
      if (disposed || !data) return;
      pending += data;
      if (encoder.encode(pending).byteLength >= TERMINAL_INPUT_CHUNK_BYTES) {
        flush();
        return;
      }
      if (timer === null) timer = setTimeoutFn(flush, TERMINAL_INPUT_COALESCE_MS);
    },
    flush,
    dispose(): void {
      flush();
      disposed = true;
    },
  };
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
  options?: UseTerminalSessionOptions,
): TerminalSessionControl {
  const statusRef = useRef(onStatus);
  statusRef.current = onStatus;

  const policyNoticeRef = useRef(callbacks?.onPolicyNotice);
  policyNoticeRef.current = callbacks?.onPolicyNotice;

  const adminOverrideRef = useRef(callbacks?.onAdminOverride);
  adminOverrideRef.current = callbacks?.onAdminOverride;

  const policyDisconnectRef = useRef(callbacks?.onPolicyDisconnect);
  policyDisconnectRef.current = callbacks?.onPolicyDisconnect;

  const disconnectRef = useRef(callbacks?.onDisconnect);
  disconnectRef.current = callbacks?.onDisconnect;

  const suppressTransientDisconnectRef = useRef(Boolean(options?.suppressTransientDisconnect));
  suppressTransientDisconnectRef.current = Boolean(options?.suppressTransientDisconnect);

  const [pageUnloading, setPageUnloading] = useState(false);
  const pageUnloadingRef = useRef(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const markUnloading = () => {
      pageUnloadingRef.current = true;
      setPageUnloading(true);
    };
    const clearUnloading = () => {
      pageUnloadingRef.current = false;
      setPageUnloading(false);
    };
    window.addEventListener('beforeunload', markUnloading);
    window.addEventListener('pagehide', markUnloading);
    window.addEventListener('pageshow', clearUnloading);
    return () => {
      window.removeEventListener('beforeunload', markUnloading);
      window.removeEventListener('pagehide', markUnloading);
      window.removeEventListener('pageshow', clearUnloading);
    };
  }, []);

  const mobileMode = options?.mobileMode ?? false;
  const mobileModeRef = useRef(mobileMode);
  mobileModeRef.current = mobileMode;

  const [keyboardState, setKeyboardState] = useState<TerminalKeyboardState>(() => ({
    ...INITIAL_TERMINAL_KEYBOARD_STATE,
    keyboardOpen: options?.initialKeyboardOpen ?? false,
  }));
  const keyboardStateRef = useRef<TerminalKeyboardState>(keyboardState);
  keyboardStateRef.current = keyboardState;

  const updateKeyboardState = useCallback((next: TerminalKeyboardState) => {
    keyboardStateRef.current = next;
    setKeyboardState(next);
  }, []);

  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const connectionRef = useRef<TerminalConnectionHandle | null>(null);
  const refitSchedulerRef = useRef<TerminalRefitScheduler | null>(null);

  const refitTerminal = useCallback((opts?: { force?: boolean }) => {
    refitSchedulerRef.current?.scheduleRefit(opts);
  }, []);

  const focusTerminal = useCallback(() => {
    if (
      mobileModeRef.current &&
      (!keyboardStateRef.current.keyboardOpen || keyboardStateRef.current.keyboardSuppressed)
    ) {
      return;
    }
    termRef.current?.focus();
  }, []);

  const sendTerminalInput = useCallback((data: string) => {
    connectionRef.current?.sendInput(data);
  }, []);

  const showKeyboard = useCallback(() => {
    const term = termRef.current;
    // Clear keyboardSuppressed before calling textarea.focus() so the synchronous
    // focus listener never sees stale suppression and re-latches inputMode='none'.
    const next = reduceTerminalKeyboardState(keyboardStateRef.current, 'show_button');
    updateKeyboardState(next);
    applyTerminalKeyboardMode(term?.textarea, true);
    term?.focus();
    try {
      term?.scrollToBottom();
    } catch {
      /* ignore if buffer not initialized */
    }
  }, [updateKeyboardState]);

  const hideKeyboard = useCallback(() => {
    const term = termRef.current;
    const next = reduceTerminalKeyboardState(keyboardStateRef.current, 'hide_button');
    updateKeyboardState(next);
    applyTerminalKeyboardMode(term?.textarea, false);
    refitTerminal();
  }, [refitTerminal, updateKeyboardState]);

  // If the learner switches out of mobile mode while keyboard was suppressed, restore normal text inputMode.
  useEffect(() => {
    if (!mobileMode && keyboardStateRef.current.keyboardSuppressed) {
      const textarea = termRef.current?.textarea;
      if (textarea) {
        textarea.inputMode = 'text';
      }
      updateKeyboardState({ keyboardOpen: false, keyboardSuppressed: false });
    }
  }, [mobileMode, updateKeyboardState]);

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

    // Always disable mobile autocorrect/autocapitalize/spellcheck on xterm's hidden textarea.
    configureTerminalTextareaForMobile(term.textarea, {
      suppressed: keyboardStateRef.current.keyboardSuppressed,
    });

    termRef.current = term;
    fitRef.current = fit;

    const refitScheduler = createTerminalRefitScheduler({
      getContainer: () => container,
      fit: () => fit.fit(),
      getTerminalSize: () => ({ cols: term.cols, rows: term.rows }),
      onResize: (cols, rows) => connectionRef.current?.sendResize(cols, rows),
    });
    refitSchedulerRef.current = refitScheduler;

    const refit = () => {
      if (!canMeasureTerminalHost(container)) return;
      refitScheduler.refitNow({ force: true, emitResize: false });
    };
    refit();

    let effectDisposed = false;
    const connection = connectTerminalSession({
      sessionId,
      term,
      refit,
      shouldSuppressTransientDisconnect: () =>
        Boolean(effectDisposed || suppressTransientDisconnectRef.current || pageUnloadingRef.current),
      onStatus: (status) => {
        if (!effectDisposed) statusRef.current?.(status);
      },
      onDisconnect: (detail) => {
        if (!effectDisposed) disconnectRef.current?.(detail);
      },
      onPolicyNotice: (notice) => {
        if (!effectDisposed) policyNoticeRef.current?.(notice);
      },
      onAdminOverride: (state) => {
        if (!effectDisposed) adminOverrideRef.current?.(state);
      },
      onPolicyDisconnect: (reason) => {
        if (!effectDisposed) policyDisconnectRef.current?.(reason);
      },
    });
    connectionRef.current = connection;

    const inputCoalescer = createTerminalInputCoalescer((data) => connection.sendInput(data));
    const inputDisposable = term.onData((data) => inputCoalescer.push(data));

    const observer = new ResizeObserver(() => {
      if (!canMeasureTerminalHost(container)) return;
      refitScheduler.scheduleRefit();
    });
    observer.observe(container);

    const textarea = term.textarea;
    const handleTextareaFocus = () => {
      if (keyboardStateRef.current.keyboardSuppressed && textarea) {
        textarea.inputMode = 'none';
        return;
      }
      updateKeyboardState(reduceTerminalKeyboardState(keyboardStateRef.current, 'textarea_focus'));
    };
    const handleTextareaBlur = () => {
      updateKeyboardState(reduceTerminalKeyboardState(keyboardStateRef.current, 'textarea_blur'));
    };
    textarea?.addEventListener('focus', handleTextareaFocus);
    textarea?.addEventListener('blur', handleTextareaBlur);

    // Sync prompt scroll + native OS keyboard dismissal on visualViewport resize.
    // Container sizing flows through `--app-vvh` -> ResizeObserver -> coalesced refitScheduler
    // so visualViewport animation ticks never emit redundant fit/sendResize storms.
    let vvRafId: number | null = null;
    let wasViewportKeyboardOpen = false;
    const handleVisualViewportResize = () => {
      if (vvRafId !== null) return;
      vvRafId = window.requestAnimationFrame(() => {
        vvRafId = null;
        const vv = window.visualViewport;
        const metrics = computeVisualViewportMetrics({
          innerHeight: window.innerHeight,
          viewportHeight: vv?.height,
          viewportOffsetTop: vv?.offsetTop,
        });

        if (wasViewportKeyboardOpen && !metrics.keyboardLikelyOpen) {
          updateKeyboardState(
            reduceTerminalKeyboardState(keyboardStateRef.current, 'viewport_keyboard_closed'),
          );
        }
        wasViewportKeyboardOpen = metrics.keyboardLikelyOpen;

        if (!canMeasureTerminalHost(container)) return;
        const buf = term.buffer?.active;
        const nearBottom = !buf || buf.baseY - buf.viewportY <= 2;

        if (nearBottom || metrics.keyboardLikelyOpen) {
          try {
            term.scrollToBottom();
          } catch {
            /* ignore if buffer not initialized */
          }
        }
      });
    };

    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    vv?.addEventListener('resize', handleVisualViewportResize);

    // On mobile, do NOT auto-focus xterm on initial mount so the soft keyboard doesn't cover the pane.
    if (!mobileModeRef.current) {
      term.focus();
    }

    return () => {
      effectDisposed = true;
      if (vvRafId !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(vvRafId);
      }
      vv?.removeEventListener('resize', handleVisualViewportResize);
      textarea?.removeEventListener('focus', handleTextareaFocus);
      textarea?.removeEventListener('blur', handleTextareaBlur);
      observer.disconnect();
      refitScheduler.dispose();
      inputDisposable.dispose();
      inputCoalescer.dispose();
      connection.dispose();
      term.dispose();
      if (refitSchedulerRef.current === refitScheduler) refitSchedulerRef.current = null;
      if (connectionRef.current === connection) connectionRef.current = null;
      if (fitRef.current === fit) fitRef.current = null;
      if (termRef.current === term) termRef.current = null;
    };
  }, [host, sessionId, reconnectKey, updateKeyboardState]);

  return useMemo(
    () => ({
      focusTerminal,
      refitTerminal,
      sendTerminalInput,
      keyboardOpen: keyboardState.keyboardOpen,
      keyboardSuppressed: keyboardState.keyboardSuppressed,
      pageUnloading,
      showKeyboard,
      hideKeyboard,
    }),
    [
      focusTerminal,
      refitTerminal,
      sendTerminalInput,
      keyboardState.keyboardOpen,
      keyboardState.keyboardSuppressed,
      pageUnloading,
      showKeyboard,
      hideKeyboard,
    ],
  );
}
