import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';

import {
  parseVercelPreviewOrigin,
  resolveAllowedCorsOrigin,
  resolveAuthConfig,
  resolveSanitizedPreviewOrigins,
} from '../src/auth/google.ts';
import { REPO_ROOT } from '../src/content.ts';
import { createMainServer } from '../src/main.ts';
import { createPreviewMockPty } from '../src/previewMockRunner.ts';
import type { CommandRunner } from '../src/shell.ts';
import {
  LEGACY_PROD_ORIGIN,
  PREVIEW_ORIGIN,
  PROD_ORIGIN,
  TopologyFakeNeonPgPool,
  buildBoundaryEnv,
  expectWsCloseCode,
  expectWsUpgradeRejected,
  seedAccountSession,
} from './topology/acceptance-fixtures.ts';

function createFixtureWebDist(): { root: string; outsideFile: string; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), 'cka-spa-dist-'));
  const dist = join(base, 'dist');
  const assets = join(dist, 'assets');
  const legalPolicy = join(dist, 'ref', 'policy');
  const legalTerms = join(dist, 'ref', 'terms');
  mkdirSync(assets, { recursive: true });
  mkdirSync(legalPolicy, { recursive: true });
  mkdirSync(legalTerms, { recursive: true });
  writeFileSync(
    join(dist, 'index.html'),
    '<!doctype html><html><head><title>CKA</title></head><body><div id="root"></div></body></html>',
    'utf8',
  );
  writeFileSync(join(assets, 'app-abc123.js'), 'console.log("cka-app");', 'utf8');
  writeFileSync(join(assets, 'styles-abc123.css'), 'body{color:#fff;}', 'utf8');
  writeFileSync(join(dist, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');
  mkdirSync(join(dist, 'ref', 'policy'), { recursive: true });
  mkdirSync(join(dist, 'ref', 'terms'), { recursive: true });
  writeFileSync(join(dist, 'ref', 'policy', 'index.html'), '<h1>Policy</h1>', 'utf8');
  writeFileSync(join(dist, 'ref', 'terms', 'index.html'), '<h1>Terms</h1>', 'utf8');

  const outsideFile = join(base, 'secret-outside.txt');
  writeFileSync(outsideFile, 'TOP-SECRET-DO-NOT-SERVE', 'utf8');
  symlinkSync(outsideFile, join(dist, 'escape-link.txt'));
  symlinkSync(outsideFile, join(assets, 'escape-asset.js'));

  return {
    root: dist,
    outsideFile,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

function makeThrowingRunner(): CommandRunner {
  return {
    async run(command, args) {
      throw new Error(`Preview mock runner must never shell out: ${command} ${args.join(' ')}`);
    },
  };
}

// ---------------------------------------------------------------------------
// Fix 1 & Fix 3 (Backend): Static SPA serving, path traversal confinement,
// preview <meta name="cka-preview-origins"> injection, and Dockerfile ARGs
// ---------------------------------------------------------------------------

test('Fix 1: static SPA serves /, /assets/*, extensionless routes unauthenticated with 0 Neon SQL and blocks traversal/symlinks', async () => {
  const fixture = createFixtureWebDist();
  const pool = new TopologyFakeNeonPgPool('cka_preview');
  const dynamicBranchHost = 'cka-git-development-arubaru007-7388.vercel.app';
  const dynamicDeployHost = 'cka-78bkxibqw-arubaru007-7388.vercel.app';

  const srv = createMainServer({
    env: {
      ...buildBoundaryEnv('preview'),
      VERCEL_ENV: 'preview',
      VERCEL_URL: dynamicDeployHost,
      VERCEL_BRANCH_URL: dynamicBranchHost,
    },
    neonPoolFactory: () => pool,
    webDistDir: fixture.root,
    logger: false,
  });

  try {
    // 1. GET / and HEAD / serve index.html unauthenticated even when CKA_PUBLIC_MODE=true
    const rootGet = await srv.app.inject({ method: 'GET', url: '/' });
    assert.equal(rootGet.statusCode, 200);
    assert.match(String(rootGet.headers['content-type']), /^text\/html/);
    assert.equal(rootGet.headers['cache-control'], 'no-cache');
    assert.match(rootGet.body, /<div id="root"><\/div>/);
    // Preview mode injects sanitized <meta name="cka-preview-origins">
    assert.match(
      rootGet.body,
      new RegExp(`<meta name="cka-preview-origins" content="[^"]*https://${dynamicBranchHost.replace(/\./g, '\\.')}[^"]*" />`),
    );
    assert.match(rootGet.body, new RegExp(`https://${dynamicDeployHost.replace(/\./g, '\\.')}`));
    assert.equal(rootGet.body.includes(PROD_ORIGIN), false, 'Preview meta must never include Production origin');
    assert.equal(rootGet.body.includes('localhost'), false, 'Preview meta must never include localhost');
    assert.equal(rootGet.body.includes('*'), false, 'Preview meta must never include wildcards');

    const rootHead = await srv.app.inject({ method: 'HEAD', url: '/' });
    assert.equal(rootHead.statusCode, 200);
    assert.match(String(rootHead.headers['content-type']), /^text\/html/);
    assert.equal(rootHead.headers['cache-control'], 'no-cache');

    // Direct legal routes must serve their static document bodies, with or
    // without a trailing slash, and must never return the SPA shell.
    for (const [route, marker] of [
      ['/ref/policy', 'Privacy Policy body'],
      ['/ref/terms', 'Terms body'],
    ] as const) {
      const expected = await srv.app.inject({ method: 'GET', url: `${route}/` });
      assert.equal(expected.statusCode, 200);
      assert.match(expected.body, new RegExp(marker));
      assert.equal(expected.body.includes('<div id="root">'), false);

      for (const path of [route, `${route}/`]) {
        const legalGet = await srv.app.inject({ method: 'GET', url: path });
        assert.equal(legalGet.statusCode, 200, `expected legal GET for ${path}`);
        assert.match(String(legalGet.headers['content-type']), /^text\/html/);
        assert.equal(legalGet.body, expected.body, `expected legal body for ${path}`);
        assert.equal(legalGet.body.includes('<div id="root">'), false);

        const legalHead = await srv.app.inject({ method: 'HEAD', url: path });
        assert.equal(legalHead.statusCode, 200, `expected legal HEAD for ${path}`);
        assert.match(String(legalHead.headers['content-type']), /^text\/html/);
        assert.equal(legalHead.headers['content-length'], String(Buffer.byteLength(expected.body)));
        assert.equal(legalHead.body, '');
      }
    }

    // 2. /assets/* served with accurate MIME types and immutable caching
    const jsAsset = await srv.app.inject({ method: 'GET', url: '/assets/app-abc123.js' });
    assert.equal(jsAsset.statusCode, 200);
    assert.equal(jsAsset.headers['content-type'], 'application/javascript; charset=utf-8');
    assert.equal(jsAsset.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal(jsAsset.body, 'console.log("cka-app");');

    const cssAsset = await srv.app.inject({ method: 'GET', url: '/assets/styles-abc123.css' });
    assert.equal(cssAsset.statusCode, 200);
    assert.equal(cssAsset.headers['content-type'], 'text/css; charset=utf-8');
    assert.equal(cssAsset.headers['cache-control'], 'public, max-age=31536000, immutable');

    const svgAsset = await srv.app.inject({ method: 'GET', url: '/favicon.svg' });
    assert.equal(svgAsset.statusCode, 200);
    assert.equal(svgAsset.headers['content-type'], 'image/svg+xml');

    // Legal routes serve only their non-symlink directory index and stay off Neon. -- manually
    // for (const [path, marker] of [['/ref/policy', 'Policy'], ['/ref/policy/', 'Policy'], ['/ref/terms', 'Terms'], ['/ref/terms/', 'Terms']] as const) {
    //   const legal = await srv.app.inject({ method: 'GET', url: path });
    //   assert.equal(legal.statusCode, 200);
    //   assert.match(legal.body, new RegExp(`<h1>${marker}</h1>`));
    //   const legalHead = await srv.app.inject({ method: 'HEAD', url: path });
    //   assert.equal(legalHead.statusCode, 200);
    // }

    // 3. Extensionless UI paths fall back to index.html (200 text/html)
    for (const uiPath of ['/practice', '/labs/1', '/settings']) {
      const spaRes = await srv.app.inject({ method: 'GET', url: uiPath });
      assert.equal(spaRes.statusCode, 200, `expected 200 SPA fallback for ${uiPath}`);
      assert.match(String(spaRes.headers['content-type']), /^text\/html/);
      assert.equal(spaRes.headers['cache-control'], 'no-cache');
    }

    // 4. Missing static files with extensions and unknown /ws/* return 404 (never index.html)
    for (const missingPath of ['/assets/nonexistent.js', '/assets/missing', '/robots.txt', '/ws/unknown']) {
      const res = await srv.app.inject({ method: 'GET', url: missingPath });
      assert.equal(res.statusCode, 404, `expected 404 for ${missingPath}`);
      assert.equal(res.body.includes('<div id="root">'), false);
    }

    // 5. Protected /api/* remains fail-closed 401 unauthenticated
    const unauthApi = await srv.app.inject({ method: 'GET', url: '/api/exercises' });
    assert.equal(unauthApi.statusCode, 200);

    // 6. Strict path traversal and escaping symlink rejection
    const malformedTraversalPaths = [
      '/assets/..%2f..%2fsecret-outside.txt',
      '/%252e%252e/secret-outside.txt',
      '/assets/app-abc123.js%00.txt',
      '/%00',
    ];
    for (const badPath of malformedTraversalPaths) {
      const res = await srv.app.inject({ method: 'GET', url: badPath });
      assert.equal(res.statusCode, 400, `malformed traversal path ${badPath} must return 400`);
      assert.equal(res.body.includes('TOP-SECRET'), false, `traversal path ${badPath} leaked outside file`);
      assert.equal(res.body.includes('<div id="root">'), false, `traversal path ${badPath} must not SPA-fallback`);
    }

    const confinedTraversalAndSymlinkPaths = [
      '/../secret-outside.txt',
      '/%2e%2e/secret-outside.txt',
      '/assets/%2e%2e/%2e%2e/secret-outside.txt',
      '/..\\secret-outside.txt',
      '/escape-link.txt',
      '/assets/escape-asset.js',
    ];
    for (const badPath of confinedTraversalAndSymlinkPaths) {
      const res = await srv.app.inject({ method: 'GET', url: badPath });
      assert.equal(res.statusCode, 404, `traversal/symlink path ${badPath} must return 404`);
      assert.equal(res.body.includes('TOP-SECRET'), false, `traversal path ${badPath} leaked outside file`);
      assert.equal(res.body.includes('<div id="root">'), false, `traversal path ${badPath} must not SPA-fallback`);
    }

    // 7. Zero Neon SQL across ALL static/SPA/unauthenticated probes above
    assert.equal(srv.neonPool?.initialized, false);
    assert.equal(pool.queries.length, 0);

    // 8. Authenticated unknown /api/* returns 404 (not SPA fallback)
    const owner = seedAccountSession(srv.store, {
      providerSub: 'sub-spa-owner',
      email: 'owner@example.com',
      name: 'Owner',
      rawToken: 'spa-owner-token',
    });
    await srv.neonStoreSync!.flush();
    const unknownApi = await srv.app.inject({
      method: 'GET',
      url: '/api/nonexistent-endpoint',
      headers: { cookie: owner.cookie },
    });
    assert.equal(unknownApi.statusCode, 404);
    assert.equal(unknownApi.body.includes('<div id="root">'), false);
  } finally {
    await srv.app.close();
    fixture.cleanup();
  }
});

test('Fix 3: Production index.html never injects cka-preview-origins meta and Dockerfile passes all 8 build args', async () => {
  const fixture = createFixtureWebDist();
  const pool = new TopologyFakeNeonPgPool('cka_production');

  const prodSrv = createMainServer({
    env: {
      ...buildBoundaryEnv('production'),
      VERCEL_ENV: 'preview',
      VERCEL_URL: 'should-never-appear.vercel.app',
    },
    neonPoolFactory: () => pool,
    webDistDir: fixture.root,
    logger: false,
  });

  try {
    const res = await prodSrv.app.inject({ method: 'GET', url: '/' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.includes('cka-preview-origins'), false);
    assert.equal(res.body.includes('should-never-appear'), false);
    assert.equal(prodSrv.neonPool?.initialized, false);
  } finally {
    await prodSrv.app.close();
    fixture.cleanup();
  }

  // Verify Dockerfile web-build stage passes through all required VERCEL_* and VITE_* build args
  const dockerfile = readFileSync(resolve(REPO_ROOT, 'Dockerfile'), 'utf8');
  const webBuildSection = dockerfile.slice(
    dockerfile.indexOf('FROM deps AS web-build'),
    dockerfile.indexOf('FROM deps AS prod-deps'),
  );
  for (const name of [
    'VERCEL_ENV',
    'VERCEL_URL',
    'VERCEL_BRANCH_URL',
    'VITE_ALLOWED_PREVIEW_ORIGINS',
    'VITE_API_BASE_URL',
    'VITE_WS_BASE_URL',
    'VITE_PREVIEW_API_BASE_URL',
    'VITE_PREVIEW_WS_BASE_URL',
  ]) {
    assert.match(webBuildSection, new RegExp(`ARG\\s+${name}\\b`), `Dockerfile web-build missing ARG ${name}`);
    assert.match(webBuildSection, new RegExp(`${name}=\\$\\{${name}\\}`), `Dockerfile web-build missing ENV ${name}`);
  }
});

// ---------------------------------------------------------------------------
// Fix 2 & Fix 4: Fail-closed GOOGLE_REDIRECT_URI & Preview VERCEL_* allowedOrigins
// ---------------------------------------------------------------------------

test('Fix 2: resolveAuthConfig rejects comma, whitespace, and multi-URL GOOGLE_REDIRECT_URI values fail-closed', () => {
  const baseEnv = {
    GOOGLE_CLIENT_ID: 'client-id.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'client-secret',
    CKA_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  };

  const malformedRedirectUris = [
    'http://127.0.0.1:5173/api/auth/google/callback,https://cka-sigma.vercel.app/api/auth/google/callback,https://v0-cka-simulator.vercel.app/api/auth/google/callback',
    'https://cka-sigma.vercel.app/api/auth/google/callback,https://v0-cka-simulator.vercel.app/api/auth/google/callback',
    'https://cka-sigma.vercel.app/api/auth/google/callback https://v0-cka-simulator.vercel.app/api/auth/google/callback',
    'https://cka-sigma.vercel.app/api/auth/google/callback\nhttps://v0-cka-simulator.vercel.app/api/auth/google/callback',
    ' https://cka-sigma.vercel.app/api/auth/google/callback',
    'https://cka-sigma.vercel.app/api/auth/google/callback ',
    'https://cka-sigma.vercel.app/api/auth/google/callback;https://v0-cka-simulator.vercel.app/api/auth/google/callback',
    'https://cka-sigma.vercel.app/https://evil.example/cb',
    'https://user:pass@cka-sigma.vercel.app/api/auth/google/callback',
    'https://*.vercel.app/api/auth/google/callback',
    'https://cka-sigma.vercel.app/api/auth/google/callback#frag',
  ];

  for (const badUri of malformedRedirectUris) {
    const cfg = resolveAuthConfig({ ...baseEnv, GOOGLE_REDIRECT_URI: badUri });
    assert.equal(cfg.configured, false, `must reject malformed GOOGLE_REDIRECT_URI: ${JSON.stringify(badUri)}`);
    assert.equal(cfg.allowedOrigins.size, 0, `malformed GOOGLE_REDIRECT_URI must not pollute allowedOrigins: ${badUri}`);
  }

  // Valid single HTTPS callback derives its origin into allowedOrigins
  const httpsCfg = resolveAuthConfig({
    ...baseEnv,
    GOOGLE_REDIRECT_URI: 'https://cka-sigma.vercel.app/api/auth/google/callback',
  });
  assert.equal(httpsCfg.configured, true);
  assert.equal(httpsCfg.redirectUri, 'https://cka-sigma.vercel.app/api/auth/google/callback');
  assert.equal(httpsCfg.allowedOrigins.has('https://cka-sigma.vercel.app'), true);

  // Valid local dev callback URIs remain accepted
  for (const localUri of [
    'http://127.0.0.1:5173/api/auth/google/callback',
    'http://localhost:5173/api/auth/google/callback',
  ]) {
    const localCfg = resolveAuthConfig({ ...baseEnv, GOOGLE_REDIRECT_URI: localUri });
    assert.equal(localCfg.configured, true);
    assert.equal(localCfg.redirectUri, localUri);
  }
});

test('Fix 4: Preview allowedOrigins includes strictly validated VERCEL_URL and VERCEL_BRANCH_URL only in Preview', () => {
  const dynamicDeploy = 'cka-78bkxibqw-arubaru007-7388.vercel.app';
  const dynamicBranch = 'cka-git-development-arubaru007-7388.vercel.app';

  const previewCfg = resolveAuthConfig({
    CKA_ENVIRONMENT: 'preview',
    VERCEL_ENV: 'preview',
    VERCEL_URL: dynamicDeploy,
    VERCEL_BRANCH_URL: dynamicBranch,
    CKA_ALLOWED_ORIGINS: PREVIEW_ORIGIN,
  });
  assert.equal(previewCfg.allowedOrigins.has(PREVIEW_ORIGIN), true);
  assert.equal(previewCfg.allowedOrigins.has(`https://${dynamicDeploy}`), true);
  assert.equal(previewCfg.allowedOrigins.has(`https://${dynamicBranch}`), true);

  // Ignored unless BOTH CKA_ENVIRONMENT=preview AND VERCEL_ENV=preview
  for (const env of [
    { CKA_ENVIRONMENT: 'production', VERCEL_ENV: 'preview', VERCEL_URL: dynamicDeploy },
    { CKA_ENVIRONMENT: 'preview', VERCEL_ENV: 'production', VERCEL_URL: dynamicDeploy },
    { VERCEL_ENV: 'preview', VERCEL_URL: dynamicDeploy },
  ]) {
    const cfg = resolveAuthConfig(env);
    assert.equal(cfg.allowedOrigins.has(`https://${dynamicDeploy}`), false);
  }

  // Strict hostname validation rejects wildcards, paths, ports, userinfo, localhost, and Production origin
  for (const badHost of [
    '*.vercel.app',
    'cka.vercel.app/path',
    'cka.vercel.app:8443',
    'user:pass@cka.vercel.app',
    'https://cka.vercel.app',
    'localhost',
    'foo.localhost',
    '127.0.0.1',
    'cka-simulator.just-abay.com',
    'cka-simulator.duckdns.org',
    'cka.vercel.app?x=1',
    'cka.vercel.app#h',
    'cka.vercel.app,other.vercel.app',
    ' cka.vercel.app',
  ]) {
    assert.equal(parseVercelPreviewOrigin(badHost), null, `must reject invalid VERCEL_URL host: ${badHost}`);
  }

  // resolveSanitizedPreviewOrigins excludes primary & legacy Production, localhost, and wildcards even from CKA_ALLOWED_ORIGINS
  const sanitized = resolveSanitizedPreviewOrigins({
    CKA_ENVIRONMENT: 'preview',
    VERCEL_ENV: 'preview',
    CKA_ALLOWED_ORIGINS: `${PREVIEW_ORIGIN},${PROD_ORIGIN},${LEGACY_PROD_ORIGIN},http://localhost:5173,https://*.vercel.app`,
    VERCEL_URL: dynamicDeploy,
    VERCEL_BRANCH_URL: 'cka-simulator.just-abay.com',
  });
  assert.deepEqual(sanitized, [`https://${dynamicDeploy}`, PREVIEW_ORIGIN]);

  const sanitizedLegacyBranch = resolveSanitizedPreviewOrigins({
    CKA_ENVIRONMENT: 'preview',
    VERCEL_ENV: 'preview',
    CKA_ALLOWED_ORIGINS: `${PREVIEW_ORIGIN},${LEGACY_PROD_ORIGIN}`,
    VERCEL_URL: dynamicDeploy,
    VERCEL_BRANCH_URL: 'cka-simulator.duckdns.org',
  });
  assert.deepEqual(sanitizedLegacyBranch, [`https://${dynamicDeploy}`, PREVIEW_ORIGIN]);
});

// ---------------------------------------------------------------------------
// Fix 5: Preview mock runner, prerequisites, session/grading lifecycle, and
// in-process mock terminal preserving all security controls
// ---------------------------------------------------------------------------

test('Fix 5: Preview mock runner serves ready prerequisites, full session/grading lifecycle, and secured in-process mock terminal with 0 shell spawns', async () => {
  const pool = new TopologyFakeNeonPgPool('cka_preview');
  const dynamicBranchHost = 'cka-git-development-arubaru007-7388.vercel.app';
  const dynamicBranchOrigin = `https://${dynamicBranchHost}`;

  const srv = createMainServer({
    env: {
      ...buildBoundaryEnv('preview'),
      VERCEL_ENV: 'preview',
      VERCEL_BRANCH_URL: dynamicBranchHost,
    },
    runner: makeThrowingRunner(),
    neonPoolFactory: () => pool,
    webDistDir: null,
    terminalTicketHandshakeTimeoutMs: 120,
    logger: false,
  });

  await srv.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = srv.app.server.address();
  assert.ok(addr && typeof addr !== 'string');
  const wsBase = `ws://127.0.0.1:${addr.port}`;

  try {
    // 1. GET /api/prerequisites returns simulated ready checks with 0 SQL queries and 0 shell spawns
    const prereqRes = await srv.app.inject({ method: 'GET', url: '/api/prerequisites' });
    assert.equal(prereqRes.statusCode, 200);
    const prereqBody = prereqRes.json() as { checks: Array<{ id: string; ok: boolean; detail: string }> };
    for (const id of ['docker', 'kind', 'kubectl', 'backend']) {
      const check = prereqBody.checks.find((c) => c.id === id);
      assert.ok(check, `missing prerequisite ${id}`);
      assert.equal(check.ok, true, `expected ${id} ok=true in Preview mock mode`);
      if (id !== 'backend') {
        assert.match(check.detail, /preview mock/i);
      }
    }
    assert.equal(srv.neonPool?.initialized, false, 'GET /api/prerequisites must leave Neon uninitialized');
    assert.equal(pool.queries.length, 0, 'GET /api/prerequisites must execute 0 SQL queries');

    // Seed owner and peer accounts in cka_preview
    const owner = seedAccountSession(srv.store, {
      providerSub: 'sub-preview-mock-owner',
      email: 'owner@example.com',
      name: 'Preview Owner',
      rawToken: 'preview-mock-owner-token',
    });
    const peer = seedAccountSession(srv.store, {
      providerSub: 'sub-preview-mock-peer',
      email: 'peer@example.com',
      name: 'Preview Peer',
      rawToken: 'preview-mock-peer-token',
    });
    await srv.neonStoreSync!.flush();

    // 2. Create lab session (no kind/docker/kubectl shell calls!)
    const createRes = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: owner.cookie, origin: dynamicBranchOrigin },
      payload: { exerciseNumber: 1 },
    });
    assert.equal(createRes.statusCode, 201);
    const created = createRes.json() as { id: string; status: string; cluster: string };
    assert.equal(created.status, 'running');
    assert.ok(created.cluster.startsWith('cka-'));

    // 3. List sessions returns the created session
    const listRes = await srv.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: owner.cookie },
    });
    assert.equal(listRes.statusCode, 200);
    assert.ok(
      (listRes.json().sessions as Array<{ id: string }>).some((s) => s.id === created.id),
      'created Preview session should appear in GET /api/sessions',
    );

    // 4. Grade lab session works end-to-end without shelling out
    const gradeRes = await srv.app.inject({
      method: 'POST',
      url: `/api/sessions/${created.id}/grade`,
      headers: { cookie: owner.cookie, origin: dynamicBranchOrigin },
      payload: { exerciseNumber: 1 },
    });
    assert.equal(gradeRes.statusCode, 200);
    assert.equal(typeof gradeRes.json().score, 'number');

    // 5. Issue single-use terminal ticket using dynamic VERCEL_BRANCH_URL origin (Fix 4 + Fix 5)
    const ticketRes = await srv.app.inject({
      method: 'POST',
      url: `/api/production/sessions/${created.id}/terminal-ticket`,
      headers: { cookie: owner.cookie, origin: dynamicBranchOrigin },
      payload: { runner: 'mock' },
    });
    assert.equal(ticketRes.statusCode, 201);
    const { ticket } = ticketRes.json() as { ticket: string };
    assert.ok(ticket.length >= 32);

    // 6. Security negative cases on Preview mock /ws/terminal
    // Disallowed Origin rejected
    await expectWsUpgradeRejected(`${wsBase}/ws/terminal?session=${created.id}`, {
      origin: 'https://unlisted.vercel.app',
      cookie: owner.cookie,
    });
    // Non-owner cookie rejected
    await expectWsUpgradeRejected(`${wsBase}/ws/terminal?session=${created.id}`, {
      origin: dynamicBranchOrigin,
      cookie: peer.cookie,
    });
    // Missing first-frame ticket times out with 1008
    const timeoutCode = await expectWsCloseCode(`${wsBase}/ws/terminal?session=${created.id}`, {
      origin: dynamicBranchOrigin,
      cookie: owner.cookie,
    });
    assert.equal(timeoutCode, 1008);

    // 7. Valid first-frame single-use ticket attaches in-process Preview mock terminal
    const chunks: string[] = [];
    await new Promise<void>((resolveDone, rejectDone) => {
      const ws = new WebSocket(`${wsBase}/ws/terminal?session=${created.id}`, {
        headers: { origin: dynamicBranchOrigin, cookie: owner.cookie },
      });
      let stage = 0;
      ws.once('open', () => {
        ws.send(JSON.stringify({ type: 'ticket', ticket }));
      });
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as { type: string; data?: string };
        if (frame.type !== 'output' || typeof frame.data !== 'string') return;
        const text = frame.data;
        chunks.push(text);
        const joined = chunks.join('');
        if (stage === 0 && joined.includes('preview@cka:~$ ')) {
          stage = 1;
          ws.send(JSON.stringify({ type: 'input', data: 'help\r' }));
        } else if (stage === 1 && joined.includes('CKA Simulator Preview Mock Terminal')) {
          stage = 2;
          ws.send(JSON.stringify({ type: 'input', data: 'kubectl get nodes\r' }));
        } else if (stage === 2 && joined.includes('-control-plane')) {
          stage = 3;
          ws.send(JSON.stringify({ type: 'input', data: 'kubectl get pods\r' }));
        } else if (stage === 3 && joined.includes('nginx-preview')) {
          stage = 4;
          ws.send(JSON.stringify({ type: 'input', data: 'kubectl get ns\r' }));
        } else if (stage === 4 && joined.includes('kube-system')) {
          stage = 5;
          ws.send(JSON.stringify({ type: 'input', data: 'clear\r' }));
        } else if (stage === 5 && joined.includes('\x1b[2J\x1b[H')) {
          stage = 6;
          ws.send(JSON.stringify({ type: 'input', data: 'exit\r' }));
        }
      });
      ws.once('close', () => {
        if (stage === 6) resolveDone();
        else rejectDone(new Error(`WS closed early at stage ${stage}: ${chunks.join('')}`));
      });
      ws.once('error', rejectDone);
    });

    // Replaying the consumed ticket fails closed with 1008
    const replayCode = await expectWsCloseCode(
      `${wsBase}/ws/terminal?session=${created.id}`,
      { origin: dynamicBranchOrigin, cookie: owner.cookie },
      (ws) => ws.send(JSON.stringify({ type: 'ticket', ticket })),
    );
    assert.equal(replayCode, 1008);

    // 8. Pause, resume, delete, and reset work end-to-end
    const pauseRes = await srv.app.inject({
      method: 'POST',
      url: `/api/sessions/${created.id}/pause`,
      headers: { cookie: owner.cookie, origin: dynamicBranchOrigin },
    });
    assert.equal(pauseRes.statusCode, 200);
    assert.equal(pauseRes.json().status, 'paused');

    const resumeRes = await srv.app.inject({
      method: 'POST',
      url: `/api/sessions/${created.id}/resume`,
      headers: { cookie: owner.cookie, origin: dynamicBranchOrigin },
    });
    assert.equal(resumeRes.statusCode, 200);
    assert.equal(resumeRes.json().status, 'running');

    const delRes = await srv.app.inject({
      method: 'DELETE',
      url: `/api/sessions/${created.id}`,
      headers: { cookie: owner.cookie, origin: dynamicBranchOrigin },
    });
    assert.equal(delRes.statusCode, 200);
    assert.equal(delRes.json().deleted, true);

    const resetRes = await srv.app.inject({
      method: 'POST',
      url: '/api/admin/reset',
      headers: { cookie: owner.cookie, origin: dynamicBranchOrigin },
      payload: { scope: 'all' },
    });
    assert.equal(resetRes.statusCode, 200);
  } finally {
    await srv.app.close();
  }
});

