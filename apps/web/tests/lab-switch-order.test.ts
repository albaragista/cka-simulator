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
  ApiRequestError,
  getMockExam,
  getSession,
  listSessions,
  resumeSession,
} from '../src/lib/api.ts';
import {
  canOpenSessionView,
  createLabSwitchController,
  createLatestRequestGuard,
  createTabSwitchController,
  isAbortError,
  isSessionTabPreparing,
  isSessionTabSelectable,
} from '../src/lib/labSwitch.ts';
import {
  connectTerminalSession,
  RESIZE_DEBOUNCE_MS,
  type TerminalDisconnectDetail,
  type TerminalLike,
  type TerminalPolicyDisconnectReason,
  type TerminalSocketLike,
  type TerminalStatus,
  type TimeoutHandle,
} from '../src/lib/terminalConnection.ts';
import { shouldShowTerminalDisconnectCallout } from '../src/lib/terminalPolicy.ts';
import type { SessionSummaryWire, SessionView } from '../src/lib/types.ts';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@xterm/xterm' || specifier === '@xterm/addon-fit') {
      return {
        url: `virtual:${specifier}`,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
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

const { SessionTabs } = await import('../src/components/SessionTabs.tsx');
const {
  TerminalPane,
  shouldReconnectForWorkspaceRetry,
  shouldMarkWorkspaceRestoreUnavailable,
} = await import('../src/components/TerminalPane.tsx');

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WS_OPEN = 1;
const WS_CLOSED = 3;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function makeSessionView(overrides: Partial<SessionView> & { id: string }): SessionView {
  return {
    cluster: `cka-${overrides.id}`,
    context: `kind-cka-${overrides.id}`,
    createdAt: '2026-12-21T00:00:00.000Z',
    exam: null,
    prep: null,
    exerciseNumber: 1,
    status: 'running',
    ...overrides,
  };
}

function makeSessionSummary(
  overrides: Partial<SessionSummaryWire> & { id: string },
): SessionSummaryWire {
  return {
    clusterName: `cka-${overrides.id}`,
    kind: 'exercise',
    exerciseNumber: 1,
    status: 'running',
    createdAt: '2026-12-21T00:00:00.000Z',
    startedAt: '2026-12-21T00:00:00.000Z',
    finishedAt: null,
    updatedAt: '2026-12-21T00:00:00.000Z',
    ...overrides,
  };
}

class FakeSocket implements TerminalSocketLike {
  readonly url: string;
  readyState = 0;
  sent: string[] = [];
  closed = false;
  fireCloseSynchronouslyOnClose = false;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = WS_CLOSED;
    if (this.fireCloseSynchronouslyOnClose) {
      this.onclose?.({ code: 1000, reason: 'client dispose' });
    }
  }

  triggerOpen(): void {
    this.readyState = WS_OPEN;
    this.onopen?.({});
  }

  triggerMessage(data: unknown): void {
    this.onmessage?.({ data });
  }

  triggerClose(code = 1000, reason = ''): void {
    this.readyState = WS_CLOSED;
    this.onclose?.({ code, reason });
  }

  triggerError(): void {
    this.onerror?.({});
  }
}

class FakeTerminal implements TerminalLike {
  cols = 100;
  rows = 30;
  output: string[] = [];

  write(data: string): void {
    this.output.push(data);
  }
}

