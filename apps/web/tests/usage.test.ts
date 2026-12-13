import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RESET_SCOPE_ORDER,
  buildResetScopes,
  formatResetOutcome,
  nextResetStep,
  requiresResetConfirm,
} from '../src/lib/usage.ts';

test('RESET_SCOPE_ORDER matches requested hierarchy: all > plan > history > sessions', () => {
  assert.deepEqual(RESET_SCOPE_ORDER, ['all', 'plan', 'history', 'sessions']);
});

test('buildResetScopes preserves requested order and collapses to [all] when all is ticked', () => {
  assert.deepEqual(buildResetScopes([]), []);
  assert.deepEqual(buildResetScopes(['sessions', 'plan']), ['plan', 'sessions']);
  assert.deepEqual(buildResetScopes(['history']), ['history']);
  assert.deepEqual(buildResetScopes(['plan', 'all', 'history']), ['all']);
});

test('full all and sessions resets cannot fire without the explicit confirm step', () => {
  assert.equal(requiresResetConfirm(['all']), true);
  assert.equal(requiresResetConfirm(['sessions']), true);
  assert.equal(requiresResetConfirm(['plan', 'history']), false);

  // Pressing Reset with 'all' enters 'confirming' and MUST NOT execute immediately.
  const firstPress = nextResetStep('idle', 'press', ['all']);
  assert.deepEqual(firstPress, { phase: 'confirming', execute: false, scopes: ['all'] });

  // Cancel returns to idle without executing.
  const cancelled = nextResetStep(firstPress.phase, 'cancel', ['all']);
  assert.deepEqual(cancelled, { phase: 'idle', execute: false, scopes: [] });

  // Confirm from idle (bypassing press) is rejected.
  assert.deepEqual(nextResetStep('idle', 'confirm', ['all']), {
    phase: 'idle',
    execute: false,
    scopes: [],
  });

  // Confirm after press executes ['all'] and resets phase to idle.
  const confirmed = nextResetStep(firstPress.phase, 'confirm', ['all']);
  assert.deepEqual(confirmed, { phase: 'idle', execute: true, scopes: ['all'] });
});

test('partial non-cluster selection maps directly to the expected resetState payload', () => {
  const step = nextResetStep('idle', 'press', ['history', 'plan']);
  assert.deepEqual(step, {
    phase: 'idle',
    execute: true,
    scopes: ['plan', 'history'],
  });
});

test('formatResetOutcome formats deleted counts and preserves cluster teardown warnings', () => {
  const out = formatResetOutcome({
    applied: ['sessions'],
    counts: { sessions: 2, attempts: 0 },
    warnings: ['failed to destroy session s1: docker unavailable'],
  });
  assert.equal(out.summary, 'Cleared 2 sessions.');
  assert.deepEqual(out.warnings, ['failed to destroy session s1: docker unavailable']);

  const empty = formatResetOutcome({ applied: ['plan'], counts: { learner_state: 0 } });
  assert.equal(empty.summary, 'Cleared nothing (already empty).');
  assert.deepEqual(empty.warnings, []);
});
