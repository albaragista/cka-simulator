import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { loadContent } from '../src/content.ts';
import { projectCanonicalLab } from '../src/canonicalLabs.ts';
import { checkSetFor } from '../src/grader/registry.ts';
import { openStore } from '../src/store.ts';
import { buildServer } from '../src/server.ts';
import { SessionManager } from '../src/sessions.ts';

const content = loadContent();

test('canonical Lab 1 projects conditional Verify rows and preserves grading parity', () => {
  const exercise = content.byNumber.get(1)!;
  const projection = projectCanonicalLab(exercise);
  assert.equal(projection.id, '01-pod-basics');
  assert.equal(projection.title, 'Pod Basics');
  assert.equal(projection.source.path, exercise.sourcePath);
  assert.equal(projection.verificationRows.length, 3);
  assert.ok(projection.verificationRows.every((row) => row.actionable && !row.evidenceOnly));
  assert.deepEqual(projection.verificationRows.map((row) => row.id), [
    '01-pod-basics:verify:1:2',
    '01-pod-basics:verify:1:5',
    '01-pod-basics:verify:1:8',
  ]);
  const effective = checkSetFor(exercise);
  assert.equal(projection.actionableChecks.length, effective.checks.length);
  assert.deepEqual(projection.actionableChecks.map((check) => check.id), effective.checks.map((check) => check.id));
  assert.equal(projection.actionableChecks.every((check) => check.source === effective.source), true);
});

test('canonical Lab 10 materializes static-pod Verify commands with provenance', () => {
  const exercise = content.byNumber.get(10)!;
  const projection = projectCanonicalLab(exercise);
  assert.equal(projection.id, '10-static-pod');
  assert.equal(projection.verificationRows.length, 2);
  assert.equal(projection.verificationRows[0]!.command.startsWith('kubectl get pods'), true);
  assert.equal(projection.verificationRows[0]!.actionable, true);
  assert.equal(projection.verificationRows[1]!.command.includes('$STATIC_POD'), true);
  assert.equal(projection.verificationRows[1]!.actionable, true);
  assert.equal(projection.verificationRows[1]!.source.path, exercise.sourcePath);
  const effective = checkSetFor(exercise);
  assert.equal(effective.source, 'authored');
  assert.equal(effective.checks.length, 6);
  assert.deepEqual(projection.actionableChecks.map((check) => check.id), effective.checks.map((check) => check.id));
});

test('evidence-only Verify rows remain visible and never become actionable checks', () => {
  const exercise = { ...content.byNumber.get(10)!, verifyBlocks: [{ lang: 'bash', content: '# evidence-only\nk get pods', role: 'verify' as const, section: 'Verify' }] };
  const projection = projectCanonicalLab(exercise);
  assert.equal(projection.verificationRows.length, 1);
  assert.equal(projection.verificationRows[0]!.evidenceOnly, true);
  assert.equal(projection.verificationRows[0]!.actionable, false);
});

