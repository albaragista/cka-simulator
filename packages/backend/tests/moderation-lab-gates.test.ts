import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { sha256Hex } from '../src/crypto.ts';
import { loadContent } from '../src/content.ts';
import { buildServer } from '../src/server.ts';
import { SessionManager } from '../src/sessions.ts';
import type { ClusterHandle, ClusterManagerLike } from '../src/cluster/kind.ts';
import type { ClusterClient } from '../src/grader/types.ts';
import { openStore } from '../src/store.ts';
import { EnvelopeVerifier, InMemoryJobStore, TerminalTicketStore } from '../src/productionBoundary.ts';
import { getSharedTestSandboxRuntimeDir } from './helpers/sandboxRuntimeDir.ts';

const CONTENT = loadContent();
const ORIGIN = 'https://localhost:5173';

function makeHarness(status: 'pending' | 'banned' | 'approved') {
  const dir = mkdtempSync(join(tmpdir(), 'cka-moderation-gates-'));
  const store = openStore(join(dir, 'simulator.db'));
  const token = `${status}-cookie-token`;
  const account = store.upsertAuthAccount({
    provider: 'neon_auth',
    providerSub: `${status}-subject`,
    email: `${status}@example.com`,
    name: status,
    pictureUrl: null,
    scopes: 'profile',
    accessTokenEnc: 'test-token',
    refreshTokenEnc: null,
    tokenExpiresAt: '2030-01-01T00:00:00.000Z',
    role: status === 'approved' ? 'lab_approved' : null,
    banned: status === 'banned',
  });

  let liveRole: string | null = status === 'approved' ? 'lab_approved' : null;
  let liveBanned = status === 'banned';
  let liveLookups = 0;
  store.createAuthSession({
    id: sha256Hex(token),
    accountId: account.id,
    expiresAt: '2030-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
  });

  let clusterCreates = 0;
  const clusters: ClusterManagerLike = {
    async create(name: string): Promise<ClusterHandle> {
      clusterCreates += 1;
      return { name, context: `kind-${name}`, kubeconfig: `/tmp/${name}.kubeconfig` };
    },
    async delete() {},
    async list() { return []; },
    async exists() { return false; },
    contextFor: (name: string) => `kind-${name}`,
    kubeconfigFor: (name: string) => `/tmp/${name}.kubeconfig`,
  };
  const client: ClusterClient = {
    async kubectl() { return { code: 0, stdout: '', stderr: '' }; },
    async shell() { return { code: 0, stdout: '', stderr: '' }; },
  };
  const sessions = new SessionManager({ clusters, content: CONTENT, makeClient: () => client, store });
  let ptyCreates = 0;
  const app = buildServer({
    content: CONTENT,
    store,
    sessions,
    authEnv: {
      CKA_ENVIRONMENT: 'preview',
      CKA_PREVIEW_MOCK_RUNNER: 'true',
      CKA_PREVIEW_AUTH_BYPASS: 'true',
      CKA_PUBLIC_MODE: 'true',
      CKA_AUTH_ALLOWED_EMAILS: 'allowlisted@example.com',
      CKA_ALLOWED_ORIGINS: ORIGIN,
      CKA_TOKEN_ENCRYPTION_KEY: 'a'.repeat(64),
    },
    webDistDir: null,
    createPty: async () => {
      ptyCreates += 1;
      throw new Error('PTY must not be created for ineligible account');
    },
    sandboxRuntimeDir: getSharedTestSandboxRuntimeDir(),
    productionBoundary: {
      jobs: new InMemoryJobStore(),
      runnerVerifier: new EnvelopeVerifier('runner'),
      callbackVerifier: new EnvelopeVerifier('callback'),
      tickets: new TerminalTicketStore(),
    },
    neonAuthUserLookup: async () => {
      liveLookups += 1;
      return { role: liveRole, banned: liveBanned };
    },
  });
  return {
    app,
    store,
    sessions,
    cookie: `cka_session=${token}`,
    accountId: account.id,
    get clusterCreates() { return clusterCreates; },
    get ptyCreates() { return ptyCreates; },
    setLiveModeration(role: string | null, banned: boolean) {
      liveRole = role;
      liveBanned = banned;
    },
    get liveLookups() { return liveLookups; },
  };
}

async function waitForClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return await new Promise((resolve) => ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() })));
}

