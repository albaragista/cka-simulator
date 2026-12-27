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
  store.db.prepare('INSERT INTO auth_accounts (id,provider,provider_sub,email,name,scopes,access_token_enc,token_expires_at,created_at,updated_at,role) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('admin-1', 'google', 'admin-sub', 'admin@example.test', 'Admin', 'profile', 'enc', '2099-01-01T00:00:00.000Z', now, now, 'admin');
  store.db.prepare('INSERT INTO auth_sessions (id,account_id,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'admin-1', '2099-01-01T00:00:00.000Z', now, now);
  const content = loadContent();
  const sessions = new SessionManager({ clusters: new ClusterManager({ workDir: '/tmp/cka-lab-authoring-test', runner: { async run() { return { code: 0, stdout: '', stderr: '' }; } } }), content, makeClient: () => ({ async kubectl() { return { code: 0, stdout: '', stderr: '' }; }, async shell() { return { code: 0, stdout: '', stderr: '' }; } }), store });
  const app = buildServer({ content, sessions, store, authEnv: { CKA_AUTH_ALLOWED_EMAILS: 'admin@example.test', CKA_ALLOWED_ORIGINS: 'http://localhost:5173' } });
  const headers = { cookie: `cka_session=${token}`, origin: 'http://localhost:5173' };
  try {
    const credentialUrl = await app.inject({ method: 'POST', url: '/api/admin/labs', headers, payload: { title: 'x', taskSteps: ['ok'], commandValidations: [{ command: 'kubectl get pods', expectedOutput: 'Running' }], references: [{ label: 'bad', url: 'https://user:password@example.test/docs' }], domainId: 'storage', notes: '' } });
    assert.equal(credentialUrl.statusCode, 400);
    const bad = await app.inject({ method: 'POST', url: '/api/admin/labs', headers, payload: { title: 'x', taskSteps: ['ok'], commandValidations: [{ command: 'echo x; rm -rf /', expectedOutput: 'x' }], references: [{ label: 'bad', url: 'javascript:alert(1)' }], domainId: 'invalid', notes: '' } });
    assert.equal(bad.statusCode, 400);
    const created = await app.inject({ method: 'POST', url: '/api/admin/labs', headers, payload: { title: 'x', taskSteps: ['one', 'two'], commandValidations: [{ command: 'kubectl get pods --token=secret-command', expectedOutput: 'token=secret-output', authorization: 'Bearer should-not-return', nested: { token: 'sensitive', script: 'echo bad' } }], references: [{ label: 'Docs', url: 'https://kubernetes.io/docs/' }], domainId: 'storage', notes: 'password=secret-note' } });
    assert.equal(created.statusCode, 201);
    assert.equal(created.json().published, false);
    assert.deepEqual(created.json().commandValidations, [{ command: 'kubectl get pods --token=[REDACTED]', expectedOutput: 'token=[REDACTED]' }]);
    assert.equal(JSON.stringify(created.json()).includes('should-not-return'), false);
    assert.equal(JSON.stringify(created.json()).includes('sensitive'), false);
    assert.equal(JSON.stringify(created.json()).includes('secret-note'), false);
    const id = created.json().id as string;
    const edited = await app.inject({ method: 'PATCH', url: `/api/admin/labs/${id}`, headers, payload: { taskSteps: ['two', 'one'], commandValidations: [{ command: 'kubectl describe pods', pattern: 'Ready' }], domainId: 'services-networking' } });
    assert.equal(edited.statusCode, 200);
    assert.deepEqual(edited.json().taskSteps, ['two', 'one']);
    assert.deepEqual(edited.json().commandValidations, [{ command: 'kubectl describe pods', pattern: 'Ready' }]);
    const listed = await app.inject({ method: 'GET', url: '/api/admin/labs', headers });
    assert.equal(listed.statusCode, 200);
    const listedLab = (listed.json() as { labs: Array<Record<string, unknown>> }).labs.find((lab) => lab.id === id)!;
    assert.deepEqual(listedLab.taskSteps, ['two', 'one']);
    assert.equal(listedLab.domainId, 'services-networking');
    assert.deepEqual(listedLab.commandValidations, [{ command: 'kubectl describe pods', pattern: 'Ready' }]);
  } finally { await app.close(); store.close(); }
});
