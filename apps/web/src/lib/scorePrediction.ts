/**
 * Pure view-model and formatting helpers for ScorePredictionView.
 * Keeps target-score validation, gap interpretation, action ranking,
 * and weight/status normalization directly testable without DOM globals.
 */

import type {
  CalendarExerciseStatus,
  ScorePredictionAction,
  ScorePredictionConfidence,
  ScorePredictionExercise,
  ScorePredictionReport,
  ScorePredictionVerdict,
} from './types.ts';
import type { CalendarStatusFilter } from './calendarPlanner.ts';

export const PASSING_SCORE_DEFAULT = 66;
export const TARGET_SCORE_PRESETS = [66, 75, 80, 90] as const;

export const PASS_VERDICT_META: Record<
  ScorePredictionVerdict,
  { label: string; tone: 'green' | 'caution' | 'critical' }
> = {
  likely_pass: { label: 'Likely Pass', tone: 'green' },
  borderline: { label: 'Borderline', tone: 'caution' },
  at_risk: { label: 'At Risk', tone: 'critical' },
};

export const CONFIDENCE_META: Record<
  ScorePredictionConfidence,
  { label: string; tone: 'caution' | 'accent' | 'green' }
> = {
  low: { label: 'Low Confidence', tone: 'caution' },
  medium: { label: 'Medium Confidence', tone: 'accent' },
  high: { label: 'High Confidence', tone: 'green' },
};

export function clampTargetScore(value: number): number {
  if (!Number.isFinite(value)) return PASSING_SCORE_DEFAULT;
  return Math.max(66, Math.min(100, Math.round(value)));
}

export function isValidTargetScore(value: number): boolean {
  return Number.isInteger(value) && value >= 66 && value <= 100;
}

export function formatScorePercent(score: number | null): string {
  if (score === null || !Number.isFinite(score)) return '—';
  const rounded = Math.round(score * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
}

export function formatPointsValue(points: number): string {
  const rounded = Math.round(Math.abs(points) * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export function formatSignedDelta(delta: number): string {
  if (!Number.isFinite(delta) || Math.round(delta * 10) === 0) return '0 pts';
  const sign = delta > 0 ? '+' : '-';
  return `${sign}${formatPointsValue(delta)} pts`;
}

export function formatOfficialWeightPercent(weight: number): number {
  if (!Number.isFinite(weight) || weight <= 0) return 0;
  return weight <= 1 ? Math.round(weight * 100) : Math.round(weight);
}

export interface FormattedGap {
  text: string;
  tone: 'green' | 'caution' | 'critical';
  met: boolean;
}

/**
 * Formats `gapToPass` or `gapToTarget` clearly regardless of whether the backend
 * reports `threshold - score` (positive = points needed) or `score - threshold`
 * (negative = points below).
 */
export function formatScoreGap(options: {
  gap: number;
  currentScore: number;
  projectedScore: number;
  threshold: number;
  thresholdLabel: string;
}): FormattedGap {
  const { gap, currentScore, projectedScore, threshold, thresholdLabel } = options;
  const absGap = Math.abs(gap);

  if (Math.round(absGap * 10) === 0) {
    return {
      text: `On ${thresholdLabel} (0 pts)`,
      tone: 'green',
      met: true,
    };
  }

  const diffFromCurrent = Math.abs(threshold - currentScore);
  const diffFromProjected = Math.abs(threshold - projectedScore);

  let isAbove: boolean;
  if (Math.abs(absGap - diffFromCurrent) <= 1.1) {
    isAbove = currentScore >= threshold;
  } else if (Math.abs(absGap - diffFromProjected) <= 1.1) {
    isAbove = projectedScore >= threshold;
  } else {
    isAbove = currentScore >= threshold;
  }

  if (isAbove) {
    return {
      text: `+${formatPointsValue(absGap)} pts above ${thresholdLabel}`,
      tone: 'green',
      met: true,
    };
  }

  return {
    text: `${formatPointsValue(absGap)} pts below ${thresholdLabel}`,
    tone: absGap <= 6 ? 'caution' : 'critical',
    met: false,
  };
}

/**
 * Returns top actions strictly ordered by `estimatedGainPoints` descending,
 * preserving original order on ties.
 */
export function rankTopActions(
  actions: readonly ScorePredictionAction[],
): ScorePredictionAction[] {
  return actions
    .map((action, index) => ({ action, index }))
    .sort((a, b) => {
      const diff = b.action.estimatedGainPoints - a.action.estimatedGainPoints;
      return diff !== 0 ? diff : a.index - b.index;
    })
    .map((entry) => entry.action);
}

export function formatDomainStatus(status: string): {
  label: string;
  tone: 'green' | 'caution' | 'critical' | 'muted';
} {
  const normalized = status.trim().toLowerCase().replace(/[\s-]+/g, '_');
  switch (normalized) {
    case 'strong':
    case 'ready':
    case 'likely_pass':
    case 'on_track':
      return { label: toTitleLabel(status), tone: 'green' };
    case 'borderline':
    case 'developing':
    case 'tight':
    case 'needs_work':
    case 'need_to_improve':
      return { label: toTitleLabel(status), tone: 'caution' };
    case 'weak':
    case 'at_risk':
    case 'critical':
      return { label: toTitleLabel(status), tone: 'critical' };
    default:
      return { label: toTitleLabel(status || 'Unrated'), tone: 'muted' };
  }
}

function toTitleLabel(raw: string): string {
  return raw
    .trim()
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function filterPredictedExercises(
  exercises: readonly ScorePredictionExercise[],
  filter: CalendarStatusFilter,
): ScorePredictionExercise[] {
  if (filter === 'all') return [...exercises];
  return exercises.filter((ex) => ex.status === filter);
}

export function countPredictedExerciseStatuses(
  exercises: readonly ScorePredictionExercise[],
): Record<CalendarExerciseStatus, number> {
  const counts: Record<CalendarExerciseStatus, number> = {
    completed: 0,
    in_progress: 0,
    need_to_improve: 0,
    backlog: 0,
  };
  for (const ex of exercises) {
    counts[ex.status] = (counts[ex.status] ?? 0) + 1;
  }
  return counts;
}

export function clampScoreBar(score: number): number {
  if (!Number.isFinite(score)) return 0;
  return Math.max(0, Math.min(100, Math.round(score)));
}

export interface TargetScoreUpdateResult {
  report: ScorePredictionReport | null;
  error: string | null;
}

/**
 * Pure async helper for fetching a target-score forecast and optionally persisting
 * `targetScore` to the calendar plan.
 */
export async function previewTargetScore(options: {
  targetScore: number;
  fetchFn: (targetScore: number) => Promise<ScorePredictionReport>;
}): Promise<TargetScoreUpdateResult> {
  const clamped = clampTargetScore(options.targetScore);
  try {
    const report = await options.fetchFn(clamped);
    return { report, error: null };
  } catch (cause: unknown) {
    return {
      report: null,
      error: cause instanceof Error ? cause.message : 'Could not update score prediction.',
    };
  }
}
