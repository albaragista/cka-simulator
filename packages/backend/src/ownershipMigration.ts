import { openStore, type Store } from './store.ts';

export const RECONCILE_ACCOUNT_ID = '77624f5a-1fb9-4127-b616-b06d2debaad8';
const APPROVED_EXERCISES = [1, 2, 3, 4, 10, 12, 25] as const;

/**
 * Reconcile only the owner-approved legacy rows. Selection is deterministic:
 * every attempt for the approved exercise set and every legacy mock attempt.
 * Existing account rows win on key collisions, so this operation is safe to
 * repeat.
 */
export function reconcileApprovedLegacyData(store: Store, accountId = RECONCILE_ACCOUNT_ID) {
  const db = store.db;
  const account = db.prepare('SELECT id FROM auth_accounts WHERE id = ?').get(accountId);
  if (!account) throw new Error(`approved account not found: ${accountId}`);
  const selected: string[] = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    const placeholders = APPROVED_EXERCISES.map(() => '?').join(',');
    const exerciseRows = db.prepare(`SELECT id FROM attempts WHERE kind='exercise' AND exercise_number IN (${placeholders}) AND (json_extract(detail,'$.accountId') IS NULL OR json_extract(detail,'$.accountId')=?)`).all(...APPROVED_EXERCISES, accountId) as { id: string }[];
    selected.push(...exerciseRows.map((r) => r.id));
    // Mock history is explicitly approved; legacy rows are the only unowned rows.
    const mocks = db.prepare(`SELECT id FROM attempts WHERE kind='exam' AND (json_extract(detail,'$.accountId') IS NULL OR json_extract(detail,'$.accountId')=?)`).all(accountId) as { id: string }[];
    selected.push(...mocks.map((r) => r.id));
    const outside = db.prepare(`SELECT id,kind,exercise_number FROM attempts WHERE json_extract(detail,'$.accountId') IS NULL AND NOT (kind='exam' OR (kind='exercise' AND exercise_number IN (${placeholders})))`).all(...APPROVED_EXERCISES) as { id: string; kind: string; exercise_number: number | null }[];
    if (outside.length) throw new Error(`ambiguous unapproved legacy rows: ${outside.map((r) => `${r.id}:${r.kind}:${r.exercise_number}`).join(',')}`);
    const mark = db.prepare(`UPDATE attempts SET detail=json_set(detail,'$.accountId',?) WHERE id=?`);
    for (const id of selected) mark.run(accountId, id);

    // Own the sessions related to approved attempts, without claiming unrelated sessions.
    db.prepare(`UPDATE sessions SET account_id=? WHERE id IN (SELECT session_id FROM attempts WHERE id IN (${selected.map(() => '?').join(',')}) AND session_id IS NOT NULL) AND (account_id IS NULL OR account_id=?)`)
      .run(accountId, ...selected, accountId);

    // Namespace only the explicitly approved legacy plan/profile; never replace newer account data.
    for (const key of ['study:profile', 'study:progress']) {
      const legacy = db.prepare('SELECT value,updated_at FROM learner_state WHERE key=?').get(key) as { value: string; updated_at: string } | undefined;
      if (legacy) db.prepare(`INSERT INTO learner_state(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING`)
        .run(`account:${accountId}:${key}`, legacy.value, legacy.updated_at);
    }
    db.exec('COMMIT');
    return { attempts: selected.length, mocks: mocks.length, approvedExercises: APPROVED_EXERCISES.length };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

if (process.argv[1]?.endsWith('ownershipMigration.ts')) {
  const store = openStore();
  try { console.log(JSON.stringify(reconcileApprovedLegacyData(store))); } finally { store.close(); }
}
