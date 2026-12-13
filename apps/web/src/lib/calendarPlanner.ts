/**
 * Pure view-model, validation, and formatting helpers for CalendarPlannerView.
 * Keeps client validation, MECE filtering, error mapping, and state transitions
 * directly testable without browser globals.
 */

import { ApiRequestError } from './api.ts';
import type {
  CalendarExerciseStatus,
  CalendarPlannerExercise,
  CalendarPlannerReport,
  CoverageMode,
  ExamCalendarConfig,
  ExamCalendarConfigPatch,
  OnTrackStatus,
} from './types.ts';

export type CalendarStatusFilter = 'all' | CalendarExerciseStatus;

export interface CalendarPlannerDraft {
  exam1Date: string;
  killerShDate: string;
  coverageMode: CoverageMode;
  dailyMinutes: number;
  includeWeekends: boolean;
  targetScore: number;
}

export interface CalendarValidationError {
  code:
    | 'INVALID_DATE'
    | 'INVALID_DATE_ORDER'
    | 'INVALID_COVERAGE_MODE'
    | 'INVALID_DAILY_MINUTES'
    | 'INVALID_INCLUDE_WEEKENDS'
    | 'INVALID_TARGET_SCORE';
  message: string;
}

export const DAILY_MINUTES_MIN = 15;
export const DAILY_MINUTES_MAX = 480;
export const DAILY_MINUTES_PRESETS = [30, 60, 90, 120] as const;

export const TARGET_SCORE_MIN = 66;
export const TARGET_SCORE_MAX = 100;

export const ON_TRACK_META: Record<
  OnTrackStatus,
  { label: string; description: string; tone: 'green' | 'caution' | 'critical' | 'muted' }
> = {
  on_track: {
    label: 'On Track',
    description: 'Current daily budget finishes before your exam milestone.',
    tone: 'green',
  },
  tight: {
    label: 'Tight Pace',
    description: 'Finishes close to deadline — consider adding buffer minutes.',
    tone: 'caution',
  },
  at_risk: {
    label: 'At Risk',
    description: 'Projected finish exceeds your target date at the current daily budget.',
    tone: 'critical',
  },
  unscheduled: {
    label: 'Unscheduled',
    description: 'Set your Killer.sh or CKA Exam 1 date to track pacing.',
    tone: 'muted',
  },
};

export const CALENDAR_STATUS_META: Record<
  CalendarExerciseStatus,
  { label: string; shortLabel: string; tone: 'green' | 'accent' | 'caution' | 'muted' }
> = {
  completed: { label: 'Completed', shortLabel: 'Completed', tone: 'green' },
  in_progress: { label: 'In Progress', shortLabel: 'In Progress', tone: 'accent' },
  need_to_improve: { label: 'Need to Improve', shortLabel: 'Need to Improve', tone: 'caution' },
  backlog: { label: 'Backlog', shortLabel: 'Backlog', tone: 'muted' },
};

export const MECE_BUCKET_ORDER: readonly CalendarExerciseStatus[] = [
  'completed',
  'in_progress',
  'need_to_improve',
  'backlog',
] as const;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Returns true when `value` is a valid real calendar date in YYYY-MM-DD format. */
export function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  if (!y || !m || !d) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function draftFromConfig(config: ExamCalendarConfig): CalendarPlannerDraft {
  return {
    exam1Date: config.exam1Date ?? '',
    killerShDate: config.killerShDate ?? '',
    coverageMode: config.coverageMode,
    dailyMinutes: config.dailyMinutes,
    includeWeekends: config.includeWeekends,
    targetScore: config.targetScore,
  };
}

export function draftToConfigPatch(draft: CalendarPlannerDraft): ExamCalendarConfigPatch {
  const exam1 = draft.exam1Date.trim();
  const killerSh = draft.killerShDate.trim();
  return {
    exam1Date: exam1.length > 0 ? exam1 : null,
    killerShDate: killerSh.length > 0 ? killerSh : null,
    coverageMode: draft.coverageMode,
    dailyMinutes: draft.dailyMinutes,
    includeWeekends: draft.includeWeekends,
    targetScore: draft.targetScore,
  };
}

export function validateCalendarDraft(
  draft: CalendarPlannerDraft,
): CalendarValidationError | null {
  const exam1 = draft.exam1Date.trim();
  const killerSh = draft.killerShDate.trim();

  if (exam1.length > 0 && !isValidIsoDate(exam1)) {
    return {
      code: 'INVALID_DATE',
      message: 'Enter a valid CKA Exam 1 date in YYYY-MM-DD format.',
    };
  }
  if (killerSh.length > 0 && !isValidIsoDate(killerSh)) {
    return {
      code: 'INVALID_DATE',
      message: 'Enter a valid Killer.sh simulation date in YYYY-MM-DD format.',
    };
  }
  if (exam1.length > 0 && killerSh.length > 0 && killerSh > exam1) {
    return {
      code: 'INVALID_DATE_ORDER',
      message: 'Killer.sh simulation date must be on or before the CKA Exam 1 date.',
    };
  }
  if (draft.coverageMode !== 'selected_path' && draft.coverageMode !== 'all_exercises') {
    return {
      code: 'INVALID_COVERAGE_MODE',
      message: 'Choose either Selected Path or All 34 Exercises.',
    };
  }
  if (
    !Number.isInteger(draft.dailyMinutes) ||
    draft.dailyMinutes < DAILY_MINUTES_MIN ||
    draft.dailyMinutes > DAILY_MINUTES_MAX
  ) {
    return {
      code: 'INVALID_DAILY_MINUTES',
      message: `Daily study budget must be an integer between ${DAILY_MINUTES_MIN} and ${DAILY_MINUTES_MAX} minutes.`,
    };
  }
  if (typeof draft.includeWeekends !== 'boolean') {
    return {
      code: 'INVALID_INCLUDE_WEEKENDS',
      message: 'Include weekends must be enabled or disabled.',
    };
  }
  if (
    !Number.isInteger(draft.targetScore) ||
    draft.targetScore < TARGET_SCORE_MIN ||
    draft.targetScore > TARGET_SCORE_MAX
  ) {
    return {
      code: 'INVALID_TARGET_SCORE',
      message: `Target score must be between ${TARGET_SCORE_MIN}% and ${TARGET_SCORE_MAX}%.`,
    };
  }
  return null;
}

