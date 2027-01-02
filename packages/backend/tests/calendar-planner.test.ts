/**
 * Unit and HTTP integration tests for Calendar Planner Exam & Score Prediction:
 * - calendarPlanner.ts (CKA_PLANNER_TODAY, weekend toggle, 365-day horizon cap, MECE statusCounts)
 * - scorePrediction.ts (deterministic domain/mock/exercise/milestone/topActions calculation)
 * - GET/PUT /api/study/calendar-planner (CSRF, validation bounds, INVALID_DATE_ORDER, persistence)
 * - GET /api/study/score-prediction (targetScore validation & default)
 * - snapshot.ts (study:exam_calendar strict validation & Smart Merge)
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex } from '../src/crypto.ts';

import { loadContent } from '../src/content.ts';
import { buildServer } from '../src/server.ts';
import { openStore } from '../src/store.ts';
import {
  buildCalendarPlannerReport,
  defaultExamCalendarConfig,
  EXAM_CALENDAR_KEY,
  MAX_HORIZON_DAYS,
  type ExamCalendarConfig,
} from '../src/calendarPlanner.ts';
import { buildScorePredictionReport } from '../src/scorePrediction.ts';
import {
  buildSnapshot,
  computeSnapshotChecksum,
  mergeSnapshotData,
  parseAndVerifySnapshot,
  SnapshotCorruptError,
  type SyncSnapshotData,
} from '../src/sync/snapshot.ts';

const CONTENT = loadContent();
const LOCAL_ORIGIN = 'http://localhost:5173';

function makeTestServer(initialNow = '2026-06-15T10:00:00.000Z') {
  const dir = mkdtempSync(join(tmpdir(), 'cka-cal-'));
  const dbPath = join(dir, 'test.db');
  const store = openStore(dbPath);
  let nowMs = Date.parse(initialNow);

  const sessions = {
    now: () => new Date(nowMs),
    list: () => [],
  } as unknown as Parameters<typeof buildServer>[0]['sessions'];

  const app = buildServer({
    content: CONTENT,
    sessions,
    store,
    authNow: () => new Date(nowMs),
    authEnv: { CKA_AUTH_ALLOWED_EMAILS: 'alice@example.com,bob@example.com,alice-isolated@example.com,bob-isolated@example.com,plan-alice@example.com,plan-bob@example.com' },
  });

  function account(name: string) {
    const a = store.upsertAuthAccount({ providerSub: name, email: `${name}@example.com`, name, pictureUrl: null, scopes: 'openid', accessTokenEnc: 'x', refreshTokenEnc: null, tokenExpiresAt: '2030-01-01T00:00:00.000Z' });
    const token = `token-${name}`;
    store.createAuthSession({ id: sha256Hex(token), accountId: a.id, expiresAt: '2030-01-01T00:00:00.000Z', createdAt: initialNow, lastSeenAt: initialNow });
    return { cookie: `cka_session=${token}`, id: a.id };
  }

  return {
    app,
    store,
    dbPath,
    account,
    async close() {
      await app.close();
      store.close();
    },
  };
}

function makeRawSnapshotWithCalendar(
  rawValue: string,
  updatedAt = '2026-06-15T10:00:00.000Z',
): string {
  const data: SyncSnapshotData = {
    sessions: [],
    attempts: [],
    questionResults: [],
    learnerState: [
      {
        key: EXAM_CALENDAR_KEY,
        value: rawValue,
        updatedAt,
      },
    ],
  };
  return JSON.stringify({
    schemaVersion: 1,
    exportedAt: '2026-06-15T10:00:00.000Z',
    checksumSha256: computeSnapshotChecksum(data),
    data,
  });
}

// ============================================================================
// 1. Unit tests: calendarPlanner.ts
// ============================================================================

test('calendarPlanner honors CKA_PLANNER_TODAY, labels Today/Tomorrow, and marks milestones', () => {
  const config: ExamCalendarConfig = {
    ...defaultExamCalendarConfig(),
    killerShDate: '2026-07-02',
    exam1Date: '2026-07-05',
    dailyMinutes: 60,
  };

  const report = buildCalendarPlannerReport({
    content: CONTENT,
    config,
    envToday: '2026-07-01',
  });

  assert.equal(report.today, '2026-07-01');
  assert.equal(report.allCoverage.totalExercises, CONTENT.exercises.length);
  assert.equal(report.schedule[0]?.date, '2026-07-01');
  assert.equal(report.schedule[0]?.label, 'Today');
  assert.equal(report.schedule[1]?.date, '2026-07-02');
  assert.equal(report.schedule[1]?.label, 'Tomorrow');
  assert.deepEqual(report.schedule[1]?.milestones, [
    { kind: 'killer_sh', label: 'Killer.sh Simulation' },
  ]);

  const examDay = report.schedule.find((d) => d.date === '2026-07-05');
  assert.ok(examDay);
  assert.deepEqual(examDay.milestones, [{ kind: 'exam_1', label: 'CKA Exam 1' }]);
  assert.equal(report.projection.daysUntilKillerSh, 1);
  assert.equal(report.projection.daysUntilExam1, 4);
});

test('calendarPlanner respects includeWeekends=false by skipping Saturday/Sunday', () => {
  // 2026-07-03 is Friday, 2026-07-04 is Saturday, 2026-07-05 is Sunday, 2026-07-06 is Monday
  const config: ExamCalendarConfig = {
    ...defaultExamCalendarConfig(),
    includeWeekends: false,
    dailyMinutes: 60,
  };

  const report = buildCalendarPlannerReport({
    content: CONTENT,
    config,
    envToday: '2026-07-03',
  });

  const sat = report.schedule.find((d) => d.date === '2026-07-04');
  const sun = report.schedule.find((d) => d.date === '2026-07-05');
  const mon = report.schedule.find((d) => d.date === '2026-07-06');

  assert.ok(sat && sun && mon);
  assert.equal(sat.isWeekend, true);
  assert.equal(sat.isStudyDay, false);
  assert.equal(sat.exercises.length, 0);
  assert.equal(sun.isWeekend, true);
  assert.equal(sun.isStudyDay, false);
  assert.equal(sun.exercises.length, 0);
  assert.equal(mon.isWeekend, false);
  assert.equal(mon.isStudyDay, true);
  assert.ok(mon.exercises.length > 0);
});

test('calendarPlanner caps schedule at 365 days and sets horizonCapped=true when exam is >365 days out', () => {
  const config: ExamCalendarConfig = {
    ...defaultExamCalendarConfig(),
    exam1Date: '2028-01-01',
    dailyMinutes: 15,
    coverageMode: 'all_exercises',
  };

  const report = buildCalendarPlannerReport({
    content: CONTENT,
    config,
    envToday: '2026-01-01',
  });

  assert.equal(report.schedule.length, MAX_HORIZON_DAYS);
  assert.equal(report.projection.horizonCapped, true);
});

test('calendarPlanner classifies exercises into MECE statusCounts', () => {
  const report = buildCalendarPlannerReport({
    content: CONTENT,
    config: { ...defaultExamCalendarConfig(), coverageMode: 'all_exercises' },
    progress: { pathId: null, done: [1] },
    attempts: [
      {
        id: 'att-fail',
        sessionId: null,
        kind: 'exercise',
        examId: null,
        exerciseNumber: 2,
        title: 'Exercise 2',
        domain: 'workloads-scheduling',
        score: 40,
        passed: 0,
        durationMs: 600_000,
        startedAt: '2026-06-14T10:00:00.000Z',
        submittedAt: '2026-06-14T10:10:00.000Z',
        detail: {},
      },
    ],
    sessions: [
      {
        id: 'sess-3',
        kind: 'exercise',
        examId: null,
        exerciseNumber: 3,
        status: 'paused',
        clusterName: 'cka-3',
        createdAt: '2026-06-15T09:00:00.000Z',
        startedAt: '2026-06-15T09:00:00.000Z',
        finishedAt: null,
        updatedAt: '2026-06-15T09:05:00.000Z',
      },
    ],
    envToday: '2026-06-15',
  });

  const { completed, inProgress, needToImprove, backlog } = report.statusCounts;
  assert.equal(completed, 1);
  assert.equal(needToImprove, 1);
  assert.equal(inProgress, 1);
  assert.equal(completed + inProgress + needToImprove + backlog, CONTENT.exercises.length);
});

// ============================================================================
// 2. Unit tests: scorePrediction.ts
// ============================================================================

test('scorePrediction computes deterministic domain, milestone, and topActions', () => {
  const report = buildScorePredictionReport({
    content: CONTENT,
    calendarConfig: {
      ...defaultExamCalendarConfig(),
      killerShDate: '2026-07-10',
      exam1Date: '2026-07-20',
      targetScore: 85,
    },
    targetScore: 85,
    now: new Date('2026-07-01T10:00:00.000Z'),
    envToday: '2026-07-01',
  });

  assert.equal(report.passingScore, 66);
  assert.equal(report.targetScore, 85);
  assert.equal(report.confidence, 'low');
  assert.equal(report.domains.length, 5);
  assert.equal(report.exercises.length, CONTENT.exercises.length);
  assert.equal(report.mockExams.length, CONTENT.mockExams.length);
  assert.deepEqual(
    report.milestones.map((m) => m.label),
    ['Today', 'Killer.sh Simulation', 'CKA Exam 1'],
  );
  assert.ok(report.topActions.length > 0);
  // topActions must be sorted by estimatedGainPoints descending
  for (let i = 1; i < report.topActions.length; i++) {
    assert.ok(
      report.topActions[i - 1]!.estimatedGainPoints >= report.topActions[i]!.estimatedGainPoints,
    );
  }
});

// ============================================================================
// 3. HTTP integration tests: GET/PUT /api/study/calendar-planner & score-prediction
// ============================================================================

test('GET and PUT /api/study/calendar-planner enforce CSRF, validate bounds, and persist', async () => {
  const prevToday = process.env.CKA_PLANNER_TODAY;
  process.env.CKA_PLANNER_TODAY = '2026-07-01';

  const h = makeTestServer('2026-07-01T08:00:00.000Z');
  const alice = h.account('alice');
  const authHeaders = { cookie: alice.cookie };
  try {
    // GET defaults
    const getRes = await h.app.inject({ method: 'GET', url: '/api/study/calendar-planner', headers: authHeaders });
    assert.equal(getRes.statusCode, 200);
    assert.equal(getRes.json().today, '2026-07-01');
    assert.equal(getRes.json().coverageMode, 'selected_path');

    // GET invalid coverageMode -> 400 INVALID_COVERAGE_MODE
    const badMode = await h.app.inject({
      method: 'GET',
      url: '/api/study/calendar-planner?coverageMode=bogus',
      headers: authHeaders,
    });
    assert.equal(badMode.statusCode, 400);
    assert.equal(badMode.json().error, 'INVALID_COVERAGE_MODE');

    // PUT without Origin/Referer -> 403 CSRF_FORBIDDEN
    const noOrigin = await h.app.inject({
      method: 'PUT',
      url: '/api/study/calendar-planner',
      headers: { ...authHeaders },
      payload: { dailyMinutes: 120 },
    });
    assert.equal(noOrigin.statusCode, 403);
    assert.equal(noOrigin.json().error, 'CSRF_FORBIDDEN');

    // PUT invalid date order -> 400 INVALID_DATE_ORDER
    const badOrder = await h.app.inject({
      method: 'PUT',
      url: '/api/study/calendar-planner',
      headers: { ...authHeaders, origin: LOCAL_ORIGIN },
      payload: { killerShDate: '2026-08-10', exam1Date: '2026-08-01' },
    });
    assert.equal(badOrder.statusCode, 400);
    assert.equal(badOrder.json().error, 'INVALID_DATE_ORDER');

    // PUT invalid dailyMinutes -> 400 INVALID_DAILY_MINUTES
    const badMins = await h.app.inject({
      method: 'PUT',
      url: '/api/study/calendar-planner',
      headers: { ...authHeaders, origin: LOCAL_ORIGIN },
      payload: { dailyMinutes: 10 },
    });
    assert.equal(badMins.statusCode, 400);
    assert.equal(badMins.json().error, 'INVALID_DAILY_MINUTES');

    // PUT valid config -> 200 OK & persisted
    const putOk = await h.app.inject({
      method: 'PUT',
      url: '/api/study/calendar-planner',
      headers: { ...authHeaders, origin: LOCAL_ORIGIN },
      payload: {
        exam1Date: '2026-08-15',
        killerShDate: '2026-08-05',
        coverageMode: 'all_exercises',
        dailyMinutes: 120,
        includeWeekends: false,
        targetScore: 88,
      },
    });
    assert.equal(putOk.statusCode, 200);
    assert.equal(putOk.json().config.exam1Date, '2026-08-15');
    assert.equal(putOk.json().config.killerShDate, '2026-08-05');
    assert.equal(putOk.json().config.dailyMinutes, 120);
    assert.equal(putOk.json().config.includeWeekends, false);
    assert.equal(putOk.json().config.targetScore, 88);
    assert.equal(putOk.json().config.updatedAt, '2026-07-01T08:00:00.000Z');

    // GET /api/study/score-prediction defaults targetScore to persisted 88
    const predDefault = await h.app.inject({ method: 'GET', url: '/api/study/score-prediction', headers: authHeaders });
    assert.equal(predDefault.statusCode, 200);
    assert.equal(predDefault.json().targetScore, 88);

    // GET /api/study/score-prediction?targetScore=95 overrides targetScore
    const predOverride = await h.app.inject({
      method: 'GET',
      url: '/api/study/score-prediction?targetScore=95',
      headers: authHeaders,
    });
    assert.equal(predOverride.statusCode, 200);
    assert.equal(predOverride.json().targetScore, 95);

    // GET /api/study/score-prediction?targetScore=50 -> 400 INVALID_TARGET_SCORE
    const predBad = await h.app.inject({
      method: 'GET',
      url: '/api/study/score-prediction?targetScore=50',
      headers: authHeaders,
    });
    assert.equal(predBad.statusCode, 400);
    assert.equal(predBad.json().error, 'INVALID_TARGET_SCORE');
  } finally {
    if (prevToday === undefined) delete process.env.CKA_PLANNER_TODAY;
    else process.env.CKA_PLANNER_TODAY = prevToday;
    await h.close();
  }
});

test('planner and prediction require auth and isolate two authenticated accounts', async () => {
  const h = makeTestServer('2026-07-01T08:00:00.000Z');
  const alice = h.account('alice-isolated');
  const bob = h.account('bob-isolated');
  const headers = (cookie: string, origin?: string) => ({ cookie, ...(origin ? { origin } : {}) });
  try {
    for (const url of ['/api/study/calendar-planner', '/api/study/score-prediction']) {
      const unauth = await h.app.inject({ method: 'GET', url });
      assert.equal(unauth.statusCode, 401);
    }
    const put = await h.app.inject({ method: 'PUT', url: '/api/study/calendar-planner', headers: headers(alice.cookie, LOCAL_ORIGIN), payload: { dailyMinutes: 240, targetScore: 95 } });
    assert.equal(put.statusCode, 200);
    const alicePlan = await h.app.inject({ method: 'GET', url: '/api/study/calendar-planner', headers: headers(alice.cookie) });
    const bobPlan = await h.app.inject({ method: 'GET', url: '/api/study/calendar-planner', headers: headers(bob.cookie) });
    assert.equal(alicePlan.json().config.dailyMinutes, 240);
    assert.equal(bobPlan.json().config.dailyMinutes, 90);
    assert.equal(alicePlan.json().config.targetScore, 95);
    assert.equal(bobPlan.json().config.targetScore, 80);
    const alicePrediction = await h.app.inject({ method: 'GET', url: '/api/study/score-prediction', headers: headers(alice.cookie) });
    const bobPrediction = await h.app.inject({ method: 'GET', url: '/api/study/score-prediction', headers: headers(bob.cookie) });
    assert.equal(alicePrediction.json().targetScore, 95);
    assert.equal(bobPrediction.json().targetScore, 80);
    const bobPut = await h.app.inject({ method: 'PUT', url: '/api/study/calendar-planner', headers: headers(bob.cookie, LOCAL_ORIGIN), payload: { dailyMinutes: 30, targetScore: 70 } });
    assert.equal(bobPut.statusCode, 200);
    const aliceAfter = await h.app.inject({ method: 'GET', url: '/api/study/calendar-planner', headers: headers(alice.cookie) });
    assert.equal(aliceAfter.json().config.dailyMinutes, 240);
    assert.equal(aliceAfter.json().config.targetScore, 95);
  } finally {
    await h.close();
  }
});

test('study plan isolates accounts and never adopts ambiguous v1 ownerless profile state', async () => {
  const h = makeTestServer();
  const alice = h.account('plan-alice');
  const bob = h.account('plan-bob');
  const headers = (cookie: string) => ({ cookie });
  try {
    // A legacy v1 row is deliberately left ownerless. It must not become the
    // profile of either account merely because they are authenticated.
    h.store.setLearnerState('study:profile', { domainScores: { storage: 10 }, hoursRemaining: 1 });
    const legacyIgnored = await h.app.inject({ method: 'GET', url: '/api/study/plan?pathId=path-1', headers: headers(alice.cookie) });
    assert.equal(legacyIgnored.statusCode, 200);
    assert.equal(legacyIgnored.json().readiness, 'unknown');

    const aliceProfile = await h.app.inject({ method: 'PUT', url: '/api/study/profile', headers: { ...headers(alice.cookie), origin: LOCAL_ORIGIN }, payload: { domainScores: { storage: 10 }, hoursRemaining: 1 } });
    assert.equal(aliceProfile.statusCode, 200);
    const alicePlan = await h.app.inject({ method: 'GET', url: '/api/study/plan?pathId=path-1', headers: headers(alice.cookie) });
    const bobPlan = await h.app.inject({ method: 'GET', url: '/api/study/plan?pathId=path-1', headers: headers(bob.cookie) });
    assert.notEqual(alicePlan.json().readiness, bobPlan.json().readiness);
    assert.equal(bobPlan.json().readiness, 'unknown');

    // A newer scoped row for Bob wins within Bob's namespace and still cannot
    // affect Alice's already-scoped plan.
    await h.app.inject({ method: 'PUT', url: '/api/study/profile', headers: { ...headers(bob.cookie), origin: LOCAL_ORIGIN }, payload: { domainScores: { storage: 1 }, hoursRemaining: 100 } });
    const aliceAfter = await h.app.inject({ method: 'GET', url: '/api/study/plan?pathId=path-1', headers: headers(alice.cookie) });
    const bobAfter = await h.app.inject({ method: 'GET', url: '/api/study/plan?pathId=path-1', headers: headers(bob.cookie) });
    assert.equal(aliceAfter.json().readiness, alicePlan.json().readiness);
    assert.notEqual(bobAfter.json().readiness, aliceAfter.json().readiness);
  } finally {
    await h.close();
  }
});

// ============================================================================
// 4. Snapshot validation & Smart Merge for study:exam_calendar
// ============================================================================

test('snapshot.ts validates study:exam_calendar strictly and merges by latest updatedAt', () => {
  // Invalid date order in remote snapshot -> SnapshotCorruptError (409)
  const badSnapshot = makeRawSnapshotWithCalendar(
    JSON.stringify({
      exam1Date: '2026-08-01',
      killerShDate: '2026-08-10',
      coverageMode: 'selected_path',
      dailyMinutes: 90,
      includeWeekends: true,
      targetScore: 80,
      updatedAt: '2026-06-15T10:00:00.000Z',
    }),
  );
  assert.throws(() => parseAndVerifySnapshot(badSnapshot), SnapshotCorruptError);

  // An otherwise valid config cannot use a date-only or non-UTC updatedAt.
  const badTimestampSnapshot = makeRawSnapshotWithCalendar(
    JSON.stringify({
      exam1Date: null,
      killerShDate: null,
      coverageMode: 'selected_path',
      dailyMinutes: 90,
      includeWeekends: true,
      targetScore: 80,
      updatedAt: '2026-06-15',
    }),
  );
  assert.throws(() => parseAndVerifySnapshot(badTimestampSnapshot), SnapshotCorruptError);

  // Smart Merge: newer updatedAt wins; tie -> local wins
  const localSnap = buildSnapshot(
    {
      sessions: [],
      attempts: [],
      questionResults: [],
      learnerState: [
        {
          key: EXAM_CALENDAR_KEY,
          value: JSON.stringify({
            exam1Date: '2026-08-01',
            killerShDate: null,
            coverageMode: 'selected_path',
            dailyMinutes: 90,
            includeWeekends: true,
            targetScore: 80,
            updatedAt: '2026-06-15T10:00:00.000Z',
          }),
          updatedAt: '2026-06-15T10:00:00.000Z',
        },
      ],
    },
    '2026-06-15T10:00:00.000Z',
  );

  const remoteNewerSnap = buildSnapshot(
    {
      sessions: [],
      attempts: [],
      questionResults: [],
      learnerState: [
        {
          key: EXAM_CALENDAR_KEY,
          value: JSON.stringify({
            exam1Date: '2026-08-20',
            killerShDate: '2026-08-10',
            coverageMode: 'all_exercises',
            dailyMinutes: 120,
            includeWeekends: false,
            targetScore: 90,
            updatedAt: '2026-06-16T10:00:00.000Z',
          }),
          updatedAt: '2026-06-16T10:00:00.000Z',
        },
      ],
    },
    '2026-06-16T10:00:00.000Z',
  );

  const merged = mergeSnapshotData(localSnap.data, remoteNewerSnap.data);
  const mergedRow = merged.learnerState.find((r) => r.key === EXAM_CALENDAR_KEY);
  assert.ok(mergedRow);
  const parsed = JSON.parse(mergedRow.value) as ExamCalendarConfig;
  assert.equal(parsed.exam1Date, '2026-08-20');
  assert.equal(parsed.dailyMinutes, 120);
  assert.equal(parsed.targetScore, 90);
});
