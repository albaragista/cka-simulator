/**
 * Calendar Planner Exam: persisted config model, strict validation,
 * Asia/Shanghai / CKA_PLANNER_TODAY date resolution, MECE exercise
 * classification, daily schedule projection (<= 365-day horizon), and
 * deterministic Smart Merge helpers.
 *
 * Persisted as JSON in `learner_state` under `study:exam_calendar`
 * (no SQLite schema migration required).
 */

import {
  layoutStudyPath,
  pickBestPath,
  type DomainId,
  type Exercise,
  type LearnerProfile,
} from '@cka/content';

import type { ContentBundle } from './content.ts';
import { shanghaiDayOf } from './knowledgeTime.ts';
import type { AttemptRow, SessionRow, Store } from './store.ts';

export const EXAM_CALENDAR_KEY = 'study:exam_calendar';
export const DEFAULT_COVERAGE_MODE: CoverageMode = 'selected_path';
export const DEFAULT_DAILY_MINUTES = 90;
export const MIN_DAILY_MINUTES = 15;
export const MAX_DAILY_MINUTES = 480;
export const DEFAULT_INCLUDE_WEEKENDS = true;
export const DEFAULT_TARGET_SCORE = 80;
export const MIN_TARGET_SCORE = 66;
export const MAX_TARGET_SCORE = 100;
export const PASSING_SCORE = 66;
export const MIN_PLANNER_DATE = '2024-01-01';
export const MAX_PLANNER_DATE = '2035-12-31';
export const MAX_HORIZON_DAYS = 365;
export const DEFAULT_EXERCISE_MINUTES = 25;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_UTC_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type CoverageMode = 'selected_path' | 'all_exercises';
export type CalendarExerciseStatus = 'completed' | 'in_progress' | 'need_to_improve' | 'backlog';
export type OnTrackStatus = 'on_track' | 'tight' | 'at_risk' | 'unscheduled';

export interface ExamCalendarConfig {
  exam1Date: string | null;       // YYYY-MM-DD
  killerShDate: string | null;    // YYYY-MM-DD (<= exam1Date when both set)
  coverageMode: CoverageMode;     // default: 'selected_path'
  dailyMinutes: number;           // integer 15..480, default: 90
  includeWeekends: boolean;       // default: true
  targetScore: number;            // integer 66..100, default: 80
  updatedAt: string | null;       // ISO-8601 UTC
}

export interface StudyProgressState {
  pathId: string | null;
  done: number[];
}

export interface SelectedPathCoverage {
  id: string;
  title: string;
  totalExercises: number;
  completedCount: number;
  coveragePercent: number;
}

export interface AllExercisesCoverage {
  totalExercises: number;
  completedCount: number;
  coveragePercent: number;
}

export interface CalendarStatusCounts {
  completed: number;
  inProgress: number;
  needToImprove: number;
  backlog: number;
}

export interface CalendarMilestoneMarker {
  kind: 'killer_sh' | 'exam_1';
  label: 'Killer.sh Simulation' | 'CKA Exam 1';
}

export interface CalendarScheduledExercise {
  number: number;
  id: string;
  title: string;
  domain: DomainId;
  domainName: string;
  status: CalendarExerciseStatus;
  estimatedMinutes: number;
  allocatedMinutes: number;
}

export interface CalendarScheduleDay {
  date: string;
  dayOfWeek: number; // 0 = Sun .. 6 = Sat
  isWeekend: boolean;
  isStudyDay: boolean;
  label: string | null; // 'Today' | 'Tomorrow' | null
  milestones: CalendarMilestoneMarker[];
  exercises: CalendarScheduledExercise[];
  totalMinutes: number;
}

export interface CalendarExerciseItem {
  number: number;
  id: string;
  title: string;
  domain: DomainId;
  domainName: string;
  estimatedMinutes: number;
  status: CalendarExerciseStatus;
  attempts: number;
  passedAttempts: number;
  bestScore: number | null;
  latestScore: number | null;
  scheduledDate: string | null;
  inSelectedPath: boolean;
}

export interface CalendarProjection {
  totalRemainingMinutes: number;
  projectedCompletionDate: string | null;
  daysUntilKillerSh: number | null;
  daysUntilExam1: number | null;
  studyDaysUntilKillerSh: number | null;
  studyDaysUntilExam1: number | null;
  requiredDailyMinutesForKillerSh: number | null;
  requiredDailyMinutesForExam1: number | null;
  onTrackStatus: OnTrackStatus;
  horizonCapped: boolean;
}

export interface CalendarPlannerReport {
  today: string;
  coverageMode: CoverageMode;
  config: ExamCalendarConfig;
  selectedPath: SelectedPathCoverage;
  allCoverage: AllExercisesCoverage;
  statusCounts: CalendarStatusCounts;
  exercises: CalendarExerciseItem[];
  schedule: CalendarScheduleDay[];
  projection: CalendarProjection;
}

