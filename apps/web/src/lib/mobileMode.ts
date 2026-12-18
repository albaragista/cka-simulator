import { useCallback, useEffect, useState } from 'react';

export type ViewModePreference = 'auto' | 'mobile' | 'desktop';

export const VIEW_MODE_STORAGE_KEY = 'cka-view-mode';
export const VIEW_MODE_OPTIONS: readonly ViewModePreference[] = ['auto', 'mobile', 'desktop'];

export const MOBILE_UA_PATTERN =
  /\b(?:iPhone|iPad|iPod|Android|Mobile|Windows Phone|WebOS|BlackBerry|Opera Mini|IEMobile)\b|Telegram/i;
export const MOBILE_COARSE_MEDIA_QUERY = '(max-width: 1023px) and (pointer: coarse)';
export const MOBILE_NARROW_MEDIA_QUERY = '(max-width: 767px)';
export const KEYBOARD_OPEN_HEIGHT_DELTA_PX = 120;

export interface MobileDetectionInput {
  userAgent?: string | null;
  userAgentDataMobile?: boolean | null;
  maxTouchPoints?: number | null;
  coarsePointerNarrow?: boolean | null;
  narrowViewport?: boolean | null;
}

export interface MobileModeState {
  preference: ViewModePreference;
  autoDetectedMobile: boolean;
  isMobileMode: boolean;
  setPreference: (next: ViewModePreference) => void;
}

export interface VisualViewportMetricsInput {
  innerHeight: number;
  viewportHeight?: number | null;
  viewportOffsetTop?: number | null;
}

export interface VisualViewportMetrics {
  heightPx: number;
  offsetTop: number;
  keyboardLikelyOpen: boolean;
  shouldResetWindowScroll: boolean;
}

export interface TerminalTextareaLike {
  autocapitalize?: string;
  autocomplete?: string;
  spellcheck: boolean;
  inputMode: string;
  setAttribute(name: string, value: string): void;
  focus(options?: { preventScroll?: boolean }): void;
  blur(): void;
}

export interface ConfigureTerminalTextareaOptions {
  suppressed?: boolean;
}

export interface TerminalKeyboardState {
  keyboardOpen: boolean;
  keyboardSuppressed: boolean;
}

export type TerminalKeyboardEvent =
  | 'textarea_focus'
  | 'textarea_blur'
  | 'viewport_keyboard_closed'
  | 'show_button'
  | 'hide_button';

export const INITIAL_TERMINAL_KEYBOARD_STATE: TerminalKeyboardState = {
  keyboardOpen: false,
  keyboardSuppressed: false,
};

export interface MobileTerminalShortcutKey {
  id: string;
  testId: string;
  label: string;
  ariaLabel: string;
  seq: string;
}

export const MOBILE_TERMINAL_SHORTCUT_KEYS: readonly MobileTerminalShortcutKey[] = [
  { id: 'esc', testId: 'terminal-key-esc', label: 'Esc', ariaLabel: 'Escape', seq: '\x1b' },
  { id: 'tab', testId: 'terminal-key-tab', label: 'Tab', ariaLabel: 'Tab', seq: '\t' },
  { id: 'ctrl-c', testId: 'terminal-key-ctrl-c', label: 'Ctrl+C', ariaLabel: 'Control C', seq: '\x03' },
  { id: 'ctrl-d', testId: 'terminal-key-ctrl-d', label: 'Ctrl+D', ariaLabel: 'Control D', seq: '\x04' },
  { id: 'ctrl-l', testId: 'terminal-key-ctrl-l', label: 'Ctrl+L', ariaLabel: 'Control L', seq: '\x0c' },
  { id: 'up', testId: 'terminal-key-up', label: '↑', ariaLabel: 'Up arrow', seq: '\x1b[A' },
  { id: 'down', testId: 'terminal-key-down', label: '↓', ariaLabel: 'Down arrow', seq: '\x1b[B' },
  { id: 'left', testId: 'terminal-key-left', label: '←', ariaLabel: 'Left arrow', seq: '\x1b[D' },
  { id: 'right', testId: 'terminal-key-right', label: '→', ariaLabel: 'Right arrow', seq: '\x1b[C' },
  { id: 'pipe', testId: 'terminal-key-pipe', label: '|', ariaLabel: 'Pipe', seq: '|' },
  { id: 'slash', testId: 'terminal-key-slash', label: '/', ariaLabel: 'Slash', seq: '/' },
  { id: 'dash', testId: 'terminal-key-dash', label: '-', ariaLabel: 'Dash', seq: '-' },
  { id: 'tilde', testId: 'terminal-key-tilde', label: '~', ariaLabel: 'Tilde', seq: '~' },
  { id: 'colon', testId: 'terminal-key-colon', label: ':', ariaLabel: 'Colon', seq: ':' },
] as const;

type PreferenceListener = (next: ViewModePreference) => void;
const preferenceListeners = new Set<PreferenceListener>();