test('live Neon moderation revalidation blocks an already-issued session after role removal and ban', async () => {
  const h = makeHarness('approved');
  try {
    const created = await h.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: h.cookie, origin: ORIGIN },
      payload: { exerciseNumber: 1 },
    });
    assert.equal(created.statusCode, 201);
    const sessionId = created.json().id as string;

    h.setLiveModeration(null, false);
    const roleRemoved = await h.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/terminal-ticket`,
      headers: { cookie: h.cookie, origin: ORIGIN },
    });
    assert.ok(h.liveLookups >= 2, `expected live lookup on issued-session request, got ${h.liveLookups}`);
    assert.equal(h.store.getAuthAccount(h.accountId)?.role, null);
    assert.equal(h.store.getAuthAccount(h.accountId)?.provider, 'neon_auth');
    const authState = await h.app.inject({ method: 'GET', url: '/api/auth/session', headers: { cookie: h.cookie, origin: ORIGIN } });
    assert.equal(authState.json().labAccessApproved, false);
    assert.equal(roleRemoved.statusCode, 403);
    assert.equal(roleRemoved.json().error, 'LAB_ACCESS_PENDING_APPROVAL');

    h.setLiveModeration('admin', true);
    const banned = await h.app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}`,
      headers: { cookie: h.cookie, origin: ORIGIN },
    });
    assert.equal(banned.statusCode, 403);
    assert.equal(banned.json().error, 'ACCOUNT_BANNED');
    assert.equal(h.store.getAuthAccount(h.accountId)?.banned, true);
  } finally {
    await h.app.close();
    h.store.close();
  }
});

for (const status of ['pending', 'banned'] as const) {
  test(`moderation gate (${status}) blocks session creation before cluster provisioning`, async () => {
    const h = makeHarness(status);
    try {
      const response = await h.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: { cookie: h.cookie, origin: ORIGIN },
        payload: { exerciseNumber: 1 },
      });
      assert.equal(response.statusCode, 403);
      assert.equal(response.json().error, status === 'banned' ? 'ACCOUNT_BANNED' : 'LAB_ACCESS_PENDING_APPROVAL');
      assert.equal(h.clusterCreates, 0);
      assert.equal(h.sessions.list().length, 0);
    } finally {
      await h.app.close();
      h.store.close();
    }
  });

  if (status === 'pending') {
    test('pending approval remains denied when the preview-provider exemption is active', async () => {
      const h = makeHarness(status);
      try {
        const response = await h.app.inject({
          method: 'POST',
          url: '/api/sessions',
          headers: { cookie: h.cookie, origin: ORIGIN },
          payload: { exerciseNumber: 1 },
        });
        assert.equal(response.statusCode, 403);
        assert.equal(response.json().error, 'LAB_ACCESS_PENDING_APPROVAL');
        assert.equal(h.clusterCreates, 0);
        assert.equal(h.sessions.list().length, 0);
      } finally {
        await h.app.close();
        h.store.close();
      }
    });
  }

  test(`moderation gate (${status}) blocks terminal ticket before issuance`, async () => {
    const h = makeHarness(status);
    h.store.createSession({ id: 'ticket-session', accountId: h.accountId, kind: 'exercise', exerciseNumber: 1, status: 'running', clusterName: null, createdAt: '2026-01-01T00:00:00.000Z' });
    try {
      const response = await h.app.inject({
        method: 'POST',
        url: '/api/sessions/ticket-session/terminal-ticket',
        headers: { cookie: h.cookie, origin: ORIGIN },
      });
      assert.equal(response.statusCode, 403);
      assert.equal(response.json().error, status === 'banned' ? 'ACCOUNT_BANNED' : 'LAB_ACCESS_PENDING_APPROVAL');
      assert.equal(response.json().ticket, undefined);
    } finally {
      await h.app.close();
      h.store.close();
    }
  });

  test(`moderation gate (${status}) rejects WebSocket attach before PTY work`, async () => {
    const h = makeHarness(status);
    const live = await h.sessions.create({ accountId: h.accountId, exerciseNumber: 1 });
    h.store.updateSessionStatus(live.id, 'running');
    const address = await h.app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const ws = new WebSocket(`${address.replace(/^http/, 'ws')}/ws/terminal?session=${live.id}`, {
        headers: { cookie: h.cookie, origin: ORIGIN },
      });
      const closed = await waitForClose(ws);
      assert.equal(closed.code, 1008);
      assert.equal(closed.reason, status === 'banned' ? 'ACCOUNT_BANNED' : 'LAB_ACCESS_PENDING_APPROVAL');
      assert.equal(h.ptyCreates, 0);
    } finally {
      await h.app.close();
      h.store.close();
    }
  });
}
