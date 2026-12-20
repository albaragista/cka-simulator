import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

import {
  applyTerminalKeyboardMode,
  canMeasureTerminalHost,
  computeVisualViewportMetrics,
  configureTerminalTextareaForMobile,
  detectBrowserMobile,
  getStoredViewModePreference,
  INITIAL_TERMINAL_KEYBOARD_STATE,
  MOBILE_TERMINAL_SHORTCUT_KEYS,
  parseViewModePreference,
  reduceTerminalKeyboardState,
  resolveIsMobileMode,
  setStoredViewModePreference,
  subscribeViewModePreference,
  VIEW_MODE_STORAGE_KEY,
  type TerminalTextareaLike,
  type ViewModePreference,
} from '../src/lib/mobileMode.ts';
import type { ExerciseSummary, MockExamDetail, SessionView } from '../src/lib/types.ts';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@xterm/xterm' || specifier === '@xterm/addon-fit') {
      return {
        url: `virtual:${specifier}`,
        shortCircuit: true,
      };
    }
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
        for (const ext of ['.ts', '.tsx']) {
          try {
            return nextResolve(`${specifier}${ext}`, context);
          } catch {
            // Try next extension
          }
        }
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url === 'virtual:@xterm/xterm') {
      return {
        format: 'module',
        source: 'export class Terminal {}',
        shortCircuit: true,
      };
    }
    if (url === 'virtual:@xterm/addon-fit') {
      return {
        format: 'module',
        source: 'export class FitAddon {}',
        shortCircuit: true,
      };
    }
    if (url.endsWith('.json')) {
      return {
        format: 'json',
        source: readFileSync(fileURLToPath(url), 'utf8'),
        shortCircuit: true,
      };
    }
    if (url.endsWith('.tsx')) {
      const source = readFileSync(fileURLToPath(url), 'utf8');
      const transpiled = ts.transpileModule(source, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          verbatimModuleSyntax: true,
        },
      });
      return {
        format: 'module',
        source: transpiled.outputText,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { ViewModeToggle } = await import('../src/components/ViewModeToggle.tsx');
const { TerminalPane, TerminalRestrictionInfoBanner } = await import(
  '../src/components/TerminalPane.tsx'
);
const { TopBar } = await import('../src/components/TopBar.tsx');
const { Sidebar } = await import('../src/components/Sidebar.tsx');
const { UsageSettings } = await import('../src/components/UsageSettings.tsx');
const { KnowledgeReadingTimer } = await import('../src/components/KnowledgeReadingTimer.tsx');
const { ExamScreen } = await import('../src/screens/ExamScreen.tsx');
const { StartScreen } = await import('../src/screens/StartScreen.tsx');

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeLabSession(overrides: Partial<SessionView> = {}): SessionView {
  return {
    id: 'sess-mobile-1',
    cluster: 'cka-mobile-1',
    status: 'running',
    exerciseNumber: 1,
    exam: null,
    prep: null,
    ...overrides,
  };
}

function makeExercise(number = 1, title = 'Inspect cluster nodes'): ExerciseSummary {
  return {
    number,
    id: `lab-${number}`,
    title,
    domain: 'cluster-architecture',
    domainName: 'Cluster Architecture, Installation & Configuration',
    domainWeight: 25,
    difficulty: 'Easy',
    estimatedMinutes: 10,
    runnable: 'direct',
    countsTowardWeight: true,
    summary: 'Inspect nodes and verify readiness across the cluster.',
    requirements: ['Verify node Ready status'],
    gotchas: [],
    keyLearning: [],
    conventions: [],
    context: [],
    setupProse: [],
    setupBlocks: [],
    solution: { summary: '', prose: [], blocks: [] },
    tasks: [],
    taskText: [],
    taskChecks: ['Node is Ready'],
    verifyBlocks: [],
    cleanupBlocks: [],
    resources: [],
    hints: [],
    links: [],
  };
}

function makeMockExam(): MockExamDetail {
  return {
    id: 'mock-1',
    title: 'CKA Mock Exam 1',
    durationMinutes: 120,
    passingScore: 66,
    questionCount: 2,
    intro: [],
    questions: [
      {
        number: 1,
        id: 'q1',
        title: 'Create nginx Pod',
        domain: 'workloads-scheduling',
        points: 7,
        timeBudgetMinutes: 6,
        prompt: ['Create a pod named web using image nginx.'],
        contextCommands: ['kubectl config use-context k8s'],
        taskSteps: [],
        taskChecks: ['Pod web is Running'],
      },
      {
        number: 2,
        id: 'q2',
        title: 'Expose service',
        domain: 'services-networking',
        points: 8,
        timeBudgetMinutes: 6,
        prompt: ['Expose pod web as ClusterIP on port 80.'],
        contextCommands: [],
        taskSteps: [],
        taskChecks: [],
      },
    ],
  };
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, '').trim();
  const num = Number.parseInt(clean, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function parseCssThemeTokens(css: string, section: 'dark' | 'light'): Record<string, string> {
  const regex =
    section === 'dark'
      ? /@theme\s*\{([\s\S]*?)\n\}/g
      : /:root\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/g;
  const tokens: Record<string, string> = {};
  for (const blockMatch of css.matchAll(regex)) {
    for (const match of blockMatch[1]!.matchAll(/--([a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g)) {
      tokens[match[1]!] = match[2]!;
    }
  }
  assert.ok(
    Object.keys(tokens).length > 0,
    `Expected ${section} theme color tokens in styles.css`,
  );
  return tokens;
}

test('1. detectBrowserMobile identifies iOS Safari, Android Chrome, Telegram WebView, iPadOS touch, userAgentData, and coarse/narrow viewports while excluding desktop browsers', () => {
  // Positive UA & WebView signals
  assert.equal(
    detectBrowserMobile({
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
    }),
    true,
  );
  assert.equal(
    detectBrowserMobile({
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
    }),
    true,
  );
  // Telegram in-app WebView (iOS & Android)
  assert.equal(
    detectBrowserMobile({
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Telegram/10.12',
    }),
    true,
  );
  assert.equal(
    detectBrowserMobile({
      userAgent:
        'Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Telegram-Android/10.12.0',
    }),
    true,
  );
  // Telegram WebView even with stripped desktop-like UA token
  assert.equal(
    detectBrowserMobile({
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Telegram/10.0',
    }),
    true,
  );
  // iPadOS desktop-UA touch heuristic (Macintosh + maxTouchPoints > 1)
  assert.equal(
    detectBrowserMobile({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
      maxTouchPoints: 5,
    }),
    true,
  );
  // Client Hints userAgentData.mobile
  assert.equal(
    detectBrowserMobile({
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/125.0.0.0',
      userAgentDataMobile: true,
    }),
    true,
  );
  // Media queries: coarse pointer <= 1023px and narrow viewport <= 767px
  assert.equal(
    detectBrowserMobile({
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/125.0.0.0',
      coarsePointerNarrow: true,
    }),
    true,
  );
  assert.equal(
    detectBrowserMobile({
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/125.0.0.0',
      narrowViewport: true,
    }),
    true,
  );

  // Negative desktop signals: Chrome, Safari, Firefox (including macOS with maxTouchPoints <= 1)
  for (const ua of [
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:126.0) Gecko/20100101 Firefox/126.0',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  ]) {
    assert.equal(
      detectBrowserMobile({
        userAgent: ua,
        userAgentDataMobile: false,
        maxTouchPoints: 0,
        coarsePointerNarrow: false,
        narrowViewport: false,
      }),
      false,
      `Expected desktop UA to not trigger mobile mode: ${ua}`,
    );
  }
});

test('2. cka-view-mode enforces closed enum validation, survives private-browsing storage errors, resolves overrides, and renders ViewModeToggle across chrome surfaces', () => {
  assert.equal(VIEW_MODE_STORAGE_KEY, 'cka-view-mode');
  assert.equal(parseViewModePreference('auto'), 'auto');
  assert.equal(parseViewModePreference('mobile'), 'mobile');
  assert.equal(parseViewModePreference('desktop'), 'desktop');
  for (const tampered of [
    null,
    undefined,
    '',
    'tablet',
    'MOBILE',
    '<script>alert(1)</script>',
    '__proto__',
    123,
    {},
  ]) {
    assert.equal(parseViewModePreference(tampered), 'auto');
  }

  // Storage read/write & listener broadcast
  const backing = new Map<string, string>();
  const fakeStorage = {
    getItem: (k: string) => backing.get(k) ?? null,
    setItem: (k: string, v: string) => {
      backing.set(k, v);
    },
  };
  assert.equal(getStoredViewModePreference(fakeStorage), 'auto');
  backing.set(VIEW_MODE_STORAGE_KEY, 'injected-evil');
  assert.equal(getStoredViewModePreference(fakeStorage), 'auto');

  const seen: ViewModePreference[] = [];
  const unsubscribe = subscribeViewModePreference((next) => seen.push(next));
  try {
    setStoredViewModePreference('mobile', fakeStorage);
    assert.equal(backing.get(VIEW_MODE_STORAGE_KEY), 'mobile');
    assert.equal(getStoredViewModePreference(fakeStorage), 'mobile');
    setStoredViewModePreference('desktop', fakeStorage);
    assert.equal(backing.get(VIEW_MODE_STORAGE_KEY), 'desktop');
    setStoredViewModePreference('tampered' as ViewModePreference, fakeStorage);
    assert.equal(backing.get(VIEW_MODE_STORAGE_KEY), 'auto');
    assert.deepEqual(seen, ['mobile', 'desktop', 'auto']);
  } finally {
    unsubscribe();
  }

  // Throwing storage (Private Browsing) never throws
  const throwingStorage = {
    getItem: () => {
      throw new Error('SecurityError');
    },
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
  };
  assert.equal(getStoredViewModePreference(throwingStorage), 'auto');
  assert.equal(setStoredViewModePreference('mobile', throwingStorage), 'mobile');

  // resolveIsMobileMode matrix
  assert.equal(resolveIsMobileMode('mobile', false), true);
  assert.equal(resolveIsMobileMode('mobile', true), true);
  assert.equal(resolveIsMobileMode('desktop', true), false);
  assert.equal(resolveIsMobileMode('desktop', false), false);
  assert.equal(resolveIsMobileMode('auto', true), true);
  assert.equal(resolveIsMobileMode('auto', false), false);

  // ViewModeToggle SSR markup
  const toggleHtml = renderToStaticMarkup(
    React.createElement(ViewModeToggle, { preferenceOverride: 'mobile' }),
  );
  assert.match(toggleHtml, /role="group"/);
  assert.match(toggleHtml, /aria-label="View mode"/);
  assert.match(toggleHtml, /data-testid="view-mode-toggle"/);
  assert.match(toggleHtml, /data-testid="view-mode-auto"[^>]*aria-pressed="false"/);
  assert.match(toggleHtml, /data-testid="view-mode-mobile"[^>]*aria-pressed="true"/);
  assert.match(toggleHtml, /data-testid="view-mode-desktop"[^>]*aria-pressed="false"/);

  // ViewModeToggle is mounted in TopBar, Sidebar, StartScreen header, and UsageSettings
  const topBarHtml = renderToStaticMarkup(
    React.createElement(TopBar, {
      mode: 'exam',
      onModeChange: () => {},
      visibleModes: ['exam', 'exercise'],
      remainingMs: 60_000,
      cluster: 'cka-1',
      submitted: false,
      submitLabel: 'Submit',
      submitDisabled: false,
      showDoneDot: false,
      allDone: false,
      onSubmit: () => {},
    }),
  );
  assert.match(topBarHtml, /data-testid="view-mode-toggle"/);
  // Multi-option ModeControl is reachable below 640px (not hidden sm:flex)
  assert.match(topBarHtml, /role="tablist"[^>]*aria-label="Practice mode"[^>]*class="[^"]*\bflex\b/);
  assert.doesNotMatch(
    topBarHtml,
    /role="tablist"[^>]*aria-label="Practice mode"[^>]*class="[^"]*\bhidden sm:flex\b/,
  );

  const sidebarHtml = renderToStaticMarkup(
    React.createElement(Sidebar, {
      active: 'dashboard',
      onSelect: () => {},
      mobileOpen: false,
      onCloseMobile: () => {},
    }),
  );
  assert.match(sidebarHtml, /data-testid="view-mode-toggle"/);

  const settingsHtml = renderToStaticMarkup(
    React.createElement(UsageSettings, {
      initialUsage: null,
    }),
  );
  assert.match(settingsHtml, /data-testid="view-mode-toggle"/);

  const startHtml = renderToStaticMarkup(
    React.createElement(StartScreen, {
      exams: [],
      loading: false,
      creatingId: null,
      error: null,
      onStart: () => {},
      exercises: [],
      history: [],
      attendance: [],
      attendanceLoading: false,
      startingLab: null,
      onStartLab: () => {},
      onOpenHistory: () => {},
      studyPaths: [],
      studyPathsLoading: false,
      studyProfile: {},
      studyProgress: { pathId: null, done: [] },
      studySaving: false,
      openPathView: null,
      openPathLoading: false,
      onSaveProfile: () => {},
      onStartPath: () => {},
      onToggleDone: () => {},
      onViewPath: () => {},
      onClosePath: () => {},
      activeView: 'dashboard',
      onSelectView: () => {},
      mobileOpen: false,
      onMobileChange: () => {},
    }),
  );
  assert.match(startHtml, /data-testid="view-mode-toggle"/);
});

test('3. TerminalPane SSR renders mobile toolbar, Show/Hide Keyboard toggle, all 14 touch keys, and compact expandable restriction banner only when mobileMode && sessionId', () => {
  // Mobile mode + active session (keyboard initially closed -> Show Keyboard)
  const mobileClosedHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      sessionId: 'sess-mob',
      cluster: 'cka-mob',
      mobileMode: true,
      initialKeyboardOpen: false,
    }),
  );
  assert.match(mobileClosedHtml, /data-testid="terminal-mobile-toolbar"/);
  assert.match(
    mobileClosedHtml,
    /data-testid="terminal-keyboard-toggle"[^>]*aria-pressed="false"[^>]*>Show Keyboard<\/button>/,
  );
  assert.match(mobileClosedHtml, /data-testid="terminal-mobile-keybar"/);
  assert.match(mobileClosedHtml, /role="toolbar"/);
  assert.match(mobileClosedHtml, /aria-label="Terminal special keys"/);
  for (const key of MOBILE_TERMINAL_SHORTCUT_KEYS) {
    assert.match(
      mobileClosedHtml,
      new RegExp(`data-testid="${key.testId}"`),
      `Missing touch key ${key.testId}`,
    );
  }
  // Compact 1-line mobile restriction info banner (collapsed by default -> Details button, guidance copy hidden)
  assert.match(mobileClosedHtml, /data-testid="terminal-restriction-info-banner"/);
  assert.match(
    mobileClosedHtml,
    /data-testid="terminal-restriction-info-toggle"[^>]*aria-expanded="false"[^>]*>Details<\/button>/,
  );
  assert.equal(mobileClosedHtml.includes('Allowed: kubectl'), false);

  // Mobile mode + keyboard open + expanded info banner -> Hide Keyboard & Hide button + full copy
  const mobileOpenExpandedHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      sessionId: 'sess-mob-2',
      cluster: 'cka-mob',
      mobileMode: true,
      initialKeyboardOpen: true,
      initialInfoBannerExpanded: true,
    }),
  );
  assert.match(
    mobileOpenExpandedHtml,
    /data-testid="terminal-keyboard-toggle"[^>]*aria-pressed="true"[^>]*>Hide Keyboard<\/button>/,
  );
  assert.match(
    mobileOpenExpandedHtml,
    /data-testid="terminal-restriction-info-toggle"[^>]*aria-expanded="true"[^>]*>Hide<\/button>/,
  );
  assert.equal(mobileOpenExpandedHtml.includes('Allowed: kubectl, helm, etcdctl'), true);

  // Desktop mode -> zero mobile toolbar, zero keybar, zero disclosure toggle (full desktop banner intact)
  const desktopHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      sessionId: 'sess-desk',
      cluster: 'cka-desk',
      mobileMode: false,
    }),
  );
  assert.equal(desktopHtml.includes('data-testid="terminal-mobile-toolbar"'), false);
  assert.equal(desktopHtml.includes('data-testid="terminal-keyboard-toggle"'), false);
  assert.equal(desktopHtml.includes('data-testid="terminal-mobile-keybar"'), false);
  assert.equal(desktopHtml.includes('data-testid="terminal-restriction-info-toggle"'), false);
  assert.equal(desktopHtml.includes('Allowed: kubectl, helm, etcdctl'), true);

  // Mobile mode with sessionId === null -> zero mobile toolbar / keybar
  const nullSessionMobileHtml = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      sessionId: null,
      cluster: null,
      mobileMode: true,
    }),
  );
  assert.equal(nullSessionMobileHtml.includes('data-testid="terminal-mobile-toolbar"'), false);
  assert.equal(nullSessionMobileHtml.includes('data-testid="terminal-keyboard-toggle"'), false);
  assert.equal(nullSessionMobileHtml.includes('data-testid="terminal-mobile-keybar"'), false);

  // Standalone TerminalRestrictionInfoBanner in mobileMode fires onToggleExpanded and onDismiss
  let toggleCount = 0;
  let dismissCount = 0;
  const mobileBannerTree = TerminalRestrictionInfoBanner({
    mobileMode: true,
    expanded: false,
    onToggleExpanded: () => {
      toggleCount += 1;
    },
    onDismiss: () => {
      dismissCount += 1;
    },
  });
  const walk = (node: React.ReactNode): React.ReactElement<Record<string, unknown>>[] => {
    if (!node || typeof node !== 'object') return [];
    if (Array.isArray(node)) return node.flatMap(walk);
    if (React.isValidElement<Record<string, unknown>>(node)) {
      return [node, ...walk(node.props.children as React.ReactNode)];
    }
    return [];
  };
  const buttons = walk(mobileBannerTree).filter((el) => el.type === 'button');
  const toggleBtn = buttons.find((b) => b.props['data-testid'] === 'terminal-restriction-info-toggle');
  const dismissBtn = buttons.find((b) => b.props['data-testid'] === 'terminal-restriction-info-dismiss');
  assert.ok(toggleBtn && dismissBtn);
  (toggleBtn.props.onClick as () => void)();
  (dismissBtn.props.onClick as () => void)();
  assert.equal(toggleCount, 1);
  assert.equal(dismissCount, 1);
});

