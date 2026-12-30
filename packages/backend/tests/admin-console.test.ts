import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openStore } from '../src/store.ts';
import { buildServer } from '../src/server.ts';
import { loadContent } from '../src/content.ts';
import { SessionManager } from '../src/sessions.ts';
import { resolveTerminalAdminConfigSafe } from '../src/terminalAdmin.ts';

test('admin override redemption is scoped and one-time', () => {
  const store = openStore(':memory:');
  store.createSession({ id: 's1', accountId: 'a1', kind: 'exercise', status: 'running', exerciseNumber: 7, createdAt: new Date().toISOString() });
  const row = store.createAdminOverride!({ actorAccountId: 'a1', environment: 'production', labId: 'exercise:7', sessionId: 's1', commandHash: 'h'.repeat(64), blockReason: 'policy', adminReason: 'review', status: 'confirmed', expiresAt: new Date(Date.now() + 60_000).toISOString(), tokenHash: 't'.repeat(64), confirmedAt: new Date().toISOString() });
  assert.equal(store.consumeAdminOverride!(row.id, 't'.repeat(64), { actorAccountId: 'a1', environment: 'production', labId: 'exercise:7', sessionId: 's1', commandHash: 'h'.repeat(64) }), true);
  assert.equal(store.consumeAdminOverride!(row.id, 't'.repeat(64), { actorAccountId: 'a1', environment: 'production', labId: 'exercise:7', sessionId: 's1', commandHash: 'h'.repeat(64) }), false);
  assert.equal(store.consumeAdminOverride!(row.id, 'x'.repeat(64), { actorAccountId: 'a1', environment: 'production', labId: 'exercise:7', sessionId: 's1', commandHash: 'h'.repeat(64) }), false);
  store.close();
});

test('blank-cluster override uses the canonical empty lab scope for redemption', () => {
  const store = openStore(':memory:');
  store.createSession({ id: 'blank-session', accountId: 'a1', kind: 'exercise', status: 'running', exerciseNumber: null, createdAt: new Date().toISOString() });
  const row = store.createAdminOverride!({ actorAccountId: 'a1', environment: 'local', labId: '', sessionId: 'blank-session', commandHash: 'h'.repeat(64), blockReason: 'policy', adminReason: 'review', status: 'confirmed', expiresAt: new Date(Date.now() + 60_000).toISOString(), tokenHash: 't'.repeat(64), confirmedAt: new Date().toISOString() });
  assert.equal(store.consumeAdminOverride!(row.id, 't'.repeat(64), { actorAccountId: 'a1', environment: 'local', labId: '', sessionId: 'blank-session', commandHash: 'h'.repeat(64) }), true);
  store.close();
});

test('admin audit activity is durable and excludes learner usage rows', () => {
  const store = openStore(':memory:');
  store.appendAdminAudit!({ actorAccountId: 'a1', action: 'lab_created', targetType: 'lab', targetId: 'l1', metadata: { title: 'safe' }, createdAt: new Date().toISOString() });
  assert.deepEqual(store.listAdminAudit!(10).map((row) => row.action), ['lab_created']);
  store.close();
});

