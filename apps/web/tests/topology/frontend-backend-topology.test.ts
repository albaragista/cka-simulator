import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';

import {
  ApiRequestError,
  apiUrl,
  buildGoogleAuthStartUrl,
  requestTerminalTicket,
  runtimeEnvironment,
  runtimeOrigin,
  terminalUrl,
  type RuntimeEnv,
} from '../../src/lib/api.ts';
import {
  connectTerminalSession,
  type TerminalLike,
  type TerminalSocketLike,
  type TerminalStatus,
} from '../../src/lib/terminalConnection.ts';
import { loadContent } from '../../../../packages/backend/src/content.ts';
import { createMainServer } from '../../../../packages/backend/src/main.ts';
import { createNeonEnvironmentAdapter } from '../../../../packages/backend/src/neonBoundary.ts';
import { EnvelopeVerifier } from '../../../../packages/backend/src/productionBoundary.ts';
import { buildServer } from '../../../../packages/backend/src/server.ts';
import { openStore } from '../../../../packages/backend/src/store.ts';
import {
  PREVIEW_API_BASE,
  PREVIEW_CALLBACK_SECRET,
  PREVIEW_NEON_URL,
  PREVIEW_ORIGIN,
  PREVIEW_RUNNER_SECRET,
  PREVIEW_WS_BASE,
  PROD_API_BASE,
  PROD_CALLBACK_SECRET,
  PROD_NEON_URL,
  PROD_ORIGIN,
  PROD_RUNNER_SECRET,
  PROD_WS_BASE,
  TopologyFakeNeonPgPool,
  buildBoundaryEnv,
  makeFakePty,
  seedAccountSession,
} from '../../../../packages/backend/tests/topology/acceptance-fixtures.ts';

function wrapNodeWebSocket(ws: WebSocket): TerminalSocketLike {
  const wrapper: TerminalSocketLike = {
    get readyState() {
      return ws.readyState;
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data: string) {
      ws.send(data);
    },
    close(code?: number, reason?: string) {
      if (code !== undefined) {
        ws.close(code, reason);
      } else {
        ws.close();
      }
    },
  };
  ws.on('open', () => wrapper.onopen?.({}));
  ws.on('message', (raw) => wrapper.onmessage?.({ data: raw.toString() }));
  ws.on('close', (code, reason) => wrapper.onclose?.({ code, reason: reason.toString() }));
  ws.on('error', (err) => wrapper.onerror?.(err));
  return wrapper;
}

function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  return new Promise((resolveDone, rejectDone) => {
    const start = Date.now();
    const poll = () => {
      if (condition()) {
        resolveDone();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        rejectDone(new Error('Timed out waiting for topology condition'));
        return;
      }
      setTimeout(poll, 10);
    };
    poll();
  });
}

