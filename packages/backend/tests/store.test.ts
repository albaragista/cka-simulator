/**
 * Store tests: schema migration, session round-trip, interrupted sweep,
 * attempt + question-result round-trip, learner_state and attempt ordering,
 * plus the practice-session listing / pause / reset helpers.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openStore, type QuestionResultRow, type SessionStatus } from '../src/store.ts';
import type { GradeReport } from '../src/grader/types.ts';

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'cka-store-'));
  return openStore(join(dir, 'test.db'));
}

type Store = ReturnType<typeof tempStore>;

const sampleReport: GradeReport = {
  exerciseNumber: 1,
  source: 'authored',
  score: 100,
  passed: 2,
  total: 2,
  results: [
    { id: 'c1', title: 'job exists', passed: true, weight: 1, command: 'kubectl get job x', observed: 'x', expected: 'exists' },
    { id: 'c2', title: 'completions 3', passed: true, weight: 1, command: 'kubectl get job x', observed: '3', expected: '3' },
  ],
};

/** Insert a session row with explicit ordering timestamps. */
function seedSession(store: Store, row: {
  id: string;
  kind?: 'exam' | 'exercise';
  exerciseNumber?: number | null;
  status?: SessionStatus;
  createdAt?: string;
  updatedAt?: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  clusterName?: string | null;
  examId?: string | null;
}) {
  store.createSession({
    id: row.id,
    kind: row.kind ?? 'exercise',
    status: row.status ?? 'running',
    clusterName: row.clusterName ?? null,
    exerciseNumber: row.exerciseNumber ?? null,
    examId: row.examId ?? null,
    createdAt: row.createdAt ?? '2026-01-01T00:00:00.000Z',
    updatedAt: row.updatedAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  });
}

test('openStore creates the schema and is idempotent across restarts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-store-'));
  const path = join(dir, 'test.db');

  const first = openStore(path);
  const tables = (first.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[])
    .map((r) => r.name);
  for (const t of ['sessions', 'attempts', 'question_results', 'learner_state']) {
    assert.ok(tables.includes(t), `table ${t} should exist`);
  }
  const version = (first.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  assert.ok(version >= 1);
  first.close();

  // Reopening is non-destructive.
  const second = openStore(path);
  second.createSession({ id: 's1', kind: 'exam', status: 'running', createdAt: '2026-01-01T00:00:00Z' });
  second.close();

  const third = openStore(path);
  assert.equal(third.getSession('s1')?.id, 's1', 'row survives reopen');
  third.close();
});

test('session lifecycle round-trips and sweeps interrupted on boot', () => {
  const store = tempStore();
  store.createSession({ id: 'a', kind: 'exam', examId: 'cka-mock-1', status: 'preparing', createdAt: '2026-01-01T00:00:00Z' });
  store.updateSessionStatus('a', 'running');
  assert.equal(store.getSession('a')?.status, 'running');

  store.createSession({ id: 'b', kind: 'exercise', exerciseNumber: 5, status: 'running', createdAt: '2026-01-01T00:00:00Z' });
  // A completed session must not be swept.
  store.createSession({ id: 'c', kind: 'exam', status: 'completed', createdAt: '2026-01-01T00:00:00Z' });

  const swept = store.sweepInterrupted('2026-01-02T00:00:00Z');
  assert.deepEqual([...swept].sort(), ['a', 'b']);
  assert.equal(store.getSession('a')?.status, 'interrupted');
  assert.equal(store.getSession('b')?.status, 'interrupted');
  assert.equal(store.getSession('c')?.status, 'completed');
  store.close();
});

