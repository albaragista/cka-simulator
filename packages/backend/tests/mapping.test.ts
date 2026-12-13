import assert from 'node:assert/strict';
import test from 'node:test';

import { loadContent } from '../src/content.ts';
import { buildServer } from '../src/server.ts';
import { summariseMapping } from '../src/summary.ts';
import type { AttemptRow } from '../src/store.ts';

test('summariseMapping aggregates practice labs and mock questions by domain and topic', () => {
  const exercises = [
    { number: 1, id: '01-pod-basics', title: 'Pod Basics', domain: 'workloads-scheduling' as const },
    { number: 2, id: '02-rbac', title: 'RBAC Roles', domain: 'cluster-architecture' as const },
  ];
  const mockExams = [
    {
      id: 'mock-1',
      title: 'Mock Exam 1',
      questions: [
        { id: 'q1', number: 1, title: 'Fix Pod Probe', domain: 'workloads-scheduling' as const },
        { id: 'q2', number: 2, title: 'Create NetworkPolicy', domain: 'services-networking' as const },
      ],
    },
  ];
  const attempts: AttemptRow[] = [
    {
      id: 'a1',
      sessionId: 's1',
      kind: 'exercise',
      exerciseNumber: 1,
      examId: null,
      domain: 'workloads-scheduling',
      score: 100,
      passed: 1,
      durationMs: 60_000,
      title: 'Pod Basics',
      startedAt: '2026-12-06T09:59:00Z',
      detail: {},
      submittedAt: '2026-12-06T10:00:00Z',
    },
    {
      id: 'a2',
      sessionId: 's2',
      kind: 'exam',
      exerciseNumber: null,
      examId: 'mock-1',
      domain: null,
      score: 80,
      passed: 1,
      durationMs: 120_000,
      title: 'Mock Exam 1',
      startedAt: '2026-12-06T10:58:00Z',
      detail: {},
      submittedAt: '2026-12-06T11:00:00Z',
    },
  ];

  const report = summariseMapping(exercises, mockExams, attempts);
  assert.equal(report.summary.practiceTotal, 2);
  assert.equal(report.summary.practicePassed, 1);
  assert.equal(report.summary.practiceCompletionPercent, 50);
  assert.equal(report.summary.mockTotal, 2);
  assert.equal(report.summary.mockPassed, 2);
  assert.equal(report.summary.mockCompletionPercent, 100);
  assert.equal(report.summary.overallCompletionPercent, 75);
  assert.equal(report.summary.domainsCovered, 2);

  const workloads = report.domains.find((d) => d.domain === 'workloads-scheduling');
  assert.ok(workloads);
  assert.equal(workloads.practiceCount, 1);
  assert.equal(workloads.practicePassed, 1);
  assert.equal(workloads.mockCount, 1);
  assert.equal(workloads.mockPassed, 1);
  assert.equal(workloads.completionPercent, 100);
});

test('summariseMapping handles empty attempts', () => {
  const report = summariseMapping([], [], []);
  assert.equal(report.summary.overallCompletionPercent, 0);
  assert.equal(report.summary.domainsCovered, 0);
  assert.equal(report.domains.length, 5);
});

test('GET /api/study/mapping and GET /api/changelog return 200 with valid payloads', async () => {
  const content = loadContent();
  const app = buildServer({ content, sessions: {} as never });
  try {
    const mappingRes = await app.inject({ method: 'GET', url: '/api/study/mapping' });
    assert.equal(mappingRes.statusCode, 200);
    const mappingBody = mappingRes.json();
    assert.ok(mappingBody.summary);
    assert.ok(Array.isArray(mappingBody.domains));
    assert.equal(mappingBody.domains.length, 5);

    const changelogRes = await app.inject({ method: 'GET', url: '/api/changelog' });
    assert.equal(changelogRes.statusCode, 200);
    const changelogBody = changelogRes.json();
    assert.equal(typeof changelogBody.content, 'string');
    assert.ok(changelogBody.content.includes('Changelog'));
  } finally {
    await app.close();
  }
});


test('GET and PUT /api/study/knowledge-read persist and deduplicate readIds', async () => {
  const content = loadContent();
  const state = new Map<string, unknown>();
  const fakeStore = {
    getLearnerState: <T>(key: string): T | null => (state.has(key) ? (state.get(key) as T) : null),
    setLearnerState: (key: string, value: unknown) => {
      state.set(key, value);
    },
  };
  const app = buildServer({
    content,
    sessions: {
      list: () => [],
      get: () => null,
      now: () => new Date(),
    } as unknown as Parameters<typeof buildServer>[0]['sessions'],
    store: fakeStore as unknown as Parameters<typeof buildServer>[0]['store'],
  });

  const initial = await app.inject({ method: 'GET', url: '/api/study/knowledge-read' });
  assert.equal(initial.statusCode, 200);
  assert.deepEqual(initial.json(), { readIds: [] });

  const saved = await app.inject({
    method: 'PUT',
    url: '/api/study/knowledge-read',
    payload: { readIds: ['lab-2', 'fund-architecture', 'lab-2'] },
  });
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(saved.json(), { readIds: ['fund-architecture', 'lab-2'] });

  const reload = await app.inject({ method: 'GET', url: '/api/study/knowledge-read' });
  assert.equal(reload.statusCode, 200);
  assert.deepEqual(reload.json(), { readIds: ['fund-architecture', 'lab-2'] });

  await app.close();
});


test('GET /api/prerequisites returns CLI checks plus Backend check and checkedAt', async () => {
  const content = loadContent();
  const app = buildServer({
    content,
    sessions: {
      list: () => [],
      get: () => null,
      now: () => new Date(),
      checkPrerequisites: async () => [
        { id: 'docker', label: 'Docker', ok: true, detail: 'v27.5.1' },
        { id: 'kind', label: 'kind', ok: true, detail: 'v0.27.0' },
        { id: 'kubectl', label: 'kubectl', ok: false, detail: 'not found' },
      ],
    } as unknown as Parameters<typeof buildServer>[0]['sessions'],
    store: {} as unknown as Parameters<typeof buildServer>[0]['store'],
  });

  const res = await app.inject({ method: 'GET', url: '/api/prerequisites' });
  assert.equal(res.statusCode, 200);
  const body = res.json() as {
    checks: Array<{ id: string; label: string; ok: boolean; detail: string }>;
    checkedAt: string;
  };
  assert.equal(body.checks.length, 4);
  assert.deepEqual(body.checks[0], { id: 'docker', label: 'Docker', ok: true, detail: 'v27.5.1' });
  assert.deepEqual(body.checks[2], { id: 'kubectl', label: 'kubectl', ok: false, detail: 'not found' });
  assert.equal(body.checks[3]?.id, 'backend');
  assert.equal(body.checks[3]?.ok, true);
  assert.ok(body.checks[3]?.detail.includes(`${content.exercises.length} labs`));
  assert.ok(!Number.isNaN(Date.parse(body.checkedAt)));

  await app.close();
});
