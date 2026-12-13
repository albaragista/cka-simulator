/**
 * Per-task checklist rules: the client-side self-check boxes.
 *
 * These encode the invariants the UI leans on:
 *  - every task gets a stable position-path id and a matching depth,
 *  - nested steps flatten depth-first, in display order,
 *  - continuation lines fold into one readable line of text,
 *  - checking is immutable and only ever records checked ids.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  allChecked,
  allPassed,
  checkedCount,
  flattenTasks,
  nextUnlockedIndex,
  rowStates,
  toggleCheck,
} from '../src/lib/taskChecklist.ts';
import type { TaskStep, TaskVerifyResultWire } from '../src/lib/types.ts';

function step(text: string, overrides: Partial<TaskStep> = {}): TaskStep {
  return {
    marker: '',
    indent: 0,
    text,
    continuation: [],
    children: [],
    ...overrides,
  };
}

// --- 1. flat tree ----------------------------------------------------------

test('a flat task list becomes one row per task at depth 0', () => {
  const flat = flattenTasks([step('First'), step('Second'), step('Third')]);
  assert.deepEqual(
    flat.map((task) => task.id),
    ['0', '1', '2'],
  );
  assert.deepEqual(
    flat.map((task) => task.depth),
    [0, 0, 0],
  );
  assert.deepEqual(
    flat.map((task) => task.text),
    ['First', 'Second', 'Third'],
  );
});

// --- 2. nested tree --------------------------------------------------------

test('nested steps flatten depth-first with path ids and matching depth', () => {
  const tree: TaskStep[] = [
    step('Parent', {
      children: [
        step('Child', { children: [step('Grandchild')] }),
        step('Sibling child'),
      ],
    }),
    step('Second parent'),
  ];

  const flat = flattenTasks(tree);
  assert.deepEqual(
    flat.map((task) => task.id),
    ['0', '0.0', '0.0.0', '0.1', '1'],
  );
  assert.deepEqual(
    flat.map((task) => task.depth),
    [0, 1, 2, 1, 0],
  );
  assert.deepEqual(
    flat.map((task) => task.text),
    ['Parent', 'Child', 'Grandchild', 'Sibling child', 'Second parent'],
  );
});

test('ids are unique and stable across repeated calls', () => {
  const tree: TaskStep[] = [
    step('Parent', { children: [step('Child', { children: [step('Grandchild')] })] }),
    step('Second parent'),
  ];

  const first = flattenTasks(tree).map((task) => task.id);
  const second = flattenTasks(tree).map((task) => task.id);
  assert.equal(new Set(first).size, first.length);
  assert.deepEqual(second, first);
});

// --- 3. continuation lines -------------------------------------------------

test('continuation lines merge into one trimmed line of text', () => {
  const flat = flattenTasks([
    step('  Describe the pod  ', {
      continuation: ['and its node', '   ', 'then delete it   '],
    }),
  ]);
  assert.equal(flat[0]!.text, 'Describe the pod and its node then delete it');
});

test('a task with no continuation keeps its trimmed text', () => {
  const flat = flattenTasks([step('  Bare task  ')]);
  assert.equal(flat[0]!.text, 'Bare task');
});

// --- 4. toggleCheck --------------------------------------------------------

test('toggling an unchecked id records it in a new record', () => {
  const checked: Record<string, boolean> = {};
  const next = toggleCheck(checked, '0.1');

  assert.deepEqual(next, { '0.1': true });
  assert.notEqual(next, checked);
  assert.deepEqual(checked, {});
});

test('toggling a checked id removes the key', () => {
  const checked = { '0': true, '0.1': true };
  const next = toggleCheck(checked, '0');

  assert.deepEqual(next, { '0.1': true });
  assert.notEqual(next, checked);
  assert.deepEqual(checked, { '0': true, '0.1': true });
});

test('toggling twice returns to the original state without mutating input', () => {
  const checked = { '0': true };
  const there = toggleCheck(checked, '1');
  const back = toggleCheck(there, '1');

  assert.deepEqual(back, { '0': true });
  assert.deepEqual(checked, { '0': true });
  assert.deepEqual(there, { '0': true, '1': true });
});

// --- 5. checkedCount -------------------------------------------------------

test('checkedCount counts only the checked ids it was asked about', () => {
  const checked = { '0': true, '1': true };
  assert.equal(checkedCount(checked, ['0', '1', '2']), 2);
  assert.equal(checkedCount(checked, ['2']), 0);
});

test('checkedCount ignores unknown keys and unchecked entries', () => {
  const checked = { '0': true, '9': true, '2': false };
  assert.equal(checkedCount(checked, ['0', '2', '3']), 1);
  assert.equal(checkedCount({}, ['0', '1']), 0);
});

test('checkedCount counts duplicate ids once', () => {
  const checked = { '0': true };
  assert.equal(checkedCount(checked, ['0', '0', '0']), 1);
  assert.equal(checkedCount(checked, ['0', '1', '0', '1']), 1);
});

// --- 6. allChecked ---------------------------------------------------------

test('allChecked is false for an empty id list', () => {
  assert.equal(allChecked({}, []), false);
  assert.equal(allChecked({ '0': true }, []), false);
});

test('allChecked is false while any task is still unchecked', () => {
  assert.equal(allChecked({ '0': true }, ['0', '1']), false);
  assert.equal(allChecked({}, ['0']), false);
});

test('allChecked is true only when every task is checked', () => {
  assert.equal(allChecked({ '0': true, '0.1': true }, ['0', '0.1']), true);
  assert.equal(allChecked({ '0': true, '0.1': true, '1': true }, ['0', '0.1']), true);
});

// --- 7. server-verdict gating ----------------------------------------------

function verdict(index: number, passed: boolean): TaskVerifyResultWire {
  return { index, title: `task ${index}`, passed, command: 'kubectl', observed: '', expected: '' };
}

test('rowStates starts fresh with only the first row unlocked', () => {
  assert.deepEqual(rowStates({}, 3), ['idle', 'locked', 'locked']);
});

test('rowStates marks passed rows and keeps the next unpassed row idle', () => {
  assert.deepEqual(rowStates({ 0: verdict(0, true) }, 3), ['passed', 'idle', 'locked']);
  assert.deepEqual(rowStates({ 0: verdict(0, true), 1: verdict(1, true) }, 3), [
    'passed',
    'passed',
    'idle',
  ]);
  assert.deepEqual(
    rowStates({ 0: verdict(0, true), 1: verdict(1, true), 2: verdict(2, true) }, 3),
    ['passed', 'passed', 'passed'],
  );
});

test('rowStates keeps a failed row unlocked for retry and locks what follows', () => {
  assert.deepEqual(rowStates({ 0: verdict(0, true), 1: verdict(1, false) }, 3), [
    'passed',
    'failed',
    'locked',
  ]);
});

test('rowStates ignores a failed row when an earlier row has not passed', () => {
  assert.deepEqual(rowStates({ 1: verdict(1, false) }, 3), ['idle', 'locked', 'locked']);
});

test('rowStates returns no rows for a zero-length list', () => {
  assert.deepEqual(rowStates({}, 0), []);
});

test('allPassed is true only when every row has a passing verdict', () => {
  assert.equal(allPassed({}, 3), false);
  assert.equal(allPassed({ 0: verdict(0, true), 1: verdict(1, true) }, 3), false);
  assert.equal(
    allPassed({ 0: verdict(0, true), 1: verdict(1, true), 2: verdict(2, true) }, 3),
    true,
  );
  assert.equal(allPassed({}, 0), false);
});

test('nextUnlockedIndex walks forward and is null once all rows pass', () => {
  assert.equal(nextUnlockedIndex({}, 3), 0);
  assert.equal(nextUnlockedIndex({ 0: verdict(0, true) }, 3), 1);
  assert.equal(
    nextUnlockedIndex({ 0: verdict(0, true), 1: verdict(1, true), 2: verdict(2, true) }, 3),
    null,
  );
});