test('attempt + question_results round-trip and list newest-first', () => {
  const store = tempStore();

  const earlier = store.insertAttempt({
    sessionId: null,
    kind: 'exam',
    examId: 'cka-mock-1',
    title: 'CKA Mock Exam 1',
    domain: null,
    score: 72,
    passed: 1,
    durationMs: 6_000_00,
    startedAt: '2026-01-01T10:00:00Z',
    submittedAt: '2026-01-01T11:00:00Z',
    detail: { perQuestion: [] },
  });

  const later = store.insertAttempt({
    kind: 'exercise',
    exerciseNumber: 12,
    title: 'Exercise 12',
    domain: 'workloads-scheduling',
    score: 100,
    passed: 1,
    durationMs: 300_000,
    startedAt: '2026-01-03T09:00:00Z',
    submittedAt: '2026-01-03T09:05:00Z',
    detail: { tasks: [], note: 'nice' },
  });

  const results: QuestionResultRow[] = [
    { attemptId: earlier, questionNumber: 1, awarded: 16, points: 5.8, score: 100, passed: 1, report: sampleReport, suggestion: 'Create the ConfigMap then restart the deployment.' },
    { attemptId: earlier, questionNumber: 2, awarded: 0, points: 7.2, score: 0, passed: 0, report: { ...sampleReport, score: 0, passed: 0 }, suggestion: 'Check the Service selector matches the pod labels.' },
  ];
  store.insertQuestionResults(earlier, results);

  const fetched = store.getAttempt(earlier);
  assert.equal(fetched?.score, 72);
  assert.equal(fetched?.passed, 1);
  assert.deepEqual((fetched?.detail as { perQuestion: unknown[] }).perQuestion, []);

  const qr = store.getQuestionResults(earlier);
  assert.equal(qr.length, 2);
  assert.equal(qr[0]!.questionNumber, 1);
  assert.equal(qr[0]!.passed, 1);
  assert.equal(qr[0]!.report.score, 100);
  assert.match(qr[0]!.suggestion ?? '', /ConfigMap/);
  assert.equal(qr[1]!.passed, 0);

  // Newest first.
  const list = store.listAttempts();
  assert.deepEqual(list.map((a) => a.id), [later, earlier]);

  // Kind filter.
  const exams = store.listAttempts('exam');
  assert.deepEqual(exams.map((a) => a.id), [earlier]);

  // Usage helpers read the same rows.
  assert.deepEqual(store.getAttemptRows().map((a) => a.id), [later, earlier]);
  assert.equal(store.getAttempt('nope'), null);
  store.close();
});

test('learner_state persists and updates', () => {
  const store = tempStore();
  assert.equal(store.getLearnerState('profile'), null);
  store.setLearnerState('profile', { domainScores: { storage: 3 }, hoursRemaining: 40 });
  assert.deepEqual(store.getLearnerState('profile'), { domainScores: { storage: 3 }, hoursRemaining: 40 });
  store.setLearnerState('profile', { domainScores: { storage: 6 }, hoursRemaining: 20 });
  assert.equal(store.getLearnerState<{ hoursRemaining: number }>('profile')?.hoursRemaining, 20);
  store.close();
});

// ---------------------------------------------------------------------------
// Practice sessions: listing, pause/resume bookkeeping, scoped reset
// ---------------------------------------------------------------------------

test('listSessions orders by updated_at DESC and filters by status/exercise/kind', () => {
  const store = tempStore();
  seedSession(store, { id: 'oldest', exerciseNumber: 3, updatedAt: '2026-01-01T00:00:00.000Z' });
  seedSession(store, { id: 'middle', kind: 'exam', examId: 'cka-mock-1', updatedAt: '2026-01-02T00:00:00.000Z' });
  seedSession(store, { id: 'newest', exerciseNumber: 3, status: 'paused', updatedAt: '2026-01-03T00:00:00.000Z' });

  assert.deepEqual(store.listSessions().map((s) => s.id), ['newest', 'middle', 'oldest']);

  // Status filter.
  const paused = store.listSessions({ status: ['paused'] });
  assert.deepEqual(paused.map((s) => s.id), ['newest']);
  assert.equal(paused[0]!.status, 'paused');

  // Exercise filter.
  const labThree = store.listSessions({ exerciseNumber: 3 });
  assert.deepEqual(labThree.map((s) => s.id), ['newest', 'oldest']);

  // Kind filter keeps ordering.
  const exams = store.listSessions({ kind: 'exam' });
  assert.deepEqual(exams.map((s) => s.id), ['middle']);

  // Combined filters narrow further.
  assert.deepEqual(
    store.listSessions({ kind: 'exercise', exerciseNumber: 3, status: ['running'] }).map((s) => s.id),
    ['oldest'],
  );
  assert.deepEqual(store.listSessions({ exerciseNumber: 42 }), []);
  assert.deepEqual(store.listSessions({ status: ['failed'] }), []);
  store.close();
});

