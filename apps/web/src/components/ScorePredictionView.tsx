import { useEffect, useMemo, useState } from 'react';

import { getScorePrediction, updateCalendarPlanner } from '../lib/api.ts';
import {
  CALENDAR_STATUS_META,
  MECE_BUCKET_ORDER,
  formatCalendarApiError,
  type CalendarStatusFilter,
} from '../lib/calendarPlanner.ts';
import {
  CONFIDENCE_META,
  PASS_VERDICT_META,
  TARGET_SCORE_PRESETS,
  clampScoreBar,
  clampTargetScore,
  countPredictedExerciseStatuses,
  filterPredictedExercises,
  formatDomainStatus,
  formatOfficialWeightPercent,
  formatPointsValue,
  formatScoreGap,
  formatScorePercent,
  formatSignedDelta,
  previewTargetScore,
  rankTopActions,
} from '../lib/scorePrediction.ts';
import type {
  CalendarExerciseStatus,
  ScorePredictionReport,
  ScorePredictionVerdict,
} from '../lib/types.ts';

export interface ScorePredictionViewProps {
  refreshToken?: number;
  startingLab?: number | null;
  creatingExamId?: string | null;
  busy?: boolean;
  onStartLab?: (exerciseNumber: number) => void;
  onStartMock?: (examId: string) => void;
  onProgressChanged?: () => void;
  /** Test seams for deterministic SSR / unit verification. */
  initialReport?: ScorePredictionReport | null;
  initialError?: string | null;
  initialTargetScore?: number;
  initialExerciseFilter?: CalendarStatusFilter;
}

function verdictBadgeClasses(verdict: ScorePredictionVerdict): string {
  switch (PASS_VERDICT_META[verdict].tone) {
    case 'green':
      return 'border-green/40 bg-green/12 text-green';
    case 'caution':
      return 'border-caution/40 bg-caution/12 text-caution';
    case 'critical':
      return 'border-critical/40 bg-critical/12 text-critical';
  }
}

function toneTextClasses(tone: 'green' | 'caution' | 'critical' | 'accent' | 'muted'): string {
  switch (tone) {
    case 'green':
      return 'text-green';
    case 'caution':
      return 'text-caution';
    case 'critical':
      return 'text-critical';
    case 'accent':
      return 'text-accent';
    default:
      return 'text-inv-muted';
  }
}

function toneBadgeClasses(tone: 'green' | 'caution' | 'critical' | 'accent' | 'muted'): string {
  switch (tone) {
    case 'green':
      return 'border-green/35 bg-green/12 text-green';
    case 'caution':
      return 'border-caution/35 bg-caution/12 text-caution';
    case 'critical':
      return 'border-critical/35 bg-critical/12 text-critical';
    case 'accent':
      return 'border-accent/35 bg-accent/12 text-accent';
    default:
      return 'border-ink-line bg-ink-3 text-inv-muted';
  }
}

function exerciseStatusClasses(status: CalendarExerciseStatus): string {
  return toneBadgeClasses(CALENDAR_STATUS_META[status].tone);
}