test('4. Show / Hide Keyboard state machine, textarea mobile attributes, and visualViewport height/keyboard calculation', () => {
  const attrs = new Map<string, string>();
  const focusCalls: Array<{ preventScroll?: boolean } | undefined> = [];
  let blurCalls = 0;

  const mockTextarea: TerminalTextareaLike = {
    autocapitalize: 'sentences',
    autocomplete: 'on',
    spellcheck: true,
    inputMode: 'text',
    setAttribute(name, value) {
      attrs.set(name, value);
    },
    focus(options) {
      focusCalls.push(options);
    },
    blur() {
      blurCalls += 1;
    },
  };

  configureTerminalTextareaForMobile(mockTextarea);
  assert.equal(attrs.get('autocapitalize'), 'off');
  assert.equal(attrs.get('autocomplete'), 'off');
  assert.equal(attrs.get('autocorrect'), 'off');
  assert.equal(attrs.get('spellcheck'), 'false');
  assert.equal(attrs.get('enterkeyhint'), 'enter');
  assert.equal(mockTextarea.spellcheck, false);
  assert.equal(mockTextarea.autocapitalize, 'off');
  assert.equal(mockTextarea.autocomplete, 'off');
  assert.equal(mockTextarea.inputMode, 'text');

  // State machine lifecycle: initial -> user taps terminal -> Hide Keyboard -> tap while suppressed -> Show Keyboard -> OS dismiss
  let state = INITIAL_TERMINAL_KEYBOARD_STATE;
  assert.deepEqual(state, { keyboardOpen: false, keyboardSuppressed: false });

  // Natural terminal tap focuses textarea and opens keyboard
  state = reduceTerminalKeyboardState(state, 'textarea_focus');
  assert.deepEqual(state, { keyboardOpen: true, keyboardSuppressed: false });

  // User taps Hide Keyboard: latches inputMode='none' and calls blur()
  const hiddenResult = applyTerminalKeyboardMode(mockTextarea, false);
  state = reduceTerminalKeyboardState(state, 'hide_button');
  assert.deepEqual(hiddenResult, { keyboardOpen: false, keyboardSuppressed: true });
  assert.deepEqual(state, { keyboardOpen: false, keyboardSuppressed: true });
  assert.equal(mockTextarea.inputMode, 'none');
  assert.equal(blurCalls, 1);

  // Thumb-scrolling / accidental focus while suppressed must NOT re-open keyboard
  state = reduceTerminalKeyboardState(state, 'textarea_focus');
  assert.deepEqual(state, { keyboardOpen: false, keyboardSuppressed: true });

  // User taps Show Keyboard: synchronously sets inputMode='text' and focus({ preventScroll: true })
  const shownResult = applyTerminalKeyboardMode(mockTextarea, true);
  state = reduceTerminalKeyboardState(state, 'show_button');
  assert.deepEqual(shownResult, { keyboardOpen: true, keyboardSuppressed: false });
  assert.deepEqual(state, { keyboardOpen: true, keyboardSuppressed: false });
  assert.equal(mockTextarea.inputMode, 'text');
  assert.deepEqual(focusCalls, [{ preventScroll: true }]);

  // Native OS keyboard dismiss via blur or visualViewport recovery syncs keyboardOpen -> false
  state = reduceTerminalKeyboardState(state, 'textarea_blur');
  assert.equal(state.keyboardOpen, false);
  state = reduceTerminalKeyboardState(
    reduceTerminalKeyboardState(state, 'textarea_focus'),
    'viewport_keyboard_closed',
  );
  assert.equal(state.keyboardOpen, false);

  // visualViewport pure metrics
  assert.deepEqual(
    computeVisualViewportMetrics({ innerHeight: 844, viewportHeight: 844, viewportOffsetTop: 0 }),
    { heightPx: 844, offsetTop: 0, keyboardLikelyOpen: false, shouldResetWindowScroll: false },
  );
  assert.deepEqual(
    computeVisualViewportMetrics({ innerHeight: 844, viewportHeight: 500.4, viewportOffsetTop: 24 }),
    { heightPx: 500, offsetTop: 24, keyboardLikelyOpen: true, shouldResetWindowScroll: true },
  );
  assert.deepEqual(
    computeVisualViewportMetrics({ innerHeight: 844, viewportHeight: 740, viewportOffsetTop: 0 }),
    { heightPx: 740, offsetTop: 0, keyboardLikelyOpen: false, shouldResetWindowScroll: false },
  );
});

