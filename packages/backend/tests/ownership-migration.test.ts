import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.ts';
import { reconcileApprovedLegacyData, RECONCILE_ACCOUNT_ID } from '../src/ownershipMigration.ts';

function fixture() {
  const store = openStore(join(mkdtempSync(join(tmpdir(), 'cka-owner-')), 'test.db'));
  const now = new Date().toISOString();
  store.db.prepare(`INSERT INTO auth_accounts (id,provider,provider_sub,email,scopes,access_token_enc,token_expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)`).run(RECONCILE_ACCOUNT_ID, 'google', 'fixture', 'fixture@example.test', 'profile', 'enc', '2099-01-01T00:00:00Z', now, now);
  for (let i = 0; i < 19; i++) {
    const kind = i < 3 ? 'exam' : 'exercise';
    const exercise = kind === 'exam' ? null : [1, 1, 1, 1, 1, 2, 2, 4, 12, 1, 2, 3, 4, 10, 12, 25][i - 3] ?? 1;
    store.db.prepare(`INSERT INTO attempts (id,kind,exercise_number,title,submitted_at,detail) VALUES (?,?,?,?,?,?)`).run(`attempt-${i}`, kind, exercise, kind, `2026-01-01T00:00:${String(i).padStart(2, '0')}Z`, '{}');
  }
  return store;
}

test('ownership migration reconciles all 19 rows and is idempotent', () => {
  const store = fixture();
  try {
    assert.equal(reconcileApprovedLegacyData(store).attempts, 19);
    assert.equal(reconcileApprovedLegacyData(store).attempts, 19);
    assert.equal((store.db.prepare(`SELECT count(*) n FROM attempts WHERE json_extract(detail,'$.accountId')=?`).get(RECONCILE_ACCOUNT_ID) as { n: number }).n, 19);
  } finally { store.close(); }
});

test('ownership migration rolls back and rejects genuinely unapproved rows', () => {
  const store = fixture();
  try {
    store.db.prepare(`INSERT INTO attempts (id,kind,exercise_number,title,submitted_at,detail) VALUES ('ambiguous','exercise',99,'x','2026-01-01T00:01:00Z','{}')`).run();
    assert.throws(() => reconcileApprovedLegacyData(store), /ambiguous unapproved legacy rows/);
    assert.equal((store.db.prepare(`SELECT json_extract(detail,'$.accountId') account FROM attempts WHERE id='attempt-0'`).get() as { account: string | null }).account, null);
  } finally { store.close(); }
});
