import test from 'node:test';
import assert from 'node:assert/strict';

import { ApiRequestError } from '../src/lib/api.ts';
import {
  DEFAULT_SYNC_DEBOUNCE_MS,
  canAutoSync,
  classifyDriveError,
  consumeAuthCallbackFromLocation,
  createDebouncedAutoSync,
  formatAuthErrorReason,
  parseAuthCallbackParams,
  stripAuthQueryParams,
} from '../src/lib/driveSync.ts';
import type { AuthSessionWire, DriveSyncResponse } from '../src/lib/types.ts';

function makeSession(overrides: Partial<AuthSessionWire['drive']> = {}, authenticated = true): AuthSessionWire {
  return {
    configured: true,
    authenticated,
    user: authenticated ? { id: 'u1', email: 'cka@example.com', name: 'CKA Learner', pictureUrl: null } : null,
    drive: {
      scopeGranted: true,
      enabled: true,
      autoSync: true,
      lastSyncedAt: null,
      lastStatus: 'idle',
      lastError: null,
      syncDebounceMs: 5000,
      ...overrides,
    },
  };
}

function createManualClock() {
  let nextId = 1;
  const scheduled: { id: number; delayMs: number; fn: () => void; cleared: boolean }[] = [];
  return {
    scheduled,
    setTimer(fn: () => void, delayMs: number) {
      const entry = { id: nextId++, delayMs, fn, cleared: false };
      scheduled.push(entry);
      return entry.id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer(handle: ReturnType<typeof setTimeout>) {
      const id = handle as unknown as number;
      const found = scheduled.find((item) => item.id === id);
      if (found) found.cleared = true;
    },
    async flushAll() {
      const active = scheduled.filter((item) => !item.cleared);
      for (const item of active) {
        item.cleared = true;
        item.fn();
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test('parseAuthCallbackParams and stripAuthQueryParams handle ok, drive_connected, error, and hash-embedded params', () => {
  assert.deepEqual(
    parseAuthCallbackParams({ search: '?auth=ok', hash: '#settings' }),
    { status: 'ok' },
  );
  assert.deepEqual(
    parseAuthCallbackParams({ search: '?auth=drive_connected', hash: '#settings' }),
    { status: 'drive_connected' },
  );
  assert.deepEqual(
    parseAuthCallbackParams({ search: '?foo=bar&auth=error&reason=access_denied', hash: '#settings' }),
    { status: 'error', reason: 'access_denied' },
  );
  assert.deepEqual(
    parseAuthCallbackParams({ search: '', hash: '#settings?auth=drive_connected' }),
    { status: 'drive_connected' },
  );
  assert.equal(parseAuthCallbackParams({ search: '?foo=1', hash: '#dashboard' }), null);

  assert.equal(
    stripAuthQueryParams({ pathname: '/', search: '?foo=1&auth=error&reason=access_denied', hash: '#settings' }),
    '/?foo=1#settings',
  );
  assert.equal(
    stripAuthQueryParams({ pathname: '/', search: '?auth=ok', hash: '#settings' }),
    '/#settings',
  );
  assert.equal(
    stripAuthQueryParams({ pathname: '/', search: '', hash: '#settings?auth=drive_connected' }),
    '/#settings',
  );
});

test('consumeAuthCallbackFromLocation cleans query params via replaceState only when auth callback is present', () => {
  const replaced: string[] = [];
  const res = consumeAuthCallbackFromLocation(
    { pathname: '/', search: '?auth=drive_connected', hash: '#settings' },
    (_d, _u, url) => replaced.push(String(url)),
  );
  assert.deepEqual(res, { status: 'drive_connected' });
  assert.deepEqual(replaced, ['/#settings']);

  const untouched: string[] = [];
  const none = consumeAuthCallbackFromLocation(
    { pathname: '/', search: '', hash: '#dashboard' },
    (_d, _u, url) => untouched.push(String(url)),
  );
  assert.equal(none, null);
  assert.deepEqual(untouched, []);
});

test('formatAuthErrorReason returns human-readable messages', () => {
  assert.match(formatAuthErrorReason('access_denied'), /cancelled|denied/i);
  assert.match(formatAuthErrorReason('state_mismatch'), /verification|expired/i);
  assert.equal(
    formatAuthErrorReason('exchange_failed'),
    'Could not complete token exchange with Google. Please try again.',
  );
  assert.equal(
    formatAuthErrorReason('token_exchange_failed'),
    'Could not complete token exchange with Google. Please try again.',
  );
  assert.match(formatAuthErrorReason('custom_failure'), /custom failure/i);
  assert.match(formatAuthErrorReason(undefined), /could not be completed/i);
});

test('canAutoSync requires authenticated, scopeGranted, enabled, and autoSync', () => {
  assert.equal(canAutoSync(makeSession({ scopeGranted: true, enabled: true, autoSync: true }, true)), true);
  assert.equal(canAutoSync(makeSession({ scopeGranted: false, enabled: true, autoSync: true }, true)), false);
  assert.equal(canAutoSync(makeSession({ scopeGranted: true, enabled: false, autoSync: true }, true)), false);
  assert.equal(canAutoSync(makeSession({ scopeGranted: true, enabled: true, autoSync: false }, true)), false);
  assert.equal(canAutoSync(makeSession({ scopeGranted: true, enabled: true, autoSync: true }, false)), false);
  assert.equal(canAutoSync(null), false);
});

test('classifyDriveError distinguishes 401/403 reconnect, 502 retry, and offline failures without losing local data', () => {
  const unauthorized = classifyDriveError(new ApiRequestError('Token expired', 401), false);
  assert.equal(unauthorized.needsReconnect, true);
  assert.equal(unauthorized.canRetry, false);
  assert.match(unauthorized.message, /local data is intact/i);

  const forbidden = classifyDriveError(new ApiRequestError('Drive scope revoked', 403), false);
  assert.equal(forbidden.needsReconnect, true);
  assert.equal(forbidden.canRetry, false);

  const gateway = classifyDriveError(new ApiRequestError('Upstream error', 502), false);
  assert.equal(gateway.canRetry, true);
  assert.equal(gateway.needsReconnect, false);

  const offline = classifyDriveError(new TypeError('Failed to fetch'), true);
  assert.equal(offline.canRetry, true);
  assert.equal(offline.needsReconnect, false);
  assert.match(offline.message, /offline/i);
  assert.match(offline.message, /local workspace data is safe/i);
});

test('debounced auto-sync respects drive.syncDebounceMs, coalesces rapid saves, and defaults to 5000ms', async () => {
  const clock = createManualClock();
  let session: AuthSessionWire | null = makeSession({ syncDebounceMs: 1200 });
  let syncCalls = 0;
  let successCalls = 0;

  const controller = createDebouncedAutoSync({
    getSession: () => session,
    syncFn: async (): Promise<DriveSyncResponse> => {
      syncCalls += 1;
      return {
        ok: true,
        syncedAt: '2026-12-10T10:00:00.000Z',
        summary: { attempts: 1, completedExercises: 1, knowledgeRead: 2 },
        clientLocalStorage: { theme: 'dark' },
      };
    },
    onSyncSuccess: () => {
      successCalls += 1;
    },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  // Three rapid schedule calls coalesce into one sync at 1200ms
  controller.schedule();
  controller.schedule();
  controller.schedule();

  assert.equal(clock.scheduled.length, 3);
  assert.equal(clock.scheduled[0]!.cleared, true);
  assert.equal(clock.scheduled[1]!.cleared, true);
  assert.equal(clock.scheduled[2]!.cleared, false);
  assert.equal(clock.scheduled[2]!.delayMs, 1200);
  assert.equal(controller.isPending(), true);

  await clock.flushAll();
  assert.equal(syncCalls, 1);
  assert.equal(successCalls, 1);
  assert.equal(controller.isPending(), false);

  // When syncDebounceMs is omitted, falls back to 5000ms
  session = makeSession({ syncDebounceMs: undefined });
  controller.schedule();
  assert.equal(clock.scheduled[clock.scheduled.length - 1]!.delayMs, DEFAULT_SYNC_DEBOUNCE_MS);
  controller.cancel();
});

test('debounced auto-sync skips when disabled, cancels cleanly on workspace reset, and stays non-blocking on error', async () => {
  const clock = createManualClock();
  let session: AuthSessionWire | null = makeSession({ autoSync: false });
  let syncCalls = 0;
  const errors: unknown[] = [];

  const controller = createDebouncedAutoSync({
    getSession: () => session,
    syncFn: async () => {
      syncCalls += 1;
      throw new ApiRequestError('Drive down', 502);
    },
    onSyncError: (err) => errors.push(err),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  // Auto-sync off -> does not schedule
  controller.schedule();
  assert.equal(clock.scheduled.length, 0);
  assert.equal(controller.isPending(), false);

  // Drive scope missing -> does not schedule even if enabled + autoSync are true
  session = makeSession({ scopeGranted: false, enabled: true, autoSync: true });
  controller.schedule();
  assert.equal(clock.scheduled.length, 0);
  assert.equal(controller.isPending(), false);

  // Turn auto-sync on with scopeGranted, schedule, then cancel (simulating local reset safeguard US-6)
  session = makeSession({ scopeGranted: true, enabled: true, autoSync: true, syncDebounceMs: 2500 });
  controller.schedule();
  assert.equal(controller.isPending(), true);
  controller.cancel();
  assert.equal(controller.isPending(), false);
  await clock.flushAll();
  assert.equal(syncCalls, 0);

  // Failing sync does not throw unhandled rejection and notifies onSyncError
  controller.schedule();
  await clock.flushAll();
  assert.equal(syncCalls, 1);
  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof ApiRequestError);
});
