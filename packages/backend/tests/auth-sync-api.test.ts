/**
 * HTTP integration tests for Google Login (OAuth 2.0 + PKCE + OIDC) and
 * Google Drive `appDataFolder` progress sync endpoints via Fastify `inject()`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadContent } from '../src/content.ts';
import { createMainServer } from '../src/main.ts';
import { buildServer } from '../src/server.ts';
import { openStore } from '../src/store.ts';
import { decryptToken, sha256Base64Url, sha256Hex } from '../src/crypto.ts';
import {
  DRIVE_APPDATA_SCOPE,
  PROFILE_SCOPES,
  type AuthEnvInput,
  type FetchLike,
} from '../src/auth/google.ts';
import {
  buildSnapshot,
  computeSnapshotChecksum,
  DRIVE_SNAPSHOT_FILENAME,
  MAX_SNAPSHOT_BYTES,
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
      title: 'pod ready',
      passed: true,
      weight: 1,
      command: 'kubectl get pod app',
      observed: 'Ready',
      expected: 'Ready',
    },
  ],
};

function makeHarness(options: {
  authEnv?: AuthEnvInput;
  initialNow?: string;
  remoteFileContent?: string | Buffer | null;
  remoteFileId?: string;
  remoteContentLengthOverride?: number;
  streamOversizedWithoutContentLength?: boolean;
  failRevoke?: boolean;
  rejectFirstDriveCall401?: boolean;
  rejectEveryDriveCall401?: boolean;
  failTokenExchange?: boolean;
  failTokenRefresh?: boolean;
  tokenRefreshNetworkError?: Error | null;
  driveErrorStatus?: number | null;
  driveNetworkError?: Error | null;
  driveTimeoutMs?: number;
  overrideIdTokenNonce?: string;
  overrideIdTokenAud?: string;
  overrideIdTokenExpired?: boolean;
  grantDriveScopeOnDriveAuth?: boolean;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cka-auth-api-'));
  const store = openStore(join(dir, 'test.db'));

  const encKeyBuf = randomBytes(32);
  const authEnv: AuthEnvInput = options.authEnv ?? {
    GOOGLE_CLIENT_ID: 'cka-test-client.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'cka-test-secret',
    GOOGLE_REDIRECT_URI: 'http://localhost:5173/api/auth/google/callback',
    CKA_TOKEN_ENCRYPTION_KEY: encKeyBuf.toString('hex'),
  };

  let nowMs = Date.parse(options.initialNow ?? '2026-06-15T10:00:00.000Z');
  const advanceMs = (ms: number) => {
    nowMs += ms;
  };

  // Real ephemeral RSA keypair for JWKS OIDC signing
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'test-kid-1', use: 'sig', alg: 'RS256' };

  // In-memory mock Google OAuth + Drive appDataFolder state
  const pendingAuthParams = new Map<string, { nonce: string; codeChallenge: string; scope: string }>();
  let driveFiles = new Map<string, { id: string; name: string; content: string | Buffer; modifiedTime: string }>();
  if (options.remoteFileContent !== undefined && options.remoteFileContent !== null) {
    const fid = options.remoteFileId ?? 'drive-file-initial';
    driveFiles.set(fid, {
      id: fid,
      name: DRIVE_SNAPSHOT_FILENAME,
      content: options.remoteFileContent,
      modifiedTime: new Date(nowMs).toISOString(),
    });
  }

  let revokeCalls = 0;
  let refreshCalls = 0;
  let driveCallCount = 0;
  let rejected401Once = false;
  let lastIssuedAccessToken = 'ya29.access-token-initial';
  let fileSeq = 1;
  let driveErrorStatus: number | null = options.driveErrorStatus ?? null;
  let driveNetworkError: Error | null = options.driveNetworkError ?? null;
  let stallDriveMatcher: ((url: URL, method: string) => boolean) | null = null;
  let tokenRefreshNetworkError: Error | null = options.tokenRefreshNetworkError ?? null;
  let failTokenRefresh = options.failTokenRefresh ?? false;
  let rejectEveryDriveCall401 = options.rejectEveryDriveCall401 ?? false;

  function signIdToken(nonce: string): string {
    const nowSec = Math.floor(nowMs / 1000);
    const header = { alg: 'RS256', typ: 'JWT', kid: 'test-kid-1' };
    const payload = {
      iss: 'https://accounts.google.com',
      aud: options.overrideIdTokenAud ?? authEnv.GOOGLE_CLIENT_ID,
      sub: 'google-user-sub-001',
      email: 'cka.learner@example.com',
      email_verified: true,
      name: 'CKA Candidate',
      picture: 'https://lh3.googleusercontent.com/avatar.png',
      nonce: options.overrideIdTokenNonce ?? nonce,
      iat: nowSec - 5,
      exp: options.overrideIdTokenExpired ? nowSec - 60 : nowSec + 3600,
    };
    const h = Buffer.from(JSON.stringify(header)).toString('base64url');
    const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = cryptoSign('RSA-SHA256', Buffer.from(`${h}.${p}`), rsa.privateKey).toString('base64url');
    return `${h}.${p}.${sig}`;
  }

  const fetchFn: FetchLike = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr);
    const method = (init?.method ?? 'GET').toUpperCase();

    // 1. Google JWKS
    if (urlStr === 'https://www.googleapis.com/oauth2/v3/certs') {
      return new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=300' },
      });
    }

    // 2. Google Token Exchange / Refresh
    if (urlStr === 'https://oauth2.googleapis.com/token' && method === 'POST') {
      if (options.failTokenExchange) {
        return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      }
      const form = new URLSearchParams(String(init?.body ?? ''));
      const grantType = form.get('grant_type');

      if (grantType === 'authorization_code') {
        const code = form.get('code') ?? '';
        const verifier = form.get('code_verifier') ?? '';
        const pending = pendingAuthParams.get(code);
        assert.ok(pending, `unexpected auth code ${code}`);
        // Verify PKCE S256 strictly!
        assert.equal(sha256Base64Url(verifier), pending.codeChallenge, 'PKCE code_verifier must match code_challenge');

        const wantsDrive = pending.scope.includes(DRIVE_APPDATA_SCOPE);
        const grantedScope =
          wantsDrive && options.grantDriveScopeOnDriveAuth !== false
            ? `${PROFILE_SCOPES} ${DRIVE_APPDATA_SCOPE}`
            : PROFILE_SCOPES;
        lastIssuedAccessToken = `ya29.access-${randomBytes(8).toString('hex')}`;

        return new Response(
          JSON.stringify({
            access_token: lastIssuedAccessToken,
            refresh_token: '1//refresh-token-secret',
            expires_in: 3600,
            scope: grantedScope,
            token_type: 'Bearer',
            id_token: signIdToken(pending.nonce),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (grantType === 'refresh_token') {
        refreshCalls++;
        if (tokenRefreshNetworkError) {
          throw tokenRefreshNetworkError;
        }
        if (failTokenRefresh) {
          return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
        }
        assert.equal(form.get('refresh_token'), '1//refresh-token-secret');
        lastIssuedAccessToken = `ya29.refreshed-${refreshCalls}`;
        return new Response(
          JSON.stringify({
            access_token: lastIssuedAccessToken,
            expires_in: 3600,
            token_type: 'Bearer',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response('unsupported grant', { status: 400 });
    }

    // 3. Google Token Revocation
    if (urlStr === 'https://oauth2.googleapis.com/revoke' && method === 'POST') {
      revokeCalls++;
      if (options.failRevoke) {
        throw new Error('ECONNREFUSED google revoke unreachable');
      }
      return new Response('', { status: 200 });
    }

    // 4. Google Drive API (appDataFolder)
    if (url.hostname === 'www.googleapis.com' && (url.pathname.startsWith('/drive/v3/') || url.pathname.startsWith('/upload/drive/v3/'))) {
      driveCallCount++;
      const authHeader = (init?.headers as Record<string, string> | undefined)?.authorization ?? '';
      assert.ok(authHeader.startsWith('Bearer '), 'Drive API call must carry Bearer token');
      assert.ok(init?.signal instanceof AbortSignal, 'Drive API call must carry an AbortSignal timeout');
      if (stallDriveMatcher?.(url, method)) {
        const signal = init.signal;
        return new Promise<Response>((_resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          // Keep the event loop ref'd like an open TCP socket until AbortSignal fires
          // (AbortSignal.timeout uses an unref'd timer on Node 22.x).
          const keepAlive = setTimeout(() => {}, 60_000);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(keepAlive);
              reject(signal.reason);
            },
            { once: true },
          );
        });
      }
      if (driveNetworkError) {
        throw driveNetworkError;
      }
      if (rejectEveryDriveCall401) {
        return new Response(JSON.stringify({ error: { code: 401 } }), { status: 401 });
      }
      if (driveErrorStatus !== null) {
        return new Response(JSON.stringify({ error: { code: driveErrorStatus } }), { status: driveErrorStatus });
      }
      if (options.rejectFirstDriveCall401 && !rejected401Once) {
        rejected401Once = true;
        return new Response(JSON.stringify({ error: { code: 401 } }), { status: 401 });
      }

      // List files in appDataFolder
      if (url.pathname === '/drive/v3/files' && method === 'GET') {
        assert.equal(url.searchParams.get('spaces'), 'appDataFolder');
        const list = [...driveFiles.values()].map((f) => ({
          id: f.id,
          name: f.name,
          modifiedTime: f.modifiedTime,
          size: String(Buffer.byteLength(f.content)),
        }));
        return new Response(JSON.stringify({ files: list }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      // Multipart create in appDataFolder
      if (url.pathname === '/upload/drive/v3/files' && method === 'POST') {
        const ct = (init?.headers as Record<string, string>)['content-type'] ?? '';
        const boundaryMatch = /boundary=([^\s;]+)/.exec(ct);
        assert.ok(boundaryMatch, 'multipart create must specify boundary');
        const bodyStr = String(init?.body ?? '');
        const parts = bodyStr.split(`--${boundaryMatch[1]}`);
        const metaPart = parts[1] ?? '';
        const mediaPart = parts[2] ?? '';
        const metaJson = JSON.parse(metaPart.slice(metaPart.indexOf('\r\n\r\n') + 4).trim());
        const mediaJson = mediaPart.slice(mediaPart.indexOf('\r\n\r\n') + 4).trim();
        assert.equal(metaJson.name, DRIVE_SNAPSHOT_FILENAME);
        assert.deepEqual(metaJson.parents, ['appDataFolder']);

        const id = `drive-file-${fileSeq++}`;
        const modifiedTime = new Date(nowMs).toISOString();
        driveFiles.set(id, { id, name: metaJson.name, content: mediaJson, modifiedTime });
        return new Response(JSON.stringify({ id, name: metaJson.name, modifiedTime }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      // Media PATCH update
      const uploadMatch = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
      if (uploadMatch && method === 'PATCH') {
        const id = decodeURIComponent(uploadMatch[1]!);
        const existing = driveFiles.get(id);
        if (!existing) return new Response('not found', { status: 404 });
        const modifiedTime = new Date(nowMs).toISOString();
        existing.content = String(init?.body ?? '');
        existing.modifiedTime = modifiedTime;
        return new Response(JSON.stringify({ id, name: existing.name, modifiedTime }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      // File metadata, media download, or delete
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
          if (options.streamOversizedWithoutContentLength) {
            const chunk = new Uint8Array(1024 * 1024); // 1 MB chunk
            let sent = 0;
            const stream = new ReadableStream<Uint8Array>({
              pull(controller) {
                if (sent >= 12) {
                  controller.close();
                  return;
                }
                sent++;
                controller.enqueue(chunk);
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          const headers: Record<string, string> = { 'content-type': 'application/json' };
          if (options.remoteContentLengthOverride !== undefined) {
            headers['content-length'] = String(options.remoteContentLengthOverride);
          }
          const body = typeof existing.content === 'string' ? existing.content : new Uint8Array(existing.content);
          return new Response(body, { status: 200, headers });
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

    throw new Error(`Unexpected fetch call: ${method} ${urlStr}`);
  };

  const fakeSessions = {
    list: () => [],
    get: () => null,
    now: () => new Date(nowMs),
  } as unknown as Parameters<typeof buildServer>[0]['sessions'];

  const app = buildServer({
    content: CONTENT,
    sessions: fakeSessions,
    store,
    authEnv,
    fetchFn,
    driveTimeoutMs: options.driveTimeoutMs,
    authNow: () => new Date(nowMs),
  });

  async function completeLogin(scope: 'profile' | 'drive' = 'profile', returnTo = '/settings', extraHeaders: Record<string, string> = {}) {
    const startRes = await app.inject({
      method: 'GET',
      url: `/api/auth/google/start?scope=${scope}&returnTo=${encodeURIComponent(returnTo)}`,
      headers: extraHeaders,
    });
    assert.equal(startRes.statusCode, 302);
    const loc = new URL(String(startRes.headers.location));
    const state = loc.searchParams.get('state')!;
    const nonce = loc.searchParams.get('nonce')!;
    const codeChallenge = loc.searchParams.get('code_challenge')!;
    const requestedScope = loc.searchParams.get('scope')!;
    const code = `auth-code-${randomBytes(8).toString('hex')}`;
    pendingAuthParams.set(code, { nonce, codeChallenge, scope: requestedScope });

    const cbRes = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
      headers: extraHeaders,
    });
    const setCookie = String(cbRes.headers['set-cookie'] ?? '');
    const cookiePair = setCookie.split(';')[0] ?? '';
    return { startRes, startLocation: loc, cbRes, setCookie, cookiePair, state };
  }

  return {
    app,
    store,
    encKeyBuf,
    driveFiles,
    advanceMs,
    completeLogin,
    pendingAuthParams,
    setDriveErrorStatus: (status: number | null) => {
      driveErrorStatus = status;
    },
    setDriveNetworkError: (err: Error | null) => {
      driveNetworkError = err;
    },
    setStallDriveRequests: (matcher: boolean | ((url: URL, method: string) => boolean) | null) => {
      if (matcher === true) {
        stallDriveMatcher = () => true;
      } else if (typeof matcher === 'function') {
        stallDriveMatcher = matcher;
      } else {
        stallDriveMatcher = null;
      }
    },
    setTokenRefreshNetworkError: (err: Error | null) => {
      tokenRefreshNetworkError = err;
    },
    setFailTokenRefresh: (fail: boolean) => {
      failTokenRefresh = fail;
    },
    setRejectEveryDriveCall401: (reject: boolean) => {
      rejectEveryDriveCall401 = reject;
    },
    getStats: () => ({ revokeCalls, refreshCalls, driveCallCount, lastIssuedAccessToken }),
    async close() {
      await app.close();
      store.close();
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Unconfigured OAuth fails closed (503 / configured: false)
// ---------------------------------------------------------------------------

test('unconfigured OAuth returns configured:false on session and 503 OAUTH_NOT_CONFIGURED on start', async () => {
  const h = makeHarness({
    authEnv: {
      GOOGLE_CLIENT_ID: '',
      GOOGLE_CLIENT_SECRET: '',
      GOOGLE_REDIRECT_URI: '',
      CKA_TOKEN_ENCRYPTION_KEY: 'invalid-key',
      CKA_SYNC_DEBOUNCE_MS: '1500',
    },
  });
  try {
    const sess = await h.app.inject({ method: 'GET', url: '/api/auth/session' });
    assert.equal(sess.statusCode, 200);
    assert.deepEqual(sess.json(), {
      configured: false,
      authenticated: false,
      previewBypassAvailable: false,
      isPreviewBypass: false,
      user: null,
      drive: {
        scopeGranted: false,
        enabled: false,
        autoSync: true,
        syncDebounceMs: 1500,
        lastSyncedAt: null,
        lastStatus: 'idle',
        lastError: null,
      },
      authMode: 'none',
      neonAuthConfigured: false,
      labAccessApproved: false,
      labAccessReason: 'unauthenticated',
    });

    const start = await h.app.inject({ method: 'GET', url: '/api/auth/google/start' });
    assert.equal(start.statusCode, 503);
    assert.equal(start.json().error, 'OAUTH_NOT_CONFIGURED');
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// 2. Full OAuth 2.0 + PKCE + OIDC login, cookie security, state replay, logout
// ---------------------------------------------------------------------------

test('OAuth 2.0 + PKCE + OIDC sign-in encrypts tokens, hashes session cookie, prevents replay, and supports logout', async () => {
  const h = makeHarness();
  try {
    // Sign in with profile scope over HTTPS proxy header -> Secure cookie attribute
    const { startLocation, cbRes, setCookie, cookiePair, state } = await h.completeLogin('profile', '/settings', {
      'x-forwarded-proto': 'https',
    });

    // Least privilege: profile sign-in requests ONLY openid email profile while
    // preserving previously granted scopes (e.g. drive.appdata) via incremental auth.
    assert.equal(startLocation.searchParams.get('scope'), PROFILE_SCOPES);
    assert.equal(startLocation.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(startLocation.searchParams.get('include_granted_scopes'), 'true');
    assert.equal(startLocation.searchParams.get('prompt'), 'select_account');

    // Callback redirects to /settings?auth=ok and sets hardened cookie
    assert.equal(cbRes.statusCode, 302);
    assert.equal(cbRes.headers.location, '/settings?auth=ok');
    assert.match(setCookie, /^cka_session=[^;]+; HttpOnly; SameSite=Lax; Path=\/; Max-Age=604800; Secure$/);

    // Verify raw cookie token is NOT stored in SQLite; ONLY its SHA-256 hash is stored
    const rawCookieToken = cookiePair.replace('cka_session=', '');
    assert.ok(Buffer.from(rawCookieToken, 'base64url').length >= 32);
    assert.equal(h.store.getAuthSession(rawCookieToken), null, 'raw token must never be stored');
    const storedSession = h.store.getAuthSession(sha256Hex(rawCookieToken));
    assert.ok(storedSession, 'SHA-256 hash of cookie must be stored');

    // Verify tokens in auth_accounts are encrypted at rest (never plaintext)
    const account = h.store.getAuthAccount(storedSession.accountId)!;
    assert.ok(!account.accessTokenEnc.includes('ya29.'));
    assert.ok(!account.refreshTokenEnc!.includes('1//'));
    assert.equal(decryptToken(account.accessTokenEnc, h.encKeyBuf), h.getStats().lastIssuedAccessToken);
    assert.equal(decryptToken(account.refreshTokenEnc!, h.encKeyBuf), '1//refresh-token-secret');

    // Replay of same state fails atomically (invalid_state)
    const replay = await h.app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=any&state=${encodeURIComponent(state)}`,
    });
    assert.equal(replay.statusCode, 302);
    assert.equal(replay.headers.location, '/?auth=error&reason=invalid_state');

    // Session endpoint returns authenticated user with ZERO tokens leaked
    const sessRes = await h.app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { cookie: cookiePair },
    });
    assert.equal(sessRes.statusCode, 200);
    const sessText = sessRes.body;
    assert.ok(!sessText.includes('ya29.'), 'must never expose access token');
    assert.ok(!sessText.includes('refresh-token'), 'must never expose refresh token');
    assert.ok(!sessText.includes(account.accessTokenEnc), 'must never expose encrypted token');
    const sessJson = sessRes.json();
    assert.equal(sessJson.configured, true);
    assert.equal(sessJson.authenticated, true);
    assert.equal(sessJson.user.email, 'cka.learner@example.com');
    assert.equal(sessJson.drive.scopeGranted, false);
    assert.equal(sessJson.drive.syncDebounceMs, 5000);

    // Logout without CSRF Origin/Referer -> 403
    const badLogout = await h.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: cookiePair },
    });
    assert.equal(badLogout.statusCode, 403);

    // Logout with valid localhost Origin -> 200, clears cookie, deletes session, calls revoke
    const logoutRes = await h.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
    });
    assert.equal(logoutRes.statusCode, 200);
    assert.deepEqual(logoutRes.json(), { ok: true });
    assert.match(String(logoutRes.headers['set-cookie']), /cka_session=;.*Max-Age=0/);
    assert.equal(h.store.getAuthSession(sha256Hex(rawCookieToken)), null);
    assert.equal(h.getStats().revokeCalls, 1);

    // After logout, session is unauthenticated
    const afterLogout = await h.app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { cookie: cookiePair },
    });
    assert.equal(afterLogout.json().authenticated, false);
  } finally {
    await h.close();
  }
});

test('OAuth callback handles expired state, access_denied, invalid returnTo, bad nonce, and resilient logout', async () => {
  const h = makeHarness({ failRevoke: true });
  try {
    // Malicious returnTo is sanitized to '/'
    const evilStart = await h.app.inject({
      method: 'GET',
      url: '/api/auth/google/start?scope=profile&returnTo=//evil.com',
    });
    assert.equal(evilStart.statusCode, 302);
    const evilState = new URL(String(evilStart.headers.location)).searchParams.get('state')!;

    // User denies consent -> redirected to /?auth=error&reason=access_denied (never //evil.com)
    const denied = await h.app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?error=access_denied&state=${encodeURIComponent(evilState)}`,
    });
    assert.equal(denied.statusCode, 302);
    assert.equal(denied.headers.location, '/?auth=error&reason=access_denied');

    // State TTL expiration (10 minutes)
    const expStart = await h.app.inject({ method: 'GET', url: '/api/auth/google/start?returnTo=/settings' });
    const expState = new URL(String(expStart.headers.location)).searchParams.get('state')!;
    h.advanceMs(10 * 60 * 1000 + 1000);
    const expCb = await h.app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=abc&state=${encodeURIComponent(expState)}`,
    });
    assert.equal(expCb.statusCode, 302);
    assert.equal(expCb.headers.location, '/?auth=error&reason=invalid_state');

    // Logout still succeeds with 200 { ok: true } even when Google revoke throws network error!
    const { cookiePair } = await h.completeLogin('profile', '/');
    const logoutRes = await h.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: cookiePair, referer: 'http://127.0.0.1:5173/settings' },
    });
    assert.equal(logoutRes.statusCode, 200);
    assert.deepEqual(logoutRes.json(), { ok: true });
    assert.equal(h.getStats().revokeCalls, 1);
  } finally {
    await h.close();
  }
});

test('OAuth callback rejects mismatched OIDC nonce with exchange_failed and sets no session cookie', async () => {
  const h = makeHarness({ overrideIdTokenNonce: 'attacker-forged-nonce' });
  try {
    const { cbRes } = await h.completeLogin('profile', '/settings');
    assert.equal(cbRes.statusCode, 302);
    assert.equal(cbRes.headers.location, '/settings?auth=error&reason=exchange_failed');
    assert.equal(cbRes.headers['set-cookie'], undefined);
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// 3. Auth, Scope & CSRF Guards on Drive Sync Endpoints
// ---------------------------------------------------------------------------

test('Drive sync endpoints enforce 401 auth, 403 DRIVE_SCOPE_REQUIRED, 403 CSRF, and 400 DRIVE_NOT_ENABLED', async () => {
  const h = makeHarness();
  try {
    // Unauthenticated preview -> 401
    const unauthPreview = await h.app.inject({ method: 'GET', url: '/api/sync/drive/preview' });
    assert.equal(unauthPreview.statusCode, 401);

    // Mutating routes without Origin/Referer -> 403 CSRF
    for (const req of [
      { method: 'POST' as const, url: '/api/sync/drive/init', payload: { strategy: 'upload_local' } },
      { method: 'POST' as const, url: '/api/sync/drive/sync', payload: { direction: 'merge' } },
      { method: 'PATCH' as const, url: '/api/sync/drive/settings', payload: { autoSync: false } },
      { method: 'DELETE' as const, url: '/api/sync/drive/remote' },
    ]) {
      const noOrigin = await h.app.inject(req);
      assert.equal(noOrigin.statusCode, 403, `${req.method} ${req.url} must reject missing origin`);

      const evilOrigin = await h.app.inject({ ...req, headers: { origin: 'https://evil.example' } });
      assert.equal(evilOrigin.statusCode, 403, `${req.method} ${req.url} must reject evil origin`);
    }

    // Authenticated with profile-only scope -> 403 DRIVE_SCOPE_REQUIRED
    const { cookiePair: profileCookie } = await h.completeLogin('profile', '/settings');
    const previewNoScope = await h.app.inject({
      method: 'GET',
      url: '/api/sync/drive/preview',
      headers: { cookie: profileCookie },
    });
    assert.equal(previewNoScope.statusCode, 403);
    assert.equal(previewNoScope.json().error, 'DRIVE_SCOPE_REQUIRED');

    const enableNoScope = await h.app.inject({
      method: 'PATCH',
      url: '/api/sync/drive/settings',
      headers: { cookie: profileCookie, origin: LOCAL_ORIGIN },
      payload: { enabled: true },
    });
    assert.equal(enableNoScope.statusCode, 403);
    assert.equal(enableNoScope.json().error, 'DRIVE_SCOPE_REQUIRED');

    // Upgrade via incremental Drive auth -> drive_connected
    const { startLocation, cbRes, cookiePair: driveCookie } = await h.completeLogin('drive', '/settings');
    assert.equal(startLocation.searchParams.get('include_granted_scopes'), 'true');
    assert.ok(startLocation.searchParams.get('scope')!.includes(DRIVE_APPDATA_SCOPE));
    assert.equal(cbRes.statusCode, 302);
    assert.equal(cbRes.headers.location, '/settings?auth=drive_connected');

    // Calling /sync before init (drive_enabled = 0) -> 400 DRIVE_NOT_ENABLED
    const syncDisabled = await h.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie: driveCookie, origin: LOCAL_ORIGIN },
      payload: { direction: 'merge' },
    });
    assert.equal(syncDisabled.statusCode, 400);
    assert.equal(syncDisabled.json().error, 'DRIVE_NOT_ENABLED');
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// 4. End-to-End Drive Preview, Init (upload_local / merge / restore_drive),
//    Sync, Settings, Delete Remote, and Automatic Token Refresh
// ---------------------------------------------------------------------------

test('Drive sync lifecycle: preview, init(merge), sync(push/pull/merge), settings, token refresh, and delete remote', async () => {
  const remoteData: SyncSnapshotData = {
    sessions: [
      {
        id: 'remote-s1',
        kind: 'exercise',
        examId: null,
        exerciseNumber: 12,
        status: 'paused',
        createdAt: '2026-06-10T00:00:00Z',
        startedAt: '2026-06-10T00:01:00Z',
        finishedAt: null,
        updatedAt: '2026-06-10T01:00:00Z',
      },
    ],
    attempts: [
      {
        id: 'remote-a1',
        sessionId: 'remote-s1',
        kind: 'exercise',
        examId: null,
        exerciseNumber: 12,
        title: 'NetworkPolicy Lab',
        domain: 'services-networking',
        score: 100,
        passed: 1,
        durationMs: 120000,
        startedAt: '2026-06-10T00:01:00Z',
        submittedAt: '2026-06-10T00:03:00Z',
        detail: { total: 1, passedChecks: 1 },
      },
    ],
    questionResults: [],
    learnerState: [
      { key: 'study:progress', value: JSON.stringify({ pathId: 'intensive', done: [12, 15] }), updatedAt: '2026-06-10T01:00:00Z' },
      { key: 'study:knowledge_read', value: JSON.stringify(['net-policies']), updatedAt: '2026-06-10T01:00:00Z' },
    ],
    clientPreferences: { theme: { value: 'dark', updatedAt: '2026-06-10T01:00:00Z' } },
  };
  const remoteSnap = buildSnapshot(remoteData, '2026-06-10T01:05:00Z');

  const h = makeHarness({
    remoteFileContent: JSON.stringify(remoteSnap),
    rejectFirstDriveCall401: true, // forces automatic refresh-token retry on first Drive API call
  });
  try {
    // Seed local data with a running session + local clusterName (must be omitted from Drive!)
    h.store.createSession({
      id: 'local-s1',
      kind: 'exercise',
      exerciseNumber: 3,
      status: 'running',
      clusterName: 'cka-secret-local-cluster',
      createdAt: '2026-06-14T00:00:00Z',
      updatedAt: '2026-06-14T01:00:00Z',
    });
    h.store.setLearnerState('study:progress', { pathId: null, done: [3, 12] });
    h.store.setLearnerState('study:knowledge_read', ['rbac-basics']);

    const { cookiePair } = await h.completeLogin('drive', '/settings');

    // 1. Preview detects both local & remote -> conflict: true, recommendedStrategy: 'merge'
    const previewRes = await h.app.inject({
      method: 'GET',
      url: '/api/sync/drive/preview',
      headers: { cookie: cookiePair },
    });
    assert.equal(previewRes.statusCode, 200);
    assert.equal(h.getStats().refreshCalls, 1, 'should auto-refresh access token on 401');
    const preview = previewRes.json();
    assert.equal(preview.hasLocalData, true);
    assert.equal(preview.hasRemoteData, true);
    assert.equal(preview.conflict, true);
    assert.equal(preview.recommendedStrategy, 'merge');
    assert.equal(preview.localSummary.sessions, 1);
    assert.equal(preview.localSummary.hasProfile, false);
    assert.equal(preview.remoteSummary.driveFileId, 'drive-file-initial');
    assert.equal(preview.remoteSummary.exportedAt, '2026-06-10T01:05:00Z');
    assert.equal(preview.remoteSummary.sessions, 1);
    assert.equal(preview.remoteSummary.attempts, 1);
    assert.equal(preview.remoteSummary.knowledgeRead, 1);

    const accountId = h.store.getAuthSession(sha256Hex(cookiePair.replace('cka_session=', '')))!.accountId;

    // 2. Init with strategy: 'merge' (legacy local theme has no timestamp -> remote 'dark' wins)
    const initRes = await h.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
      payload: {
        strategy: 'merge',
        clientLocalStorage: { theme: 'light' },
      },
    });
    assert.equal(initRes.statusCode, 200);
    const initBody = initRes.json();
    assert.equal(initBody.ok, true);
    assert.equal(initBody.strategyApplied, 'merge');
    assert.equal(initBody.driveFileId, 'drive-file-initial');
    // Pre-login local SQLite rows are safely adopted for the sole local account and merged with remote.
    assert.equal(initBody.summary.sessions, 2);
    assert.equal(initBody.summary.attempts, 1);
    assert.equal(initBody.summary.completedExercises, 3); // [3, 12, 15]
    assert.equal(initBody.summary.knowledgeRead, 2); // ['net-policies', 'rbac-basics']
    assert.deepEqual(initBody.clientLocalStorage, { theme: 'dark', updatedAt: '2026-06-10T01:00:00Z' });

    // Local SQLite now contains merged account-owned data and preserves local cluster_name on merge.
    assert.deepEqual(h.store.getLearnerState(`account:${accountId}:study:progress`), { pathId: 'intensive', done: [3, 12, 15] });
    assert.deepEqual(h.store.getLearnerState(`account:${accountId}:study:knowledge_read`), ['net-policies', 'rbac-basics']);
    assert.equal(h.store.getLearnerState('study:progress'), null);
    assert.equal(h.store.getLearnerState('study:knowledge_read'), null);
    assert.equal(h.store.getSession('local-s1')?.status, 'interrupted');
    assert.equal(h.store.getSession('local-s1')?.clusterName, 'cka-secret-local-cluster');
    assert.equal(h.store.getSession('local-s1')?.accountId, accountId);
    assert.equal(h.store.getSession('remote-s1')?.status, 'paused');
    assert.equal(h.store.getSession('remote-s1')?.clusterName, null);

    // Uploaded Drive JSON omits clusterName and normalizes running -> interrupted
    const uploadedStr = String(h.driveFiles.get('drive-file-initial')!.content);
    assert.ok(!uploadedStr.includes('cka-secret-local-cluster'), 'machine-local clusterName must never leak to Drive');
    assert.ok(!uploadedStr.includes('"running"'));

    // 3. Ongoing sync (push with newer theme)
    const syncPush = await h.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
      payload: {
        direction: 'push',
        clientLocalStorage: { theme: 'light', updatedAt: '2026-06-15T10:00:00Z' },
      },
    });
    assert.equal(syncPush.statusCode, 200);
    assert.equal(syncPush.json().ok, true);
    assert.deepEqual(syncPush.json().clientLocalStorage, { theme: 'light', updatedAt: '2026-06-15T10:00:00Z' });

    // 4. Settings PATCH toggles autoSync
    const patchRes = await h.app.inject({
      method: 'PATCH',
      url: '/api/sync/drive/settings',
      headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
      payload: { autoSync: false },
    });
    assert.equal(patchRes.statusCode, 200);
    assert.equal(patchRes.json().ok, true);
    assert.equal(patchRes.json().drive.enabled, true);
    assert.equal(patchRes.json().drive.autoSync, false);

    // 5. Delete remote file
    const del1 = await h.app.inject({
      method: 'DELETE',
      url: '/api/sync/drive/remote',
      headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
    });
    assert.equal(del1.statusCode, 200);
    assert.deepEqual(del1.json(), { ok: true, deleted: true });
    assert.equal(h.driveFiles.size, 0);

    // Second delete reports deleted: false cleanly
    const del2 = await h.app.inject({
      method: 'DELETE',
      url: '/api/sync/drive/remote',
      headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
    });
    assert.equal(del2.statusCode, 200);
    assert.deepEqual(del2.json(), { ok: true, deleted: false });
  } finally {
    await h.close();
  }
});

test('Drive init(upload_local) creates new appDataFolder file and restore_drive replaces local state', async () => {
  const h = makeHarness({ remoteFileContent: null });
  try {
    const { cookiePair } = await h.completeLogin('drive', '/');
    h.store.createSession({
      id: 's-upload',
      accountId: h.store.getAuthSession(sha256Hex(cookiePair.replace('cka_session=', '')))?.accountId,
      kind: 'exam',
      examId: 'cka-mock-1',
      status: 'completed',
      createdAt: '2026-06-01T00:00:00Z',
      updatedAt: '2026-06-01T01:00:00Z',
    });

    // Preview with local data only -> upload_local recommended, conflict false
    const preview = (
      await h.app.inject({ method: 'GET', url: '/api/sync/drive/preview', headers: { cookie: cookiePair } })
    ).json();
    assert.equal(preview.hasLocalData, true);
    assert.equal(preview.hasRemoteData, false);
    assert.equal(preview.conflict, false);
    assert.equal(preview.recommendedStrategy, 'upload_local');

    // Upload local creates new multipart file in appDataFolder
    const uploadRes = await h.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
      payload: { strategy: 'upload_local' },
    });
    assert.equal(uploadRes.statusCode, 200);
    assert.equal(uploadRes.json().strategyApplied, 'upload_local');
    assert.equal(h.driveFiles.size, 1);

    // Wipe local data (resetState('all') preserves auth/sync!)
    h.store.resetState('all');
    assert.equal(h.store.getUsageRows().length, 0);

    // Preview now recommends restore_drive
    const preview2 = (
      await h.app.inject({ method: 'GET', url: '/api/sync/drive/preview', headers: { cookie: cookiePair } })
    ).json();
    assert.equal(preview2.hasLocalData, false);
    assert.equal(preview2.hasRemoteData, true);
    assert.equal(preview2.conflict, false);
    assert.equal(preview2.recommendedStrategy, 'restore_drive');

    // Restore from Drive brings s-upload back!
    const restoreRes = await h.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
      payload: { strategy: 'restore_drive' },
    });
    assert.equal(restoreRes.statusCode, 200);
    assert.equal(restoreRes.json().strategyApplied, 'restore_drive');
    assert.equal(h.store.getSession('s-upload')?.examId, 'cka-mock-1');
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// 5. Untrusted Remote Snapshot Rejection over HTTP (413 & 409 & Rollback)
// ---------------------------------------------------------------------------

test('remote snapshot exceeding 10 MB returns 413 SNAPSHOT_TOO_LARGE (Content-Length and streaming)', async () => {
  // Case A: declared Content-Length > 10 MB
  const h1 = makeHarness({
    remoteFileContent: '{}',
    remoteContentLengthOverride: MAX_SNAPSHOT_BYTES + 100,
  });
  try {
    const { cookiePair } = await h1.completeLogin('drive', '/');
    const res = await h1.app.inject({
      method: 'GET',
      url: '/api/sync/drive/preview',
      headers: { cookie: cookiePair },
    });
    assert.equal(res.statusCode, 413);
    assert.equal(res.json().error, 'SNAPSHOT_TOO_LARGE');
  } finally {
    await h1.close();
  }

  // Case B: streamed body > 10 MB without Content-Length header
  const h2 = makeHarness({
    remoteFileContent: '{}',
    streamOversizedWithoutContentLength: true,
  });
  try {
    const { cookiePair } = await h2.completeLogin('drive', '/');
    const res = await h2.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
      payload: { strategy: 'restore_drive' },
    });
    assert.equal(res.statusCode, 413);
    assert.equal(res.json().error, 'SNAPSHOT_TOO_LARGE');
  } finally {
    await h2.close();
  }
});

test('corrupt remote snapshot or FK-violating snapshot returns 409 SNAPSHOT_CORRUPT and preserves local SQLite', async () => {
  // Case A: tampered checksum
  const badChecksum = JSON.stringify({
    schemaVersion: 1,
    exportedAt: '2026-06-10T00:00:00Z',
    checksumSha256: 'f'.repeat(64),
    data: { sessions: [], attempts: [], questionResults: [], learnerState: [] },
  });
  const h1 = makeHarness({ remoteFileContent: badChecksum });
  try {
    h1.store.setLearnerState('study:progress', { pathId: 'keep-me', done: [1] });
    const { cookiePair } = await h1.completeLogin('drive', '/');
    const accountId1 = h1.store.getAuthSession(sha256Hex(cookiePair.replace('cka_session=', '')))!.accountId;
    const res = await h1.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
      payload: { strategy: 'restore_drive' },
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, 'SNAPSHOT_CORRUPT');
    assert.equal(res.json().reason, 'CHECKSUM_OR_SCHEMA_INVALID');
    assert.deepEqual(h1.store.getLearnerState(`account:${accountId1}:study:progress`), { pathId: 'keep-me', done: [1] });
  } finally {
    await h1.close();
  }

  // Case B: valid checksum but broken FK inside questionResults -> full BEGIN IMMEDIATE rollback!
  const fkBrokenData: SyncSnapshotData = {
    sessions: [],
    attempts: [],
    questionResults: [
      {
        attemptId: 'missing-attempt-id',
        questionNumber: 1,
        awarded: 7,
        points: 7,
        score: 100,
        passed: 1,
        report: sampleReport,
        suggestion: null,
      },
    ],
    learnerState: [
      { key: 'study:progress', value: JSON.stringify({ pathId: 'overwritten', done: [99] }), updatedAt: '2026-06-10T00:00:00Z' },
    ],
  };
  const fkBrokenSnap = JSON.stringify({
    schemaVersion: 1,
    exportedAt: '2026-06-10T00:00:00Z',
    checksumSha256: computeSnapshotChecksum(fkBrokenData),
    data: fkBrokenData,
  });

  const h2 = makeHarness({ remoteFileContent: fkBrokenSnap });
  try {
    h2.store.createSession({
      id: 'local-intact',
      kind: 'exercise',
      status: 'completed',
      createdAt: '2026-06-01T00:00:00Z',
      updatedAt: '2026-06-01T01:00:00Z',
    });
    h2.store.setLearnerState('study:progress', { pathId: 'original', done: [7] });

    const { cookiePair } = await h2.completeLogin('drive', '/');
    const accountId2 = h2.store.getAuthSession(sha256Hex(cookiePair.replace('cka_session=', '')))!.accountId;
    const res = await h2.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
      payload: { strategy: 'restore_drive' },
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, 'SNAPSHOT_CORRUPT');
    assert.equal(res.json().reason, 'SNAPSHOT_INTEGRITY_CONFLICT');

    // Original local rows are 100% preserved by transaction rollback
    assert.equal(h2.store.getSession('local-intact')?.status, 'completed');
    assert.deepEqual(h2.store.getLearnerState(`account:${accountId2}:study:progress`), { pathId: 'original', done: [7] });
  } finally {
    await h2.close();
  }
});

// ---------------------------------------------------------------------------
// 6. QA Regression Tests: Network 502, Upstream 403/401, returnTo #fragment, main.ts store wiring
// ---------------------------------------------------------------------------

test('upstream network/fetch/timeout errors return 502 DRIVE_UPSTREAM_ERROR (never 409 SNAPSHOT_CORRUPT)', async () => {
  const h = makeHarness();
  try {
    h.store.setLearnerState('study:progress', { pathId: 'foundations', done: [1, 2] });
    const { cookiePair } = await h.completeLogin('drive', '/#settings');

    // Initialize sync while online so /sync is enabled
    const initOk = await h.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
      payload: { strategy: 'upload_local' },
    });
    assert.equal(initOk.statusCode, 200);

    const networkErrors: { label: string; err: Error }[] = [
      { label: 'TypeError fetch failed', err: new TypeError('fetch failed') },
      { label: 'AbortError', err: Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }) },
      { label: 'DOMException TimeoutError', err: new DOMException('The operation was aborted due to timeout', 'TimeoutError') },
      { label: 'ECONNREFUSED code', err: Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' }) },
      { label: 'ETIMEDOUT cause', err: new Error('request failed', { cause: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) }) },
      { label: 'DRIVE_UPSTREAM_ERROR code', err: Object.assign(new Error('upstream down'), { code: 'DRIVE_UPSTREAM_ERROR' }) },
    ];

    for (const { label, err } of networkErrors) {
      h.setDriveNetworkError(err);

      const previewRes = await h.app.inject({
        method: 'GET',
        url: '/api/sync/drive/preview',
        headers: { cookie: cookiePair },
      });
      assert.equal(previewRes.statusCode, 502, `preview (${label}) must return 502, not 409`);
      assert.equal(previewRes.json().error, 'DRIVE_UPSTREAM_ERROR');

      const initRes = await h.app.inject({
        method: 'POST',
        url: '/api/sync/drive/init',
        headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
        payload: { strategy: 'merge' },
      });
      assert.equal(initRes.statusCode, 502, `init (${label}) must return 502, not 409`);
      assert.equal(initRes.json().error, 'DRIVE_UPSTREAM_ERROR');

      const syncRes = await h.app.inject({
        method: 'POST',
        url: '/api/sync/drive/sync',
        headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
        payload: { direction: 'merge' },
      });
      assert.equal(syncRes.statusCode, 502, `sync (${label}) must return 502, not 409`);
      assert.equal(syncRes.json().error, 'DRIVE_UPSTREAM_ERROR');
    }

    // Network error during token refresh (when access token is expired) also returns 502 DRIVE_UPSTREAM_ERROR
    h.setDriveNetworkError(null);
    h.setTokenRefreshNetworkError(new TypeError('fetch failed: ENOTFOUND oauth2.googleapis.com'));
    h.advanceMs(3600 * 1000);
    const refreshNetErr = await h.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
      payload: { direction: 'merge' },
    });
    assert.equal(refreshNetErr.statusCode, 502);
    assert.equal(refreshNetErr.json().error, 'DRIVE_UPSTREAM_ERROR');

    // Local data remains completely intact (adopted into account scope during init upload_local)
    const accountId = h.store.getAuthSession(sha256Hex(cookiePair.replace('cka_session=', '')))!.accountId;
    assert.deepEqual(h.store.getLearnerState(`account:${accountId}:study:progress`), { pathId: 'foundations', done: [1, 2] });
  } finally {
    await h.close();
  }
});

test('upstream Drive 403 returns 403 DRIVE_SCOPE_REQUIRED (reconnect) and 401 after refresh failure returns 401 TOKEN_EXPIRED', async () => {
  const h = makeHarness();
  try {
    const { cookiePair } = await h.completeLogin('drive', '/#settings');

    // Enable Drive sync first so /sync is active
    const initOk = await h.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
      payload: { strategy: 'upload_local' },
    });
    assert.equal(initOk.statusCode, 200);

    // Simulate revoked Drive scope upstream (HTTP 403 from Google Drive)
    h.setDriveErrorStatus(403);
    for (const req of [
      { method: 'GET' as const, url: '/api/sync/drive/preview' },
      { method: 'POST' as const, url: '/api/sync/drive/init', payload: { strategy: 'merge' } },
      { method: 'POST' as const, url: '/api/sync/drive/sync', payload: { direction: 'merge' } },
      { method: 'DELETE' as const, url: '/api/sync/drive/remote' },
    ]) {
      const res = await h.app.inject({
        ...req,
        headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
      });
      assert.equal(res.statusCode, 403, `${req.method} ${req.url} must map upstream 403 to HTTP 403`);
      const body = res.json();
      assert.equal(body.error, 'DRIVE_SCOPE_REQUIRED');
      assert.match(String(body.message), /reconnect/i);
    }

    // Upstream Drive 401 followed by failed token refresh (invalid_grant) -> 401 TOKEN_EXPIRED
    h.setDriveErrorStatus(null);
    h.setRejectEveryDriveCall401(true);
    h.setFailTokenRefresh(true);
    const failed401Refresh = await h.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
      payload: { direction: 'merge' },
    });
    assert.equal(failed401Refresh.statusCode, 401);
    assert.equal(failed401Refresh.json().error, 'TOKEN_EXPIRED');

    // Upstream Drive 401 persisting even after successful token refresh -> 401 TOKEN_EXPIRED
    h.setFailTokenRefresh(false);
    const persistent401 = await h.app.inject({
      method: 'GET',
      url: '/api/sync/drive/preview',
      headers: { cookie: cookiePair },
    });
    assert.equal(persistent401.statusCode, 401);
    assert.equal(persistent401.json().error, 'TOKEN_EXPIRED');
  } finally {
    await h.close();
  }
});

test('OAuth start and callback preserve returnTo=/#settings with fragment after query params and still block open redirects', async () => {
  const h = makeHarness();
  try {
    // Profile sign-in with returnTo=/#settings -> /?auth=ok#settings
    const profileLogin = await h.completeLogin('profile', '/#settings');
    assert.equal(profileLogin.cbRes.statusCode, 302);
    assert.equal(profileLogin.cbRes.headers.location, '/?auth=ok#settings');

    // Drive incremental sign-in with returnTo=/#settings -> /?auth=drive_connected#settings
    const driveLogin = await h.completeLogin('drive', '/#settings');
    assert.equal(driveLogin.cbRes.statusCode, 302);
    assert.equal(driveLogin.cbRes.headers.location, '/?auth=drive_connected#settings');

    // Consent denied with returnTo=/#settings -> /?auth=error&reason=access_denied#settings
    const startDenied = await h.app.inject({
      method: 'GET',
      url: `/api/auth/google/start?scope=drive&returnTo=${encodeURIComponent('/#settings')}`,
    });
    assert.equal(startDenied.statusCode, 302);
    const deniedState = new URL(String(startDenied.headers.location)).searchParams.get('state')!;
    const deniedCb = await h.app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?error=access_denied&state=${encodeURIComponent(deniedState)}`,
    });
    assert.equal(deniedCb.statusCode, 302);
    assert.equal(deniedCb.headers.location, '/?auth=error&reason=access_denied#settings');

    // Open redirect with fragment (//evil.com#settings) is still rejected and normalized to '/'
    const evilLogin = await h.completeLogin('profile', '//evil.com#settings');
    assert.equal(evilLogin.cbRes.statusCode, 302);
    assert.equal(evilLogin.cbRes.headers.location, '/?auth=ok');
  } finally {
    await h.close();
  }
});

test('createMainServer wires durable store into server and closes it cleanly on app.close()', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-main-wire-'));
  const dbPath = join(dir, 'main.db');
  const encKey = randomBytes(32).toString('hex');
  const { app, store } = createMainServer({
    dbPath,
    workDir: join(dir, 'sessions'),
    logger: false,
    env: { ...process.env, CKA_PREVIEW_CALLBACK_SIGNING_SECRET: 'main-preview-callback-signing-secret-123456789' },
    authEnv: {
      GOOGLE_CLIENT_ID: 'main-client.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'main-secret',
      GOOGLE_REDIRECT_URI: 'http://localhost:5173/api/auth/google/callback',
      CKA_TOKEN_ENCRYPTION_KEY: encKey,
    },
  });
  const token = 'confirmed-test-session-token';
  const accountId = '77624f5a-1fb9-4127-b616-b06d2debaad8';
  const now = new Date().toISOString();
  store.db.prepare(`INSERT INTO auth_accounts (id,provider,provider_sub,email,scopes,access_token_enc,token_expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)`).run(accountId, 'google', 'confirmed-test-sub', 'confirmed@example.test', 'profile', 'enc', '2099-01-01T00:00:00.000Z', now, now);
  store.db.prepare('INSERT INTO auth_sessions(id,account_id,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?)').run(createHash('sha256').update(token).digest('hex'), accountId, '2099-01-01T00:00:00.000Z', now, now);
  try {
    // Auth session reports configured: true only when BOTH authEnv and store are wired
    const sessRes = await app.inject({ method: 'GET', url: '/api/auth/session' });
    assert.equal(sessRes.statusCode, 200);
    assert.equal(sessRes.json().configured, true);

    // Durable persistence works through the wired store
    const putProg = await app.inject({
      method: 'PUT',
      url: '/api/study/progress',
      headers: { cookie: `cka_session=${token}` },
      payload: { pathId: 'foundations', done: [1, 4] },
    });
    assert.equal(putProg.statusCode, 200);
    assert.deepEqual(store.getLearnerState(`account:${accountId}:study:progress`), { pathId: 'foundations', done: [1, 4] });
  } finally {
    await app.close();
  }

  // Closing the Fastify app closed the SQLite handle cleanly
  assert.throws(() => store.db.prepare('SELECT 1'), /database is not open|closed/i);
});

test('stalled Google Drive fetch triggers upstream timeout and returns 502 DRIVE_UPSTREAM_ERROR without mutating local SQLite', async () => {
  const remoteSnapshot = buildSnapshot(
    {
      sessions: [
        {
          id: 'remote-session-1',
          kind: 'exercise',
          examId: null,
          exerciseNumber: 9,
          status: 'completed',
          createdAt: '2026-06-14T00:00:00.000Z',
          startedAt: '2026-06-14T00:01:00.000Z',
          finishedAt: '2026-06-14T00:15:00.000Z',
          updatedAt: '2026-06-14T00:15:00.000Z',
        },
      ],
      attempts: [],
      questionResults: [],
      learnerState: [
        {
          key: 'study:progress',
          value: JSON.stringify({ pathId: 'remote-path', done: [9] }),
          updatedAt: '2026-06-14T00:15:00.000Z',
        },
      ],
    },
    '2026-06-14T00:15:00.000Z',
  );

  const h = makeHarness({
    driveTimeoutMs: 40,
    remoteFileContent: JSON.stringify(remoteSnapshot),
  });
  try {
    h.store.createSession({
      id: 'local-session-1',
      kind: 'exercise',
      exerciseNumber: 1,
      status: 'completed',
      createdAt: '2026-06-10T00:00:00.000Z',
      updatedAt: '2026-06-10T01:00:00.000Z',
    });
    h.store.setLearnerState('study:progress', { pathId: 'local-only', done: [1, 2] });

    const { cookiePair } = await h.completeLogin('drive', '/#settings');
    const accountId = h.store.getAuthSession(sha256Hex(cookiePair.replace('cka_session=', '')))!.accountId;

    const assertLocalUnchanged = () => {
      assert.equal(h.store.getSession('local-session-1')?.status, 'completed');
      assert.equal(h.store.getSession('remote-session-1'), null, 'remote session must not leak into local SQLite');
      assert.deepEqual(
        h.store.getLearnerState(`account:${accountId}:study:progress`),
        { pathId: 'local-only', done: [1, 2] },
      );
    };

    // 1. Stalled list/metadata on /preview -> 502 DRIVE_UPSTREAM_ERROR
    h.setStallDriveRequests(true);
    const previewRes = await h.app.inject({
      method: 'GET',
      url: '/api/sync/drive/preview',
      headers: { cookie: cookiePair },
    });
    assert.equal(previewRes.statusCode, 502);
    assert.equal(previewRes.json().error, 'DRIVE_UPSTREAM_ERROR');
    assertLocalUnchanged();

    // 2. Stalled download (alt=media) on /init restore_drive -> 502 DRIVE_UPSTREAM_ERROR, local SQLite intact
    h.setStallDriveRequests((url, method) => method === 'GET' && url.searchParams.get('alt') === 'media');
    const restoreRes = await h.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
      payload: { strategy: 'restore_drive' },
    });
    assert.equal(restoreRes.statusCode, 502);
    assert.equal(restoreRes.json().error, 'DRIVE_UPSTREAM_ERROR');
    assertLocalUnchanged();

    // 3. Stalled upload (PATCH/POST) on /init merge AFTER download succeeds -> 502 DRIVE_UPSTREAM_ERROR, local SQLite still unmutated
    h.setStallDriveRequests((url, method) => url.pathname.startsWith('/upload/drive/v3/') && (method === 'PATCH' || method === 'POST'));
    const mergeInitRes = await h.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
      payload: { strategy: 'merge' },
    });
    assert.equal(mergeInitRes.statusCode, 502);
    assert.equal(mergeInitRes.json().error, 'DRIVE_UPSTREAM_ERROR');
    assertLocalUnchanged();

    // 4. Enable sync while Drive is responsive, then stall /sync (merge, push, pull) and /remote DELETE
    h.setStallDriveRequests(null);
    const initOk = await h.app.inject({
      method: 'POST',
      url: '/api/sync/drive/init',
      headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
      payload: { strategy: 'upload_local' },
    });
    assert.equal(initOk.statusCode, 200);

    // Replace remote content with remoteSnapshot so any accidental mutation during stalled sync would be observable
    const fileId = initOk.json().driveFileId as string;
    h.driveFiles.set(fileId, {
      id: fileId,
      name: DRIVE_SNAPSHOT_FILENAME,
      content: JSON.stringify(remoteSnapshot),
      modifiedTime: '2026-06-14T00:15:00.000Z',
    });

    // Stall upload during /sync merge -> 502 DRIVE_UPSTREAM_ERROR, local SQLite unmutated
    h.setStallDriveRequests((url, method) => url.pathname.startsWith('/upload/drive/v3/') && (method === 'PATCH' || method === 'POST'));
    const syncMergeRes = await h.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
      payload: { direction: 'merge' },
    });
    assert.equal(syncMergeRes.statusCode, 502);
    assert.equal(syncMergeRes.json().error, 'DRIVE_UPSTREAM_ERROR');
    assertLocalUnchanged();

    // Stall all Drive calls during /sync pull and DELETE /remote -> 502 DRIVE_UPSTREAM_ERROR
    h.setStallDriveRequests(true);
    const syncPullRes = await h.app.inject({
      method: 'POST',
      url: '/api/sync/drive/sync',
      headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
      payload: { direction: 'pull' },
    });
    assert.equal(syncPullRes.statusCode, 502);
    assert.equal(syncPullRes.json().error, 'DRIVE_UPSTREAM_ERROR');
    assertLocalUnchanged();

    const deleteRes = await h.app.inject({
      method: 'DELETE',
      url: '/api/sync/drive/remote',
      headers: { cookie: cookiePair, origin: LOCAL_ORIGIN },
    });
    assert.equal(deleteRes.statusCode, 502);
    assert.equal(deleteRes.json().error, 'DRIVE_UPSTREAM_ERROR');
    assertLocalUnchanged();

    // Session view records clean error status and never leaks tokens
    const sessRes = await h.app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { cookie: cookiePair },
    });
    assert.equal(sessRes.statusCode, 200);
    assert.equal(sessRes.json().drive.lastStatus, 'error');
    assert.ok(!sessRes.body.includes('ya29.'));
  } finally {
    await h.close();
  }
});
