/**
 * Deterministic CKA Score Prediction engine.
 *
 * Synthesizes mock exam attempts + per-question results, lab exercise attempts,
 * learner self-assessment (`study:profile`), and exam schedule (`study:exam_calendar`)
 * weighted by the 5 official CKA domains from `@cka/content`.
 */

import {
  canonicalDomainName,
  DOMAIN_IDS,
  OFFICIAL_WEIGHTS,
  type DomainId,
  type LearnerProfile,
} from '@cka/content';

import {
  buildCalendarPlannerReport,
  classifyExerciseStatus,
  DEFAULT_TARGET_SCORE,
  diffDays,
  estimateExerciseMinutes,
  indexExerciseAttempts,
  isValidTargetScore,
  PASSING_SCORE,
  readExamCalendarConfig,
  type CalendarExerciseStatus,
  type ExamCalendarConfig,
  type StudyProgressState,
} from './calendarPlanner.ts';
import type { ContentBundle } from './content.ts';
import type { AttemptRow, QuestionResultRow, SessionRow, Store } from './store.ts';

export type PredictionConfidence = 'high' | 'medium' | 'low';
export type PassVerdict = 'likely_pass' | 'borderline' | 'at_risk';

export interface ScorePredictionOverall {
  currentExamScore: number;
  projectedExamScore: number;
  currentExerciseAvg: number;
  projectedExerciseAvg: number;
  passVerdict: PassVerdict;
  gapToPass: number;
  gapToTarget: number;
}

export interface ScorePredictionMilestone {
  id: 'today' | 'killer_sh' | 'exam_1';
  label: 'Today' | 'Killer.sh Simulation' | 'CKA Exam 1';
  date: string | null;
  daysFromToday: number | null;
  predictedExamScore: number | null;
  predictedExerciseAvg: number | null;
  scheduledExercisesByDate: number;
  passVerdict: PassVerdict | null;
}

export interface DomainPrediction {
  domain: DomainId;
  domainName: string;
  officialWeight: number;
  weightPercent: number;
  currentScore: number;
  projectedScore: number;
  weightedCurrentPoints: number;
  weightedProjectedPoints: number;
  mockScore: number | null;
  mockQuestionsGraded: number;
  exerciseAvg: number | null;
  selfScore: number | null;
  totalExercises: number;
  completedExercises: number;
  /** Total exercise attempts in the domain, including retries. */
  attempts: number;
  attemptedExercises: number;
  estimatedGainPoints: number;
}

export interface MockExamPrediction {
  id: string;
  number: number;
  title: string;
  passingScore: number;
  attempts: number;
  latestScore: number | null;
  bestScore: number | null;
  passed: boolean;
  currentScore: number;
  projectedScore: number;
  lastAttemptAt: string | null;
}

export interface ExercisePrediction {
  number: number;
  id: string;
  title: string;
  domain: DomainId;
  domainName: string;
  status: CalendarExerciseStatus;
  attempts: number;
  passedAttempts: number;
  latestScore: number | null;
  bestScore: number | null;
  currentScore: number;
  projectedScore: number;
  estimatedGainPoints: number;
  scheduledDate: string | null;
}

export interface ScoreTopAction {
  id: string;
  kind: 'exercise' | 'mock_exam';
  title: string;
  domain: DomainId | null;
  domainName: string | null;
  exerciseNumber: number | null;
  examId: string | null;
  reason: string;
  estimatedGainPoints: number;
  estimatedMinutes: number;
}

export interface ScorePredictionReport {
  generatedAt: string;
  passingScore: typeof PASSING_SCORE;
  targetScore: number;
  confidence: PredictionConfidence;
  confidenceNote: string;
  overall: ScorePredictionOverall;
  milestones: ScorePredictionMilestone[];
  domains: DomainPrediction[];
  mockExams: MockExamPrediction[];
  exercises: ExercisePrediction[];
  topActions: ScoreTopAction[];
}

const UNPRACTICED_BASELINE = 40;
const CHECKED_DONE_SCORE = 80;
const POST_PRACTICE_CEILING = 92;
const POST_PRACTICE_GAIN_FACTOR = 0.75;
const MAX_TOP_ACTIONS = 8;

const round1 = (n: number): number => Math.round(n * 10) / 10;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const clamp = (n: number, min: number, max: number): number => Math.min(max, Math.max(min, n));

