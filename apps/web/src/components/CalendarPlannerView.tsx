import { useEffect, useMemo, useState, type FormEvent } from 'react';

import { getCalendarPlanner, updateCalendarPlanner } from '../lib/api.ts';
import {
  CALENDAR_STATUS_META,
  DAILY_MINUTES_MAX,
  DAILY_MINUTES_MIN,
  DAILY_MINUTES_PRESETS,
  MECE_BUCKET_ORDER,
  ON_TRACK_META,
  clampPercent,
  draftFromConfig,
  executeCalendarSave,
  filterCalendarExercises,
  formatCountdownDays,
  formatRequiredDailyMinutes,
  formatTotalMinutes,
  getMilestoneKind,
  getStatusBucketCount,
  type CalendarPlannerDraft,
  type CalendarStatusFilter,
} from '../lib/calendarPlanner.ts';
import type {
  CalendarExerciseStatus,
  CalendarPlannerReport,
  CoverageMode,
  OnTrackStatus,
} from '../lib/types.ts';

export interface CalendarPlannerViewProps {
  refreshToken?: number;
  startingLab?: number | null;
  busy?: boolean;
  onStartLab?: (exerciseNumber: number) => void;
  onProgressChanged?: () => void;
  /** Test seams for deterministic SSR / unit verification. */
  initialReport?: CalendarPlannerReport | null;
  initialError?: string | null;
  initialValidationError?: string | null;
  initialStatusFilter?: CalendarStatusFilter;
  initialDraft?: Partial<CalendarPlannerDraft>;
}

const DEFAULT_DRAFT: CalendarPlannerDraft = {
  exam1Date: '',
  killerShDate: '',
  coverageMode: 'selected_path',
  dailyMinutes: 60,
  includeWeekends: true,
  targetScore: 75,
};

function onTrackBadgeClasses(status: OnTrackStatus): string {
  switch (ON_TRACK_META[status].tone) {
    case 'green':
      return 'border-green/40 bg-green/12 text-green';
    case 'caution':
      return 'border-caution/40 bg-caution/12 text-caution';
    case 'critical':
      return 'border-critical/40 bg-critical/12 text-critical';
    default:
      return 'border-ink-line bg-ink text-inv-muted';
  }
}

function statusPillClasses(status: CalendarExerciseStatus, active = false): string {
  const tone = CALENDAR_STATUS_META[status].tone;
  if (active) {
    switch (tone) {
      case 'green':
        return 'border-green/50 bg-green/15 text-green';
      case 'accent':
        return 'border-accent/50 bg-accent/15 text-accent';
      case 'caution':
        return 'border-caution/50 bg-caution/15 text-caution';
      default:
        return 'border-inv-muted/50 bg-ink-3 text-inv';
    }
  }
  return 'border-ink-line bg-ink text-inv-muted hover:border-inv-muted/50 hover:text-inv';
}

function statusBadgeClasses(status: CalendarExerciseStatus): string {
  switch (CALENDAR_STATUS_META[status].tone) {
    case 'green':
      return 'border-green/35 bg-green/12 text-green';
    case 'accent':
      return 'border-accent/35 bg-accent/12 text-accent';
    case 'caution':
      return 'border-caution/35 bg-caution/12 text-caution';
    default:
      return 'border-ink-line bg-ink-3 text-inv-muted';
  }
}

function milestoneBadgeClasses(milestone: string | null): string {
  const kind = getMilestoneKind(milestone);
  if (kind === 'killer_sh') {
    return 'border-caution/45 bg-caution/15 text-caution';
  }
  if (kind === 'exam_1') {
    return 'border-green/45 bg-green/15 text-green';
  }
  return 'border-accent/45 bg-accent/15 text-accent';
}