test('5. MOBILE_TERMINAL_SHORTCUT_KEYS defines all 14 CKA keys with exact ANSI/control byte payloads and non-blurring pointer/mouse handlers', () => {
  assert.equal(MOBILE_TERMINAL_SHORTCUT_KEYS.length, 14);
  const expected: Array<[string, string, string]> = [
    ['terminal-key-esc', 'Esc', '\x1b'],
    ['terminal-key-tab', 'Tab', '\t'],
    ['terminal-key-ctrl-c', 'Ctrl+C', '\x03'],
    ['terminal-key-ctrl-d', 'Ctrl+D', '\x04'],
    ['terminal-key-ctrl-l', 'Ctrl+L', '\x0c'],
    ['terminal-key-up', '↑', '\x1b[A'],
    ['terminal-key-down', '↓', '\x1b[B'],
    ['terminal-key-left', '←', '\x1b[D'],
    ['terminal-key-right', '→', '\x1b[C'],
    ['terminal-key-pipe', '|', '|'],
    ['terminal-key-slash', '/', '/'],
    ['terminal-key-dash', '-', '-'],
    ['terminal-key-tilde', '~', '~'],
    ['terminal-key-colon', ':', ':'],
  ];

  for (let i = 0; i < expected.length; i += 1) {
    const [testId, label, seq] = expected[i]!;
    const key = MOBILE_TERMINAL_SHORTCUT_KEYS[i]!;
    assert.equal(key.testId, testId);
    assert.equal(key.label, label);
    assert.equal(key.seq, seq);
  }

  // Verify TerminalPane.tsx prevents default on both onPointerDown and onMouseDown for keybar buttons
  const terminalPaneSrc = readFileSync(
    path.join(WEB_ROOT, 'src/components/TerminalPane.tsx'),
    'utf8',
  );
  assert.match(terminalPaneSrc, /onPointerDown=\{\(e\) => e\.preventDefault\(\)\}/);
  assert.match(terminalPaneSrc, /onMouseDown=\{\(e\) => e\.preventDefault\(\)\}/);
  assert.match(terminalPaneSrc, /onClick=\{\(\) => sendTerminalInput\(key\.seq\)\}/);
});