/** Parse a `?targetScore=` query string strictly as an integer in 66..100. */
export function parseTargetScoreQuery(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return isValidTargetScore(raw) ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return isValidTargetScore(parsed) ? parsed : null;
}

function classifyPassVerdict(score: number): PassVerdict {
  if (score >= PASSING_SCORE + 6) return 'likely_pass'; // >= 72
  if (score >= PASSING_SCORE - 6) return 'borderline';  // 60..71.9
  return 'at_risk';                                     // < 60
}

function projectPracticedExerciseScore(currentScore: number): number {
  if (currentScore >= POST_PRACTICE_CEILING) return round1(currentScore);
  return round1(
    clamp(
      currentScore + (POST_PRACTICE_CEILING - currentScore) * POST_PRACTICE_GAIN_FACTOR,
      currentScore,
      100,
    ),
  );
}

/**
 * Compute per-domain mock exam score (0..100) from `question_results` using the
 * latest graded attempt per mock exam. Falls back to latest overall mock attempt
 * score if exam attempts exist without `question_results` rows.
 */
function computeMockDomainScores(
  content: ContentBundle,
  examAttempts: AttemptRow[],
  questionResults: QuestionResultRow[],
): {
  byDomain: Map<DomainId, number>;
  gradedByDomain: Map<DomainId, number>;
  fallbackMockScore: number | null;
  latestByExamId: Map<string, AttemptRow>;
  attemptsByExamId: Map<string, AttemptRow[]>;
} {
  const sortedExams = [...examAttempts].sort(
    (a, b) => b.submittedAt.localeCompare(a.submittedAt) || b.id.localeCompare(a.id),
  );

  const attemptsByExamId = new Map<string, AttemptRow[]>();
  const latestByExamId = new Map<string, AttemptRow>();

  for (const attempt of sortedExams) {
    const key = attempt.examId ?? attempt.id;
    const list = attemptsByExamId.get(key) ?? [];
    list.push(attempt);
    attemptsByExamId.set(key, list);
    if (!latestByExamId.has(key)) {
      latestByExamId.set(key, attempt);
    }
  }

  const qrByAttempt = new Map<string, QuestionResultRow[]>();
  for (const qr of questionResults) {
    const list = qrByAttempt.get(qr.attemptId) ?? [];
    list.push(qr);
    qrByAttempt.set(qr.attemptId, list);
  }

  const domainAccum = new Map<DomainId, { awarded: number; points: number }>();
  const gradedByDomain = new Map<DomainId, number>();

  for (const attempt of latestByExamId.values()) {
    const qrs = qrByAttempt.get(attempt.id) ?? [];
    if (qrs.length === 0) continue;

    const mock = attempt.examId ? content.mockById.get(attempt.examId) : undefined;
    const questionDomainMap = new Map<number, DomainId>();
    if (mock) {
      for (const q of mock.questions) {
        questionDomainMap.set(q.number, q.domain);
      }
    }

    for (const qr of qrs) {
      const domain = questionDomainMap.get(qr.questionNumber);
      if (!domain) continue;
      if (!Number.isFinite(qr.points) || qr.points <= 0) continue;
      const awarded = Number.isFinite(qr.awarded) ? clamp(qr.awarded, 0, qr.points) : 0;
      const cur = domainAccum.get(domain) ?? { awarded: 0, points: 0 };
      cur.awarded += awarded;
      cur.points += qr.points;
      domainAccum.set(domain, cur);
      gradedByDomain.set(domain, (gradedByDomain.get(domain) ?? 0) + 1);
    }
  }

  const byDomain = new Map<DomainId, number>();
  for (const [domain, agg] of domainAccum.entries()) {
    if (agg.points > 0) {
      byDomain.set(domain, round1(clamp((agg.awarded / agg.points) * 100, 0, 100)));
    }
  }

  let fallbackMockScore: number | null = null;
  if (byDomain.size === 0 && latestByExamId.size > 0) {
    const validScores = [...latestByExamId.values()]
      .map((a) => a.score)
      .filter((s): s is number => typeof s === 'number' && Number.isFinite(s));
    if (validScores.length > 0) {
      fallbackMockScore = round1(
        clamp(validScores.reduce((sum, s) => sum + s, 0) / validScores.length, 0, 100),
      );
    }
  }

  return { byDomain, gradedByDomain, fallbackMockScore, latestByExamId, attemptsByExamId };
}

