/**
 * Tests for the pure aggregation helpers in summary.ts (no DB, no cluster) and
 * `sessionClusterName` in cluster/kind.ts.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  aggregateAttemptsByDomain,
  labCompletionPercent,
  summariseInsight,
  summariseUsage,
  weakDomainRank,
} from '../src/summary.ts';
import { sessionClusterName } from '../src/cluster/kind.ts';
import type { AttemptRow, SessionRow } from '../src/store.ts';

const attempt = (o: Partial<AttemptRow>): AttemptRow => ({
  id: 'a',
  sessionId: 's1',
  kind: 'exercise',
  examId: null,
  exerciseNumber: 1,
  title: 'Lab 1',
  domain: 'storage',
  score: 100,
  passed: 1,
  durationMs: 60_000,
  startedAt: '2026-03-01T09:59:00.000Z',
  submittedAt: '2026-03-01T10:00:00.000Z',
  detail: null,
  ...o,
});

const sessionRow = (o: Partial<SessionRow>): SessionRow => ({
  id: 's1',
  kind: 'exercise',
  examId: null,
  exerciseNumber: 1,
  status: 'completed',
  clusterName: 'cka-abc123',
  createdAt: '2026-03-01T09:00:00.000Z',
  startedAt: '2026-03-01T09:00:00.000Z',
  finishedAt: '2026-03-01T09:30:00.000Z',
  updatedAt: '2026-03-01T09:30:00.000Z',
  ...o,
});

test('sessionClusterName is deterministic and DNS-safe', () => {
  assert.match(sessionClusterName('Sess-1'), /^cka-sess-1$/);
  assert.notEqual(sessionClusterName('sess-1'), sessionClusterName('sess-2'));
});

test('summariseUsage totals and activity buckets', () => {
  const rows = [
    sessionRow({ id: 's1', startedAt: '2026-03-01T09:00:00.000Z', finishedAt: '2026-03-01T09:30:00.000Z' }),
    sessionRow({ id: 's2', status: 'paused', startedAt: '2026-03-01T10:00:00.000Z', finishedAt: null }),
  ];
  const attempts = [
    attempt({ submittedAt: '2026-03-01T10:00:00.000Z', durationMs: 900_000 }),
    attempt({ kind: 'exam', submittedAt: '2026-03-02T10:00:00.000Z', durationMs: 3_600_000 }),
  ];
  const usage = summariseUsage(rows, attempts, new Map([[1, 'storage']]));
  assert.equal(usage.sessions.length, 2);
  assert.equal(usage.totals.sessions, 2);
  assert.equal(usage.totals.attempts, 2);
  assert.equal(usage.totals.activeMinutes, 30); // only the finished session
  assert.equal(usage.totals.practiceHours, 0.3); // 15 min
  assert.equal(usage.totals.examHours, 1);
  // Activity buckets in Asia/Shanghai: one lab + one exam on different days.
  const dates = usage.activities.map((a) => a.date).sort();
  assert.deepEqual(dates, ['2026-03-01', '2026-03-02']);
});

test('aggregateAttemptsByDomain excludes exam rows (domain null)', () => {
  const attempts = [
    attempt({ domain: 'storage' }),
    attempt({ domain: 'storage', score: 50, passed: 0 }),
    attempt({ kind: 'exam', domain: null, exerciseNumber: null }),
  ];
  const agg = aggregateAttemptsByDomain(attempts);
  assert.equal(agg.size, 1);
  assert.equal(agg.get('storage')!.attempts, 2);
  assert.equal(agg.get('storage')!.hours, 2 / 60);
});

test('weakDomainRank orders by (10-score)*weight desc', () => {
  const ranked = weakDomainRank({ storage: 1, troubleshooting: 9 });
  const idx = (d: string) => ranked.findIndex((r) => r.domain === d);
  // Verified ranking: cluster-architecture(1.25), services-networking(1.00),
  // storage(0.90), workloads-scheduling(0.75), troubleshooting(0.30).
  assert.equal(ranked[0]!.domain, 'cluster-architecture');
  assert.equal(idx('storage'), 2);
  // High score pushes a domain to the bottom.
  assert.equal(idx('troubleshooting'), ranked.length - 1);
  assert.equal(ranked.length, 5);
});

test('labCompletionPercent orders desc by pass share', () => {
  const attempts = [
    attempt({ exerciseNumber: 1, passed: 1 }),
    attempt({ exerciseNumber: 1, passed: 0 }),
    attempt({ exerciseNumber: 2, passed: 1 }),
    attempt({ exerciseNumber: 2, passed: 1 }),
  ];
  const rows = labCompletionPercent(attempts);
  assert.equal(rows[0]!.exerciseNumber, 2); // 100%
  assert.equal(rows[0]!.percent, 100);
  const lab1 = rows.find((r) => r.exerciseNumber === 1)!;
  assert.equal(lab1.percent, 50);
});

test('summariseInsight produces trend, breakdown, weak, checklist', () => {
  const attempts = [
    attempt({ exerciseNumber: 1, domain: 'storage', passed: 1, submittedAt: '2026-03-01T10:00:00.000Z' }),
    attempt({ exerciseNumber: 2, domain: 'troubleshooting', passed: 0, submittedAt: '2026-03-01T11:00:00.000Z' }),
  ];
  const profile = { domainScores: { storage: 9, troubleshooting: 2 } as const };
  const report = summariseInsight(attempts, [], profile);
  assert.equal(report.trend.length, 1);
  assert.equal(report.trend[0]!.labsAttempted, 2);
  assert.equal(report.trend[0]!.labsPassed, 1);
  assert.equal(report.domainBreakdown.length, 5);
  const weak = report.weakDomains[0]!.domain;
  assert.equal(weak, 'troubleshooting'); // lowest score, high weight
  assert.ok(report.checklist.length > 0);
});
