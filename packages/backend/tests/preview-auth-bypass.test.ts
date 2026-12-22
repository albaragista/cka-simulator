import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';

import {
  assertValidPreviewAuthBypassConfig,
  isAllowedPreviewBypassOrigin,
  isPreviewAuthBypassAvailable,
  parsePreviewAuthBypassFlag,
  PREVIEW_BYPASS_EMAIL,
  PREVIEW_BYPASS_NAME,
  PREVIEW_BYPASS_PROVIDER,
  PREVIEW_BYPASS_PROVIDER_SUB,
  PREVIEW_BYPASS_RATE_LIMIT,
  PREVIEW_BYPASS_SESSION_MAX_AGE_SECONDS,
  PREVIEW_BYPASS_SESSION_TTL_MS,
  PREVIEW_BYPASS_TOKEN_EXPIRES_AT,
} from '../src/auth/previewBypass.ts';
import { createCliServer } from '../src/cli.ts';
import { loadContent, defaultContentDir } from '../src/content.ts';
import { sha256Hex } from '../src/crypto.ts';
import { hashPassphrase } from '../src/lockscreen.ts';
import { createMainServer } from '../src/main.ts';
import {
  createPreviewMockClusterClient,
  createPreviewMockPty,
  PreviewMockClusterManager,
} from '../src/previewMockRunner.ts';
import { buildServer } from '../src/server.ts';
import { SessionManager } from '../src/sessions.ts';
import type { CommandRunner } from '../src/shell.ts';
import { openStore } from '../src/store.ts';
import {
  LEGACY_PROD_ORIGIN,
  PROD_ORIGIN,
  TopologyFakeNeonPgPool,
  buildBoundaryEnv,
  expectWsUpgradeRejected,
} from './topology/acceptance-fixtures.ts';

const CONTENT = loadContent(defaultContentDir());

function extractCookiePair(setCookieHeader: string | string[] | undefined, name = 'cka_session'): string {
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  const found = list.find((c) => c.startsWith(`${name}=`));
  assert.ok(found, `Expected Set-Cookie header for ${name}, got: ${JSON.stringify(setCookieHeader)}`);
  return found.split(';', 1)[0]!;
}