test('Admin Console authorizes the exact owner email and revalidates bans', async () => {
  const store = openStore(':memory:');
  const now = new Date().toISOString();
  const token = 'admin-test-token';
  store.db.prepare('INSERT INTO auth_accounts (id,provider,provider_sub,email,name,scopes,access_token_enc,token_expires_at,created_at,updated_at,role,banned) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('admin-1', 'google', 'admin-sub', 'Agista.Albar1@Gmail.com', 'Admin', 'profile', 'enc', '2099-01-01T00:00:00.000Z', now, now, 'admin', 0);
  store.db.prepare('INSERT INTO auth_sessions (id,account_id,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'admin-1', '2099-01-01T00:00:00.000Z', now, now);
  const content = loadContent();
  const sessions = new SessionManager({ clusters: {} as never, content, makeClient: () => ({}) as never, store });
  const app = buildServer({ content, sessions, store, terminalEnv: { CKA_ADMIN_EMAILS: 'agista.albar1@gmail.com' }, terminalSandboxManager: {} as never, createPty: async () => ({}) as never });
  try {
    const ok = await app.inject({ method: 'GET', url: '/api/admin/users', headers: { cookie: `cka_session=${token}` } });
    assert.equal(ok.statusCode, 200);
    store.updateAuthAccountModeration('admin-1', null, true);
    const denied = await app.inject({ method: 'GET', url: '/api/admin/users', headers: { cookie: `cka_session=${token}` } });
    assert.equal(denied.statusCode, 403);
  } finally { await app.close(); store.close(); }
});

test('Admin Console authorizes exactly CKA_ADMIN and denies legacy admin role', async () => {
  const store = openStore(':memory:');
  const now = new Date().toISOString();
  const token = 'cka-admin-test-token';
  store.db.prepare('INSERT INTO auth_accounts (id,provider,provider_sub,email,name,scopes,access_token_enc,token_expires_at,created_at,updated_at,role,banned) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('cka-admin-1', 'google', 'cka-admin-sub', 'other-admin@example.test', 'Admin', 'profile', 'enc', '2099-01-01T00:00:00.000Z', now, now, 'CKA_ADMIN', 0);
  store.db.prepare('INSERT INTO auth_sessions (id,account_id,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'cka-admin-1', '2099-01-01T00:00:00.000Z', now, now);
  const content = loadContent();
  const sessions = new SessionManager({ clusters: {} as never, content, makeClient: () => ({}) as never, store });
  const app = buildServer({ content, sessions, store, terminalEnv: { CKA_ADMIN_EMAILS: 'legacy@example.test' }, terminalSandboxManager: {} as never, createPty: async () => ({}) as never });
  try {
    assert.equal((await app.inject({ method: 'GET', url: '/api/admin/users', headers: { cookie: `cka_session=${token}` } })).statusCode, 200);
    store.updateAuthAccountModeration('cka-admin-1', 'admin', false);
    assert.equal((await app.inject({ method: 'GET', url: '/api/admin/users', headers: { cookie: `cka_session=${token}` } })).statusCode, 403);
  } finally { await app.close(); store.close(); }
});

test('malformed terminal-admin configuration fails closed before any override activation', () => {
  const malformed = resolveTerminalAdminConfigSafe({
    CKA_TERMINAL_ADMIN_PASSPHRASE_HASH: 'not-scrypt',
    CKA_ADMIN_EMAILS: 'agista.albar1@gmail.com',
  });
  assert.equal(malformed.configured, false);
  assert.equal(malformed.misconfigured, true);
});

test('Neon admin authorization uses the live email allowlist', async () => {
  const store = openStore(':memory:');
  const now = new Date().toISOString();
  const token = 'neon-admin-test-token';
  store.db.prepare('INSERT INTO auth_accounts (id,provider,provider_sub,email,name,scopes,access_token_enc,token_expires_at,created_at,updated_at,role,banned) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('neon-admin-1', 'neon_auth', 'neon-admin-sub', 'agista.albar1@gmail.com', 'Admin', 'profile', 'enc', '2099-01-01T00:00:00.000Z', now, now, 'admin', 0);
  store.db.prepare('INSERT INTO auth_sessions (id,account_id,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'neon-admin-1', '2099-01-01T00:00:00.000Z', now, now);
  let liveEmail = 'agista.albar1@gmail.com';
  const content = loadContent();
  const sessions = new SessionManager({ clusters: {} as never, content, makeClient: () => ({}) as never, store });
  const app = buildServer({ content, sessions, store, terminalEnv: { CKA_ADMIN_EMAILS: 'agista.albar1@gmail.com' }, terminalSandboxManager: {} as never, createPty: async () => ({}) as never, neonAuthUserLookup: async () => ({ email: liveEmail, role: 'admin', banned: false }) });
  try {
    assert.equal((await app.inject({ method: 'GET', url: '/api/admin/users', headers: { cookie: `cka_session=${token}` } })).statusCode, 200);
    liveEmail = 'changed@example.com';
    assert.equal((await app.inject({ method: 'GET', url: '/api/admin/users', headers: { cookie: `cka_session=${token}` } })).statusCode, 403);
  } finally { await app.close(); store.close(); }
});

test('Admin Console approval updates Neon authority before sending the Resend notification', async () => {
  const store = openStore(':memory:');
  const now = new Date().toISOString();
  const token = 'approval-admin-token';
  store.db.prepare('INSERT INTO auth_accounts (id,provider,provider_sub,email,name,scopes,access_token_enc,token_expires_at,created_at,updated_at,role,banned) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('approval-admin', 'google', 'approval-admin-sub', 'agista.albar1@gmail.com', 'Admin', 'profile', 'enc', '2099-01-01T00:00:00.000Z', now, now, 'CKA_ADMIN', 0);
  store.db.prepare('INSERT INTO auth_accounts (id,provider,provider_sub,email,name,scopes,access_token_enc,token_expires_at,created_at,updated_at,role,banned) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('approval-learner', 'neon_auth', 'approval-learner-sub', 'learner@example.com', 'Learner', 'profile', 'enc', '2099-01-01T00:00:00.000Z', now, now, null, 0);
  store.db.prepare('INSERT INTO auth_sessions (id,account_id,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'approval-admin', '2099-01-01T00:00:00.000Z', now, now);
  const content = loadContent();
  const sessions = new SessionManager({ clusters: {} as never, content, makeClient: () => ({}) as never, store });
  const captured: { roleUpdate: { subject: string; role: string } | null; emailRequest: { accountId: string; email: string; idempotencyKey: string } | null } = { roleUpdate: null, emailRequest: null };
  const app = buildServer({
    content,
    sessions,
    store,
    authEnv: { CKA_ALLOWED_ORIGINS: 'http://localhost:5173', CKA_TOKEN_ENCRYPTION_KEY: 'a'.repeat(64) },
    terminalEnv: { CKA_ADMIN_EMAILS: 'agista.albar1@gmail.com' },
    terminalSandboxManager: {} as never,
    createPty: async () => ({}) as never,
    neonAuthUserLookup: async (subject) => subject === 'approval-admin-sub' ? ({ email: 'agista.albar1@gmail.com', role: 'admin', banned: false, emailVerified: true }) : ({ email: 'learner@example.com', role: null, banned: false, emailVerified: true }),
    neonAuthUserRoleUpdater: async (subject, role) => { captured.roleUpdate = { subject, role }; },
    approvalEmailSender: { sendApprovalEmail: async (input) => { captured.emailRequest = input; return { id: 'email-approval-1' }; } },
  });
  try {
    const response = await app.inject({
      method: 'PATCH',
      url: '/api/admin/users/approval-learner',
      headers: { cookie: `cka_session=${token}`, origin: 'http://localhost:5173' },
      payload: { role: 'lab_approved', banned: false },
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(captured.roleUpdate, { subject: 'approval-learner-sub', role: 'lab_approved' });
    assert.equal(captured.emailRequest?.email, 'learner@example.com');
    assert.equal(response.json().notificationStatus, 'sent');
    assert.equal(store.getAuthAccount('approval-learner')?.role, 'lab_approved');
    const firstIdempotencyKey = captured.emailRequest?.idempotencyKey;
    const retry = await app.inject({
      method: 'POST',
      url: '/api/admin/users/approval-learner/approval-notification',
      headers: { cookie: `cka_session=${token}`, origin: 'http://localhost:5173' },
      payload: {},
    });
    assert.equal(retry.statusCode, 200);
    assert.equal(retry.json().notificationStatus, 'sent');
    assert.equal(captured.emailRequest?.idempotencyKey, firstIdempotencyKey);
  } finally { await app.close(); store.close(); }
});

test('Admin Console refuses to approve a Neon Auth account before email verification', async () => {
  const store = openStore(':memory:');
  const now = new Date().toISOString();
  const token = 'unverified-admin-token';
  store.db.prepare('INSERT INTO auth_accounts (id,provider,provider_sub,email,name,scopes,access_token_enc,token_expires_at,created_at,updated_at,role,banned) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('unverified-admin', 'google', 'unverified-admin-sub', 'agista.albar1@gmail.com', 'Admin', 'profile', 'enc', '2099-01-01T00:00:00.000Z', now, now, 'CKA_ADMIN', 0);
  store.db.prepare('INSERT INTO auth_accounts (id,provider,provider_sub,email,name,scopes,access_token_enc,token_expires_at,created_at,updated_at,role,banned) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('unverified-learner', 'neon_auth', 'unverified-learner-sub', 'learner@example.com', 'Learner', 'profile', 'enc', '2099-01-01T00:00:00.000Z', now, now, null, 0);
  store.db.prepare('INSERT INTO auth_sessions (id,account_id,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'unverified-admin', '2099-01-01T00:00:00.000Z', now, now);
  const content = loadContent();
  const sessions = new SessionManager({ clusters: {} as never, content, makeClient: () => ({}) as never, store });
  let roleUpdateCalled = false;
  const app = buildServer({
    content,
    sessions,
    store,
    authEnv: { CKA_ALLOWED_ORIGINS: 'http://localhost:5173', CKA_TOKEN_ENCRYPTION_KEY: 'a'.repeat(64) },
    terminalEnv: { CKA_ADMIN_EMAILS: 'agista.albar1@gmail.com' },
    terminalSandboxManager: {} as never,
    createPty: async () => ({}) as never,
    neonAuthUserLookup: async (subject) => subject === 'unverified-admin-sub' ? ({ email: 'agista.albar1@gmail.com', role: 'admin', banned: false, emailVerified: true }) : ({ email: 'learner@example.com', role: null, banned: false, emailVerified: false }),
    neonAuthUserRoleUpdater: async () => { roleUpdateCalled = true; },
    approvalEmailSender: { sendApprovalEmail: async () => ({ id: 'must-not-send' }) },
  });
  try {
    const response = await app.inject({
      method: 'PATCH',
      url: '/api/admin/users/unverified-learner',
      headers: { cookie: `cka_session=${token}`, origin: 'http://localhost:5173' },
      payload: { role: 'lab_approved', banned: false },
    });
    assert.equal(response.statusCode, 409);
    assert.deepEqual(response.json(), { error: 'EMAIL_NOT_VERIFIED' });
    assert.equal(roleUpdateCalled, false);
    assert.equal(store.getAuthAccount('unverified-learner')?.role, null);
  } finally { await app.close(); store.close(); }
});

test('pending non-owner accounts remain denied', async () => {
  const store = openStore(':memory:');
  const now = new Date().toISOString();
  const token = 'pending-owner-token';
  store.db.prepare('INSERT INTO auth_accounts (id,provider,provider_sub,email,name,scopes,access_token_enc,token_expires_at,created_at,updated_at,role,banned) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('pending-owner', 'google', 'pending-owner-sub', 'pending@example.test', 'Pending', 'profile', 'enc', '2099-01-01T00:00:00.000Z', now, now, null, 0);
  store.db.prepare('INSERT INTO auth_sessions (id,account_id,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'pending-owner', '2099-01-01T00:00:00.000Z', now, now);
  const content = loadContent();
  const sessions = new SessionManager({ clusters: {} as never, content, makeClient: () => ({}) as never, store });
  const app = buildServer({ content, sessions, store, terminalEnv: { CKA_ADMIN_EMAILS: 'agista.albar1@gmail.com' }, terminalSandboxManager: {} as never, createPty: async () => ({}) as never });
  try {
    const denied = await app.inject({ method: 'GET', url: '/api/admin/users', headers: { cookie: `cka_session=${token}` } });
    assert.equal(denied.statusCode, 403);
  } finally { await app.close(); store.close(); }
});

test('owner email is authorized independently of CKA_ADMIN_EMAILS', async () => {
  const store = openStore(':memory:');
  const now = new Date().toISOString(); const token = 'not-allowlisted-token';
  store.db.prepare('INSERT INTO auth_accounts (id,provider,provider_sub,email,name,scopes,access_token_enc,token_expires_at,created_at,updated_at,role,banned) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('not-allowlisted', 'google', 'not-allowlisted-sub', 'agista.albar1@gmail.com', 'Admin', 'profile', 'enc', '2099-01-01T00:00:00.000Z', now, now, 'admin', 0);
  store.db.prepare('INSERT INTO auth_sessions (id,account_id,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'not-allowlisted', '2099-01-01T00:00:00.000Z', now, now);
  const content = loadContent(); const sessions = new SessionManager({ clusters: {} as never, content, makeClient: () => ({}) as never, store });
  const app = buildServer({ content, sessions, store, terminalEnv: { CKA_ADMIN_EMAILS: 'other@example.com' }, terminalSandboxManager: {} as never, createPty: async () => ({}) as never });
  try { assert.equal((await app.inject({ method: 'GET', url: '/api/admin/users', headers: { cookie: `cka_session=${token}` } })).statusCode, 200); } finally { await app.close(); store.close(); }
});

test('cluster and reset admin routes deny authenticated non-admin accounts', async () => {
  const store = openStore(':memory:');
  const now = new Date().toISOString();
  const token = 'learner-cluster-token';
  store.db.prepare('INSERT INTO auth_accounts (id,provider,provider_sub,email,name,scopes,access_token_enc,token_expires_at,created_at,updated_at,role,banned) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('learner-1', 'google', 'learner-sub', 'learner@example.com', 'Learner', 'profile', 'enc', '2099-01-01T00:00:00.000Z', now, now, null, 0);
  store.db.prepare('INSERT INTO auth_sessions (id,account_id,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'learner-1', '2099-01-01T00:00:00.000Z', now, now);
  const content = loadContent();
  const sessions = new SessionManager({ clusters: {} as never, content, makeClient: () => ({}) as never, store });
  const app = buildServer({ content, sessions, store, terminalEnv: { CKA_ADMIN_EMAILS: 'admin@example.com' }, terminalSandboxManager: {} as never, createPty: async () => ({}) as never });
  try {
    for (const request of [
      { method: 'POST' as const, url: '/api/admin/reset', payload: { scopes: ['plan'] } },
      { method: 'GET' as const, url: '/api/admin/clusters' },
      { method: 'POST' as const, url: '/api/admin/pause-all' },
    ]) {
      const response = await app.inject({ ...request, headers: { cookie: `cka_session=${token}` } });
      assert.equal(response.statusCode, 403, `${request.method} ${request.url} must require admin`);
    }
  } finally { await app.close(); store.close(); }
});

test('mutating admin cluster routes require local CSRF before side effects', async () => {
  const store = openStore(':memory:');
  const now = new Date().toISOString();
  const token = 'admin-csrf-token';
  store.db.prepare('INSERT INTO auth_accounts (id,provider,provider_sub,email,name,scopes,access_token_enc,token_expires_at,created_at,updated_at,role,banned) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('admin-csrf', 'google', 'admin-csrf-sub', 'admin@example.com', 'Admin', 'profile', 'enc', '2099-01-01T00:00:00.000Z', now, now, 'CKA_ADMIN', 0);
  store.db.prepare('INSERT INTO auth_sessions (id,account_id,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'admin-csrf', '2099-01-01T00:00:00.000Z', now, now);
  const content = loadContent();
  const sessions = new SessionManager({ clusters: {} as never, content, makeClient: () => ({}) as never, store });
  const app = buildServer({ content, sessions, store, terminalEnv: { CKA_ADMIN_EMAILS: 'admin@example.com' }, terminalSandboxManager: {} as never, createPty: async () => ({}) as never });
  try {
    const response = await app.inject({ method: 'POST', url: '/api/admin/clusters/example/stop', headers: { cookie: `cka_session=${token}` } });
    assert.equal(response.statusCode, 403);
    assert.equal(response.json().error, 'CSRF_FORBIDDEN');
  } finally { await app.close(); store.close(); }
});

