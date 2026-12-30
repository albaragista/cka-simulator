import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openStore } from '../src/store.ts';
import { buildServer, safeMetadata } from '../src/server.ts';
import { loadContent } from '../src/content.ts';
import { ClusterManager } from '../src/cluster/kind.ts';
import { SessionManager } from '../src/sessions.ts';

test('lab storage preserves ordered structured fields and draft default', () => {
  const store = openStore(':memory:');
  try {
    const created = store.createLab({ accountId: 'admin-1', title: 'Pods', taskSteps: ['first', 'second'], commandValidations: [{ command: 'kubectl get pods', pattern: 'Running' }], references: [{ label: 'Docs', url: 'https://kubernetes.io/docs/' }], domainId: 'workloads-scheduling', notes: 'draft', published: false });
    assert.equal(created.published, false);
    assert.deepEqual(store.getLab(created.id)?.taskSteps, ['first', 'second']);
    const edited = store.updateLab(created.id, 'admin-1', { taskSteps: ['second', 'first'], notes: 'updated', published: true });
    assert.deepEqual(edited?.taskSteps, ['second', 'first']);
    assert.equal(edited?.published, true);
    assert.equal(store.updateLab(created.id, 'other', { notes: 'nope' }), null);
  } finally { store.close(); }
});

test('safeMetadata recursively redacts sensitive siblings and removes executable fields', () => {
  const safe = safeMetadata({
    command: 'kubectl get pods',
    expectedOutput: 'Running',
    authorization: 'Bearer should-not-return',
    nested: { password: 'secret', token: 'token-value', script: 'rm -rf /', keep: 'ok' },
    entries: [{ passphrase: 'hidden', pattern: 'Ready' }],
  }) as Record<string, unknown>;
  assert.equal(safe.command, 'kubectl get pods');
  assert.equal(safe.expectedOutput, 'Running');
  assert.equal(safe.authorization, '[REDACTED]');
  assert.deepEqual(safe.nested, { password: '[REDACTED]', token: '[REDACTED]', keep: 'ok' });
  assert.deepEqual(safe.entries, [{ passphrase: '[REDACTED]', pattern: 'Ready' }]);
});

