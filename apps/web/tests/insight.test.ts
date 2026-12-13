import test from 'node:test';
import assert from 'node:assert/strict';

import {
  computeInsightStats,
  computeTrendScale,
  formatDomainComparison,
} from '../src/lib/insight.ts';
import type { InsightReport } from '../src/lib/types.ts';

const emptyReport: InsightReport = {
  trend: [],
  labOrder: [],
  domainBreakdown: [],
  weakDomains: [],
  studyFocus: [],
  checklist: [],
};

test('computeInsightStats handles empty state without NaN', () => {
  const stats = computeInsightStats(emptyReport);
  assert.deepEqual(stats, {
    labsAttempted: 0,
    totalAttempts: 0,
    passRatePercent: null,
    avgDurationMinutes: null,
    activeDays: 0,
  });
});

test('computeInsightStats derives labs attempted, pass rate, mean duration and active days', () => {
  const report: InsightReport = {
    trend: [
      { date: '2026-03-01', labsAttempted: 2, labsPassed: 1 },
      { date: '2026-03-02', labsAttempted: 1, labsPassed: 1 },
    ],
    labOrder: [
      { exerciseNumber: 2, percent: 100, passed: 1, attempts: 1 },
      { exerciseNumber: 1, percent: 50, passed: 1, attempts: 2 },
    ],
    domainBreakdown: [
      { domain: 'storage', officialWeight: 0.1, attempts: 2, hours: 0.5, practiceShare: 0.5, selfScore: 4 },
      { domain: 'troubleshooting', officialWeight: 0.3, attempts: 1, hours: 0.5, practiceShare: 0.5, selfScore: 6 },
    ],
    weakDomains: [],
    studyFocus: [],
    checklist: [],
  };

  const stats = computeInsightStats(report);
  assert.equal(stats.labsAttempted, 2);
  assert.equal(stats.totalAttempts, 3);
  assert.equal(stats.passRatePercent, 67); // 2/3 rounded
  assert.equal(stats.avgDurationMinutes, 20); // 1.0h (60m) / 3 attempts
  assert.equal(stats.activeDays, 2);
});

test('computeTrendScale normalizes attempted and passed onto one shared baseline', () => {
  assert.deepEqual(computeTrendScale([]), { maxAttempted: 1, points: [] });

  const scaled = computeTrendScale([
    { date: '2026-03-01', labsAttempted: 4, labsPassed: 2 },
    { date: '2026-03-02', labsAttempted: 1, labsPassed: 1 },
  ]);
  assert.equal(scaled.maxAttempted, 4);
  assert.equal(scaled.points[0]!.attemptedPercent, 100);
  assert.equal(scaled.points[0]!.passedPercent, 50);
  assert.equal(scaled.points[1]!.attemptedPercent, 25);
  assert.equal(scaled.points[1]!.passedPercent, 25);
});

test('formatDomainComparison maps official weight and practice share onto 0-100% scale', () => {
  const rows = formatDomainComparison([
    { domain: 'troubleshooting', officialWeight: 0.3, attempts: 3, hours: 1.2, practiceShare: 0.666, selfScore: 3 },
    { domain: 'storage', officialWeight: 0.1, attempts: 0, hours: 0, practiceShare: 0, selfScore: null },
  ]);
  assert.deepEqual(rows[0], {
    domain: 'troubleshooting',
    officialPercent: 30,
    practicePercent: 67,
    attempts: 3,
    hours: 1.2,
    selfScore: 3,
  });
  assert.equal(rows[1]!.practicePercent, 0);
  assert.equal(rows[1]!.selfScore, null);
});
