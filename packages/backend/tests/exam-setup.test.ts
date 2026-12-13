/**
 * Exam prep tests.
 *
 * `prepareExamEnvironment` only needs `ClusterClient.shell`, so the whole task
 * runs against a fake client — no live cluster. The fake's `kubectl` throws, so
 * any accidental use of it fails loudly.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EXAM_PREP_STEPS,
  EXAM_PREP_STEP_COUNT,
  prepareExamEnvironment,
} from '../src/tasks/exam-setup.ts';
import type { CommandResult } from '../src/grader/types.ts';

function fakeClient(handler?: (script: string) => CommandResult) {
  const shellCalls: string[] = [];
  const client = {
    async shell(script: string) {
      shellCalls.push(script);
      return handler ? handler(script) : { code: 0, stdout: '', stderr: '' };
    },
    async kubectl() {
      throw new Error('kubectl should not be used by exam prep');
    },
  };
  return { client, shellCalls };
}

// ---------------------------------------------------------------------------
// Structural integrity
// ---------------------------------------------------------------------------

test('EXAM_PREP_STEPS has exactly 15 steps numbered 1..15 in order', () => {
  assert.equal(EXAM_PREP_STEPS.length, 15);
  assert.equal(EXAM_PREP_STEP_COUNT, EXAM_PREP_STEPS.length);
  assert.deepEqual(
    EXAM_PREP_STEPS.map((step) => step.questionNumber),
    Array.from({ length: 15 }, (_, i) => i + 1),
  );
  const numbers = new Set(EXAM_PREP_STEPS.map((step) => step.questionNumber));
  assert.equal(numbers.size, EXAM_PREP_STEPS.length);
});

test('every step has a title and a kubectl script', () => {
  for (const step of EXAM_PREP_STEPS) {
    assert.ok(step.title.length > 0, `question ${step.questionNumber} has a title`);
    assert.ok(step.script.trim().length > 0, `question ${step.questionNumber} has a script`);
    assert.ok(step.script.includes('kubectl'), `question ${step.questionNumber} uses kubectl`);
  }
});

test('Q1 seeds the broken payments-api CrashLoopBackOff scenario', () => {
  const q1 = EXAM_PREP_STEPS[0]!;
  assert.equal(q1.questionNumber, 1);
  assert.match(q1.script, /payments-api/);
  assert.match(q1.script, /prod/);
  assert.match(q1.script, /payments-api-config/);
});

// ---------------------------------------------------------------------------
// prepareExamEnvironment behaviour
// ---------------------------------------------------------------------------

test('a failing step is recorded and later steps still run', async () => {
  const { client, shellCalls } = fakeClient((script) =>
    script.includes('payments-api-config')
      ? { code: 1, stdout: '', stderr: 'boom: configmap missing' }
      : { code: 0, stdout: '', stderr: '' },
  );

  const report = await prepareExamEnvironment(client);

  assert.equal(report.steps.length, EXAM_PREP_STEPS.length);
  assert.equal(shellCalls.length, EXAM_PREP_STEPS.length);
  const failed = report.steps[0]!;
  assert.equal(failed.questionNumber, 1);
  assert.equal(failed.ok, false);
  assert.equal(failed.result.code, 1);
  assert.equal(failed.result.stderr, 'boom: configmap missing');
  // Every subsequent step still executed and succeeded.
  assert.ok(report.steps.slice(1).every((step) => step.ok));
});

test('report shape is stable across two consecutive runs', async () => {
  const first = await prepareExamEnvironment(fakeClient().client);
  const second = await prepareExamEnvironment(fakeClient().client);

  assert.deepEqual(Object.keys(first).sort(), Object.keys(second).sort());
  assert.equal(first.status, 'done');
  assert.equal(second.status, 'done');
  assert.equal(first.steps.length, second.steps.length);
  assert.equal(first.steps[0]!.command, second.steps[0]!.command);
});

test('preparation only uses shell, never kubectl', async () => {
  // The fake's kubectl throws, so reaching it would reject the promise here.
  const { client, shellCalls } = fakeClient();
  const report = await prepareExamEnvironment(client);

  assert.equal(shellCalls.length, EXAM_PREP_STEPS.length);
  assert.equal(report.status, 'done');
});

test('ok reflects whether every step succeeded', async () => {
  const allGood = await prepareExamEnvironment(fakeClient().client);
  assert.equal(allGood.ok, true);

  const oneBad = await prepareExamEnvironment(
    fakeClient((script) =>
      script.includes('payments-api-config')
        ? { code: 2, stdout: '', stderr: 'nope' }
        : { code: 0, stdout: '', stderr: '' },
    ).client,
  );
  assert.equal(oneBad.ok, false);
});

test('startedAt/finishedAt are ISO strings and ordered, using the injected clock', async () => {
  const times = [new Date('2024-05-01T10:00:00.000Z'), new Date('2024-05-01T10:00:05.000Z')];
  let index = 0;

  const report = await prepareExamEnvironment(fakeClient().client, EXAM_PREP_STEPS, {
    now: () => times[index++] ?? times[times.length - 1]!,
  });

  assert.equal(report.startedAt, '2024-05-01T10:00:00.000Z');
  assert.equal(report.finishedAt, '2024-05-01T10:00:05.000Z');
  assert.ok(!Number.isNaN(Date.parse(report.startedAt)));
  assert.ok(!Number.isNaN(Date.parse(report.finishedAt)));
  assert.ok(Date.parse(report.finishedAt) >= Date.parse(report.startedAt));
});