/** Validate arbitrary input strictly against the closed `'auto' | 'mobile' | 'desktop'` enum. */
export function parseViewModePreference(raw: unknown): ViewModePreference {
  if (raw === 'auto' || raw === 'mobile' || raw === 'desktop') {
    return raw;
  }
  return 'auto';
}

export function getStoredViewModePreference(
  storage?: Pick<Storage, 'getItem'> | null,
): ViewModePreference {
  if (!storage && typeof window === 'undefined') return 'auto';
  try {
    const target = storage ?? window.localStorage;
    return parseViewModePreference(target.getItem(VIEW_MODE_STORAGE_KEY));
  } catch {
    return 'auto';
  }
}

export function setStoredViewModePreference(
  next: ViewModePreference,
  storage?: Pick<Storage, 'setItem'> | null,
): ViewModePreference {
  const validated = parseViewModePreference(next);
  if (storage || typeof window !== 'undefined') {
    try {
      const target = storage ?? window.localStorage;
      target.setItem(VIEW_MODE_STORAGE_KEY, validated);
    } catch {
      // Private browsing / restricted storage: continue updating in-memory listeners cleanly.
    }
  }
  for (const listener of preferenceListeners) {
    listener(validated);
  }
  return validated;
}

export function subscribeViewModePreference(listener: PreferenceListener): () => void {
  preferenceListeners.add(listener);
  return () => {
    preferenceListeners.delete(listener);
  };
}

/**
 * Pure browser/WebView mobile detector.
 *
 * Returns `true` when ANY of:
 * 1. `userAgentDataMobile === true`
 * 2. Mobile or Telegram in-app WebView UA token matches (plus iPadOS Macintosh + maxTouchPoints > 1)
 * 3. `(max-width: 1023px) and (pointer: coarse)` matches
 * 4. `(max-width: 767px)` matches
 */
export function detectBrowserMobile(input: MobileDetectionInput): boolean {
  if (input.userAgentDataMobile === true) return true;

  const ua = typeof input.userAgent === 'string' ? input.userAgent : '';
  if (MOBILE_UA_PATTERN.test(ua)) return true;

  const touchPoints =
    typeof input.maxTouchPoints === 'number' && Number.isFinite(input.maxTouchPoints)
      ? input.maxTouchPoints
      : 0;
  if (/Macintosh/i.test(ua) && touchPoints > 1) return true;

  if (input.coarsePointerNarrow === true) return true;
  if (input.narrowViewport === true) return true;

  return false;
}

function safeMatchMediaMatches(query: string): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  try {
    return window.matchMedia(query).matches;
  } catch {
    return false;
  }
}

export function readBrowserMobileDetection(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false;
  }
  const nav = navigator as Navigator & { userAgentData?: { mobile?: boolean } };
  return detectBrowserMobile({
    userAgent: navigator.userAgent,
    userAgentDataMobile: nav.userAgentData?.mobile ?? false,
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
    coarsePointerNarrow: safeMatchMediaMatches(MOBILE_COARSE_MEDIA_QUERY),
    narrowViewport: safeMatchMediaMatches(MOBILE_NARROW_MEDIA_QUERY),
  });
}

export function resolveIsMobileMode(
  preference: ViewModePreference,
  autoDetectedMobile: boolean,
): boolean {
  if (preference === 'mobile') return true;
  if (preference === 'desktop') return false;
  return Boolean(autoDetectedMobile);
}

/** Pure visualViewport metric calculator for dynamic pane fitting and soft-keyboard detection. */
export function computeVisualViewportMetrics(
  input: VisualViewportMetricsInput,
): VisualViewportMetrics {
  const safeInner =
    Number.isFinite(input.innerHeight) && input.innerHeight > 0 ? input.innerHeight : 0;
  const rawHeight =
    input.viewportHeight != null &&
    Number.isFinite(input.viewportHeight) &&
    input.viewportHeight > 0
      ? input.viewportHeight
      : safeInner;
  const heightPx = Math.round(rawHeight);
  const offsetTop =
    input.viewportOffsetTop != null && Number.isFinite(input.viewportOffsetTop)
      ? Math.max(0, Math.round(input.viewportOffsetTop))
      : 0;
  const keyboardLikelyOpen =
    safeInner > 0 && heightPx > 0 && safeInner - heightPx > KEYBOARD_OPEN_HEIGHT_DELTA_PX;
  return {
    heightPx,
    offsetTop,
    keyboardLikelyOpen,
    shouldResetWindowScroll: offsetTop > 0,
  };
}

/**
 * Guard xterm FitAddon / PTY resize emissions against CSS-hidden (`display: none`)
 * or zero-height containers, which otherwise emit degenerate resize frames (e.g. `rows: 1`).
 */
export function canMeasureTerminalHost(
  container: { clientWidth: number; clientHeight: number } | null | undefined,
): boolean {
  return Boolean(container && container.clientWidth > 0 && container.clientHeight > 0);
}

