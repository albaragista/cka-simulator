/**
 * Pure analytics view-model helpers for InsightView (Task 5.5 & Task 8).
 * Keeps all chart scaling, rounding, and stat-tile derivations out of React
 * components so they can be unit-tested directly.
 */

import type {
  DomainId,
  InsightDomainBreakdown,
  InsightReport,
  InsightTrendPoint,
} from './types.ts';

export interface InsightHeadlineStats {
  /** Distinct labs with at least one graded attempt. */
  labsAttempted: number;
  /** Total graded exercise attempts across all labs. */
  totalAttempts: number;
  /** Overall share of graded lab attempts that passed (0-100), or null when 0 attempts. */
  passRatePercent: number | null;
  /** Average minutes per graded lab attempt, or null when 0 attempts. */
  avgDurationMinutes: number | null;
  /** Count of calendar days with at least one lab attempt. */
  activeDays: number;
}

export interface ScaledTrendPoint extends InsightTrendPoint {
  /** Height 0-100% on the shared `maxAttempted` baseline. */
  attemptedPercent: number;
  /** Height 0-100% on the same shared `maxAttempted` baseline. */
  passedPercent: number;
}

export interface DomainComparisonRow {
  domain: DomainId | null;
  /** 0-100 integer percent on the shared 0-100% scale. */
  officialPercent: number;
  /** 0-100 integer percent on the shared 0-100% scale. */
  practicePercent: number;
  attempts: number;
  hours: number;
  selfScore: number | null;
}

export function computeInsightStats(report: InsightReport): InsightHeadlineStats {
  const labsAttempted = report.labOrder.length;
  const totalAttempts = report.labOrder.reduce((sum, l) => sum + l.attempts, 0);
  const totalPassed = report.labOrder.reduce((sum, l) => sum + l.passed, 0);
  const totalHours = report.domainBreakdown.reduce((sum, d) => sum + d.hours, 0);

  const passRatePercent =
    totalAttempts > 0 ? Math.round((totalPassed / totalAttempts) * 100) : null;
  const avgDurationMinutes =
    totalAttempts > 0 ? Math.round((totalHours * 60) / totalAttempts) : null;

  return {
    labsAttempted,
    totalAttempts,
    passRatePercent,
    avgDurationMinutes,
    activeDays: report.trend.length,
  };
}

export function computeTrendScale(trend: InsightTrendPoint[]): {
  maxAttempted: number;
  points: ScaledTrendPoint[];
} {
  const maxAttempted = Math.max(1, ...trend.map((p) => p.labsAttempted));
  const points = trend.map((p) => ({
    ...p,
    attemptedPercent: Math.round((p.labsAttempted / maxAttempted) * 100),
    passedPercent: Math.round((p.labsPassed / maxAttempted) * 100),
  }));
  return { maxAttempted, points };
}

export function formatDomainComparison(rows: InsightDomainBreakdown[]): DomainComparisonRow[] {
  return rows.map((row) => ({
    domain: row.domain,
    officialPercent: Math.max(0, Math.min(100, Math.round(row.officialWeight * 100))),
    practicePercent: Math.max(0, Math.min(100, Math.round(row.practiceShare * 100))),
    attempts: row.attempts,
    hours: row.hours,
    selfScore: row.selfScore,
  }));
}
