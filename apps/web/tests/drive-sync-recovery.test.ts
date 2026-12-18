import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { ApiRequestError, initDriveSync } from '../src/lib/api.ts';
import {
  buildPersistedDriveErrorSignature,
  canAutoSync,
  classifyDriveError,
  createDebouncedAutoSync,
  executeDrivePushOverwrite,
  isSnapshotCorruptError,
  isSnapshotCorruptMessage,
  normalizeDriveErrorForSignature,
  resolvePersistedDriveError,
  shouldResumeAutoSync,
} from '../src/lib/driveSync.ts';
import type { AuthSessionWire, DriveSyncResponse, DriveSyncStrategy } from '../src/lib/types.ts';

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
    user: {
      id: 'u-recovery',
      email: 'learner@example.com',
      name: 'CKA Learner',
      pictureUrl: null,
    },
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

function stubFetch(response: Response): { calls: [string, RequestInit | undefined][]; restore: () => void } {
  const original = globalThis.fetch;
  const calls: [string, RequestInit | undefined][] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push([url, init]);
    return response;
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('classifyDriveError classifies 409 SNAPSHOT_CORRUPT with overwrite recovery while leaving 503/401/network unchanged', () => {
  const err409 = new ApiRequestError(
    'Remote snapshot failed integrity constraints and was rolled back without modifying local data.',
    409,
    'SNAPSHOT_CORRUPT',
  );
  assert.equal(isSnapshotCorruptError(err409), true);
  assert.equal(isSnapshotCorruptMessage(err409.message), true);

  const classified409 = classifyDriveError(err409, false);
  assert.equal(classified409.isSnapshotCorrupt, true);
  assert.equal(classified409.canOverwriteRemote, true);
  assert.equal(classified409.canRetry, true);
  assert.equal(classified409.needsReconnect, false);
  assert.match(classified409.message, /failed integrity constraints/i);
  assert.match(classified409.message, /Local data is intact\./);

  const generic409 = classifyDriveError(new ApiRequestError('request failed (409)', 409), false);
  assert.equal(generic409.isSnapshotCorrupt, true);
  assert.equal(generic409.canOverwriteRemote, true);
  assert.match(generic409.message, /failed integrity constraints/i);
  assert.match(generic409.message, /Local data is intact\./);

  const err503 = classifyDriveError(new ApiRequestError('Service unavailable', 503), false);
  assert.equal(err503.isSnapshotCorrupt, undefined);
  assert.equal(err503.canOverwriteRemote, undefined);
  assert.equal(err503.canRetry, true);
  assert.equal(err503.needsReconnect, false);

  const err401 = classifyDriveError(new ApiRequestError('Token expired', 401, 'TOKEN_EXPIRED'), false);
  assert.equal(err401.isSnapshotCorrupt, undefined);
  assert.equal(err401.canOverwriteRemote, undefined);
  assert.equal(err401.canRetry, false);
  assert.equal(err401.needsReconnect, true);

  const netErr = classifyDriveError(new TypeError('Failed to fetch'), false);
  assert.equal(netErr.isSnapshotCorrupt, undefined);
  assert.equal(netErr.canOverwriteRemote, undefined);
  assert.equal(netErr.canRetry, true);
});

test('resolvePersistedDriveError and GoogleDriveSyncCard suppress disabled-drive stale errors, support Dismiss signature, and gate overwrite CTA', () => {
  // Production db-cka-prod regression: drive.enabled === false with historical lastStatus === 'error'
  const disabledDriveWithStaleError = makeSession(
    {},
    {
      scopeGranted: true,
      enabled: false,
      lastStatus: 'error',
      lastError: 'Remote snapshot failed integrity constraints and was rolled back.',
      lastSyncedAt: '2026-12-09T08:00:00.000Z',
    },
  );
  assert.equal(resolvePersistedDriveError(disabledDriveWithStaleError), null);

  const disabledHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: disabledDriveWithStaleError,
      loading: false,
    }),
  );
  assert.doesNotMatch(disabledHtml, /data-testid="drive-sync-error-banner"/);
  assert.doesNotMatch(disabledHtml, /failed integrity constraints/i);

  // Enabled Drive with 409 SNAPSHOT_CORRUPT persisted error
  const corruptSession = makeSession(
    {},
    {
      scopeGranted: true,
      enabled: true,
      lastStatus: 'error',
      lastError: 'Remote snapshot failed integrity constraints and was rolled back.',
      lastSyncedAt: '2026-12-10T10:00:00.000Z',
    },
  );
  const resolvedCorrupt = resolvePersistedDriveError(corruptSession);
  assert.ok(resolvedCorrupt);
  assert.equal(resolvedCorrupt.isSnapshotCorrupt, true);
  assert.equal(resolvedCorrupt.canOverwriteRemote, true);
  assert.equal(resolvedCorrupt.canRetry, true);
  assert.equal(resolvedCorrupt.needsReconnect, false);

  // Dismissing the signature hides the exact persisted error, while a changed error/timestamp resurfaces
  const signature = buildPersistedDriveErrorSignature(corruptSession.drive);
  assert.equal(resolvePersistedDriveError(corruptSession, signature), null);

  const newerErrorSession = makeSession(
    {},
    {
      scopeGranted: true,
      enabled: true,
      lastStatus: 'error',
      lastError: 'Remote snapshot checksum mismatch.',
      lastSyncedAt: '2026-12-10T10:00:00.000Z',
    },
  );
  assert.ok(resolvePersistedDriveError(newerErrorSession, signature));

  const newerTimestampSession = makeSession(
    {},
    {
      scopeGranted: true,
      enabled: true,
      lastStatus: 'error',
      lastError: 'Remote snapshot failed integrity constraints and was rolled back.',
      lastSyncedAt: '2026-12-10T11:00:00.000Z',
    },
  );
  assert.ok(resolvePersistedDriveError(newerTimestampSession, signature));

  // SSR markup: corrupt error shows Overwrite CTA and Dismiss button
  const corruptHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: corruptSession,
      loading: false,
    }),
  );
  assert.match(corruptHtml, /data-testid="drive-sync-error-banner"/);
  assert.match(corruptHtml, /data-testid="drive-error-overwrite-button"/);
  assert.match(corruptHtml, /Overwrite Drive with local data/);
  assert.match(corruptHtml, /data-testid="drive-error-dismiss-button"/);
  assert.doesNotMatch(corruptHtml, /data-testid="drive-overwrite-confirm-banner"/);

  // SSR markup with confirmation open: shows accessible inline confirmation banner + confirm/cancel buttons
  const confirmHtml = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: corruptSession,
      loading: false,
      initialConfirmOverwrite: true,
    }),
  );
  assert.match(confirmHtml, /role="region"[^>]*aria-label="Confirm overwriting Google Drive backup"[^>]*data-testid="drive-overwrite-confirm-banner"/);
  assert.match(confirmHtml, /Replace the Google Drive backup with this device’s current local progress\?/);
  assert.match(confirmHtml, /data-testid="drive-overwrite-confirm-button"/);
  assert.match(confirmHtml, /Confirm overwrite Drive/);
  assert.match(confirmHtml, /data-testid="drive-overwrite-cancel-button"/);

  // Transient 503 and 401 errors must NOT render the Overwrite CTA, but still render Dismiss
  const transient503Html = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeSession({}, { lastStatus: 'error', lastError: '503 Service unavailable' }),
      loading: false,
    }),
  );
  assert.match(transient503Html, /data-testid="drive-sync-error-banner"/);
  assert.match(transient503Html, /data-testid="drive-error-retry-button"/);
  assert.match(transient503Html, /data-testid="drive-error-dismiss-button"/);
  assert.doesNotMatch(transient503Html, /data-testid="drive-error-overwrite-button"/);

  const auth401Html = renderToStaticMarkup(
    React.createElement(GoogleDriveSyncCard, {
      session: makeSession({}, { lastStatus: 'error', lastError: '401 token expired' }),
      loading: false,
    }),
  );
  assert.match(auth401Html, /data-testid="drive-error-reconnect-button"/);
  assert.match(auth401Html, /data-testid="drive-error-dismiss-button"/);
  assert.doesNotMatch(auth401Html, /data-testid="drive-error-overwrite-button"/);
});