/**
 * Configure xterm's hidden helper textarea so mobile keyboards never auto-capitalize
 * `kubectl`, corrupt `--` flags, or trigger spellcheck, while honoring keyboard suppression.
 */
export function configureTerminalTextareaForMobile(
  textarea: TerminalTextareaLike | null | undefined,
  options: ConfigureTerminalTextareaOptions = {},
): void {
  if (!textarea) return;
  textarea.setAttribute('autocapitalize', 'off');
  textarea.setAttribute('autocomplete', 'off');
  textarea.setAttribute('autocorrect', 'off');
  textarea.setAttribute('spellcheck', 'false');
  textarea.setAttribute('enterkeyhint', 'enter');
  textarea.spellcheck = false;
  if ('autocapitalize' in textarea) {
    textarea.autocapitalize = 'off';
  }
  if ('autocomplete' in textarea) {
    textarea.autocomplete = 'off';
  }
  textarea.inputMode = options.suppressed ? 'none' : 'text';
}

/**
 * Synchronously apply Show / Hide Keyboard mode to xterm's helper textarea.
 * Must be called directly inside a user-gesture handler when `visible` is `true`
 * so iOS Safari, Android Chrome, and Telegram WebView open the soft keyboard reliably.
 */
export function applyTerminalKeyboardMode(
  textarea: TerminalTextareaLike | null | undefined,
  visible: boolean,
): TerminalKeyboardState {
  if (visible) {
    if (textarea) {
      textarea.inputMode = 'text';
      textarea.focus({ preventScroll: true });
    }
    return { keyboardOpen: true, keyboardSuppressed: false };
  }
  if (textarea) {
    textarea.inputMode = 'none';
    textarea.blur();
  }
  return { keyboardOpen: false, keyboardSuppressed: true };
}

export function reduceTerminalKeyboardState(
  state: TerminalKeyboardState,
  event: TerminalKeyboardEvent,
): TerminalKeyboardState {
  switch (event) {
    case 'textarea_focus':
      return state.keyboardSuppressed
        ? state
        : { keyboardOpen: true, keyboardSuppressed: false };
    case 'textarea_blur':
      return { ...state, keyboardOpen: false };
    case 'viewport_keyboard_closed':
      return { ...state, keyboardOpen: false };
    case 'show_button':
      return { keyboardOpen: true, keyboardSuppressed: false };
    case 'hide_button':
      return { keyboardOpen: false, keyboardSuppressed: true };
  }
}

function subscribeMediaQuery(query: string, listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  let mql: MediaQueryList;
  try {
    mql = window.matchMedia(query);
  } catch {
    return () => {};
  }
  if (typeof mql.addEventListener === 'function') {
    mql.addEventListener('change', listener);
    return () => mql.removeEventListener('change', listener);
  }
  if (typeof mql.addListener === 'function') {
    mql.addListener(listener);
    return () => mql.removeListener(listener);
  }
  return () => {};
}

/**
 * Reactive mobile-mode hook synchronized across all components in the tab and across tabs.
 * In SSR / Node.js (`typeof window === 'undefined'`), defaults cleanly to desktop (`isMobileMode: false`).
 */
export function useMobileMode(): MobileModeState {
  const [preference, setPreferenceState] = useState<ViewModePreference>(() =>
    typeof window === 'undefined' ? 'auto' : getStoredViewModePreference(),
  );
  const [autoDetectedMobile, setAutoDetectedMobile] = useState<boolean>(() =>
    typeof window === 'undefined' ? false : readBrowserMobileDetection(),
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const refreshDetection = () => {
      setAutoDetectedMobile(readBrowserMobileDetection());
    };
    refreshDetection();

    const unsubscribePref = subscribeViewModePreference((next) => {
      setPreferenceState(next);
    });

    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === VIEW_MODE_STORAGE_KEY) {
        setPreferenceState(parseViewModePreference(event.newValue ?? getStoredViewModePreference()));
      }
    };

    const unsubCoarse = subscribeMediaQuery(MOBILE_COARSE_MEDIA_QUERY, refreshDetection);
    const unsubNarrow = subscribeMediaQuery(MOBILE_NARROW_MEDIA_QUERY, refreshDetection);
    window.addEventListener('storage', onStorage);
    window.addEventListener('resize', refreshDetection);

    return () => {
      unsubscribePref();
      unsubCoarse();
      unsubNarrow();
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('resize', refreshDetection);
    };
  }, []);

  const setPreference = useCallback((next: ViewModePreference) => {
    const validated = setStoredViewModePreference(next);
    setPreferenceState(validated);
  }, []);

  const isMobileMode = resolveIsMobileMode(preference, autoDetectedMobile);

  return {
    preference,
    autoDetectedMobile,
    isMobileMode,
    setPreference,
  };
}