test('6. ExamScreen renders fitted visualViewport container, mobile workspace tabs, Task Peek, Ref/Nav tabs, persistent TerminalPane slot across tab switches, and compact mobile KnowledgeReadingTimer pill', () => {
  const labSession = makeLabSession();
  const exercises = [makeExercise(1, 'Cluster upgrade & etcd backup')];

  // Exercise mode, Mobile Mode, initialMobileTab = 'task'
  const mobileTaskHtml = renderToStaticMarkup(
    React.createElement(ExamScreen, {
      session: labSession,
      exam: null,
      onExit: () => {},
      onGraded: () => {},
      history: [],
      mobileMode: true,
      initialMobileTab: 'task',
      initialExercises: exercises,
    }),
  );
  assert.match(mobileTaskHtml, /style="height:var\(--app-vvh, 100dvh\)"/);
  assert.match(mobileTaskHtml, /data-testid="mobile-workspace-tabs"/);
  assert.match(mobileTaskHtml, /data-testid="mobile-tab-task"[^>]*aria-selected="true"/);
  assert.match(mobileTaskHtml, /data-testid="mobile-tab-terminal"[^>]*aria-selected="false"/);
  assert.match(mobileTaskHtml, /data-testid="mobile-tab-aux"[^>]*aria-selected="false"[^>]*>Ref<\/button>/);
  // Task pane visible, Terminal pane STILL mounted in DOM (hidden via CSS class, zero unmount!)
  assert.match(mobileTaskHtml, /data-testid="exam-task-pane-slot" class="flex min-h-0 w-full flex-1 flex-col"/);
  assert.match(mobileTaskHtml, /data-testid="exam-terminal-pane-slot" class="hidden"/);
  assert.match(mobileTaskHtml, /data-testid="terminal-mobile-toolbar"/);
  assert.match(mobileTaskHtml, /data-testid="mobile-task-peek"/);
  assert.match(mobileTaskHtml, /Lab 1: Cluster upgrade &amp; etcd backup/);

  // Exercise mode, Mobile Mode, initialMobileTab = 'terminal'
  const mobileTermHtml = renderToStaticMarkup(
    React.createElement(ExamScreen, {
      session: labSession,
      exam: null,
      onExit: () => {},
      onGraded: () => {},
      history: [],
      mobileMode: true,
      initialMobileTab: 'terminal',
      initialExercises: exercises,
    }),
  );
  assert.match(mobileTermHtml, /data-testid="exam-task-pane-slot" class="hidden"/);
  assert.match(mobileTermHtml, /data-testid="exam-terminal-pane-slot" class="flex min-h-0 min-w-0 flex-1 flex-col"/);
  assert.match(mobileTermHtml, /data-testid="mobile-tab-terminal"[^>]*aria-selected="true"/);

  // Exercise mode, Mobile Mode, initialMobileTab = 'aux' -> full-width Ref panel + TerminalPane STILL mounted
  const mobileRefHtml = renderToStaticMarkup(
    React.createElement(ExamScreen, {
      session: labSession,
      exam: null,
      onExit: () => {},
      onGraded: () => {},
      history: [],
      mobileMode: true,
      initialMobileTab: 'aux',
      initialExercises: exercises,
    }),
  );
  assert.match(mobileRefHtml, /data-testid="lab-reference-panel"/);
  assert.match(mobileRefHtml, /max-w-none/);
  assert.match(mobileRefHtml, /data-testid="exam-terminal-pane-slot" class="hidden"/);
  assert.match(mobileRefHtml, /data-testid="terminal-mobile-toolbar"/);

  // Exam mode, Mobile Mode, initialMobileTab = 'aux' -> Nav tab with mobile question navigator + Task Peek shows Q1 points
  const examDetail = makeMockExam();
  const examSession = makeLabSession({ exerciseNumber: null, exam: { examId: 'mock-1', startedAt: new Date().toISOString(), durationMinutes: 120, submitted: false } });
  const mobileExamAuxHtml = renderToStaticMarkup(
    React.createElement(ExamScreen, {
      session: examSession,
      exam: examDetail,
      onExit: () => {},
      onGraded: () => {},
      history: [],
      mobileMode: true,
      initialMobileTab: 'aux',
    }),
  );
  assert.match(mobileExamAuxHtml, /data-testid="mobile-tab-aux"[^>]*aria-selected="true"[^>]*>Nav<\/button>/);
  assert.match(mobileExamAuxHtml, /data-testid="mobile-question-navigator"/);
  assert.match(mobileExamAuxHtml, /Q1: Create nginx Pod · 7 pts/);
  assert.match(mobileExamAuxHtml, /data-testid="exam-terminal-pane-slot" class="hidden"/);

  // Desktop mode -> zero mobile workspace tabs, both Task & Terminal visible in flex row
  const desktopExamHtml = renderToStaticMarkup(
    React.createElement(ExamScreen, {
      session: labSession,
      exam: null,
      onExit: () => {},
      onGraded: () => {},
      history: [],
      mobileMode: false,
      initialExercises: exercises,
    }),
  );
  assert.equal(desktopExamHtml.includes('data-testid="mobile-workspace-tabs"'), false);
  assert.equal(desktopExamHtml.includes('data-testid="mobile-task-peek"'), false);
  assert.match(desktopExamHtml, /data-testid="exam-terminal-pane-slot" class="flex min-h-0 min-w-0 flex-1 flex-col"/);

  // Blank cluster session -> no mobile workspace tabs
  const blankSession = makeLabSession({ exerciseNumber: null, exam: null });
  const blankMobileHtml = renderToStaticMarkup(
    React.createElement(ExamScreen, {
      session: blankSession,
      exam: null,
      onExit: () => {},
      onGraded: () => {},
      history: [],
      mobileMode: true,
    }),
  );
  assert.equal(blankMobileHtml.includes('data-testid="mobile-workspace-tabs"'), false);
  assert.match(blankMobileHtml, /data-testid="terminal-mobile-toolbar"/);

  // KnowledgeReadingTimer renders compact mobile pill by default in Mobile Mode
  const mobileTimerHtml = renderToStaticMarkup(
    React.createElement(KnowledgeReadingTimer, {
      activeId: 'f-architecture',
      mobileMode: true,
      initialSnapshot: {
        loading: false,
        status: 'counting',
        totalMs: 65_000,
      },
    }),
  );
  assert.match(mobileTimerHtml, /data-testid="knowledge-timer-mobile-pill"/);
  assert.doesNotMatch(mobileTimerHtml, /data-testid="knowledge-timer-expanded"/);
  assert.match(mobileTimerHtml, /01:05/);
});

