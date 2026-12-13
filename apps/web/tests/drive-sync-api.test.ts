import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ApiRequestError,
  buildGoogleAuthStartUrl,
  deleteDriveRemoteBackup,
  getAuthSession,
  getDriveSyncPreview,
  initDriveSync,
  logoutAuth,
  runDriveSync,
  startGoogleAuth,
  updateDriveSyncSettings,
} from '../src/lib/api.ts';
import { classifyDriveError } from '../src/lib/driveSync.ts';

type FetchArgs = [string, RequestInit | undefined];

function stubFetch(response: Response): { calls: FetchArgs[]; restore: () => void } {
  const original = globalThis.fetch;
  const calls: FetchArgs[] = [];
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

test('buildGoogleAuthStartUrl builds canonical relative auth redirect URLs and sanitizes returnTo', () => {
  assert.equal(
    buildGoogleAuthStartUrl('profile', '/#settings'),
    '/api/auth/google/start?scope=profile&returnTo=%2F%23settings',
  );
  assert.equal(
    buildGoogleAuthStartUrl('drive', '/?tab=1#settings'),
    '/api/auth/google/start?scope=drive&returnTo=%2F%3Ftab%3D1%23settings',
  );
  // External or protocol-relative returnTo values fall back safely to /#settings
  assert.equal(
    buildGoogleAuthStartUrl('profile', 'https://evil.example/steal'),
    '/api/auth/google/start?scope=profile&returnTo=%2F%23settings',
  );
  assert.equal(
    buildGoogleAuthStartUrl('drive', '//evil.example/steal'),
    '/api/auth/google/start?scope=drive&returnTo=%2F%23settings',
  );
});

test('startGoogleAuth performs full-page navigation via window.location.assign', () => {
  const assigned: string[] = [];
  const originalWindow = globalThis.window;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: {
        assign(url: string) {
          assigned.push(url);
        },
      },
    },
  });
  try {
    startGoogleAuth('drive', '/#settings');
    assert.deepEqual(assigned, ['/api/auth/google/start?scope=drive&returnTo=%2F%23settings']);
  } finally {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: originalWindow });
  }
});

test('getAuthSession calls GET /api/auth/session with credentials: include', async () => {
  const payload = {
    configured: true,
    authenticated: true,
    user: { id: 'u1', email: 'dev@example.com', name: 'Dev', pictureUrl: null },
    drive: {
      scopeGranted: true,
      enabled: true,
      autoSync: true,
      lastSyncedAt: '2026-12-10T10:00:00.000Z',
      lastStatus: 'synced' as const,
      lastError: null,
      syncDebounceMs: 5000,
    },
  };
  const stub = stubFetch(jsonResponse(payload));
  try {
    const res = await getAuthSession();
    assert.deepEqual(res, payload);
    assert.equal(stub.calls[0]![0], '/api/auth/session');
    assert.equal(stub.calls[0]![1]?.credentials, 'include');
  } finally {
    stub.restore();
  }
});

test('logoutAuth posts to /api/auth/logout with credentials: include', async () => {
  const stub = stubFetch(jsonResponse({ ok: true }));
  try {
    const res = await logoutAuth();
    assert.deepEqual(res, { ok: true });
    assert.equal(stub.calls[0]![0], '/api/auth/logout');
    assert.equal(stub.calls[0]![1]?.method, 'POST');
    assert.equal(stub.calls[0]![1]?.credentials, 'include');
  } finally {
    stub.restore();
  }
});