export function CalendarPlannerView({
  refreshToken = 0,
  startingLab = null,
  busy = false,
  onStartLab,
  onProgressChanged,
  initialReport,
  initialError = null,
  initialValidationError = null,
  initialStatusFilter = 'all',
  initialDraft,
}: CalendarPlannerViewProps) {
  const hasInitialReport = initialReport !== undefined;
  const [report, setReport] = useState<CalendarPlannerReport | null>(initialReport ?? null);
  const [loading, setLoading] = useState(!hasInitialReport);
  const [loadError, setLoadError] = useState<string | null>(initialError);
  const [draft, setDraft] = useState<CalendarPlannerDraft>(() => ({
    ...(initialReport ? draftFromConfig(initialReport.config) : DEFAULT_DRAFT),
    ...initialDraft,
  }));
  const [saving, setSaving] = useState(false);
  const [switchingMode, setSwitchingMode] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(initialValidationError);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<CalendarStatusFilter>(initialStatusFilter);

  useEffect(() => {
    if (hasInitialReport) return;
    let active = true;
    setLoading(true);
    setLoadError(null);
    getCalendarPlanner()
      .then((next) => {
        if (!active) return;
        setReport(next);
        setDraft(draftFromConfig(next.config));
      })
      .catch((cause: unknown) => {
        if (active) {
          setLoadError(cause instanceof Error ? cause.message : 'Could not load calendar planner.');
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [hasInitialReport, refreshToken]);

  const filteredExercises = useMemo(
    () => (report ? filterCalendarExercises(report.exercises, statusFilter) : []),
    [report, statusFilter],
  );

  const totalBucketCount = useMemo(() => {
    if (!report) return 0;
    return (
      report.statusCounts.completed +
      report.statusCounts.inProgress +
      report.statusCounts.needToImprove +
      report.statusCounts.backlog
    );
  }, [report]);

  async function handleCoverageModeChange(nextMode: CoverageMode) {
    if (draft.coverageMode === nextMode && report?.config.coverageMode === nextMode) return;
    setDraft((prev) => ({ ...prev, coverageMode: nextMode }));
    setValidationError(null);
    setSavedNotice(null);
    setSwitchingMode(true);
    try {
      const preview = await getCalendarPlanner(nextMode);
      setReport(preview);
    } catch (cause: unknown) {
      setValidationError(
        cause instanceof Error ? cause.message : 'Could not switch coverage mode.',
      );
    } finally {
      setSwitchingMode(false);
    }
  }

  async function handleSavePlan(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setSaving(true);
    setSavedNotice(null);
    const outcome = await executeCalendarSave({
      currentReport: report,
      draft,
      saveFn: updateCalendarPlanner,
      onProgressChanged,
    });
    setSaving(false);
    setValidationError(outcome.validationError);
    if (outcome.saved && outcome.savedReport) {
      setReport(outcome.savedReport);
      setDraft(draftFromConfig(outcome.savedReport.config));
      setSavedNotice('Plan saved.');
    }
  }

  if (loading) {
    return (
      <p data-testid="calendar-loading" className="font-mono text-[12.5px] text-inv-muted">
        Loading calendar planner…
      </p>
    );
  }

  if (loadError || !report) {
    return (
      <div
        role="alert"
        data-testid="calendar-load-error"
        className="rounded-lg border border-critical/40 bg-critical/12 px-4 py-3 text-[13px] text-critical"
      >
        {loadError ?? 'No calendar planner data available.'}
      </div>
    );
  }

  const onTrackMeta = ON_TRACK_META[report.projection.onTrackStatus];
  const selectedPct = clampPercent(report.selectedPath.coveragePercent);
  const allPct = clampPercent(report.allCoverage.coveragePercent);

  return (
    <div className="space-y-5" data-testid="calendar-planner-view">
      {/* 1. Plan Controls */}
      <form
        onSubmit={(e) => void handleSavePlan(e)}
        aria-label="Exam calendar plan controls"
        data-testid="calendar-plan-controls"
        className="rounded-lg border border-ink-line bg-ink-2 p-4 sm:p-5"
        noValidate
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
              Plan Controls
            </h2>
            <p className="mt-0.5 text-[12px] text-inv-muted">
              Today: <span className="font-mono text-inv">{report.today}</span>
              {report.config.updatedAt ? (
                <span> · Saved</span>
              ) : (
                <span> · Configure exam dates & daily budget</span>
              )}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {savedNotice ? (
              <span
                role="status"
                data-testid="calendar-saved-notice"
                className="font-mono text-[11.5px] text-green"
              >
                {savedNotice}
              </span>
            ) : null}
            <button
              type="submit"
              disabled={saving}
              data-testid="calendar-save-plan"
              className="rounded-md bg-green px-3.5 py-1.5 text-[12.5px] font-semibold text-ink transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {saving ? 'Saving…' : 'Save Plan'}
            </button>
          </div>
        </div>

        <div className="mt-4 grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
          <label className="flex flex-col gap-1">
            <span className="text-[11.5px] font-medium text-inv-muted">Killer.sh Simulation Date</span>
            <input
              id="calendar-killersh-date"
              data-testid="calendar-killersh-date"
              type="date"
              value={draft.killerShDate}
              onChange={(e) => {
                setSavedNotice(null);
                setValidationError(null);
                setDraft((prev) => ({ ...prev, killerShDate: e.target.value }));
              }}
              className="h-9 rounded-md border border-ink-line bg-ink px-2.5 font-mono text-base sm:text-[12.5px] text-inv focus:border-green focus:outline-none"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-[11.5px] font-medium text-inv-muted">CKA Exam 1 Date</span>
            <input
              id="calendar-exam1-date"
              data-testid="calendar-exam1-date"
              type="date"
              value={draft.exam1Date}
              onChange={(e) => {
                setSavedNotice(null);
                setValidationError(null);
                setDraft((prev) => ({ ...prev, exam1Date: e.target.value }));
              }}
              className="h-9 rounded-md border border-ink-line bg-ink px-2.5 font-mono text-base sm:text-[12.5px] text-inv focus:border-green focus:outline-none"
            />
          </label>

          <div className="flex flex-col gap-1">
            <label htmlFor="calendar-daily-minutes" className="text-[11.5px] font-medium text-inv-muted">
              Daily Budget ({DAILY_MINUTES_MIN}–{DAILY_MINUTES_MAX} min)
            </label>
            <div className="flex items-center gap-1.5">
              <input
                id="calendar-daily-minutes"
                data-testid="calendar-daily-minutes"
                type="number"
                min={DAILY_MINUTES_MIN}
                max={DAILY_MINUTES_MAX}
                step={5}
                value={Number.isFinite(draft.dailyMinutes) ? draft.dailyMinutes : ''}
                onChange={(e) => {
                  setSavedNotice(null);
                  setValidationError(null);
                  const raw = e.target.value;
                  setDraft((prev) => ({
                    ...prev,
                    dailyMinutes: raw === '' ? Number.NaN : Number(raw),
                  }));
                }}
                className="h-9 w-24 rounded-md border border-ink-line bg-ink px-2.5 font-mono text-base sm:text-[12.5px] text-inv focus:border-green focus:outline-none"
              />
              <span className="font-mono text-[11.5px] text-inv-muted">min/day</span>
            </div>
            <div className="mt-0.5 flex flex-wrap gap-1">
              {DAILY_MINUTES_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => {
                    setSavedNotice(null);
                    setValidationError(null);
                    setDraft((prev) => ({ ...prev, dailyMinutes: preset }));
                  }}
                  className={`rounded border px-1.5 py-0.5 font-mono text-[10.5px] transition-colors ${
                    draft.dailyMinutes === preset
                      ? 'border-green/50 bg-green/15 text-green'
                      : 'border-ink-line bg-ink text-inv-muted hover:text-inv'
                  }`}
                >
                  {preset}m
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-col justify-between gap-2.5">
            <div className="flex flex-col gap-1">
              <span className="text-[11.5px] font-medium text-inv-muted">Coverage Mode</span>
              <div
                role="group"
                aria-label="Coverage mode"
                className="grid grid-cols-2 gap-1 rounded-md border border-ink-line bg-ink p-0.5"
              >
                <button
                  type="button"
                  aria-pressed={draft.coverageMode === 'selected_path'}
                  data-testid="coverage-mode-selected"
                  disabled={switchingMode}
                  onClick={() => void handleCoverageModeChange('selected_path')}
                  className={`rounded px-2 py-1 text-[11.5px] font-medium transition-colors ${
                    draft.coverageMode === 'selected_path'
                      ? 'bg-ink-3 text-inv'
                      : 'text-inv-muted hover:text-inv'
                  }`}
                >
                  Selected Path
                </button>
                <button
                  type="button"
                  aria-pressed={draft.coverageMode === 'all_exercises'}
                  data-testid="coverage-mode-all"
                  disabled={switchingMode}
                  onClick={() => void handleCoverageModeChange('all_exercises')}
                  className={`rounded px-2 py-1 text-[11.5px] font-medium transition-colors ${
                    draft.coverageMode === 'all_exercises'
                      ? 'bg-ink-3 text-inv'
                      : 'text-inv-muted hover:text-inv'
                  }`}
                >
                  All 34 Exercises
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 rounded-md border border-ink-line bg-ink px-2.5 py-1.5">
              <span className="text-[12px] text-inv">Include weekends</span>
              <button
                type="button"
                role="switch"
                aria-checked={draft.includeWeekends}
                aria-label="Include weekends"
                data-testid="calendar-include-weekends"
                onClick={() => {
                  setSavedNotice(null);
                  setValidationError(null);
                  setDraft((prev) => ({ ...prev, includeWeekends: !prev.includeWeekends }));
                }}
                className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                  draft.includeWeekends
                    ? 'border-green/50 bg-green/25'
                    : 'border-ink-line bg-ink-3'
                }`}
              >
                <span
                  aria-hidden
                  className={`inline-block h-3.5 w-3.5 rounded-full transition-transform ${
                    draft.includeWeekends
                      ? 'translate-x-4 bg-green'
                      : 'translate-x-0.5 bg-inv-muted'
                  }`}
                />
              </button>
            </div>
          </div>
        </div>

        {validationError ? (
          <div
            role="alert"
            data-testid="calendar-validation-error"
            className="mt-3 rounded-md border border-critical/40 bg-critical/12 px-3 py-2 text-[12.5px] text-critical"
          >
            {validationError}
          </div>
        ) : null}
      </form>

      {/* 2. KPI & Dual Coverage Strip */}
      <section aria-label="Exam pacing and dual coverage" data-testid="calendar-kpi-strip" className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-lg border border-ink-line bg-ink-2 p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="font-mono text-[10.5px] uppercase tracking-[0.14em] text-inv-muted">
                Pace Status
              </p>
              <span
                data-testid="calendar-on-track-badge"
                className={`rounded border px-2 py-0.5 font-mono text-[10.5px] font-semibold ${onTrackBadgeClasses(report.projection.onTrackStatus)}`}
              >
                {onTrackMeta.label}
              </span>
            </div>
            <p className="mt-2 font-mono text-[17px] font-medium text-inv" data-testid="calendar-projected-finish">
              {report.projection.projectedCompletionDate ?? 'No finish date'}
            </p>
            <p className="mt-0.5 text-[11.5px] text-inv-muted">
              {onTrackMeta.description}
            </p>
          </div>

          <div className="rounded-lg border border-ink-line bg-ink-2 p-4" data-testid="calendar-kpi-killersh">
            <p className="font-mono text-[10.5px] uppercase tracking-[0.14em] text-inv-muted">
              Killer.sh Simulation
            </p>
            <p className="mt-1.5 font-mono text-[20px] font-light text-inv">
              {formatCountdownDays(report.projection.daysUntilKillerSh)}
            </p>
            <p className="mt-0.5 font-mono text-[11.5px] text-inv-muted">
              {report.config.killerShDate ?? 'Not scheduled'} · Req{' '}
              <span className="text-inv">
                {formatRequiredDailyMinutes(report.projection.requiredDailyMinutesForKillerSh)}
              </span>
            </p>
          </div>

          <div className="rounded-lg border border-ink-line bg-ink-2 p-4" data-testid="calendar-kpi-exam1">
            <p className="font-mono text-[10.5px] uppercase tracking-[0.14em] text-inv-muted">
              CKA Exam 1
            </p>
            <p className="mt-1.5 font-mono text-[20px] font-light text-inv">
              {formatCountdownDays(report.projection.daysUntilExam1)}
            </p>
            <p className="mt-0.5 font-mono text-[11.5px] text-inv-muted">
              {report.config.exam1Date ?? 'Not scheduled'} · Req{' '}
              <span className="text-inv">
                {formatRequiredDailyMinutes(report.projection.requiredDailyMinutesForExam1)}
              </span>
            </p>
          </div>

          <div className="rounded-lg border border-ink-line bg-ink-2 p-4" data-testid="calendar-kpi-remaining">
            <p className="font-mono text-[10.5px] uppercase tracking-[0.14em] text-inv-muted">
              Remaining Effort
            </p>
            <p className="mt-1.5 font-mono text-[20px] font-light text-inv">
              {formatTotalMinutes(report.projection.totalRemainingMinutes)}
            </p>
            <p className="mt-0.5 font-mono text-[11.5px] text-inv-muted">
              Budget {report.config.dailyMinutes}m/day · {report.config.includeWeekends ? '7d/wk' : 'Mon–Fri'}
            </p>
          </div>
        </div>

        {/* Dual Coverage Bars */}
        <div className="grid gap-3 sm:grid-cols-2" data-testid="calendar-dual-coverage">
          <div
            data-testid="calendar-coverage-selected-path"
            className={`rounded-lg border bg-ink-2 p-4 ${
              draft.coverageMode === 'selected_path' ? 'border-green/45' : 'border-ink-line'
            }`}
          >
            <div className="flex items-baseline justify-between gap-2">
              <div className="min-w-0">
                <p className="font-mono text-[10.5px] uppercase tracking-[0.14em] text-inv-muted">
                  Selected Path Coverage
                </p>
                <p className="truncate text-[13px] font-medium text-inv">
                  {report.selectedPath.title}
                </p>
              </div>
              <span className="shrink-0 font-mono text-[12.5px] font-semibold text-inv">
                {report.selectedPath.completedCount}/{report.selectedPath.totalExercises} ({selectedPct}%)
              </span>
            </div>
            <div className="mt-2.5 h-2 w-full overflow-hidden rounded-full bg-ink">
              <div
                className="h-full rounded-full bg-green transition-all"
                style={{ width: `${selectedPct}%` }}
              />
            </div>
          </div>

          <div
            data-testid="calendar-coverage-all-exercises"
            className={`rounded-lg border bg-ink-2 p-4 ${
              draft.coverageMode === 'all_exercises' ? 'border-green/45' : 'border-ink-line'
            }`}
          >
            <div className="flex items-baseline justify-between gap-2">
              <div className="min-w-0">
                <p className="font-mono text-[10.5px] uppercase tracking-[0.14em] text-inv-muted">
                  All Exercises Coverage
                </p>
                <p className="truncate text-[13px] font-medium text-inv">
                  All {report.allCoverage.totalExercises} Exercises
                </p>
              </div>
              <span className="shrink-0 font-mono text-[12.5px] font-semibold text-inv">
                {report.allCoverage.completedCount}/{report.allCoverage.totalExercises} ({allPct}%)
              </span>
            </div>
            <div className="mt-2.5 h-2 w-full overflow-hidden rounded-full bg-ink">
              <div
                className="h-full rounded-full bg-accent transition-all"
                style={{ width: `${allPct}%` }}
              />
            </div>
          </div>
        </div>
      </section>

      {/* 3. 4-Bucket MECE Filter & Exercise List */}
      <section
        aria-label="Exercises by MECE status"
        data-testid="calendar-exercises-section"
        className="rounded-lg border border-ink-line bg-ink-2 p-4 sm:p-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
              Exercises · 4-Bucket MECE Status
            </h2>
            <p className="mt-0.5 text-[12px] text-inv-muted">
              Showing {filteredExercises.length} of {report.exercises.length} exercises
            </p>
          </div>

          <div
            role="group"
            aria-label="Filter exercises by status"
            className="flex flex-wrap items-center gap-1.5"
          >
            <button
              type="button"
              aria-pressed={statusFilter === 'all'}
              data-testid="mece-filter-all"
              onClick={() => setStatusFilter('all')}
              className={`rounded-md border px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                statusFilter === 'all'
                  ? 'border-inv-muted/60 bg-ink-3 text-inv'
                  : 'border-ink-line bg-ink text-inv-muted hover:text-inv'
              }`}
            >
              All ({totalBucketCount})
            </button>
            {MECE_BUCKET_ORDER.map((bucket) => {
              const count = getStatusBucketCount(report.statusCounts, bucket);
              const active = statusFilter === bucket;
              return (
                <button
                  key={bucket}
                  type="button"
                  aria-pressed={active}
                  data-testid={`mece-filter-${bucket}`}
                  onClick={() => setStatusFilter(bucket)}
                  className={`rounded-md border px-2.5 py-1 text-[11.5px] font-medium transition-colors ${statusPillClasses(bucket, active)}`}
                >
                  {CALENDAR_STATUS_META[bucket].label} ({count})
                </button>
              );
            })}
          </div>
        </div>

        {filteredExercises.length === 0 ? (
          <p data-testid="calendar-exercises-empty" className="mt-4 text-[13px] text-inv-muted">
            No exercises in this bucket.
          </p>
        ) : (
          <ul
            data-testid="calendar-exercises-list"
            className="mt-3 max-h-[26rem] divide-y divide-ink-line overflow-y-auto scroll-slim pr-1"
          >
            {filteredExercises.map((ex) => {
              const isStarting = startingLab === ex.number;
              return (
                <li
                  key={ex.number}
                  data-testid={`calendar-exercise-row-${ex.number}`}
                  className="flex flex-wrap items-center justify-between gap-3 py-2.5 first:pt-1 last:pb-0"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[11.5px] font-semibold text-inv-muted">
                        Lab {ex.number}
                      </span>
                      <span className="truncate text-[13px] font-medium text-inv">
                        {ex.title}
                      </span>
                      <span
                        className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium ${statusBadgeClasses(ex.status)}`}
                      >
                        {CALENDAR_STATUS_META[ex.status].shortLabel}
                      </span>
                      {ex.inSelectedPath ? (
                        <span className="rounded border border-ink-line bg-ink px-1.5 py-0.5 font-mono text-[10px] text-inv-muted">
                          Path
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11.5px] text-inv-muted">
                      <span>{ex.domainName}</span>
                      <span>{ex.difficulty}</span>
                      <span className="font-mono">{ex.estimatedMinutes}m</span>
                      {ex.latestScore !== null ? (
                        <span className="font-mono text-inv">Score: {ex.latestScore}%</span>
                      ) : null}
                      {ex.scheduledDate ? (
                        <span className="font-mono">Scheduled: {ex.scheduledDate}</span>
                      ) : null}
                    </div>
                  </div>
                  {onStartLab ? (
                    <button
                      type="button"
                      disabled={busy}
                      data-testid={`calendar-exercise-start-${ex.number}`}
                      onClick={() => onStartLab(ex.number)}
                      className="shrink-0 rounded-md border border-green/45 bg-green/12 px-2.5 py-1 text-[12px] font-medium text-green transition-colors hover:bg-green/20 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isStarting ? 'Starting…' : 'Start Lab'}
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* 4. Daily Projection Timeline */}
      <section
        aria-label="Daily projection timeline"
        data-testid="calendar-timeline-section"
        className="rounded-lg border border-ink-line bg-ink-2 p-4 sm:p-5"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
            Daily Projection Timeline
          </h2>
          <span className="font-mono text-[11px] text-inv-muted">
            {report.schedule.length} scheduled day{report.schedule.length === 1 ? '' : 's'}
          </span>
        </div>

        {report.schedule.length === 0 ? (
          <p className="mt-3 text-[13px] text-inv-muted">
            All remaining exercises are complete, or no study days are scheduled yet.
          </p>
        ) : (
          <ol className="mt-3 space-y-2.5" data-testid="calendar-timeline-list">
            {report.schedule.map((day) => {
              const fillPct =
                day.budgetMinutes > 0
                  ? clampPercent((day.allocatedMinutes / day.budgetMinutes) * 100)
                  : 0;
              const hasMilestone = Boolean(day.milestone && day.milestone.trim().length > 0);
              return (
                <li
                  key={day.date}
                  data-testid={`calendar-day-${day.date}`}
                  className={`rounded-md border p-3 ${
                    hasMilestone ? 'border-caution/40 bg-ink' : 'border-ink-line bg-ink/60'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13px] font-semibold text-inv">{day.label}</span>
                      <span className="font-mono text-[11.5px] text-inv-muted">{day.date}</span>
                      {hasMilestone ? (
                        <span
                          data-testid="calendar-milestone-badge"
                          className={`rounded border px-2 py-0.5 font-mono text-[10.5px] font-semibold ${milestoneBadgeClasses(day.milestone)}`}
                        >
                          {day.milestone}
                        </span>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[11.5px] text-inv-muted">
                        {day.allocatedMinutes} / {day.budgetMinutes} min
                      </span>
                      <div className="h-1.5 w-20 overflow-hidden rounded-full bg-ink-3" aria-hidden>
                        <div
                          className={`h-full rounded-full ${
                            day.allocatedMinutes > day.budgetMinutes ? 'bg-caution' : 'bg-green'
                          }`}
                          style={{ width: `${fillPct}%` }}
                        />
                      </div>
                    </div>
                  </div>

                  {day.exercises.length === 0 ? (
                    <p className="mt-2 text-[12px] text-inv-muted">
                      {hasMilestone ? 'Milestone day — focus on exam simulation & review.' : 'Rest / buffer day.'}
                    </p>
                  ) : (
                    <ul className="mt-2.5 space-y-1.5">
                      {day.exercises.map((ex) => {
                        const isStarting = startingLab === ex.number;
                        return (
                          <li
                            key={`${day.date}-${ex.number}`}
                            className="flex flex-wrap items-center justify-between gap-2 rounded border border-ink-line/80 bg-ink-2 px-2.5 py-1.5"
                          >
                            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                              <span className="font-mono text-[11px] font-semibold text-inv-muted">
                                Lab {ex.number}
                              </span>
                              <span className="truncate text-[12.5px] text-inv">{ex.title}</span>
                              <span
                                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${statusBadgeClasses(ex.status)}`}
                              >
                                {CALENDAR_STATUS_META[ex.status].shortLabel}
                              </span>
                              <span className="font-mono text-[11px] text-inv-muted">
                                {ex.estimatedMinutes}m
                              </span>
                            </div>
                            {onStartLab ? (
                              <button
                                type="button"
                                disabled={busy}
                                data-testid={`calendar-timeline-start-${day.date}-${ex.number}`}
                                onClick={() => onStartLab(ex.number)}
                                className="shrink-0 rounded border border-green/45 bg-green/12 px-2 py-0.5 text-[11.5px] font-medium text-green transition-colors hover:bg-green/20 disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                {isStarting ? 'Starting…' : 'Start Lab'}
                              </button>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </section>
    </div>
  );
}