test('admin lab API validates domain, URL, entries, and keeps command data declarative', async () => {
  const store = openStore(':memory:');
  const token = 'admin-lab-test-token';
  const now = new Date().toISOString();
  store.db.prepare('INSERT INTO auth_accounts (id,provider,provider_sub,email,name,scopes,access_token_enc,token_expires_at,created_at,updated_at,role) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('admin-1', 'google', 'admin-sub', 'admin@example.test', 'Admin', 'profile', 'enc', '2099-01-01T00:00:00.000Z', now, now, 'CKA_ADMIN');
  store.db.prepare('INSERT INTO auth_sessions (id,account_id,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'admin-1', '2099-01-01T00:00:00.000Z', now, now);
  const content = loadContent();
  const sessions = new SessionManager({ clusters: new ClusterManager({ workDir: '/tmp/cka-lab-authoring-test', runner: { async run() { return { code: 0, stdout: '', stderr: '' }; } } }), content, makeClient: () => ({ async kubectl() { return { code: 0, stdout: '', stderr: '' }; }, async shell() { return { code: 0, stdout: '', stderr: '' }; } }), store });
  const app = buildServer({ content, sessions, store, terminalEnv: { CKA_ADMIN_EMAILS: 'admin@example.test' }, authEnv: { CKA_AUTH_ALLOWED_EMAILS: 'admin@example.test', CKA_ALLOWED_ORIGINS: 'http://localhost:5173' } });
  const headers = { cookie: `cka_session=${token}`, origin: 'http://localhost:5173' };
  try {
    const bad = await app.inject({ method: 'POST', url: '/api/admin/labs', headers, payload: { title: 'x', taskSteps: ['ok'], commandValidations: [{ command: 'echo x; rm -rf /', expectedOutput: 'x' }], references: [{ label: 'bad', url: 'javascript:alert(1)' }], domainId: 'invalid', notes: '' } });
    assert.equal(bad.statusCode, 400);
    const created = await app.inject({ method: 'POST', url: '/api/admin/labs', headers, payload: { title: 'x', taskSteps: ['one', 'two'], commandValidations: [{ command: 'kubectl get pods', authorization: 'Bearer should-not-return', nested: { token: 'sensitive', script: 'echo bad' } }], references: [{ label: 'Arbitrary reference', url: 'not-a-http-url:opaque-value' }], domainId: 'storage', notes: '' } });
    assert.equal(created.statusCode, 201);
    assert.equal(created.json().published, false);
    assert.deepEqual(created.json().commandValidations, [{ command: 'kubectl get pods', expectedExitCode: 0 }]);
    assert.deepEqual(created.json().references, [{ label: 'Arbitrary reference', url: 'not-a-http-url:opaque-value' }]);
    assert.equal(JSON.stringify(created.json()).includes('should-not-return'), false);
    assert.equal(JSON.stringify(created.json()).includes('sensitive'), false);
    const id = created.json().id as string;
    const edited = await app.inject({ method: 'PATCH', url: `/api/admin/labs/${id}`, headers, payload: { taskSteps: ['two', 'one'], commandValidations: [{ command: 'kubectl describe pods', pattern: 'Ready' }], domainId: 'services-networking' } });
    assert.equal(edited.statusCode, 200);
    assert.deepEqual(edited.json().taskSteps, ['two', 'one']);
    assert.deepEqual(edited.json().commandValidations, [{ command: 'kubectl describe pods', pattern: 'Ready', expectedExitCode: 0 }]);
  } finally { await app.close(); store.close(); }
});

test('canonical override persists actionable checks and exposes them in effective learner content', async () => {
  const store = openStore(':memory:');
  const token = 'canonical-actionable-test-token';
  const now = new Date().toISOString();
  store.db.prepare('INSERT INTO auth_accounts (id,provider,provider_sub,email,name,scopes,access_token_enc,token_expires_at,created_at,updated_at,role) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('admin-canonical', 'google', 'canonical-sub', 'admin@example.test', 'Admin', 'profile', 'enc', '2099-01-01T00:00:00.000Z', now, now, 'CKA_ADMIN');
  store.db.prepare('INSERT INTO auth_sessions (id,account_id,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'admin-canonical', '2099-01-01T00:00:00.000Z', now, now);
  const content = loadContent();
  const sessions = new SessionManager({ clusters: new ClusterManager({ workDir: '/tmp/cka-canonical-actionable-test', runner: { async run() { return { code: 0, stdout: '', stderr: '' }; } } }), content, makeClient: () => ({ async kubectl() { return { code: 0, stdout: '', stderr: '' }; }, async shell() { return { code: 0, stdout: '', stderr: '' }; } }), store });
  const app = buildServer({ content, sessions, store, terminalEnv: { CKA_ADMIN_EMAILS: 'admin@example.test' }, authEnv: { CKA_AUTH_ALLOWED_EMAILS: 'admin@example.test', CKA_ALLOWED_ORIGINS: 'http://localhost:5173' } });
  const headers = { cookie: `cka_session=${token}`, origin: 'http://localhost:5173' };
  try {
    const created = await app.inject({ method: 'POST', url: '/api/admin/canonical-labs/1/override', headers, payload: { title: 'Pod Basics', domain: 'workloads-scheduling', content: { actionableChecks: [{ id: '01-custom-ns', title: 'Namespace exists', command: 'kubectl get namespace exercise-01', expectedOutput: 'namespace/exercise-01', hint: 'Create it first.', weight: 2 }], commandValidations: [{ command: 'kubectl get pods', expectedOutput: 'Running' }] } } });
    assert.equal(created.statusCode, 201);
    const stored = store.listAdminLabs!().find((row) => row.sourceLabId === 'exercise:1');
    assert.deepEqual((stored?.metadata as { content: { actionableChecks: unknown[] } }).content.actionableChecks, [{ id: '01-custom-ns', title: 'Namespace exists', command: 'kubectl get namespace exercise-01', expectedOutput: 'namespace/exercise-01', hint: 'Create it first.', weight: 2 }]);
    const exercises = await app.inject({ method: 'GET', url: '/api/exercises' });
    const effective = exercises.json().find((row: { number: number }) => row.number === 1);
    assert.ok(Array.isArray(effective.actionableChecks));
    assert.ok(effective.actionableChecks.some((check: { command?: string }) => check.command === 'kubectl get namespace exercise-01'));
    assert.ok(Array.isArray(effective.commandValidations));
    assert.ok(effective.commandValidations.some((check: { command?: string }) => check.command === 'kubectl get pods'));

    const session = await sessions.create({ exerciseNumber: 1, accountId: 'admin-canonical' });
    const graded = await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/grade`, headers: { cookie: `cka_session=${token}` }, payload: { exerciseNumber: 1 } });
    assert.equal(graded.statusCode, 200);
    const report = graded.json() as { results: Array<{ command: string }> };
    assert.ok(report.results.some((check) => check.command === 'kubectl get namespace exercise-01'));
  } finally { await app.close(); store.close(); }
});

test('canonical override preserves arbitrary reference text', async () => {
  const store = openStore(':memory:');
  const token = 'canonical-reference-test-token';
  const now = new Date().toISOString();
  store.db.prepare('INSERT INTO auth_accounts (id,provider,provider_sub,email,name,scopes,access_token_enc,token_expires_at,created_at,updated_at,role) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('admin-reference', 'google', 'reference-sub', 'admin@example.test', 'Admin', 'profile', 'enc', '2099-01-01T00:00:00.000Z', now, now, 'CKA_ADMIN');
  store.db.prepare('INSERT INTO auth_sessions (id,account_id,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'admin-reference', '2099-01-01T00:00:00.000Z', now, now);
  const content = loadContent();
  const sessions = new SessionManager({ clusters: new ClusterManager({ workDir: '/tmp/cka-reference-test', runner: { async run() { return { code: 0, stdout: '', stderr: '' }; } } }), content, makeClient: () => ({ async kubectl() { return { code: 0, stdout: '', stderr: '' }; }, async shell() { return { code: 0, stdout: '', stderr: '' }; } }), store });
  const app = buildServer({ content, sessions, store, terminalEnv: { CKA_ADMIN_EMAILS: 'admin@example.test' }, authEnv: { CKA_AUTH_ALLOWED_EMAILS: 'admin@example.test', CKA_ALLOWED_ORIGINS: 'http://localhost:5173' } });
  try {
    const response = await app.inject({ method: 'POST', url: '/api/admin/canonical-labs/1/override', headers: { cookie: `cka_session=${token}`, origin: 'http://localhost:5173' }, payload: { title: 'Pod Basics', domain: 'workloads-scheduling', content: { references: [{ label: 'Owner note', url: 'notaurl' }] } } });
    assert.equal(response.statusCode, 201);
    assert.deepEqual((store.listAdminLabs!().find((row) => row.sourceLabId === 'exercise:1')?.metadata as { content: { references: unknown[] } }).content.references, [{ label: 'Owner note', url: 'notaurl' }]);
  } finally { await app.close(); store.close(); }
});
