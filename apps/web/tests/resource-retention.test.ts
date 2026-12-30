import test from 'node:test';
import assert from 'node:assert/strict';

import { formatRetentionDeadline, retentionMessage } from '../src/lib/resourceRetention.ts';
import type { ResourceRetentionWire } from '../src/lib/types.ts';

const base = (overrides: Partial<ResourceRetentionWire> = {}): ResourceRetentionWire => ({
  sessionKind: 'path',
  retentionHours: 48,
  status: 'scheduled',
  lastActivityAt: '2026-12-30T10:15:00.000Z',
  deletesAt: '2027-01-01T10:15:00.000Z',
  displayTimeZone: 'Asia/Jakarta',
  ...overrides,
});

test('formats the authoritative Path deadline exactly in Jakarta with an explicit WIB label', () => {
  const formatted = formatRetentionDeadline(base());
  assert.equal(formatted, 'Jan 1, 2027, 5:15 PM GMT+7');
  assert.match(`${formatted} (WIB)`, /Jan 1, 2027, 5:15 PM GMT\+7 \(WIB\)/);
});

test('renders Path and standalone paused/stopped windows from the API contract', () => {
  const path = retentionMessage(base());
  assert.equal(path.tone, 'warning');
  assert.match(path.text, /Path resources will be deleted after 48 hours/);
  const standalone = retentionMessage(base({ sessionKind: 'standalone', retentionHours: 24 }));
  assert.match(standalone.text, /standalone resources will be deleted after 24 hours/);
});

test('running/active retention is informational and never says deletion is scheduled', () => {
  const message = retentionMessage(base({ status: 'active', deletesAt: null }));
  assert.equal(message.tone, 'neutral');
  assert.match(message.text, /If paused or stopped/);
  assert.doesNotMatch(message.text, /deleted/);
  assert.equal(message.deadline, null);
});

test('recycled state is explicit without inventing a deadline', () => {
  const message = retentionMessage(base({ status: 'recycled', deletesAt: null }));
  assert.equal(message.tone, 'danger');
  assert.match(message.text, /recycle threshold/);
  assert.equal(message.deadline, null);
});