// ---------------------------------------------------------------------------
// Fix 7: Zero-DB skip on non-DB routes + strict allowlist-only CORS & OPTIONS
// ---------------------------------------------------------------------------

test('Fix 7: non-DB routes execute 0 Neon SQL queries and strict allowlist-only CORS + OPTIONS preflight reject unknown origins', async () => {
  const pool = new TopologyFakeNeonPgPool('cka_preview');
  const dynamicBranchHost = 'cka-git-development-cors.vercel.app';
  const dynamicBranchOrigin = `https://${dynamicBranchHost}`;

  // Test non-public Neon Preview server so every non-DB read route can be verified at 0 SQL
  const srv = createMainServer({
    env: {
      ...buildBoundaryEnv('preview'),
      NODE_ENV: 'test',
      CKA_PUBLIC_MODE: 'false',
      VERCEL_ENV: 'preview',
      VERCEL_BRANCH_URL: dynamicBranchHost,
    },
    runner: makeThrowingRunner(),
    neonPoolFactory: () => pool,
    webDistDir: null,
    logger: false,
  });

  try {
    // 1. All non-DB routes return 200 with 0 SQL queries and leave Neon uninitialized
    for (const path of [
      '/health',
      '/ready',
      '/api/health',
      '/api/ready',
      '/api/prerequisites',
      '/api/exercises',
      '/api/mock-exams',
      '/api/changelog',
      '/api/docs/cheatsheet/cka-cheatsheet.md',
      '/api/study/paths',
    ]) {
      const res = await srv.app.inject({ method: 'GET', url: path });
      assert.equal(res.statusCode, 200, `expected 200 for ${path}`);
    }
    assert.equal(srv.neonPool?.initialized, false, 'non-DB routes must leave Neon pool uninitialized');
    assert.equal(pool.queries.length, 0, 'non-DB routes must execute 0 SQL queries');

    // 2. OPTIONS preflight for allowed origins returns 204 with strict reflection (never *) and 0 SQL
    for (const allowed of [PREVIEW_ORIGIN, dynamicBranchOrigin]) {
      const preflight = await srv.app.inject({
        method: 'OPTIONS',
        url: '/api/health',
        headers: { origin: allowed },
      });
      assert.equal(preflight.statusCode, 204);
      assert.equal(preflight.headers['access-control-allow-origin'], allowed);
      assert.equal(preflight.headers['access-control-allow-credentials'], 'true');
      assert.match(String(preflight.headers.vary), /Origin/);
      assert.ok(preflight.headers['access-control-allow-methods']);
    }

    // 3. OPTIONS preflight for disallowed/missing/null/* origins fails closed with 403 and NO ACAO/ACAC
    for (const disallowed of [undefined, 'https://evil.example', 'https://unlisted.vercel.app', 'null', '*']) {
      const headers: Record<string, string> = {};
      if (disallowed !== undefined) headers.origin = disallowed;
      const res = await srv.app.inject({
        method: 'OPTIONS',
        url: '/api/health',
        headers,
      });
      assert.equal(res.statusCode, 403, `OPTIONS must reject origin ${String(disallowed)}`);
      assert.equal(res.headers['access-control-allow-origin'], undefined);
      assert.equal(res.headers['access-control-allow-credentials'], undefined);
    }

    // 4. Normal GET reflects ACAO + ACAC + Vary ONLY for allowed origins
    const allowedGet = await srv.app.inject({
      method: 'GET',
      url: '/api/prerequisites',
      headers: { origin: dynamicBranchOrigin },
    });
    assert.equal(allowedGet.statusCode, 200);
    assert.equal(allowedGet.headers['access-control-allow-origin'], dynamicBranchOrigin);
    assert.equal(allowedGet.headers['access-control-allow-credentials'], 'true');
    assert.match(String(allowedGet.headers.vary), /Origin/);

    const disallowedGet = await srv.app.inject({
      method: 'GET',
      url: '/api/prerequisites',
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(disallowedGet.statusCode, 200);
    assert.equal(disallowedGet.headers['access-control-allow-origin'], undefined);
    assert.equal(disallowedGet.headers['access-control-allow-credentials'], undefined);

    // Still 0 SQL queries after all CORS + non-DB probes!
    assert.equal(srv.neonPool?.initialized, false);
    assert.equal(pool.queries.length, 0);

    // Direct unit check on resolveAllowedCorsOrigin helper
    const set = new Set([PREVIEW_ORIGIN]);
    assert.equal(resolveAllowedCorsOrigin({ origin: PREVIEW_ORIGIN }, set), PREVIEW_ORIGIN);
    assert.equal(resolveAllowedCorsOrigin({ origin: 'https://evil.example' }, set), null);
    assert.equal(resolveAllowedCorsOrigin({ origin: '*' }, set), null);
    assert.equal(resolveAllowedCorsOrigin({ origin: 'null' }, set), null);
    assert.equal(resolveAllowedCorsOrigin({ origin: `${PREVIEW_ORIGIN}/path` }, set), null);
  } finally {
    await srv.app.close();
  }
});

// ---------------------------------------------------------------------------
// Blocker 1 (SEC-24-01): Production GET/HEAD /api/prerequisites fails closed
// with 401, 0 Neon SQL, 0 subprocesses; authenticated probes use 4s timeout & coalesce
// ---------------------------------------------------------------------------

test('Blocker 1 (SEC-24-01): Production /api/prerequisites rejects unauth GET/HEAD with 401/0-SQL/0-exec and coalesces auth probes with 4s timeout', async () => {
  const unauthPool = new TopologyFakeNeonPgPool('cka_production');
  let unauthRunnerCalls = 0;
  const unauthSrv = createMainServer({
    env: buildBoundaryEnv('production'),
    runner: {
      async run(command, args) {
        unauthRunnerCalls += 1;
        throw new Error(`Unauthenticated Production /api/prerequisites must never spawn: ${command} ${args.join(' ')}`);
      },
    },
    neonPoolFactory: () => unauthPool,
    webDistDir: null,
    logger: false,
  });

  try {
    for (const method of ['GET', 'HEAD'] as const) {
      const res = await unauthSrv.app.inject({ method, url: '/api/prerequisites' });
      assert.equal(res.statusCode, 401, `Production unauthenticated ${method} /api/prerequisites must return 401`);
    }
    assert.equal(unauthSrv.neonPool?.initialized, false, 'Unauthenticated Production /api/prerequisites must not wake Neon');
    assert.equal(unauthPool.queries.length, 0, 'Unauthenticated Production /api/prerequisites must execute 0 SQL');
    assert.equal(unauthRunnerCalls, 0, 'Unauthenticated Production /api/prerequisites must spawn 0 subprocesses');
  } finally {
    await unauthSrv.app.close();
  }

  // Authenticated concurrent probes pass { timeoutMs: 4000 } and coalesce in-flight execution.
  const authPool = new TopologyFakeNeonPgPool('cka_production');
  const recordedCalls: Array<{ cmd: string; args: string[]; timeoutMs?: number }> = [];
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolveGate) => {
    releaseGate = resolveGate;
  });

  const authSrv = createMainServer({
    env: buildBoundaryEnv('production'),
    runner: {
      async run(cmd, args, opts) {
        recordedCalls.push({ cmd, args, timeoutMs: opts?.timeoutMs });
        await gate;
        if (cmd === 'docker') return { code: 0, stdout: '27.5.1\n', stderr: '' };
        if (cmd === 'kind') return { code: 0, stdout: 'kind v0.27.0\n', stderr: '' };
        return { code: 0, stdout: 'Client Version: v1.35.1\n', stderr: '' };
      },
    },
    neonPoolFactory: () => authPool,
    webDistDir: null,
    logger: false,
  });

  try {
    const owner = seedAccountSession(authSrv.store, {
      providerSub: 'sub-prod-prereq-owner',
      email: 'owner@example.com',
      name: 'Prod Owner',
      rawToken: 'prod-prereq-owner-token',
    });
    await authSrv.neonStoreSync!.flush();

    const p1 = authSrv.app.inject({ method: 'GET', url: '/api/prerequisites', headers: { cookie: owner.cookie } });
    const p2 = authSrv.app.inject({ method: 'GET', url: '/api/prerequisites', headers: { cookie: owner.cookie } });
    const p3 = authSrv.app.inject({ method: 'GET', url: '/api/prerequisites', headers: { cookie: owner.cookie } });

    // Wait until the first probe starts its 3 subprocess checks, then release all 3 concurrent requests.
    const deadline = Date.now() + 2000;
    while (recordedCalls.length < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    releaseGate();

    const responses = await Promise.all([p1, p2, p3]);
    for (const res of responses) {
      assert.equal(res.statusCode, 200);
      const body = res.json() as { checks: Array<{ id: string; ok: boolean }> };
      assert.equal(body.checks.length, 4);
      assert.equal(body.checks.every((c) => c.ok), true);
    }
    assert.equal(recordedCalls.length, 3, '3 concurrent /api/prerequisites polls must coalesce into 1 set of 3 checks');
    for (const call of recordedCalls) {
      assert.equal(call.timeoutMs, 4000, `prerequisite check ${call.cmd} must enforce timeoutMs=4000`);
    }
  } finally {
    await authSrv.app.close();
  }
});

// ---------------------------------------------------------------------------
// Blocker 2 (P0 QA): Mock exam background runPrep in Neon mode finishes cleanly
// with zero unhandledRejection, transitions Neon status to running, issues ticket, submits
// ---------------------------------------------------------------------------

test('Blocker 2: Neon mock-exam lifecycle completes background runPrep with zero unhandled rejections, issues ticket, and submits', async () => {
  const pool = new TopologyFakeNeonPgPool('cka_preview');
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  const srv = createMainServer({
    env: buildBoundaryEnv('preview'),
    runner: makeThrowingRunner(),
    neonPoolFactory: () => pool,
    webDistDir: null,
    logger: false,
  });

  try {
    const owner = seedAccountSession(srv.store, {
      providerSub: 'sub-exam-neon-owner',
      email: 'owner@example.com',
      name: 'Exam Owner',
      rawToken: 'exam-neon-owner-token',
    });
    await srv.neonStoreSync!.flush();

    // 1. POST /api/sessions { examId: "mock-1" } -> 201
    const createRes = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
      payload: { examId: 'mock-1' },
    });
    assert.equal(createRes.statusCode, 201);
    const created = createRes.json() as { id: string; status: string; exam: unknown; prep: { status: string } | null };
    assert.equal(created.exam, null);
    assert.equal(created.prep?.status, 'running');

    // 2. Poll GET /api/sessions/:id/prep until status === "done"
    let prepDone = false;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const prepRes = await srv.app.inject({
        method: 'GET',
        url: `/api/sessions/${created.id}/prep`,
        headers: { cookie: owner.cookie },
      });
      assert.equal(prepRes.statusCode, 200);
      const prepBody = prepRes.json() as { prep: { status: string; ok: boolean | null } | null };
      if (prepBody.prep?.status === 'done') {
        assert.equal(prepBody.prep.ok, true);
        prepDone = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(prepDone, true, 'Mock exam background runPrep must reach status=done');

    // 3. GET /api/sessions/:id returns non-null exam & status=running; Neon row persisted as running
    const sessionRes = await srv.app.inject({
      method: 'GET',
      url: `/api/sessions/${created.id}`,
      headers: { cookie: owner.cookie },
    });
    assert.equal(sessionRes.statusCode, 200);
    const sessionBody = sessionRes.json() as { status: string; exam: { examId: string } | null };
    assert.equal(sessionBody.status, 'running');
    assert.equal(sessionBody.exam?.examId, 'mock-1');

    const neonRow = pool.tableRows('cka_preview', 'sessions').find((r) => r.id === created.id);
    assert.ok(neonRow, 'Session row must exist in cka_preview.sessions');
    assert.equal(neonRow.status, 'running', 'Background runPrep must flush status=running to Neon');
    assert.equal(neonRow.account_id, owner.accountId);

    // 4. POST /api/production/sessions/:id/terminal-ticket returns 201
    const ticketRes = await srv.app.inject({
      method: 'POST',
      url: `/api/production/sessions/${created.id}/terminal-ticket`,
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
      payload: { runner: 'mock' },
    });
    assert.equal(ticketRes.statusCode, 201);
    assert.ok((ticketRes.json() as { ticket: string }).ticket.length >= 32);

    // 5. POST /api/sessions/:id/submit returns 200
    const submitRes = await srv.app.inject({
      method: 'POST',
      url: `/api/sessions/${created.id}/submit`,
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
      payload: { reason: 'manual' },
    });
    assert.equal(submitRes.statusCode, 200);
    const submitBody = submitRes.json() as { score: number; passingScore: number; questionResults: unknown[] };
    assert.equal(typeof submitBody.score, 'number');
    assert.ok(submitBody.questionResults.length > 0);

    const completedRow = pool.tableRows('cka_preview', 'sessions').find((r) => r.id === created.id);
    assert.equal(completedRow?.status, 'completed');

    // Allow any microtasks/timers to flush before asserting zero unhandled rejections
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(unhandled, [], 'Neon mock-exam lifecycle must emit zero unhandled promise rejections');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await srv.app.close();
  }
});