export type ExamCalendarValidationCode =
  | 'INVALID_BODY'
  | 'INVALID_DATE'
  | 'INVALID_DATE_ORDER'
  | 'INVALID_COVERAGE_MODE'
  | 'INVALID_DAILY_MINUTES'
  | 'INVALID_INCLUDE_WEEKENDS'
  | 'INVALID_TARGET_SCORE';

export class ExamCalendarValidationError extends Error {
  readonly code: ExamCalendarValidationCode;
  readonly statusCode = 400;

  constructor(code: ExamCalendarValidationCode, message: string) {
    super(message);
    this.name = 'ExamCalendarValidationError';
    this.code = code;
  }
}

export function defaultExamCalendarConfig(): ExamCalendarConfig {
  return {
    exam1Date: null,
    killerShDate: null,
    coverageMode: DEFAULT_COVERAGE_MODE,
    dailyMinutes: DEFAULT_DAILY_MINUTES,
    includeWeekends: DEFAULT_INCLUDE_WEEKENDS,
    targetScore: DEFAULT_TARGET_SCORE,
    updatedAt: null,
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** True iff `v` is a real Gregorian calendar date formatted as `YYYY-MM-DD`. */
export function isRealCalendarDate(v: unknown): v is string {
  if (typeof v !== 'string' || !ISO_DATE_RE.test(v)) return false;
  const parts = v.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/** True iff the value is a real ISO-8601 timestamp explicitly expressed in UTC. */
export function isIsoUtcTimestamp(v: unknown): v is string {
  if (typeof v !== 'string' || !ISO_UTC_TIMESTAMP_RE.test(v)) return false;
  const epochMs = Date.parse(v);
  if (!Number.isFinite(epochMs)) return false;
  return new Date(epochMs).toISOString().slice(0, 19) === v.slice(0, 19);
}

/** True iff `v` is a valid calendar date within `2024-01-01..2035-12-31`. */
export function isValidPlannerDate(v: unknown): v is string {
  return isRealCalendarDate(v) && v >= MIN_PLANNER_DATE && v <= MAX_PLANNER_DATE;
}

export function isValidCoverageMode(v: unknown): v is CoverageMode {
  return v === 'selected_path' || v === 'all_exercises';
}

export function isValidDailyMinutes(v: unknown): v is number {
  return (
    typeof v === 'number' &&
    Number.isFinite(v) &&
    Number.isInteger(v) &&
    v >= MIN_DAILY_MINUTES &&
    v <= MAX_DAILY_MINUTES
  );
}

export function isValidIncludeWeekends(v: unknown): v is boolean {
  return typeof v === 'boolean';
}

export function isValidTargetScore(v: unknown): v is number {
  return (
    typeof v === 'number' &&
    Number.isFinite(v) &&
    Number.isInteger(v) &&
    v >= MIN_TARGET_SCORE &&
    v <= MAX_TARGET_SCORE
  );
}

/** Add `days` calendar days to a `YYYY-MM-DD` string in UTC (DST-safe). */
export function addDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

/** Signed calendar day delta `toIso - fromIso` in UTC. */
export function diffDays(fromIso: string, toIso: string): number {
  const [fy, fm, fd] = fromIso.split('-').map(Number) as [number, number, number];
  const [ty, tm, td] = toIso.split('-').map(Number) as [number, number, number];
  const fromMs = Date.UTC(fy, fm - 1, fd);
  const toMs = Date.UTC(ty, tm - 1, td);
  return Math.round((toMs - fromMs) / 86_400_000);
}

/** UTC day of week (`0 = Sunday .. 6 = Saturday`) for a `YYYY-MM-DD` date. */
export function dayOfWeekUtc(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function isWeekendDate(isoDate: string): boolean {
  const dow = dayOfWeekUtc(isoDate);
  return dow === 0 || dow === 6;
}

/**
 * Resolve planner "today":
 * - Honor `CKA_PLANNER_TODAY=YYYY-MM-DD` if it is a valid real calendar date.
 * - Otherwise derive current Asia/Shanghai calendar date (`UTC+8`).
 */
export function resolvePlannerToday(
  now: Date = new Date(),
  envToday: string | undefined = process.env.CKA_PLANNER_TODAY,
): string {
  if (typeof envToday === 'string') {
    const trimmed = envToday.trim();
    if (isRealCalendarDate(trimmed)) {
      return trimmed;
    }
  }
  return shanghaiDayOf(now);
}

/**
 * Strictly validate a complete `study:exam_calendar` payload (e.g. from Drive snapshot).
 * Throws an Error on any schema, prototype-key, date, order, enum, or bounds violation.
 */
export function validateExamCalendarConfig(raw: unknown): ExamCalendarConfig {
  if (!isPlainObject(raw)) {
    throw new Error('Invalid study:exam_calendar: must be a plain object');
  }
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (DANGEROUS_KEYS.has(key)) {
      throw new Error(`Disallowed key "${key}" in study:exam_calendar`);
    }
  }

  const exam1Date = raw.exam1Date;
  if (exam1Date !== null && !isValidPlannerDate(exam1Date)) {
    throw new Error(
      `Invalid study:exam_calendar "exam1Date": must be null or a valid YYYY-MM-DD date between ${MIN_PLANNER_DATE} and ${MAX_PLANNER_DATE}`,
    );
  }

  const killerShDate = raw.killerShDate;
  if (killerShDate !== null && !isValidPlannerDate(killerShDate)) {
    throw new Error(
      `Invalid study:exam_calendar "killerShDate": must be null or a valid YYYY-MM-DD date between ${MIN_PLANNER_DATE} and ${MAX_PLANNER_DATE}`,
    );
  }

  if (exam1Date !== null && killerShDate !== null && killerShDate > exam1Date) {
    throw new Error(
      'Invalid study:exam_calendar date order: killerShDate must be on or before exam1Date',
    );
  }

  if (!isValidCoverageMode(raw.coverageMode)) {
    throw new Error(
      'Invalid study:exam_calendar "coverageMode": must be "selected_path" or "all_exercises"',
    );
  }

  if (!isValidDailyMinutes(raw.dailyMinutes)) {
    throw new Error(
      `Invalid study:exam_calendar "dailyMinutes": must be an integer between ${MIN_DAILY_MINUTES} and ${MAX_DAILY_MINUTES}`,
    );
  }

  if (!isValidIncludeWeekends(raw.includeWeekends)) {
    throw new Error('Invalid study:exam_calendar "includeWeekends": must be a boolean');
  }

  if (!isValidTargetScore(raw.targetScore)) {
    throw new Error(
      `Invalid study:exam_calendar "targetScore": must be an integer between ${MIN_TARGET_SCORE} and ${MAX_TARGET_SCORE}`,
    );
  }

  const updatedAt = raw.updatedAt;
  if (
    updatedAt !== null &&
    !isIsoUtcTimestamp(updatedAt)
  ) {
    throw new Error(
      'Invalid study:exam_calendar "updatedAt": must be null or a valid ISO-8601 timestamp',
    );
  }

  return {
    exam1Date,
    killerShDate,
    coverageMode: raw.coverageMode,
    dailyMinutes: raw.dailyMinutes,
    includeWeekends: raw.includeWeekends,
    targetScore: raw.targetScore,
    updatedAt,
  };
}

/**
 * Validate and apply a partial or full `PUT /api/study/calendar-planner` body
 * onto the current config. Throws `ExamCalendarValidationError` (400) on invalid input.
 */
export function applyExamCalendarPatch(
  current: ExamCalendarConfig,
  rawBody: unknown,
  nowIso: string,
): ExamCalendarConfig {
  if (!isPlainObject(rawBody)) {
    throw new ExamCalendarValidationError(
      'INVALID_BODY',
      'Request body must be a JSON object.',
    );
  }
  for (const key of Object.getOwnPropertyNames(rawBody)) {
    if (DANGEROUS_KEYS.has(key)) {
      throw new ExamCalendarValidationError(
        'INVALID_BODY',
        `Disallowed property "${key}".`,
      );
    }
  }

  let exam1Date = current.exam1Date;
  if (Object.prototype.hasOwnProperty.call(rawBody, 'exam1Date') && rawBody.exam1Date !== undefined) {
    if (rawBody.exam1Date === null) {
      exam1Date = null;
    } else if (isValidPlannerDate(rawBody.exam1Date)) {
      exam1Date = rawBody.exam1Date;
    } else {
      throw new ExamCalendarValidationError(
        'INVALID_DATE',
        `exam1Date must be null or a valid YYYY-MM-DD date between ${MIN_PLANNER_DATE} and ${MAX_PLANNER_DATE}.`,
      );
    }
  }

  let killerShDate = current.killerShDate;
  if (Object.prototype.hasOwnProperty.call(rawBody, 'killerShDate') && rawBody.killerShDate !== undefined) {
    if (rawBody.killerShDate === null) {
      killerShDate = null;
    } else if (isValidPlannerDate(rawBody.killerShDate)) {
      killerShDate = rawBody.killerShDate;
    } else {
      throw new ExamCalendarValidationError(
        'INVALID_DATE',
        `killerShDate must be null or a valid YYYY-MM-DD date between ${MIN_PLANNER_DATE} and ${MAX_PLANNER_DATE}.`,
      );
    }
  }

  if (exam1Date !== null && killerShDate !== null && killerShDate > exam1Date) {
    throw new ExamCalendarValidationError(
      'INVALID_DATE_ORDER',
      'killerShDate must be on or before exam1Date.',
    );
  }

  let coverageMode = current.coverageMode;
  if (Object.prototype.hasOwnProperty.call(rawBody, 'coverageMode') && rawBody.coverageMode !== undefined) {
    if (!isValidCoverageMode(rawBody.coverageMode)) {
      throw new ExamCalendarValidationError(
        'INVALID_COVERAGE_MODE',
        'coverageMode must be "selected_path" or "all_exercises".',
      );
    }
    coverageMode = rawBody.coverageMode;
  }

  let dailyMinutes = current.dailyMinutes;
  if (Object.prototype.hasOwnProperty.call(rawBody, 'dailyMinutes') && rawBody.dailyMinutes !== undefined) {
    if (!isValidDailyMinutes(rawBody.dailyMinutes)) {
      throw new ExamCalendarValidationError(
        'INVALID_DAILY_MINUTES',
        `dailyMinutes must be an integer between ${MIN_DAILY_MINUTES} and ${MAX_DAILY_MINUTES}.`,
      );
    }
    dailyMinutes = rawBody.dailyMinutes;
  }

  let includeWeekends = current.includeWeekends;
  if (
    Object.prototype.hasOwnProperty.call(rawBody, 'includeWeekends') &&
    rawBody.includeWeekends !== undefined
  ) {
    if (!isValidIncludeWeekends(rawBody.includeWeekends)) {
      throw new ExamCalendarValidationError(
        'INVALID_INCLUDE_WEEKENDS',
        'includeWeekends must be a boolean.',
      );
    }
    includeWeekends = rawBody.includeWeekends;
  }

  let targetScore = current.targetScore;
  if (Object.prototype.hasOwnProperty.call(rawBody, 'targetScore') && rawBody.targetScore !== undefined) {
    if (!isValidTargetScore(rawBody.targetScore)) {
      throw new ExamCalendarValidationError(
        'INVALID_TARGET_SCORE',
        `targetScore must be an integer between ${MIN_TARGET_SCORE} and ${MAX_TARGET_SCORE}.`,
      );
    }
    targetScore = rawBody.targetScore;
  }

  return {
    exam1Date,
    killerShDate,
    coverageMode,
    dailyMinutes,
    includeWeekends,
    targetScore,
    updatedAt: nowIso,
  };
}

/** Safely normalize a persisted `study:exam_calendar` record, falling back to defaults if absent/corrupt. */
export function normalizeStoredExamCalendarConfig(raw: unknown): ExamCalendarConfig {
  if (raw === null || raw === undefined) return defaultExamCalendarConfig();
  try {
    return validateExamCalendarConfig(raw);
  } catch {
    return defaultExamCalendarConfig();
  }
}

export function readExamCalendarConfig(store?: Store): ExamCalendarConfig {
  if (!store) return defaultExamCalendarConfig();
  return normalizeStoredExamCalendarConfig(store.getLearnerState<unknown>(EXAM_CALENDAR_KEY));
}

function isStrictlyNewer(
  candidate: string | null | undefined,
  baseline: string | null | undefined,
): boolean {
  const cMs = candidate ? Date.parse(candidate) : Number.NaN;
  const bMs = baseline ? Date.parse(baseline) : Number.NaN;
  if (Number.isFinite(cMs) && Number.isFinite(bMs)) {
    return cMs > bMs;
  }
  if (Number.isFinite(cMs) && !Number.isFinite(bMs)) return true;
  return false;
}

/**
 * Deterministic Smart Merge for `study:exam_calendar`:
 * - Latest `updatedAt` wins (tie -> local wins).
 * - Falls back to `learner_state` row `updatedAt` when both payload `updatedAt` fields are null.
 */
export function mergeExamCalendarConfig(
  local: ExamCalendarConfig,
  remote: ExamCalendarConfig,
  localRowUpdatedAt?: string,
  remoteRowUpdatedAt?: string,
): { config: ExamCalendarConfig; winner: 'local' | 'remote' } {
  const remoteWins =
    local.updatedAt !== null || remote.updatedAt !== null
      ? isStrictlyNewer(remote.updatedAt, local.updatedAt)
      : isStrictlyNewer(remoteRowUpdatedAt, localRowUpdatedAt);

  return remoteWins
    ? { config: { ...remote }, winner: 'remote' }
    : { config: { ...local }, winner: 'local' };
}

// ---- Exercise status & duration estimation --------------------------------

function buildPriorityMinutesMap(content: ContentBundle): Map<number, number> {
  const map = new Map<number, number>();
  for (const bucket of content.strategyPlan.priorityBuckets) {
    for (const entry of bucket.entries) {
      if (
        typeof entry.minutes === 'number' &&
        Number.isFinite(entry.minutes) &&
        entry.minutes > 0 &&
        !map.has(entry.exercise)
      ) {
        map.set(entry.exercise, Math.round(entry.minutes));
      }
    }
  }
  return map;
}

export function estimateExerciseMinutes(
  exercise: Exercise,
  priorityMinutesMap?: Map<number, number>,
): number {
  if (
    typeof exercise.estimatedMinutes === 'number' &&
    Number.isFinite(exercise.estimatedMinutes) &&
    exercise.estimatedMinutes > 0
  ) {
    return Math.round(exercise.estimatedMinutes);
  }
  const fromPriority = priorityMinutesMap?.get(exercise.number);
  if (fromPriority !== undefined && fromPriority > 0) {
    return fromPriority;
  }
  if (exercise.difficulty === 'Hard') return 35;
  if (exercise.difficulty === 'Easy') return 15;
  return DEFAULT_EXERCISE_MINUTES;
}

export interface ExerciseAttemptStats {
  attempts: number;
  passedAttempts: number;
  bestScore: number | null;
  latestScore: number | null;
  latestPassed: 0 | 1 | null;
}

export function indexExerciseAttempts(attemptRows: AttemptRow[]): Map<number, ExerciseAttemptStats> {
  const sorted = [...attemptRows]
    .filter((a) => a.kind === 'exercise' && a.exerciseNumber != null)
    .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt) || b.id.localeCompare(a.id));

  const map = new Map<number, ExerciseAttemptStats>();
  for (const a of sorted) {
    const num = a.exerciseNumber!;
    const existing = map.get(num);
    const score = typeof a.score === 'number' && Number.isFinite(a.score) ? a.score : null;
    if (!existing) {
      map.set(num, {
        attempts: 1,
        passedAttempts: a.passed === 1 ? 1 : 0,
        bestScore: score,
        latestScore: score,
        latestPassed: a.passed,
      });
    } else {
      existing.attempts += 1;
      if (a.passed === 1) existing.passedAttempts += 1;
      if (score !== null && (existing.bestScore === null || score > existing.bestScore)) {
        existing.bestScore = score;
      }
    }
  }
  return map;
}

function indexStartedExerciseSessions(sessionRows: SessionRow[]): Set<number> {
  const started = new Set<number>();
  for (const s of sessionRows) {
    if (s.kind === 'exercise' && s.exerciseNumber != null) {
      started.add(s.exerciseNumber);
    }
  }
  return started;
}

/**
 * MECE classification of an exercise into exactly one of:
 * - `completed`: latest attempt passed (or score >= 66 when passed flag null),
 *   OR marked done in `study:progress.done` without a failing latest attempt.
 * - `need_to_improve`: has at least one graded attempt and did not pass.
 * - `in_progress`: has an exercise session (running/paused/preparing/etc.) without graded attempts.
 * - `backlog`: untouched.
 */
export function classifyExerciseStatus(
  stats: ExerciseAttemptStats | undefined,
  checkedDone: boolean,
  hasSession: boolean,
): CalendarExerciseStatus {
  const latestPassed =
    stats !== undefined &&
    (stats.latestPassed === 1 ||
      (stats.latestPassed === null && stats.latestScore !== null && stats.latestScore >= PASSING_SCORE));
  const latestFailed = stats !== undefined && !latestPassed;

  if (latestPassed || (checkedDone && !latestFailed)) {
    return 'completed';
  }
  if (stats && stats.attempts > 0) {
    return 'need_to_improve';
  }
  if (hasSession) {
    return 'in_progress';
  }
  return 'backlog';
}

/** Resolve the learner's active study path and its ordered deduplicated exercise numbers. */
export function resolveSelectedPath(
  content: ContentBundle,
  profile: LearnerProfile,
  progress: StudyProgressState,
): { id: string; title: string; exerciseNumbers: number[] } {
  const paths = content.strategyPlan.paths;
  const chosen =
    (progress.pathId ? paths.find((p) => p.id === progress.pathId) : undefined) ??
    pickBestPath(paths, profile).path ??
    paths[0];

  if (!chosen) {
    return {
      id: 'all',
      title: 'All Exercises',
      exerciseNumbers: content.exercises.map((e) => e.number).sort((a, b) => a - b),
    };
  }

  const laidOut = layoutStudyPath(content.strategyPlan, chosen, content.exercises, profile);
  const exerciseNumbers: number[] = [];
  for (const seg of laidOut.segments) {
    for (const n of seg.exercises) {
      if (content.byNumber.has(n) && !exerciseNumbers.includes(n)) {
        exerciseNumbers.push(n);
      }
    }
  }

  return {
    id: laidOut.pathId,
    title: laidOut.pathTitle,
    exerciseNumbers,
  };
}

/** Count study days available before `targetDate` (in `[today, targetDate)` when `targetDate > today`, or `1` if `targetDate === today` and today is a study day). */
function countStudyDaysUntil(
  today: string,
  targetDate: string,
  includeWeekends: boolean,
): number {
  const delta = diffDays(today, targetDate);
  if (delta < 0) return 0;
  if (delta === 0) {
    return includeWeekends || !isWeekendDate(today) ? 1 : 0;
  }
  let count = 0;
  for (let offset = 0; offset < delta; offset++) {
    const d = addDays(today, offset);
    if (includeWeekends || !isWeekendDate(d)) {
      count += 1;
    }
  }
  return count;
}

function requiredMinutesForDeadline(
  today: string,
  targetDate: string | null,
  totalRemainingMinutes: number,
  includeWeekends: boolean,
): { studyDays: number | null; requiredMinutes: number | null } {
  if (targetDate === null) {
    return { studyDays: null, requiredMinutes: null };
  }
  const studyDays = countStudyDaysUntil(today, targetDate, includeWeekends);
  if (totalRemainingMinutes <= 0) {
    return { studyDays, requiredMinutes: 0 };
  }
  if (studyDays <= 0) {
    return { studyDays, requiredMinutes: null };
  }
  return {
    studyDays,
    requiredMinutes: Math.ceil(totalRemainingMinutes / studyDays),
  };
}

function computeOnTrackStatus(params: {
  today: string;
  exam1Date: string | null;
  killerShDate: string | null;
  dailyMinutes: number;
  totalRemainingMinutes: number;
  projectedCompletionDate: string | null;
  requiredForExam1: number | null;
  requiredForKillerSh: number | null;
}): OnTrackStatus {
  const {
    today,
    exam1Date,
    killerShDate,
    dailyMinutes,
    totalRemainingMinutes,
    projectedCompletionDate,
    requiredForExam1,
    requiredForKillerSh,
  } = params;

  if (exam1Date === null && killerShDate === null) {
    return 'unscheduled';
  }
  if (totalRemainingMinutes <= 0) {
    return 'on_track';
  }
  if (projectedCompletionDate === null) {
    return 'at_risk';
  }

  const primaryDeadline = exam1Date ?? killerShDate!;
  if (primaryDeadline < today) {
    return 'at_risk';
  }
  if (projectedCompletionDate > primaryDeadline) {
    return 'at_risk';
  }

  const primaryReq = exam1Date !== null ? requiredForExam1 : requiredForKillerSh;
  if (primaryReq === null || primaryReq > dailyMinutes) {
    return 'at_risk';
  }

  // Finishes before Exam 1, but misses Killer.sh simulation milestone -> tight.
  if (killerShDate !== null && exam1Date !== null && projectedCompletionDate > killerShDate) {
    return 'tight';
  }

  // Within 15% of the daily time budget -> tight buffer.
  if (primaryReq > dailyMinutes * 0.85) {
    return 'tight';
  }

  return 'on_track';
}

export interface BuildCalendarPlannerInput {
  content: ContentBundle;
  config: ExamCalendarConfig;
  profile?: LearnerProfile;
  progress?: StudyProgressState;
  attempts?: AttemptRow[];
  sessions?: SessionRow[];
  coverageModeOverride?: CoverageMode;
  now?: Date;
  envToday?: string;
}

const STATUS_SCHEDULE_PRIORITY: Record<CalendarExerciseStatus, number> = {
  need_to_improve: 0,
  in_progress: 1,
  backlog: 2,
  completed: 3,
};

/**
 * Pure deterministic calculation of the Calendar Planner report.
 */
export function buildCalendarPlannerReport(input: BuildCalendarPlannerInput): CalendarPlannerReport {
  const today = resolvePlannerToday(input.now ?? new Date(), input.envToday);
  const tomorrow = addDays(today, 1);
  const config = input.config;
  const effectiveCoverageMode: CoverageMode = input.coverageModeOverride ?? config.coverageMode;
  const profile = input.profile ?? {};
  const progress: StudyProgressState = input.progress ?? { pathId: null, done: [] };
  const attempts = input.attempts ?? [];
  const sessions = input.sessions ?? [];

  const doneSet = new Set<number>(progress.done);
  const attemptStats = indexExerciseAttempts(attempts);
  const startedSessions = indexStartedExerciseSessions(sessions);
  const priorityMinutesMap = buildPriorityMinutesMap(input.content);

  // Classify every exercise once for both selectedPath & allCoverage metrics.
  const allExercisesSorted = [...input.content.exercises].sort((a, b) => a.number - b.number);
  const statusByNumber = new Map<number, CalendarExerciseStatus>();
  const minutesByNumber = new Map<number, number>();
  for (const ex of allExercisesSorted) {
    const status = classifyExerciseStatus(
      attemptStats.get(ex.number),
      doneSet.has(ex.number),
      startedSessions.has(ex.number),
    );
    statusByNumber.set(ex.number, status);
    minutesByNumber.set(ex.number, estimateExerciseMinutes(ex, priorityMinutesMap));
  }

  const resolvedPath = resolveSelectedPath(input.content, profile, progress);
  const selectedPathSet = new Set<number>(resolvedPath.exerciseNumbers);

  const selectedCompletedCount = resolvedPath.exerciseNumbers.filter(
    (n) => statusByNumber.get(n) === 'completed',
  ).length;
  const selectedPath: SelectedPathCoverage = {
    id: resolvedPath.id,
    title: resolvedPath.title,
    totalExercises: resolvedPath.exerciseNumbers.length,
    completedCount: selectedCompletedCount,
    coveragePercent:
      resolvedPath.exerciseNumbers.length > 0
        ? Math.round((selectedCompletedCount / resolvedPath.exerciseNumbers.length) * 100)
        : 0,
  };

  const allCompletedCount = allExercisesSorted.filter(
    (e) => statusByNumber.get(e.number) === 'completed',
  ).length;
  const allCoverage: AllExercisesCoverage = {
    totalExercises: allExercisesSorted.length,
    completedCount: allCompletedCount,
    coveragePercent:
      allExercisesSorted.length > 0
        ? Math.round((allCompletedCount / allExercisesSorted.length) * 100)
        : 0,
  };

  // Active exercise list for the selected coverage mode.
  const activeNumbers: number[] =
    effectiveCoverageMode === 'selected_path'
      ? resolvedPath.exerciseNumbers
      : [
          ...resolvedPath.exerciseNumbers,
          ...allExercisesSorted
            .map((e) => e.number)
            .filter((n) => !selectedPathSet.has(n)),
        ];

  const statusCounts: CalendarStatusCounts = {
    completed: 0,
    inProgress: 0,
    needToImprove: 0,
    backlog: 0,
  };

  const activeItems: CalendarExerciseItem[] = [];
  for (const num of activeNumbers) {
    const ex = input.content.byNumber.get(num);
    if (!ex) continue;
    const status = statusByNumber.get(num) ?? 'backlog';
    const estMin = minutesByNumber.get(num) ?? DEFAULT_EXERCISE_MINUTES;
    const stats = attemptStats.get(num);

    if (status === 'completed') statusCounts.completed += 1;
    else if (status === 'in_progress') statusCounts.inProgress += 1;
    else if (status === 'need_to_improve') statusCounts.needToImprove += 1;
    else statusCounts.backlog += 1;

    activeItems.push({
      number: ex.number,
      id: ex.id,
      title: ex.title,
      domain: ex.domain,
      domainName: ex.domainName,
      estimatedMinutes: estMin,
      status,
      attempts: stats?.attempts ?? 0,
      passedAttempts: stats?.passedAttempts ?? 0,
      bestScore: stats?.bestScore ?? null,
      latestScore: stats?.latestScore ?? null,
      scheduledDate: null,
      inSelectedPath: selectedPathSet.has(ex.number),
    });
  }

  // Order uncompleted exercises for scheduling: need_to_improve -> in_progress -> backlog,
  // preserving active curriculum order within each bucket.
  const queue = activeItems
    .map((item, idx) => ({ item, idx }))
    .filter(({ item }) => item.status !== 'completed')
    .sort(
      (a, b) =>
        STATUS_SCHEDULE_PRIORITY[a.item.status] - STATUS_SCHEDULE_PRIORITY[b.item.status] ||
        a.idx - b.idx,
    )
    .map(({ item }) => ({
      item,
      remainingMinutes: item.estimatedMinutes,
    }));

  const totalRemainingMinutes = queue.reduce((sum, entry) => sum + entry.remainingMinutes, 0);

  // Determine how far the schedule should extend (at least Today + Tomorrow, plus milestones, capped at 365 days).
  let minEndOffset = 1; // Always include Today (0) and Tomorrow (1)
  let horizonCapped = false;

  for (const milestoneDate of [config.killerShDate, config.exam1Date]) {
    if (milestoneDate !== null) {
      const delta = diffDays(today, milestoneDate);
      if (delta >= MAX_HORIZON_DAYS) {
        horizonCapped = true;
        minEndOffset = MAX_HORIZON_DAYS - 1;
      } else if (delta > minEndOffset) {
        minEndOffset = delta;
      }
    }
  }

  const schedule: CalendarScheduleDay[] = [];
  let queueIdx = 0;
  let lastScheduledDate: string | null = null;

  for (let offset = 0; offset < MAX_HORIZON_DAYS; offset++) {
    const hasMoreWork = queueIdx < queue.length;
    if (!hasMoreWork && offset > minEndOffset) {
      break;
    }

    const date = addDays(today, offset);
    const dow = dayOfWeekUtc(date);
    const isWeekend = dow === 0 || dow === 6;
    const isStudyDay = config.includeWeekends || !isWeekend;

    const label = date === today ? 'Today' : date === tomorrow ? 'Tomorrow' : null;
    const milestones: CalendarMilestoneMarker[] = [];
    if (config.killerShDate === date) {
      milestones.push({ kind: 'killer_sh', label: 'Killer.sh Simulation' });
    }
    if (config.exam1Date === date) {
      milestones.push({ kind: 'exam_1', label: 'CKA Exam 1' });
    }

    const dayExercises: CalendarScheduledExercise[] = [];
    let usedMinutes = 0;

    if (isStudyDay) {
      while (queueIdx < queue.length) {
        const current = queue[queueIdx]!;
        const remainingBudget = config.dailyMinutes - usedMinutes;
        if (remainingBudget <= 0) break;

        if (current.remainingMinutes <= remainingBudget) {
          dayExercises.push({
            number: current.item.number,
            id: current.item.id,
            title: current.item.title,
            domain: current.item.domain,
            domainName: current.item.domainName,
            status: current.item.status,
            estimatedMinutes: current.item.estimatedMinutes,
            allocatedMinutes: current.remainingMinutes,
          });
          usedMinutes += current.remainingMinutes;
          current.remainingMinutes = 0;
          current.item.scheduledDate = date;
          lastScheduledDate = date;
          queueIdx += 1;
        } else if (dayExercises.length === 0) {
          // Single exercise exceeds dailyMinutes budget: split across consecutive study days.
          dayExercises.push({
            number: current.item.number,
            id: current.item.id,
            title: current.item.title,
            domain: current.item.domain,
            domainName: current.item.domainName,
            status: current.item.status,
            estimatedMinutes: current.item.estimatedMinutes,
            allocatedMinutes: remainingBudget,
          });
          usedMinutes += remainingBudget;
          current.remainingMinutes -= remainingBudget;
          lastScheduledDate = date;
          break;
        } else {
          // Wait for the next fresh study day so standard exercises stay intact.
          break;
        }
      }
    }

    schedule.push({
      date,
      dayOfWeek: dow,
      isWeekend,
      isStudyDay,
      label,
      milestones,
      exercises: dayExercises,
      totalMinutes: usedMinutes,
    });
  }

  if (queueIdx < queue.length) {
    horizonCapped = true;
  }

  const projectedCompletionDate: string | null =
    totalRemainingMinutes === 0
      ? today
      : queueIdx < queue.length
        ? null
        : lastScheduledDate;

  const daysUntilKillerSh =
    config.killerShDate !== null ? diffDays(today, config.killerShDate) : null;
  const daysUntilExam1 =
    config.exam1Date !== null ? diffDays(today, config.exam1Date) : null;

  const killerReq = requiredMinutesForDeadline(
    today,
    config.killerShDate,
    totalRemainingMinutes,
    config.includeWeekends,
  );
  const exam1Req = requiredMinutesForDeadline(
    today,
    config.exam1Date,
    totalRemainingMinutes,
    config.includeWeekends,
  );

  const onTrackStatus = computeOnTrackStatus({
    today,
    exam1Date: config.exam1Date,
    killerShDate: config.killerShDate,
    dailyMinutes: config.dailyMinutes,
    totalRemainingMinutes,
    projectedCompletionDate,
    requiredForExam1: exam1Req.requiredMinutes,
    requiredForKillerSh: killerReq.requiredMinutes,
  });

  return {
    today,
    coverageMode: effectiveCoverageMode,
    config,
    selectedPath,
    allCoverage,
    statusCounts,
    exercises: activeItems,
    schedule,
    projection: {
      totalRemainingMinutes,
      projectedCompletionDate,
      daysUntilKillerSh,
      daysUntilExam1,
      studyDaysUntilKillerSh: killerReq.studyDays,
      studyDaysUntilExam1: exam1Req.studyDays,
      requiredDailyMinutesForKillerSh: killerReq.requiredMinutes,
      requiredDailyMinutesForExam1: exam1Req.requiredMinutes,
      onTrackStatus,
      horizonCapped,
    },
  };
}

/** Convenience helper reading all inputs from `Store` + `ContentBundle`. */
export function computeCalendarPlannerFromStore(
  content: ContentBundle,
  store?: Store,
  opts: {
    coverageModeOverride?: CoverageMode;
    now?: Date;
    envToday?: string;
  } = {},
): CalendarPlannerReport {
  const config = readExamCalendarConfig(store);
  const profile = store?.getLearnerState<LearnerProfile>('study:profile') ?? {};
  const progress = store?.getLearnerState<StudyProgressState>('study:progress') ?? {
    pathId: null,
    done: [],
  };
  const attempts = store ? store.getAttemptRows() : [];
  const sessions = store ? store.getUsageRows() : [];

  return buildCalendarPlannerReport({
    content,
    config,
    profile,
    progress,
    attempts,
    sessions,
    coverageModeOverride: opts.coverageModeOverride,
    now: opts.now,
    envToday: opts.envToday,
  });
}
