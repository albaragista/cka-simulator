import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex } from '../src/crypto.ts';
import { loadContent } from '../src/content.ts';
import { buildServer } from '../src/server.ts';
import { getSharedTestSandboxRuntimeDir } from './helpers/sandboxRuntimeDir.ts';
import { openStore } from '../src/store.ts';
import { EnvelopeVerifier, InMemoryJobStore, TerminalTicketStore, environmentAudience, isOwnedSession, signEnvelope, requireProductionAdapter, requireStrongSecret } from '../src/productionBoundary.ts';

test('terminal issuance requires an explicitly owned durable session', () => {
  assert.equal(isOwnedSession(undefined, 'acct'), false);
  assert.equal(isOwnedSession({ accountId: null }, 'acct'), false);
  assert.equal(isOwnedSession({ accountId: 'foreign' }, 'acct'), false);
  assert.equal(isOwnedSession({ accountId: 'acct' }, 'acct'), true);
});

test('job submission is idempotent and transitions are validated', () => {
  const store = new InMemoryJobStore(); const a = store.create('acct', 'sess', 'preview', 'k', 1); const b = store.create('acct', 'sess', 'preview', 'k', 2);
  assert.equal(a.job.id, b.job.id); assert.equal(b.created, false); store.transition(a.job.id, 'acct', 'running', 3); assert.throws(() => store.transition(a.job.id, 'acct', 'queued'));
  assert.equal(store.get(a.job.id, 'other'), undefined);
});
test('signed envelopes reject replay, expiry, and tampering', () => {
  const verifier = new EnvelopeVerifier('secret', 100); const envelope = signEnvelope({ jobId: 'j' }, 'secret', 1000, 'n');
  assert.deepEqual(verifier.verify(envelope, 1050), { jobId: 'j' }); assert.throws(() => verifier.verify(envelope, 1050));
  assert.throws(() => new EnvelopeVerifier('secret', 10).verify(signEnvelope({ x: 1 }, 'secret', 1000, 'x'), 1011));
  const bad = { ...signEnvelope({ x: 1 }, 'secret', 1000, 'b'), payload: { x: 2 } }; assert.throws(() => new EnvelopeVerifier('secret').verify(bad, 1000));
  assert.throws(() => new EnvelopeVerifier('secret').verify(signEnvelope({ x: 1 }, 'secret', 1000, 'a', 'wrong'), 1000), /invalid_audience/);
  assert.throws(() => new EnvelopeVerifier('secret', 100, undefined, 'n', 'cka-runner', 'configured').verify(signEnvelope({ x: 1 }, 'secret', 1000, 'k', 'cka-runner', 'other'), 1000), /invalid_key_id/);
  assert.throws(() => new EnvelopeVerifier('secret', 100, undefined, 'n', 'cka-runner', 'current', {}, true), /durable_nonce_store_required/);
});

test('signed runner envelopes bind the cryptographic audience to the environment', async () => {
  const preview = new EnvelopeVerifier('a'.repeat(32), 100, undefined, 'n', 'cka-runner', 'current', {}, false, 'preview');
  const productionEnvelope = signEnvelope({ jobId: 'j', environment: 'production' }, 'a'.repeat(32), 1000, 'cross', environmentAudience('cka-runner', 'production'));
  assert.throws(() => preview.verify(productionEnvelope, 1000), /invalid_audience/);
  const previewEnvelope = signEnvelope({ jobId: 'j', environment: 'preview' }, 'a'.repeat(32), 1000, 'preview', environmentAudience('cka-runner', 'preview'));
  const verified = await preview.verify(previewEnvelope, 1000);
  assert.equal(verified.environment, 'preview');
});