test('frontend routing enforces Production, Preview, and Local isolation and fails closed on untrusted origins', () => {
  const isolatedEnv: RuntimeEnv = {
    PROD: true,
    VITE_API_BASE_URL: PROD_API_BASE,
    VITE_WS_BASE_URL: PROD_WS_BASE,
    VITE_PREVIEW_API_BASE_URL: PREVIEW_API_BASE,
    VITE_PREVIEW_WS_BASE_URL: PREVIEW_WS_BASE,
    VITE_VERCEL_URL: 'cka-pr-14-preview.vercel.app',
  };

  // Production routes strictly to production HTTPS/WSS bases and fails closed when unset.
  assert.equal(runtimeEnvironment(PROD_ORIGIN, isolatedEnv), 'production');
  assert.equal(apiUrl('/api/sessions', PROD_ORIGIN, isolatedEnv), `${PROD_API_BASE}/api/sessions`);
  assert.equal(terminalUrl('s1', PROD_ORIGIN, isolatedEnv), `${PROD_WS_BASE}/ws/terminal?session=s1`);
  assert.equal(
    buildGoogleAuthStartUrl('profile', '/#settings', PROD_ORIGIN, isolatedEnv),
    `${PROD_API_BASE}/api/auth/google/start?scope=profile&returnTo=%2F%23settings`,
  );
  assert.throws(() => apiUrl('/api/sessions', PROD_ORIGIN, { PROD: true }), /Missing production API base URL/);
  assert.throws(() => terminalUrl('s1', PROD_ORIGIN, { PROD: true }), /Missing production WebSocket base URL/);

  // Preview routes strictly to preview bases (or same-origin when unset) and never shares Production URLs.
  assert.equal(runtimeEnvironment(PREVIEW_ORIGIN, isolatedEnv), 'preview');
  assert.equal(runtimeEnvironment('https://cka-pr-14-preview.vercel.app', isolatedEnv), 'preview');
  assert.equal(apiUrl('/api/sessions', PREVIEW_ORIGIN, isolatedEnv), `${PREVIEW_API_BASE}/api/sessions`);
  assert.equal(terminalUrl('s1', PREVIEW_ORIGIN, isolatedEnv), `${PREVIEW_WS_BASE}/ws/terminal?session=s1`);
  assert.equal(
    apiUrl('/api/sessions', PREVIEW_ORIGIN, { PROD: true, VITE_API_BASE_URL: PROD_API_BASE, VITE_WS_BASE_URL: PROD_WS_BASE }),
    `${PREVIEW_ORIGIN}/api/sessions`,
  );
  assert.throws(
    () =>
      apiUrl('/api/sessions', PREVIEW_ORIGIN, {
        PROD: true,
        VITE_API_BASE_URL: PROD_API_BASE,
        VITE_PREVIEW_API_BASE_URL: PROD_API_BASE,
      }),
    /cannot share or target a production or local origin/i,
  );
  assert.throws(
    () =>
      terminalUrl('s1', PROD_ORIGIN, {
        PROD: true,
        VITE_WS_BASE_URL: PREVIEW_WS_BASE,
        VITE_PREVIEW_WS_BASE_URL: PREVIEW_WS_BASE,
      }),
    /cannot share or target a preview or local origin/i,
  );

  // Local works even under PROD=true (Docker nginx) with relative API and local WS.
  for (const localOrigin of ['http://localhost:5173', 'http://localhost:8080', 'http://127.0.0.1:5173', 'http://[::1]:5173']) {
    assert.equal(runtimeEnvironment(localOrigin, isolatedEnv), 'local');
    assert.equal(apiUrl('/api/sessions', localOrigin, isolatedEnv), '/api/sessions');
    assert.equal(terminalUrl('s1', localOrigin, isolatedEnv), `${localOrigin.replace('http:', 'ws:')}/ws/terminal?session=s1`);
  }

  // Unknown and unlisted *.vercel.app origins fail closed.
  for (const untrusted of ['https://evil.example', 'https://cka-unlisted.vercel.app']) {
    assert.throws(() => runtimeOrigin(untrusted, isolatedEnv), /Unsupported frontend origin/);
    assert.throws(() => apiUrl('/api/sessions', untrusted, isolatedEnv), /Unsupported frontend origin/);
    assert.throws(() => terminalUrl('s1', untrusted, isolatedEnv), /Unsupported frontend origin/);
  }
});