test('sessions without started_at/finished_at round-trip as null', () => {
  const store = tempStore();
  seedSession(store, { id: 'nulls', exerciseNumber: 1, status: 'paused', clusterName: 'cka-nulls' });

  const row = store.getSession('nulls');
  assert.ok(row);
  assert.equal(row!.startedAt, null, 'started_at stays null');
  assert.equal(row!.finishedAt, null, 'finished_at stays null');
  assert.equal(row!.clusterName, 'cka-nulls');
  assert.equal(row!.exerciseNumber, 1);
  assert.equal(row!.status, 'paused');
  assert.equal(row!.kind, 'exercise');

  seedSession(store, {
    id: 'full',
    exerciseNumber: 7,
    status: 'completed',
    startedAt: '2026-02-01T00:05:00.000Z',
    finishedAt: '2026-02-01T00:25:00.000Z',
  });
  const full = store.getSession('full');
  assert.equal(full!.startedAt, '2026-02-01T00:05:00.000Z');
  assert.equal(full!.finishedAt, '2026-02-01T00:25:00.000Z');
  store.close();
});

test('paused rows list, count and are findable for resume', () => {
  const store = tempStore();
  seedSession(store, { id: 'p1', exerciseNumber: 4, status: 'paused', updatedAt: '2026-03-01T10:00:00.000Z' });
  seedSession(store, { id: 'p2', exerciseNumber: 4, status: 'paused', updatedAt: '2026-03-01T12:00:00.000Z' });
  seedSession(store, { id: 'p3', exerciseNumber: 9, status: 'paused', updatedAt: '2026-03-02T09:00:00.000Z' });
  seedSession(store, { id: 'r1', exerciseNumber: 4, status: 'running', updatedAt: '2026-03-01T08:00:00.000Z' });

  assert.deepEqual(store.listSessions({ status: ['paused'] }).map((s) => s.id), ['p3', 'p2', 'p1']);
  assert.equal(store.countPaused(), 3);

  // Newest paused row for the exercise wins, with all columns populated (regression pin for SELECT *).
  const pausedFour = store.sessionExistsPaused(4);
  assert.equal(pausedFour?.id, 'p2');
  assert.equal(pausedFour?.kind, 'exercise');
  assert.equal(pausedFour?.exerciseNumber, 4);
  assert.equal(pausedFour?.status, 'paused');
  assert.equal(pausedFour?.updatedAt, '2026-03-01T12:00:00.000Z');
  assert.equal(store.sessionExistsPaused(9)?.id, 'p3');
  assert.equal(store.sessionExistsPaused(1), null);

  // The session view carries the paused status for GET /api/sessions.
  assert.equal(store.listSessions({ exerciseNumber: 4 })[0]!.status, 'paused');
  store.close();
});

test('sweepInterrupted leaves paused sessions alone', () => {
  const store = tempStore();
  seedSession(store, { id: 'running', status: 'running', updatedAt: '2026-04-01T00:00:00.000Z' });
  seedSession(store, { id: 'paused', exerciseNumber: 2, status: 'paused', updatedAt: '2026-04-01T01:00:00.000Z' });
  seedSession(store, { id: 'preparing', status: 'preparing', updatedAt: '2026-04-01T02:00:00.000Z' });
  seedSession(store, { id: 'completed', status: 'completed', updatedAt: '2026-04-01T03:00:00.000Z' });
  seedSession(store, { id: 'failed', status: 'failed', updatedAt: '2026-04-01T04:00:00.000Z' });

  const swept = store.sweepInterrupted('2026-04-02T00:00:00.000Z');
  assert.deepEqual([...swept].sort(), ['preparing', 'running']);
  assert.equal(store.getSession('paused')?.status, 'paused', 'paused is durable');
  assert.equal(store.getSession('completed')?.status, 'completed');
  assert.equal(store.getSession('failed')?.status, 'failed');
  assert.equal(store.countPaused(), 1);
  store.close();
});

test('markSessionFinished interrupted never masquerades as completed', () => {
  const store = tempStore();
  seedSession(store, { id: 'live', status: 'running', updatedAt: '2026-05-01T00:00:00.000Z' });
  seedSession(store, { id: 'paused', exerciseNumber: 2, status: 'paused', updatedAt: '2026-05-01T01:00:00.000Z' });

  // Destroy path: a paused session becomes interrupted, never completed.
  store.markSessionFinished('paused', 'interrupted', '2026-05-01T02:00:00.000Z');
  const row = store.getSession('paused');
  assert.equal(row?.status, 'interrupted');
  assert.equal(row?.finishedAt, '2026-05-01T02:00:00.000Z');
  assert.equal(store.getSession('live')?.status, 'running');
  assert.equal(store.countPaused(), 0);
  assert.ok(store.listSessions({ status: ['interrupted'] }).length === 1);
  store.close();
});

