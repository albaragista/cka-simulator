/**
 * QA boundary, resilience, and UI state coverage for Google Login & Drive Progress Sync
 * (US-1 through US-6 frontend contracts).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { ApiRequestError } from '../src/lib/api.ts';
import {
  DEFAULT_SYNC_DEBOUNCE_MS,
  classifyDriveError,
  createDebouncedAutoSync,
  resolveSyncDebounceMs,
} from '../src/lib/driveSync.ts';
import type { AuthSessionWire, DrivePreviewWire, DriveSyncResponse } from '../src/lib/types.ts';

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
      return { format: 'module', source: transpiled.outputText, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { GoogleDriveSyncCard } = await import('../src/components/GoogleDriveSyncCard.tsx');
const { DriveSyncPreviewModal } = await import('../src/components/DriveSyncPreviewModal.tsx');

function makeSession(
  overrides: Partial<AuthSessionWire> = {},
  driveOverrides: Partial<AuthSessionWire['drive']> = {},
): AuthSessionWire {
  return {
    configured: true,
    authenticated: true,
    user: { id: 'u1', email: 'qa@example.com', name: 'QA Candidate', pictureUrl: null },
    drive: {
      scopeGranted: true,
      enabled: true,
      autoSync: true,
      lastSyncedAt: '2026-12-10T10:00:00.000Z',
      lastStatus: 'synced',
      lastError: null,
      syncDebounceMs: 5000,
      ...driveOverrides,
    },
    ...overrides,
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
    async flushNext() {
      const active = scheduled.find((item) => !item.cleared);
      if (!active) return false;
      active.cleared = true;
      active.fn();
      await new Promise((resolve) => setImmediate(resolve));
      return true;
    },
  };
}

test('US-5 debounce boundary: resolveSyncDebounceMs honors 0ms and falls back on negative/NaN', () => {
  assert.equal(resolveSyncDebounceMs(makeSession({}, { syncDebounceMs: 0 })), 0);
  assert.equal(resolveSyncDebounceMs(makeSession({}, { syncDebounceMs: 250 })), 250);
  assert.equal(resolveSyncDebounceMs(makeSession({}, { syncDebounceMs: -50 })), DEFAULT_SYNC_DEBOUNCE_MS);
  assert.equal(resolveSyncDebounceMs(makeSession({}, { syncDebounceMs: Number.NaN })), DEFAULT_SYNC_DEBOUNCE_MS);
  assert.equal(resolveSyncDebounceMs(null), DEFAULT_SYNC_DEBOUNCE_MS);
});

test('US-5 & US-6 re-entrant auto-sync queues one follow-up when scheduled in-flight and cancel suppresses it on reset', async () => {
  const clock = createManualClock();
  const session = makeSession({}, { syncDebounceMs: 0 });
  let resolveFirst!: (val: DriveSyncResponse) => void;
  let calls = 0;

  const sampleResp: DriveSyncResponse = {
    ok: true,
    syncedAt: '2026-12-10T10:01:00.000Z',
    summary: { attempts: 1, completedExercises: 1, knowledgeRead: 1 },
    clientLocalStorage: { theme: 'dark' },
  };

  const controller = createDebouncedAutoSync({
    getSession: () => session,
    syncFn: () => {
      calls += 1;
      if (calls === 1) {
        return new Promise<DriveSyncResponse>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(sampleResp);
    },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  // 1. Trigger sync with 0ms debounce
  controller.schedule();
  assert.equal(clock.scheduled[0]!.delayMs, 0);
  await clock.flushNext();
  assert.equal(calls, 1);

  // 2. Schedule again while first sync is still in-flight -> queued as follow-up
  controller.schedule();
  await clock.flushNext();
  assert.equal(calls, 1, 'must not overlap concurrent sync calls');

  // Resolve first sync -> schedules single follow-up timer
  resolveFirst(sampleResp);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.isPending(), true, 'follow-up timer should be scheduled after in-flight finishes');

  // Flush follow-up -> second sync runs
  await clock.flushNext();
  assert.equal(calls, 2);

  // 3. Repeat in-flight scenario, then call cancel() (workspace reset safeguard US-6)
  calls = 0;
  controller.schedule();
  await clock.flushNext();
  assert.equal(calls, 1);
  controller.schedule();
  await clock.flushNext();
  controller.cancel();
  resolveFirst(sampleResp);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.isPending(), false, 'cancel() during in-flight must suppress follow-up sync');
});

test('US-5 negative error classification: 409, 413, 503, 504, and network TypeError keep local data intact', () => {
  const corrupt409 = classifyDriveError(new ApiRequestError('SNAPSHOT_CORRUPT', 409), false);
  assert.equal(corrupt409.canRetry, true);
  assert.equal(corrupt409.needsReconnect, false);
  assert.match(corrupt409.message, /local data is intact/i);

  const tooLarge413 = classifyDriveError(new ApiRequestError('SNAPSHOT_TOO_LARGE', 413), false);
  assert.equal(tooLarge413.canRetry, true);
  assert.equal(tooLarge413.needsReconnect, false);
  assert.match(tooLarge413.message, /local data is intact/i);

  const unavailable503 = classifyDriveError(new ApiRequestError('Service unavailable', 503), false);
  assert.equal(unavailable503.canRetry, true);
  assert.equal(unavailable503.needsReconnect, false);

  const timeout504 = classifyDriveError(new ApiRequestError('Gateway timeout', 504), false);
  assert.equal(timeout504.canRetry, true);
  assert.equal(timeout504.needsReconnect, false);

  const networkErrOnline = classifyDriveError(new TypeError('Failed to fetch'), false);
  assert.equal(networkErrOnline.canRetry, true);
  assert.equal(networkErrOnline.needsReconnect, false);
  assert.match(networkErrOnline.message, /network error/i);
  assert.match(networkErrOnline.message, /local workspace data is safe/i);
});

test('UI edge states: DriveSyncPreviewModal empty/loading/error states and GoogleDriveSyncCard sessionError/initials/0s debounce', () => {
  const noop = () => {};

  // Preview modal loading state
  const loadingHtml = renderToStaticMarkup(
    React.createElement(DriveSyncPreviewModal, {
      open: true,
      loading: true,
      preview: null,
      previewError: null,
      submitting: false,
      submitError: null,
      onConfirm: noop,
      onRetryPreview: noop,
      onReconnectDrive: noop,
      onClose: noop,
    }),
  );
  assert.match(loadingHtml, /Checking local workspace and Google Drive backup/);

  // Preview modal 401 previewError shows Reconnect Google Drive
  const reconnectErrHtml = renderToStaticMarkup(
    React.createElement(DriveSyncPreviewModal, {
      open: true,
      loading: false,
      preview: null,
      previewError: { message: 'Token expired', canRetry: false, needsReconnect: true },
      submitting: false,
      submitError: null,
      onConfirm: noop,
      onRetryPreview: noop,
      onReconnectDrive: noop,
      onClose: noop,
    }),
  );
  assert.match(reconnectErrHtml, /data-testid="drive-preview-error"/);
  assert.match(reconnectErrHtml, /Reconnect Google Drive/);

  // Preview modal empty local + empty remote state
  const emptyPreview: DrivePreviewWire = {
    hasLocalData: false,
    hasRemoteData: false,
    conflict: false,
    recommendedStrategy: 'upload_local',
    localSummary: { attempts: 0, completedExercises: 0, knowledgeRead: 0, hasProfile: false, lastUpdatedAt: null },
    remoteSummary: null,
  };
  const emptyHtml = renderToStaticMarkup(
    React.createElement(DriveSyncPreviewModal, {
      open: true,
      loading: false,
      preview: emptyPreview,
      previewError: null,
      submitting: false,
      submitError: { message: 'Upload failed (413)', canRetry: true, needsReconnect: false },
      onConfirm: noop,
      onRetryPreview: noop,
      onReconnectDrive: noop,
      onClose: noop,
    }),
  );
  assert.match(emptyHtml, /data-testid="drive-single-empty-preview"/);
  assert.match(emptyHtml, /Enable Google Drive Sync/);
  assert.match(emptyHtml, /data-testid="drive-init-error"/);

  // GoogleDriveSyncCard: sessionError banner
  const sessionErrHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: null,
      loading: false,
      sessionError: 'Backend unreachable',
    }),
  );
  assert.match(sessionErrHtml, /data-testid="google-session-error"/);
  assert.match(sessionErrHtml, /Backend unreachable/);

  // GoogleDriveSyncCard: initials fallback (pictureUrl: null), error authNotice, and 0s debounce label
  const cardHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeSession({}, { syncDebounceMs: 0 }),
      loading: false,
      authNotice: { tone: 'error', message: 'Google sign-in was cancelled or access was denied.' },
    }),
  );
  assert.match(cardHtml, />QC</);
  assert.match(cardHtml, /role="alert"[^>]*data-testid="google-auth-notice"/);
  assert.match(cardHtml, /0s debounce/);
});
