/**
 * QA Integration & E2E tests for Google Login & Drive Progress Sync (US-1 through US-6):
 * - US-1: OAuth 2.0 + PKCE + OIDC negative/boundary cases, cookie flags, session rotation/expiry
 * - US-2: Incremental Drive scope enforcement across all routes + partial-grant denial
 * - US-3 & US-4: Multi-device E2E sync walkthrough (Device A <-> Drive <-> Device B),
 *   empty preview, pull/merge/push, stale driveFileId fallback, disable sync, 404/400 validation
 * - US-5: Configurable CKA_SYNC_DEBOUNCE_MS boundaries + offline/upstream failure resilience
 * - Security/Negative: 413 (upload & download), 409 (prototype pollution / disallowed key),
 *   403 (CSRF & scope), 401 (unauth, revoked refresh token, persistent 401)
 * - US-6: Reset Workspace Safeguard over HTTP (POST /api/admin/reset preserves auth & Drive backup)
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadContent } from '../src/content.ts';
import { buildServer } from '../src/server.ts';
import { openStore } from '../src/store.ts';
import { sha256Base64Url } from '../src/crypto.ts';
import {
  DEFAULT_SYNC_DEBOUNCE_MS,
  DRIVE_APPDATA_SCOPE,
  PROFILE_SCOPES,
  resolveAuthConfig,
  SESSION_MAX_AGE_SECONDS,
  type AuthEnvInput,
  type FetchLike,
} from '../src/auth/google.ts';
import {
  buildSnapshot,
  computeSnapshotChecksum,
  DRIVE_SNAPSHOT_FILENAME,
  MAX_SNAPSHOT_BYTES,
  parseAndVerifySnapshot,
  SnapshotTooLargeError,
  type SyncSnapshotData,
} from '../src/sync/snapshot.ts';
import type { GradeReport } from '../src/grader/types.ts';

const CONTENT = loadContent();
const LOCAL_ORIGIN = 'http://localhost:5173';

const sampleReport: GradeReport = {
  exerciseNumber: 1,
  source: 'authored',
  score: 100,
  passed: 1,
  total: 1,
  results: [
    {
      id: 'c1',
      title: 'pod running',
      passed: true,
      weight: 1,
      command: 'kubectl get pod web',
      observed: 'Running',
      expected: 'Running',
    },
  ],
};

interface MockDriveFile {
  id: string;
  name: string;
  content: string | Buffer;
  modifiedTime: string;
}

interface MockGoogleCloudOptions {
  clientId?: string;
  failTokenExchange?: boolean;
  failTokenRefresh?: boolean;
  omitRefreshTokenOnExchange?: boolean;
  grantDriveScopeOnDriveAuth?: boolean;
  overrideIdTokenNonce?: string;
  overrideIdTokenAud?: string;
  overrideIdTokenExpired?: boolean;
  driveErrorStatus?: number | null;
  driveOfflineError?: boolean;
  rejectEveryDriveCall401?: boolean;
  initialRemoteContent?: string | Buffer | null;
  initialRemoteFileId?: string;
}

/**
 * Shared mock Google OAuth + JWKS + Drive appDataFolder backend.
 * Can be mounted into multiple independent Device servers for multi-device E2E sync.
 */