test('getDriveSyncPreview, initDriveSync, runDriveSync, updateDriveSyncSettings, and deleteDriveRemoteBackup match API contract', async () => {
  const previewStub = stubFetch(
    jsonResponse({
      hasLocalData: true,
      hasRemoteData: true,
      conflict: true,
      recommendedStrategy: 'merge',
      localSummary: { attempts: 3, completedExercises: 2, knowledgeRead: 5, hasProfile: true, lastUpdatedAt: '2026-12-10T09:00:00.000Z' },
      remoteSummary: { driveFileId: 'f1', attempts: 4, completedExercises: 3, knowledgeRead: 6, hasProfile: true, exportedAt: '2026-12-10T08:00:00.000Z' },
    }),
  );
  try {
    const preview = await getDriveSyncPreview();
    assert.equal(preview.conflict, true);
    assert.equal(previewStub.calls[0]![0], '/api/sync/drive/preview');
    assert.equal(previewStub.calls[0]![1]?.credentials, 'include');
  } finally {
    previewStub.restore();
  }

  const initStub = stubFetch(
    jsonResponse({
      ok: true,
      strategyApplied: 'merge',
      driveFileId: 'f1',
      syncedAt: '2026-12-10T10:00:00.000Z',
      summary: { attempts: 5, completedExercises: 4, knowledgeRead: 8 },
      clientLocalStorage: { theme: 'light' },
    }),
  );
  try {
    const body = {
      strategy: 'merge' as const,
      clientLocalStorage: { theme: 'dark' as const, updatedAt: '2026-12-10T09:00:00.000Z' },
    };
    const res = await initDriveSync(body);
    assert.equal(res.clientLocalStorage.theme, 'light');
    assert.equal(initStub.calls[0]![0], '/api/sync/drive/init');
    assert.equal(initStub.calls[0]![1]?.method, 'POST');
    assert.equal(initStub.calls[0]![1]?.credentials, 'include');
    assert.equal(initStub.calls[0]![1]?.body, JSON.stringify(body));
  } finally {
    initStub.restore();
  }

  const syncStub = stubFetch(
    jsonResponse({
      ok: true,
      syncedAt: '2026-12-10T10:05:00.000Z',
      summary: { attempts: 5, completedExercises: 4, knowledgeRead: 8 },
      clientLocalStorage: { theme: 'dark' },
    }),
  );
  try {
    const body = {
      direction: 'merge' as const,
      clientLocalStorage: { theme: 'dark' as const, updatedAt: '2026-12-10T10:00:00.000Z' },
    };
    const res = await runDriveSync(body);
    assert.equal(res.ok, true);
    assert.equal(syncStub.calls[0]![0], '/api/sync/drive/sync');
    assert.equal(syncStub.calls[0]![1]?.method, 'POST');
    assert.equal(syncStub.calls[0]![1]?.credentials, 'include');
    assert.equal(syncStub.calls[0]![1]?.body, JSON.stringify(body));
  } finally {
    syncStub.restore();
  }

  const settingsStub = stubFetch(
    jsonResponse({
      ok: true,
      drive: {
        scopeGranted: true,
        enabled: true,
        autoSync: false,
        lastSyncedAt: '2026-12-10T10:05:00.000Z',
        lastStatus: 'synced',
        lastError: null,
      },
    }),
  );
  try {
    const res = await updateDriveSyncSettings({ autoSync: false });
    assert.equal(res.drive.autoSync, false);
    assert.equal(settingsStub.calls[0]![0], '/api/sync/drive/settings');
    assert.equal(settingsStub.calls[0]![1]?.method, 'PATCH');
    assert.equal(settingsStub.calls[0]![1]?.credentials, 'include');
    assert.equal(settingsStub.calls[0]![1]?.body, JSON.stringify({ autoSync: false }));
  } finally {
    settingsStub.restore();
  }

  const deleteStub = stubFetch(jsonResponse({ ok: true, deleted: true }));
  try {
    const res = await deleteDriveRemoteBackup();
    assert.deepEqual(res, { ok: true, deleted: true });
    assert.equal(deleteStub.calls[0]![0], '/api/sync/drive/remote');
    assert.equal(deleteStub.calls[0]![1]?.method, 'DELETE');
    assert.equal(deleteStub.calls[0]![1]?.credentials, 'include');
  } finally {
    deleteStub.restore();
  }
});

test('non-JSON 502 responses raise ApiRequestError instead of JSON SyntaxError', async () => {
  const stub = stubFetch(new Response('<html>Bad Gateway</html>', { status: 502, statusText: 'Bad Gateway' }));
  try {
    await assert.rejects(runDriveSync({
      direction: 'merge',
      clientLocalStorage: { theme: 'dark', updatedAt: new Date(0).toISOString() },
    }), (err: unknown) => {
      assert.ok(err instanceof ApiRequestError);
      assert.equal(err.status, 502);
      assert.equal(err.code, undefined);
      assert.match(err.message, /502 Bad Gateway/);
      return true;
    });
  } finally {
    stub.restore();
  }
});

test('error responses prefer payload.message over machine payload.error while preserving error code for DRIVE_SCOPE_REQUIRED detection', async () => {
  const scopeStub = stubFetch(
    jsonResponse(
      {
        error: 'DRIVE_SCOPE_REQUIRED',
        message: 'Google Drive appDataFolder permission is required.',
      },
      403,
    ),
  );
  try {
    let caught: unknown = null;
    try {
      await getDriveSyncPreview();
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof ApiRequestError);
    assert.equal(caught.status, 403);
    assert.equal(caught.code, 'DRIVE_SCOPE_REQUIRED');
    assert.equal(caught.message, 'Google Drive appDataFolder permission is required.');

    const classified = classifyDriveError(caught, false);
    assert.equal(classified.needsReconnect, true);
    assert.equal(classified.canRetry, false);
    assert.match(classified.message, /Google Drive appDataFolder permission is required\./);
  } finally {
    scopeStub.restore();
  }

  // Empty/whitespace message falls back to payload.error
  const fallbackErrStub = stubFetch(
    jsonResponse({ error: 'SNAPSHOT_CORRUPT', message: '   ' }, 409),
  );
  try {
    await assert.rejects(getDriveSyncPreview(), (err: unknown) => {
      assert.ok(err instanceof ApiRequestError);
      assert.equal(err.status, 409);
      assert.equal(err.code, 'SNAPSHOT_CORRUPT');
      assert.equal(err.message, 'SNAPSHOT_CORRUPT');
      return true;
    });
  } finally {
    fallbackErrStub.restore();
  }

  // CSRF_FORBIDDEN preserves message and code without triggering Reconnect Google Drive
  const csrfStub = stubFetch(
    jsonResponse(
      {
        error: 'CSRF_FORBIDDEN',
        message: 'Missing or disallowed Origin/Referer header.',
      },
      403,
    ),
  );
  try {
    let caught: unknown = null;
    try {
      await runDriveSync({
        direction: 'merge',
        clientLocalStorage: { theme: 'dark', updatedAt: new Date(0).toISOString() },
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof ApiRequestError);
    assert.equal(caught.code, 'CSRF_FORBIDDEN');
    assert.equal(caught.message, 'Missing or disallowed Origin/Referer header.');
    const classified = classifyDriveError(caught, false);
    assert.equal(classified.needsReconnect, false);
    assert.equal(classified.canRetry, true);
  } finally {
    csrfStub.restore();
  }
});