export interface BuildScorePredictionInput {
  content: ContentBundle;
  attempts?: AttemptRow[];
  questionResults?: QuestionResultRow[];
  profile?: LearnerProfile;
  progress?: StudyProgressState;
  sessions?: SessionRow[];
  calendarConfig?: ExamCalendarConfig;
  targetScore?: number;
  now?: Date;
  envToday?: string;
}

/**
 * Pure deterministic calculation of the Score Prediction report.
 */
export function buildScorePredictionReport(
  input: BuildScorePredictionInput,
): ScorePredictionReport {
  const now = input.now ?? new Date();
  const generatedAt = now.toISOString();
  const attempts = input.attempts ?? [];
  const questionResults = input.questionResults ?? [];
  const profile = input.profile ?? {};
  const progress: StudyProgressState = input.progress ?? { pathId: null, done: [] };
  const sessions = input.sessions ?? [];
  const calendarConfig: ExamCalendarConfig = input.calendarConfig ?? {
    exam1Date: null,
    killerShDate: null,
    coverageMode: 'selected_path',
    dailyMinutes: 90,
    includeWeekends: true,
    targetScore: DEFAULT_TARGET_SCORE,
    updatedAt: null,
  };

  const targetScore = isValidTargetScore(input.targetScore)
    ? input.targetScore
    : isValidTargetScore(calendarConfig.targetScore)
      ? calendarConfig.targetScore
      : DEFAULT_TARGET_SCORE;

  // Build calendar plan so scheduled dates match Calendar Planner exactly.
  const planner = buildCalendarPlannerReport({
    content: input.content,
    config: calendarConfig,
    profile,
    progress,
    attempts,
    sessions,
    now,
    envToday: input.envToday,
  });

  const scheduledDateByExercise = new Map<number, string | null>();
  for (const item of planner.exercises) {
    scheduledDateByExercise.set(item.number, item.scheduledDate);
  }

  const exerciseAttempts = indexExerciseAttempts(attempts);
  const doneSet = new Set<number>(progress.done);
  const startedSessions = new Set<number>(
    sessions
      .filter((s) => s.kind === 'exercise' && s.exerciseNumber != null)
      .map((s) => s.exerciseNumber!),
  );

  const examAttempts = attempts.filter((a) => a.kind === 'exam');
  const mockSignals = computeMockDomainScores(input.content, examAttempts, questionResults);

  // Determine the projection cutoff date for `overall.projectedExamScore`.
  const overallCutoffDate: string | null =
    calendarConfig.exam1Date ?? calendarConfig.killerShDate ?? null;

  const allExercisesSorted = [...input.content.exercises].sort((a, b) => a.number - b.number);
  const domainExerciseCounts = new Map<DomainId, number>();
  for (const ex of allExercisesSorted) {
    domainExerciseCounts.set(ex.domain, (domainExerciseCounts.get(ex.domain) ?? 0) + 1);
  }

  // Helper to evaluate an exercise's current score and projected score by an optional cutoff date.
  const baseExerciseInfo = allExercisesSorted.map((ex) => {
    const stats = exerciseAttempts.get(ex.number);
    const status = classifyExerciseStatus(
      stats,
      doneSet.has(ex.number),
      startedSessions.has(ex.number),
    );
    const selfRaw = profile.domainScores?.[ex.domain];
    const selfPct =
      typeof selfRaw === 'number' && Number.isFinite(selfRaw)
        ? clamp(selfRaw * 10, 0, 100)
        : null;

    let currentScore: number;
    if (stats && stats.latestScore !== null) {
      const latest = clamp(stats.latestScore, 0, 100);
      const best = stats.bestScore !== null ? clamp(stats.bestScore, 0, 100) : latest;
      currentScore = round1(0.75 * latest + 0.25 * best);
    } else if (status === 'completed') {
      currentScore = CHECKED_DONE_SCORE;
    } else if (selfPct !== null) {
      currentScore = round1(selfPct);
    } else {
      currentScore = UNPRACTICED_BASELINE;
    }

    const scheduledDate = scheduledDateByExercise.get(ex.number) ?? null;

    const scoreAtCutoff = (cutoff: string | null, useAllScheduledWhenNull: boolean): number => {
      if (status === 'completed') {
        return currentScore;
      }
      if (cutoff !== null) {
        if (scheduledDate !== null && scheduledDate <= cutoff) {
          return projectPracticedExerciseScore(currentScore);
        }
        return currentScore;
      }
      if (useAllScheduledWhenNull && scheduledDate !== null) {
        return projectPracticedExerciseScore(currentScore);
      }
      return currentScore;
    };

    const projectedScore = scoreAtCutoff(overallCutoffDate, true);
    const domainCount = domainExerciseCounts.get(ex.domain) ?? 1;
    const perExerciseWeightPoints = (OFFICIAL_WEIGHTS[ex.domain] * 100) / domainCount;
    const masteryTarget = Math.max(targetScore, POST_PRACTICE_CEILING);
    const gapFraction = Math.max(0, (masteryTarget - currentScore) / 100);
    const estimatedGainPoints =
      status === 'completed' && currentScore >= masteryTarget
        ? 0
        : round2(perExerciseWeightPoints * gapFraction);

    return {
      exercise: ex,
      stats,
      status,
      currentScore,
      projectedScore,
      estimatedGainPoints,
      scheduledDate,
      scoreAtCutoff,
    };
  });

  // Helper to compute domain & overall scores for any snapshot (today or a milestone cutoff).
  const evaluateAtCutoff = (
    cutoff: string | null,
    isCurrent: boolean,
    useAllScheduledWhenNull: boolean,
  ) => {
    const domainScoreMap = new Map<DomainId, number>();
    let totalWeightedExamScore = 0;

    for (const domain of DOMAIN_IDS) {
      const domainItems = baseExerciseInfo.filter((item) => item.exercise.domain === domain);
      const curExAvg =
        domainItems.length > 0
          ? domainItems.reduce((sum, item) => sum + item.currentScore, 0) / domainItems.length
          : UNPRACTICED_BASELINE;
      const targetExAvg = isCurrent
        ? curExAvg
        : domainItems.length > 0
          ? domainItems.reduce(
              (sum, item) => sum + item.scoreAtCutoff(cutoff, useAllScheduledWhenNull),
              0,
            ) / domainItems.length
          : UNPRACTICED_BASELINE;

      const selfRaw = profile.domainScores?.[domain];
      const selfPct =
        typeof selfRaw === 'number' && Number.isFinite(selfRaw)
          ? clamp(selfRaw * 10, 0, 100)
          : null;
      const mockScore = mockSignals.byDomain.get(domain) ?? mockSignals.fallbackMockScore;

      let baseCurrentDomainScore: number;
      if (mockScore !== null) {
        baseCurrentDomainScore =
          0.55 * mockScore + 0.35 * curExAvg + 0.1 * (selfPct ?? curExAvg);
      } else if (domainItems.some((i) => (i.stats?.attempts ?? 0) > 0 || i.status === 'completed')) {
        baseCurrentDomainScore = curExAvg;
      } else if (selfPct !== null) {
        baseCurrentDomainScore = selfPct;
      } else {
        baseCurrentDomainScore = UNPRACTICED_BASELINE;
      }

      baseCurrentDomainScore = round1(clamp(baseCurrentDomainScore, 0, 100));

      let domainScore: number;
      if (isCurrent) {
        domainScore = baseCurrentDomainScore;
      } else {
        const delta = Math.max(0, targetExAvg - curExAvg);
        if (mockScore !== null) {
          domainScore = round1(
            clamp(baseCurrentDomainScore + delta * 0.75, baseCurrentDomainScore, 100),
          );
        } else {
          domainScore = round1(
            clamp(Math.max(baseCurrentDomainScore, targetExAvg), baseCurrentDomainScore, 100),
          );
        }
      }

      domainScoreMap.set(domain, domainScore);
      totalWeightedExamScore += domainScore * OFFICIAL_WEIGHTS[domain];
    }

    const exerciseAvg =
      baseExerciseInfo.length > 0
        ? round1(
            baseExerciseInfo.reduce(
              (sum, item) =>
                sum +
                (isCurrent
                  ? item.currentScore
                  : item.scoreAtCutoff(cutoff, useAllScheduledWhenNull)),
              0,
            ) / baseExerciseInfo.length,
          )
        : UNPRACTICED_BASELINE;

    const scheduledExercisesByDate = isCurrent
      ? baseExerciseInfo.filter((i) => i.status === 'completed').length
      : baseExerciseInfo.filter(
          (i) =>
            i.status === 'completed' ||
            (cutoff !== null && i.scheduledDate !== null && i.scheduledDate <= cutoff),
        ).length;

    return {
      domainScoreMap,
      examScore: round1(clamp(totalWeightedExamScore, 0, 100)),
      exerciseAvg,
      scheduledExercisesByDate,
    };
  };

  const currentEval = evaluateAtCutoff(null, true, false);
  const projectedEval = evaluateAtCutoff(overallCutoffDate, false, true);

  // Build Domains list (ordered by official weight descending, then domain id).
  const domains: DomainPrediction[] = [...DOMAIN_IDS]
    .sort((a, b) => OFFICIAL_WEIGHTS[b] - OFFICIAL_WEIGHTS[a] || a.localeCompare(b))
    .map((domain) => {
      const domainItems = baseExerciseInfo.filter((i) => i.exercise.domain === domain);
      const attempted = domainItems.filter((i) => (i.stats?.attempts ?? 0) > 0);
      const completed = domainItems.filter((i) => i.status === 'completed');
      const attempts = domainItems.reduce((sum, i) => sum + (i.stats?.attempts ?? 0), 0);
      const exerciseAvg =
        attempted.length > 0
          ? round1(attempted.reduce((sum, i) => sum + i.currentScore, 0) / attempted.length)
          : null;
      const selfRaw = profile.domainScores?.[domain];
      const selfScore =
        typeof selfRaw === 'number' && Number.isFinite(selfRaw) ? round1(clamp(selfRaw, 0, 10)) : null;

      const currentScore = currentEval.domainScoreMap.get(domain) ?? UNPRACTICED_BASELINE;
      const projectedScore = Math.max(
        currentScore,
        projectedEval.domainScoreMap.get(domain) ?? currentScore,
      );
      const weight = OFFICIAL_WEIGHTS[domain];
      const domainGainTarget = Math.max(targetScore, POST_PRACTICE_CEILING);
      const estimatedGainPoints = round2(
        Math.max(0, (domainGainTarget - currentScore) * weight),
      );

      return {
        domain,
        domainName: canonicalDomainName(domain),
        officialWeight: weight,
        weightPercent: Math.round(weight * 100),
        currentScore,
        projectedScore,
        weightedCurrentPoints: round2(currentScore * weight),
        weightedProjectedPoints: round2(projectedScore * weight),
        mockScore: mockSignals.byDomain.get(domain) ?? null,
        mockQuestionsGraded: mockSignals.gradedByDomain.get(domain) ?? 0,
        exerciseAvg,
        selfScore,
        totalExercises: domainItems.length,
        completedExercises: completed.length,
        attempts,
        attemptedExercises: attempted.length,
        estimatedGainPoints,
      };
    });

  // Build Mock Exams predictions.
  const mockExams: MockExamPrediction[] = input.content.mockExams.map((mock) => {
    const list = mockSignals.attemptsByExamId.get(mock.id) ?? [];
    const latest = list[0] ?? null;
    const numericScores = list
      .map((a) => a.score)
      .filter((s): s is number => typeof s === 'number' && Number.isFinite(s));
    const bestScore = numericScores.length > 0 ? Math.max(...numericScores) : null;
    const latestScore =
      latest && typeof latest.score === 'number' && Number.isFinite(latest.score)
        ? latest.score
        : null;
    const passed =
      list.some((a) => a.passed === 1) ||
      (bestScore !== null && bestScore >= mock.passingScore);

    const totalPts = mock.questions.reduce((sum, q) => sum + q.points, 0);
    const expectedFromDomains = (scoreMap: Map<DomainId, number>): number => {
      if (totalPts <= 0) return currentEval.examScore;
      const weighted = mock.questions.reduce(
        (sum, q) => sum + q.points * (scoreMap.get(q.domain) ?? UNPRACTICED_BASELINE),
        0,
      );
      return round1(clamp(weighted / totalPts, 0, 100));
    };

    const currentScore =
      latestScore !== null ? round1(clamp(latestScore, 0, 100)) : expectedFromDomains(currentEval.domainScoreMap);
    const projectedScore = round1(
      Math.max(currentScore, expectedFromDomains(projectedEval.domainScoreMap)),
    );

    return {
      id: mock.id,
      number: mock.number,
      title: mock.title,
      passingScore: mock.passingScore,
      attempts: list.length,
      latestScore,
      bestScore,
      passed,
      currentScore,
      projectedScore,
      lastAttemptAt: latest?.submittedAt ?? null,
    };
  });

  // Build Exercises predictions.
  const exercises: ExercisePrediction[] = baseExerciseInfo.map((item) => ({
    number: item.exercise.number,
    id: item.exercise.id,
    title: item.exercise.title,
    domain: item.exercise.domain,
    domainName: item.exercise.domainName,
    status: item.status,
    attempts: item.stats?.attempts ?? 0,
    passedAttempts: item.stats?.passedAttempts ?? 0,
    latestScore: item.stats?.latestScore ?? null,
    bestScore: item.stats?.bestScore ?? null,
    currentScore: item.currentScore,
    projectedScore: item.projectedScore,
    estimatedGainPoints: item.estimatedGainPoints,
    scheduledDate: item.scheduledDate,
  }));

  // Build Milestones: Today, Killer.sh Simulation, CKA Exam 1.
  const killerEval =
    calendarConfig.killerShDate !== null
      ? evaluateAtCutoff(calendarConfig.killerShDate, false, false)
      : null;
  const exam1Eval =
    calendarConfig.exam1Date !== null
      ? evaluateAtCutoff(calendarConfig.exam1Date, false, false)
      : null;

  const milestones: ScorePredictionMilestone[] = [
    {
      id: 'today',
      label: 'Today',
      date: planner.today,
      daysFromToday: 0,
      predictedExamScore: currentEval.examScore,
      predictedExerciseAvg: currentEval.exerciseAvg,
      scheduledExercisesByDate: currentEval.scheduledExercisesByDate,
      passVerdict: classifyPassVerdict(currentEval.examScore),
    },
    {
      id: 'killer_sh',
      label: 'Killer.sh Simulation',
      date: calendarConfig.killerShDate,
      daysFromToday:
        calendarConfig.killerShDate !== null
          ? diffDays(planner.today, calendarConfig.killerShDate)
          : null,
      predictedExamScore: killerEval ? killerEval.examScore : null,
      predictedExerciseAvg: killerEval ? killerEval.exerciseAvg : null,
      scheduledExercisesByDate: killerEval ? killerEval.scheduledExercisesByDate : 0,
      passVerdict: killerEval ? classifyPassVerdict(killerEval.examScore) : null,
    },
    {
      id: 'exam_1',
      label: 'CKA Exam 1',
      date: calendarConfig.exam1Date,
      daysFromToday:
        calendarConfig.exam1Date !== null
          ? diffDays(planner.today, calendarConfig.exam1Date)
          : null,
      predictedExamScore: exam1Eval ? exam1Eval.examScore : null,
      predictedExerciseAvg: exam1Eval ? exam1Eval.exerciseAvg : null,
      scheduledExercisesByDate: exam1Eval ? exam1Eval.scheduledExercisesByDate : 0,
      passVerdict: exam1Eval ? classifyPassVerdict(exam1Eval.examScore) : null,
    },
  ];

  // Compute confidence & note.
  const distinctMocksAttempted = mockSignals.latestByExamId.size;
  const attemptedExerciseCount = baseExerciseInfo.filter(
    (item) => (item.stats?.attempts ?? 0) > 0,
  ).length;
  const totalExerciseCount = allExercisesSorted.length;

  let confidence: PredictionConfidence;
  let confidenceNote: string;
  if (
    (distinctMocksAttempted >= 1 && attemptedExerciseCount >= 10) ||
    distinctMocksAttempted >= 2 ||
    attemptedExerciseCount >= 20
  ) {
    confidence = 'high';
    confidenceNote = `High confidence: calibrated from ${distinctMocksAttempted} mock exam(s) and ${attemptedExerciseCount}/${totalExerciseCount} graded exercises.`;
  } else if (distinctMocksAttempted >= 1 || attemptedExerciseCount >= 5) {
    confidence = 'medium';
    confidenceNote = `Medium confidence: based on ${distinctMocksAttempted} mock exam(s) and ${attemptedExerciseCount}/${totalExerciseCount} graded exercises. Complete a full mock exam and more labs to sharpen accuracy.`;
  } else {
    confidence = 'low';
    confidenceNote = `Low confidence: only ${distinctMocksAttempted} mock exam(s) and ${attemptedExerciseCount}/${totalExerciseCount} graded exercises recorded. Complete labs and a timed mock exam to calibrate predictions.`;
  }

  // Overall metrics.
  const overall: ScorePredictionOverall = {
    currentExamScore: currentEval.examScore,
    projectedExamScore: Math.max(currentEval.examScore, projectedEval.examScore),
    currentExerciseAvg: currentEval.exerciseAvg,
    projectedExerciseAvg: Math.max(currentEval.exerciseAvg, projectedEval.exerciseAvg),
    passVerdict: classifyPassVerdict(currentEval.examScore),
    gapToPass: round1(Math.max(0, PASSING_SCORE - currentEval.examScore)),
    gapToTarget: round1(Math.max(0, targetScore - currentEval.examScore)),
  };

  // Top Actions ranked by estimatedGainPoints descending.
  const candidateActions: ScoreTopAction[] = [];

  for (const item of baseExerciseInfo) {
    if (item.estimatedGainPoints <= 0) continue;
    let reason: string;
    if (item.status === 'need_to_improve') {
      reason = `Latest attempt scored ${item.stats?.latestScore ?? 0}% — retake to recover ${item.exercise.domainName} points.`;
    } else if (item.status === 'in_progress') {
      reason = `Started but ungraded — finish and grade this ${item.exercise.domainName} exercise.`;
    } else if (item.status === 'completed') {
      reason = `Score ${item.currentScore}% is below target ${targetScore}% — drill for exam speed and reliability.`;
    } else {
      reason = `Unattempted ${item.exercise.domainName} exercise (${Math.round(OFFICIAL_WEIGHTS[item.exercise.domain] * 100)}% exam domain weight).`;
    }

    candidateActions.push({
      id: `exercise:${item.exercise.number}`,
      kind: 'exercise',
      title: `Exercise ${String(item.exercise.number).padStart(2, '0')}: ${item.exercise.title}`,
      domain: item.exercise.domain,
      domainName: item.exercise.domainName,
      exerciseNumber: item.exercise.number,
      examId: null,
      reason,
      estimatedGainPoints: item.estimatedGainPoints,
      estimatedMinutes: estimateExerciseMinutes(item.exercise),
    });
  }

  for (const mock of mockExams) {
    if (mock.passed && (mock.bestScore ?? 0) >= targetScore) continue;
    const gap = Math.max(0, targetScore - mock.currentScore);
    const gain = round2(Math.max(1, gap * 0.25));
    const mockMeta = input.content.mockById.get(mock.id);
    candidateActions.push({
      id: `mock:${mock.id}`,
      kind: 'mock_exam',
      title: mock.title,
      domain: null,
      domainName: null,
      exerciseNumber: null,
      examId: mock.id,
      reason:
        mock.attempts === 0
          ? 'Timed 2-hour simulation — establishes calibrated domain baseline across all 5 CKA domains.'
          : `Best score ${mock.bestScore ?? 0}% (target ${targetScore}%) — retake under timed conditions to close gaps.`,
      estimatedGainPoints: gain,
      estimatedMinutes: mockMeta?.durationMinutes ?? 120,
    });
  }

  candidateActions.sort(
    (a, b) =>
      b.estimatedGainPoints - a.estimatedGainPoints ||
      a.id.localeCompare(b.id),
  );

  const topActions = candidateActions.slice(0, MAX_TOP_ACTIONS);

  return {
    generatedAt,
    passingScore: PASSING_SCORE,
    targetScore,
    confidence,
    confidenceNote,
    overall,
    milestones,
    domains,
    mockExams,
    exercises,
    topActions,
  };
}

/** Convenience helper reading all inputs from `Store` + `ContentBundle`. */
export function computeScorePredictionFromStore(
  content: ContentBundle,
  store?: Store,
  opts: {
    targetScore?: number;
    now?: Date;
    envToday?: string;
  } = {},
): ScorePredictionReport {
  const calendarConfig = readExamCalendarConfig(store);
  const profile = store?.getLearnerState<LearnerProfile>('study:profile') ?? {};
  const progress = store?.getLearnerState<StudyProgressState>('study:progress') ?? {
    pathId: null,
    done: [],
  };
  const attempts = store ? store.getAttemptRows() : [];
  const questionResults = store ? store.getAllQuestionResults() : [];
  const sessions = store ? store.getUsageRows() : [];

  return buildScorePredictionReport({
    content,
    attempts,
    questionResults,
    profile,
    progress,
    sessions,
    calendarConfig,
    targetScore: opts.targetScore,
    now: opts.now,
    envToday: opts.envToday,
  });
}