test('GET /api/admin/canonical-labs exposes effective Lab 1 and Lab 10 projections', async () => {
  const store = openStore(':memory:');
  const now = new Date().toISOString();
  const token = 'canonical-labs-admin-token';
  store.db.prepare('INSERT INTO auth_accounts (id,provider,provider_sub,email,name,scopes,access_token_enc,token_expires_at,created_at,updated_at,role,banned) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('canonical-admin', 'google', 'canonical-admin-sub', 'canonical-admin@example.test', 'Admin', 'profile', 'enc', '2099-01-01T00:00:00.000Z', now, now, 'CKA_ADMIN', 0);
  store.db.prepare('INSERT INTO auth_sessions (id,account_id,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?)')
    .run(createHash('sha256').update(token).digest('hex'), 'canonical-admin', '2099-01-01T00:00:00.000Z', now, now);
  const sessions = new SessionManager({ clusters: {} as never, content, makeClient: () => ({}) as never, store });
  const app = buildServer({ content, sessions, store, terminalEnv: { CKA_ADMIN_EMAILS: 'canonical-admin@example.test' }, terminalSandboxManager: {} as never, createPty: async () => ({}) as never });
  try {
    const response = await app.inject({ method: 'GET', url: '/api/admin/canonical-labs', headers: { cookie: `cka_session=${token}` } });
    assert.equal(response.statusCode, 200);
    const labs = response.json().labs as ReturnType<typeof projectCanonicalLab>[];
    const lab1 = labs.find((lab) => lab.number === 1)!;
    const lab10 = labs.find((lab) => lab.number === 10)!;
    assert.equal(lab1.verificationRows.length, 3);
    assert.equal(lab10.actionableChecks[0]!.id, '10-static-path');
    assert.equal(lab10.source.path, content.byNumber.get(10)!.sourcePath);
  } finally { await app.close(); store.close(); }
});

test('canonical override save accepts arbitrary references and round-trips normalized Verify rows', async () => {
  const store = openStore(':memory:');
  const now = new Date().toISOString();
  const token = 'canonical-override-admin-token';
  store.db.prepare('INSERT INTO auth_accounts (id,provider,provider_sub,email,name,scopes,access_token_enc,token_expires_at,created_at,updated_at,role,banned) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('canonical-override-admin', 'google', 'canonical-override-sub', 'canonical-override@example.test', 'Admin', 'profile', 'enc', '2099-01-01T00:00:00.000Z', now, now, 'CKA_ADMIN', 0);
  store.db.prepare('INSERT INTO auth_sessions (id,account_id,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?)')
    .run(createHash('sha256').update(token).digest('hex'), 'canonical-override-admin', '2099-01-01T00:00:00.000Z', now, now);
  const sessions = new SessionManager({ clusters: {} as never, content, makeClient: () => ({}) as never, store });
  const app = buildServer({ content, sessions, store, terminalEnv: { CKA_ADMIN_EMAILS: 'canonical-override@example.test' }, terminalSandboxManager: {} as never, createPty: async () => ({}) as never });
  const headers = { cookie: `cka_session=${token}`, origin: 'http://localhost:5173' };
  try {
    const saved = await app.inject({ method: 'POST', url: '/api/admin/canonical-labs/1/override', headers, payload: {
      title: 'Pod Basics effective',
      content: {
        verifyBlocks: [{ lang: 'bash', content: '# Should be Running\nk get pod web -n exercise-01' }],
        references: [{ label: 'Pod skeleton', url: '../../skeletons/pod.yaml' }],
      },
    } });
    assert.equal(saved.statusCode, 201);
    const body = saved.json();
    assert.equal(body.effective.commandValidations[0].expectedExitCode, 0);
    assert.ok(body.effective.commandValidations.some((check: { command: string }) => check.command === 'k get pod web -n exercise-01'));
    const listed = await app.inject({ method: 'GET', url: '/api/admin/canonical-labs', headers });
    const lab = listed.json().labs.find((item: { number: number }) => item.number === 1);
    assert.equal(lab.effective.commandValidations[0].command, 'k get pod web -n exercise-01');
    assert.deepEqual(lab.override.metadata.content.references[0], { label: 'Pod skeleton', url: '../../skeletons/pod.yaml' });
  } finally { await app.close(); store.close(); }
});

test('canonical API preserves actionable expectation fields by kind', async () => {
  const store = openStore(':memory:');
  const now = new Date().toISOString();
  const token = 'canonical-expectations-admin-token';
  store.db.prepare('INSERT INTO auth_accounts (id,provider,provider_sub,email,name,scopes,access_token_enc,token_expires_at,created_at,updated_at,role,banned) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('canonical-expectations-admin', 'google', 'canonical-expectations-sub', 'canonical-expectations@example.test', 'Admin', 'profile', 'enc', '2099-01-01T00:00:00.000Z', now, now, 'CKA_ADMIN', 0);
  store.db.prepare('INSERT INTO auth_sessions (id,account_id,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?)')
    .run(createHash('sha256').update(token).digest('hex'), 'canonical-expectations-admin', '2099-01-01T00:00:00.000Z', now, now);
  const sessions = new SessionManager({ clusters: {} as never, content, makeClient: () => ({}) as never, store });
  const app = buildServer({ content, sessions, store, terminalEnv: { CKA_ADMIN_EMAILS: 'canonical-expectations@example.test' }, terminalSandboxManager: {} as never, createPty: async () => ({}) as never });
  const headers = { cookie: `cka_session=${token}`, origin: 'http://localhost:5173' };
  try {
    const saved = await app.inject({ method: 'POST', url: '/api/admin/canonical-labs/1/override', headers, payload: {
      content: { verifyBlocks: [{ lang: 'bash', content: 'kubectl get pods' }], actionableChecks: [
        { id: 'match-row', title: 'Match', command: 'kubectl get pods', pattern: '^web', flags: 'i', expectedExitCode: 0 },
        { id: 'equals-row', title: 'Equals', command: 'kubectl get pods -o name', expectedOutput: 'pod/web', expectedExitCode: 0 },
        { id: 'contains-row', title: 'Contains', command: 'kubectl get pods -A', expected: 'web', expectedExitCode: 0 },
        { id: 'exit-row', title: 'Exit', command: 'kubectl get namespaces', expectedExitCode: 0 },
      ] },
    } });
    assert.equal(saved.statusCode, 201);
    const checks = saved.json().effective.actionableChecks as Array<Record<string, unknown>>;
    assert.deepEqual(checks.find((row) => row.id === 'match-row'), { id: 'match-row', title: 'Match', executionMode: 'argv', argv: ['get', 'pods'], expectationKind: 'matches', expectedExitCode: 0, command: 'kubectl get pods', expected: 'output matches /^web/i', pattern: '^web', flags: 'i' });
    assert.equal(checks.find((row) => row.id === 'equals-row')?.expectedOutput, 'pod/web');
    assert.equal(checks.find((row) => row.id === 'equals-row')?.pattern, undefined);
    assert.equal(checks.find((row) => row.id === 'contains-row')?.expectedOutput, 'web');
    assert.equal(checks.find((row) => row.id === 'exit-row')?.expectedExitCode, 0);
    const listed = await app.inject({ method: 'GET', url: '/api/admin/canonical-labs', headers });
    const lab = listed.json().labs.find((item: { number: number }) => item.number === 1);
    assert.equal(lab.effective.actionableChecks.find((row: { id: string }) => row.id === 'match-row').pattern, '^web');
  } finally { await app.close(); store.close(); }
});