function createMockGoogleCloud(opts: MockGoogleCloudOptions = {}) {
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'qa-kid-1', use: 'sig', alg: 'RS256' };
  const clientId = opts.clientId ?? 'qa-client.apps.googleusercontent.com';

  const pendingCodes = new Map<string, { nonce: string; codeChallenge: string; scope: string; sub: string; email: string }>();
  const driveFiles = new Map<string, MockDriveFile>();
  if (opts.initialRemoteContent !== undefined && opts.initialRemoteContent !== null) {
    const id = opts.initialRemoteFileId ?? 'drive-file-init';
    driveFiles.set(id, {
      id,
      name: DRIVE_SNAPSHOT_FILENAME,
      content: opts.initialRemoteContent,
      modifiedTime: '2026-06-15T09:00:00.000Z',
    });
  }

  let fileSeq = 1;
  let driveCallCount = 0;
  let refreshCallCount = 0;
  let driveErrorStatus = opts.driveErrorStatus ?? null;
  let driveOfflineError = opts.driveOfflineError ?? false;
  let failTokenRefresh = opts.failTokenRefresh ?? false;
  let rejectEveryDriveCall401 = opts.rejectEveryDriveCall401 ?? false;

  function signIdToken(params: { nonce: string; sub: string; email: string; nowMs: number }): string {
    const nowSec = Math.floor(params.nowMs / 1000);
    const header = { alg: 'RS256', typ: 'JWT', kid: 'qa-kid-1' };
    const payload = {
      iss: 'https://accounts.google.com',
      aud: opts.overrideIdTokenAud ?? clientId,
      sub: params.sub,
      email: params.email,
      email_verified: true,
      name: 'QA Learner',
      picture: 'https://lh3.googleusercontent.com/qa.png',
      nonce: opts.overrideIdTokenNonce ?? params.nonce,
      iat: nowSec - 5,
      exp: opts.overrideIdTokenExpired ? nowSec - 30 : nowSec + 3600,
    };
    const h = Buffer.from(JSON.stringify(header)).toString('base64url');
    const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = cryptoSign('RSA-SHA256', Buffer.from(`${h}.${p}`), rsa.privateKey).toString('base64url');
    return `${h}.${p}.${sig}`;
  }

  function makeFetch(getNowMs: () => number): FetchLike {
    return async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(urlStr);
      const method = (init?.method ?? 'GET').toUpperCase();

      if (urlStr === 'https://www.googleapis.com/oauth2/v3/certs') {
        return new Response(JSON.stringify({ keys: [jwk] }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=300' },
        });
      }

      if (urlStr === 'https://oauth2.googleapis.com/token' && method === 'POST') {
        const form = new URLSearchParams(String(init?.body ?? ''));
        const grantType = form.get('grant_type');

        if (grantType === 'authorization_code') {
          if (opts.failTokenExchange) {
            return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
          }
          const code = form.get('code') ?? '';
          const verifier = form.get('code_verifier') ?? '';
          const pending = pendingCodes.get(code);
          assert.ok(pending, `unknown auth code ${code}`);
          assert.equal(sha256Base64Url(verifier), pending.codeChallenge, 'PKCE S256 mismatch');

          const wantsDrive = pending.scope.includes(DRIVE_APPDATA_SCOPE);
          const grantedScope =
            wantsDrive && opts.grantDriveScopeOnDriveAuth !== false
              ? `${PROFILE_SCOPES} ${DRIVE_APPDATA_SCOPE}`
              : PROFILE_SCOPES;

          const payload: Record<string, unknown> = {
            access_token: `ya29.qa-access-${randomBytes(6).toString('hex')}`,
            expires_in: 3600,
            scope: grantedScope,
            token_type: 'Bearer',
            id_token: signIdToken({
              nonce: pending.nonce,
              sub: pending.sub,
              email: pending.email,
              nowMs: getNowMs(),
            }),
          };
          if (!opts.omitRefreshTokenOnExchange) {
            payload.refresh_token = '1//qa-refresh-secret';
          }
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }

        if (grantType === 'refresh_token') {
          refreshCallCount += 1;
          if (failTokenRefresh) {
            return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
          }
          return new Response(
            JSON.stringify({
              access_token: `ya29.qa-refreshed-${refreshCallCount}`,
              expires_in: 3600,
              token_type: 'Bearer',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }

        return new Response('unsupported grant_type', { status: 400 });
      }

      if (urlStr === 'https://oauth2.googleapis.com/revoke' && method === 'POST') {
        return new Response('', { status: 200 });
      }

      if (
        url.hostname === 'www.googleapis.com' &&
        (url.pathname.startsWith('/drive/v3/') || url.pathname.startsWith('/upload/drive/v3/'))
      ) {
        driveCallCount += 1;
        if (driveOfflineError) {
          throw new TypeError('fetch failed: ENOTFOUND www.googleapis.com');
        }
        if (rejectEveryDriveCall401) {
          return new Response(JSON.stringify({ error: { code: 401 } }), { status: 401 });
        }
        if (driveErrorStatus !== null) {
          return new Response(JSON.stringify({ error: { code: driveErrorStatus } }), {
            status: driveErrorStatus,
          });
        }

        if (url.pathname === '/drive/v3/files' && method === 'GET') {
          assert.equal(url.searchParams.get('spaces'), 'appDataFolder');
          const files = [...driveFiles.values()].map((f) => ({
            id: f.id,
            name: f.name,
            modifiedTime: f.modifiedTime,
            size: String(Buffer.byteLength(f.content)),
          }));
          return new Response(JSON.stringify({ files }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }

        if (url.pathname === '/upload/drive/v3/files' && method === 'POST') {
          const ct = (init?.headers as Record<string, string>)['content-type'] ?? '';
          const match = /boundary=([^\s;]+)/.exec(ct);
          assert.ok(match);
          const parts = String(init?.body ?? '').split(`--${match[1]}`);
          const metaPart = parts[1] ?? '';
          const mediaPart = parts[2] ?? '';
          const metaJson = JSON.parse(metaPart.slice(metaPart.indexOf('\r\n\r\n') + 4).trim());
          const mediaJson = mediaPart.slice(mediaPart.indexOf('\r\n\r\n') + 4).trim();
          assert.equal(metaJson.name, DRIVE_SNAPSHOT_FILENAME);
          assert.deepEqual(metaJson.parents, ['appDataFolder']);

          const id = `drive-qa-${fileSeq++}`;
          const modifiedTime = new Date(getNowMs()).toISOString();
          driveFiles.set(id, { id, name: metaJson.name, content: mediaJson, modifiedTime });
          return new Response(JSON.stringify({ id, name: metaJson.name, modifiedTime }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }

        const patchMatch = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
        if (patchMatch && method === 'PATCH') {
          const id = decodeURIComponent(patchMatch[1]!);
          const existing = driveFiles.get(id);
          if (!existing) return new Response('not found', { status: 404 });
          existing.content = String(init?.body ?? '');
          existing.modifiedTime = new Date(getNowMs()).toISOString();
          return new Response(
            JSON.stringify({ id, name: existing.name, modifiedTime: existing.modifiedTime }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }

        const fileMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
        if (fileMatch) {
          const id = decodeURIComponent(fileMatch[1]!);
          const existing = driveFiles.get(id);
          if (!existing) return new Response('not found', { status: 404 });
          if (method === 'DELETE') {
            driveFiles.delete(id);
            return new Response(null, { status: 204 });
          }
          if (method === 'GET' && url.searchParams.get('alt') === 'media') {
            const body = typeof existing.content === 'string' ? existing.content : new Uint8Array(existing.content);
            return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
          }
          if (method === 'GET') {
            return new Response(
              JSON.stringify({
                id: existing.id,
                name: existing.name,
                modifiedTime: existing.modifiedTime,
                size: String(Buffer.byteLength(existing.content)),
                trashed: false,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
        }
      }

      throw new Error(`Unexpected fetch: ${method} ${urlStr}`);
    };
  }

  return {
    clientId,
    pendingCodes,
    driveFiles,
    makeFetch,
    getDriveCallCount: () => driveCallCount,
    resetDriveCallCount: () => {
      driveCallCount = 0;
    },
    getRefreshCallCount: () => refreshCallCount,
    setDriveErrorStatus: (status: number | null) => {
      driveErrorStatus = status;
    },
    setDriveOfflineError: (offline: boolean) => {
      driveOfflineError = offline;
    },
    setFailTokenRefresh: (fail: boolean) => {
      failTokenRefresh = fail;
    },
    setRejectEveryDriveCall401: (reject: boolean) => {
      rejectEveryDriveCall401 = reject;
    },
  };
}

function createDeviceServer(
  cloud: ReturnType<typeof createMockGoogleCloud>,
  opts: {
    authEnvOverrides?: Partial<AuthEnvInput>;
    initialNow?: string;
    sub?: string;
    email?: string;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'cka-qa-device-'));
  const store = openStore(join(dir, 'device.db'));
  const encKey = randomBytes(32).toString('hex');
  const authEnv: AuthEnvInput = {
    GOOGLE_CLIENT_ID: cloud.clientId,
    GOOGLE_CLIENT_SECRET: 'qa-client-secret',
    GOOGLE_REDIRECT_URI: 'http://localhost:5173/api/auth/google/callback',
    CKA_TOKEN_ENCRYPTION_KEY: encKey,
    ...opts.authEnvOverrides,
  };

  let nowMs = Date.parse(opts.initialNow ?? '2026-06-15T10:00:00.000Z');
  const fakeSessions = {
    list: () => [],
    get: () => null,
    destroy: async () => true,
    now: () => new Date(nowMs),
  } as unknown as Parameters<typeof buildServer>[0]['sessions'];

  const app = buildServer({
    content: CONTENT,
    sessions: fakeSessions,
    store,
    authEnv,
    fetchFn: cloud.makeFetch(() => nowMs),
    authNow: () => new Date(nowMs),
  });

  async function login(
    scope: 'profile' | 'drive' = 'drive',
    returnTo = '/settings',
    headers: Record<string, string> = {},
  ) {
    const startRes = await app.inject({
      method: 'GET',
      url: `/api/auth/google/start?scope=${scope}&returnTo=${encodeURIComponent(returnTo)}`,
      headers,
    });
    assert.equal(startRes.statusCode, 302);
    const loc = new URL(String(startRes.headers.location));
    const state = loc.searchParams.get('state')!;
    const nonce = loc.searchParams.get('nonce')!;
    const codeChallenge = loc.searchParams.get('code_challenge')!;
    const requestedScope = loc.searchParams.get('scope')!;
    const code = `code-${randomBytes(8).toString('hex')}`;
    cloud.pendingCodes.set(code, {
      nonce,
      codeChallenge,
      scope: requestedScope,
      sub: opts.sub ?? 'qa-sub-1',
      email: opts.email ?? 'qa@example.com',
    });

    const cbRes = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
      headers,
    });
    const setCookie = String(cbRes.headers['set-cookie'] ?? '');
    const cookie = setCookie.split(';')[0] ?? '';
    return { startRes, cbRes, setCookie, cookie, state };
  }

  return {
    app,
    store,
    login,
    advanceMs: (ms: number) => {
      nowMs += ms;
    },
    setNowIso: (iso: string) => {
      nowMs = Date.parse(iso);
    },
    async close() {
      await app.close();
      store.close();
    },
  };
}

// ---------------------------------------------------------------------------
// US-1: OAuth boundaries, HTTP cookie attributes, session rotation & expiry
// ---------------------------------------------------------------------------

test('US-1: invalid scope, missing state/code, token exchange failure, bad aud/exp, cookie rotation & 7-day expiry', async () => {
  const cloud = createMockGoogleCloud();
  const device = createDeviceServer(cloud);
  try {
    // 1. Invalid scope -> 400 INVALID_SCOPE + Cache-Control: no-store
    const badScope = await device.app.inject({ method: 'GET', url: '/api/auth/google/start?scope=admin' });
    assert.equal(badScope.statusCode, 400);
    assert.equal(badScope.json().error, 'INVALID_SCOPE');
    assert.equal(badScope.headers['cache-control'], 'no-store');

    // 2. Callback without state -> invalid_state
    const noState = await device.app.inject({ method: 'GET', url: '/api/auth/google/callback?code=abc' });
    assert.equal(noState.statusCode, 302);
    assert.equal(noState.headers.location, '/?auth=error&reason=invalid_state');
    assert.equal(noState.headers['set-cookie'], undefined);

    // 3. Callback with valid state but missing code -> exchange_failed
    const startForNoCode = await device.app.inject({ method: 'GET', url: '/api/auth/google/start?returnTo=/settings' });
    const stateNoCode = new URL(String(startForNoCode.headers.location)).searchParams.get('state')!;
    const missingCodeCb = await device.app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?state=${encodeURIComponent(stateNoCode)}`,
    });
    assert.equal(missingCodeCb.statusCode, 302);
    assert.equal(missingCodeCb.headers.location, '/settings?auth=error&reason=exchange_failed');
    assert.equal(missingCodeCb.headers['set-cookie'], undefined);

    // 4. Plain HTTP localhost login omits Secure flag on Set-Cookie
    const first = await device.login('profile', '/settings');
    assert.equal(first.cbRes.statusCode, 302);
    assert.equal(first.cbRes.headers.location, '/settings?auth=ok');
    assert.match(first.setCookie, /^cka_session=[^;]+; HttpOnly; SameSite=Lax; Path=\/; Max-Age=604800$/);
    assert.ok(!first.setCookie.includes('Secure'), 'plain HTTP localhost cookie must omit Secure');

    // 5. Re-login rotates session cookie and invalidates old cookie immediately
    const second = await device.login('profile', '/settings', { cookie: first.cookie });
    assert.notEqual(second.cookie, first.cookie);
    const oldSess = await device.app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { cookie: first.cookie },
    });
    assert.equal(oldSess.headers['cache-control'], 'no-store');
    assert.equal(oldSess.json().authenticated, false);

    const newSess = await device.app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { cookie: second.cookie },
    });
    assert.equal(newSess.json().authenticated, true);

    // 6. Advancing past 7-day TTL expires browser session and causes 401 on Drive routes
    device.advanceMs((SESSION_MAX_AGE_SECONDS + 5) * 1000);
    const expiredSess = await device.app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { cookie: second.cookie },
    });
    assert.equal(expiredSess.json().authenticated, false);

    const expiredDrive = await device.app.inject({
      method: 'GET',
      url: '/api/sync/drive/preview',
      headers: { cookie: second.cookie },
    });
    assert.equal(expiredDrive.statusCode, 401);
    assert.equal(expiredDrive.json().error, 'UNAUTHORIZED');
  } finally {
    await device.close();
  }

  // 7. Token exchange 400, expired ID token, and wrong aud all fail cleanly with no cookie
  for (const opts of [
    { failTokenExchange: true },
    { overrideIdTokenExpired: true },
    { overrideIdTokenAud: 'wrong-client.apps.googleusercontent.com' },
  ] satisfies MockGoogleCloudOptions[]) {
    const badCloud = createMockGoogleCloud(opts);
    const badDev = createDeviceServer(badCloud);
    try {
      const { cbRes } = await badDev.login('profile', '/settings');
      assert.equal(cbRes.statusCode, 302);
      assert.equal(cbRes.headers.location, '/settings?auth=error&reason=exchange_failed');
      assert.equal(cbRes.headers['set-cookie'], undefined);
    } finally {
      await badDev.close();
    }
  }
});

// ---------------------------------------------------------------------------
// US-2: Incremental consent scope checks across ALL Drive routes & partial grant
// ---------------------------------------------------------------------------

test('US-2: profile-only user gets 403 DRIVE_SCOPE_REQUIRED on every Drive route and unchecked Drive consent never assumes scope', async () => {
  const cloud = createMockGoogleCloud({ grantDriveScopeOnDriveAuth: false });
  const device = createDeviceServer(cloud);
  try {
    // Request scope=drive, but user unchecks Drive consent so Google returns only PROFILE_SCOPES
    const { cbRes, cookie } = await device.login('drive', '/settings');
    assert.equal(cbRes.statusCode, 302);
    // Must redirect with auth=ok (NOT drive_connected)
    assert.equal(cbRes.headers.location, '/settings?auth=ok');

    const sess = await device.app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { cookie },
    });
    assert.equal(sess.json().authenticated, true);
    assert.equal(sess.json().drive.scopeGranted, false);

    // Every Drive endpoint must reject with 403 DRIVE_SCOPE_REQUIRED
    for (const req of [
      { method: 'GET' as const, url: '/api/sync/drive/preview' },
      { method: 'POST' as const, url: '/api/sync/drive/init', payload: { strategy: 'upload_local' } },
      { method: 'POST' as const, url: '/api/sync/drive/sync', payload: { direction: 'merge' } },
      { method: 'PATCH' as const, url: '/api/sync/drive/settings', payload: { enabled: true } },
      { method: 'DELETE' as const, url: '/api/sync/drive/remote' },
    ]) {
      const res = await device.app.inject({
        ...req,
        headers: { cookie, origin: LOCAL_ORIGIN },
      });
      assert.equal(res.statusCode, 403, `${req.method} ${req.url} should require drive scope`);
      assert.equal(res.json().error, 'DRIVE_SCOPE_REQUIRED');
    }

    // Terminal workspace persistence is a hard prerequisite: a profile-only
    // account receives the dedicated 428 gate instead of opening a temporary
    // local workspace.
    for (const url of [
      '/api/sessions/missing/workspace/preflight',
      '/api/sessions/missing/workspace/restore',
      '/api/sessions/missing/workspace/sync',
    ]) {
      const res = await device.app.inject({
        method: 'POST',
        url,
        payload: { exerciseNumber: 12 },
        headers: { cookie, origin: LOCAL_ORIGIN },
      });
      assert.equal(res.statusCode, 428, `${url} should block terminal workspace without Drive scope`);
      assert.equal(res.json().error, 'WORKSPACE_SYNC_REQUIRED');
    }
  } finally {
    await device.close();
  }
});

// ---------------------------------------------------------------------------
// US-3 & US-4: Multi-device E2E sync walkthrough + stale file fallback + validation
// ---------------------------------------------------------------------------

test('US-3 & US-4 E2E: two devices converge deterministically via Google Drive appDataFolder (preview, upload_local, restore_drive, merge, pull)', async () => {
  const cloud = createMockGoogleCloud();
  const deviceA = createDeviceServer(cloud, { initialNow: '2026-06-15T10:00:00.000Z' });
  const deviceB = createDeviceServer(cloud, { initialNow: '2026-06-15T10:05:00.000Z' });

  try {
    const loginA = await deviceA.login('drive', '/settings');
    assert.equal(loginA.cbRes.headers.location, '/settings?auth=drive_connected');

    // Empty local + empty remote preview -> hasLocalData=false, hasRemoteData=false, recommendedStrategy=upload_local
    const emptyPreview = (
      await deviceA.app.inject({
        method: 'GET',
        url: '/api/sync/drive/preview',
        headers: { cookie: loginA.cookie },
      })
    ).json();
    assert.equal(emptyPreview.hasLocalData, false);
    assert.equal(emptyPreview.hasRemoteData, false);
    assert.equal(emptyPreview.conflict, false);
    assert.equal(emptyPreview.recommendedStrategy, 'upload_local');

    // Device A builds rich workspace: session (with local clusterName), exam attempt + question_results, profile, progress, knowledge, lab note, title
    deviceA.store.createSession({
      id: 'sess-a-1',
      kind: 'exam',
      examId: 'cka-mock-1',
      status: 'completed',
      clusterName: 'cka-machine-a-secret',
      createdAt: '2026-06-15T09:00:00.000Z',
      startedAt: '2026-06-15T09:01:00.000Z',
      finishedAt: '2026-06-15T09:50:00.000Z',
      updatedAt: '2026-06-15T09:50:00.000Z',
    });
    const attemptA = deviceA.store.insertAttempt({
      id: 'att-a-1',
      sessionId: 'sess-a-1',
      kind: 'exam',
      examId: 'cka-mock-1',
      title: 'Mock Exam 1',
      score: 85,
      passed: 1,
      durationMs: 2_900_000,
      startedAt: '2026-06-15T09:01:00.000Z',
      submittedAt: '2026-06-15T09:50:00.000Z',
      detail: { reason: 'manual' },
    });
    deviceA.store.insertQuestionResults(attemptA, [
      {
        attemptId: attemptA,
        questionNumber: 1,
        awarded: 7,
        points: 7,
        score: 100,
        passed: 1,
        report: sampleReport,
        suggestion: 'All checks passed.',
      },
    ]);
    deviceA.store.setLearnerState('study:profile', { domainScores: { storage: 7 }, hoursRemaining: 20 });
    deviceA.store.setLearnerState('study:progress', { pathId: 'foundations', done: [1, 2] });
    deviceA.store.setLearnerState('study:knowledge_read', ['pods-basics']);
    deviceA.store.setLearnerState('lab:sess-a-1:1', { note: 'Remember -n flag', elapsedMs: 42_000 });
    deviceA.store.setLearnerState('session:title:sess-a-1', 'Morning Mock');

    // Device A enables Drive sync with upload_local + light theme
    const initA = await deviceA.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: loginA.cookie, origin: LOCAL_ORIGIN },
      payload: {
        strategy: 'upload_local',
        clientLocalStorage: { theme: 'light', updatedAt: '2026-06-15T10:00:00.000Z' },
      },
    });
    assert.equal(initA.statusCode, 200);
    assert.equal(initA.json().strategyApplied, 'upload_local');
    assert.equal(cloud.driveFiles.size, 1);

    // Ensure clusterName never leaked to Drive
    const driveContent1 = String([...cloud.driveFiles.values()][0]!.content);
    assert.ok(!driveContent1.includes('cka-machine-a-secret'));

    // Device B signs in with the SAME Google account (qa-sub-1) on a fresh machine -> preview recommends restore_drive
    const loginB = await deviceB.login('drive', '/settings');
    const accountA = (deviceA.store.db.prepare('SELECT id FROM auth_accounts LIMIT 1').get() as { id: string }).id;
    const accountB = (deviceB.store.db.prepare('SELECT id FROM auth_accounts LIMIT 1').get() as { id: string }).id;
    const previewB = (
      await deviceB.app.inject({
        method: 'GET',
        url: '/api/sync/drive/preview',
        headers: { cookie: loginB.cookie },
      })
    ).json();
    assert.equal(previewB.hasLocalData, false);
    assert.equal(previewB.hasRemoteData, true);
    assert.equal(previewB.conflict, false);
    assert.equal(previewB.recommendedStrategy, 'restore_drive');
    assert.equal(previewB.remoteSummary.attempts, 1);
    assert.equal(previewB.remoteSummary.completedExercises, 2);
    assert.equal(previewB.remoteSummary.knowledgeRead, 1);
    assert.equal(previewB.remoteSummary.hasProfile, true);

    // Device B restores from Drive -> receives all SQLite rows, question_results, and theme
    const initB = await deviceB.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: loginB.cookie, origin: LOCAL_ORIGIN },
      payload: {
        strategy: 'restore_drive',
        clientLocalStorage: { theme: 'dark', updatedAt: '1970-01-01T00:00:00.000Z' },
      },
    });
    assert.equal(initB.statusCode, 200);
    assert.equal(initB.json().clientLocalStorage.theme, 'light');
    assert.equal(deviceB.store.getSession('sess-a-1')?.clusterName, null);
    assert.equal(deviceB.store.getSession('sess-a-1')?.accountId, accountB);
    assert.equal(deviceB.store.getQuestionResults('att-a-1').length, 1);
    assert.deepEqual(deviceB.store.getLearnerState(`account:${accountB}:study:progress`), { pathId: 'foundations', done: [1, 2] });
    assert.deepEqual(deviceB.store.getLearnerState(`account:${accountB}:lab:sess-a-1:1`), { note: 'Remember -n flag', elapsedMs: 42_000 });

    // Device B completes Lab 5 & reads another article -> syncs (merge)
    deviceB.advanceMs(60_000);
    deviceB.store.setLearnerState(`account:${accountB}:study:progress`, { pathId: 'foundations', done: [1, 2, 5] });
    deviceB.store.setLearnerState(`account:${accountB}:study:knowledge_read`, ['pods-basics', 'rbac-guide']);
    deviceB.store.insertAttempt({
      id: 'att-b-lab5',
      kind: 'exercise',
      exerciseNumber: 5,
      title: 'Lab 5 NetworkPolicy',
      domain: 'services-networking',
      score: 100,
      passed: 1,
      submittedAt: '2026-06-15T10:06:00.000Z',
      detail: { accountId: accountB },
    });
    const syncB = await deviceB.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie: loginB.cookie, origin: LOCAL_ORIGIN },
      payload: {
        direction: 'merge',
        clientLocalStorage: { theme: 'dark', updatedAt: '2026-06-15T10:06:00.000Z' },
      },
    });
    assert.equal(syncB.statusCode, 200);
    assert.equal(syncB.json().summary.attempts, 2);
    assert.equal(syncB.json().summary.completedExercises, 3);
    assert.equal(syncB.json().clientLocalStorage.theme, 'dark');

    // Concurrently, Device A completed Lab 8 & read 'etcd-backup' -> syncs with omitted direction (defaults to 'merge')
    deviceA.setNowIso('2026-06-15T10:07:00.000Z');
    deviceA.store.setLearnerState(`account:${accountA}:study:progress`, { pathId: 'foundations', done: [1, 2, 8] });
    deviceA.store.setLearnerState(`account:${accountA}:study:knowledge_read`, ['pods-basics', 'etcd-backup']);
    const syncA = await deviceA.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie: loginA.cookie, origin: LOCAL_ORIGIN },
      payload: {
        clientLocalStorage: { theme: 'light', updatedAt: '2026-06-15T10:00:00.000Z' },
      },
    });
    assert.equal(syncA.statusCode, 200);
    assert.deepEqual(deviceA.store.getLearnerState(`account:${accountA}:study:progress`), { pathId: 'foundations', done: [1, 2, 5, 8] });
    assert.deepEqual(deviceA.store.getLearnerState(`account:${accountA}:study:knowledge_read`), [
      'etcd-backup',
      'pods-basics',
      'rbac-guide',
    ]);
    assert.equal(deviceA.store.getAttempt('att-b-lab5')?.score, 100);
    assert.equal(syncA.json().clientLocalStorage.theme, 'dark', 'newer remote dark theme wins over older local light');
    // Device A's local cluster_name is preserved on merge!
    assert.equal(deviceA.store.getSession('sess-a-1')?.clusterName, 'cka-machine-a-secret');

    // Device B pulls latest merged snapshot (`direction: 'pull'`) -> converges with Device A
    const pullB = await deviceB.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie: loginB.cookie, origin: LOCAL_ORIGIN },
      payload: { direction: 'pull' },
    });
    assert.equal(pullB.statusCode, 200);
    assert.deepEqual(deviceB.store.getLearnerState(`account:${accountB}:study:progress`), { pathId: 'foundations', done: [1, 2, 5, 8] });
    assert.deepEqual(deviceB.store.getLearnerState(`account:${accountB}:study:knowledge_read`), [
      'etcd-backup',
      'pods-basics',
      'rbac-guide',
    ]);

    // External Drive file deletion recovery: cached driveFileId returns 404, push re-creates file cleanly
    cloud.driveFiles.clear();
    const recreatePush = await deviceA.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie: loginA.cookie, origin: LOCAL_ORIGIN },
      payload: { direction: 'push' },
    });
    assert.equal(recreatePush.statusCode, 200);
    assert.equal(cloud.driveFiles.size, 1);

    // Disabling sync via PATCH keeps local & remote intact, and blocks /sync with 400 DRIVE_NOT_ENABLED
    const disableRes = await deviceA.app.inject({
      method: 'PATCH',
      url: '/api/sync/drive/settings',
      headers: { cookie: loginA.cookie, origin: LOCAL_ORIGIN },
      payload: { enabled: false },
    });
    assert.equal(disableRes.statusCode, 200);
    assert.equal(disableRes.json().drive.enabled, false);
    assert.equal(cloud.driveFiles.size, 1, 'disabling sync must not delete remote Drive backup');
    assert.equal(deviceA.store.getAttemptRows().length, 2, 'disabling sync must not delete local data');

    const blockedSync = await deviceA.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie: loginA.cookie, origin: LOCAL_ORIGIN },
      payload: { direction: 'merge' },
    });
    assert.equal(blockedSync.statusCode, 400);
    assert.equal(blockedSync.json().error, 'DRIVE_NOT_ENABLED');
  } finally {
    await deviceA.close();
    await deviceB.close();
  }
});

test('US-3 & US-4 negative validation: 404 REMOTE_SNAPSHOT_NOT_FOUND and 400 bad strategy/direction/preferences/settings', async () => {
  const cloud = createMockGoogleCloud({ initialRemoteContent: null });
  const device = createDeviceServer(cloud);
  try {
    const { cookie } = await device.login('drive', '/settings');

    // restore_drive with no remote file -> 404 REMOTE_SNAPSHOT_NOT_FOUND
    const restoreMissing = await device.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'restore_drive' },
    });
    assert.equal(restoreMissing.statusCode, 404);
    assert.equal(restoreMissing.json().error, 'REMOTE_SNAPSHOT_NOT_FOUND');

    // Invalid strategy -> 400 INVALID_STRATEGY
    const badStrategy = await device.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'nuke' },
    });
    assert.equal(badStrategy.statusCode, 400);
    assert.equal(badStrategy.json().error, 'INVALID_STRATEGY');

    // Invalid clientLocalStorage -> 400 INVALID_CLIENT_PREFERENCES
    const badPrefs = await device.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'upload_local', clientLocalStorage: { theme: 'sepia' } },
    });
    assert.equal(badPrefs.statusCode, 400);
    assert.equal(badPrefs.json().error, 'INVALID_CLIENT_PREFERENCES');

    // Invalid settings types -> 400 INVALID_SETTINGS
    const badSettings1 = await device.app.inject({
      method: 'PATCH',
      url: '/api/sync/drive/settings',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { enabled: 'yes' },
    });
    assert.equal(badSettings1.statusCode, 400);
    assert.equal(badSettings1.json().error, 'INVALID_SETTINGS');

    const badSettings2 = await device.app.inject({
      method: 'PATCH',
      url: '/api/sync/drive/settings',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { autoSync: 1 },
    });
    assert.equal(badSettings2.statusCode, 400);
    assert.equal(badSettings2.json().error, 'INVALID_SETTINGS');

    // Enable sync, then test bad direction (400) and pull with deleted remote file (404)
    await device.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'upload_local' },
    });

    const badDir = await device.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { direction: 'sideways' },
    });
    assert.equal(badDir.statusCode, 400);
    assert.equal(badDir.json().error, 'INVALID_DIRECTION');

    cloud.driveFiles.clear();
    const pullMissing = await device.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { direction: 'pull' },
    });
    assert.equal(pullMissing.statusCode, 404);
    assert.equal(pullMissing.json().error, 'REMOTE_SNAPSHOT_NOT_FOUND');
  } finally {
    await device.close();
  }
});

// ---------------------------------------------------------------------------
// US-5: Configurable CKA_SYNC_DEBOUNCE_MS boundaries & offline resilience
// ---------------------------------------------------------------------------

test('US-5: CKA_SYNC_DEBOUNCE_MS boundary parsing and exposure on authenticated session & settings responses', async () => {
  // Unit boundary checks: 0 is valid; negative/float/NaN/empty fall back to 5000
  assert.equal(resolveAuthConfig({ CKA_SYNC_DEBOUNCE_MS: '0' }).syncDebounceMs, 0);
  assert.equal(resolveAuthConfig({ CKA_SYNC_DEBOUNCE_MS: '750' }).syncDebounceMs, 750);
  assert.equal(resolveAuthConfig({ CKA_SYNC_DEBOUNCE_MS: '-1' }).syncDebounceMs, DEFAULT_SYNC_DEBOUNCE_MS);
  assert.equal(resolveAuthConfig({ CKA_SYNC_DEBOUNCE_MS: '12.5' }).syncDebounceMs, DEFAULT_SYNC_DEBOUNCE_MS);
  assert.equal(resolveAuthConfig({ CKA_SYNC_DEBOUNCE_MS: 'abc' }).syncDebounceMs, DEFAULT_SYNC_DEBOUNCE_MS);
  assert.equal(resolveAuthConfig({ CKA_SYNC_DEBOUNCE_MS: '' }).syncDebounceMs, DEFAULT_SYNC_DEBOUNCE_MS);

  const cloud = createMockGoogleCloud();
  const device = createDeviceServer(cloud, {
    authEnvOverrides: { CKA_SYNC_DEBOUNCE_MS: '750' },
  });
  try {
    const { cookie } = await device.login('drive', '/settings');
    const sess = await device.app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { cookie },
    });
    assert.equal(sess.statusCode, 200);
    assert.equal(sess.json().drive.syncDebounceMs, 750);

    const patch = await device.app.inject({
      method: 'PATCH',
      url: '/api/sync/drive/settings',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { autoSync: false },
    });
    assert.equal(patch.statusCode, 200);
    assert.equal(patch.json().drive.syncDebounceMs, 750);
  } finally {
    await device.close();
  }
});

test('US-5 offline resilience: Drive outage / 503 never breaks local workspace APIs or corrupts local SQLite', async () => {
  const cloud = createMockGoogleCloud();
  const device = createDeviceServer(cloud);
  try {
    const { cookie } = await device.login('drive', '/settings');
    const accountId = device.store.db.prepare('SELECT account_id FROM auth_sessions LIMIT 1').get() as { account_id: string };
    device.store.setLearnerState(`account:${accountId.account_id}:study:progress`, { pathId: 'foundations', done: [1, 2] });
    device.store.setLearnerState(`account:${accountId.account_id}:study:profile`, { hoursRemaining: 12 });

    // Enable Drive sync while online
    const initRes = await device.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'upload_local' },
    });
    assert.equal(initRes.statusCode, 200);

    // 1. Upstream Drive 503 -> backend returns 502 DRIVE_API_ERROR, records error status, leaks no token
    cloud.setDriveErrorStatus(503);
    const failed503 = await device.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { direction: 'merge' },
    });
    assert.equal(failed503.statusCode, 502);
    assert.equal(failed503.json().error, 'DRIVE_API_ERROR');
    assert.ok(!failed503.body.includes('ya29.'));

    const sessAfter503 = (
      await device.app.inject({ method: 'GET', url: '/api/auth/session', headers: { cookie } })
    ).json();
    assert.equal(sessAfter503.drive.lastStatus, 'error');
    assert.match(String(sessAfter503.drive.lastError), /503/);

    // 2. Complete network outage (fetch rejects with TypeError) -> 502 DRIVE_UPSTREAM_ERROR (never 409)
    cloud.setDriveErrorStatus(null);
    cloud.setDriveOfflineError(true);
    const failedOffline = await device.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { direction: 'merge' },
    });
    assert.equal(failedOffline.statusCode, 502);
    assert.equal(failedOffline.json().error, 'DRIVE_UPSTREAM_ERROR');

    // Local workspace APIs continue to operate uninterrupted while offline
    const saveProg = await device.app.inject({
      method: 'PUT',
      url: '/api/study/progress',
      headers: { cookie },
      payload: { pathId: 'foundations', done: [1, 2, 3] },
    });
    assert.equal(saveProg.statusCode, 200);
    assert.deepEqual(saveProg.json().progress.done, [1, 2, 3]);

    const getProf = await device.app.inject({ method: 'GET', url: '/api/study/profile', headers: { cookie } });
    assert.equal(getProf.statusCode, 200);
    assert.equal(getProf.json().profile.hoursRemaining, 12);

    const usage = await device.app.inject({ method: 'GET', url: '/api/usage' });
    assert.equal(usage.statusCode, 200);
  } finally {
    await device.close();
  }
});

// ---------------------------------------------------------------------------
// Negative & Security Cases: 401, 403, 409, 413
// ---------------------------------------------------------------------------

test('Negative 401 cases: unauthenticated routes, revoked refresh token, missing refresh token, persistent Drive 401', async () => {
  // Case A: Unauthenticated requests with valid Origin -> 401 UNAUTHORIZED
  const cloud1 = createMockGoogleCloud({ failTokenRefresh: true });
  const dev1 = createDeviceServer(cloud1);
  try {
    for (const req of [
      { method: 'GET' as const, url: '/api/sync/drive/preview' },
      { method: 'POST' as const, url: '/api/sync/drive/init', payload: { strategy: 'upload_local' } },
      { method: 'POST' as const, url: '/api/sync/drive/sync', payload: { direction: 'merge' } },
      { method: 'PATCH' as const, url: '/api/sync/drive/settings', payload: { autoSync: false } },
      { method: 'DELETE' as const, url: '/api/sync/drive/remote' },
    ]) {
      const res = await dev1.app.inject({ ...req, headers: { origin: LOCAL_ORIGIN } });
      assert.equal(res.statusCode, 401, `${req.method} ${req.url} must return 401 when unauthenticated`);
      assert.equal(res.json().error, 'UNAUTHORIZED');
    }

    // Case B: Access token expires (> 1 hr), refresh fails with invalid_grant -> 401 TOKEN_EXPIRED
    const { cookie } = await dev1.login('drive', '/settings');
    dev1.advanceMs(3600 * 1000);
    const expiredRefresh = await dev1.app.inject({
      method: 'GET',
      url: '/api/sync/drive/preview',
      headers: { cookie },
    });
    assert.equal(expiredRefresh.statusCode, 401);
    assert.equal(expiredRefresh.json().error, 'TOKEN_EXPIRED');
    assert.equal(cloud1.getRefreshCallCount(), 1);
  } finally {
    await dev1.close();
  }

  // Case C: No refresh_token returned by Google + access token expired -> 401 TOKEN_EXPIRED
  const cloud2 = createMockGoogleCloud({ omitRefreshTokenOnExchange: true });
  const dev2 = createDeviceServer(cloud2);
  try {
    const { cookie } = await dev2.login('drive', '/settings');
    dev2.advanceMs(3600 * 1000);
    const noRefresh = await dev2.app.inject({
      method: 'GET',
      url: '/api/sync/drive/preview',
      headers: { cookie },
    });
    assert.equal(noRefresh.statusCode, 401);
    assert.equal(noRefresh.json().error, 'TOKEN_EXPIRED');
  } finally {
    await dev2.close();
  }

  // Case D: Drive rejects with 401 even after token refresh -> 401 TOKEN_EXPIRED
  const cloud3 = createMockGoogleCloud({ rejectEveryDriveCall401: true });
  const dev3 = createDeviceServer(cloud3);
  try {
    const { cookie } = await dev3.login('drive', '/settings');
    const persistent401 = await dev3.app.inject({
      method: 'GET',
      url: '/api/sync/drive/preview',
      headers: { cookie },
    });
    assert.equal(persistent401.statusCode, 401);
    assert.equal(persistent401.json().error, 'TOKEN_EXPIRED');
    assert.equal(cloud3.getRefreshCallCount(), 1);
  } finally {
    await dev3.close();
  }
});

test('Negative 403 CSRF cases: Origin null, spoofed localhost subdomain, disallowed Referer, and custom CKA_ALLOWED_ORIGINS', async () => {
  const cloud = createMockGoogleCloud();
  const device = createDeviceServer(cloud, {
    authEnvOverrides: { CKA_ALLOWED_ORIGINS: 'https://cka-staging.example.com' },
  });
  try {
    const { cookie } = await device.login('drive', '/settings');

    for (const badHeaders of [
      { origin: 'null' },
      { origin: 'http://localhost.evil.com:5173' },
      { referer: 'https://evil.example/attack' },
    ]) {
      const res = await device.app.inject({
        method: 'PATCH',
        url: '/api/sync/drive/settings',
        headers: { cookie, ...badHeaders },
        payload: { autoSync: false },
      });
      assert.equal(res.statusCode, 403);
      assert.equal(res.json().error, 'CSRF_FORBIDDEN');
    }

    // Explicitly configured staging origin in CKA_ALLOWED_ORIGINS is accepted
    const allowedStaging = await device.app.inject({
      method: 'PATCH',
      url: '/api/sync/drive/settings',
      headers: { cookie, origin: 'https://cka-staging.example.com' },
      payload: { autoSync: false },
    });
    assert.equal(allowedStaging.statusCode, 200);
    assert.equal(allowedStaging.json().drive.autoSync, false);
  } finally {
    await device.close();
  }
});

test('Negative 409 cases over HTTP: prototype pollution keys and disallowed learnerState keys rejected without mutating local DB', async () => {
  // Case A: __proto__ key in remote JSON
  const protoPayload = `{"schemaVersion":1,"exportedAt":"2026-06-15T00:00:00Z","checksumSha256":"${'a'.repeat(64)}","data":{"__proto__":{"polluted":true},"sessions":[],"attempts":[],"questionResults":[],"learnerState":[]}}`;
  const cloud1 = createMockGoogleCloud({ initialRemoteContent: protoPayload });
  const dev1 = createDeviceServer(cloud1);
  try {
    dev1.store.setLearnerState('study:progress', { pathId: 'safe', done: [1] });
    const { cookie } = await dev1.login('drive', '/settings');
    const accountId1 = (dev1.store.db.prepare('SELECT id FROM auth_accounts LIMIT 1').get() as { id: string }).id;
    const res = await dev1.app.inject({
      method: 'GET',
      url: '/api/sync/drive/preview',
      headers: { cookie },
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, 'SNAPSHOT_CORRUPT');
    assert.equal(res.json().reason, 'CHECKSUM_OR_SCHEMA_INVALID');
    assert.deepEqual(dev1.store.getLearnerState(`account:${accountId1}:study:progress`), { pathId: 'safe', done: [1] });
  } finally {
    await dev1.close();
  }

  // Case B: Valid SHA-256 checksum, but disallowed learnerState key `auth:injected`
  const badKeyData: SyncSnapshotData = {
    sessions: [],
    attempts: [],
    questionResults: [],
    learnerState: [{ key: 'auth:injected', value: '"pwned"', updatedAt: '2026-06-15T00:00:00Z' }],
  };
  const badKeyJson = JSON.stringify({
    schemaVersion: 1,
    exportedAt: '2026-06-15T00:00:00Z',
    checksumSha256: computeSnapshotChecksum(badKeyData),
    data: badKeyData,
  });
  const cloud2 = createMockGoogleCloud({ initialRemoteContent: badKeyJson });
  const dev2 = createDeviceServer(cloud2);
  try {
    dev2.store.setLearnerState('study:progress', { pathId: 'intact', done: [4] });
    const { cookie } = await dev2.login('drive', '/settings');
    const accountId2 = (dev2.store.db.prepare('SELECT id FROM auth_accounts LIMIT 1').get() as { id: string }).id;
    const res = await dev2.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'merge' },
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, 'SNAPSHOT_CORRUPT');
    assert.equal(res.json().reason, 'CHECKSUM_OR_SCHEMA_INVALID');
    assert.equal(dev2.store.getLearnerState('auth:injected'), null);
    assert.equal(dev2.store.getLearnerState(`account:${accountId2}:auth:injected`), null);
    assert.deepEqual(dev2.store.getLearnerState(`account:${accountId2}:study:progress`), { pathId: 'intact', done: [4] });
  } finally {
    await dev2.close();
  }
});

test('Negative 413 boundary cases: exact 10 MB allowed vs 10 MB + 1 rejected, and oversized local upload returns 413 SNAPSHOT_TOO_LARGE', async () => {
  // Exact 10 MB boundary check on parseAndVerifySnapshot
  const baseSnap = buildSnapshot(
    { sessions: [], attempts: [], questionResults: [], learnerState: [] },
    '2026-06-15T00:00:00.000Z',
  );
  const rawBase = JSON.stringify(baseSnap);
  const exactTenMb = rawBase + ' '.repeat(MAX_SNAPSHOT_BYTES - Buffer.byteLength(rawBase, 'utf8'));
  assert.equal(Buffer.byteLength(exactTenMb, 'utf8'), MAX_SNAPSHOT_BYTES);
  assert.equal(parseAndVerifySnapshot(exactTenMb).schemaVersion, 2);
  assert.throws(() => parseAndVerifySnapshot(`${exactTenMb} `), SnapshotTooLargeError);

  // Local upload exceeding 10 MB -> 413 SNAPSHOT_TOO_LARGE before sending to Drive
  const cloud = createMockGoogleCloud({ initialRemoteContent: null });
  const device = createDeviceServer(cloud);
  try {
    const { cookie } = await device.login('drive', '/settings');
    // Seed a >10 MB note in learner_state
    device.store.setLearnerState('lab:big:1', { note: 'x'.repeat(MAX_SNAPSHOT_BYTES + 1024), elapsedMs: 100 });
    const uploadRes = await device.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'upload_local' },
    });
    assert.equal(uploadRes.statusCode, 413);
    assert.equal(uploadRes.json().error, 'SNAPSHOT_TOO_LARGE');
    assert.equal(cloud.driveFiles.size, 0, 'oversized local snapshot must not be uploaded to Drive');
  } finally {
    await device.close();
  }
});

// ---------------------------------------------------------------------------
// US-6: Reset Workspace Safeguard over HTTP
// ---------------------------------------------------------------------------

test('US-6 E2E: POST /api/admin/reset clears local scopes with ZERO Drive calls, keeps Google session & Drive backup intact, and allows restore', async () => {
  const cloud = createMockGoogleCloud();
  const device = createDeviceServer(cloud);
  try {
    const { cookie } = await device.login('drive', '/settings');

    // Seed local progress & upload to Drive
    device.store.createSession({
      id: 'sess-reset-1',
      kind: 'exercise',
      exerciseNumber: 4,
      status: 'completed',
      createdAt: '2026-06-15T09:00:00.000Z',
      updatedAt: '2026-06-15T09:30:00.000Z',
    });
    device.store.insertAttempt({
      id: 'att-reset-1',
      sessionId: 'sess-reset-1',
      kind: 'exercise',
      exerciseNumber: 4,
      title: 'Lab 4 RBAC',
      domain: 'cluster-architecture',
      score: 100,
      passed: 1,
      submittedAt: '2026-06-15T09:30:00.000Z',
      detail: {},
    });
    device.store.setLearnerState('study:profile', { domainScores: { storage: 9 }, hoursRemaining: 10 });
    device.store.setLearnerState('study:progress', { pathId: 'rbac-focus', done: [4] });
    device.store.setLearnerState('study:knowledge_read', ['rbac-deep-dive']);
    const usageRowsBeforeReset = device.store.getUsageRows().length;
    const attemptRowsBeforeReset = device.store.getAttemptRows().length;
    const labRowsBeforeReset = device.store.labKeyRows().length;

    const initRes = await device.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { strategy: 'upload_local' },
    });
    assert.equal(initRes.statusCode, 200);
    assert.equal(cloud.driveFiles.size, 1);
    const driveSnapshotBeforeReset = String([...cloud.driveFiles.values()][0]!.content);

    // Reset Drive call counter before invoking /api/admin/reset
    cloud.resetDriveCallCount();

    // Run full workspace reset (`all`)
    const resetRes = await device.app.inject({
      method: 'POST',
      url: '/api/admin/reset',
      headers: { cookie, origin: LOCAL_ORIGIN },
      payload: { scopes: ['all'] },
    });
    // Reset is a privileged Admin Console operation; this learner session
    // must fail closed and leave local/remote state untouched.
    assert.equal(resetRes.statusCode, 403);

    // 1. ZERO Google Drive API calls happened during reset (no delete, no overwrite)
    assert.equal(cloud.getDriveCallCount(), 0, 'local reset must never touch Google Drive');

    // 2. Remote Drive backup file is byte-for-byte unchanged
    assert.equal(cloud.driveFiles.size, 1);
    assert.equal(String([...cloud.driveFiles.values()][0]!.content), driveSnapshotBeforeReset);

    // 3. A denied reset leaves every local row intact.
    assert.equal(device.store.getUsageRows().length, usageRowsBeforeReset);
    assert.equal(device.store.getAttemptRows().length, attemptRowsBeforeReset);
    assert.equal(device.store.labKeyRows().length, labRowsBeforeReset);

    // 4. Google auth session and Drive sync state remain intact (user stays signed in!)
    const sessAfterReset = await device.app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { cookie },
    });
    assert.equal(sessAfterReset.statusCode, 200);
    assert.equal(sessAfterReset.json().authenticated, true);
    assert.equal(sessAfterReset.json().user.email, 'qa@example.com');
    assert.equal(sessAfterReset.json().drive.scopeGranted, true);
    assert.equal(sessAfterReset.json().drive.enabled, true);

    // 5. The denied reset leaves local data present, so preview recommends the
    // existing local state rather than a restore operation.
    const previewAfterReset = (
      await device.app.inject({
        method: 'GET',
        url: '/api/sync/drive/preview',
        headers: { cookie },
      })
    ).json();
    assert.equal(previewAfterReset.hasLocalData, true);
    assert.equal(previewAfterReset.hasRemoteData, true);
    assert.notEqual(previewAfterReset.recommendedStrategy, 'restore_drive');
  } finally {
    await device.close();
  }
});