test('signed envelope replay remains rejected after verifier/store restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-envelope-')); const path = join(dir, 'test.db');
  const envelope = signEnvelope({ jobId: 'restart' }, 'a'.repeat(32), 1000, 'durable-nonce');
  const first = openStore(path); new EnvelopeVerifier('a'.repeat(32), 100, first, 'test:nonces').verify(envelope, 1050); first.close();
  const second = openStore(path); assert.throws(() => new EnvelopeVerifier('a'.repeat(32), 100, second, 'test:nonces').verify(envelope, 1050), /replayed_or_expired/); second.close();
});

test('production configuration fails closed and rejects weak signing secrets', () => {
  assert.throws(() => requireStrongSecret('CKA_RUNNER_SIGNING_SECRET', undefined));
  assert.throws(() => requireProductionAdapter({ CKA_STORAGE_ADAPTER: 'sqlite' }), /neon/);
  assert.throws(() => requireProductionAdapter({ CKA_STORAGE_ADAPTER: 'neon', NEON_DATABASE_URL_PRODUCTION: 'postgres://configured' }), /database name/);
  assert.doesNotThrow(() => requireProductionAdapter({
    CKA_STORAGE_ADAPTER: 'neon',
    NEON_DATABASE_URL_PRODUCTION: 'postgres://ep-prod-123.ap-southeast-1.aws.neon.tech/neondb?sslmode=require',
  }));
});
test('terminal ticket is account/session-bound and single use', () => {
  const store = new TerminalTicketStore(); const ticket = store.issue('a', 's', 100, 10); assert.deepEqual(store.redeem(ticket, 'a', 's', 20), { accountId: 'a', sessionId: 's' }); assert.throws(() => store.redeem(ticket, 'a', 's', 20));
  const expired = store.issue('a', 's', 1, 10); assert.throws(() => store.redeem(expired, 'a', 's', 12));
});

test('terminal ticket routes enforce origin before ownership and ticket issuance', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-boundary-'));
  const store = openStore(join(dir, 'test.db'));
  const account = store.upsertAuthAccount({ providerSub: 'boundary-user', email: 'boundary@example.com', name: 'Boundary', pictureUrl: null, scopes: 'openid', accessTokenEnc: 'x', refreshTokenEnc: null, tokenExpiresAt: '2030-01-01T00:00:00.000Z' });
  const token = 'boundary-token';
  store.createAuthSession({ id: sha256Hex(token), accountId: account.id, expiresAt: '2030-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-01T00:00:00.000Z' });
  store.createSession({ id: 'boundary-session', accountId: account.id, kind: 'exercise', examId: null, exerciseNumber: 1, status: 'running', clusterName: null, createdAt: '2026-01-01T00:00:00.000Z' });
  const app = buildServer({
    content: loadContent(), store,
    authEnv: { CKA_AUTH_ALLOWED_EMAILS: 'boundary@example.com' },
    sessions: { get: (id: string) => id === 'boundary-session' ? ({ id } as never) : null } as never,
    sandboxRuntimeDir: getSharedTestSandboxRuntimeDir(),
    productionBoundary: { jobs: new InMemoryJobStore(), runnerVerifier: new EnvelopeVerifier('runner'), callbackVerifier: new EnvelopeVerifier('callback'), tickets: new TerminalTicketStore() },
  });
  const headers = { cookie: `cka_session=${token}` };
  try {
    for (const path of ['/api/sessions/boundary-session/terminal-ticket', '/api/production/sessions/boundary-session/terminal-ticket']) {
      const missing = await app.inject({ method: 'POST', url: path, headers });
      assert.equal(missing.statusCode, 403);
      assert.deepEqual(missing.json(), { error: 'CSRF_FORBIDDEN', message: 'Missing or disallowed Origin/Referer header.' });
      const denied = await app.inject({ method: 'POST', url: path, headers: { ...headers, origin: 'https://evil.example' } });
      assert.equal(denied.statusCode, 403);
      const allowed = await app.inject({ method: 'POST', url: path, headers: { ...headers, origin: 'http://localhost:5173' } });
      assert.equal(allowed.statusCode, 201);
      assert.ok(allowed.json().ticket);
    }
  } finally { await app.close(); store.close(); }
});