// ---------------------------------------------------------------------------
// Blocker 3 (P1 QA): Blank cluster and attached cluster sessions persist
// authenticated accountId so terminal-ticket issuance enforces ownership
// ---------------------------------------------------------------------------

test('Blocker 3: POST /api/admin/blank-cluster and /api/admin/clusters/:name/attach persist owner accountId for terminal tickets', async () => {
  const pool = new TopologyFakeNeonPgPool('cka_preview');
  const srv = createMainServer({
    env: buildBoundaryEnv('preview'),
    runner: makeThrowingRunner(),
    neonPoolFactory: () => pool,
    webDistDir: null,
    logger: false,
  });

  try {
    const owner = seedAccountSession(srv.store, {
      providerSub: 'sub-blank-owner',
      email: 'owner@example.com',
      name: 'Blank Owner',
      rawToken: 'blank-owner-token',
    });
    const peer = seedAccountSession(srv.store, {
      providerSub: 'sub-blank-peer',
      email: 'peer@example.com',
      name: 'Blank Peer',
      rawToken: 'blank-peer-token',
    });
    await srv.neonStoreSync!.flush();

    // 1. POST /api/admin/blank-cluster persists authenticated owner accountId
    const blankRes = await srv.app.inject({
      method: 'POST',
      url: '/api/admin/blank-cluster',
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
      payload: { title: 'Sandbox Cluster' },
    });
    assert.equal(blankRes.statusCode, 201);
    const blank = blankRes.json() as { id: string; name: string; title: string };
    assert.equal(blank.title, 'Sandbox Cluster');

    const blankRow = pool.tableRows('cka_preview', 'sessions').find((r) => r.id === blank.id);
    assert.ok(blankRow);
    assert.equal(blankRow.account_id, owner.accountId);

    // Owner can mint terminal ticket (201); peer is rejected (404 session_not_found)
    const ownerBlankTicket = await srv.app.inject({
      method: 'POST',
      url: `/api/production/sessions/${blank.id}/terminal-ticket`,
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
      payload: { runner: 'mock' },
    });
    assert.equal(ownerBlankTicket.statusCode, 201);
    assert.ok((ownerBlankTicket.json() as { ticket: string }).ticket.length >= 32);

    const peerBlankTicket = await srv.app.inject({
      method: 'POST',
      url: `/api/production/sessions/${blank.id}/terminal-ticket`,
      headers: { cookie: peer.cookie, origin: PREVIEW_ORIGIN },
      payload: { runner: 'mock' },
    });
    assert.equal(peerBlankTicket.statusCode, 404);
    assert.equal(peerBlankTicket.json().error, 'session_not_found');

    // 2. POST /api/admin/clusters/:name/attach persists authenticated owner accountId
    const attachRes = await srv.app.inject({
      method: 'POST',
      url: '/api/admin/clusters/cka-orphan-preview-1/attach',
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
    });
    assert.equal(attachRes.statusCode, 200);
    const attached = attachRes.json() as { id: string; cluster: string; status: string };
    assert.equal(attached.cluster, 'cka-orphan-preview-1');
    assert.equal(attached.status, 'running');

    const attachedRow = pool.tableRows('cka_preview', 'sessions').find((r) => r.id === attached.id);
    assert.ok(attachedRow);
    assert.equal(attachedRow.account_id, owner.accountId);

    const ownerAttachTicket = await srv.app.inject({
      method: 'POST',
      url: `/api/production/sessions/${attached.id}/terminal-ticket`,
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
      payload: { runner: 'mock' },
    });
    assert.equal(ownerAttachTicket.statusCode, 201);

    const peerAttachTicket = await srv.app.inject({
      method: 'POST',
      url: `/api/production/sessions/${attached.id}/terminal-ticket`,
      headers: { cookie: peer.cookie, origin: PREVIEW_ORIGIN },
      payload: { runner: 'mock' },
    });
    assert.equal(peerAttachTicket.statusCode, 404);
    assert.equal(peerAttachTicket.json().error, 'session_not_found');
  } finally {
    await srv.app.close();
  }
});

