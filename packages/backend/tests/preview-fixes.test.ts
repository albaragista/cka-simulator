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
import type { CommandRunner } from '../src/shell.ts';
import {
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
  mkdirSync(assets, { recursive: true });
  writeFileSync(
    join(dist, 'index.html'),
    '<!doctype html><html><head><title>CKA</title></head><body><div id="root"></div></body></html>',
    'utf8',
  );
  writeFileSync(join(assets, 'app-abc123.js'), 'console.log("cka-app");', 'utf8');
  writeFileSync(join(assets, 'styles-abc123.css'), 'body{color:#fff;}', 'utf8');
  writeFileSync(join(dist, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');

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
    assert.equal(unauthApi.statusCode, 401);

    // 6. Strict path traversal and escaping symlink rejection
    const traversalPaths = [
      '/../secret-outside.txt',
      '/%2e%2e/secret-outside.txt',
      '/assets/%2e%2e/%2e%2e/secret-outside.txt',
      '/assets/..%2f..%2fsecret-outside.txt',
      '/%252e%252e/secret-outside.txt',
      '/assets/app-abc123.js%00.txt',
      '/%00',
      '/..\\secret-outside.txt',
      '/escape-link.txt',
      '/assets/escape-asset.js',
    ];
    for (const badPath of traversalPaths) {
      const res = await srv.app.inject({ method: 'GET', url: badPath });
      assert.equal(res.statusCode, 404, `traversal path ${badPath} must return 404`);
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
    'cka-simulator.duckdns.org',
    'cka.vercel.app?x=1',
    'cka.vercel.app#h',
    'cka.vercel.app,other.vercel.app',
    ' cka.vercel.app',
  ]) {
    assert.equal(parseVercelPreviewOrigin(badHost), null, `must reject invalid VERCEL_URL host: ${badHost}`);
  }

  // resolveSanitizedPreviewOrigins excludes Production, localhost, and wildcards even from CKA_ALLOWED_ORIGINS
  const sanitized = resolveSanitizedPreviewOrigins({
    CKA_ENVIRONMENT: 'preview',
    VERCEL_ENV: 'preview',
    CKA_ALLOWED_ORIGINS: `${PREVIEW_ORIGIN},${PROD_ORIGIN},http://localhost:5173,https://*.vercel.app`,
    VERCEL_URL: dynamicDeploy,
    VERCEL_BRANCH_URL: 'cka-simulator.duckdns.org',
  });
  assert.deepEqual(sanitized, [`https://${dynamicDeploy}`, PREVIEW_ORIGIN]);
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
      headers: { cookie: owner.cookie },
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
        const text = raw.toString();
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
      headers: { cookie: owner.cookie },
    });
    assert.equal(pauseRes.statusCode, 200);
    assert.equal(pauseRes.json().status, 'paused');

    const resumeRes = await srv.app.inject({
      method: 'POST',
      url: `/api/sessions/${created.id}/resume`,
      headers: { cookie: owner.cookie },
    });
    assert.equal(resumeRes.statusCode, 200);
    assert.equal(resumeRes.json().status, 'running');

    const delRes = await srv.app.inject({
      method: 'DELETE',
      url: `/api/sessions/${created.id}`,
      headers: { cookie: owner.cookie },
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