test('7. WCAG AA contrast (>= 4.5:1 in dark & light themes), zero auto-zoom >= 16px mobile inputs, viewport meta, dvh modal, and diagram overflow hygiene', () => {
  const stylesCss = readFileSync(path.join(WEB_ROOT, 'src/styles.css'), 'utf8');
  const darkTokens = parseCssThemeTokens(stylesCss, 'dark');
  const lightTokens = parseCssThemeTokens(stylesCss, 'light');

  // Tailwind v4 emerald palette hex constants used by active mobile buttons/tabs/badges
  const EMERALD_800 = '#065f46';
  const EMERALD_900 = '#064e3b';
  const EMERALD_50 = '#ecfdf5';

  // Verify active emerald pill/tab/Hide Keyboard button contrast (>= 4.5:1 in both dark & light)
  assert.ok(
    contrastRatio(EMERALD_50, EMERALD_800) >= 4.5,
    `Expected emerald-50 on emerald-800 >= 4.5:1, got ${contrastRatio(EMERALD_50, EMERALD_800).toFixed(2)}`,
  );
  assert.ok(
    contrastRatio(EMERALD_50, EMERALD_900) >= 4.5,
    `Expected emerald-50 on emerald-900 >= 4.5:1, got ${contrastRatio(EMERALD_50, EMERALD_900).toFixed(2)}`,
  );

  // Verify token-based surfaces in BOTH dark and light themes:
  // - text-inv on bg-ink-3 (Show Keyboard button, keybar buttons, inactive workspace tabs, banner buttons)
  // - text-inv on bg-ink-2 (Task Peek, toolbar, banner body)
  // - text-inv-muted on bg-ink-2 (inactive ViewModeToggle options)
  for (const [themeName, tokens] of [
    ['dark', darkTokens],
    ['light', lightTokens],
  ] as const) {
    const invOnInk3 = contrastRatio(tokens['color-inv']!, tokens['color-ink-3']!);
    const invOnInk2 = contrastRatio(tokens['color-inv']!, tokens['color-ink-2']!);
    const mutedOnInk2 = contrastRatio(tokens['color-inv-muted']!, tokens['color-ink-2']!);

    assert.ok(
      invOnInk3 >= 4.5,
      `[${themeName}] text-inv on bg-ink-3 must be >= 4.5:1, got ${invOnInk3.toFixed(2)}`,
    );
    assert.ok(
      invOnInk2 >= 4.5,
      `[${themeName}] text-inv on bg-ink-2 must be >= 4.5:1, got ${invOnInk2.toFixed(2)}`,
    );
    assert.ok(
      mutedOnInk2 >= 4.5,
      `[${themeName}] text-inv-muted on bg-ink-2 must be >= 4.5:1, got ${mutedOnInk2.toFixed(2)}`,
    );
  }

  // Verify viewport meta & CSS dynamic height + xterm helper textarea 16px rule
  const indexHtml = readFileSync(path.join(WEB_ROOT, 'index.html'), 'utf8');
  assert.match(
    indexHtml,
    /<meta\s+name="viewport"\s+content="width=device-width, initial-scale=1\.0, viewport-fit=cover, interactive-widget=resizes-content"\s*\/>/,
  );
  assert.match(stylesCss, /--app-vvh:\s*100dvh;/);
  assert.match(stylesCss, /\.xterm\s+\.xterm-helper-textarea\s*\{[^}]*font-size:\s*16px\s*!important;/);

  // Verify KnowledgeDiagram overflow containment & DriveSyncPreviewModal dvh height
  const diagramSrc = readFileSync(path.join(WEB_ROOT, 'src/components/KnowledgeDiagram.tsx'), 'utf8');
  assert.match(diagramSrc, /max-w-full overflow-x-auto/);
  const driveModalSrc = readFileSync(
    path.join(WEB_ROOT, 'src/components/DriveSyncPreviewModal.tsx'),
    'utf8',
  );
  assert.match(driveModalSrc, /max-h-\[90dvh\]/);
  assert.equal(driveModalSrc.includes('max-h-[90vh]'), false);

  // Audit all 11 files containing text/number/date/password/search inputs, textareas, and selects for `text-base` (>= 16px on mobile)
  const formFilesWithExpectedTextBaseCount: Array<[string, number]> = [
    ['src/components/LockScreenGate.tsx', 1],
    ['src/components/TerminalPane.tsx', 1],
    ['src/components/CommandPalette.tsx', 1],
    ['src/components/ExercisePanel.tsx', 1],
    ['src/screens/StartScreen.tsx', 1],
    ['src/components/PracticeSessions.tsx', 3],
    ['src/components/KnowledgeView.tsx', 1],
    ['src/components/MappingView.tsx', 1],
    ['src/components/ScorePredictionView.tsx', 1],
    ['src/components/UsageSettings.tsx', 2],
    ['src/components/CalendarPlannerView.tsx', 3],
  ];

  for (const [rel, expectedCount] of formFilesWithExpectedTextBaseCount) {
    const src = readFileSync(path.join(WEB_ROOT, rel), 'utf8');
    const matches = src.match(/\btext-base sm:text-/g) ?? [];
    assert.ok(
      matches.length >= expectedCount,
      `Expected at least ${expectedCount} mobile-safe text-base form controls in ${rel}, found ${matches.length}`,
    );
  }
});