function makeLocalMockServer(options: {
  authEnv?: Record<string, string | undefined>;
  dbPath?: string;
  now?: () => Date;
  productionBoundary?: Parameters<typeof buildServer>[0]['productionBoundary'];
  lockscreenEnv?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  terminalAdminConfig?: Parameters<typeof buildServer>[0]['terminalAdminConfig'];
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cka-preview-bypass-'));
  const store = openStore(options.dbPath ?? join(dir, 'sim.db'));
  const clusters = new PreviewMockClusterManager();
  const sessions = new SessionManager({
    clusters,
    content: CONTENT,
    makeClient: (handle) => createPreviewMockClusterClient(handle),
    store,
    virtualWorkspace: true,
    now: options.now,
  });
  const app = buildServer({
    content: CONTENT,
    sessions,
    store,
    authEnv: options.authEnv,
    authNow: options.now,
    lockscreenEnv: options.lockscreenEnv,
    productionBoundary: options.productionBoundary,
    fetchFn: options.fetchFn,
    createPty: createPreviewMockPty,
    previewMockRunner: options.authEnv?.CKA_ENVIRONMENT === 'preview' && options.authEnv?.CKA_PREVIEW_MOCK_RUNNER === 'true',
    webDistDir: null,
    logger: false,
    terminalAdminConfig: options.terminalAdminConfig,
  });
  return {
    app,
    store,
    sessions,
    dir,
    async close() {
      await app.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Startup & Production Fail-Closed Guards (US-4)
// ---------------------------------------------------------------------------

test('US-4 startup guard: parsePreviewAuthBypassFlag rejects invalid values and accepts true/false/empty/unset', () => {
  assert.equal(parsePreviewAuthBypassFlag(undefined), null);
  assert.equal(parsePreviewAuthBypassFlag(''), null);
  assert.equal(parsePreviewAuthBypassFlag('   '), null);
  assert.equal(parsePreviewAuthBypassFlag('true'), true);
  assert.equal(parsePreviewAuthBypassFlag('false'), false);

  for (const invalid of ['1', '0', 'yes', 'no', 'enabled', 'TRUE', 'FALSE', 'true ']) {
    assert.throws(
      () => parsePreviewAuthBypassFlag(invalid),
      /CKA_PREVIEW_AUTH_BYPASS/,
      `Expected invalid value "${invalid}" to throw`,
    );
  }
});

test('US-4 startup guard: createMainServer, createCliServer, and buildServer refuse to boot when CKA_PREVIEW_AUTH_BYPASS=true is combined with any Production signal or invalid value', async () => {
  const prodEnv = buildBoundaryEnv('production');
  const invalidEnvCases: Array<{ name: string; env: NodeJS.ProcessEnv }> = [
    {
      name: 'invalid CKA_PREVIEW_AUTH_BYPASS=yes',
      env: { CKA_PREVIEW_AUTH_BYPASS: 'yes' },
    },
    {
      name: 'invalid CKA_PREVIEW_AUTH_BYPASS=1',
      env: { CKA_PREVIEW_AUTH_BYPASS: '1' },
    },
    {
      name: 'CKA_PREVIEW_AUTH_BYPASS=true + CKA_ENVIRONMENT=production',
      env: { ...prodEnv, CKA_PREVIEW_AUTH_BYPASS: 'true' },
    },
    {
      name: 'CKA_PREVIEW_AUTH_BYPASS=true + CKA_PRODUCTION_BOUNDARY=true (no preview mock)',
      env: { CKA_PRODUCTION_BOUNDARY: 'true', CKA_PREVIEW_AUTH_BYPASS: 'true' },
    },
    {
      name: 'CKA_PREVIEW_AUTH_BYPASS=true + CKA_PUBLIC_MODE=true without CKA_ENVIRONMENT=preview',
      env: {
        CKA_PUBLIC_MODE: 'true',
        CKA_AUTH_ALLOWED_EMAILS: 'owner@example.com',
        CKA_PREVIEW_AUTH_BYPASS: 'true',
      },
    },
  ];

  for (const tc of invalidEnvCases) {
    assert.throws(
      () => createMainServer({ env: tc.env, logger: false, webDistDir: null }),
      /CKA_PREVIEW_AUTH_BYPASS/,
      `createMainServer must throw for: ${tc.name}`,
    );
    await assert.rejects(
      () => createCliServer({ env: tc.env, skipKubectlDetection: true, logger: false, webDistDir: null }),
      /CKA_PREVIEW_AUTH_BYPASS/,
      `createCliServer must throw for: ${tc.name}`,
    );
  }

  // buildServer directly rejects CKA_PREVIEW_AUTH_BYPASS=true with productionBoundary.environment === 'production'
  assert.throws(() => {
    assertValidPreviewAuthBypassConfig(
      { CKA_PREVIEW_AUTH_BYPASS: 'true' },
      { boundaryEnvironment: 'production' },
    );
  }, /CKA_PREVIEW_AUTH_BYPASS=true is forbidden/);

  const dir = mkdtempSync(join(tmpdir(), 'cka-prod-build-'));
  const store = openStore(join(dir, 'sim.db'));
  try {
    const clusters = new PreviewMockClusterManager();
    const sessions = new SessionManager({
      clusters,
      content: CONTENT,
      makeClient: (h) => createPreviewMockClusterClient(h),
      store,
      virtualWorkspace: true,
    });
    assert.throws(
      () =>
        buildServer({
          content: CONTENT,
          sessions,
          store,
          authEnv: { CKA_PREVIEW_AUTH_BYPASS: 'true' },
          productionBoundary: {
            jobs: { create: () => { throw new Error('unused'); }, get: () => undefined, transition: () => { throw new Error('unused'); } },
            runnerVerifier: { verify: () => { throw new Error('unused'); } },
            callbackVerifier: { verify: () => { throw new Error('unused'); } },
            tickets: { issue: () => 't', redeem: () => ({ accountId: 'a', sessionId: 's' }) },
            environment: 'production',
          },
          webDistDir: null,
        }),
      /CKA_PREVIEW_AUTH_BYPASS/,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('US-4 request-time predicate: hard-disabled on Production, DuckDNS hostname, kill-switch false, and normal local post-merge', () => {
  // Normal local post-merge (unset flags) -> false
  assert.equal(isPreviewAuthBypassAvailable({ headers: { host: '127.0.0.1:5174' } }, {}), false);

  // Explicit operator kill-switch -> false even when CKA_ENVIRONMENT=preview
  assert.equal(
    isPreviewAuthBypassAvailable(
      { headers: { host: 'cka-preview.vercel.app' } },
      { CKA_ENVIRONMENT: 'preview', CKA_PREVIEW_AUTH_BYPASS: 'false' },
    ),
    false,
  );

  // Production env / boundary -> false
  assert.equal(
    isPreviewAuthBypassAvailable(
      { headers: { host: 'cka-preview.vercel.app' } },
      { CKA_ENVIRONMENT: 'production' },
    ),
    false,
  );
  assert.equal(
    isPreviewAuthBypassAvailable(
      { headers: { host: 'cka-preview.vercel.app' } },
      { CKA_ENVIRONMENT: 'preview' },
      { environment: 'production' },
    ),
    false,
  );

  // Any header resolving to primary cka-simulator.just-abay.com OR legacy cka-simulator.duckdns.org -> false even when preview flag is set
  for (const headers of [
    { host: 'cka-simulator.just-abay.com' },
    { host: 'CKA-SIMULATOR.JUST-ABAY.COM:443' },
    { 'x-forwarded-host': 'cka-simulator.just-abay.com' },
    { 'x-forwarded-host': 'proxy.internal, cka-simulator.just-abay.com:443' },
    { origin: 'https://cka-simulator.just-abay.com' },
    { referer: 'https://cka-simulator.just-abay.com/settings' },
    { host: 'cka-simulator.duckdns.org' },
    { host: 'CKA-SIMULATOR.DUCKDNS.ORG:443' },
    { 'x-forwarded-host': 'cka-simulator.duckdns.org' },
    { 'x-forwarded-host': 'proxy.internal, cka-simulator.duckdns.org:443' },
    { origin: 'https://cka-simulator.duckdns.org' },
    { referer: 'https://cka-simulator.duckdns.org/settings' },
  ]) {
    assert.equal(
      isPreviewAuthBypassAvailable({ headers }, { CKA_ENVIRONMENT: 'preview', CKA_PREVIEW_AUTH_BYPASS: 'true' }),
      false,
      `Production header ${JSON.stringify(headers)} must force previewBypassAvailable=false`,
    );
  }

  // Positive cases: CKA_ENVIRONMENT=preview or CKA_PREVIEW_AUTH_BYPASS=true on non-prod host
  assert.equal(
    isPreviewAuthBypassAvailable({ headers: { host: '127.0.0.1:5174' } }, { CKA_PREVIEW_AUTH_BYPASS: 'true' }),
    true,
  );
  assert.equal(
    isPreviewAuthBypassAvailable(
      { headers: { host: 'cka-preview.vercel.app' } },
      { CKA_ENVIRONMENT: 'preview', CKA_PUBLIC_MODE: 'true' },
    ),
    true,
  );
});

// ---------------------------------------------------------------------------
// 2. PBG-EDGE-01 (Strict CSRF + Loopback Host + Sec-Fetch-Site) & Rate Limit & Lock Screen Ordering
// ---------------------------------------------------------------------------

test('PBG-EDGE-01: strict Origin, Host, and Sec-Fetch-Site validation blocks Referer-only, null, same-site, cross-site, api.trycloudflare.com, mismatched host, and DNS rebinding', async () => {
  // Unit checks for isAllowedPreviewBypassOrigin
  const allowed = new Set<string>(['https://cka-sigma.vercel.app']);

  // Loopback Origin + loopback Host -> allowed
  assert.equal(
    isAllowedPreviewBypassOrigin(
      { origin: 'http://127.0.0.1:5173', host: '127.0.0.1:5174', 'sec-fetch-site': 'same-origin' },
      allowed,
      { CKA_PREVIEW_AUTH_BYPASS: 'true' },
    ),
    true,
  );
  // DNS rebinding: loopback Origin + non-loopback Host -> rejected!
  assert.equal(
    isAllowedPreviewBypassOrigin(
      { origin: 'http://127.0.0.1:5173', host: 'evil.example' },
      allowed,
      { CKA_PREVIEW_AUTH_BYPASS: 'true' },
    ),
    false,
  );
  // Missing Origin with Referer fallback -> rejected!
  assert.equal(
    isAllowedPreviewBypassOrigin(
      { referer: 'http://127.0.0.1:5173/', host: '127.0.0.1:5174' },
      allowed,
      { CKA_PREVIEW_AUTH_BYPASS: 'true' },
    ),
    false,
  );
  // Sec-Fetch-Site: same-site or cross-site -> rejected!
  for (const sfs of ['cross-site', 'same-site', 'Same-Site', 'CROSS-SITE']) {
    assert.equal(
      isAllowedPreviewBypassOrigin(
        {
          origin: 'https://foo-bar-baz.trycloudflare.com',
          host: 'foo-bar-baz.trycloudflare.com',
          'sec-fetch-site': sfs,
        },
        allowed,
        { CKA_ENVIRONMENT: 'preview' },
      ),
      false,
      `Sec-Fetch-Site: ${sfs} must be rejected`,
    );
  }
  // Trusted proxy (VERCEL=1) accepts matching X-Forwarded-Host; untrusted ignores spoofed X-Forwarded-Host
  assert.equal(
    isAllowedPreviewBypassOrigin(
      {
        origin: 'https://cka-preview-123.vercel.app',
        host: '127.0.0.1:5174',
        'x-forwarded-host': 'cka-preview-123.vercel.app',
      },
      new Set(),
      { CKA_ENVIRONMENT: 'preview', VERCEL: '1' },
    ),
    true,
  );
  assert.equal(
    isAllowedPreviewBypassOrigin(
      {
        origin: 'https://attacker.vercel.app',
        host: 'cka-preview-123.vercel.app',
        'x-forwarded-host': 'attacker.vercel.app',
      },
      new Set(),
      { CKA_ENVIRONMENT: 'preview' },
    ),
    false,
  );

  // HTTP integration tests against POST /api/auth/preview-bypass
  let nowMs = Date.parse('2026-12-19T08:00:00.000Z');
  const h = makeLocalMockServer({
    authEnv: { CKA_PREVIEW_AUTH_BYPASS: 'true' },
    now: () => new Date(nowMs),
  });
  try {
    const rejectedCases: Array<{ name: string; headers: Record<string, string> }> = [
      { name: 'missing Origin (no Referer)', headers: { host: '127.0.0.1:5174' } },
      { name: 'missing Origin with Referer fallback', headers: { host: '127.0.0.1:5174', referer: 'http://127.0.0.1:5173/' } },
      { name: 'Origin: null', headers: { host: '127.0.0.1:5174', origin: 'null' } },
      { name: 'Origin: https://evil.example', headers: { host: 'evil.example', origin: 'https://evil.example' } },
      { name: 'Origin: https://api.trycloudflare.com', headers: { host: 'api.trycloudflare.com', origin: 'https://api.trycloudflare.com' } },
      { name: 'multi-label trycloudflare', headers: { host: 'a.b.trycloudflare.com', origin: 'https://a.b.trycloudflare.com' } },
      { name: 'mismatched dynamic trycloudflare vs Host', headers: { host: 'other-host.trycloudflare.com', origin: 'https://foo-bar-baz.trycloudflare.com' } },
      { name: 'mismatched dynamic vercel vs Host', headers: { host: 'other-app.vercel.app', origin: 'https://cka-preview-123.vercel.app' } },
      { name: 'Sec-Fetch-Site: same-site', headers: { host: 'foo-bar-baz.trycloudflare.com', origin: 'https://foo-bar-baz.trycloudflare.com', 'sec-fetch-site': 'same-site' } },
      { name: 'Sec-Fetch-Site: cross-site', headers: { host: '127.0.0.1:5174', origin: 'http://127.0.0.1:5173', 'sec-fetch-site': 'cross-site' } },
      { name: 'DNS-rebinding loopback Origin + non-loopback Host', headers: { host: 'evil.example', origin: 'http://127.0.0.1:5173' } },
    ];

    for (const tc of rejectedCases) {
      const res = await h.app.inject({
        method: 'POST',
        url: '/api/auth/preview-bypass',
        headers: tc.headers,
      });
      assert.equal(res.statusCode, 403, `Expected 403 for ${tc.name}, got ${res.statusCode}: ${res.body}`);
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(res.json().error, 'CSRF_FORBIDDEN', `Expected CSRF_FORBIDDEN for ${tc.name}`);
    }

    // Primary and legacy Production hostnames fail with PREVIEW_BYPASS_DISABLED (403)
    for (const prodHeaders of [
      { host: 'cka-simulator.just-abay.com', origin: PROD_ORIGIN },
      { host: 'cka-simulator.duckdns.org', origin: LEGACY_PROD_ORIGIN },
    ]) {
      const prodRes = await h.app.inject({
        method: 'POST',
        url: '/api/auth/preview-bypass',
        headers: prodHeaders,
      });
      assert.equal(prodRes.statusCode, 403);
      assert.equal(prodRes.json().error, 'PREVIEW_BYPASS_DISABLED');
    }

    // Valid loopback (Stage 4 proxy): plain HTTP -> no Secure attribute, Max-Age=7200
    const loopbackRes = await h.app.inject({
      method: 'POST',
      url: '/api/auth/preview-bypass',
      headers: { host: '127.0.0.1:5174', origin: 'http://127.0.0.1:5173', 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(loopbackRes.statusCode, 200);
    assert.equal(loopbackRes.headers['cache-control'], 'no-store');
    const setCookiePlain = String(loopbackRes.headers['set-cookie']);
    assert.match(setCookiePlain, /^cka_session=[^;]+; HttpOnly; SameSite=Lax; Path=\/; Max-Age=7200$/);

    // PBG-EDGE-03: verify 2h DB expiry and prior session rotation on re-mint
    const firstRawToken = extractCookiePair(loopbackRes.headers['set-cookie']).replace('cka_session=', '');
    const firstHash = sha256Hex(firstRawToken);
    const firstRow = h.store.getAuthSession(firstHash);
    assert.ok(firstRow, 'first preview session must exist in store');
    assert.equal(Date.parse(firstRow.expiresAt), nowMs + PREVIEW_BYPASS_SESSION_TTL_MS);

    // Valid same-host trycloudflare HTTPS -> sets Secure attribute and rotates prior cka_session row
    const cfRes = await h.app.inject({
      method: 'POST',
      url: '/api/auth/preview-bypass',
      headers: {
        host: 'foo-bar-baz.trycloudflare.com',
        origin: 'https://foo-bar-baz.trycloudflare.com',
        'x-forwarded-proto': 'https',
        cookie: `cka_session=${firstRawToken}`,
      },
    });
    assert.equal(cfRes.statusCode, 200);
    assert.match(String(cfRes.headers['set-cookie']), /^cka_session=[^;]+; HttpOnly; SameSite=Lax; Path=\/; Max-Age=7200; Secure$/);
    assert.equal(h.store.getAuthSession(firstHash), null, 'prior cka_session row must be rotated/deleted');

    // Valid same-host dynamic vercel.app HTTPS
    const vercelRes = await h.app.inject({
      method: 'POST',
      url: '/api/auth/preview-bypass',
      headers: {
        host: 'cka-preview-123.vercel.app',
        origin: 'https://cka-preview-123.vercel.app',
        'x-forwarded-proto': 'https',
      },
    });
    assert.equal(vercelRes.statusCode, 200);
    assert.match(String(vercelRes.headers['set-cookie']), /Max-Age=7200; Secure$/);

    // Rate limit burst: we already sent 3 valid requests in this minute; send up to PREVIEW_BYPASS_RATE_LIMIT
    for (let i = 3; i < PREVIEW_BYPASS_RATE_LIMIT; i += 1) {
      const okRes = await h.app.inject({
        method: 'POST',
        url: '/api/auth/preview-bypass',
        headers: { host: '127.0.0.1:5174', origin: 'http://127.0.0.1:5173' },
      });
      assert.equal(okRes.statusCode, 200, `Request #${i + 1} within limit must succeed`);
    }
    const limitedRes = await h.app.inject({
      method: 'POST',
      url: '/api/auth/preview-bypass',
      headers: { host: '127.0.0.1:5174', origin: 'http://127.0.0.1:5173' },
    });
    assert.equal(limitedRes.statusCode, 429);
    assert.equal(limitedRes.json().error, 'RATE_LIMITED');
    assert.ok(Number(limitedRes.headers['retry-after']) >= 1, '429 must include Retry-After header');
  } finally {
    await h.close();
  }
});

test('Lock Screen 423 ordering: POST /api/auth/preview-bypass is blocked by 423 LOCKSCREEN_REQUIRED before minting or consuming rate limit', async () => {
  const passphrase = 'test-preview-lockscreen-passphrase-2026!';
  const passphraseHash = await hashPassphrase(passphrase);
  const lockscreenEnv: NodeJS.ProcessEnv = {
    CKA_LOCKSCREEN_ENABLED: 'true',
    CKA_LOCKSCREEN_PASSPHRASE_HASH: passphraseHash,
    CKA_LOCKSCREEN_SIGNING_SECRET: 'L'.repeat(40),
  };

  const h = makeLocalMockServer({
    authEnv: { CKA_PREVIEW_AUTH_BYPASS: 'true' },
    lockscreenEnv,
  });
  try {
    // 1. Without cka_unlock -> 423 LOCKSCREEN_REQUIRED (never mints session or sets cka_session)
    for (let i = 0; i < PREVIEW_BYPASS_RATE_LIMIT + 2; i += 1) {
      const locked = await h.app.inject({
        method: 'POST',
        url: '/api/auth/preview-bypass',
        headers: { host: '127.0.0.1:5174', origin: 'http://127.0.0.1:5173' },
      });
      assert.equal(locked.statusCode, 423);
      assert.equal(locked.json().error, 'LOCKSCREEN_REQUIRED');
      assert.equal(locked.headers['set-cookie'], undefined);
    }

    // 2. Unlock Lock Screen -> now POST /api/auth/preview-bypass succeeds 200 (rate limit untouched while locked!)
    const unlock = await h.app.inject({
      method: 'POST',
      url: '/api/lockscreen/unlock',
      headers: { host: '127.0.0.1:5174', origin: 'http://127.0.0.1:5173' },
      payload: { passphrase },
    });
    assert.equal(unlock.statusCode, 200);
    const unlockCookie = extractCookiePair(unlock.headers['set-cookie'], 'cka_unlock');

    const bypass = await h.app.inject({
      method: 'POST',
      url: '/api/auth/preview-bypass',
      headers: {
        host: '127.0.0.1:5174',
        origin: 'http://127.0.0.1:5173',
        cookie: unlockCookie,
      },
    });
    assert.equal(bypass.statusCode, 200);
    assert.equal(bypass.json().authenticated, true);
    assert.equal(bypass.json().isPreviewBypass, true);
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// 3. Stage 4 Local SQLite Isolation, PBG-EDGE-02, PBG-EDGE-03, PBG-EDGE-04
// ---------------------------------------------------------------------------

test('US-3 + PBG-EDGE-02/03/04: Stage 4 SQLite preview bypass with unconfigured OAuth leaves cloned acct_1 100% untouched, blocks Drive 403 before OAuth config check, logs out cleanly, and auto-deletes session on post-merge', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-stage4-cloned-'));
  const dbPath = join(dir, 'cloned.db');
  const nowIso = '2026-12-19T08:00:00.000Z';

  // Seed cloned SQLite mimicking local developer DB: real Google acct_1 + 51 sessions + ownerless pre-login rows
  {
    const seedStore = openStore(dbPath);
    const acct1 = seedStore.upsertAuthAccount({
      provider: 'google',
      providerSub: 'google-real-owner-sub-1',
      email: 'agista.owner@gmail.com',
      name: 'Agista Owner',
      pictureUrl: 'https://example.test/avatar.png',
      scopes: 'openid email profile https://www.googleapis.com/auth/drive.appdata',
      accessTokenEnc: 'enc-v1:super-secret-access-token',
      refreshTokenEnc: 'enc-v1:super-secret-refresh-token',
      tokenExpiresAt: '2026-12-20T00:00:00.000Z',
      nowIso,
    });
    for (let i = 1; i <= 51; i += 1) {
      seedStore.createSession({
        id: `acct1-session-${i}`,
        accountId: acct1.id,
        kind: 'exercise',
        exerciseNumber: (i % 10) + 1,
        status: i === 51 ? 'paused' : 'completed',
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }
    seedStore.setLearnerState(`account:${acct1.id}:study:profile`, { hoursRemaining: 42 }, nowIso);
    // Also seed an ownerless pre-login session to verify ZERO adoption occurs during preview bypass
    seedStore.createSession({
      id: 'ownerless-local-session-1',
      accountId: null,
      kind: 'exercise',
      exerciseNumber: 1,
      status: 'completed',
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    seedStore.close();
  }

  let revokeFetchCalls = 0;
  const trackingFetch: typeof fetch = async () => {
    revokeFetchCalls += 1;
    throw new Error('Unexpected outbound fetch during preview bypass');
  };

  // Phase A: Stage 4 preview (CKA_PREVIEW_AUTH_BYPASS=true, Google OAuth completely unconfigured)
  let mintedCookie = '';
  let mintedTokenHash = '';
  let previewSessionId = '';
  const stage4 = makeLocalMockServer({
    dbPath,
    authEnv: {
      CKA_PREVIEW_AUTH_BYPASS: 'true',
      GOOGLE_CLIENT_ID: '',
      GOOGLE_CLIENT_SECRET: '',
      GOOGLE_REDIRECT_URI: '',
      CKA_TOKEN_ENCRYPTION_KEY: '',
    },
    fetchFn: trackingFetch,
  });

  try {
    // 1. Unauthenticated GET /api/auth/session reports configured: false, previewBypassAvailable: true
    const preSess = await stage4.app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { host: '127.0.0.1:5174' },
    });
    assert.equal(preSess.statusCode, 200);
    assert.equal(preSess.json().configured, false);
    assert.equal(preSess.json().authenticated, false);
    assert.equal(preSess.json().previewBypassAvailable, true);
    assert.equal(preSess.json().isPreviewBypass, false);

    // 2. POST /api/auth/preview-bypass succeeds even with unconfigured OAuth
    const bypassRes = await stage4.app.inject({
      method: 'POST',
      url: '/api/auth/preview-bypass',
      headers: { host: '127.0.0.1:5174', origin: 'http://127.0.0.1:5173' },
    });
    assert.equal(bypassRes.statusCode, 200);
    const bypassJson = bypassRes.json();
    assert.equal(bypassJson.configured, false);
    assert.equal(bypassJson.authenticated, true);
    assert.equal(bypassJson.previewBypassAvailable, true);
    assert.equal(bypassJson.isPreviewBypass, true);
    assert.equal(bypassJson.user.email, PREVIEW_BYPASS_EMAIL);
    assert.equal(bypassJson.user.name, PREVIEW_BYPASS_NAME);
    assert.equal(bypassJson.user.pictureUrl, null);
    assert.deepEqual(bypassJson.drive, {
      scopeGranted: false,
      enabled: false,
      autoSync: false,
      syncDebounceMs: 5000,
      lastSyncedAt: null,
      lastStatus: 'idle',
      lastError: null,
    });

    mintedCookie = extractCookiePair(bypassRes.headers['set-cookie']);
    mintedTokenHash = sha256Hex(mintedCookie.replace('cka_session=', ''));

    // 3. Verify GET /api/auth/session returns authenticated: true even when configured: false
    const activeSess = await stage4.app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { host: '127.0.0.1:5174', cookie: mintedCookie },
    });
    assert.equal(activeSess.statusCode, 200);
    assert.equal(activeSess.json().configured, false);
    assert.equal(activeSess.json().authenticated, true);
    assert.equal(activeSess.json().previewBypassAvailable, true);
    assert.equal(activeSess.json().isPreviewBypass, true);
    assert.equal(activeSess.json().user.email, PREVIEW_BYPASS_EMAIL);

    // 4. Verify acct_1 and ownerless rows are 100% untouched & unexposed
    const acct1After = stage4.store.db
      .prepare('SELECT * FROM auth_accounts WHERE provider_sub = ?')
      .get('google-real-owner-sub-1') as Record<string, unknown>;
    assert.equal(acct1After.email, 'agista.owner@gmail.com');
    assert.equal(acct1After.access_token_enc, 'enc-v1:super-secret-access-token');
    assert.equal(acct1After.refresh_token_enc, 'enc-v1:super-secret-refresh-token');

    const previewAcct = stage4.store.db
      .prepare('SELECT * FROM auth_accounts WHERE provider_sub = ?')
      .get(PREVIEW_BYPASS_PROVIDER_SUB) as Record<string, unknown>;
    assert.equal(previewAcct.provider, PREVIEW_BYPASS_PROVIDER);
    assert.equal(previewAcct.access_token_enc, '');
    assert.equal(previewAcct.refresh_token_enc, null);
    assert.equal(previewAcct.token_expires_at, PREVIEW_BYPASS_TOKEN_EXPIRES_AT);
    assert.notEqual(previewAcct.id, acct1After.id);

    // Ownerless session was NOT adopted by preview bypass
    assert.equal(stage4.store.getSession('ownerless-local-session-1')?.accountId, null);

    // GET /api/sessions starts isolated (0 of acct_1's 51 sessions leaked!)
    const listRes = await stage4.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { host: '127.0.0.1:5174', cookie: mintedCookie },
    });
    assert.equal(listRes.statusCode, 200);
    assert.deepEqual(listRes.json().sessions, []);

    // Direct access to acct_1's session returns 404
    const foreignRes = await stage4.app.inject({
      method: 'GET',
      url: '/api/sessions/acct1-session-1',
      headers: { host: '127.0.0.1:5174', cookie: mintedCookie },
    });
    assert.equal(foreignRes.statusCode, 404);

    // Preview user can create their own session
    const createdSess = await stage4.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { host: '127.0.0.1:5174', origin: 'http://127.0.0.1:5173', cookie: mintedCookie },
      payload: { exerciseNumber: 1 },
    });
    assert.equal(createdSess.statusCode, 201);
    previewSessionId = createdSess.json().id;
    assert.equal(stage4.store.getSession(previewSessionId)?.accountId, previewAcct.id);

    // 5. PBG-EDGE-04: ALL /api/sync/drive/* routes return 403 PREVIEW_BYPASS_NO_DRIVE BEFORE config.configured check!
    const driveRoutes: Array<{ method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; url: string; payload?: Record<string, unknown> }> = [
      { method: 'GET', url: '/api/sync/drive/preview' },
      { method: 'POST', url: '/api/sync/drive/init', payload: { strategy: 'upload_local' } },
      { method: 'POST', url: '/api/sync/drive/sync', payload: { direction: 'merge' } },
      { method: 'PATCH', url: '/api/sync/drive/settings', payload: { enabled: true } },
      { method: 'DELETE', url: '/api/sync/drive/remote' },
    ];
    for (const r of driveRoutes) {
      const res = await stage4.app.inject({
        method: r.method,
        url: r.url,
        headers: { host: '127.0.0.1:5174', origin: 'http://127.0.0.1:5173', cookie: mintedCookie },
        ...(r.payload ? { payload: r.payload } : {}),
      });
      assert.equal(res.statusCode, 403, `${r.method} ${r.url} must return 403, got ${res.statusCode}`);
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(res.json().error, 'PREVIEW_BYPASS_NO_DRIVE');
    }

    // 6. PBG-EDGE-04: POST /api/auth/logout succeeds 200 even when config.configured === false (0 decryptToken errors / 0 revoke calls)
    const logoutRes = await stage4.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { host: '127.0.0.1:5174', origin: 'http://127.0.0.1:5173', cookie: mintedCookie },
    });
    assert.equal(logoutRes.statusCode, 200);
    assert.deepEqual(logoutRes.json(), { ok: true });
    assert.match(String(logoutRes.headers['set-cookie']), /cka_session=;.*Max-Age=0/);
    assert.equal(stage4.store.getAuthSession(mintedTokenHash), null);
    assert.equal(revokeFetchCalls, 0);

    // Re-mint a fresh preview cookie so we can test PBG-EDGE-02 when switching to post-merge!
    const secondBypass = await stage4.app.inject({
      method: 'POST',
      url: '/api/auth/preview-bypass',
      headers: { host: '127.0.0.1:5174', origin: 'http://127.0.0.1:5173' },
    });
    assert.equal(secondBypass.statusCode, 200);
    mintedCookie = extractCookiePair(secondBypass.headers['set-cookie']);
    mintedTokenHash = sha256Hex(mintedCookie.replace('cka_session=', ''));
    assert.ok(stage4.store.getAuthSession(mintedTokenHash), 'fresh preview session must exist before post-merge switch');

    // Direct store.adoptUnownedLocalData for preview account must ALWAYS return false
    assert.equal(stage4.store.adoptUnownedLocalData?.(String(previewAcct.id)), false);
    assert.equal(stage4.store.getSession('ownerless-local-session-1')?.accountId, null);
  } finally {
    await stage4.app.close();
    stage4.store.close();
  }

  // Phase B: local-preview-daemon returns to post-merge (CKA_PREVIEW_AUTH_BYPASS unset!)
  // PBG-EDGE-02: stale preview cookie is rejected AND deleted from auth_sessions!
  const postMerge = makeLocalMockServer({
    dbPath,
    authEnv: {
      GOOGLE_CLIENT_ID: '',
      GOOGLE_CLIENT_SECRET: '',
      GOOGLE_REDIRECT_URI: '',
      CKA_TOKEN_ENCRYPTION_KEY: '',
    },
  });
  try {
    // 1. POST /api/auth/preview-bypass returns 403 PREVIEW_BYPASS_DISABLED
    const disabledBypass = await postMerge.app.inject({
      method: 'POST',
      url: '/api/auth/preview-bypass',
      headers: { host: '127.0.0.1:5174', origin: 'http://127.0.0.1:5173' },
    });
    assert.equal(disabledBypass.statusCode, 403);
    assert.equal(disabledBypass.json().error, 'PREVIEW_BYPASS_DISABLED');

    // 2. GET /api/auth/session with stale preview cookie rejects it AND deletes the auth_sessions row!
    assert.ok(postMerge.store.getAuthSession(mintedTokenHash), 'stale session row present prior to read');
    const staleSess = await postMerge.app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { host: '127.0.0.1:5174', cookie: mintedCookie },
    });
    assert.equal(staleSess.statusCode, 200);
    assert.equal(staleSess.json().authenticated, false);
    assert.equal(staleSess.json().previewBypassAvailable, false);
    assert.equal(staleSess.json().isPreviewBypass, false);
    assert.equal(
      postMerge.store.getAuthSession(mintedTokenHash),
      null,
      'PBG-EDGE-02: stale preview auth_sessions row must be deleted on read outside preview mode',
    );

    // 3. Re-insert a preview session row and confirm protected study route + local WS ownership reject & delete it
    const previewAcctId = (
      postMerge.store.db
        .prepare('SELECT id FROM auth_accounts WHERE provider_sub = ?')
        .get(PREVIEW_BYPASS_PROVIDER_SUB) as { id: string }
    ).id;
    postMerge.store.createAuthSession({
      id: mintedTokenHash,
      accountId: previewAcctId,
      expiresAt: '2099-01-01T00:00:00.000Z',
      createdAt: nowIso,
      lastSeenAt: nowIso,
    });
    const profileDenied = await postMerge.app.inject({
      method: 'GET',
      url: '/api/study/profile',
      headers: { host: '127.0.0.1:5174', cookie: mintedCookie },
    });
    assert.equal(profileDenied.statusCode, 401);
    assert.equal(postMerge.store.getAuthSession(mintedTokenHash), null);

    // 4. Verify local WS ownership rejects preview cookie outside preview mode AND deletes session row
    const liveSess = await postMerge.sessions.create({ exerciseNumber: 1, accountId: previewAcctId });
    postMerge.store.createAuthSession({
      id: mintedTokenHash,
      accountId: previewAcctId,
      expiresAt: '2099-01-01T00:00:00.000Z',
      createdAt: nowIso,
      lastSeenAt: nowIso,
    });
    await postMerge.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = postMerge.app.server.address();
    assert.ok(addr && typeof addr === 'object');
    await expectWsUpgradeRejected(`ws://127.0.0.1:${addr.port}/ws/terminal?session=${liveSess.id}`, {
      cookie: mintedCookie,
      origin: 'http://127.0.0.1:5173',
    });
    assert.equal(postMerge.store.getAuthSession(mintedTokenHash), null);

    // 5. Real Google owner acct_1 single-user adoption is STILL unaffected despite preview-local-learner row!
    const acct1Id = (
      postMerge.store.db
        .prepare('SELECT id FROM auth_accounts WHERE provider_sub = ?')
        .get('google-real-owner-sub-1') as { id: string }
    ).id;
    assert.equal(
      postMerge.store.adoptUnownedLocalData?.(acct1Id),
      true,
      'Real single-user Google owner must still be able to adopt ownerless local data when synthetic preview row exists',
    );
    assert.equal(postMerge.store.getSession('ownerless-local-session-1')?.accountId, acct1Id);
    // Preview user's session remains owned by previewAcctId (untouched by acct_1 adoption)
    assert.equal(postMerge.store.getSession(previewSessionId)?.accountId, previewAcctId);
  } finally {
    await postMerge.app.close();
    postMerge.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Neon Preview End-to-End Flow + Production Fail-Closed Rejection (US-3 & US-4)
// ---------------------------------------------------------------------------

test('US-3 Neon Preview E2E: preview bypass passes CKA_AUTH_ALLOWED_EMAILS gate, creates session, mints terminal ticket, connects /ws/terminal, blocks admin override & Drive, and logs out cleanly', async () => {
  const pool = new TopologyFakeNeonPgPool('cka_preview');
  const dynamicOrigin = 'https://cka-preview-123.vercel.app';
  const dynamicHost = 'cka-preview-123.vercel.app';
  const adminPassphrase = 'super-strong-admin-breakglass-passphrase!';
  const adminHash = await hashPassphrase(adminPassphrase);

  const srv = createMainServer({
    env: {
      ...buildBoundaryEnv('preview'),
      CKA_AUTH_ALLOWED_EMAILS: 'owner@example.com',
      CKA_ADMIN_EMAILS: 'owner@example.com',
      CKA_TERMINAL_ADMIN_PASSPHRASE_HASH: adminHash,
    },
    neonPoolFactory: () => pool,
    createPty: createPreviewMockPty,
    webDistDir: null,
    logger: false,
  });

  try {
    // 1. Unauthenticated GET /api/auth/session executes 0 Neon SQL and advertises previewBypassAvailable: true
    const preSess = await srv.app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { host: dynamicHost },
    });
    assert.equal(preSess.statusCode, 200);
    assert.equal(preSess.json().previewBypassAvailable, true);
    assert.equal(preSess.json().isPreviewBypass, false);
    assert.equal(pool.queries.length, 0, 'unauthenticated /api/auth/session must execute 0 Neon SQL');

    // 2. POST /api/auth/preview-bypass on dynamic same-host Vercel Preview origin mints 2h Secure session
    const bypassRes = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/preview-bypass',
      headers: { host: dynamicHost, origin: dynamicOrigin, 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(bypassRes.statusCode, 200);
    assert.match(
      String(bypassRes.headers['set-cookie']),
      new RegExp(`^cka_session=[^;]+; HttpOnly; SameSite=Lax; Path=/; Max-Age=${PREVIEW_BYPASS_SESSION_MAX_AGE_SECONDS}; Secure$`),
    );
    const cookie = extractCookiePair(bypassRes.headers['set-cookie']);
    const sessionHash = sha256Hex(cookie.replace('cka_session=', ''));

    // 3. Passes onRequest CKA_AUTH_ALLOWED_EMAILS gate even though preview@cka-simulator.local is not in allowlist
    const profilePut = await srv.app.inject({
      method: 'PUT',
      url: '/api/study/profile',
      headers: { host: dynamicHost, origin: dynamicOrigin, cookie },
      payload: { hoursRemaining: 25 },
    });
    assert.equal(profilePut.statusCode, 200);
    assert.equal(profilePut.json().profile.hoursRemaining, 25);

    // 4. Create session on dynamic preview origin
    const createSess = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { host: dynamicHost, origin: dynamicOrigin, cookie },
      payload: { exerciseNumber: 1 },
    });
    assert.equal(createSess.statusCode, 201);
    const sessionId = createSess.json().id as string;

    // 5. Does NOT grant break-glass CKA_ADMIN_EMAILS override
    const adminUnlock = await srv.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/terminal-admin-unlock`,
      headers: { host: dynamicHost, origin: dynamicOrigin, cookie },
      payload: { passphrase: adminPassphrase },
    });
    assert.equal(adminUnlock.statusCode, 403);
    assert.equal(adminUnlock.json().error, 'FORBIDDEN');

    // 6. Mint terminal ticket & connect /ws/terminal on dynamic preview origin
    const ticketRes = await srv.app.inject({
      method: 'POST',
      url: `/api/production/sessions/${sessionId}/terminal-ticket`,
      headers: { host: dynamicHost, origin: dynamicOrigin, cookie },
      payload: {},
    });
    assert.equal(ticketRes.statusCode, 201);
    const ticket = ticketRes.json().ticket as string;
    assert.ok(ticket.length > 10);

    await srv.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = srv.app.server.address();
    assert.ok(addr && typeof addr === 'object');
    const receivedFrames: string[] = [];
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/terminal?session=${sessionId}`, {
        headers: {
          host: dynamicHost,
          origin: dynamicOrigin,
          cookie,
        },
      });
      const timer = setTimeout(() => {
        ws.terminate();
        rejectPromise(new Error('Timed out waiting for terminal WS output frame'));
      }, 4000);
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'ticket', ticket }));
      });
      ws.on('message', (data) => {
        receivedFrames.push(data.toString());
        if (receivedFrames.some((f) => f.includes('admin_override') || f.includes('output'))) {
          clearTimeout(timer);
          ws.close();
          resolvePromise();
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        rejectPromise(err);
      });
    });
    assert.ok(receivedFrames.length > 0, 'Expected terminal WS to accept preview bypass ticket & emit frames');

    // 7. Drive sync routes are blocked with 403 PREVIEW_BYPASS_NO_DRIVE even when Google OAuth IS configured
    const driveRes = await srv.app.inject({
      method: 'GET',
      url: '/api/sync/drive/preview',
      headers: { host: dynamicHost, cookie },
    });
    assert.equal(driveRes.statusCode, 403);
    assert.equal(driveRes.json().error, 'PREVIEW_BYPASS_NO_DRIVE');

    // 8. Logout succeeds cleanly and deletes Neon auth_sessions row
    const logoutRes = await srv.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { host: dynamicHost, origin: dynamicOrigin, cookie },
    });
    assert.equal(logoutRes.statusCode, 200);
    assert.match(String(logoutRes.headers['set-cookie']), /cka_session=;.*Max-Age=0; Secure$/);

    const afterLogoutSess = await srv.app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { host: dynamicHost, cookie },
    });
    assert.equal(afterLogoutSess.statusCode, 200);
    assert.equal(afterLogoutSess.json().authenticated, false);

    const afterLogoutApi = await srv.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { host: dynamicHost, cookie },
    });
    assert.equal(afterLogoutApi.statusCode, 401);

    // Verify session row was deleted in Neon fake pool
    const sessionSelect = await pool.query('SELECT * FROM "cka_preview"."auth_sessions"');
    assert.equal(
      sessionSelect.rows.some((r) => r.id === sessionHash),
      false,
      'Logged out preview session must be deleted from Neon',
    );
  } finally {
    await srv.app.close();
  }
});

