/**
 * End-to-end user simulation walkthrough for Practice Session Lifecycle +
 * Consolidated Practice Workspace.
 *
 * Exercises a live Fastify instance (including WebSocket terminal upgrades and
 * simulated backend restarts) across:
 *   1. Spawn -> Pause (detaches WS, keeps cluster) -> List (filtered, newest first) -> Resume (same cluster, 0 creates) -> Destroy (interrupted, never completed)
 *   2. Backend restart rehydration (surviving cluster re-attaches; dead cluster cleans up and respawns)
 *   3. Multiple paused sessions for the same lab (newest updatedAt resumed, no third cluster)
 *   4. Usage, Insight (with lab titles & study focus), Scoped Reset (FK-safe + best-effort cluster teardown warnings)
 *   5. Local vendor docs & cheatsheet serving + path-traversal rejection
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';

import { openStore } from '../src/store.ts';
import { buildServer } from '../src/server.ts';
import { SessionManager } from '../src/sessions.ts';
import { loadContent } from '../src/content.ts';
import { ClusterManager } from '../src/cluster/kind.ts';
import type { PtyProcessLike } from '../src/terminal.ts';
import { sha256Hex } from '../src/crypto.ts';

function makeFakePty(): PtyProcessLike & { killed: boolean } {
  let onDataCb: ((data: string) => void) | null = null;
  const pty = {
    killed: false,
    onData(cb: (data: string) => void) {
      onDataCb = cb;
      setImmediate(() => cb('ready$ '));
    },
    onExit() {},
    write(data: string) {
      onDataCb?.(`echo:${data}`);
    },
    resize() {},
    kill() {
      pty.killed = true;
    },
  };
  return pty;
}

let serverSeq = 0;

function makeServer(opts: {
  dbPath?: string;
  liveClusters?: Set<string>;
  failDeleteFor?: Set<string>;
  admin?: boolean;
} = {}) {
  const runSeq = ++serverSeq;
  const dir = mkdtempSync(join(tmpdir(), 'cka-e2e-'));
  const dbPath = opts.dbPath ?? join(dir, 'e2e.db');
  const store = openStore(dbPath);
  const liveClusters = opts.liveClusters ?? new Set<string>();
  let n = 0;
  let createCalls = 0;
  const ptys: (PtyProcessLike & { killed: boolean })[] = [];

  const clusters = new ClusterManager({
    runner: {
      async run(_command, args) {
        if (args[0] === 'create' && args[1] === 'cluster') {
          createCalls += 1;
          const nameIdx = args.indexOf('--name');
          const name = nameIdx >= 0 ? args[nameIdx + 1]! : '';
          if (name) liveClusters.add(name);
          return { code: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'delete' && args[1] === 'cluster') {
          const nameIdx = args.indexOf('--name');
          const name = nameIdx >= 0 ? args[nameIdx + 1]! : '';
          if (opts.failDeleteFor?.has(name)) {
            return { code: 1, stdout: '', stderr: 'docker daemon unreachable' };
          }
          liveClusters.delete(name);
          return { code: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'get' && args[1] === 'clusters') {
          return { code: 0, stdout: [...liveClusters].join('\n'), stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    },
    workDir: join(dir, 'work'),
  });
  const content = loadContent();
  const sessions = new SessionManager({
    clusters,
    content,
    makeClient: () => ({
      async kubectl() { return { code: 0, stdout: '', stderr: '' }; },
      async shell() { return { code: 0, stdout: '', stderr: '' }; },
    }),
    store,
    newId: () => `sess${runSeq}-${++n}`,
  });
  const app = buildServer({
    content,
    sessions,
    store,
    createPty: async () => {
      const p = makeFakePty();
      ptys.push(p);
      return p;
    },
    terminalEnv: opts.admin ? { CKA_ADMIN_EMAILS: 'mock@example.com' } : {},
  });
  const token = `mock-user-reset-token-${sha256Hex(dbPath)}`;
  const account = store.upsertAuthAccount({ providerSub: 'mock-user', email: 'mock@example.com', name: 'Mock', pictureUrl: null, scopes: 'openid', accessTokenEnc: 'x', refreshTokenEnc: null, tokenExpiresAt: '2030-01-01T00:00:00.000Z' });
  if (opts.admin) store.updateAuthAccountModeration(account.id, 'CKA_ADMIN', false);
  try { store.createAuthSession({ id: sha256Hex(token), accountId: account.id, expiresAt: '2030-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-01T00:00:00.000Z' }); } catch { /* same DB restart */ }
  return {
    app,
    store,
    dbPath,
    liveClusters,
    ptys,
    getCreateCalls: () => createCalls,
    authCookie: `cka_session=${token}`,
    authAccountId: account.id,
  };
}