test('8. P1-1 regression: Hide Keyboard toggle prevents pointerdown/mousedown blur race and completes Show -> Hide -> Show cycle cleanly', () => {
  const terminalPaneSrc = readFileSync(
    path.join(WEB_ROOT, 'src/components/TerminalPane.tsx'),
    'utf8',
  );
  const toggleBtnMatch = terminalPaneSrc.match(
    /<button[\s\S]*?data-testid="terminal-keyboard-toggle"[\s\S]*?<\/button>/,
  );
  assert.ok(toggleBtnMatch, 'Expected terminal-keyboard-toggle button in TerminalPane.tsx');
  const toggleBtnSrc = toggleBtnMatch[0];
  assert.match(toggleBtnSrc, /onPointerDown=\{\(e\) => e\.preventDefault\(\)\}/);
  assert.match(toggleBtnSrc, /onMouseDown=\{\(e\) => e\.preventDefault\(\)\}/);
  assert.match(toggleBtnSrc, /if \(keyboardOpen\)\s*\{\s*hideKeyboard\(\);\s*\}\s*else\s*\{\s*showKeyboard\(\);\s*\}/);

  // Verify useTerminal.ts updates keyboardState BEFORE calling applyTerminalKeyboardMode
  // so synchronous textarea focus events during Show Keyboard never re-latch inputMode='none'.
  const useTerminalSrc = readFileSync(path.join(WEB_ROOT, 'src/hooks/useTerminal.ts'), 'utf8');
  const showIdx = useTerminalSrc.indexOf('const showKeyboard = useCallback');
  const hideIdx = useTerminalSrc.indexOf('const hideKeyboard = useCallback');
  assert.ok(showIdx !== -1 && hideIdx > showIdx);
  const showBody = useTerminalSrc.slice(showIdx, hideIdx);
  assert.ok(
    showBody.indexOf('updateKeyboardState(') < showBody.indexOf('applyTerminalKeyboardMode('),
    'showKeyboard must clear keyboardSuppressed before calling textarea.focus()',
  );

  // Simulate DOM focus/blur event delivery + pointerdown/mousedown preventDefault -> click cycle
  let focused = false;
  let state = INITIAL_TERMINAL_KEYBOARD_STATE;
  const focusCalls: Array<{ preventScroll?: boolean } | undefined> = [];
  let blurCalls = 0;

  const textarea: TerminalTextareaLike = {
    autocapitalize: 'off',
    autocomplete: 'off',
    spellcheck: false,
    inputMode: 'text',
    setAttribute() {},
    focus(options) {
      focusCalls.push(options);
      if (!focused) {
        focused = true;
        // Mirrors handleTextareaFocus in useTerminal.ts
        if (state.keyboardSuppressed) {
          textarea.inputMode = 'none';
          return;
        }
        state = reduceTerminalKeyboardState(state, 'textarea_focus');
      }
    },
    blur() {
      blurCalls += 1;
      if (focused) {
        focused = false;
        // Mirrors handleTextareaBlur in useTerminal.ts
        state = reduceTerminalKeyboardState(state, 'textarea_blur');
      }
    },
  };

  const showKeyboard = () => {
    state = reduceTerminalKeyboardState(state, 'show_button');
    applyTerminalKeyboardMode(textarea, true);
  };
  const hideKeyboard = () => {
    state = reduceTerminalKeyboardState(state, 'hide_button');
    applyTerminalKeyboardMode(textarea, false);
  };

  // Helper simulating pointer/mouse tap on terminal-keyboard-toggle where preventDefault blocks pre-click blur
  const tapToggleButton = () => {
    let pointerPrevented = false;
    let mousePrevented = false;
    // onPointerDown + onMouseDown call e.preventDefault()
    pointerPrevented = true;
    mousePrevented = true;
    if (!pointerPrevented && !mousePrevented && focused) {
      textarea.blur();
    }
    // onClick sees the preserved keyboardOpen state
    if (state.keyboardOpen) {
      hideKeyboard();
    } else {
      showKeyboard();
    }
  };

  // 1) Show Keyboard
  tapToggleButton();
  assert.equal(state.keyboardOpen, true);
  assert.equal(state.keyboardSuppressed, false);
  assert.equal(textarea.inputMode, 'text');
  assert.equal(focused, true);
  assert.deepEqual(focusCalls, [{ preventScroll: true }]);

  // 2) Hide Keyboard while textarea is focused (must NOT blur prior to click; latches inputMode="none" + blurs)
  tapToggleButton();
  assert.equal(state.keyboardOpen, false);
  assert.equal(state.keyboardSuppressed, true);
  assert.equal(textarea.inputMode, 'none');
  assert.equal(focused, false);
  assert.equal(blurCalls, 1);

  // 3) Show Keyboard again (must restore inputMode="text" + focus without handleTextareaFocus re-latching "none")
  tapToggleButton();
  assert.equal(state.keyboardOpen, true);
  assert.equal(state.keyboardSuppressed, false);
  assert.equal(textarea.inputMode, 'text');
  assert.equal(focused, true);
  assert.equal(focusCalls.length, 2);
});