export function ScorePredictionView({
  refreshToken = 0,
  startingLab = null,
  creatingExamId = null,
  busy = false,
  onStartLab,
  onStartMock,
  onProgressChanged,
  initialReport,
  initialError = null,
  initialTargetScore,
  initialExerciseFilter = 'all',
}: ScorePredictionViewProps) {
  const hasInitialReport = initialReport !== undefined;
  const [report, setReport] = useState<ScorePredictionReport | null>(initialReport ?? null);
  const [loading, setLoading] = useState(!hasInitialReport);
  const [loadError, setLoadError] = useState<string | null>(initialError);
  const [targetInput, setTargetInput] = useState<number>(
    initialTargetScore ?? initialReport?.targetScore ?? 75,
  );
  const [updatingTarget, setUpdatingTarget] = useState(false);
  const [savingTarget, setSavingTarget] = useState(false);
  const [targetNotice, setTargetNotice] = useState<string | null>(null);
  const [targetError, setTargetError] = useState<string | null>(null);
  const [exerciseFilter, setExerciseFilter] =
    useState<CalendarStatusFilter>(initialExerciseFilter);

  useEffect(() => {
    if (hasInitialReport) return;
    let active = true;
    setLoading(true);
    setLoadError(null);
    getScorePrediction()
      .then((next) => {
        if (!active) return;
        setReport(next);
        setTargetInput(next.targetScore);
      })
      .catch((cause: unknown) => {
        if (active) {
          setLoadError(
            cause instanceof Error ? cause.message : 'Could not load score prediction.',
          );
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [hasInitialReport, refreshToken]);

  const rankedActions = useMemo(
    () => (report ? rankTopActions(report.topActions) : []),
    [report],
  );

  const exerciseCounts = useMemo(
    () => (report ? countPredictedExerciseStatuses(report.exercises) : null),
    [report],
  );

  const filteredExercises = useMemo(
    () => (report ? filterPredictedExercises(report.exercises, exerciseFilter) : []),
    [report, exerciseFilter],
  );

  async function applyTargetScore(rawTarget: number) {
    const clamped = clampTargetScore(rawTarget);
    setTargetInput(clamped);
    setTargetError(null);
    setTargetNotice(null);
    setUpdatingTarget(true);
    const result = await previewTargetScore({
      targetScore: clamped,
      fetchFn: getScorePrediction,
    });
    setUpdatingTarget(false);
    if (result.error) {
      setTargetError(result.error);
      return;
    }
    if (result.report) {
      setReport(result.report);
      setTargetInput(result.report.targetScore);
    }
  }

  async function saveTargetScoreGoal() {
    const clamped = clampTargetScore(targetInput);
    setSavingTarget(true);
    setTargetError(null);
    setTargetNotice(null);
    try {
      await updateCalendarPlanner({ targetScore: clamped });
      onProgressChanged?.();
      const refreshed = await getScorePrediction(clamped);
      setReport(refreshed);
      setTargetInput(refreshed.targetScore);
      setTargetNotice(`Goal ${clamped}% saved.`);
    } catch (cause: unknown) {
      setTargetError(formatCalendarApiError(cause));
    } finally {
      setSavingTarget(false);
    }
  }

  if (loading) {
    return (
      <p data-testid="prediction-loading" className="font-mono text-[12.5px] text-inv-muted">
        Loading score prediction…
      </p>
    );
  }

  if (loadError || !report) {
    return (
      <div
        role="alert"
        data-testid="prediction-load-error"
        className="rounded-lg border border-critical/40 bg-critical/12 px-4 py-3 text-[13px] text-critical"
      >
        {loadError ?? 'No score prediction data available.'}
      </div>
    );
  }

  const confidenceMeta = CONFIDENCE_META[report.confidence];
  const verdictMeta = PASS_VERDICT_META[report.overall.passVerdict];
  const passGap = formatScoreGap({
    gap: report.overall.gapToPass,
    currentScore: report.overall.currentExamScore,
    projectedScore: report.overall.projectedExamScore,
    threshold: report.passingScore,
    thresholdLabel: `${report.passingScore}% pass`,
  });
  const targetGap = formatScoreGap({
    gap: report.overall.gapToTarget,
    currentScore: report.overall.currentExamScore,
    projectedScore: report.overall.projectedExamScore,
    threshold: report.targetScore,
    thresholdLabel: `${report.targetScore}% target`,
  });

  const currentBarPct = clampScoreBar(report.overall.currentExamScore);
  const projectedBarPct = clampScoreBar(report.overall.projectedExamScore);
  const passLinePct = clampScoreBar(report.passingScore);
  const targetLinePct = clampScoreBar(report.targetScore);
  const projectedGain = report.overall.projectedExamScore - report.overall.currentExamScore;

  return (
    <div className="space-y-5" data-testid="score-prediction-view">
      {/* Low-confidence transparent banner */}
      {report.confidence === 'low' ? (
        <div
          role="status"
          data-testid="prediction-low-confidence-banner"
          className="rounded-lg border border-caution/45 bg-caution/12 px-4 py-3"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded border border-caution/45 bg-caution/15 px-2 py-0.5 font-mono text-[10.5px] font-semibold uppercase tracking-wide text-caution">
              {confidenceMeta.label}
            </span>
            <span className="text-[13px] font-medium text-inv">
              Early estimate — grade more labs and mock exams to narrow the range.
            </span>
          </div>
          {report.confidenceNote ? (
            <p className="mt-1 text-[12.5px] text-inv-muted">{report.confidenceNote}</p>
          ) : null}
        </div>
      ) : null}

      {/* 1. Overview & Target Goal */}
      <section
        aria-label="Score prediction overview and target goal"
        data-testid="prediction-overview"
        className="rounded-lg border border-ink-line bg-ink-2 p-4 sm:p-5"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
                CKA Score Forecast
              </h2>
              <span
                data-testid="prediction-pass-verdict"
                className={`rounded border px-2 py-0.5 font-mono text-[10.5px] font-semibold ${verdictBadgeClasses(report.overall.passVerdict)}`}
              >
                {verdictMeta.label}
              </span>
              <span
                data-testid="prediction-confidence-badge"
                className={`rounded border px-2 py-0.5 font-mono text-[10.5px] font-medium ${toneBadgeClasses(confidenceMeta.tone)}`}
              >
                {confidenceMeta.label}
              </span>
            </div>
            {report.confidence !== 'low' && report.confidenceNote ? (
              <p className="mt-1 text-[12px] text-inv-muted">{report.confidenceNote}</p>
            ) : null}
          </div>

          {/* Target Goal Score Control (66..100) */}
          <div
            data-testid="prediction-target-controls"
            className="flex flex-wrap items-center gap-2 rounded-md border border-ink-line bg-ink px-3 py-2"
          >
            <label
              htmlFor="prediction-target-score"
              className="font-mono text-[11px] uppercase tracking-[0.1em] text-inv-muted"
            >
              Target Goal
            </label>
            <input
              id="prediction-target-score"
              data-testid="prediction-target-input"
              type="number"
              min={66}
              max={100}
              value={targetInput}
              onChange={(e) => {
                const parsed = Number(e.target.value);
                if (Number.isFinite(parsed)) setTargetInput(parsed);
              }}
              className="h-7 w-16 rounded border border-ink-line bg-ink-2 px-2 font-mono text-base sm:text-[12px] text-inv focus:border-green focus:outline-none"
            />
            <span className="font-mono text-[11.5px] text-inv-muted">%</span>
            <div className="flex items-center gap-1">
              {TARGET_SCORE_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  disabled={updatingTarget || savingTarget}
                  data-testid={`prediction-target-preset-${preset}`}
                  onClick={() => void applyTargetScore(preset)}
                  className={`rounded border px-1.5 py-0.5 font-mono text-[10.5px] transition-colors ${
                    report.targetScore === preset
                      ? 'border-green/50 bg-green/15 text-green'
                      : 'border-ink-line bg-ink-2 text-inv-muted hover:text-inv'
                  }`}
                >
                  {preset}%
                </button>
              ))}
            </div>
            <button
              type="button"
              disabled={updatingTarget || savingTarget}
              data-testid="prediction-target-apply"
              onClick={() => void applyTargetScore(targetInput)}
              className="rounded border border-ink-line bg-ink-3 px-2 py-1 text-[11.5px] font-medium text-inv transition-colors hover:bg-surface-hover disabled:opacity-50"
            >
              {updatingTarget ? 'Updating…' : 'Preview'}
            </button>
            <button
              type="button"
              disabled={updatingTarget || savingTarget}
              data-testid="prediction-target-save"
              onClick={() => void saveTargetScoreGoal()}
              className="rounded bg-green px-2.5 py-1 text-[11.5px] font-semibold text-ink transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {savingTarget ? 'Saving…' : 'Save Goal'}
            </button>
          </div>
        </div>

        {targetNotice ? (
          <p role="status" data-testid="prediction-target-notice" className="mt-2 font-mono text-[11.5px] text-green">
            {targetNotice}
          </p>
        ) : null}
        {targetError ? (
          <p role="alert" data-testid="prediction-target-error" className="mt-2 text-[12px] text-critical">
            {targetError}
          </p>
        ) : null}

        {/* Headline KPI tiles */}
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-md border border-ink-line bg-ink/70 p-3.5" data-testid="prediction-kpi-current">
            <p className="font-mono text-[10.5px] uppercase tracking-[0.12em] text-inv-muted">
              Current Exam Score
            </p>
            <p className="mt-1 font-mono text-[24px] font-light text-inv">
              {formatScorePercent(report.overall.currentExamScore)}
            </p>
            <p className="mt-0.5 text-[11.5px] text-inv-muted">
              Pass line: <span className="font-mono text-inv">{report.passingScore}%</span>
            </p>
          </div>

          <div className="rounded-md border border-ink-line bg-ink/70 p-3.5" data-testid="prediction-kpi-projected">
            <p className="font-mono text-[10.5px] uppercase tracking-[0.12em] text-inv-muted">
              Projected Exam Score
            </p>
            <p className="mt-1 font-mono text-[24px] font-light text-inv">
              {formatScorePercent(report.overall.projectedExamScore)}
            </p>
            <p className={`mt-0.5 font-mono text-[11.5px] ${projectedGain >= 0 ? 'text-green' : 'text-critical'}`}>
              {formatSignedDelta(projectedGain)} from today
            </p>
          </div>

          <div className="rounded-md border border-ink-line bg-ink/70 p-3.5" data-testid="prediction-kpi-gaps">
            <p className="font-mono text-[10.5px] uppercase tracking-[0.12em] text-inv-muted">
              Pass & Target Gaps
            </p>
            <p data-testid="prediction-gap-pass" className={`mt-1.5 font-mono text-[12.5px] font-medium ${toneTextClasses(passGap.tone)}`}>
              {passGap.text}
            </p>
            <p data-testid="prediction-gap-target" className={`mt-1 font-mono text-[12px] ${toneTextClasses(targetGap.tone)}`}>
              {targetGap.text}
            </p>
          </div>

          <div className="rounded-md border border-ink-line bg-ink/70 p-3.5" data-testid="prediction-kpi-exercises">
            <p className="font-mono text-[10.5px] uppercase tracking-[0.12em] text-inv-muted">
              Exercise Average
            </p>
            <p className="mt-1 font-mono text-[20px] font-light text-inv">
              {formatScorePercent(report.overall.currentExerciseAvg)}{' '}
              <span className="text-[13px] text-inv-muted">→</span>{' '}
              <span className="text-green">{formatScorePercent(report.overall.projectedExerciseAvg)}</span>
            </p>
            <p className="mt-0.5 text-[11.5px] text-inv-muted">
              Current vs. projected lab average
            </p>
          </div>
        </div>

        {/* Scale bar with pass line (66%) and target goal markers */}
        <div className="mt-4">
          <div className="flex items-center justify-between font-mono text-[10.5px] text-inv-muted">
            <span>0%</span>
            <span>Pass {report.passingScore}% · Target {report.targetScore}%</span>
            <span>100%</span>
          </div>
          <div className="relative mt-1.5 h-3 w-full overflow-hidden rounded-full bg-ink">
            <div
              className="absolute inset-y-0 left-0 rounded-full bg-green/30"
              style={{ width: `${projectedBarPct}%` }}
            />
            <div
              className="absolute inset-y-0 left-0 rounded-full bg-green"
              style={{ width: `${currentBarPct}%` }}
            />
            <div
              aria-hidden
              title={`Pass line ${report.passingScore}%`}
              className="absolute inset-y-0 w-0.5 bg-caution"
              style={{ left: `${passLinePct}%` }}
            />
            <div
              aria-hidden
              title={`Target goal ${report.targetScore}%`}
              className="absolute inset-y-0 w-0.5 bg-accent"
              style={{ left: `${targetLinePct}%` }}
            />
          </div>
        </div>
      </section>

      {/* 2. Milestone Trajectory */}
      <section
        aria-label="Milestone score trajectory"
        data-testid="prediction-milestones"
        className="rounded-lg border border-ink-line bg-ink-2 p-4 sm:p-5"
      >
        <h2 className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
          Milestone Trajectory
        </h2>
        {report.milestones.length === 0 ? (
          <p className="mt-2 text-[13px] text-inv-muted">No milestone projections yet.</p>
        ) : (
          <ol className="mt-3 grid gap-3 sm:grid-cols-3">
            {report.milestones.map((m, idx) => {
              const barPct = clampScoreBar(m.predictedScore);
              const passes = m.predictedScore >= report.passingScore;
              return (
                <li
                  key={`${m.label}-${idx}`}
                  data-testid={`prediction-milestone-${idx}`}
                  className="rounded-md border border-ink-line bg-ink/70 p-3.5"
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="truncate text-[13px] font-semibold text-inv">{m.label}</span>
                    <span className="shrink-0 font-mono text-[11px] text-inv-muted">
                      {m.date ?? 'Unscheduled'}
                    </span>
                  </div>
                  <div className="mt-2 flex items-baseline justify-between gap-2">
                    <span className="font-mono text-[22px] font-light text-inv">
                      {formatScorePercent(m.predictedScore)}
                    </span>
                    <span
                      className={`font-mono text-[11.5px] font-medium ${
                        m.deltaFromToday > 0
                          ? 'text-green'
                          : m.deltaFromToday < 0
                            ? 'text-critical'
                            : 'text-inv-muted'
                      }`}
                    >
                      {idx === 0 && m.deltaFromToday === 0
                        ? 'Baseline'
                        : formatSignedDelta(m.deltaFromToday)}
                    </span>
                  </div>
                  <div className="relative mt-2 h-1.5 w-full overflow-hidden rounded-full bg-ink-3">
                    <div
                      className={`h-full rounded-full ${passes ? 'bg-green' : 'bg-caution'}`}
                      style={{ width: `${barPct}%` }}
                    />
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </section>

      {/* 3. Top High-Impact Actions */}
      <section
        aria-label="Top high-impact actions"
        data-testid="prediction-top-actions"
        className="rounded-lg border border-ink-line bg-ink-2 p-4 sm:p-5"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
            Top High-Impact Actions
          </h2>
          <span className="font-mono text-[11px] text-inv-muted">
            Ranked by estimated score gain
          </span>
        </div>

        {rankedActions.length === 0 ? (
          <p className="mt-3 text-[13px] text-inv-muted">
            No recommended actions yet — run a lab or mock exam to generate targeted gains.
          </p>
        ) : (
          <ol className="mt-3 divide-y divide-ink-line">
            {rankedActions.map((action, idx) => {
              const isLab = action.kind === 'exercise' && action.exerciseNumber !== undefined;
              const isMock = action.kind === 'mock' && action.examId !== undefined;
              const actionBusy =
                busy ||
                (isLab && startingLab === action.exerciseNumber) ||
                (isMock && creatingExamId === action.examId);
              return (
                <li
                  key={action.id}
                  data-testid={`prediction-action-row-${idx}`}
                  className="flex flex-wrap items-center justify-between gap-3 py-2.5 first:pt-1 last:pb-0"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[11px] font-semibold text-inv-muted">
                        #{idx + 1}
                      </span>
                      <span
                        className={`rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase ${
                          action.kind === 'mock'
                            ? 'border-accent/40 bg-accent/12 text-accent'
                            : 'border-ink-line bg-ink text-inv-muted'
                        }`}
                      >
                        {action.kind === 'mock' ? 'Mock' : `Lab ${action.exerciseNumber ?? ''}`.trim()}
                      </span>
                      <span className="truncate text-[13px] font-medium text-inv">
                        {action.title}
                      </span>
                      <span className="rounded border border-green/40 bg-green/12 px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-green">
                        +{formatPointsValue(action.estimatedGainPoints)} pts
                      </span>
                    </div>
                    <p className="mt-0.5 text-[12px] text-inv-muted">
                      <span className="text-inv/80">{action.domain}</span> · {action.reason}
                    </p>
                  </div>

                  {isLab && onStartLab ? (
                    <button
                      type="button"
                      disabled={actionBusy}
                      data-testid={`prediction-action-start-${action.id}`}
                      onClick={() => onStartLab(action.exerciseNumber!)}
                      className="shrink-0 rounded-md border border-green/45 bg-green/12 px-2.5 py-1 text-[12px] font-medium text-green transition-colors hover:bg-green/20 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {startingLab === action.exerciseNumber ? 'Starting…' : 'Start Lab'}
                    </button>
                  ) : isMock && onStartMock ? (
                    <button
                      type="button"
                      disabled={actionBusy}
                      data-testid={`prediction-action-start-${action.id}`}
                      onClick={() => onStartMock(action.examId!)}
                      className="shrink-0 rounded-md border border-accent/45 bg-accent/12 px-2.5 py-1 text-[12px] font-medium text-accent transition-colors hover:bg-accent/20 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {creatingExamId === action.examId ? 'Starting…' : 'Start Mock'}
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ol>
        )}
      </section>

      {/* 4. Weighted 5-Domain Breakdown */}
      <section
        aria-label="Weighted domain score breakdown"
        data-testid="prediction-domains"
        className="rounded-lg border border-ink-line bg-ink-2 p-4 sm:p-5"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
            Weighted 5-Domain Breakdown
          </h2>
          <span className="font-mono text-[11px] text-inv-muted">
            Official CKA weights · Current vs. projected
          </span>
        </div>

        <ul className="mt-3 space-y-3">
          {report.domains.map((dom) => {
            const weightPct = formatOfficialWeightPercent(dom.officialWeight);
            const domStatus = formatDomainStatus(dom.status);
            const curPct = clampScoreBar(dom.currentScore);
            const projPct = clampScoreBar(dom.projectedScore);
            return (
              <li
                key={dom.domain}
                data-testid={`prediction-domain-${dom.domain}`}
                className="rounded-md border border-ink-line bg-ink/60 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="truncate text-[13px] font-medium text-inv">
                      {dom.domainName}
                    </span>
                    <span className="rounded border border-ink-line bg-ink-2 px-1.5 py-0.5 font-mono text-[10.5px] text-inv-muted">
                      {weightPct}% weight
                    </span>
                    <span
                      className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium ${toneBadgeClasses(domStatus.tone)}`}
                    >
                      {domStatus.label}
                    </span>
                  </div>
                  <div className="font-mono text-[12px] text-inv">
                    {formatScorePercent(dom.currentScore)}{' '}
                    <span className="text-inv-muted">→</span>{' '}
                    <span className="text-green">{formatScorePercent(dom.projectedScore)}</span>
                  </div>
                </div>

                <div className="relative mt-2 h-2 w-full overflow-hidden rounded-full bg-ink-3">
                  <div
                    className="absolute inset-y-0 left-0 rounded-full bg-green/35"
                    style={{ width: `${projPct}%` }}
                  />
                  <div
                    className="absolute inset-y-0 left-0 rounded-full bg-green"
                    style={{ width: `${curPct}%` }}
                  />
                  <div
                    aria-hidden
                    className="absolute inset-y-0 w-0.5 bg-caution"
                    style={{ left: `${passLinePct}%` }}
                  />
                </div>

                <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-0.5 font-mono text-[11px] text-inv-muted">
                  <span>Attempts: {dom.attempts}</span>
                  <span>Mock Qs graded: {dom.mockQuestionsGraded}</span>
                  <span>Self-score: {dom.selfScore !== null ? `${dom.selfScore}/10` : '—'}</span>
                </div>
              </li>
            );
          })}
        </ul>
      </section>

      {/* 5. Mock Exams Predictions */}
      <section
        aria-label="Mock exam score predictions"
        data-testid="prediction-mock-exams"
        className="rounded-lg border border-ink-line bg-ink-2 p-4 sm:p-5"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
            Mock Exam Predictions
          </h2>
          <span className="font-mono text-[11px] text-inv-muted">
            Pass line {report.passingScore}%
          </span>
        </div>

        {report.mockExams.length === 0 ? (
          <p className="mt-3 text-[13px] text-inv-muted">No mock exams available.</p>
        ) : (
          <ul className="mt-3 grid gap-3 sm:grid-cols-2">
            {report.mockExams.map((exam) => {
              const examVerdict = PASS_VERDICT_META[exam.passVerdict];
              const isStarting = creatingExamId === exam.examId;
              return (
                <li
                  key={exam.examId}
                  data-testid={`prediction-mock-${exam.examId}`}
                  className="flex flex-col justify-between rounded-md border border-ink-line bg-ink/60 p-3.5"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-[13.5px] font-medium text-inv">{exam.title}</span>
                      <span
                        className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${verdictBadgeClasses(exam.passVerdict)}`}
                      >
                        {examVerdict.label}
                      </span>
                    </div>
                    <dl className="mt-2.5 grid grid-cols-3 gap-2 font-mono text-[11.5px]">
                      <div>
                        <dt className="text-[10px] uppercase text-inv-muted">Actual</dt>
                        <dd className="text-inv">
                          {exam.latestActualScore !== null
                            ? formatScorePercent(exam.latestActualScore)
                            : 'Not taken'}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[10px] uppercase text-inv-muted">Now</dt>
                        <dd className="text-inv">{formatScorePercent(exam.predictedCurrentScore)}</dd>
                      </div>
                      <div>
                        <dt className="text-[10px] uppercase text-inv-muted">At Goal</dt>
                        <dd className="text-green">{formatScorePercent(exam.predictedGoalScore)}</dd>
                      </div>
                    </dl>
                  </div>
                  <div className="mt-3 flex items-center justify-between gap-2 border-t border-ink-line pt-2.5">
                    <span className="font-mono text-[11px] text-inv-muted">
                      Pass {exam.passingScore}%
                    </span>
                    {onStartMock ? (
                      <button
                        type="button"
                        disabled={busy}
                        data-testid={`prediction-mock-start-${exam.examId}`}
                        onClick={() => onStartMock(exam.examId)}
                        className="rounded border border-accent/45 bg-accent/12 px-2.5 py-1 text-[11.5px] font-medium text-accent transition-colors hover:bg-accent/20 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {isStarting ? 'Starting…' : 'Start Mock'}
                      </button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* 6. Exercise Predictions */}
      <section
        aria-label="Exercise score predictions"
        data-testid="prediction-exercises"
        className="rounded-lg border border-ink-line bg-ink-2 p-4 sm:p-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
              Exercise Predictions
            </h2>
            <p className="mt-0.5 text-[12px] text-inv-muted">
              Showing {filteredExercises.length} of {report.exercises.length} exercises
            </p>
          </div>
          {exerciseCounts ? (
            <div
              role="group"
              aria-label="Filter exercise predictions by status"
              className="flex flex-wrap items-center gap-1.5"
            >
              <button
                type="button"
                aria-pressed={exerciseFilter === 'all'}
                onClick={() => setExerciseFilter('all')}
                className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                  exerciseFilter === 'all'
                    ? 'border-inv-muted/60 bg-ink-3 text-inv'
                    : 'border-ink-line bg-ink text-inv-muted hover:text-inv'
                }`}
              >
                All ({report.exercises.length})
              </button>
              {MECE_BUCKET_ORDER.map((bucket) => (
                <button
                  key={bucket}
                  type="button"
                  aria-pressed={exerciseFilter === bucket}
                  onClick={() => setExerciseFilter(bucket)}
                  className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                    exerciseFilter === bucket
                      ? exerciseStatusClasses(bucket)
                      : 'border-ink-line bg-ink text-inv-muted hover:text-inv'
                  }`}
                >
                  {CALENDAR_STATUS_META[bucket].shortLabel} ({exerciseCounts[bucket]})
                </button>
              ))}
            </div>
          ) : null}
        </div>

        {filteredExercises.length === 0 ? (
          <p className="mt-3 text-[13px] text-inv-muted">No exercises match this filter.</p>
        ) : (
          <ul className="mt-3 max-h-[24rem] divide-y divide-ink-line overflow-y-auto scroll-slim pr-1">
            {filteredExercises.map((ex) => {
              const isStarting = startingLab === ex.exerciseNumber;
              return (
                <li
                  key={ex.exerciseNumber}
                  data-testid={`prediction-exercise-row-${ex.exerciseNumber}`}
                  className="flex flex-wrap items-center justify-between gap-3 py-2 first:pt-1 last:pb-0"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[11.5px] font-semibold text-inv-muted">
                        Lab {ex.exerciseNumber}
                      </span>
                      <span className="truncate text-[13px] text-inv">{ex.title}</span>
                      <span
                        className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${exerciseStatusClasses(ex.status)}`}
                      >
                        {CALENDAR_STATUS_META[ex.status].shortLabel}
                      </span>
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px] text-inv-muted">
                      <span className="font-sans">{ex.domain}</span>
                      <span>
                        Actual: {ex.latestActualScore !== null ? formatScorePercent(ex.latestActualScore) : '—'}
                      </span>
                      <span>Now: {formatScorePercent(ex.predictedCurrentScore)}</span>
                      <span className="text-green">
                        Goal: {formatScorePercent(ex.predictedGoalScore)}
                      </span>
                      <span>Impact: +{formatPointsValue(ex.estimatedImpactPoints)} pts</span>
                    </div>
                  </div>
                  {onStartLab ? (
                    <button
                      type="button"
                      disabled={busy}
                      data-testid={`prediction-exercise-start-${ex.exerciseNumber}`}
                      onClick={() => onStartLab(ex.exerciseNumber)}
                      className="shrink-0 rounded border border-green/45 bg-green/12 px-2.5 py-1 text-[11.5px] font-medium text-green transition-colors hover:bg-green/20 disabled:cursor-not-allowed disabled:opacity-50"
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
    </div>
  );
}