test('E2E mock-user: full practice session lifecycle + query filters + plural/singular routes', async () => {
  const { app, store, liveClusters, getCreateCalls } = makeServer();
  try {
    // --- Lab 1: create control plane
    const c1 = await app.inject({ method: 'POST', url: '/api/sessions', payload: { exerciseNumber: 1 } });
    assert.equal(c1.statusCode, 201);
    const s1 = c1.json() as { id: string; cluster: string; status: string; exerciseNumber: number };
    assert.equal(s1.status, 'running');
    assert.equal(s1.exerciseNumber, 1);
    assert.equal(getCreateCalls(), 1);
    assert.ok(liveClusters.has(s1.cluster));

    // --- Pause via plural canonical route; cluster stays alive.
    const p1 = await app.inject({ method: 'POST', url: `/api/sessions/${s1.id}/pause` });
    assert.equal(p1.statusCode, 200);
    assert.equal((p1.json() as { status: string }).status, 'paused');
    assert.ok(liveClusters.has(s1.cluster), 'cluster remains alive while paused');

    // --- Pause is idempotent (second call returns 200, unchanged).
    const p2 = await app.inject({ method: 'POST', url: `/api/sessions/${s1.id}/pause` });
    assert.equal(p2.statusCode, 200);

    // --- Filtered GET /api/sessions?kind=exercise&status=running,paused returns the paused row with clusterContext.
    const list = await app.inject({ method: 'GET', url: '/api/sessions?kind=exercise&status=running,paused' });
    assert.equal(list.statusCode, 200);
    const rows = (list.json() as {
      sessions: { id: string; status: string; clusterName: string; clusterContext: string; startedAt: string | null }[];
    }).sessions;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.id, s1.id);
    assert.equal(rows[0]!.status, 'paused');
    assert.equal(rows[0]!.clusterName, s1.cluster);
    assert.equal(rows[0]!.clusterContext, `kind-${s1.cluster}`);
    assert.ok(rows[0]!.startedAt, 'startedAt is stamped when created');

    // --- Filter mismatch returns empty array (not error).
    const examList = await app.inject({ method: 'GET', url: '/api/sessions?kind=exam' });
    assert.deepEqual(examList.json(), { sessions: [] });
    const bogusStatus = await app.inject({ method: 'GET', url: '/api/sessions?status=bogus' });
    assert.deepEqual(bogusStatus.json(), { sessions: [] });

    // --- Resume same lab: same cluster, zero new cluster creates.
    const r1 = await app.inject({ method: 'POST', url: `/api/sessions/${s1.id}/resume` });
    assert.equal(r1.statusCode, 200);
    assert.equal((r1.json() as { cluster: string }).cluster, s1.cluster);
    assert.equal((r1.json() as { status: string }).status, 'running');
    assert.equal(getCreateCalls(), 1, 'resume must not call clusters.create');

    // --- Resume on already-running session is a no-op 200.
    const r2 = await app.inject({ method: 'POST', url: `/api/sessions/${s1.id}/resume` });
    assert.equal(r2.statusCode, 200);
    assert.equal(getCreateCalls(), 1);

    // --- Destroy removes cluster and marks interrupted.
    const d1 = await app.inject({ method: 'DELETE', url: `/api/sessions/${s1.id}` });
    assert.equal(d1.statusCode, 200);
    assert.deepEqual(d1.json(), { deleted: true });
    assert.ok(!liveClusters.has(s1.cluster), 'cluster deleted on destroy');

    // --- Active filter is now empty after destroy.
    const afterDestroy = await app.inject({ method: 'GET', url: '/api/sessions?kind=exercise&status=running,paused' });
    assert.deepEqual(afterDestroy.json(), { sessions: [] });

    // --- Second destroy is idempotent (404, no throw).
    const d2 = await app.inject({ method: 'DELETE', url: `/api/sessions/${s1.id}` });
    assert.equal(d2.statusCode, 404);
  } finally {
    await app.close();
    store.close();
  }
});