test('canAutoSync pauses on persisted snapshot integrity errors but remains eligible for transient errors', () => {
  assert.equal(
    canAutoSync(
      makeSession(
        {},
        {
          lastStatus: 'error',
          lastError: 'Remote snapshot failed integrity constraints and was rolled back.',
        },
      ),
    ),
    false,
  );
  assert.equal(
    canAutoSync(makeSession({}, { lastStatus: 'error', lastError: 'SNAPSHOT_CORRUPT' })),
    false,
  );
  assert.equal(
    canAutoSync(
      makeSession({}, { lastStatus: 'error', lastError: 'Snapshot owned by another account.' }),
    ),
    false,
  );
  // Transient error remains eligible for future progress-triggered auto-sync retries
  assert.equal(
    canAutoSync(makeSession({}, { lastStatus: 'error', lastError: '503 Service unavailable' })),
    true,
  );
});

test('createDebouncedAutoSync latches pause on 409 SNAPSHOT_CORRUPT, resumes after recovery, and does not latch on 503', async () => {
  const clock = createManualClock();
  let session: AuthSessionWire | null = makeSession({}, { syncDebounceMs: 100 });
  let mode: 'transient503' | 'corrupt409' | 'ok' = 'transient503';
  let syncCalls = 0;

  const okResponse: DriveSyncResponse = {
    ok: true,
    syncedAt: '2026-12-10T12:00:00.000Z',
    summary: { attempts: 3, completedExercises: 2, knowledgeRead: 4 },
    clientLocalStorage: { theme: 'dark' },
  };

  const controller = createDebouncedAutoSync({
    getSession: () => session,
    syncFn: async () => {
      syncCalls += 1;
      if (mode === 'transient503') {
        throw new ApiRequestError('Service unavailable', 503);
      }
      if (mode === 'corrupt409') {
        throw new ApiRequestError(
          'Remote snapshot failed integrity constraints and was rolled back.',
          409,
          'SNAPSHOT_CORRUPT',
        );
      }
      return okResponse;
    },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  // 1. Transient 503 failure must NOT permanently latch pausedOnConflict
  controller.schedule();
  await clock.flushAll();
  assert.equal(syncCalls, 1);
  assert.equal(controller.isPausedOnConflict(), false);

  // 2. 409 SNAPSHOT_CORRUPT latches pausedOnConflict immediately
  mode = 'corrupt409';
  controller.schedule();
  await clock.flushAll();
  assert.equal(syncCalls, 2);
  assert.equal(controller.isPausedOnConflict(), true);
  assert.equal(controller.isPending(), false);

  // Subsequent KnowledgeReadingTimer / study save schedule() calls are ignored while paused
  controller.schedule();
  controller.schedule();
  assert.equal(controller.isPending(), false);
  await clock.flushAll();
  assert.equal(syncCalls, 2, 'autoSync must not fire merge retries while paused on 409 conflict');

  // 3. After manual overwrite/push succeeds and resume() is called, background autoSync works again
  mode = 'ok';
  session = makeSession({}, { lastStatus: 'synced', lastError: null, syncDebounceMs: 100 });
  controller.resume();
  assert.equal(controller.isPausedOnConflict(), false);

  controller.schedule();
  assert.equal(controller.isPending(), true);
  await clock.flushAll();
  assert.equal(syncCalls, 3);
  assert.equal(controller.isPausedOnConflict(), false);
});

test('executeDrivePushOverwrite sends POST /api/sync/drive/sync with direction push and transitions session to synced', async () => {
  const corruptSession = makeSession(
    {},
    {
      lastStatus: 'error',
      lastError: 'Remote snapshot failed integrity constraints.',
      lastSyncedAt: '2026-12-09T09:00:00.000Z',
    },
  );
  const clientLocalStorage = {
    theme: 'dark' as const,
    updatedAt: '2026-12-10T12:30:00.000Z',
  };
  const stub = stubFetch(
    jsonResponse({
      ok: true,
      syncedAt: '2026-12-10T12:31:00.000Z',
      summary: { attempts: 6, completedExercises: 4, knowledgeRead: 9 },
      clientLocalStorage: { theme: 'dark' },
    }),
  );
  try {
    const { result, nextSession, statusMessage } = await executeDrivePushOverwrite(
      corruptSession,
      clientLocalStorage,
    );
    assert.equal(stub.calls.length, 1);
    assert.equal(stub.calls[0]![0], '/api/sync/drive/sync');
    assert.equal(stub.calls[0]![1]?.method, 'POST');
    assert.deepEqual(JSON.parse(String(stub.calls[0]![1]?.body)), {
      direction: 'push',
      clientLocalStorage,
    });
    assert.equal(result.syncedAt, '2026-12-10T12:31:00.000Z');
    assert.equal(nextSession.drive.lastStatus, 'synced');
    assert.equal(nextSession.drive.lastError, null);
    assert.equal(nextSession.drive.lastSyncedAt, '2026-12-10T12:31:00.000Z');
    assert.match(
      statusMessage,
      /Replaced Google Drive backup with local progress \(6 attempt\(s\), 4 exercise\(s\), 9 article\(s\)\)\./,
    );
  } finally {
    stub.restore();
  }
});

test('DriveSyncPreviewModal renders upload_local fallback on 409 SNAPSHOT_CORRUPT previewError, surfaces submitError, and initDriveSync supports upload_local', async () => {
  const noop = () => {};
  const previewErr409 = classifyDriveError(
    new ApiRequestError(
      'Remote snapshot failed integrity constraints and was rolled back.',
      409,
      'SNAPSHOT_CORRUPT',
    ),
    false,
  );
  const submitErr = classifyDriveError(new ApiRequestError('Drive quota temporarily exceeded', 503), false);

  const html = renderToStaticMarkup(
    React.createElement(DriveSyncPreviewModal, {
      open: true,
      loading: false,
      preview: null,
      previewError: previewErr409,
      submitting: false,
      submitError: submitErr,
      onConfirm: noop,
      onRetryPreview: noop,
      onReconnectDrive: noop,
      onClose: noop,
    }),
  );

  assert.match(html, /data-testid="drive-preview-error"/);
  assert.match(html, /Retry preview/);
  assert.match(html, /data-testid="drive-preview-upload-local-fallback"/);
  assert.match(html, /Upload local progress \(overwrite corrupt backup\)/);
  assert.match(html, /data-testid="drive-init-error"/);
  assert.match(html, /Drive quota temporarily exceeded/);

  // Non-corrupt 503 previewError does NOT render the upload_local fallback button
  const transientPreviewHtml = renderToStaticMarkup(
    React.createElement(DriveSyncPreviewModal, {
      open: true,
      loading: false,
      preview: null,
      previewError: classifyDriveError(new ApiRequestError('Service unavailable', 503), false),
      submitting: false,
      submitError: null,
      onConfirm: noop,
      onRetryPreview: noop,
      onReconnectDrive: noop,
      onClose: noop,
    }),
  );
  assert.match(transientPreviewHtml, /Retry preview/);
  assert.doesNotMatch(transientPreviewHtml, /data-testid="drive-preview-upload-local-fallback"/);

  // Confirming upload_local posts { strategy: 'upload_local', clientLocalStorage } to /api/sync/drive/init
  const selectedStrategies: DriveSyncStrategy[] = [];
  const initStub = stubFetch(
    jsonResponse({
      ok: true,
      strategyApplied: 'upload_local',
      driveFileId: 'drive-file-replaced',
      syncedAt: '2026-12-10T12:45:00.000Z',
      summary: { attempts: 4, completedExercises: 3, knowledgeRead: 5 },
      clientLocalStorage: { theme: 'light' },
    }),
  );
  try {
    const onConfirm = async (strategy: DriveSyncStrategy) => {
      selectedStrategies.push(strategy);
      return initDriveSync({
        strategy,
        clientLocalStorage: { theme: 'light', updatedAt: '2026-12-10T12:44:00.000Z' },
      });
    };
    const res = await onConfirm('upload_local');
    assert.deepEqual(selectedStrategies, ['upload_local']);
    assert.equal(initStub.calls[0]![0], '/api/sync/drive/init');
    assert.equal(initStub.calls[0]![1]?.method, 'POST');
    assert.deepEqual(JSON.parse(String(initStub.calls[0]![1]?.body)), {
      strategy: 'upload_local',
      clientLocalStorage: { theme: 'light', updatedAt: '2026-12-10T12:44:00.000Z' },
    });
    assert.equal(res.strategyApplied, 'upload_local');
  } finally {
    initStub.restore();
  }
});

test('P1-1: all 21+ backend SnapshotCorruptError messages match isSnapshotCorruptMessage, enable overwrite recovery, and pause canAutoSync', () => {
  const backendSnapshotCorruptMessages: string[] = [
    // packages/backend/src/auth/routes.ts
    'Remote snapshot failed integrity constraints and was rolled back without modifying local data.',
    'Remote snapshot contains rows owned by another account.',
    // packages/backend/src/sync/snapshot.ts
    'Disallowed key "__proto__" in snapshot payload',
    'Snapshot JSON is malformed',
    'Invalid or missing string field "sessions[].id"',
    'Invalid nullable string field "sessions[].clusterName"',
    'Invalid nullable number field "attempts[].score"',
    'Invalid number field "questionResults[].questionNumber"',
    'Invalid boolean field "passed"',
    'Invalid accountId field',
    'Invalid session entry',
    'Invalid session kind',
    'Invalid session status',
    'Invalid attempt entry',
    'Invalid attempt kind',
    'Invalid attempt passed flag',
    'Invalid questionResult entry',
    'Invalid questionResult passed flag',
    'Invalid questionResult report',
    'Invalid learnerState entry',
    'Disallowed learnerState key "evil:key"',
    'Invalid study:knowledge_reading_time payload',
    'Invalid knowledge reading time: must be a plain object',
    'Disallowed key "constructor" in knowledge reading time',
    'Invalid key "bad key" in knowledge reading time "byEntryMs"',
    'Invalid value for "byEntryMs.entry-1": must be a finite non-negative integer',
    'Invalid value for "byDayMs.2026-12-10": must be a finite non-negative integer',
    'Invalid study:exam_calendar payload',
    'Invalid study:exam_calendar "exam1Date": must be null or a valid YYYY-MM-DD date between 2020-01-01 and 2099-12-31',
    'Disallowed key "prototype" in study:exam_calendar',
    'Invalid clientPreferences',
    'Invalid clientPreferences.theme',
    'Invalid clientPreferences.theme value',
    'Invalid clientPreferences.theme.updatedAt',
    'Snapshot root must be a JSON object',
    'Unsupported snapshot schemaVersion: 99',
    'Unsupported or missing schemaVersion',
    'Invalid checksumSha256 format',
    'Snapshot missing data object',
    'Snapshot checksumSha256 mismatch',
    'Snapshot data arrays are missing or invalid',
  ];

  assert.ok(backendSnapshotCorruptMessages.length >= 21);

  for (const msg of backendSnapshotCorruptMessages) {
    assert.equal(
      isSnapshotCorruptMessage(msg),
      true,
      `Expected isSnapshotCorruptMessage(${JSON.stringify(msg)}) to be true`,
    );
    const session = makeSession({}, { lastStatus: 'error', lastError: msg });
    const resolved = resolvePersistedDriveError(session);
    assert.ok(resolved, `Expected resolvePersistedDriveError to return action for ${JSON.stringify(msg)}`);
    assert.equal(resolved.isSnapshotCorrupt, true, `Expected isSnapshotCorrupt=true for ${JSON.stringify(msg)}`);
    assert.equal(resolved.canOverwriteRemote, true, `Expected canOverwriteRemote=true for ${JSON.stringify(msg)}`);
    assert.equal(
      canAutoSync(session),
      false,
      `Expected canAutoSync=false for persisted SnapshotCorruptError ${JSON.stringify(msg)}`,
    );
  }
});

test('P1-1 negative: transient HTTP, auth, network, and generic Drive errors do not match isSnapshotCorruptMessage', () => {
  const nonCorruptMessages = [
    '502 Bad Gateway',
    '503 Service unavailable',
    '500 Internal Server Error',
    '401 Unauthorized',
    '403 Forbidden',
    '429 Too Many Requests',
    'Failed to fetch',
    'Network error while reaching the server. Local workspace data is safe and unchanged.',
    'You appear to be offline. Local workspace data is safe and unchanged.',
    'Sync operation failed',
    'Last Google Drive sync failed.',
    'Google Drive sync is temporarily unavailable.',
    'Google Drive authorization expired; please reconnect Google Drive.',
    'Google Drive permission was revoked or is missing required scope. Please reconnect Google Drive.',
    'Google Drive request failed (HTTP 503)',
    'Missing or disallowed Origin/Referer header.',
    'SNAPSHOT_TOO_LARGE',
  ];

  for (const msg of nonCorruptMessages) {
    assert.equal(
      isSnapshotCorruptMessage(msg),
      false,
      `Expected isSnapshotCorruptMessage(${JSON.stringify(msg)}) to be false`,
    );
  }
  assert.equal(isSnapshotCorruptMessage(null), false);
  assert.equal(isSnapshotCorruptMessage(undefined), false);
  assert.equal(isSnapshotCorruptMessage(''), false);
});

test('P2-1: Dismiss signature stays identical across live classifyDriveError suffix and raw backend GET /api/auth/session refresh', () => {
  const rawBackend409 =
    'Remote snapshot failed integrity constraints and was rolled back without modifying local data.';
  const lastSyncedAt = '2026-12-10T10:00:00.000Z';

  // 1. Live sync fails with 409 -> classifyDriveError adds "Local data is intact." and client stores classified.message
  const classified409 = classifyDriveError(
    new ApiRequestError(rawBackend409, 409, 'SNAPSHOT_CORRUPT'),
    false,
  );
  assert.match(classified409.message, /Local data is intact\./);

  const clientErrorSession = makeSession(
    {},
    { lastStatus: 'error', lastError: classified409.message, lastSyncedAt },
  );
  const dismissedSignature = buildPersistedDriveErrorSignature(clientErrorSession.drive);

  // 2. Subsequent GET /api/auth/session returns raw unsuffixed backend sync_state.last_error
  const refreshedBackendSession = makeSession(
    {},
    { lastStatus: 'error', lastError: rawBackend409, lastSyncedAt },
  );
  assert.equal(
    buildPersistedDriveErrorSignature(refreshedBackendSession.drive),
    dismissedSignature,
  );
  assert.equal(normalizeDriveErrorForSignature(classified409.message), rawBackend409);
  assert.equal(resolvePersistedDriveError(refreshedBackendSession, dismissedSignature), null);

  // Also verify transient 503 retry suffix & 401 reconnect suffix stay stable across refresh
  const raw503 = 'Google Drive request failed (HTTP 503)';
  const classified503 = classifyDriveError(new ApiRequestError(raw503, 503), false);
  assert.equal(
    buildPersistedDriveErrorSignature({ lastError: classified503.message, lastSyncedAt }),
    buildPersistedDriveErrorSignature({ lastError: raw503, lastSyncedAt }),
  );

  const raw401 = 'Google Drive authorization expired; please reconnect Google Drive.';
  const classified401 = classifyDriveError(new ApiRequestError(raw401, 401, 'TOKEN_EXPIRED'), false);
  assert.equal(
    buildPersistedDriveErrorSignature({ lastError: classified401.message, lastSyncedAt }),
    buildPersistedDriveErrorSignature({ lastError: raw401, lastSyncedAt }),
  );

  // 3. A genuinely different error message still resurfaces after Dismiss
  const differentErrorSession = makeSession(
    {},
    { lastStatus: 'error', lastError: 'Snapshot checksumSha256 mismatch', lastSyncedAt },
  );
  const resurfaced = resolvePersistedDriveError(differentErrorSession, dismissedSignature);
  assert.ok(resurfaced);
  assert.equal(resurfaced.isSnapshotCorrupt, true);
  assert.equal(resurfaced.canOverwriteRemote, true);
});

test('P2-2: shouldResumeAutoSync unlatches pausedOnConflict on idle/lastError:null (DELETE remote / clearError), synced, sign-out, and clean disable', async () => {
  // Pure predicate checks
  assert.equal(shouldResumeAutoSync(null), false);
  assert.equal(
    shouldResumeAutoSync(makeSession({ authenticated: false, user: null }, { enabled: false, lastStatus: 'error', lastError: 'SNAPSHOT_CORRUPT' })),
    true,
  );
  assert.equal(
    shouldResumeAutoSync(makeSession({}, { enabled: true, lastStatus: 'synced', lastError: null })),
    true,
  );
  assert.equal(
    shouldResumeAutoSync(makeSession({}, { enabled: true, lastStatus: 'idle', lastError: null })),
    true,
  );
  assert.equal(
    shouldResumeAutoSync(makeSession({}, { enabled: false, lastStatus: 'idle', lastError: null })),
    true,
  );
  assert.equal(
    shouldResumeAutoSync(makeSession({}, { enabled: true, lastStatus: 'error', lastError: 'SNAPSHOT_CORRUPT' })),
    false,
  );
  assert.equal(
    shouldResumeAutoSync(makeSession({}, { enabled: true, lastStatus: 'idle', lastError: 'Stale error' })),
    false,
  );
  assert.equal(
    shouldResumeAutoSync(makeSession({}, { enabled: true, lastStatus: 'syncing', lastError: null })),
    false,
  );

  // Integration with createDebouncedAutoSync: 409 latches pause -> DELETE remote / clearError returns idle+null -> resume() unlatches
  const clock = createManualClock();
  let session: AuthSessionWire | null = makeSession({}, { syncDebounceMs: 100 });
  let shouldFail409 = true;
  let syncCalls = 0;

  const controller = createDebouncedAutoSync({
    getSession: () => session,
    syncFn: async (): Promise<DriveSyncResponse> => {
      syncCalls += 1;
      if (shouldFail409) {
        throw new ApiRequestError(
          'Remote snapshot failed integrity constraints and was rolled back without modifying local data.',
          409,
          'SNAPSHOT_CORRUPT',
        );
      }
      return {
        ok: true,
        syncedAt: '2026-12-10T13:00:00.000Z',
        summary: { attempts: 2, completedExercises: 1, knowledgeRead: 3 },
        clientLocalStorage: { theme: 'dark' },
      };
    },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  // Trigger 409 conflict -> latches pausedOnConflict
  controller.schedule();
  await clock.flushAll();
  assert.equal(syncCalls, 1);
  assert.equal(controller.isPausedOnConflict(), true);

  // Simulate DELETE /api/sync/drive/remote or PATCH /api/sync/drive/settings { clearError: true }
  shouldFail409 = false;
  session = makeSession({}, { enabled: true, lastStatus: 'idle', lastError: null, syncDebounceMs: 100 });
  assert.equal(shouldResumeAutoSync(session), true);
  if (shouldResumeAutoSync(session)) {
    controller.resume();
  }
  assert.equal(controller.isPausedOnConflict(), false);

  // Subsequent progress change schedules and completes auto-sync cleanly
  controller.schedule();
  assert.equal(controller.isPending(), true);
  await clock.flushAll();
  assert.equal(syncCalls, 2);
  assert.equal(controller.isPausedOnConflict(), false);
});