function createFakeTimers() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; runAt: number }>();

  const setTimeoutFn = (fn: () => void, ms: number): TimeoutHandle => {
    const id = nextId++;
    timers.set(id, { fn, runAt: now + ms });
    return id as unknown as TimeoutHandle;
  };

  const clearTimeoutFn = (handle: TimeoutHandle): void => {
    timers.delete(handle as unknown as number);
  };

  const advance = (ms: number): void => {
    const target = now + ms;
    while (true) {
      let nextEntry: [number, { fn: () => void; runAt: number }] | null = null;
      for (const entry of timers.entries()) {
        if (entry[1].runAt <= target) {
          if (!nextEntry || entry[1].runAt < nextEntry[1].runAt) {
            nextEntry = entry;
          }
        }
      }
      if (!nextEntry) break;
      const [id, timer] = nextEntry;
      timers.delete(id);
      now = timer.runAt;
      timer.fn();
    }
    now = target;
  };

  return {
    setTimeoutFn,
    clearTimeoutFn,
    advance,
    activeCount: () => timers.size,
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
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(a: string, b: string): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractCssTokens(block: string): Record<string, string> {
  const tokens: Record<string, string> = {};
  for (const match of block.matchAll(/--color-([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) {
    tokens[match[1]!] = match[2]!;
  }
  return tokens;
}

// ===========================================================================
// Fix 1: Serialized A-B-A same-session lab PATCH queue & error handling
// ===========================================================================

test('Fix 1: rapid A->B->A serializes PATCH calls, never clobbers desired UI lab, and persists final A', async () => {
  const calls: number[] = [];
  const confirmed: number[] = [];
  const deferredByCall: Deferred<SessionView>[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const controller = createLabSwitchController({
    initialLab: 1,
    persistToServer: true,
    patchExercise: (exerciseNumber) => {
      calls.push(exerciseNumber);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const d = createDeferred<SessionView>();
      deferredByCall.push(d);
      return d.promise.finally(() => {
        inFlight -= 1;
      });
    },
    onConfirmed: (_updated, confirmedLab) => confirmed.push(confirmedLab),
  });

  // Rapid A(1) -> B(2) -> A(1) while PATCH(2) is still in flight
  const pB = controller.selectLab(2);
  const pA = controller.selectLab(1);
  assert.equal(pB, pA);
  assert.deepEqual(calls, [2]);
  assert.equal(controller.getState().selectedLab, 1);
  assert.equal(controller.getState().inFlightLab, 2);
  assert.equal(controller.getState().pendingLab, 1);

  // PATCH(2) resolves: must NOT overwrite selectedLab back to 2, and must immediately issue PATCH(1)
  deferredByCall[0]!.resolve(makeSessionView({ id: 's1', exerciseNumber: 2 }));
  await flushMicrotasks();

  assert.equal(maxInFlight, 1);
  assert.equal(controller.getState().selectedLab, 1);
  assert.equal(controller.getState().confirmedLab, 2);
  assert.deepEqual(calls, [2, 1]);

  // PATCH(1) resolves: final state matches A(1) everywhere
  deferredByCall[1]!.resolve(makeSessionView({ id: 's1', exerciseNumber: 1 }));
  await pA;

  assert.equal(maxInFlight, 1);
  assert.deepEqual(calls, [2, 1]);
  assert.deepEqual(confirmed, [2, 1]);
  assert.equal(controller.getState().selectedLab, 1);
  assert.equal(controller.getState().confirmedLab, 1);
  assert.equal(controller.getState().inFlightLab, null);
  assert.equal(controller.getState().pendingLab, null);
  assert.equal(controller.getState().error, null);
  controller.dispose();
});

test('Fix 1: sequential A->B->A, burst coalescing, and in-flight target dedupe preserve ordering', async () => {
  const calls: number[] = [];
  const deferreds: Deferred<SessionView>[] = [];

  const controller = createLabSwitchController({
    initialLab: 1,
    persistToServer: true,
    patchExercise: (exerciseNumber) => {
      calls.push(exerciseNumber);
      const d = createDeferred<SessionView>();
      deferreds.push(d);
      return d.promise;
    },
  });

  // Sequential A(1) -> B(2), settle, then back to A(1) must NOT skip PATCH(1)
  const seqB = controller.selectLab(2);
  deferreds[0]!.resolve(makeSessionView({ id: 's1', exerciseNumber: 2 }));
  await seqB;
  const seqA = controller.selectLab(1);
  deferreds[1]!.resolve(makeSessionView({ id: 's1', exerciseNumber: 1 }));
  await seqA;
  assert.deepEqual(calls, [2, 1]);

  // Burst A(1) -> B(2) -> C(3) -> D(4) -> A(1) coalesces to [2, 1]
  const burst = controller.selectLab(2);
  void controller.selectLab(3);
  void controller.selectLab(4);
  void controller.selectLab(1);
  assert.deepEqual(calls, [2, 1, 2]);
  deferreds[2]!.resolve(makeSessionView({ id: 's1', exerciseNumber: 2 }));
  await flushMicrotasks();
  assert.deepEqual(calls, [2, 1, 2, 1]);
  deferreds[3]!.resolve(makeSessionView({ id: 's1', exerciseNumber: 1 }));
  await burst;
  assert.equal(controller.getState().confirmedLab, 1);

  // Returning to the currently in-flight lab (2 -> 3 -> 2 while PATCH(2) in flight) sends 0 redundant PATCH(2)
  const dedupe = controller.selectLab(2);
  void controller.selectLab(3);
  void controller.selectLab(2);
  assert.equal(controller.getState().pendingLab, null);
  deferreds[4]!.resolve(makeSessionView({ id: 's1', exerciseNumber: 2 }));
  await dedupe;
  assert.deepEqual(calls, [2, 1, 2, 1, 2]);
  assert.equal(controller.getState().selectedLab, 2);
  assert.equal(controller.getState().confirmedLab, 2);
  controller.dispose();
});

test('Fix 1: PATCH failures roll back UI state, expose retry, handle 404 sessionsLost / 423 lockscreen, reconcile A->B->A, and honor dispose', async () => {
  // 1. Single switch failure rolls back and retryFailed() recovers
  {
    let attempt = 0;
    const controller = createLabSwitchController({
      initialLab: 1,
      persistToServer: true,
      patchExercise: async (lab) => {
        attempt += 1;
        if (attempt === 1) throw new Error('network down');
        return makeSessionView({ id: 's1', exerciseNumber: lab });
      },
    });
    await controller.selectLab(3);
    assert.equal(controller.getState().selectedLab, 1);
    assert.equal(controller.getState().confirmedLab, 1);
    assert.equal(controller.getState().failedLab, 3);
    assert.match(controller.getState().error ?? '', /Lab 3.*network down/);

    await controller.retryFailed();
    assert.equal(controller.getState().selectedLab, 3);
    assert.equal(controller.getState().confirmedLab, 3);
    assert.equal(controller.getState().failedLab, null);
    assert.equal(controller.getState().error, null);
    controller.dispose();
  }

  // 2. 404 sessionsLost stops queue and invokes onSessionLost
  {
    let lostCount = 0;
    const calls: number[] = [];
    const lostDeferred = createDeferred<SessionView>();
    const controller = createLabSwitchController({
      initialLab: 1,
      persistToServer: true,
      patchExercise: (lab) => {
        calls.push(lab);
        return lostDeferred.promise;
      },
      onSessionLost: () => {
        lostCount += 1;
      },
    });
    const p = controller.selectLab(2);
    void controller.selectLab(3);
    const err = new ApiRequestError('session not found', 404, 'not_found');
    err.sessionsLost = true;
    lostDeferred.reject(err);
    await p;
    assert.equal(lostCount, 1);
    assert.deepEqual(calls, [2]);
    assert.equal(controller.getState().selectedLab, 1);
    assert.equal(controller.getState().pendingLab, null);
    controller.dispose();
  }

  // 3. 423 LOCKSCREEN_REQUIRED rolls back cleanly without error banner or further drain
  {
    const calls: number[] = [];
    const d = createDeferred<SessionView>();
    const controller = createLabSwitchController({
      initialLab: 1,
      persistToServer: true,
      patchExercise: (lab) => {
        calls.push(lab);
        return d.promise;
      },
    });
    const p = controller.selectLab(2);
    void controller.selectLab(3);
    d.reject(new ApiRequestError('LOCKSCREEN_REQUIRED', 423, 'LOCKSCREEN_REQUIRED'));
    await p;
    assert.deepEqual(calls, [2]);
    assert.equal(controller.getState().selectedLab, 1);
    assert.equal(controller.getState().error, null);
    assert.equal(controller.getState().pendingLab, null);
    controller.dispose();
  }

  // 4. Transient PATCH(B) failure during A->B->A still drains queued PATCH(A)
  {
    const calls: number[] = [];
    const d1 = createDeferred<SessionView>();
    const d2 = createDeferred<SessionView>();
    const controller = createLabSwitchController({
      initialLab: 1,
      persistToServer: true,
      patchExercise: (lab) => {
        calls.push(lab);
        return calls.length === 1 ? d1.promise : d2.promise;
      },
    });
    const p = controller.selectLab(2);
    void controller.selectLab(1);
    d1.reject(new Error('500 transient'));
    await flushMicrotasks();
    assert.deepEqual(calls, [2, 1]);
    d2.resolve(makeSessionView({ id: 's1', exerciseNumber: 1 }));
    await p;
    assert.equal(controller.getState().selectedLab, 1);
    assert.equal(controller.getState().confirmedLab, 1);
    assert.equal(controller.getState().error, null);
    controller.dispose();
  }

  // 5. dispose() ignores late responses and stops pending queue
  {
    const calls: number[] = [];
    const d = createDeferred<SessionView>();
    let notified = 0;
    const controller = createLabSwitchController({
      initialLab: 1,
      persistToServer: true,
      patchExercise: (lab) => {
        calls.push(lab);
        return d.promise;
      },
      onConfirmed: () => {
        notified += 1;
      },
    });
    const p = controller.selectLab(2);
    void controller.selectLab(3);
    controller.dispose();
    d.resolve(makeSessionView({ id: 's1', exerciseNumber: 2 }));
    await p;
    assert.deepEqual(calls, [2]);
    assert.equal(notified, 0);
  }

  // 6. ExamScreen source guard: no fire-and-forget updateSessionExercise().catch(() => {}) and accessible alert banner
  const examSrc = readFileSync(path.join(WEB_ROOT, 'src/screens/ExamScreen.tsx'), 'utf8');
  assert.doesNotMatch(examSrc, /updateSessionExercise\([^)]*\)\.catch\(\(\) => \{\s*\}\)/);
  assert.match(examSrc, /data-testid="lab-switch-error-banner"/);
  assert.match(examSrc, /data-testid="lab-switch-error-retry"/);
  assert.match(examSrc, /data-testid="lab-switch-error-dismiss"/);
  assert.match(examSrc, /data-testid="tab-switch-error-banner"/);
});

// ===========================================================================
// Fix 2: Preparing tabs are unselectable & WCAG AA accessible
// ===========================================================================

test('Fix 2: preparing tabs are disabled, aria-disabled, keyboard-guarded, and WCAG AA contrast safe', () => {
  const running = makeSessionSummary({ id: 'run-1', status: 'running', exerciseNumber: 1 });
  const paused = makeSessionSummary({ id: 'pause-1', status: 'paused', exerciseNumber: 2 });
  const preparing = makeSessionSummary({ id: 'prep-1', status: 'preparing', exerciseNumber: 3 });

  assert.equal(isSessionTabPreparing(preparing), true);
  assert.equal(isSessionTabPreparing(running), false);
  assert.equal(isSessionTabPreparing(paused), false);

  assert.equal(isSessionTabSelectable(preparing, 'run-1', null), false);
  assert.equal(isSessionTabSelectable(running, 'run-1', null), false);
  assert.equal(isSessionTabSelectable(paused, 'run-1', null), true);
  assert.equal(isSessionTabSelectable(paused, 'run-1', 'pause-1'), false);

  assert.equal(canOpenSessionView({ status: 'preparing' }), false);
  assert.equal(canOpenSessionView({ status: 'running' }), true);
  assert.equal(canOpenSessionView({ status: 'paused' }), true);
  assert.equal(canOpenSessionView({ status: undefined }), true);

  const html = renderToStaticMarkup(
    React.createElement(SessionTabs, {
      currentSessionId: 'run-1',
      sessions: [running, paused, preparing],
      exerciseTitles: { 1: 'Pods', 2: 'Services', 3: 'Storage' },
      switchingId: null,
      onSelect: () => {},
    }),
  );

  // Preparing tab has disabled, aria-disabled="true", data-status="preparing", Preparing badge, cursor-not-allowed, NO opacity-60
  const prepBtnMatch = html.match(/<button[^>]*data-testid="session-tab-prep-1"[^>]*>[\s\S]*?<\/button>/);
  assert.ok(prepBtnMatch, 'Expected preparing session tab button');
  const prepBtn = prepBtnMatch[0];
  assert.match(prepBtn, /data-status="preparing"/);
  assert.match(prepBtn, /\bdisabled=""/);
  assert.match(prepBtn, /aria-disabled="true"/);
  assert.match(prepBtn, /cursor-not-allowed/);
  assert.equal(prepBtn.includes('opacity-60'), false);
  assert.match(prepBtn, /data-testid="session-tab-preparing-prep-1"/);
  assert.match(prepBtn, /Preparing/);

  // Non-current paused tab remains selectable
  const pausedBtnMatch = html.match(/<button[^>]*data-testid="session-tab-pause-1"[^>]*>[\s\S]*?<\/button>/);
  assert.ok(pausedBtnMatch, 'Expected paused session tab button');
  assert.equal(/\bdisabled=""/.test(pausedBtnMatch[0]), false);
  assert.equal(pausedBtnMatch[0].includes('aria-disabled="true"'), false);

  // Current tab marks aria-current="page"
  const runBtnMatch = html.match(/<button[^>]*data-testid="session-tab-run-1"[^>]*>[\s\S]*?<\/button>/);
  assert.ok(runBtnMatch, 'Expected current session tab button');
  assert.match(runBtnMatch[0], /aria-current="page"/);

  // Source guards for keyboard blocking and App guard
  const sessionTabsSrc = readFileSync(path.join(WEB_ROOT, 'src/components/SessionTabs.tsx'), 'utf8');
  assert.match(sessionTabsSrc, /event\.key === 'Enter' \|\| event\.key === ' '/);
  assert.match(sessionTabsSrc, /event\.preventDefault\(\)/);
  assert.equal(sessionTabsSrc.includes('disabled:opacity-60'), false);

  const appSrc = readFileSync(path.join(WEB_ROOT, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /if \(!canOpenSessionView\(resumed\)\) return;/);

  // Verify WCAG AA contrast >= 4.5:1 across dark & light theme tokens used by SessionTabs
  const stylesCss = readFileSync(path.join(WEB_ROOT, 'src/styles.css'), 'utf8');
  const darkMatch = stylesCss.match(/@theme\s*\{([\s\S]*?)\n\}/);
  const lightMatch = stylesCss.match(/:root\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/);
  assert.ok(darkMatch && lightMatch);
  const darkTokens = extractCssTokens(darkMatch[1]!);
  const lightTokens = { ...darkTokens, ...extractCssTokens(lightMatch[1]!) };

  for (const [themeName, tokens] of [
    ['dark', darkTokens],
    ['light', lightTokens],
  ] as const) {
    for (const [label, fgKey, bgKey] of [
      ['inv-muted on ink-2', 'inv-muted', 'ink-2'],
      ['inv on ink-2', 'inv', 'ink-2'],
      ['inv on ink-3', 'inv', 'ink-3'],
      ['inv on ink', 'inv', 'ink'],
    ] as const) {
      const ratio = contrastRatio(tokens[fgKey]!, tokens[bgKey]!);
      assert.ok(
        ratio >= 4.5,
        `${themeName} ${label} (${tokens[fgKey]} on ${tokens[bgKey]}) contrast ${ratio.toFixed(2)} must be >= 4.5:1`,
      );
    }
  }
});

// ===========================================================================
// Fix 3: Guard overlapping/stale tab fetch responses & AbortSignal forwarding
// ===========================================================================

test('Fix 3: overlapping tab fetches abort older requests and ignore late resolves/rejects', async () => {
  const switched: string[] = [];
  let refreshes = 0;
  const signals: Record<string, AbortSignal> = {};
  const deferreds: Record<string, Deferred<SessionView>> = {};

  const controller = createTabSwitchController({
    currentSessionId: 'tab-a',
    fetchSession: (target, signal) => {
      signals[target.id] = signal;
      const d = createDeferred<SessionView>();
      deferreds[target.id] = d;
      return d.promise;
    },
    onSwitch: (view) => switched.push(view.id),
    onRefreshSessions: () => {
      refreshes += 1;
    },
  });

  const tabB = makeSessionSummary({ id: 'tab-b', status: 'running' });
  const tabC = makeSessionSummary({ id: 'tab-c', status: 'running' });

  // Start slow Tab B, then immediately switch to Tab C
  const pB = controller.selectTab(tabB);
  assert.equal(controller.getState().switchingId, 'tab-b');
  const pC = controller.selectTab(tabC);
  assert.equal(signals['tab-b']!.aborted, true);
  assert.equal(signals['tab-c']!.aborted, false);
  assert.equal(controller.getState().switchingId, 'tab-c');

  // Late rejection of superseded Tab B must NOT clear switchingId('tab-c'), set error, or refresh
  deferreds['tab-b']!.reject(new Error('stale failure'));
  assert.equal(await pB, false);
  assert.equal(controller.getState().switchingId, 'tab-c');
  assert.equal(controller.getState().error, null);
  assert.equal(refreshes, 0);

  // Tab C resolves -> switches to Tab C
  deferreds['tab-c']!.resolve(makeSessionView({ id: 'tab-c', status: 'running' }));
  assert.equal(await pC, true);
  assert.deepEqual(switched, ['tab-c']);
  assert.equal(controller.getState().switchingId, null);

  // Late resolve test (superseded Tab D resolves after Tab E)
  const tabD = makeSessionSummary({ id: 'tab-d', status: 'paused' });
  const tabE = makeSessionSummary({ id: 'tab-e', status: 'paused' });
  const pD = controller.selectTab(tabD);
  const pE = controller.selectTab(tabE);
  assert.equal(signals['tab-d']!.aborted, true);
  deferreds['tab-e']!.resolve(makeSessionView({ id: 'tab-e', status: 'running' }));
  assert.equal(await pE, true);
  deferreds['tab-d']!.resolve(makeSessionView({ id: 'tab-d', status: 'running' }));
  assert.equal(await pD, false);
  assert.deepEqual(switched, ['tab-c', 'tab-e']);

  // Preparing tab is refused with 0 fetches
  const prepTab = makeSessionSummary({ id: 'tab-prep', status: 'preparing' });
  assert.equal(await controller.selectTab(prepTab), false);
  assert.equal(signals['tab-prep'], undefined);

  // Server returning status: 'preparing' refuses onSwitch and triggers refresh
  const tabF = makeSessionSummary({ id: 'tab-f', status: 'running' });
  const pF = controller.selectTab(tabF);
  deferreds['tab-f']!.resolve(makeSessionView({ id: 'tab-f', status: 'preparing' }));
  assert.equal(await pF, false);
  assert.deepEqual(switched, ['tab-c', 'tab-e']);
  assert.equal(refreshes, 1);

  // dispose() aborts in-flight fetch and ignores late resolve
  const tabG = makeSessionSummary({ id: 'tab-g', status: 'running' });
  const pG = controller.selectTab(tabG);
  controller.dispose();
  assert.equal(signals['tab-g']!.aborted, true);
  deferreds['tab-g']!.resolve(makeSessionView({ id: 'tab-g', status: 'running' }));
  assert.equal(await pG, false);
  assert.deepEqual(switched, ['tab-c', 'tab-e']);
});

test('Fix 3: createLatestRequestGuard and API client forward AbortSignal cleanly', async () => {
  const guard = createLatestRequestGuard();
  const t1 = guard.next();
  const t2 = guard.next();
  assert.equal(t1.isCurrent(), false);
  assert.equal(t1.signal.aborted, true);
  assert.equal(t2.isCurrent(), true);
  guard.invalidate();
  assert.equal(t2.isCurrent(), false);
  assert.equal(t2.signal.aborted, true);
  const t3 = guard.next();
  guard.dispose();
  assert.equal(t3.isCurrent(), false);
  const t4 = guard.next();
  assert.equal(t4.isCurrent(), false);
  assert.equal(t4.signal.aborted, true);
  assert.equal(isAbortError(Object.assign(new Error('aborted'), { name: 'AbortError' })), true);
  assert.equal(isAbortError(new Error('other')), false);

  const originalFetch = globalThis.fetch;
  const seenSignals: Array<AbortSignal | null | undefined> = [];
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    seenSignals.push(init?.signal);
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const ac = new AbortController();
  try {
    await getSession('s1', { signal: ac.signal });
    await resumeSession('s1', { signal: ac.signal });
    await listSessions(undefined, { signal: ac.signal });
    await getMockExam('mock-1', { signal: ac.signal });
    assert.equal(seenSignals.length, 4);
    for (const sig of seenSignals) {
      assert.equal(sig, ac.signal);
    }
    // Omitting signal preserves clean undefined signal
    await getSession('s1');
    assert.equal(seenSignals[4], undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ===========================================================================
// Fix 4: Suppress transient disconnect banners during teardown; preserve 1008
// ===========================================================================

test('Fix 4: shouldShowTerminalDisconnectCallout and TerminalPane SSR suppress transient teardown while preserving unexpected & 1008', () => {
  // Pure predicate checks
  assert.equal(
    shouldShowTerminalDisconnectCallout({
      sessionId: 's1',
      status: 'closed',
      policyDisconnect: null,
      suppressTransientDisconnect: true,
      closeCode: 1000,
    }),
    false,
  );
  assert.equal(
    shouldShowTerminalDisconnectCallout({
      sessionId: 's1',
      status: 'error',
      policyDisconnect: null,
      suppressTransientDisconnect: true,
      closeCode: 1006,
    }),
    false,
  );
  assert.equal(
    shouldShowTerminalDisconnectCallout({
      sessionId: 's1',
      status: 'closed',
      policyDisconnect: null,
      suppressTransientDisconnect: false,
      closeCode: 1006,
    }),
    true,
  );
  assert.equal(
    shouldShowTerminalDisconnectCallout({
      sessionId: 's1',
      status: 'error',
      policyDisconnect: null,
      suppressTransientDisconnect: true,
      closeCode: 1008,
    }),
    true,
  );
  assert.equal(
    shouldShowTerminalDisconnectCallout({
      sessionId: 's1',
      status: 'closed',
      policyDisconnect: 'policy_violation',
      suppressTransientDisconnect: false,
      closeCode: 1008,
    }),
    false,
  );

  // SSR: suppressed non-1008 closed & error hide generic callout
  for (const status of ['closed', 'error'] as const) {
    const html = renderToStaticMarkup(
      React.createElement(TerminalPane, {
        sessionId: 's1',
        cluster: 'cka-s1',
        initialStatus: status,
        suppressDisconnectBanner: true,
      }),
    );
    assert.equal(html.includes('data-testid="terminal-disconnect-callout"'), false);
  }

  // SSR: unexpected non-1008 closed & error remain visible
  for (const status of ['closed', 'error'] as const) {
    const html = renderToStaticMarkup(
      React.createElement(TerminalPane, {
        sessionId: 's1',
        cluster: 'cka-s1',
        initialStatus: status,
        suppressDisconnectBanner: false,
      }),
    );
    assert.match(html, /data-testid="terminal-disconnect-callout"/);
  }

  // SSR: 1008 error remains visible even when suppressDisconnectBanner is true
  const close1008Html = renderToStaticMarkup(
    React.createElement(TerminalPane, {
      sessionId: 's1',
      cluster: 'cka-s1',
      initialStatus: 'error',
      initialDisconnectCloseCode: 1008,
      suppressDisconnectBanner: true,
    }),
  );
  assert.match(close1008Html, /data-testid="terminal-disconnect-callout"/);

  // SSR: policy_violation and admin_lockout callouts remain visible even when suppressed
  for (const reason of ['policy_violation', 'admin_lockout'] as const) {
    const policyHtml = renderToStaticMarkup(
      React.createElement(TerminalPane, {
        sessionId: 's1',
        cluster: 'cka-s1',
        initialPolicyDisconnect: reason,
        suppressDisconnectBanner: true,
      }),
    );
    assert.match(policyHtml, /data-testid="terminal-policy-disconnect-callout"/);
    assert.equal(policyHtml.includes('data-testid="terminal-disconnect-callout"'), false);
  }

  assert.equal(shouldReconnectForWorkspaceRetry('open'), false);
  assert.equal(shouldReconnectForWorkspaceRetry('closed'), true);
  assert.equal(shouldMarkWorkspaceRestoreUnavailable('closed', 'restoring', true), false);
  assert.equal(shouldMarkWorkspaceRestoreUnavailable('closed', 'restoring', false), true);
  assert.equal(shouldMarkWorkspaceRestoreUnavailable('open', 'restoring', false), false);

  // useTerminal source guard: suppressTransientDisconnect is NOT in main effect deps and unload events are wired
  const useTerminalSrc = readFileSync(path.join(WEB_ROOT, 'src/hooks/useTerminal.ts'), 'utf8');
  assert.match(useTerminalSrc, /beforeunload/);
  assert.match(useTerminalSrc, /pagehide/);
  assert.match(useTerminalSrc, /pageshow/);
  assert.match(useTerminalSrc, /\}, \[host, sessionId, reconnectKey, updateKeyboardState\]\);/);
});

test('Fix 4: connectTerminalSession detaches listeners on dispose, suppresses transient teardown noise, and preserves 1008, SEC-15-01 & WSRATE-03', async () => {
  // 1. dispose() detaches socket listeners before close() -> synchronous onclose emits 0 status/writes
  {
    const term = new FakeTerminal();
    const statuses: TerminalStatus[] = [];
    const disconnects: TerminalDisconnectDetail[] = [];
    const sockets: FakeSocket[] = [];

    const handle = connectTerminalSession({
      sessionId: 's-dispose',
      term,
      refit: () => {},
      onStatus: (s) => statuses.push(s),
      onDisconnect: (d) => disconnects.push(d),
      currentOrigin: 'http://localhost:5173',
      env: {},
      createWebSocket: (url) => {
        const ws = new FakeSocket(url);
        ws.fireCloseSynchronouslyOnClose = true;
        sockets.push(ws);
        return ws;
      },
      openReadyState: WS_OPEN,
    });

    const ws = sockets[0]!;
    ws.triggerOpen();
    ws.triggerMessage(JSON.stringify({ type: 'admin_override', active: false, available: false, expiresAt: null }));
    assert.deepEqual(statuses, ['connecting', 'open']);

    handle.dispose();
    assert.equal(ws.closed, true);
    assert.equal(ws.onopen, null);
    assert.equal(ws.onmessage, null);
    assert.equal(ws.onclose, null);
    assert.equal(ws.onerror, null);
    assert.deepEqual(statuses, ['connecting', 'open']);
    assert.deepEqual(disconnects, []);
    assert.deepEqual(term.output, []);
  }

  // 2. shouldSuppressTransientDisconnect suppresses onerror & [session closed] on non-1008 close
  {
    const term = new FakeTerminal();
    const statuses: TerminalStatus[] = [];
    const disconnects: TerminalDisconnectDetail[] = [];
    const sockets: FakeSocket[] = [];

    const handle = connectTerminalSession({
      sessionId: 's-suppress',
      term,
      refit: () => {},
      onStatus: (s) => statuses.push(s),
      onDisconnect: (d) => disconnects.push(d),
      shouldSuppressTransientDisconnect: () => true,
      currentOrigin: 'http://localhost:5173',
      env: {},
      createWebSocket: (url) => {
        const ws = new FakeSocket(url);
        sockets.push(ws);
        return ws;
      },
      openReadyState: WS_OPEN,
    });

    const ws = sockets[0]!;
    ws.triggerOpen();
    ws.triggerMessage(JSON.stringify({ type: 'admin_override', active: false, available: false, expiresAt: null }));
    ws.triggerError();
    assert.deepEqual(statuses, ['connecting', 'open']);

    ws.triggerClose(1006, 'leaving');
    assert.deepEqual(statuses, ['connecting', 'open', 'closed']);
    assert.deepEqual(disconnects, [{ code: 1006, reason: 'leaving', suppressed: true }]);
    assert.deepEqual(term.output, []);
    handle.dispose();
  }

  // 3. 1008 POLICY_VIOLATION, ADMIN_UNLOCK_LOCKOUT, LOCKSCREEN_REQUIRED, and invalid ticket remain unsuppressed
  for (const scenario of [
    { reason: 'POLICY_VIOLATION', expectedStatus: 'policy_locked' as TerminalStatus, policy: 'policy_violation' as TerminalPolicyDisconnectReason, lock: 0 },
    { reason: 'ADMIN_UNLOCK_LOCKOUT', expectedStatus: 'policy_locked' as TerminalStatus, policy: 'admin_lockout' as TerminalPolicyDisconnectReason, lock: 0 },
    { reason: 'LOCKSCREEN_REQUIRED', expectedStatus: 'closed' as TerminalStatus, policy: null, lock: 1 },
    { reason: 'invalid terminal ticket', expectedStatus: 'error' as TerminalStatus, policy: null, lock: 0 },
  ]) {
    const term = new FakeTerminal();
    const statuses: TerminalStatus[] = [];
    const disconnects: TerminalDisconnectDetail[] = [];
    const policyDisconnects: TerminalPolicyDisconnectReason[] = [];
    const sockets: FakeSocket[] = [];
    let locks = 0;

    const handle = connectTerminalSession({
      sessionId: `s-1008-${scenario.reason}`,
      term,
      refit: () => {},
      onStatus: (s) => statuses.push(s),
      onDisconnect: (d) => disconnects.push(d),
      onPolicyDisconnect: (r) => policyDisconnects.push(r),
      onLockRequired: () => {
        locks += 1;
      },
      shouldSuppressTransientDisconnect: () => true,
      currentOrigin: 'http://localhost:5173',
      env: {},
      createWebSocket: (url) => {
        const ws = new FakeSocket(url);
        sockets.push(ws);
        return ws;
      },
      openReadyState: WS_OPEN,
    });

    const ws = sockets[0]!;
    ws.triggerOpen();
    ws.triggerMessage(JSON.stringify({ type: 'admin_override', active: false, available: false, expiresAt: null }));
    ws.triggerClose(1008, scenario.reason);
    assert.equal(locks, scenario.lock);
    assert.deepEqual(statuses, ['connecting', 'open', scenario.expectedStatus]);
    assert.deepEqual(disconnects, [{ code: 1008, reason: scenario.reason, suppressed: false }]);
    assert.deepEqual(policyDisconnects, scenario.policy ? [scenario.policy] : []);
    handle.dispose();
  }

  // 4. SEC-15-01 ticket-handshake ordering + WSRATE-03 resize debounce/dedupe stay intact
  {
    const term = new FakeTerminal();
    const statuses: TerminalStatus[] = [];
    const sockets: FakeSocket[] = [];
    const timers = createFakeTimers();

    const handle = connectTerminalSession({
      sessionId: 's-sec15-wsrate',
      term,
      refit: () => {},
      onStatus: (s) => statuses.push(s),
      currentOrigin: 'https://cka-simulator.just-abay.com',
      env: {
        PROD: true,
        VITE_API_BASE_URL: 'https://api.cka-simulator.just-abay.com',
        VITE_WS_BASE_URL: 'wss://ws.cka-simulator.just-abay.com',
      },
      requestTicket: async () => ({ ticket: 't-keep' }),
      createWebSocket: (url) => {
        const ws = new FakeSocket(url);
        sockets.push(ws);
        return ws;
      },
      openReadyState: WS_OPEN,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    await flushMicrotasks();
    const ws = sockets[0]!;
    ws.triggerOpen();
    assert.deepEqual(statuses, ['connecting']);
    assert.deepEqual(ws.sent.map((m) => JSON.parse(m)), [{ type: 'ticket', ticket: 't-keep' }]);

    handle.sendResize(110, 32);
    handle.sendInput('echo hi\n');
    assert.equal(ws.sent.length, 1);

    ws.triggerMessage('$ ');
    assert.deepEqual(statuses, ['connecting', 'open']);
    assert.deepEqual(JSON.parse(ws.sent[1]!), { type: 'resize', cols: 110, rows: 32 });

    // Rapid resize storm collapses via debounce
    handle.sendResize(112, 34);
    handle.sendResize(116, 36);
    assert.equal(ws.sent.length, 2);
    timers.advance(RESIZE_DEBOUNCE_MS);
    assert.equal(ws.sent.length, 3);
    assert.deepEqual(JSON.parse(ws.sent[2]!), { type: 'resize', cols: 116, rows: 36 });
    handle.dispose();
  }
});
