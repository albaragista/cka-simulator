import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ApiRequestError,
  getCalendarPlanner,
  getScorePrediction,
  updateCalendarPlanner,
} from '../src/lib/api.ts';
import type { CalendarPlannerReport, ScorePredictionReport } from '../src/lib/types.ts';

type FetchCall = [string, RequestInit | undefined];

function stubFetch(response: Response): { calls: FetchCall[]; restore: () => void } {
  const original = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push([url, init]);
    return response;
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeCalendarReport(): CalendarPlannerReport {
  return {
    today: '2026-12-12',
    config: {
      exam1Date: '2027-01-10',
      killerShDate: '2027-01-03',
      coverageMode: 'selected_path',
      dailyMinutes: 60,
      includeWeekends: true,
      targetScore: 80,
      updatedAt: '2026-12-12T10:00:00.000Z',
    },
    selectedPath: {
      id: 'path-1',
      title: 'Standard 5-Week Path',
      totalExercises: 20,
      completedCount: 5,
      coveragePercent: 25,
    },
    allCoverage: {
      totalExercises: 34,
      completedCount: 6,
      coveragePercent: 18,
    },
    statusCounts: {
      completed: 5,
      inProgress: 2,
      needToImprove: 3,
      backlog: 10,
    },
    projection: {
      totalRemainingMinutes: 420,
      projectedCompletionDate: '2026-12-19',
      daysUntilKillerSh: 22,
      daysUntilExam1: 29,
      requiredDailyMinutesForKillerSh: 20,
      requiredDailyMinutesForExam1: 15,
      onTrackStatus: 'on_track',
    },
    exercises: [],
    schedule: [],
  };
}

function makePredictionReport(targetScore = 80): ScorePredictionReport {
  return {
    generatedAt: '2026-12-12T10:00:00.000Z',
    passingScore: 66,
    targetScore,
    confidence: 'medium',
    confidenceNote: 'Based on 8 graded lab attempts and 1 mock exam.',
    overall: {
      currentExamScore: 68,
      projectedExamScore: 82,
      currentExerciseAvg: 71,
      projectedExerciseAvg: 86,
      passVerdict: 'likely_pass',
      gapToPass: 2,
      gapToTarget: 12,
    },
    milestones: [],
    domains: [],
    mockExams: [],
    exercises: [],
    topActions: [],
  };
}

test('getCalendarPlanner calls GET /api/study/calendar-planner with optional coverageMode and credentials: include', async () => {
  const report = makeCalendarReport();
  const stub1 = stubFetch(jsonResponse(report));
  try {
    const res = await getCalendarPlanner();
    assert.deepEqual(res, report);
    assert.equal(stub1.calls.length, 1);
    assert.equal(stub1.calls[0]![0], '/api/study/calendar-planner');
    assert.equal(stub1.calls[0]![1]?.credentials, 'include');
  } finally {
    stub1.restore();
  }

  const stub2 = stubFetch(jsonResponse(report));
  try {
    await getCalendarPlanner('all_exercises');
    assert.equal(stub2.calls[0]![0], '/api/study/calendar-planner?coverageMode=all_exercises');
    assert.equal(stub2.calls[0]![1]?.credentials, 'include');
  } finally {
    stub2.restore();
  }
});

test('updateCalendarPlanner sends PUT /api/study/calendar-planner with JSON body and credentials: include', async () => {
  const report = makeCalendarReport();
  const stub = stubFetch(jsonResponse(report));
  try {
    const patch = {
      exam1Date: '2027-01-10',
      killerShDate: '2027-01-03',
      coverageMode: 'selected_path' as const,
      dailyMinutes: 60,
      includeWeekends: false,
      targetScore: 80,
    };
    const res = await updateCalendarPlanner(patch);
    assert.deepEqual(res, report);
    const [url, init] = stub.calls[0]!;
    assert.equal(url, '/api/study/calendar-planner');
    assert.equal(init?.method, 'PUT');
    assert.equal(init?.credentials, 'include');
    assert.deepEqual(init?.headers, { 'content-type': 'application/json' });
    assert.deepEqual(JSON.parse(String(init?.body)), patch);
  } finally {
    stub.restore();
  }
});

test('updateCalendarPlanner preserves machine error codes for 400 validation errors and 403 CSRF_FORBIDDEN', async () => {
  const codes = [
    { status: 400, error: 'INVALID_DATE', message: 'Invalid exam1Date' },
    { status: 400, error: 'INVALID_DATE_ORDER', message: 'killerShDate must be on or before exam1Date' },
    { status: 400, error: 'INVALID_COVERAGE_MODE', message: 'Unsupported coverageMode' },
    { status: 400, error: 'INVALID_DAILY_MINUTES', message: 'dailyMinutes must be between 15 and 480' },
    { status: 400, error: 'INVALID_INCLUDE_WEEKENDS', message: 'includeWeekends must be boolean' },
    { status: 400, error: 'INVALID_TARGET_SCORE', message: 'targetScore must be between 66 and 100' },
    { status: 403, error: 'CSRF_FORBIDDEN', message: 'Origin mismatch' },
  ];

  for (const item of codes) {
    const stub = stubFetch(jsonResponse({ error: item.error, message: item.message }, item.status));
    try {
      await assert.rejects(
        () => updateCalendarPlanner({ dailyMinutes: 60 }),
        (err: unknown) =>
          err instanceof ApiRequestError &&
          err.status === item.status &&
          err.code === item.error &&
          err.message === item.message,
      );
    } finally {
      stub.restore();
    }
  }
});

test('getScorePrediction calls GET /api/study/score-prediction with optional targetScore and handles errors', async () => {
  const report = makePredictionReport(85);
  const stub1 = stubFetch(jsonResponse(report));
  try {
    const res = await getScorePrediction();
    assert.deepEqual(res, report);
    assert.equal(stub1.calls[0]![0], '/api/study/score-prediction');
    assert.equal(stub1.calls[0]![1]?.credentials, 'include');
  } finally {
    stub1.restore();
  }

  const stub2 = stubFetch(jsonResponse(report));
  try {
    await getScorePrediction(85);
    assert.equal(stub2.calls[0]![0], '/api/study/score-prediction?targetScore=85');
    assert.equal(stub2.calls[0]![1]?.credentials, 'include');
  } finally {
    stub2.restore();
  }

  const stubErr = stubFetch(jsonResponse({ error: 'INVALID_TARGET_SCORE', message: 'Out of range' }, 400));
  try {
    await assert.rejects(
      () => getScorePrediction(50),
      (err: unknown) =>
        err instanceof ApiRequestError &&
        err.status === 400 &&
        err.code === 'INVALID_TARGET_SCORE',
    );
  } finally {
    stubErr.restore();
  }
});

test('getScorePrediction adapts the backend report shape to the Score Prediction view model', async () => {
  const backendReport = {
    generatedAt: '2026-12-12T10:00:00.000Z',
    passingScore: 66,
    targetScore: 80,
    confidence: 'medium',
    confidenceNote: 'Based on recent practice.',
    overall: makePredictionReport().overall,
    milestones: [
      { id: 'today', label: 'Today', date: '2026-12-12', predictedExamScore: 68 },
      { id: 'exam_1', label: 'CKA Exam 1', date: '2027-01-10', predictedExamScore: 82 },
    ],
    domains: [
      {
        domain: 'troubleshooting',
        domainName: 'Troubleshooting',
        officialWeight: 0.3,
        currentScore: 60,
        projectedScore: 78,
        attempts: 4,
        attemptedExercises: 2,
        mockQuestionsGraded: 3,
        selfScore: 6,
      },
    ],
    mockExams: [
      {
        id: 'mock-1',
        title: 'Mock Exam 1',
        passingScore: 66,
        latestScore: 63,
        currentScore: 63,
        projectedScore: 74,
      },
    ],
    exercises: [
      {
        number: 12,
        title: 'Debug a workload',
        domain: 'troubleshooting',
        domainName: 'Troubleshooting',
        status: 'need_to_improve',
        latestScore: 55,
        currentScore: 55,
        projectedScore: 78,
        estimatedGainPoints: 6.9,
      },
    ],
    topActions: [
      {
        id: 'mock-1',
        kind: 'mock_exam',
        title: 'Mock Exam 1',
        domain: null,
        domainName: null,
        exerciseNumber: null,
        examId: 'mock-1',
        reason: 'Calibrate exam readiness.',
        estimatedGainPoints: 4,
      },
    ],
  };
  const stub = stubFetch(jsonResponse(backendReport));
  try {
    const report = await getScorePrediction();
    assert.equal(report.domains[0]?.attempts, 4);
    assert.equal(report.domains[0]?.mockQuestionsGraded, 3);
    assert.equal(report.domains[0]?.status, 'weak');
    assert.equal(report.milestones[1]?.deltaFromToday, 14);
    assert.equal(report.mockExams[0]?.examId, 'mock-1');
    assert.equal(report.exercises[0]?.exerciseNumber, 12);
    assert.equal(report.topActions[0]?.kind, 'mock');
  } finally {
    stub.restore();
  }
});