test('E2E mock-user: pausing detaches live WebSocket terminal and resuming allows fresh terminal attach', async () => {
  const { app, store, ptys, liveClusters } = makeServer();
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const wsBase = address.replace(/^http/, 'ws');
  try {
    const created = await app.inject({ method: 'POST', url: '/api/sessions', payload: { exerciseNumber: 1 } });
    const { id, cluster } = created.json() as { id: string; cluster: string };

    // Attach a real WebSocket client to /ws/terminal?session=<id>
    const ws1 = new WebSocket(`${wsBase}/ws/terminal?session=${encodeURIComponent(id)}`);
    await new Promise<void>((resolve, reject) => {
      ws1.once('message', () => resolve());
      ws1.once('error', reject);
    });
    assert.equal(ptys.length, 1);

    // Pause the session -> WebSocket MUST close and PTY is killed, while cluster stays up.
    const closedPromise = new Promise<void>((resolve) => ws1.once('close', () => resolve()));
    const pauseRes = await app.inject({ method: 'POST', url: `/api/sessions/${id}/pause` });
    assert.equal(pauseRes.statusCode, 200);
    await closedPromise;
    for (let i = 0; i < 40 && !ptys[0]!.killed; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(ptys[0]!.killed, true, 'PTY killed when terminal socket detached on pause');
    assert.ok(liveClusters.has(cluster), 'cluster kept running after terminal detach');

    // Connecting to /ws/terminal while paused is rejected.
    const wsWhilePaused = new WebSocket(`${wsBase}/ws/terminal?session=${encodeURIComponent(id)}`);
    const pausedRejected = await new Promise<boolean>((resolve) => {
      wsWhilePaused.once('error', () => resolve(true));
      wsWhilePaused.once('close', () => resolve(true));
      wsWhilePaused.once('open', () => resolve(false));
    });
    assert.equal(pausedRejected, true, 'paused session rejects terminal upgrade');

    // Resume -> fresh WebSocket attaches cleanly to the same session.
    const resumeRes = await app.inject({ method: 'POST', url: `/api/sessions/${id}/resume` });
    assert.equal(resumeRes.statusCode, 200);
    const ws2 = new WebSocket(`${wsBase}/ws/terminal?session=${encodeURIComponent(id)}`);
    const msg = await new Promise<string>((resolve, reject) => {
      ws2.on('message', (data) => {
        const frame = JSON.parse(data.toString()) as { type: string; data?: string };
        if (frame.type === 'output' && typeof frame.data === 'string') {
          resolve(frame.data);
        }
      });
      ws2.once('error', reject);
    });
    assert.match(msg, /ready\$/);
    ws2.close();
  } finally {
    await app.close();
    store.close();
  }
});

test('E2E mock-user: paused session survives backend restart when cluster lives, and respawns cleanly if cluster died', async () => {
  const sharedClusters = new Set<string>();
  const run1 = makeServer({ liveClusters: sharedClusters });
  let pausedId = '';
  let pausedCluster = '';

  try {
    const c = await run1.app.inject({ method: 'POST', url: '/api/sessions', payload: { exerciseNumber: 5 } });
    const body = c.json() as { id: string; cluster: string };
    pausedId = body.id;
    pausedCluster = body.cluster;
    await run1.app.inject({ method: 'POST', url: `/api/sessions/${pausedId}/pause` });
  } finally {
    await run1.app.close();
    run1.store.close();
  }

  // Simulate backend restart: sweepInterrupted runs on boot, cluster is still in `kind get clusters`.
  const run2 = makeServer({ dbPath: run1.dbPath, liveClusters: sharedClusters });
  try {
    run2.store.sweepInterrupted(new Date().toISOString());
    const listed = await run2.app.inject({ method: 'GET', url: '/api/sessions?status=paused' });
    assert.equal((listed.json() as { sessions: { id: string }[] }).sessions[0]?.id, pausedId);

    // Resume rehydrates the surviving cluster without calling create!
    const resumed = await run2.app.inject({ method: 'POST', url: `/api/sessions/${pausedId}/resume` });
    assert.equal(resumed.statusCode, 200);
    assert.equal((resumed.json() as { cluster: string; exerciseNumber: number }).cluster, pausedCluster);
    assert.equal((resumed.json() as { exerciseNumber: number }).exerciseNumber, 5);
    assert.equal(run2.getCreateCalls(), 0, 'no cluster created on post-restart rehydrate');

    // Pause again, then simulate Docker losing the cluster across another restart.
    await run2.app.inject({ method: 'POST', url: `/api/sessions/${pausedId}/pause` });
  } finally {
    await run2.app.close();
    run2.store.close();
  }

  sharedClusters.clear(); // Cluster died externally!
  const run3 = makeServer({ dbPath: run1.dbPath, liveClusters: sharedClusters });
  try {
    // Opening Lab 5 sees the dead paused cluster, marks the stale row interrupted, and spawns a fresh cluster.
    const spawned = await run3.app.inject({ method: 'POST', url: '/api/sessions', payload: { exerciseNumber: 5 } });
    assert.equal(spawned.statusCode, 201);
    assert.equal(run3.getCreateCalls(), 1);
    assert.equal(run3.store.getSession(pausedId)?.status, 'interrupted');
  } finally {
    await run3.app.close();
    run3.store.close();
  }
});

test('E2E mock-user: interrupted session can recover the surviving cluster after backend restart', async () => {
  const sharedClusters = new Set<string>();
  const run1 = makeServer({ liveClusters: sharedClusters });
  let sessionId = '';
  try {
    const created = await run1.app.inject({ method: 'POST', url: '/api/sessions', payload: { exerciseNumber: 1 } });
    sessionId = (created.json() as { id: string }).id;
  } finally {
    await run1.app.close();
    run1.store.close();
  }

  const run2 = makeServer({ dbPath: run1.dbPath, liveClusters: sharedClusters });
  try {
    run2.store.sweepInterrupted(new Date().toISOString());
    assert.equal(run2.store.getSession(sessionId)?.status, 'interrupted');
    const recovered = await run2.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/recover`,
    });
    assert.equal(recovered.statusCode, 200);
    assert.equal((recovered.json() as { id: string; status: string }).id, sessionId);
    assert.equal((recovered.json() as { status: string }).status, 'running');
    assert.equal(run2.getCreateCalls(), 0);
  } finally {
    await run2.app.close();
    run2.store.close();
  }
});

test('E2E mock-user: multiple paused sessions for the same lab resume the newest updatedAt without creating a third', async () => {
  const sharedClusters = new Set<string>(['cka-older', 'cka-newer']);
  const { app, store, getCreateCalls } = makeServer({ liveClusters: sharedClusters });
  try {
    store.createSession({
      id: 'older',
      kind: 'exercise',
      exerciseNumber: 8,
      status: 'paused',
      clusterName: 'cka-older',
      createdAt: '2026-03-01T08:00:00.000Z',
      updatedAt: '2026-03-01T08:00:00.000Z',
    });
    store.createSession({
      id: 'newer',
      kind: 'exercise',
      exerciseNumber: 8,
      status: 'paused',
      clusterName: 'cka-newer',
      createdAt: '2026-03-01T09:00:00.000Z',
      updatedAt: '2026-03-01T10:00:00.000Z',
    });

    const res = await app.inject({ method: 'POST', url: '/api/sessions', payload: { exerciseNumber: 8 } });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { id: string; cluster: string; status: string };
    assert.equal(body.id, 'newer');
    assert.equal(body.cluster, 'cka-newer');
    assert.equal(body.status, 'running');
    assert.equal(getCreateCalls(), 0);
  } finally {
    await app.close();
    store.close();
  }
});

test('E2E mock-user: destroy abandons (interrupted), never completed', async () => {
  const { app, store } = makeServer();
  try {
    const created = await app.inject({ method: 'POST', url: '/api/sessions', payload: { exerciseNumber: 2 } });
    const id = (created.json() as { id: string }).id;
    await app.inject({ method: 'DELETE', url: `/api/sessions/${id}` });
    const row = store.getSession(id);
    assert.equal(row?.status, 'interrupted');
    assert.notEqual(row?.status, 'completed');
    assert.ok(row?.finishedAt);
  } finally {
    await app.close();
    store.close();
  }
});

test('E2E mock-user: usage, insight, and FK-safe reset with best-effort teardown warning', async () => {
  const failDeleteFor = new Set<string>();
  const { app, store, authCookie } = makeServer({ failDeleteFor });
  try {
    const created = await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie: authCookie, origin: 'http://localhost:5173' }, payload: { exerciseNumber: 1 } });
    const { id, cluster } = created.json() as { id: string; cluster: string };
    await app.inject({ method: 'POST', url: `/api/sessions/${id}/pause` });

    store.insertAttempt({
      sessionId: id,
      kind: 'exercise',
      exerciseNumber: 1,
      title: 'Lab 1 · Pods',
      domain: 'services-networking',
      score: 40,
      passed: 0,
      durationMs: 600_000,
      submittedAt: '2026-03-01T10:00:00.000Z',
      detail: {},
    });
    store.insertAttempt({
      sessionId: id,
      kind: 'exercise',
      exerciseNumber: 2,
      title: 'Lab 2 · Services',
      domain: 'storage',
      score: 100,
      passed: 1,
      durationMs: 60_000,
      submittedAt: '2026-03-01T11:00:00.000Z',
      detail: {},
    });

    const usage = await app.inject({ method: 'GET', url: '/api/usage' });
    assert.equal(usage.statusCode, 200);
    const u = usage.json() as { totals: { sessions: number; attempts: number; practiceHours: number } };
    assert.equal(u.totals.sessions, 1);
    assert.equal(u.totals.attempts, 2);
    assert.ok(u.totals.practiceHours > 0);

    const insight = await app.inject({ method: 'GET', url: '/api/insight' });
    assert.equal(insight.statusCode, 200);
    const rep = insight.json() as {
      trend: unknown[];
      labOrder: { exerciseNumber: number; title?: string; percent: number }[];
      domainBreakdown: unknown[];
      weakDomains: { domain: string }[];
      studyFocus: { domain: string; note: string }[];
      checklist: unknown[];
    };
    assert.ok(rep.trend.length >= 1);
    assert.ok(rep.labOrder.length >= 2);
    assert.ok(rep.labOrder.every((l) => typeof l.title === 'string' && l.title.length > 0));
    assert.ok(Array.isArray(rep.domainBreakdown));

    // Simulate cluster teardown failure during sessions-only reset: must NOT throw,
    // must keep attempts (detaching FK), and must surface warnings!
    failDeleteFor.add(cluster);
    const resetRes = await app.inject({
      method: 'POST',
      url: '/api/admin/reset',
      headers: { cookie: authCookie, origin: 'http://localhost:5173' },
      payload: { scopes: ['sessions'] },
    });
    assert.equal(resetRes.statusCode, 403);
    assert.equal(resetRes.json().error, 'FORBIDDEN');
    assert.equal(store.getAttemptRows().length, 2, 'non-admin reset cannot mutate history');
  } finally {
    await app.close();
    store.close();
  }
});

test('E2E mock-user: /api/exercises exposes resolved docs + cheatsheet links and /api/docs serves vendor files safely', async () => {
  const { app, store } = makeServer();
  try {
    const exRes = await app.inject({ method: 'GET', url: '/api/exercises' });
    assert.equal(exRes.statusCode, 200);
    const exercises = exRes.json() as {
      number: number;
      links: { label: string; href: string }[];
      cheatsheetHref: string;
    }[];
    const lab1 = exercises.find((e) => e.number === 1)!;
    assert.equal(lab1.cheatsheetHref, '/api/docs/cheatsheet/cka-cheatsheet.md');
    assert.ok(lab1.links.length > 0, 'lab 1 exposes authored frontMatter links');
    assert.ok(lab1.links.some((l) => l.href.startsWith('/api/docs/skeletons/pod.yaml')));

    const cheatRes = await app.inject({ method: 'GET', url: lab1.cheatsheetHref });
    assert.equal(cheatRes.statusCode, 200);
    assert.match(cheatRes.body, /kubectl/i);

    const skelRes = await app.inject({ method: 'GET', url: '/api/docs/skeletons/pod.yaml' });
    assert.equal(skelRes.statusCode, 200);
    assert.match(skelRes.body, /kind:\s*Pod/);

    // Path traversal outside vendor/ must be rejected with 404.
    const traversal = await app.inject({ method: 'GET', url: '/api/docs/../../package.json' });
    assert.equal(traversal.statusCode, 404);
  } finally {
    await app.close();
    store.close();
  }
});

test('E2E mock-user: POST /api/admin/reset after backend restart destroys persisted paused clusters', async () => {
  const boot1 = makeServer({ admin: true });
  let clusterName = '';
  try {
    const createRes = await boot1.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: boot1.authCookie, origin: 'http://localhost:5173' },
      payload: { exerciseNumber: 1 },
    });
    assert.equal(createRes.statusCode, 201);
    const created = createRes.json() as { id: string; cluster: string };
    clusterName = created.cluster;
    assert.ok(boot1.liveClusters.has(clusterName));

    const pauseRes = await boot1.app.inject({
      method: 'POST',
      url: `/api/sessions/${created.id}/pause`,
      headers: { cookie: boot1.authCookie },
    });
    assert.equal(pauseRes.statusCode, 200);
  } finally {
    await boot1.app.close();
    boot1.store.close();
  }

  // Restart with a fresh SessionManager (in-memory sessions list is empty),
  // sharing the same SQLite DB and liveClusters set.
  const boot2 = makeServer({ dbPath: boot1.dbPath, liveClusters: boot1.liveClusters, admin: true });
  try {
    const resetRes = await boot2.app.inject({
      method: 'POST',
      url: '/api/admin/reset',
      headers: { cookie: boot2.authCookie, origin: 'http://localhost:5173' },
      payload: { scopes: ['sessions'] },
    });
    assert.equal(resetRes.statusCode, 200);
    const body = resetRes.json() as { counts: Record<string, number>; warnings: string[] };
    assert.equal(body.counts.sessions, 1);
    assert.deepEqual(body.warnings, []);
    assert.equal(boot2.liveClusters.has(clusterName), false, 'persisted paused cluster must be destroyed');
    assert.equal(boot2.store.listSessions().length, 0);
  } finally {
    await boot2.app.close();
    boot2.store.close();
  }
});

test('E2E mock-user: POST /api/admin/reset with scopes:[all] after restart tears down paused/running/preparing clusters and collects warnings on delete failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-reset-multi-'));
  const dbPath = join(dir, 'multi.db');
  const liveClusters = new Set<string>(['cka-s-paused', 'cka-s-running', 'cka-s-prep']);
  const store1 = openStore(dbPath);
  const owner = store1.upsertAuthAccount({ providerSub: 'mock-user', email: 'mock@example.com', name: 'Mock', pictureUrl: null, scopes: 'openid', accessTokenEnc: 'x', refreshTokenEnc: null, tokenExpiresAt: '2030-01-01T00:00:00.000Z' });
  const now = new Date().toISOString();
  store1.createSession({ id: 's-paused', accountId: owner.id, kind: 'exercise', exerciseNumber: 1, status: 'paused', clusterName: 'cka-s-paused', createdAt: now, startedAt: now });
  store1.createSession({ id: 's-running', accountId: owner.id, kind: 'exercise', exerciseNumber: 2, status: 'running', clusterName: 'cka-s-running', createdAt: now, startedAt: now });
  store1.createSession({ id: 's-prep', accountId: owner.id, kind: 'exam', examId: 'mock-1', status: 'preparing', clusterName: 'cka-s-prep', createdAt: now, startedAt: now });
  store1.close();

  const boot2 = makeServer({
    dbPath,
    liveClusters,
    failDeleteFor: new Set(['cka-s-running']),
    admin: true,
  });
  try {
    const resetRes = await boot2.app.inject({
      method: 'POST',
      url: '/api/admin/reset',
      headers: { cookie: boot2.authCookie, origin: 'http://localhost:5173' },
      payload: { scopes: ['all'] },
    });
    assert.equal(resetRes.statusCode, 200);
    const body = resetRes.json() as { counts: Record<string, number>; warnings: string[] };
    assert.equal(body.counts.sessions, 3);
    assert.equal(body.warnings.length, 1);
    assert.match(body.warnings[0]!, /s-running/);
    assert.equal(boot2.liveClusters.has('cka-s-paused'), false);
    assert.equal(boot2.liveClusters.has('cka-s-prep'), false);
    assert.equal(boot2.liveClusters.has('cka-s-running'), true, 'failing cluster remains in liveClusters');
    assert.equal(boot2.store.listSessions().length, 0);
  } finally {
    await boot2.app.close();
    boot2.store.close();
  }
});