test('resetState(all) empties plan, history, sessions and lab keys', () => {
  const store = tempStore();
  seedSession(store, { id: 's1', exerciseNumber: 3, status: 'paused', updatedAt: '2026-06-01T00:00:00.000Z' });
  seedSession(store, { id: 's2', exerciseNumber: 4, status: 'running', updatedAt: '2026-06-01T01:00:00.000Z' });

  const attemptId = store.insertAttempt({
    sessionId: 's1',
    kind: 'exercise',
    exerciseNumber: 3,
    title: 'Exercise 3',
    domain: 'workloads-scheduling',
    score: 60,
    passed: 0,
    durationMs: 120_000,
    submittedAt: '2026-06-01T00:10:00.000Z',
    detail: {},
  });
  store.insertQuestionResults(attemptId, [
    { attemptId, questionNumber: 1, awarded: 1, points: 2, score: 50, passed: 0, report: sampleReport, suggestion: null },
  ]);

  store.setLearnerState('study:profile', { domainScores: { storage: 4 } });
  store.setLearnerState('study:progress', { pathId: null, done: [3] });
  store.setLearnerState('lab:s1:3', { note: 'hello' });
  store.setLearnerState('unrelated:key', 'keep me');

  const reset = store.resetState('all');
  assert.deepEqual(reset.applied, ['all']);
  assert.equal(reset.counts.question_results, 1);
  assert.equal(reset.counts.attempts, 1);
  assert.equal(reset.counts.sessions, 2);
  assert.equal(reset.counts.learner_state, 3);

  assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n, 0);
  assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM attempts').get() as { n: number }).n, 0);
  assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM question_results').get() as { n: number }).n, 0);
  assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM learner_state').get() as { n: number }).n, 0);
  assert.deepEqual(store.listSessions(), []);
  assert.equal(store.getAttemptRows().length, 0);
  store.close();
});

test('resetState(plan) clears only study:* learner state and leaves history/sessions', () => {
  const store = tempStore();
  seedSession(store, { id: 's1', exerciseNumber: 1, status: 'paused', updatedAt: '2026-06-01T00:00:00.000Z' });
  const attemptId = store.insertAttempt({
    kind: 'exercise',
    exerciseNumber: 1,
    title: 'Exercise 1',
    domain: 'workloads-scheduling',
    passed: 1,
    submittedAt: '2026-06-01T00:10:00.000Z',
    detail: {},
  });
  store.insertQuestionResults(attemptId, [
    { attemptId, questionNumber: 1, awarded: 1, points: 1, score: 100, passed: 1, report: sampleReport, suggestion: null },
  ]);
  store.setLearnerState('study:profile', { domainScores: { storage: 4 } });
  store.setLearnerState('study:progress', { pathId: 'path-2', done: [1] });
  store.setLearnerState('lab:s1:1', { note: 'hello' });

  const reset = store.resetState('plan');
  assert.deepEqual(reset.applied, ['plan']);
  assert.equal(reset.counts.learner_state, 2);
  assert.equal(store.getLearnerState('study:profile'), null);
  assert.equal(store.getLearnerState('study:progress'), null);
  assert.deepEqual(store.getLearnerState('lab:s1:1'), { note: 'hello' }, 'lab keys are session-scoped');
  assert.equal(store.listSessions().length, 1);
  assert.equal(store.getAttemptRows().length, 1);
  store.close();
});

