import assert from 'node:assert/strict';
import test from 'node:test';

import { resourceRetentionFor } from '../src/resourceRetention.ts';

const lastActivityAt = '2026-12-30T10:00:00.000Z';

test('path sessions receive a 48-hour Jakarta-time retention contract', () => {
  const retention = resourceRetentionFor({
    status: 'paused',
    planPath: [1, 2, 3],
    lastActivityAt,
    nowMs: Date.parse('2026-12-31T10:00:00.000Z'),
  });

  assert.equal(retention.sessionKind, 'path');
  assert.equal(retention.retentionHours, 48);
  assert.equal(retention.status, 'scheduled');
  assert.equal(retention.deletesAt, '2027-01-01T10:00:00.000Z');
  assert.equal(retention.displayTimeZone, 'Asia/Jakarta');
});

test('standalone sessions recycle after 24 hours without affecting durable notes', () => {
  const retention = resourceRetentionFor({
    status: 'paused',
    lastActivityAt,
    nowMs: Date.parse('2026-12-31T10:00:01.000Z'),
  });

  assert.equal(retention.sessionKind, 'standalone');
  assert.equal(retention.retentionHours, 24);
  assert.equal(retention.status, 'recycled');
  assert.equal(retention.deletesAt, '2026-12-31T10:00:00.000Z');
});

test('running resources are not scheduled for deletion', () => {
  const retention = resourceRetentionFor({ status: 'running', lastActivityAt });
  assert.equal(retention.status, 'active');
  assert.equal(retention.deletesAt, null);
});