test('end-to-end PR #15 + PR #13 + PR #21: frontend ticket handshake attaches real Production and Preview Neon backends and rejects CSRF/auth/replay', async () => {
  const scenarios = [
    {
      envName: 'production' as const,
      schema: 'cka_production' as const,
      neonUrl: PROD_NEON_URL,
      runnerSecret: PROD_RUNNER_SECRET,
      callbackSecret: PROD_CALLBACK_SECRET,
      origin: PROD_ORIGIN,
      expectedApiBase: PROD_API_BASE,
      expectedWsBase: PROD_WS_BASE,
      expectedRunnerBody: 'production',
      frontendEnv: {
        PROD: true,
        VITE_API_BASE_URL: PROD_API_BASE,
        VITE_WS_BASE_URL: PROD_WS_BASE,
      } satisfies RuntimeEnv,
    },
    {
      envName: 'preview' as const,
      schema: 'cka_preview' as const,
      neonUrl: PREVIEW_NEON_URL,
      runnerSecret: PREVIEW_RUNNER_SECRET,
      callbackSecret: PREVIEW_CALLBACK_SECRET,
      origin: PREVIEW_ORIGIN,
      expectedApiBase: PREVIEW_API_BASE,
      expectedWsBase: PREVIEW_WS_BASE,
      expectedRunnerBody: 'mock',
      frontendEnv: {
        PROD: true,
        VITE_PREVIEW_API_BASE_URL: PREVIEW_API_BASE,
        VITE_PREVIEW_WS_BASE_URL: PREVIEW_WS_BASE,
      } satisfies RuntimeEnv,
    },
  ];

  for (const scenario of scenarios) {
    const pool = new TopologyFakeNeonPgPool(scenario.schema);
    const neon = createNeonEnvironmentAdapter({
      environment: scenario.envName,
      connectionString: scenario.neonUrl,
      schema: scenario.schema,
      poolFactory: () => pool,
    });

    const owner = seedAccountSession(neon.store, {
      providerSub: `sub-${scenario.envName}-owner`,
      email: 'owner@example.com',
      name: 'Owner',
      rawToken: `tok-${scenario.envName}-owner`,
    });
    const intruder = seedAccountSession(neon.store, {
      providerSub: `sub-${scenario.envName}-intruder`,
      email: 'intruder@example.com',
      name: 'Intruder',
      rawToken: `tok-${scenario.envName}-intruder`,
    });

    const sessionId = `sess-${scenario.envName}-e2e`;
    neon.store.createSession({
      id: sessionId,
      accountId: owner.accountId,
      kind: 'exercise',
      examId: null,
      exerciseNumber: 1,
      status: 'running',
      clusterName: `cka-${scenario.envName}`,
      createdAt: '2026-06-01T00:00:00.000Z',
    });
    await neon.storeSync.flush();

    const ptyControllers: ReturnType<typeof makeFakePty>[] = [];
    const liveSession = {
      id: sessionId,
      status: 'running' as const,
      cluster: { name: `cka-${scenario.envName}`, context: `kind-cka-${scenario.envName}`, kubeconfig: '/tmp/fake-k' },
      createdAt: '2026-06-01T00:00:00.000Z',
    };

    const app = buildServer({
      content: loadContent(),
      store: neon.store,
      neonStoreSync: neon.storeSync,
      sessions: {
        get: (id: string) => (id === sessionId ? liveSession : null),
        attachSocket: () => () => {},
        now: () => new Date('2026-06-01T00:00:00.000Z'),
      } as never,
      createPty: async () => {
        const ctrl = makeFakePty({ initialPrompt: `prompt:${scenario.envName}> ` });
        ptyControllers.push(ctrl);
        return ctrl.pty;
      },
      authEnv: {
        CKA_PUBLIC_MODE: 'true',
        CKA_AUTH_ALLOWED_EMAILS: 'owner@example.com',
        CKA_ALLOWED_ORIGINS: scenario.origin,
      },
      authNow: () => new Date('2026-06-01T00:00:00.000Z'),
      productionBoundary: {
        jobs: neon.jobs,
        runnerVerifier: new EnvelopeVerifier(
          scenario.runnerSecret,
          60_000,
          neon.nonces,
          `${scenario.envName}:runner-nonces`,
          'cka-runner',
          'current',
          {},
          true,
          scenario.envName,
        ),
        callbackVerifier: new EnvelopeVerifier(
          scenario.callbackSecret,
          60_000,
          neon.nonces,
          `${scenario.envName}:callback-nonces`,
          'cka-callback',
          'current',
          {},
          true,
          scenario.envName,
        ),
        tickets: neon.tickets,
        environment: scenario.envName,
      },
    });

    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    assert.ok(addr && typeof addr !== 'string');
    const localHttpBase = `http://127.0.0.1:${addr.port}`;
    const localWsBase = `ws://127.0.0.1:${addr.port}`;

    const realFetch = globalThis.fetch;
    let activeBrowserOrigin = scenario.origin;
    let activeBrowserCookie = owner.cookie;
    const recordedFetchCalls: Array<{ url: string; credentials?: RequestCredentials; body?: string; csrfHeader?: string }> = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const requestedUrl = String(input);
      assert.ok(
        requestedUrl.startsWith(scenario.expectedApiBase),
        `${scenario.envName}: expected API URL to start with ${scenario.expectedApiBase}, got ${requestedUrl}`,
      );
      const parsed = new URL(requestedUrl);
      const headers = new Headers(init?.headers);
      recordedFetchCalls.push({
        url: requestedUrl,
        credentials: init?.credentials,
        body: typeof init?.body === 'string' ? init.body : undefined,
        csrfHeader: headers.get('x-csrf-token') ?? undefined,
      });
      headers.set('origin', activeBrowserOrigin);
      headers.set('cookie', activeBrowserCookie);
      return realFetch(`${localHttpBase}${parsed.pathname}${parsed.search}`, {
        ...init,
        headers,
      });
    }) as typeof fetch;

    try {
      // 1. Happy path: frontend mints single-use ticket via real backend, opens WS, sends ticket first, gates resize/input until PTY prompt, then exchanges frames.
      const output: string[] = [];
      const statuses: TerminalStatus[] = [];
      const term: TerminalLike = { cols: 110, rows: 32, write: (d) => output.push(d) };
      let issuedTicket = '';
      let openedWsUrl = '';

      const handle = connectTerminalSession({
        sessionId,
        term,
        refit: () => {},
        onStatus: (s) => statuses.push(s),
        currentOrigin: scenario.origin,
        env: scenario.frontendEnv,
        requestTicket: async (sid, orig, env) => {
          const res = await requestTerminalTicket(sid, orig, env);
          issuedTicket = res.ticket;
          return res;
        },
        createWebSocket: (url) => {
          openedWsUrl = url;
          assert.equal(url, `${scenario.expectedWsBase}/ws/terminal?session=${encodeURIComponent(sessionId)}`);
          assert.equal(url.includes(issuedTicket), false, 'Terminal ticket must never appear in WebSocket URL');
          const parsed = new URL(url);
          return wrapNodeWebSocket(
            new WebSocket(`${localWsBase}${parsed.pathname}${parsed.search}`, {
              headers: { origin: activeBrowserOrigin, cookie: activeBrowserCookie },
            }),
          );
        },
        openReadyState: WebSocket.OPEN,
      });

      await waitFor(() => statuses.includes('open'));
      assert.equal(recordedFetchCalls.length, 1);
      assert.equal(recordedFetchCalls[0]!.credentials, 'include');
      assert.equal(recordedFetchCalls[0]!.csrfHeader, undefined);
      assert.deepEqual(JSON.parse(recordedFetchCalls[0]!.body!), { runner: scenario.expectedRunnerBody });
      assert.equal(openedWsUrl, `${scenario.expectedWsBase}/ws/terminal?session=${encodeURIComponent(sessionId)}`);
      assert.deepEqual(statuses, ['connecting', 'open']);
      assert.deepEqual(output, [`prompt:${scenario.envName}> `]);
      assert.equal(ptyControllers.length, 1);
      await waitFor(() => ptyControllers[0]!.resizes.length === 1);
      assert.deepEqual(ptyControllers[0]!.resizes[0], { cols: 110, rows: 32 });

      handle.sendInput('kubectl get nodes\n');
      await waitFor(() => output.includes('echo:kubectl get nodes\n'));
      handle.dispose();

      // 2. Replay of the already-redeemed ticket fails closed on live backend with 1008 -> frontend status 'error', 0 extra PTYs.
      const replayStatuses: TerminalStatus[] = [];
      const replayHandle = connectTerminalSession({
        sessionId,
        term: { cols: 80, rows: 24, write: () => {} },
        refit: () => {},
        onStatus: (s) => replayStatuses.push(s),
        currentOrigin: scenario.origin,
        env: scenario.frontendEnv,
        requestTicket: async () => ({ ticket: issuedTicket }),
        createWebSocket: (url) => {
          const parsed = new URL(url);
          return wrapNodeWebSocket(
            new WebSocket(`${localWsBase}${parsed.pathname}${parsed.search}`, {
              headers: { origin: activeBrowserOrigin, cookie: activeBrowserCookie },
            }),
          );
        },
        openReadyState: WebSocket.OPEN,
      });
      await waitFor(() => replayStatuses.includes('error'));
      assert.deepEqual(replayStatuses, ['connecting', 'error']);
      assert.equal(ptyControllers.length, 1);
      replayHandle.dispose();

      // 3. Disallowed Origin CSRF rejection fails requestTerminalTicket with 403 CSRF_FORBIDDEN and opens 0 WebSockets.
      activeBrowserOrigin = 'https://evil.example';
      await assert.rejects(
        requestTerminalTicket(sessionId, scenario.origin, scenario.frontendEnv),
        (err: unknown) => {
          assert.ok(err instanceof ApiRequestError);
          assert.equal(err.status, 403);
          assert.equal(err.code, 'CSRF_FORBIDDEN');
          return true;
        },
      );
      let wsOpenedOnFailure = 0;
      const csrfStatuses: TerminalStatus[] = [];
      const csrfHandle = connectTerminalSession({
        sessionId,
        term: { cols: 80, rows: 24, write: () => {} },
        refit: () => {},
        onStatus: (s) => csrfStatuses.push(s),
        currentOrigin: scenario.origin,
        env: scenario.frontendEnv,
        createWebSocket: (url) => {
          wsOpenedOnFailure += 1;
          return wrapNodeWebSocket(new WebSocket(url));
        },
        openReadyState: WebSocket.OPEN,
      });
      await waitFor(() => csrfStatuses.includes('error'));
      assert.equal(wsOpenedOnFailure, 0);
      csrfHandle.dispose();

      // 4. Non-allowlisted user cookie fails requestTerminalTicket with 401 UNAUTHORIZED and opens 0 WebSockets.
      activeBrowserOrigin = scenario.origin;
      activeBrowserCookie = intruder.cookie;
      await assert.rejects(
        requestTerminalTicket(sessionId, scenario.origin, scenario.frontendEnv),
        (err: unknown) => {
          assert.ok(err instanceof ApiRequestError);
          assert.equal(err.status, 401);
          return true;
        },
      );
    } finally {
      globalThis.fetch = realFetch;
      await app.close();
      await neon.pool.end();
    }
  }
});