test('US-4 + PBG-EDGE-02 Production Neon isolation: preview bypass disabled (0 SQL), and pre-existing preview cookie is rejected & deleted across /api/auth/session, /api/sessions, terminal-ticket, and /ws/terminal', async () => {
  const pool = new TopologyFakeNeonPgPool('cka_production');
  const workDir = mkdtempSync(join(tmpdir(), 'cka-prod-work-'));
  const fakeRunner: CommandRunner = {
    async run(command, args) {
      if (command === 'kind' && args[0] === 'get' && args[1] === 'kubeconfig') {
        return { code: 0, stdout: 'apiVersion: v1\nkind: Config\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const srv = createMainServer({
    env: buildBoundaryEnv('production'),
    neonPoolFactory: () => pool,
    runner: fakeRunner,
    workDir,
    sweepOrphanSandboxesOnStartup: false,
    createPty: createPreviewMockPty,
    webDistDir: null,
    logger: false,
  });

  try {
    // 1. GET /api/auth/session -> previewBypassAvailable: false, 0 SQL (primary + legacy host)
    for (const prodHost of ['cka-simulator.just-abay.com', 'cka-simulator.duckdns.org']) {
      const sessRes = await srv.app.inject({
        method: 'GET',
        url: '/api/auth/session',
        headers: { host: prodHost },
      });
      assert.equal(sessRes.statusCode, 200);
      assert.equal(sessRes.json().previewBypassAvailable, false);
      assert.equal(sessRes.json().isPreviewBypass, false);
    }
    assert.equal(pool.queries.length, 0);

    // 2. POST /api/auth/preview-bypass -> 403 PREVIEW_BYPASS_DISABLED, 0 SQL (primary + legacy)
    for (const prodHeaders of [
      { host: 'cka-simulator.just-abay.com', origin: PROD_ORIGIN },
      { host: 'cka-simulator.duckdns.org', origin: LEGACY_PROD_ORIGIN },
    ]) {
      const bypassRes = await srv.app.inject({
        method: 'POST',
        url: '/api/auth/preview-bypass',
        headers: prodHeaders,
      });
      assert.equal(bypassRes.statusCode, 403);
      assert.equal(bypassRes.json().error, 'PREVIEW_BYPASS_DISABLED');
    }
    assert.equal(pool.queries.length, 0);

    // 3. Seed a forged/pre-existing provider='preview' account + session directly into Neon cka_production
    const nowIso = new Date().toISOString();
    const previewAcct = srv.store.upsertAuthAccount({
      provider: PREVIEW_BYPASS_PROVIDER,
      providerSub: PREVIEW_BYPASS_PROVIDER_SUB,
      email: PREVIEW_BYPASS_EMAIL,
      name: PREVIEW_BYPASS_NAME,
      pictureUrl: null,
      scopes: '',
      accessTokenEnc: '',
      refreshTokenEnc: null,
      tokenExpiresAt: PREVIEW_BYPASS_TOKEN_EXPIRES_AT,
      nowIso,
    });
    const seedPreviewToken = async (rawToken: string) => {
      const hash = sha256Hex(rawToken);
      srv.store.createAuthSession({
        id: hash,
        accountId: previewAcct.id,
        expiresAt: '2099-01-01T00:00:00.000Z',
        createdAt: nowIso,
        lastSeenAt: nowIso,
      });
      await srv.neonStoreSync!.flush();
      return { cookie: `cka_session=${rawToken}`, hash };
    };

    // 3a. GET /api/auth/session rejects & deletes preview session in Neon (primary + legacy host)
    for (const [suffix, prodHost] of [
      ['A', 'cka-simulator.just-abay.com'],
      ['A-legacy', 'cka-simulator.duckdns.org'],
    ] as const) {
      const tokA = await seedPreviewToken(`prod-preview-token-${suffix}`);
      const prodSessA = await srv.app.inject({
        method: 'GET',
        url: '/api/auth/session',
        headers: { host: prodHost, cookie: tokA.cookie },
      });
      assert.equal(prodSessA.statusCode, 200);
      assert.equal(prodSessA.json().authenticated, false);
      assert.equal(prodSessA.json().isPreviewBypass, false);
      const rowsAfterA = await pool.query('SELECT * FROM "cka_production"."auth_sessions"');
      assert.equal(rowsAfterA.rows.some((r) => r.id === tokA.hash), false, 'Neon auth_sessions row must be deleted');
    }

    // 3b. Protected HTTP GET /api/sessions rejects 401 & deletes preview session in Neon (primary + legacy host)
    for (const [suffix, prodHost] of [
      ['B', 'cka-simulator.just-abay.com'],
      ['B-legacy', 'cka-simulator.duckdns.org'],
    ] as const) {
      const tokB = await seedPreviewToken(`prod-preview-token-${suffix}`);
      const prodApiB = await srv.app.inject({
        method: 'GET',
        url: '/api/sessions',
        headers: { host: prodHost, cookie: tokB.cookie },
      });
      assert.equal(prodApiB.statusCode, 401);
      const rowsAfterB = await pool.query('SELECT * FROM "cka_production"."auth_sessions"');
      assert.equal(rowsAfterB.rows.some((r) => r.id === tokB.hash), false);
    }

    // 3c. POST /api/production/sessions/:id/terminal-ticket rejects 401 & deletes preview session in Neon
    const liveSess = await srv.sessions.create({ exerciseNumber: 1, accountId: previewAcct.id });
    await srv.neonStoreSync!.flush();
    const tokC = await seedPreviewToken('prod-preview-token-C');
    const prodTicketC = await srv.app.inject({
      method: 'POST',
      url: `/api/production/sessions/${liveSess.id}/terminal-ticket`,
      headers: { host: 'cka-simulator.just-abay.com', origin: PROD_ORIGIN, cookie: tokC.cookie },
      payload: {},
    });
    assert.equal(prodTicketC.statusCode, 401);
    const rowsAfterC = await pool.query('SELECT * FROM "cka_production"."auth_sessions"');
    assert.equal(rowsAfterC.rows.some((r) => r.id === tokC.hash), false);

    // 3d. /ws/terminal rejects upgrade & deletes preview session in Neon
    const tokD = await seedPreviewToken('prod-preview-token-D');
    await srv.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = srv.app.server.address();
    assert.ok(addr && typeof addr === 'object');
    await expectWsUpgradeRejected(`ws://127.0.0.1:${addr.port}/ws/terminal?session=${liveSess.id}`, {
      host: 'cka-simulator.just-abay.com',
      origin: PROD_ORIGIN,
      cookie: tokD.cookie,
    });
    const rowsAfterD = await pool.query('SELECT * FROM "cka_production"."auth_sessions"');
    assert.equal(rowsAfterD.rows.some((r) => r.id === tokD.hash), false);
  } finally {
    await srv.app.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('PBG-EDGE-03: CKA_PREVIEW_AUTH_BYPASS=true disables isLocalSingleUserSqliteSyncMode even on Google OAuth login (0 adoptUnownedLocalData calls)', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'pbg-edge-03-kid', alg: 'RS256', use: 'sig' };
  const clientId = 'pbg-edge-03-client.apps.googleusercontent.com';
  const encKey = randomBytes(32).toString('base64');
  let capturedNonce = '';

  const signJwt = (payload: Record<string, unknown>) => {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'pbg-edge-03-kid' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = cryptoSign('RSA-SHA256', Buffer.from(`${h}.${p}`, 'utf8'), privateKey).toString('base64url');
    return `${h}.${p}.${sig}`;
  };

  const fakeFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('oauth2/v3/certs')) {
      return new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('oauth2.googleapis.com/token')) {
      const nowSec = Math.floor(Date.now() / 1000);
      const idToken = signJwt({
        iss: 'https://accounts.google.com',
        aud: clientId,
        sub: 'google-sub-pbg-edge-03',
        email: 'sole@example.com',
        email_verified: true,
        name: 'Sole Learner',
        nonce: capturedNonce,
        exp: nowSec + 3600,
      });
      return new Response(
        JSON.stringify({
          access_token: 'ya29.pbg-edge-03-token',
          refresh_token: '1//pbg-edge-03-refresh',
          expires_in: 3600,
          scope: 'openid email profile',
          id_token: idToken,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const h = makeLocalMockServer({
    authEnv: {
      CKA_PREVIEW_AUTH_BYPASS: 'true',
      GOOGLE_CLIENT_ID: clientId,
      GOOGLE_CLIENT_SECRET: 'secret-pbg-edge-03',
      GOOGLE_REDIRECT_URI: 'http://127.0.0.1:5174/api/auth/google/callback',
      CKA_TOKEN_ENCRYPTION_KEY: encKey,
    },
    fetchFn: fakeFetch,
  });

  try {
    // Seed an ownerless local session
    h.store.createSession({
      id: 'unowned-prelogin-session',
      accountId: null,
      kind: 'exercise',
      exerciseNumber: 1,
      status: 'completed',
      createdAt: '2026-12-19T08:00:00.000Z',
      updatedAt: '2026-12-19T08:00:00.000Z',
    });

    let adoptCalls = 0;
    const origAdopt = h.store.adoptUnownedLocalData!.bind(h.store);
    h.store.adoptUnownedLocalData = (accountId: string) => {
      adoptCalls += 1;
      return origAdopt(accountId);
    };

    const startRes = await h.app.inject({ method: 'GET', url: '/api/auth/google/start?scope=profile' });
    assert.equal(startRes.statusCode, 302);
    const loc = new URL(String(startRes.headers.location));
    const state = loc.searchParams.get('state')!;
    capturedNonce = loc.searchParams.get('nonce')!;

    const cbRes = await h.app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=auth-code&state=${encodeURIComponent(state)}`,
    });
    assert.equal(cbRes.statusCode, 302);
    assert.match(String(cbRes.headers.location), /auth=ok/);

    // PBG-EDGE-03: CKA_PREVIEW_AUTH_BYPASS=true MUST disable local adoption (0 calls!)
    assert.equal(adoptCalls, 0, 'adoptUnownedLocalData must NOT be invoked when CKA_PREVIEW_AUTH_BYPASS=true');
    assert.equal(h.store.getSession('unowned-prelogin-session')?.accountId, null);
  } finally {
    await h.close();
  }
});
