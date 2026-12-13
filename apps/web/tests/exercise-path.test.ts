/**
 * Exercise path rules: the study ladder built from `/api/exercises`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  exerciseDetail,
  hasLabYaml,
  hintLabel,
  labYamlBlocks,
  nextYamlPeekState,
  runnableExercises,
  setupCommands,
} from '../src/lib/exercises.ts';
import { sequenceNext, sequenceOrder, sequenceProgress } from '../src/lib/exercisePath.ts';
import type { ExerciseSummary } from '../src/lib/types.ts';

function exercise(number: number, overrides: Partial<ExerciseSummary> = {}): ExerciseSummary {
  return {
    number,
    id: `ex-${number}`,
    title: `Lab ${number}`,
    domain: 'storage',
    domainName: 'Storage',
    domainWeight: 0.1,
    runnable: 'direct',
    requirements: [],
    countsTowardWeight: true,
    summary: '',
    hints: [],
    setupBlocks: [],
    solution: { summary: '', prose: [], blocks: [] },
    tasks: [],
    taskText: [],
    gotchas: [],
    keyLearning: [],
    conventions: [],
    context: [],
    setupProse: [],
    verifyBlocks: [],
    cleanupBlocks: [],
    resources: [],
    taskChecks: [],
    ...overrides,
  };
}

test('not-on-kind labs are kept out of the runnable path', () => {
  const list = [exercise(1), exercise(2, { runnable: 'not-on-kind' }), exercise(3, { runnable: 'requires-setup' })];
  assert.deepEqual(
    runnableExercises(list).map((item) => item.number),
    [1, 3],
  );
});

test('a lab beyond the path has no detail', () => {
  const list = [exercise(1), exercise(2, { runnable: 'not-on-kind' })];
  assert.equal(exerciseDetail(list, 2), null);
  assert.equal(exerciseDetail(list, 99), null);
});

test('detail reports the 1-based position in the runnable path and hints in level order', () => {
  const list = [
    exercise(1),
    exercise(2, { runnable: 'not-on-kind' }),
    exercise(3, { hints: [{ level: 2, title: 'b', items: [], prose: [] }, { level: 1, title: 'a', items: [], prose: [] }] }),
  ];
  const detail = exerciseDetail(list, 3);
  assert.equal(detail?.position, 2);
  assert.equal(detail?.total, 2);
  assert.deepEqual(detail?.hints.map((hint) => hint.level), [1, 2]);
});

test('the last hint of a ladder is labelled as the full solution', () => {
  const hints = [{ level: 1 }, { level: 2 }, { level: 3 }];
  assert.equal(hintLabel(hints[0]!, 0, hints.length), 'Hint 1');
  assert.equal(hintLabel(hints[1]!, 1, hints.length), 'Hint 2');
  assert.equal(hintLabel(hints[2]!, 2, hints.length), 'Full solution');
  // A single-rung ladder stays a hint rather than pretending to be the solution.
  assert.equal(hintLabel({ level: 1 }, 0, 1), 'Hint 1');
});

test('only bash setup blocks become Run first commands', () => {
  const lab = exercise(4, {
    setupBlocks: [
      { lang: 'bash', content: 'kubectl create ns prod' },
      { lang: 'yaml', content: 'apiVersion: v1' },
      { lang: 'bash', content: '   ' },
      { lang: 'bash', content: 'kubectl apply -f app.yaml' },
    ],
  });
  assert.deepEqual(setupCommands(lab), ['kubectl create ns prod', 'kubectl apply -f app.yaml']);
});

// --- sequencing (lab-number order, not domain weight) -----------------------

test('sequenceOrder returns labs ascending by number regardless of input order', () => {
  const list = [exercise(3), exercise(1), exercise(2)];
  assert.deepEqual(
    sequenceOrder(list).map((item) => item.number),
    [1, 2, 3],
  );
});

test('sequenceNext from lab 1 goes to the first not-done lab with a greater number', () => {
  const list = [exercise(1), exercise(2), exercise(3), exercise(4)];
  // lab 1 done; next is lab 2, NOT a domain-weighted jump.
  assert.equal(sequenceNext(list, new Set([1]), 1)?.number, 2);
});

test('sequenceNext skips already-passed later labs', () => {
  const list = [exercise(1), exercise(2), exercise(3), exercise(4)];
  assert.equal(sequenceNext(list, new Set([2, 3]), 1)?.number, 4);
});

test('sequenceNext wraps to the earliest not-done lab once every later one is done', () => {
  const list = [exercise(1), exercise(2), exercise(3)];
  // On lab 3, only lab 1 is not done -> wrap back rather than stall.
  assert.equal(sequenceNext(list, new Set([2]), 3)?.number, 1);
});

test('sequenceNext is null once the whole ladder is done', () => {
  const list = [exercise(1), exercise(2), exercise(3)];
  assert.equal(sequenceNext(list, new Set([1, 2, 3]), 2), null);
});

test('sequenceProgress counts only passed labs', () => {
  const list = [exercise(1), exercise(2), exercise(3)];
  assert.deepEqual(sequenceProgress(list, new Set([1, 3])), { done: 2, total: 3 });
  assert.deepEqual(sequenceProgress(list, new Set()), { done: 0, total: 3 });
});

test('a lab without YAML blocks reports hasLabYaml=false so no empty YAML disclosure renders', () => {
  const noYaml = exercise(10, {
    solution: {
      summary: 'CLI-only lab',
      prose: ['Run kubectl get nodes'],
      blocks: [{ lang: 'bash', content: 'kubectl get nodes' }],
    },
  });
  assert.equal(hasLabYaml(noYaml), false);
  assert.deepEqual(labYamlBlocks(noYaml), []);

  const withYaml = exercise(1, {
    solution: {
      summary: 'Pod spec',
      prose: [],
      blocks: [{ lang: 'yaml', content: 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: web\nspec:\n  containers:\n  - name: nginx\n    image: nginx:1.27\n' }],
    },
  });
  assert.equal(hasLabYaml(withYaml), true);
  assert.match(labYamlBlocks(withYaml)[0]!.content, /image: nginx:1\.27/);
});

test('nextYamlPeekState enforces warning gate before revealing solution YAML', () => {
  assert.equal(nextYamlPeekState('collapsed', 'toggle'), 'warning');
  // Cannot jump from collapsed straight to revealed via confirm.
  assert.equal(nextYamlPeekState('collapsed', 'confirm'), 'collapsed');
  assert.equal(nextYamlPeekState('warning', 'cancel'), 'collapsed');
  assert.equal(nextYamlPeekState('warning', 'confirm'), 'revealed');
  assert.equal(nextYamlPeekState('revealed', 'toggle'), 'collapsed');
});