test('end-to-end local SQLite fallback: frontend connects directly to local backend WS without terminal-ticket API', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-topo-fe-local-'));
  const store = openStore(join(dir, 'local.db'));
  const sessionId = 'sess-local-direct';
  const ptyControllers: ReturnType<typeof makeFakePty>[] = [];

  const liveSession = {
    id: sessionId,
    status: 'running' as const,
    cluster: { name: 'cka-local', context: 'kind-cka-local', kubeconfig: '/tmp/fake-local-k' },
    createdAt: '2026-06-01T00:00:00.000Z',
  };

  const app = buildServer({
    content: loadContent(),
    store,
    sessions: {
      get: (id: string) => (id === sessionId ? liveSession : null),
      attachSocket: () => () => {},
      now: () => new Date('2026-06-01T00:00:00.000Z'),
    } as never,
    createPty: async () => {
      const ctrl = makeFakePty({ initialPrompt: 'local$ ' });
      ptyControllers.push(ctrl);
      return ctrl.pty;
    },
    authEnv: { CKA_PUBLIC_MODE: 'false' },
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  assert.ok(addr && typeof addr !== 'string');
  const localWsBase = `ws://127.0.0.1:${addr.port}`;

  try {
    const output: string[] = [];
    const statuses: TerminalStatus[] = [];
    let ticketCalls = 0;

    const handle = connectTerminalSession({
      sessionId,
      term: { cols: 100, rows: 30, write: (d) => output.push(d) },
      refit: () => {},
      onStatus: (s) => statuses.push(s),
      currentOrigin: 'http://localhost:8080',
      env: { PROD: true },
      requestTicket: async () => {
        ticketCalls += 1;
        throw new Error('Local mode must not call requestTerminalTicket');
      },
      createWebSocket: (url) => {
        assert.equal(url, `ws://localhost:8080/ws/terminal?session=${encodeURIComponent(sessionId)}`);
        const parsed = new URL(url);
        return wrapNodeWebSocket(new WebSocket(`${localWsBase}${parsed.pathname}${parsed.search}`));
      },
      openReadyState: WebSocket.OPEN,
    });

    await waitFor(() => statuses.includes('open') && output.includes('local$ '));
    assert.equal(ticketCalls, 0);
    assert.equal(ptyControllers.length, 1);
    await waitFor(() => ptyControllers[0]!.resizes.length === 1);
    assert.deepEqual(ptyControllers[0]!.resizes[0], { cols: 100, rows: 30 });

    handle.sendInput('k get po\n');
    await waitFor(() => output.includes('echo:k get po\n'));
    handle.dispose();
  } finally {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('end-to-end single-container Vercel Preview topology: SPA meta injection -> dynamic preview origin -> mock session + ticketed mock terminal', async () => {
  const distDir = mkdtempSync(join(tmpdir(), 'cka-topo-preview-dist-'));
  writeFileSync(
    join(distDir, 'index.html'),
    '<!doctype html><html><head><title>CKA</title></head><body><div id="root"></div></body></html>',
    'utf8',
  );
  const dynamicBranchHost = 'cka-git-development-topo.vercel.app';
  const dynamicBranchOrigin = `https://${dynamicBranchHost}`;
  const pool = new TopologyFakeNeonPgPool('cka_preview');

  const srv = createMainServer({
    env: {
      ...buildBoundaryEnv('preview'),
      VERCEL_ENV: 'preview',
      VERCEL_BRANCH_URL: dynamicBranchHost,
    },
    runner: {
      async run(cmd, args) {
        throw new Error(`Preview topology must never shell out: ${cmd} ${args.join(' ')}`);
      },
    },
    neonPoolFactory: () => pool,
    webDistDir: distDir,
    logger: false,
  });

  await srv.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = srv.app.server.address();
  assert.ok(addr && typeof addr !== 'string');
  const localHttpBase = `http://127.0.0.1:${addr.port}`;
  const localWsBase = `ws://127.0.0.1:${addr.port}`;

  const realFetch = globalThis.fetch;
  try {
    // 1. Unauthenticated GET / and GET /api/prerequisites both succeed with 0 Neon SQL
    const htmlRes = await srv.app.inject({ method: 'GET', url: '/' });
    assert.equal(htmlRes.statusCode, 200);
    const metaMatch = htmlRes.body.match(/<meta name="cka-preview-origins" content="([^"]+)" \/>/);
    assert.ok(metaMatch, 'Preview index.html must inject cka-preview-origins meta tag');
    const injectedMetaContent = metaMatch[1]!;

    const prereqRes = await srv.app.inject({ method: 'GET', url: '/api/prerequisites' });
    assert.equal(prereqRes.statusCode, 200);
    assert.equal(srv.neonPool?.initialized, false);
    assert.equal(pool.queries.length, 0);

    // 2. Frontend resolveRuntime accepts dynamic Preview origin from injected <meta> (no build-time VITE_VERCEL_* needed)
    const runtimeEnv: RuntimeEnv = { PROD: true, META_ALLOWED_PREVIEW_ORIGINS: injectedMetaContent };
    assert.equal(runtimeEnvironment(dynamicBranchOrigin, runtimeEnv), 'preview');
    assert.equal(
      buildGoogleAuthStartUrl('profile', '/', dynamicBranchOrigin, runtimeEnv),
      `${dynamicBranchOrigin}/api/auth/google/start?scope=profile&returnTo=%2F`,
    );
    assert.throws(
      () => runtimeOrigin('https://unlisted-pr.vercel.app', runtimeEnv),
      /Unsupported frontend origin/,
    );

    // 3. Authenticated owner creates a Preview mock session and attaches via ticketed WS into Preview mock PTY
    const owner = seedAccountSession(srv.store, {
      providerSub: 'sub-topo-preview-owner',
      email: 'owner@example.com',
      name: 'Owner',
      rawToken: 'tok-topo-preview-owner',
    });
    await srv.neonStoreSync!.flush();

    const createRes = await srv.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: owner.cookie, origin: dynamicBranchOrigin },
      payload: { exerciseNumber: 1 },
    });
    assert.equal(createRes.statusCode, 201);
    const sessionId = (createRes.json() as { id: string }).id;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const parsed = new URL(String(input));
      const headers = new Headers(init?.headers);
      headers.set('origin', dynamicBranchOrigin);
      headers.set('cookie', owner.cookie);
      return realFetch(`${localHttpBase}${parsed.pathname}${parsed.search}`, {
        ...init,
        headers,
      });
    }) as typeof fetch;

    const output: string[] = [];
    const statuses: TerminalStatus[] = [];
    const handle = connectTerminalSession({
      sessionId,
      term: { cols: 100, rows: 30, write: (d) => output.push(d) },
      refit: () => {},
      onStatus: (s) => statuses.push(s),
      currentOrigin: dynamicBranchOrigin,
      env: runtimeEnv,
      createWebSocket: (url) => {
        assert.equal(url, `wss://${dynamicBranchHost}/ws/terminal?session=${encodeURIComponent(sessionId)}`);
        const parsed = new URL(url);
        return wrapNodeWebSocket(
          new WebSocket(`${localWsBase}${parsed.pathname}${parsed.search}`, {
            headers: { origin: dynamicBranchOrigin, cookie: owner.cookie },
          }),
        );
      },
      openReadyState: WebSocket.OPEN,
    });

    await waitFor(() => statuses.includes('open') && output.join('').includes('preview@cka:~$ '));
    handle.sendInput('kubectl get nodes\r');
    await waitFor(() => output.join('').includes('-control-plane'));
    handle.dispose();
  } finally {
    globalThis.fetch = realFetch;
    await srv.app.close();
    rmSync(distDir, { recursive: true, force: true });
  }
});