test('resetState(history) clears attempts + question_results but keeps sessions', () => {
  const store = tempStore();
  seedSession(store, { id: 's1', exerciseNumber: 1, status: 'paused', updatedAt: '2026-06-01T00:00:00.000Z' });
  seedSession(store, { id: 's2', exerciseNumber: 2, status: 'running', updatedAt: '2026-06-01T01:00:00.000Z' });
  const attemptId = store.insertAttempt({
    kind: 'exercise',
    exerciseNumber: 1,
    title: 'Exercise 1',
    domain: 'workloads-scheduling',
    passed: 1,
    submittedAt: '2026-06-01T00:10:00.000Z',
    detail: {},
  });
  store.insertQuestionResults(attemptId, [
    { attemptId, questionNumber: 1, awarded: 1, points: 1, score: 100, passed: 1, report: sampleReport, suggestion: null },
  ]);
  store.setLearnerState('study:profile', { domainScores: { storage: 4 } });
  store.setLearnerState('lab:s1:1', { note: 'hello' });

  const reset = store.resetState('history');
  assert.deepEqual(reset.applied, ['history']);
  assert.equal(reset.counts.question_results, 1);
  assert.equal(reset.counts.attempts, 1);
  assert.equal(store.listSessions().length, 2, 'sessions survive a history reset');
  assert.deepEqual(store.getLearnerState('study:profile'), { domainScores: { storage: 4 } }, 'plan survives a history reset');
  store.close();
});

test('resetState(sessions) clears session rows even when attempts reference them via FK', () => {
  const store = tempStore();
  seedSession(store, { id: 's1', exerciseNumber: 1, status: 'paused', updatedAt: '2026-06-01T00:00:00.000Z' });
  const attemptId = store.insertAttempt({
    sessionId: 's1',
    kind: 'exercise',
    exerciseNumber: 1,
    title: 'Exercise 1',
    domain: 'workloads-scheduling',
    passed: 1,
    submittedAt: '2026-06-01T00:10:00.000Z',
    detail: {},
  });
  store.setLearnerState('study:profile', { domainScores: { storage: 4 } });

  const reset = store.resetState('sessions');
  assert.deepEqual(reset.applied, ['sessions']);
  assert.equal(reset.counts.sessions, 1);
  assert.deepEqual(store.listSessions(), []);
  assert.equal(store.getAttemptRows().length, 1);
  assert.equal(store.getAttempt(attemptId)?.sessionId, null, 'kept attempt detaches FK cleanly');
  assert.deepEqual(store.getLearnerState('study:profile'), { domainScores: { storage: 4 } });
  store.close();
});

test('resetStateForAccount(sessions) only clears that account\'s lab state and preserves legacy rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-reset-account-labs-'));
  const store = openStore(join(dir, 'test.db'));
  try {
    store.createSession({ id: 'a-session', accountId: 'account-a', kind: 'exercise', exerciseNumber: 1, status: 'completed', clusterName: null, createdAt: '2026-01-01T00:00:00Z', startedAt: null, finishedAt: null, updatedAt: '2026-01-01T00:00:00Z' });
    store.createSession({ id: 'b-session', accountId: 'account-b', kind: 'exercise', exerciseNumber: 2, status: 'completed', clusterName: null, createdAt: '2026-01-01T00:00:00Z', startedAt: null, finishedAt: null, updatedAt: '2026-01-01T00:00:00Z' });
    store.setLearnerState('account:account-a:lab:a-session:1', { note: 'account A' });
    store.setLearnerState('account:account-b:lab:b-session:1', { note: 'account B' });
    store.setLearnerState('lab:legacy-session:1', { note: 'legacy unowned' });

    store.resetStateForAccount('account-a', 'sessions');

    assert.equal(store.getLearnerState('account:account-a:lab:a-session:1'), null);
    assert.deepEqual(store.getLearnerState('account:account-b:lab:b-session:1'), { note: 'account B' });
    assert.deepEqual(store.getLearnerState('lab:legacy-session:1'), { note: 'legacy unowned' });
    assert.equal(store.getSession('b-session')?.accountId, 'account-b');
  } finally {
    store.close();
  }
});

test('sweepInterrupted cannot resurrect a paused row across a restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cka-store-'));
  const path = join(dir, 'test.db');
  const first = openStore(path);
  first.createSession({ id: 'paused', kind: 'exercise', exerciseNumber: 3, status: 'paused', createdAt: '2026-06-01T00:00:00Z' });
  first.createSession({ id: 'live', kind: 'exercise', status: 'running', createdAt: '2026-06-01T00:00:00Z' });
  first.close();

  const second = openStore(path);
  const swept = second.sweepInterrupted('2026-06-02T00:00:00Z');
  assert.deepEqual([...swept], ['live']);
  assert.equal(second.getSession('paused')?.status, 'paused');
  second.close();
});
