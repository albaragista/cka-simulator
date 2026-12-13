import test from 'node:test';
import assert from 'node:assert/strict';

import {
  activePracticeSessions,
  filterPracticeSessions,
  resolveSessionForLab,
} from '../src/lib/practiceSession.ts';
import type { SessionSummaryWire } from '../src/lib/types.ts';

function row(overrides: Partial<SessionSummaryWire> & { id: string }): SessionSummaryWire {
  return {
    clusterName: `cka-${overrides.id}`,
    kind: 'exercise',
    exerciseNumber: 1,
    status: 'paused',
    createdAt: '2026-03-01T09:00:00.000Z',
    startedAt: '2026-03-01T09:00:00.000Z',
    finishedAt: null,
    updatedAt: '2026-03-01T09:00:00.000Z',
    ...overrides,
  };
}

test('activePracticeSessions excludes interrupted/completed/exam rows and preserves server order', () => {
  const rows = [
    row({ id: 'newest', exerciseNumber: 3, status: 'paused', updatedAt: '2026-03-03T00:00:00Z' }),
    row({ id: 'dead', exerciseNumber: 2, status: 'interrupted', updatedAt: '2026-03-02T12:00:00Z' }),
    row({ id: 'exam1', kind: 'exam', exerciseNumber: null, status: 'running', updatedAt: '2026-03-02T06:00:00Z' }),
    row({ id: 'older', exerciseNumber: 1, status: 'running', updatedAt: '2026-03-01T00:00:00Z' }),
    row({ id: 'done', exerciseNumber: 4, status: 'completed', updatedAt: '2026-03-04T00:00:00Z' }),
  ];

  assert.deepEqual(
    activePracticeSessions(rows).map((r) => r.id),
    ['newest', 'older'],
  );
  // Only terminal rows -> empty active list (triggers empty-state message in PracticeSessions).
  assert.deepEqual(activePracticeSessions([row({ id: 'dead', status: 'interrupted' })]), []);
});

test('filterPracticeSessions narrows case-insensitively by lab, title, status or cluster without reordering', () => {
  const rows = [
    row({ id: 's3', clusterName: 'cka-s3', exerciseNumber: 12, status: 'paused', updatedAt: '2026-03-03T00:00:00Z' }),
    row({ id: 's2', clusterName: 'cka-s2', exerciseNumber: 1, status: 'running', updatedAt: '2026-03-02T00:00:00Z' }),
    row({ id: 's1', clusterName: 'cka-s1', exerciseNumber: 5, status: 'paused', updatedAt: '2026-03-01T00:00:00Z' }),
  ];
  const titles = new Map<number, string>([
    [1, 'Pod Basics'],
    [5, 'RBAC Roles'],
    [12, 'Persistent Volumes'],
  ]);

  assert.deepEqual(filterPracticeSessions(rows, 'PAUSED', titles).map((r) => r.id), ['s3', 's1']);
  assert.deepEqual(filterPracticeSessions(rows, 'rbac', titles).map((r) => r.id), ['s1']);
  assert.deepEqual(filterPracticeSessions(rows, 'lab 12', titles).map((r) => r.id), ['s3']);
  assert.deepEqual(filterPracticeSessions(rows, 'cka-s2', titles).map((r) => r.id), ['s2']);
  assert.deepEqual(filterPracticeSessions(rows, '   ', titles).map((r) => r.id), ['s3', 's2', 's1']);
  assert.deepEqual(filterPracticeSessions(rows, 'no-such-session', titles), []);
});

test('resolveSessionForLab picks newest paused match or spawns when none is paused', () => {
  const rows = [
    row({ id: 'p-newest', exerciseNumber: 4, status: 'paused', updatedAt: '2026-03-02T12:00:00Z' }),
    row({ id: 'p-older', exerciseNumber: 4, status: 'paused', updatedAt: '2026-03-01T12:00:00Z' }),
    row({ id: 'done-7', exerciseNumber: 7, status: 'completed', updatedAt: '2026-03-03T00:00:00Z' }),
    row({ id: 'int-9', exerciseNumber: 9, status: 'interrupted', updatedAt: '2026-03-03T00:00:00Z' }),
  ];

  assert.deepEqual(resolveSessionForLab(4, rows), { action: 'resume', sessionId: 'p-newest' });
  assert.deepEqual(resolveSessionForLab(7, rows), { action: 'spawn', exerciseNumber: 7 });
  assert.deepEqual(resolveSessionForLab(9, rows), { action: 'spawn', exerciseNumber: 9 });
  assert.deepEqual(resolveSessionForLab(2, rows), { action: 'spawn', exerciseNumber: 2 });
});