const ERROR_CODE_FALLBACK: Record<string, string> = {
  INVALID_DATE: 'Enter valid calendar dates in YYYY-MM-DD format.',
  INVALID_DATE_ORDER: 'Killer.sh simulation date must be on or before the CKA Exam 1 date.',
  INVALID_COVERAGE_MODE: 'Coverage mode must be Selected Path or All 34 Exercises.',
  INVALID_DAILY_MINUTES: 'Daily study budget must be between 15 and 480 minutes.',
  INVALID_INCLUDE_WEEKENDS: 'Include weekends must be true or false.',
  INVALID_TARGET_SCORE: 'Target score must be between 66% and 100%.',
  CSRF_FORBIDDEN: 'Request rejected by origin check (403 CSRF). Reload the page and try again.',
};

export function formatCalendarApiError(cause: unknown): string {
  if (cause instanceof ApiRequestError) {
    const code = cause.code;
    if (code && code in ERROR_CODE_FALLBACK) {
      if (cause.message && cause.message !== code) {
        return `${cause.message} (${code})`;
      }
      return `${ERROR_CODE_FALLBACK[code]} (${code})`;
    }
    return cause.message || `Request failed (${cause.status})`;
  }
  if (cause instanceof Error && cause.message) {
    return cause.message;
  }
  return 'Could not save calendar plan.';
}

export function getStatusBucketCount(
  statusCounts: CalendarPlannerReport['statusCounts'],
  status: CalendarExerciseStatus,
): number {
  switch (status) {
    case 'completed':
      return statusCounts.completed;
    case 'in_progress':
      return statusCounts.inProgress;
    case 'need_to_improve':
      return statusCounts.needToImprove;
    case 'backlog':
      return statusCounts.backlog;
  }
}

export function filterCalendarExercises(
  exercises: readonly CalendarPlannerExercise[],
  filter: CalendarStatusFilter,
): CalendarPlannerExercise[] {
  if (filter === 'all') return [...exercises];
  return exercises.filter((ex) => ex.status === filter);
}

export function formatCountdownDays(days: number | null): string {
  if (days === null) return 'Not set';
  if (days === 0) return 'Today';
  if (days === 1) return '1 day';
  if (days > 1) return `${days} days`;
  return `${Math.abs(days)}d ago`;
}

export function formatTotalMinutes(minutes: number): string {
  const safe = Math.max(0, Math.round(minutes));
  if (safe < 60) return `${safe}m`;
  const hours = Math.floor(safe / 60);
  const rem = safe % 60;
  return rem > 0 ? `${hours}h ${rem}m` : `${hours}h`;
}

export function formatRequiredDailyMinutes(minutes: number | null): string {
  if (minutes === null) return '—';
  return `${Math.round(minutes)}m/day`;
}

export function getMilestoneKind(
  milestone: string | null,
): 'killer_sh' | 'exam_1' | 'other' | null {
  if (!milestone || milestone.trim().length === 0) return null;
  const lower = milestone.toLowerCase();
  if (lower.includes('killer')) return 'killer_sh';
  if (lower.includes('exam')) return 'exam_1';
  return 'other';
}

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export interface CalendarSaveOutcome {
  savedReport: CalendarPlannerReport | null;
  validationError: string | null;
  saved: boolean;
}

/**
 * Pure state-transition helper for saving a calendar plan.
 * Preserves `currentReport` untouched whenever validation or the PUT request fails,
 * and triggers `onProgressChanged` strictly on `200 OK`.
 */
export async function executeCalendarSave(options: {
  currentReport: CalendarPlannerReport | null;
  draft: CalendarPlannerDraft;
  saveFn: (patch: ExamCalendarConfigPatch) => Promise<CalendarPlannerReport>;
  onProgressChanged?: () => void;
}): Promise<CalendarSaveOutcome> {
  const localError = validateCalendarDraft(options.draft);
  if (localError) {
    return {
      savedReport: options.currentReport,
      validationError: `${localError.message} (${localError.code})`,
      saved: false,
    };
  }
  try {
    const nextReport = await options.saveFn(draftToConfigPatch(options.draft));
    options.onProgressChanged?.();
    return {
      savedReport: nextReport,
      validationError: null,
      saved: true,
    };
  } catch (cause: unknown) {
    return {
      savedReport: options.currentReport,
      validationError: formatCalendarApiError(cause),
      saved: false,
    };
  }
}