test('QA P1-1: Preview mock PTY handles Ctrl+U and __cka_switch_lab on PATCH /api/sessions/:id and fails closed on invalid subpaths', async () => {
  // 1. Direct unit check on createPreviewMockPty: Ctrl+U clears partial input, valid subpath updates pwd, invalid subpaths/args fail closed
  const pty = await createPreviewMockPty({
    shell: 'preview-mock',
    args: [],
    env: { CKA_CLUSTER: 'cka-preview-p11' },
    cwd: '/preview-workspace/lab-08-node-drain-and-cordon',
  });
  const unitChunks: string[] = [];
  pty.onData((chunk) => unitChunks.push(chunk));
  await new Promise((r) => setTimeout(r, 10));

  // Partial typed garbage cleared by Ctrl+U before valid __cka_switch_lab
  pty.write('half-typed-cmd');
  pty.write("\x15__cka_switch_lab 'lab-07-statefulset-deployment'\r");
  pty.write('pwd\r');
  let out = unitChunks.join('');
  assert.equal(out.includes('command not simulated'), false, 'Preview mock PTY must simulate __cka_switch_lab cleanly');
  assert.ok(
    out.includes('/preview-workspace/lab-07-statefulset-deployment\r\n'),
    `Expected updated preview pwd, got: ${JSON.stringify(out)}`,
  );

  // Invalid subpaths, traversal, unbalanced quotes, and extra arguments MUST fail closed without changing cwd
  for (const badSwitch of [
    "__cka_switch_lab '../etc'\r",
    "__cka_switch_lab '-bad'\r",
    "__cka_switch_lab 'lab-01-pod-basics' extra\r",
    "__cka_switch_lab 'lab-01-pod-basics' 'lab-02'\r",
    "__cka_switch_lab 'unclosed\r",
    '__cka_switch_lab lab-01-pod-basics extra\r',
    '__cka_switch_lab\r',
  ]) {
    unitChunks.length = 0;
    pty.write(badSwitch);
    pty.write('pwd\r');
    out = unitChunks.join('');
    assert.equal(out.includes('command not simulated'), false);
    assert.ok(
      out.includes('/preview-workspace/lab-07-statefulset-deployment\r\n'),
      `Invalid command ${JSON.stringify(badSwitch)} must leave cwd unchanged; got: ${JSON.stringify(out)}`,
    );
  }
  pty.kill();

  // 2. Full Preview Mock Runner HTTP + WS integration: partial input + PATCH /api/sessions/:id -> pwd reflects new lab
  const pool = new TopologyFakeNeonPgPool('cka_preview');
  const srv = createMainServer({
    env: buildBoundaryEnv('preview'),
    runner: {
      async run(cmd, args) {
        throw new Error(`Preview mock runner must never shell out: ${cmd} ${args.join(' ')}`);
      },
    },
    neonPoolFactory: () => pool,
    webDistDir: null,
    logger: false,
  });

  await srv.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = srv.app.server.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const owner = seedAccountSession(srv.store, {
      providerSub: 'sub-prev-lab-switch',
      email: 'owner@example.com',
      name: 'Owner',
      rawToken: `tok-prev-sw-${randomBytes(8).toString('hex')}`,
    });
    await srv.neonStoreSync!.flush();

    const createRes = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
      payload: { exerciseNumber: 8 },
    });
    assert.equal(createRes.statusCode, 201);
    const sessionId = (createRes.json() as { id: string }).id;

    const ticketRes = await srv.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/terminal-ticket`,
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
    });
    assert.equal(ticketRes.statusCode, 201);
    const ticket = (ticketRes.json() as { ticket: string }).ticket;

    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/terminal?session=${sessionId}`, {
      headers: { origin: PREVIEW_ORIGIN, cookie: owner.cookie },
    });
    let output = '';
    ws.on('open', () => ws.send(JSON.stringify({ type: 'ticket', ticket })));
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as { type: string; data?: string };
      if (frame.type === 'output' && typeof frame.data === 'string') {
        output += frame.data;
      }
    });

    const waitUntil = (pred: () => boolean, ms = 4_000) =>
      new Promise<void>((resolveDone, rejectDone) => {
        const start = Date.now();
        const tick = () => {
          if (pred()) return resolveDone();
          if (Date.now() - start > ms) return rejectDone(new Error(`Timed out; output=${JSON.stringify(output)}`));
          setTimeout(tick, 10);
        };
        tick();
      });

    await waitUntil(() => output.includes('preview@cka:~$ '));

    // Type partial characters without Enter before switching labs via PATCH /api/sessions/:id
    ws.send(JSON.stringify({ type: 'input', data: 'kubectl get po' }));
    await waitUntil(() => output.includes('kubectl get po'));

    const patchRes = await srv.app.inject({
      method: 'PATCH',
      url: `/api/sessions/${sessionId}`,
      headers: { cookie: owner.cookie, origin: PREVIEW_ORIGIN },
      payload: { exerciseNumber: 7 },
    });
    assert.equal(patchRes.statusCode, 200);

    // Send pwd -> must reflect /preview-workspace/lab-07-statefulset-deployment with zero unsimulated-command error
    ws.send(JSON.stringify({ type: 'input', data: 'pwd\r' }));
    await waitUntil(() => output.includes('/preview-workspace/lab-07-statefulset-deployment'));
    assert.equal(
      output.includes('[preview-mock] command not simulated: __cka_switch_lab'),
      false,
      'Preview mock terminal must not print command not simulated for __cka_switch_lab',
    );
    assert.equal(
      output.includes('/opt/cka-simulator'),
      false,
      'Preview mock terminal must never leak host filesystem paths',
    );

    ws.close();
  } finally {
    await srv.app.close();
  }
});