test('9. P1-2 regression: canMeasureTerminalHost rejects 0x0/0px/null containers and guards every resize path in useTerminal.ts and terminalConnection.ts', () => {
  assert.equal(canMeasureTerminalHost(null), false);
  assert.equal(canMeasureTerminalHost(undefined), false);
  assert.equal(canMeasureTerminalHost({ clientWidth: 0, clientHeight: 0 }), false);
  assert.equal(canMeasureTerminalHost({ clientWidth: 390, clientHeight: 0 }), false);
  assert.equal(canMeasureTerminalHost({ clientWidth: 0, clientHeight: 400 }), false);
  assert.equal(canMeasureTerminalHost({ clientWidth: -1, clientHeight: 320 }), false);
  assert.equal(canMeasureTerminalHost({ clientWidth: 390, clientHeight: -1 }), false);
  assert.equal(canMeasureTerminalHost({ clientWidth: 390, clientHeight: 320 }), true);

  // Verify the consolidated refit scheduler in terminalConnection.ts and all resize hooks in useTerminal.ts
  // guard before fit.fit() / sendResize(...) and do not duplicate sendResize on visualViewport ticks.
  const useTerminalSrc = readFileSync(path.join(WEB_ROOT, 'src/hooks/useTerminal.ts'), 'utf8');
  const terminalConnectionSrc = readFileSync(
    path.join(WEB_ROOT, 'src/lib/terminalConnection.ts'),
    'utf8',
  );

  // Shared coalesced refit scheduler enforces canMeasureTerminalHost before calling fit() or onResize()
  const schedulerBlock = terminalConnectionSrc.match(
    /export function createTerminalRefitScheduler\([\s\S]*?\n\}/,
  );
  assert.ok(schedulerBlock, 'Expected createTerminalRefitScheduler in terminalConnection.ts');
  assert.match(
    schedulerBlock[0],
    /if \(!canMeasureTerminalHost\(container\)\) return false;[\s\S]*fit\(\);[\s\S]*onResize\(/,
  );

  // useTerminal.ts routes refitTerminal, initial refit, and ResizeObserver through refitScheduler
  // with canMeasureTerminalHost guards, and does not emit duplicate sendResize inside visualViewport resize.
  const refitTerminalBlock = useTerminalSrc.match(
    /const refitTerminal = useCallback\([\s\S]*?\}, \[\]\);/,
  );
  assert.ok(refitTerminalBlock, 'Expected consolidated refitTerminal callback');
  assert.match(refitTerminalBlock[0], /refitSchedulerRef\.current\?\.scheduleRefit\(/);

  const refitBlock = useTerminalSrc.match(/const refit = \(\) => \{[\s\S]*?\};/);
  assert.ok(refitBlock, 'Expected inner refit helper');
  assert.match(
    refitBlock[0],
    /if \(!canMeasureTerminalHost\(container\)\) return;[\s\S]*refitScheduler\.refitNow\(/,
  );

  const observerBlock = useTerminalSrc.match(
    /const observer = new ResizeObserver\(\(\) => \{[\s\S]*?\}\);/,
  );
  assert.ok(observerBlock, 'Expected ResizeObserver callback');
  assert.match(
    observerBlock[0],
    /if \(!canMeasureTerminalHost\(container\)\) return;[\s\S]*refitScheduler\.scheduleRefit\(\)/,
  );

  const vvBlock = useTerminalSrc.match(
    /const handleVisualViewportResize = \(\) => \{[\s\S]*?\n    \};/,
  );
  assert.ok(vvBlock, 'Expected handleVisualViewportResize handler');
  assert.match(vvBlock[0], /if \(!canMeasureTerminalHost\(container\)\) return;/);
  assert.doesNotMatch(vvBlock[0], /sendResize\(/);
});

test('10. P2-1 regression: ExamScreen in desktop mode (< lg override) caps task and reference pane heights so terminal retains usable height below 1024px', () => {
  const labSession = makeLabSession();
  const exercises = [makeExercise(1, 'Cluster upgrade & etcd backup')];

  const desktopLabHtml = renderToStaticMarkup(
    React.createElement(ExamScreen, {
      session: labSession,
      exam: null,
      onExit: () => {},
      onGraded: () => {},
      history: [],
      mobileMode: false,
      initialExercises: exercises,
    }),
  );

  const taskSlotMatch = desktopLabHtml.match(/data-testid="exam-task-pane-slot" class="([^"]+)"/);
  assert.ok(taskSlotMatch, 'Expected exam-task-pane-slot in desktop ExamScreen SSR');
  const taskSlotTokens = new Set(taskSlotMatch[1]!.split(/\s+/));
  assert.equal(taskSlotTokens.has('max-h-[45%]'), true);
  assert.equal(taskSlotTokens.has('lg:max-h-none'), true);
  assert.equal(taskSlotTokens.has('min-h-0'), true);
  assert.equal(taskSlotTokens.has('shrink-0'), true);
  assert.equal(taskSlotTokens.has('overflow-hidden'), true);

  const termSlotMatch = desktopLabHtml.match(/data-testid="exam-terminal-pane-slot" class="([^"]+)"/);
  assert.ok(termSlotMatch, 'Expected exam-terminal-pane-slot in desktop ExamScreen SSR');
  const termSlotTokens = new Set(termSlotMatch[1]!.split(/\s+/));
  assert.equal(termSlotTokens.has('min-h-0'), true);
  assert.equal(termSlotTokens.has('flex-1'), true);

  // Also verify Exam mode desktop SSR uses the same vertical split guard
  const examDetail = makeMockExam();
  const examSession = makeLabSession({
    exerciseNumber: null,
    exam: {
      examId: 'mock-1',
      startedAt: new Date().toISOString(),
      durationMinutes: 120,
      submitted: false,
    },
  });
  const desktopExamHtml = renderToStaticMarkup(
    React.createElement(ExamScreen, {
      session: examSession,
      exam: examDetail,
      onExit: () => {},
      onGraded: () => {},
      history: [],
      mobileMode: false,
    }),
  );
  assert.match(
    desktopExamHtml,
    /data-testid="exam-task-pane-slot" class="[^"]*\bmax-h-\[45%\][^"]*\blg:max-h-none\b/,
  );
  assert.match(
    desktopExamHtml,
    /data-testid="exam-terminal-pane-slot" class="[^"]*\bmin-h-0\b[^"]*\bflex-1\b/,
  );

  // Verify lab-reference-panel also caps height below lg in desktop mode so terminal cannot be starved to 0px
  const examScreenSrc = readFileSync(path.join(WEB_ROOT, 'src/screens/ExamScreen.tsx'), 'utf8');
  const refPanelMatch = examScreenSrc.match(/data-testid="lab-reference-panel"[\s\S]*?>/);
  assert.ok(refPanelMatch, 'Expected lab-reference-panel in ExamScreen.tsx');
  assert.match(refPanelMatch[0], /max-h-\[30%\]/);
  assert.match(refPanelMatch[0], /lg:max-h-none/);
});
