import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

import {
  ApiRequestError,
  getLockscreenStatus,
  getPrerequisites,
  isLockscreenRequiredError,
  listExercises,
  lockLockscreen,
  onLockscreenRequired,
  request,
  unlockLockscreen,
} from '../src/lib/api.ts';
import {
  canSubmitLockscreenPassphrase,
  createLockscreenController,
  formatLockscreenCountdown,
  shouldFallbackUnlockedOnStatusError,
  shouldShowLockButton,
} from '../src/lib/lockscreen.ts';
import type { AuthSessionWire } from '../src/lib/types.ts';

registerHooks({
  load(url, context, nextLoad) {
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

const { LockButton, LockScreenGate } = await import('../src/components/LockScreenGate.tsx');
const { AuthGate } = await import('../src/components/AuthGate.tsx');
const { TopBar } = await import('../src/components/TopBar.tsx');

function jsonResponse(
  body: unknown,
  status: number,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function createFakeIntervals() {
  let nextId = 1;
  const active = new Map<number, { fn: () => void; ms: number }>();

  const setIntervalFn = (fn: () => void, ms: number) => {
    const id = nextId++;
    active.set(id, { fn, ms });
    return id as unknown as ReturnType<typeof setInterval>;
  };

  const clearIntervalFn = (handle: ReturnType<typeof setInterval>) => {
    active.delete(handle as unknown as number);
  };

  const tick = (times = 1) => {
    for (let i = 0; i < times; i += 1) {
      for (const entry of [...active.values()]) {
        entry.fn();
      }
    }
  };

  return {
    setIntervalFn,
    clearIntervalFn,
    tick,
    activeCount: () => active.size,
  };
}

function makeUnauthSession(): AuthSessionWire {
  return {
    configured: true,
    authenticated: false,
    user: null,
    drive: {
      scopeGranted: false,
      enabled: false,
      autoSync: true,
      lastSyncedAt: null,
      lastStatus: 'idle',
      lastError: null,
      syncDebounceMs: 5000,
    },
  };
}

function collectFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      collectFiles(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

test('boot ordering probes GET /api/lockscreen/status strictly before other /api/* calls and fires zero calls when locked', async () => {
  const originalFetch = globalThis.fetch;
  const seenUrls: string[] = [];

  globalThis.fetch = (async (url: string) => {
    seenUrls.push(url);
    if (url.endsWith('/api/lockscreen/status')) {
      return jsonResponse({ enabled: true, unlocked: false }, 200);
    }
    return jsonResponse({}, 200);
  }) as typeof fetch;

  let bootstrapCalls = 0;
  const controller = createLockscreenController({
    getStatus: () => getLockscreenStatus('https://cka-sigma.vercel.app', { PROD: true }),
    getEnvironment: () => 'preview',
    onUnlocked: () => {
      bootstrapCalls += 1;
      void getPrerequisites();
      void listExercises();
      void request('/api/auth/session');
    },
  });

  try {
    assert.equal(controller.getState().phase, 'checking');
    const state = await controller.checkStatus();
    assert.equal(state.phase, 'locked');
    assert.equal(state.enabled, true);
    assert.equal(state.unlocked, false);
    assert.equal(bootstrapCalls, 0);
    assert.deepEqual(seenUrls, ['https://cka-sigma.vercel.app/api/lockscreen/status']);
  } finally {
    controller.dispose();
    globalThis.fetch = originalFetch;
  }

  // When unlocked, /api/lockscreen/status still runs strictly first before bootstrap APIs.
  const unlockedOrder: string[] = [];
  globalThis.fetch = (async (url: string) => {
    unlockedOrder.push(url);
    if (url === '/api/lockscreen/status') {
      return jsonResponse({ enabled: false, unlocked: true }, 200);
    }
    return jsonResponse([], 200);
  }) as typeof fetch;

  const unlockedController = createLockscreenController({
    getStatus: () => getLockscreenStatus('http://localhost:5173', {}),
    getEnvironment: () => 'local',
    onUnlocked: () => {
      void getPrerequisites();
      void listExercises();
      void request('/api/auth/session');
    },
  });

  try {
    const state = await unlockedController.checkStatus();
    assert.equal(state.phase, 'unlocked');
    assert.equal(unlockedOrder[0], '/api/lockscreen/status');
    assert.ok(unlockedOrder.includes('/api/prerequisites'));
    assert.ok(unlockedOrder.includes('/api/exercises'));
    assert.ok(unlockedOrder.includes('/api/auth/session'));
  } finally {
    unlockedController.dispose();
    globalThis.fetch = originalFetch;
  }
});

test('fail-closed rules lock preview/production on any status error and allow 404 fallback ONLY in local', async () => {
  // Pure predicate checks
  assert.equal(shouldFallbackUnlockedOnStatusError(new ApiRequestError('Not found', 404), 'local'), true);
  assert.equal(shouldFallbackUnlockedOnStatusError(new ApiRequestError('Not found', 404), 'preview'), false);
  assert.equal(shouldFallbackUnlockedOnStatusError(new ApiRequestError('Not found', 404), 'production'), false);
  assert.equal(shouldFallbackUnlockedOnStatusError(new ApiRequestError('Not found', 404), null), false);
  assert.equal(shouldFallbackUnlockedOnStatusError(new ApiRequestError('Locked', 423, 'LOCKSCREEN_REQUIRED'), 'local'), false);
  assert.equal(shouldFallbackUnlockedOnStatusError(new ApiRequestError('Unavailable', 503, 'LOCKSCREEN_UNAVAILABLE'), 'local'), false);
  assert.equal(shouldFallbackUnlockedOnStatusError(new Error('network error'), 'local'), false);

  // Preview and Production fail closed on 404, 500, 503, and network errors.
  for (const envKind of ['preview', 'production'] as const) {
    for (const failure of [
      new ApiRequestError('Not found', 404),
      new ApiRequestError('Server error', 500),
      new ApiRequestError('Misconfigured', 503, 'LOCKSCREEN_MISCONFIGURED'),
      new TypeError('Failed to fetch'),
    ]) {
      let unlockedCalled = false;
      const controller = createLockscreenController({
        getEnvironment: () => envKind,
        getStatus: async () => {
          throw failure;
        },
        onUnlocked: () => {
          unlockedCalled = true;
        },
      });
      const state = await controller.checkStatus();
      assert.equal(state.phase, 'locked', `${envKind} must fail closed on ${String(failure)}`);
      assert.ok(state.statusError && state.statusError.length > 0);
      assert.equal(unlockedCalled, false);
      controller.dispose();
    }
  }

  // Unknown origin (runtimeEnvironment throws) also fails closed.
  {
    const controller = createLockscreenController({
      getEnvironment: () => {
        throw new Error('Unsupported frontend origin');
      },
      getStatus: async () => {
        throw new ApiRequestError('Not found', 404);
      },
    });
    const state = await controller.checkStatus();
    assert.equal(state.phase, 'locked');
    assert.ok(state.statusError);
    controller.dispose();
  }

  // Local 404 falls back to unlocked (older local backend without lockscreen route).
  {
    const controller = createLockscreenController({
      getEnvironment: () => 'local',
      getStatus: async () => {
        throw new ApiRequestError('Not found', 404);
      },
    });
    const state = await controller.checkStatus();
    assert.equal(state.phase, 'unlocked');
    assert.equal(state.enabled, false);
    assert.equal(state.unlocked, true);
    assert.equal(shouldShowLockButton(state), false);
    controller.dispose();
  }

  // Local 503 and 423 still fail closed to LockScreenGate.
  for (const localFailure of [
    new ApiRequestError('Unavailable', 503, 'LOCKSCREEN_UNAVAILABLE'),
    new ApiRequestError('Locked', 423, 'LOCKSCREEN_REQUIRED'),
  ]) {
    const controller = createLockscreenController({
      getEnvironment: () => 'local',
      getStatus: async () => {
        throw localFailure;
      },
    });
    const state = await controller.checkStatus();
    assert.equal(state.phase, 'locked');
    assert.ok(state.statusError);
    controller.dispose();
  }

  // Retry status check recovers once server responds 200 locked or unlocked.
  {
    let attempt = 0;
    const controller = createLockscreenController({
      getEnvironment: () => 'preview',
      getStatus: async () => {
        attempt += 1;
        if (attempt === 1) throw new TypeError('Failed to fetch');
        return { enabled: true, unlocked: false };
      },
    });
    const first = await controller.checkStatus();
    assert.equal(first.phase, 'locked');
    assert.ok(first.statusError);

    const second = await controller.checkStatus();
    assert.equal(second.phase, 'locked');
    assert.equal(second.statusError, null);
    controller.dispose();
  }
});

test('unlock handles 200, 401, 429 (JSON & Retry-After header + live countdown), 403, 503 and always clears passphrase immediately', async () => {
  const intervals = createFakeIntervals();

  // 1. 401 INVALID_PASSPHRASE -> clears passphrase & shows error
  {
    let passphraseBox = 'wrong-pass';
    const controller = createLockscreenController({
      getEnvironment: () => 'preview',
      getStatus: async () => ({ enabled: true, unlocked: false }),
      unlock: async () => {
        throw new ApiRequestError('INVALID_PASSPHRASE', 401, 'INVALID_PASSPHRASE');
      },
      setIntervalFn: intervals.setIntervalFn,
      clearIntervalFn: intervals.clearIntervalFn,
    });
    await controller.checkStatus();
    const ok = await controller.submitPassphrase(passphraseBox, () => {
      passphraseBox = '';
    });
    assert.equal(ok, false);
    assert.equal(passphraseBox, '');
    assert.equal(controller.getState().phase, 'locked');
    assert.equal(controller.getState().errorCode, 'INVALID_PASSPHRASE');
    assert.match(controller.getState().errorMessage ?? '', /invalid passphrase/i);
    controller.dispose();
  }

  // 2. 429 LOCKSCREEN_RATE_LIMITED -> live countdown disables submit until 0, then re-enables and clears timer
  {
    let passphraseBox = 'brute-try';
    const controller = createLockscreenController({
      getEnvironment: () => 'preview',
      getStatus: async () => ({ enabled: true, unlocked: false }),
      unlock: async () => {
        throw new ApiRequestError('LOCKSCREEN_RATE_LIMITED', 429, 'LOCKSCREEN_RATE_LIMITED', 3);
      },
      setIntervalFn: intervals.setIntervalFn,
      clearIntervalFn: intervals.clearIntervalFn,
    });
    await controller.checkStatus();
    const ok = await controller.submitPassphrase(passphraseBox, () => {
      passphraseBox = '';
    });
    assert.equal(ok, false);
    assert.equal(passphraseBox, '');
    assert.equal(controller.getState().cooldownSeconds, 3);
    assert.equal(canSubmitLockscreenPassphrase(controller.getState(), 'new-try'), false);
    assert.match(controller.getState().errorMessage ?? '', /3s/);
    assert.equal(intervals.activeCount(), 1);

    // Submitting while cooldown active is blocked.
    const blocked = await controller.submitPassphrase('new-try');
    assert.equal(blocked, false);

    intervals.tick(1);
    assert.equal(controller.getState().cooldownSeconds, 2);
    assert.match(controller.getState().errorMessage ?? '', /2s/);

    intervals.tick(2);
    assert.equal(controller.getState().cooldownSeconds, 0);
    assert.equal(controller.getState().errorMessage, null);
    assert.equal(canSubmitLockscreenPassphrase(controller.getState(), 'new-try'), true);
    assert.equal(intervals.activeCount(), 0);
    controller.dispose();
  }

  // 3. 429 Retry-After header fallback through real unlockLockscreen() + timer cleaned up on dispose
  {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      jsonResponse({ error: 'LOCKSCREEN_RATE_LIMITED' }, 429, { 'Retry-After': '125' })) as typeof fetch;

    const controller = createLockscreenController({
      getEnvironment: () => 'preview',
      getStatus: async () => ({ enabled: true, unlocked: false }),
      unlock: (p) => unlockLockscreen(p, 'https://cka-sigma.vercel.app', { PROD: true }),
      setIntervalFn: intervals.setIntervalFn,
      clearIntervalFn: intervals.clearIntervalFn,
    });
    try {
      await controller.checkStatus();
      let localPass = 'attempt';
      await controller.submitPassphrase(localPass, () => {
        localPass = '';
      });
      assert.equal(localPass, '');
      assert.equal(controller.getState().cooldownSeconds, 125);
      assert.match(controller.getState().errorMessage ?? '', /2m 5s/);
      assert.equal(intervals.activeCount(), 1);
      controller.dispose();
      assert.equal(intervals.activeCount(), 0, 'cooldown timer must clear on unmount/dispose');
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  // 4. 403 CSRF_FORBIDDEN, 503 LOCKSCREEN_MISCONFIGURED, 503 LOCKSCREEN_UNAVAILABLE
  for (const [status, code, expectedPattern] of [
    [403, 'CSRF_FORBIDDEN', /origin security check/i],
    [503, 'LOCKSCREEN_MISCONFIGURED', /misconfigured/i],
    [503, 'LOCKSCREEN_UNAVAILABLE', /temporarily unavailable/i],
  ] as const) {
    let localPass = 'secret';
    const controller = createLockscreenController({
      getEnvironment: () => 'production',
      getStatus: async () => ({ enabled: true, unlocked: false }),
      unlock: async () => {
        throw new ApiRequestError(code, status, code);
      },
    });
    await controller.checkStatus();
    await controller.submitPassphrase(localPass, () => {
      localPass = '';
    });
    assert.equal(localPass, '');
    assert.equal(controller.getState().errorCode, code);
    assert.match(controller.getState().errorMessage ?? '', expectedPattern);
    controller.dispose();
  }

  // 5. 200 success -> unlocks, clears passphrase immediately, enables Lock button
  {
    let localPass = 'correct-admin-passphrase';
    let unlockedPayload: { enabled: boolean; unlocked: boolean; expiresAt?: string } | null = null;
    const controller = createLockscreenController({
      getEnvironment: () => 'preview',
      getStatus: async () => ({ enabled: true, unlocked: false }),
      unlock: async () => ({ unlocked: true, expiresAt: '2026-12-18T00:00:00.000Z' }),
      onUnlocked: (s) => {
        unlockedPayload = s;
      },
    });
    await controller.checkStatus();
    const ok = await controller.submitPassphrase(localPass, () => {
      localPass = '';
    });
    assert.equal(ok, true);
    assert.equal(localPass, '');
    assert.equal(controller.getState().phase, 'unlocked');
    assert.equal(controller.getState().enabled, true);
    assert.equal(controller.getState().unlocked, true);
    assert.equal(shouldShowLockButton(controller.getState()), true);
    assert.deepEqual(unlockedPayload, {
      enabled: true,
      unlocked: true,
      expiresAt: '2026-12-18T00:00:00.000Z',
    });
    // Ensure passphrase never appears in serialized state
    assert.equal(JSON.stringify(controller.getState()).includes('correct-admin-passphrase'), false);
    controller.dispose();
  }
});

test('mid-session 423 LOCKSCREEN_REQUIRED immediately re-locks controller, clears session state, and halts polling', async () => {
  const originalFetch = globalThis.fetch;
  let clearedCount = 0;
  let pollingActive = true;

  const controller = createLockscreenController({
    getEnvironment: () => 'preview',
    getStatus: async () => ({ enabled: true, unlocked: true, expiresAt: '2026-12-18T00:00:00.000Z' }),
    onLocked: () => {
      clearedCount += 1;
      pollingActive = false;
    },
    subscribeLockRequired: onLockscreenRequired,
  });

  globalThis.fetch = (async () =>
    jsonResponse({ error: 'LOCKSCREEN_REQUIRED' }, 423)) as typeof fetch;

  try {
    await controller.checkStatus();
    assert.equal(controller.getState().phase, 'unlocked');
    assert.equal(pollingActive, true);

    await assert.rejects(
      request('/api/exercises', undefined, 'https://cka-sigma.vercel.app', { PROD: true }),
      (error: unknown) => {
        assert.equal(isLockscreenRequiredError(error), true);
        assert.equal((error as ApiRequestError).status, 423);
        assert.equal((error as ApiRequestError).code, 'LOCKSCREEN_REQUIRED');
        return true;
      },
    );

    assert.equal(clearedCount, 1);
    assert.equal(pollingActive, false);
    assert.equal(controller.getState().phase, 'locked');
    assert.equal(controller.getState().unlocked, false);
    assert.equal(controller.getState().errorCode, 'LOCKSCREEN_REQUIRED');
  } finally {
    controller.dispose();
    globalThis.fetch = originalFetch;
  }
});

test('manual Lock posts body-less POST /api/lockscreen/lock with credentials: include, clears session state, and returns to locked gate', async () => {
  const originalFetch = globalThis.fetch;
  const fetchCalls: Array<[string, RequestInit | undefined]> = [];
  let clearedCount = 0;

  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    fetchCalls.push([url, init]);
    return jsonResponse({ unlocked: false }, 200);
  }) as typeof fetch;

  const controller = createLockscreenController({
    getEnvironment: () => 'preview',
    getStatus: async () => ({ enabled: true, unlocked: true, expiresAt: '2026-12-18T00:00:00.000Z' }),
    lock: () => lockLockscreen('https://cka-sigma.vercel.app', { PROD: true }),
    onLocked: () => {
      clearedCount += 1;
    },
  });

  try {
    await controller.checkStatus();
    assert.equal(controller.getState().phase, 'unlocked');
    assert.equal(shouldShowLockButton(controller.getState()), true);

    await controller.manualLock();

    assert.equal(fetchCalls.length, 1);
    const [url, init] = fetchCalls[0]!;
    assert.equal(url, 'https://cka-sigma.vercel.app/api/lockscreen/lock');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.credentials, 'include');
    assert.equal(init?.body, undefined);
    // Must not send Content-Type: application/json on empty POST (Fastify FST_ERR_CTP_EMPTY_JSON_BODY)
    const headers = init?.headers as Record<string, string> | undefined;
    assert.equal(headers?.['content-type'], undefined);

    assert.equal(clearedCount, 1);
    assert.equal(controller.getState().phase, 'locked');
    assert.equal(controller.getState().unlocked, false);
    assert.equal(shouldShowLockButton(controller.getState()), false);
  } finally {
    controller.dispose();
    globalThis.fetch = originalFetch;
  }
});

test('LockScreenGate, AuthGate, and TopBar render accessible WCAG AA markup and required data-testid selectors', () => {
  assert.equal(formatLockscreenCountdown(900), '15m');
  assert.equal(formatLockscreenCountdown(125), '2m 5s');
  assert.equal(formatLockscreenCountdown(45), '45s');

  // 1. Default locked gate
  const lockedHtml = renderToStaticMarkup(
    React.createElement(LockScreenGate, {
      onUnlock: async () => false,
    }),
  );
  assert.match(lockedHtml, /<main[^>]*data-testid="lockscreen-gate"/);
  assert.match(lockedHtml, /<h1[^>]*>/);
  assert.match(lockedHtml, /<form[^>]*noValidate=""/i);
  assert.match(lockedHtml, /<label[^>]*for="lockscreen-passphrase"/);
  assert.match(lockedHtml, /<input[^>]*id="lockscreen-passphrase"/);
  assert.match(lockedHtml, /data-testid="lockscreen-passphrase-input"/);
  assert.match(lockedHtml, /type="password"/);
  assert.match(lockedHtml, /autoComplete="current-password"/i);
  assert.match(lockedHtml, /data-testid="lockscreen-submit-button"/);
  assert.equal(lockedHtml.includes('data-testid="lockscreen-error-alert"'), false);
  assert.equal(lockedHtml.includes('data-testid="lockscreen-retry-status-button"'), false);

  // 2. Fail-closed boot error renders role="alert" + aria-live="assertive" + Retry status check button
  const failClosedHtml = renderToStaticMarkup(
    React.createElement(LockScreenGate, {
      statusError: 'Unable to verify lock screen status.',
      onUnlock: async () => false,
      onRetryStatus: () => {},
    }),
  );
  assert.match(failClosedHtml, /id="lockscreen-error"/);
  assert.match(failClosedHtml, /data-testid="lockscreen-error-alert"/);
  assert.match(failClosedHtml, /role="alert"/);
  assert.match(failClosedHtml, /aria-live="assertive"/);
  assert.match(failClosedHtml, /aria-invalid="true"/);
  assert.match(failClosedHtml, /aria-describedby="lockscreen-error"/);
  assert.match(failClosedHtml, /data-testid="lockscreen-retry-status-button"/);
  assert.match(failClosedHtml, /Retry status check/);

  // 3. Rate-limited countdown renders live cooldown message and disables submit
  const cooldownHtml = renderToStaticMarkup(
    React.createElement(LockScreenGate, {
      cooldownSeconds: 75,
      onUnlock: async () => false,
    }),
  );
  assert.match(cooldownHtml, /data-testid="lockscreen-error-alert"/);
  assert.match(cooldownHtml, /1m 15s/);
  assert.match(cooldownHtml, /data-testid="lockscreen-submit-button"[^>]*disabled=""/);

  // 4. Manual Lock button renders on AuthGate & TopBar when onLock is provided, hidden otherwise
  const authWithLock = renderToStaticMarkup(
    React.createElement(AuthGate, {
      authSession: makeUnauthSession(),
      authLoading: false,
      onLock: () => {},
      currentOrigin: 'https://cka-sigma.vercel.app',
      env: { PROD: true },
    }),
  );
  assert.match(authWithLock, /data-testid="lockscreen-lock-button"/);

  const authWithoutLock = renderToStaticMarkup(
    React.createElement(AuthGate, {
      authSession: makeUnauthSession(),
      authLoading: false,
      currentOrigin: 'http://localhost:5173',
      env: {},
    }),
  );
  assert.equal(authWithoutLock.includes('data-testid="lockscreen-lock-button"'), false);

  const topBarWithLock = renderToStaticMarkup(
    React.createElement(TopBar, {
      mode: 'exam',
      onModeChange: () => {},
      remainingMs: 60_000,
      cluster: 'cka-1',
      submitted: false,
      submitLabel: 'Submit',
      submitDisabled: false,
      showDoneDot: false,
      allDone: false,
      onSubmit: () => {},
      onLock: () => {},
    }),
  );
  assert.match(topBarWithLock, /data-testid="lockscreen-lock-button"/);

  const lockBtnHtml = renderToStaticMarkup(
    React.createElement(LockButton, { onLock: () => {}, locking: true }),
  );
  assert.match(lockBtnHtml, /aria-busy="true"/);
  assert.match(lockBtnHtml, /Locking…/);
});

test('secret hygiene: zero VITE_LOCKSCREEN_* vars, zero client storage/cookie/URL writes, zero dangerouslySetInnerHTML in lockscreen code', async () => {
  const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const allWebFiles = collectFiles(webRoot);
  const currentTestFile = fileURLToPath(import.meta.url);

  for (const file of allWebFiles) {
    if (file === currentTestFile) continue;
    if (!/\.(ts|tsx|js|jsx|mjs|cjs|json|html|css)$/.test(file)) continue;
    const content = readFileSync(file, 'utf8');
    assert.equal(
      content.includes('VITE_LOCKSCREEN_'),
      false,
      `Forbidden VITE_LOCKSCREEN_* env var found in ${path.relative(webRoot, file)}`,
    );
  }

  for (const rel of ['src/lib/lockscreen.ts', 'src/components/LockScreenGate.tsx']) {
    const content = readFileSync(path.join(webRoot, rel), 'utf8');
    for (const forbidden of [
      'localStorage',
      'sessionStorage',
      'document.cookie',
      'dangerouslySetInnerHTML',
      'window.location',
      'history.pushState',
      'history.replaceState',
    ]) {
      assert.equal(
        content.includes(forbidden),
        false,
        `${rel} must not reference ${forbidden}`,
      );
    }
  }

  // Runtime check: lockscreen controller makes zero storage/cookie/URL mutations during full lifecycle
  let storageWrites = 0;
  let cookieWrites = 0;
  const originalLocal = globalThis.localStorage;
  const originalSession = globalThis.sessionStorage;
  const originalDocument = globalThis.document;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      setItem: () => {
        storageWrites += 1;
      },
      removeItem: () => {
        storageWrites += 1;
      },
    },
  });
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      setItem: () => {
        storageWrites += 1;
      },
      removeItem: () => {
        storageWrites += 1;
      },
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      get cookie() {
        return '';
      },
      set cookie(_val: string) {
        cookieWrites += 1;
      },
    },
  });

  const controller = createLockscreenController({
    getEnvironment: () => 'preview',
    getStatus: async () => ({ enabled: true, unlocked: false }),
    unlock: async () => ({ unlocked: true, expiresAt: '2026-12-18T00:00:00.000Z' }),
    lock: async () => ({ unlocked: false }),
  });

  try {
    await controller.checkStatus();
    await controller.submitPassphrase('super-secret');
    await controller.manualLock();
    assert.equal(storageWrites, 0);
    assert.equal(cookieWrites, 0);
  } finally {
    controller.dispose();
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: originalLocal });
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: originalSession });
    Object.defineProperty(globalThis, 'document', { configurable: true, value: originalDocument });
  }
});
