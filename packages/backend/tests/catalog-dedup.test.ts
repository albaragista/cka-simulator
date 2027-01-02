import test from 'node:test';
import assert from 'node:assert/strict';

import { loadContent, resolveExerciseNumber } from '../src/content.ts';
import { buildServer } from '../src/server.ts';
import { SessionManager } from '../src/sessions.ts';

const content = loadContent();

test('content catalog keeps one canonical CRI-dockerd entry and resolves the legacy number', () => {
  const criDockerd = content.exercises.filter((exercise) => /cri-dockerd/i.test(exercise.title));
  assert.deepEqual(criDockerd.map((exercise) => exercise.number), [18]);
  assert.equal(content.byNumber.has(26), false);
  assert.equal(resolveExerciseNumber(26, content.aliases), 18);
  assert.equal(content.byNumber.get(resolveExerciseNumber(26, content.aliases))?.id, '18-cri-dockerd-setup');
});

test('GET /api/exercises exposes one canonical CRI-dockerd entry', async () => {
  const sessions = new SessionManager({ clusters: {} as never, content, makeClient: () => ({}) as never });
  const app = buildServer({
    content,
    sessions,
    terminalSandboxManager: {} as never,
    createPty: async () => ({}) as never,
  });
  try {
    const response = await app.inject({ method: 'GET', url: '/api/exercises' });
    assert.equal(response.statusCode, 200);
    const criDockerd = (response.json() as Array<{ number: number; title: string }>).filter((exercise) => /cri-dockerd/i.test(exercise.title));
    assert.deepEqual(criDockerd.map((exercise) => exercise.number), [18]);
  } finally {
    await app.close();
  }
});
