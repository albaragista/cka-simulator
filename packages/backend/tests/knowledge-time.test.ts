/**
 * Unit and HTTP integration tests for the Knowledge Reading Running Timer:
 * - GET /api/study/knowledge-time (+ CKA_KNOWLEDGE_IDLE_MS override)
 * - POST /api/study/knowledge-time/tick (accumulation, validation, caps, CSRF)
 * - PATCH /api/study/knowledge-time/settings (validation, persistence, CSRF)
 * - GET /api/usage & summariseUsage (knowledgeMinutes & knowledgeHours)
 * - snapshot.ts strict validation & deterministic Smart Merge
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadContent } from '../src/content.ts';
import { buildServer } from '../src/server.ts';
import { openStore } from '../src/store.ts';
import { summariseUsage } from '../src/summary.ts';
import {
  KNOWLEDGE_READING_TIME_KEY,
  MAX_KNOWLEDGE_DAYS,
  MAX_KNOWLEDGE_ENTRIES,
  type KnowledgeReadingTime,
  validateKnowledgeReadingTime,
} from '../src/knowledgeTime.ts';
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
  const dir = mkdtempSync(join(tmpdir(), 'cka-kt-'));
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
  });

  return {
    app,
    store,
    dbPath,
    setNow(iso: string) {
      nowMs = Date.parse(iso);
    },
    advanceMs(ms: number) {
      nowMs += ms;
    },
    async close() {
      await app.close();
      store.close();
    },
  };
}

function makeRawSnapshotWithKnowledgeTime(
  rawValue: string,
  updatedAt = '2026-06-15T10:00:00.000Z',
): string {
  const data: SyncSnapshotData = {
    sessions: [],
    attempts: [],
    questionResults: [],
    learnerState: [
      {
        key: KNOWLEDGE_READING_TIME_KEY,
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
// 1. GET /api/study/knowledge-time & CKA_KNOWLEDGE_IDLE_MS override
// ============================================================================

test('GET /api/study/knowledge-time returns defaults when absent and honors CKA_KNOWLEDGE_IDLE_MS', async () => {
  const prevEnv = process.env.CKA_KNOWLEDGE_IDLE_MS;
  delete process.env.CKA_KNOWLEDGE_IDLE_MS;

  const h = makeTestServer();
  try {
    const res = await h.app.inject({ method: 'GET', url: '/api/study/knowledge-time' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      totalMs: 0,
      byEntryMs: {},
      byDayMs: {},
      idleTimeoutMs: 300000,
      updatedAt: null,
      effectiveIdleTimeoutMs: 300000,
    });

    // Positive integer env override applies only to effectiveIdleTimeoutMs
    process.env.CKA_KNOWLEDGE_IDLE_MS = '15000';
    const overrideRes = await h.app.inject({ method: 'GET', url: '/api/study/knowledge-time' });
    assert.equal(overrideRes.statusCode, 200);
    assert.equal(overrideRes.json().idleTimeoutMs, 300000);
    assert.equal(overrideRes.json().effectiveIdleTimeoutMs, 15000);

    // Invalid env overrides fall back to persisted idleTimeoutMs
    for (const invalid of ['', '0', '-5000', '12.5', 'not-a-number', '100ms']) {
      process.env.CKA_KNOWLEDGE_IDLE_MS = invalid;
      const fallbackRes = await h.app.inject({ method: 'GET', url: '/api/study/knowledge-time' });
      assert.equal(fallbackRes.statusCode, 200);
      assert.equal(fallbackRes.json().effectiveIdleTimeoutMs, 300000, `invalid env "${invalid}"`);
    }
  } finally {
    if (prevEnv === undefined) delete process.env.CKA_KNOWLEDGE_IDLE_MS;
    else process.env.CKA_KNOWLEDGE_IDLE_MS = prevEnv;
    await h.close();
  }
});

// ============================================================================
// 2. POST /api/study/knowledge-time/tick (accumulation, bounds, caps, CSRF)
// ============================================================================

test('POST /api/study/knowledge-time/tick accumulates time, derives Asia/Shanghai day, and persists across restart', async () => {
  const prevEnv = process.env.CKA_KNOWLEDGE_IDLE_MS;
  delete process.env.CKA_KNOWLEDGE_IDLE_MS;

  // 2026-06-15T16:30:00.000Z is 2026-06-16 00:30:00 in Asia/Shanghai (UTC+8).
  const h = makeTestServer('2026-06-15T16:30:00.000Z');
  try {
    // Tick 1: with entryId, omitted day -> derived Asia/Shanghai day = 2026-06-16
    const r1 = await h.app.inject({
      method: 'POST',
      url: '/api/study/knowledge-time/tick',
      headers: { origin: LOCAL_ORIGIN },
      payload: { deltaMs: 15_000, entryId: 'pods.basics_1-a' },
    });
    assert.equal(r1.statusCode, 200);
    assert.deepEqual(r1.json(), {
      totalMs: 15_000,
      byEntryMs: { 'pods.basics_1-a': 15_000 },
      byDayMs: { '2026-06-16': 15_000 },
      idleTimeoutMs: 300000,
      updatedAt: '2026-06-15T16:30:00.000Z',
      effectiveIdleTimeoutMs: 300000,
    });

    // Tick 2: same entryId, explicit day, Referer-only localhost CSRF, max boundary 60_000
    h.advanceMs(60_000);
    const r2 = await h.app.inject({
      method: 'POST',
      url: '/api/study/knowledge-time/tick',
      headers: { referer: 'http://127.0.0.1:5173/knowledge' },
      payload: { deltaMs: 60_000, entryId: 'pods.basics_1-a', day: '2026-06-15' },
    });
    assert.equal(r2.statusCode, 200);
    assert.deepEqual(r2.json(), {
      totalMs: 75_000,
      byEntryMs: { 'pods.basics_1-a': 75_000 },
      byDayMs: { '2026-06-16': 15_000, '2026-06-15': 60_000 },
      idleTimeoutMs: 300000,
      updatedAt: '2026-06-15T16:31:00.000Z',
      effectiveIdleTimeoutMs: 300000,
    });

    // Tick 3: omitted entryId + min boundary deltaMs = 1
    h.advanceMs(1_000);
    const r3 = await h.app.inject({
      method: 'POST',
      url: '/api/study/knowledge-time/tick',
      headers: { origin: 'http://127.0.0.1:4173' },
      payload: { deltaMs: 1 },
    });
    assert.equal(r3.statusCode, 200);
    assert.deepEqual(r3.json(), {
      totalMs: 75_001,
      byEntryMs: { 'pods.basics_1-a': 75_000 },
      byDayMs: { '2026-06-16': 15_001, '2026-06-15': 60_000 },
      idleTimeoutMs: 300000,
      updatedAt: '2026-06-15T16:31:01.000Z',
      effectiveIdleTimeoutMs: 300000,
    });

    // Tick 4: Object.prototype property name like "toString" does not corrupt accumulation
    h.advanceMs(5_000);
    const r4 = await h.app.inject({
      method: 'POST',
      url: '/api/study/knowledge-time/tick',
      headers: { origin: LOCAL_ORIGIN },
      payload: { deltaMs: 5_000, entryId: 'toString' },
    });
    assert.equal(r4.statusCode, 200);
    assert.equal(r4.json().byEntryMs.toString, 5_000);

    // Persisted state survives store reopen
    const reopened = openStore(h.dbPath);
    try {
      const persisted = reopened.getLearnerState<KnowledgeReadingTime>(KNOWLEDGE_READING_TIME_KEY);
      assert.equal(persisted?.totalMs, 80_001);
      assert.equal(persisted?.byEntryMs['pods.basics_1-a'], 75_000);
      assert.equal(persisted?.byEntryMs.toString, 5_000);
    } finally {
      reopened.close();
    }
  } finally {
    if (prevEnv === undefined) delete process.env.CKA_KNOWLEDGE_IDLE_MS;
    else process.env.CKA_KNOWLEDGE_IDLE_MS = prevEnv;
    await h.close();
  }
});

test('POST /api/study/knowledge-time/tick enforces CSRF and 400 validation bounds', async () => {
  const h = makeTestServer();
  try {
    // Missing Origin/Referer -> 403
    const noOrigin = await h.app.inject({
      method: 'POST',
      url: '/api/study/knowledge-time/tick',
      payload: { deltaMs: 1000 },
    });
    assert.equal(noOrigin.statusCode, 403);
    assert.equal(noOrigin.json().error, 'CSRF_FORBIDDEN');

    // Disallowed external Origin -> 403
    const evilOrigin = await h.app.inject({
      method: 'POST',
      url: '/api/study/knowledge-time/tick',
      headers: { origin: 'https://evil.example' },
      payload: { deltaMs: 1000 },
    });
    assert.equal(evilOrigin.statusCode, 403);
    assert.equal(evilOrigin.json().error, 'CSRF_FORBIDDEN');

    // Invalid deltaMs -> 400 INVALID_DELTA
    for (const deltaMs of [0, -1, -5000, 60_001, 1.5, '1000', null, undefined]) {
      const res = await h.app.inject({
        method: 'POST',
        url: '/api/study/knowledge-time/tick',
        headers: { origin: LOCAL_ORIGIN },
        payload: { deltaMs },
      });
      assert.equal(res.statusCode, 400, `expected 400 for deltaMs=${String(deltaMs)}`);
      assert.equal(res.json().error, 'INVALID_DELTA');
    }

    // Invalid entryId -> 400 INVALID_ENTRY_ID
    const invalidEntryIds: unknown[] = [
      '',
      'a'.repeat(129),
      'bad space',
      '../etc/passwd',
      '__proto__',
      'constructor',
      'prototype',
      123,
      null,
    ];
    for (const entryId of invalidEntryIds) {
      const res = await h.app.inject({
        method: 'POST',
        url: '/api/study/knowledge-time/tick',
        headers: { origin: LOCAL_ORIGIN },
        payload: { deltaMs: 1000, entryId },
      });
      assert.equal(res.statusCode, 400, `expected 400 for entryId=${String(entryId)}`);
      assert.equal(res.json().error, 'INVALID_ENTRY_ID');
    }

    // Invalid day -> 400 INVALID_DAY
    for (const day of ['', '2026-6-1', '2026/06/15', '2026-06-15T00:00:00Z', 'not-a-day', 20260615, null]) {
      const res = await h.app.inject({
        method: 'POST',
        url: '/api/study/knowledge-time/tick',
        headers: { origin: LOCAL_ORIGIN },
        payload: { deltaMs: 1000, day },
      });
      assert.equal(res.statusCode, 400, `expected 400 for day=${String(day)}`);
      assert.equal(res.json().error, 'INVALID_DAY');
    }

    // State remains completely untouched after rejected requests
    const getRes = await h.app.inject({ method: 'GET', url: '/api/study/knowledge-time' });
    assert.equal(getRes.json().totalMs, 0);
  } finally {
    await h.close();
  }
});

test('POST /api/study/knowledge-time/tick enforces byEntryMs (500) and byDayMs (3650) cardinality caps', async () => {
  const h = makeTestServer();
  try {
    // Seed exactly 500 entries
    const byEntryMs: Record<string, number> = {};
    for (let i = 0; i < MAX_KNOWLEDGE_ENTRIES; i++) {
      byEntryMs[`entry-${i}`] = 1000;
    }
    h.store.setLearnerState(KNOWLEDGE_READING_TIME_KEY, {
      totalMs: MAX_KNOWLEDGE_ENTRIES * 1000,
      byEntryMs,
      byDayMs: { '2026-06-15': MAX_KNOWLEDGE_ENTRIES * 1000 },
      idleTimeoutMs: 300000,
      updatedAt: '2026-06-15T09:00:00.000Z',
    });

    // Updating an existing entry succeeds
    const existingOk = await h.app.inject({
      method: 'POST',
      url: '/api/study/knowledge-time/tick',
      headers: { origin: LOCAL_ORIGIN },
      payload: { deltaMs: 500, entryId: 'entry-0', day: '2026-06-15' },
    });
    assert.equal(existingOk.statusCode, 200);
    assert.equal(existingOk.json().byEntryMs['entry-0'], 1500);

    // Adding a 501st distinct entry fails with 400 and rolls back cleanly
    const capFail = await h.app.inject({
      method: 'POST',
      url: '/api/study/knowledge-time/tick',
      headers: { origin: LOCAL_ORIGIN },
      payload: { deltaMs: 500, entryId: 'entry-overflow', day: '2026-06-15' },
    });
    assert.equal(capFail.statusCode, 400);
    assert.equal(capFail.json().error, 'ENTRY_CAP_EXCEEDED');
    const afterEntryFail = await h.app.inject({ method: 'GET', url: '/api/study/knowledge-time' });
    assert.equal(Object.keys(afterEntryFail.json().byEntryMs).length, MAX_KNOWLEDGE_ENTRIES);
    assert.equal(afterEntryFail.json().totalMs, MAX_KNOWLEDGE_ENTRIES * 1000 + 500);

    // Seed exactly 3650 days
    const byDayMs: Record<string, number> = {};
    const baseUtc = Date.UTC(2016, 0, 1);
    for (let i = 0; i < MAX_KNOWLEDGE_DAYS; i++) {
      const dayKey = new Date(baseUtc + i * 86_400_000).toISOString().slice(0, 10);
      byDayMs[dayKey] = 1000;
    }
    const existingDay = Object.keys(byDayMs)[0]!;
    h.store.setLearnerState(KNOWLEDGE_READING_TIME_KEY, {
      totalMs: MAX_KNOWLEDGE_DAYS * 1000,
      byEntryMs: {},
      byDayMs,
      idleTimeoutMs: 300000,
      updatedAt: '2026-06-15T09:00:00.000Z',
    });

    // Updating an existing day succeeds
    const existingDayOk = await h.app.inject({
      method: 'POST',
      url: '/api/study/knowledge-time/tick',
      headers: { origin: LOCAL_ORIGIN },
      payload: { deltaMs: 250, day: existingDay },
    });
    assert.equal(existingDayOk.statusCode, 200);
    assert.equal(existingDayOk.json().byDayMs[existingDay], 1250);

    // Adding a 3651st distinct day fails with 400
    const dayCapFail = await h.app.inject({
      method: 'POST',
      url: '/api/study/knowledge-time/tick',
      headers: { origin: LOCAL_ORIGIN },
      payload: { deltaMs: 250, day: '2035-01-01' },
    });
    assert.equal(dayCapFail.statusCode, 400);
    assert.equal(dayCapFail.json().error, 'DAY_CAP_EXCEEDED');
  } finally {
    await h.close();
  }
});

// ============================================================================
// 3. PATCH /api/study/knowledge-time/settings
// ============================================================================

test('PATCH /api/study/knowledge-time/settings validates idleTimeoutMs, enforces CSRF, and preserves totals', async () => {
  const prevEnv = process.env.CKA_KNOWLEDGE_IDLE_MS;
  delete process.env.CKA_KNOWLEDGE_IDLE_MS;

  const h = makeTestServer('2026-06-15T10:00:00.000Z');
  try {
    // Seed a tick first
    await h.app.inject({
      method: 'POST',
      url: '/api/study/knowledge-time/tick',
      headers: { origin: LOCAL_ORIGIN },
      payload: { deltaMs: 12_000, entryId: 'rbac', day: '2026-06-15' },
    });

    // Missing CSRF -> 403
    const csrfFail = await h.app.inject({
      method: 'PATCH',
      url: '/api/study/knowledge-time/settings',
      payload: { idleTimeoutMs: 600000 },
    });
    assert.equal(csrfFail.statusCode, 403);
    assert.equal(csrfFail.json().error, 'CSRF_FORBIDDEN');

    // Invalid idleTimeoutMs -> 400 INVALID_IDLE_TIMEOUT
    for (const invalid of [0, 120000, 900000, '600000', null, undefined]) {
      const bad = await h.app.inject({
        method: 'PATCH',
        url: '/api/study/knowledge-time/settings',
        headers: { origin: LOCAL_ORIGIN },
        payload: { idleTimeoutMs: invalid },
      });
      assert.equal(bad.statusCode, 400, `expected 400 for idleTimeoutMs=${String(invalid)}`);
      assert.equal(bad.json().error, 'INVALID_IDLE_TIMEOUT');
    }

    // Valid switch to 600000
    h.advanceMs(30_000);
    const set600 = await h.app.inject({
      method: 'PATCH',
      url: '/api/study/knowledge-time/settings',
      headers: { origin: LOCAL_ORIGIN },
      payload: { idleTimeoutMs: 600000 },
    });
    assert.equal(set600.statusCode, 200);
    assert.deepEqual(set600.json(), {
      totalMs: 12_000,
      byEntryMs: { rbac: 12_000 },
      byDayMs: { '2026-06-15': 12_000 },
      idleTimeoutMs: 600000,
      updatedAt: '2026-06-15T10:00:30.000Z',
      effectiveIdleTimeoutMs: 600000,
    });

    // Valid switch back to 300000 with env override active
    process.env.CKA_KNOWLEDGE_IDLE_MS = '25000';
    h.advanceMs(30_000);
    const set300 = await h.app.inject({
      method: 'PATCH',
      url: '/api/study/knowledge-time/settings',
      headers: { origin: LOCAL_ORIGIN },
      payload: { idleTimeoutMs: 300000 },
    });
    assert.equal(set300.statusCode, 200);
    assert.equal(set300.json().idleTimeoutMs, 300000);
    assert.equal(set300.json().effectiveIdleTimeoutMs, 25000);
    assert.equal(set300.json().totalMs, 12_000);
  } finally {
    if (prevEnv === undefined) delete process.env.CKA_KNOWLEDGE_IDLE_MS;
    else process.env.CKA_KNOWLEDGE_IDLE_MS = prevEnv;
    await h.close();
  }
});

// ============================================================================
// 4. GET /api/usage & summariseUsage knowledgeMinutes / knowledgeHours
// ============================================================================

test('summariseUsage computes knowledgeMinutes and knowledgeHours accurately', () => {
  const zero = summariseUsage([], []);
  assert.equal(zero.totals.knowledgeMinutes, 0);
  assert.equal(zero.totals.knowledgeHours, 0);

  // 90 minutes = 5,400,000 ms -> 90 min, 1.5 hr
  const ninetyMin = summariseUsage([], [], undefined, 5_400_000);
  assert.equal(ninetyMin.totals.knowledgeMinutes, 90);
  assert.equal(ninetyMin.totals.knowledgeHours, 1.5);

  // 65 minutes = 3,900,000 ms -> 65 min, 1.1 hr (round1)
  const sixtyFiveMin = summariseUsage([], [], undefined, 3_900_000);
  assert.equal(sixtyFiveMin.totals.knowledgeMinutes, 65);
  assert.equal(sixtyFiveMin.totals.knowledgeHours, 1.1);
});

test('GET /api/usage exposes knowledgeMinutes and knowledgeHours from persisted reading time', async () => {
  const h = makeTestServer();
  try {
    const initial = await h.app.inject({ method: 'GET', url: '/api/usage' });
    assert.equal(initial.statusCode, 200);
    assert.equal(initial.json().totals.knowledgeMinutes, 0);
    assert.equal(initial.json().totals.knowledgeHours, 0);

    // Accumulate 90,000 ms (1.5 min -> rounds to 2 min, 0.0 hr) via two ticks
    await h.app.inject({
      method: 'POST',
      url: '/api/study/knowledge-time/tick',
      headers: { origin: LOCAL_ORIGIN },
      payload: { deltaMs: 60_000, entryId: 'etcd', day: '2026-06-15' },
    });
    await h.app.inject({
      method: 'POST',
      url: '/api/study/knowledge-time/tick',
      headers: { origin: LOCAL_ORIGIN },
      payload: { deltaMs: 30_000, entryId: 'etcd', day: '2026-06-15' },
    });

    const afterTicks = await h.app.inject({ method: 'GET', url: '/api/usage' });
    assert.equal(afterTicks.statusCode, 200);
    assert.equal(afterTicks.json().totals.knowledgeMinutes, 2);
    assert.equal(afterTicks.json().totals.knowledgeHours, 0);

    // Seed 5,400,000 ms (90 min = 1.5 hr)
    h.store.setLearnerState(KNOWLEDGE_READING_TIME_KEY, {
      totalMs: 5_400_000,
      byEntryMs: { etcd: 5_400_000 },
      byDayMs: { '2026-06-15': 5_400_000 },
      idleTimeoutMs: 300000,
      updatedAt: '2026-06-15T11:00:00.000Z',
    });
    const afterLarge = await h.app.inject({ method: 'GET', url: '/api/usage' });
    assert.equal(afterLarge.statusCode, 200);
    assert.equal(afterLarge.json().totals.knowledgeMinutes, 90);
    assert.equal(afterLarge.json().totals.knowledgeHours, 1.5);
  } finally {
    await h.close();
  }
});

// ============================================================================
// 5. snapshot.ts strict validation & Smart Merge for study:knowledge_reading_time
// ============================================================================

test('parseAndVerifySnapshot validates study:knowledge_reading_time strictly', () => {
  // Valid payload passes
  const validPayload: KnowledgeReadingTime = {
    totalMs: 120_000,
    byEntryMs: { 'networking.dns': 70_000, 'storage_pv': 50_000 },
    byDayMs: { '2026-06-14': 50_000, '2026-06-15': 70_000 },
    idleTimeoutMs: 600000,
    updatedAt: '2026-06-15T10:00:00.000Z',
  };
  const validSnap = parseAndVerifySnapshot(makeRawSnapshotWithKnowledgeTime(JSON.stringify(validPayload)));
  assert.equal(validSnap.data.learnerState.length, 1);

  // Valid default payload with updatedAt: null passes
  const nullUpdatedSnap = parseAndVerifySnapshot(
    makeRawSnapshotWithKnowledgeTime(
      JSON.stringify({
        totalMs: 0,
        byEntryMs: {},
        byDayMs: {},
        idleTimeoutMs: 300000,
        updatedAt: null,
      }),
    ),
  );
  assert.equal(nullUpdatedSnap.data.learnerState.length, 1);

  // Reject invalid totalMs
  for (const totalMs of [-1, 12.5, '100', null]) {
    assert.throws(
      () =>
        parseAndVerifySnapshot(
          makeRawSnapshotWithKnowledgeTime(
            JSON.stringify({
              totalMs,
              byEntryMs: {},
              byDayMs: {},
              idleTimeoutMs: 300000,
              updatedAt: null,
            }),
          ),
        ),
      SnapshotCorruptError,
      `expected SnapshotCorruptError for totalMs=${String(totalMs)}`,
    );
  }

  // Reject invalid idleTimeoutMs
  for (const idleTimeoutMs of [0, 120000, 900000, '300000', null]) {
    assert.throws(
      () =>
        parseAndVerifySnapshot(
          makeRawSnapshotWithKnowledgeTime(
            JSON.stringify({
              totalMs: 0,
              byEntryMs: {},
              byDayMs: {},
              idleTimeoutMs,
              updatedAt: null,
            }),
          ),
        ),
      SnapshotCorruptError,
      `expected SnapshotCorruptError for idleTimeoutMs=${String(idleTimeoutMs)}`,
    );
  }

  // Reject non-plain objects for byEntryMs / byDayMs
  for (const badMap of [[], null, 'str', 42]) {
    assert.throws(
      () =>
        parseAndVerifySnapshot(
          makeRawSnapshotWithKnowledgeTime(
            JSON.stringify({
              totalMs: 0,
              byEntryMs: badMap,
              byDayMs: {},
              idleTimeoutMs: 300000,
              updatedAt: null,
            }),
          ),
        ),
      SnapshotCorruptError,
    );
    assert.throws(
      () =>
        parseAndVerifySnapshot(
          makeRawSnapshotWithKnowledgeTime(
            JSON.stringify({
              totalMs: 0,
              byEntryMs: {},
              byDayMs: badMap,
              idleTimeoutMs: 300000,
              updatedAt: null,
            }),
          ),
        ),
      SnapshotCorruptError,
    );
  }

  // Reject dangerous keys in JSON and direct objects (__proto__, constructor, prototype)
  for (const dangerous of ['__proto__', 'constructor', 'prototype']) {
    const rawJson = `{"totalMs":1000,"byEntryMs":{"${dangerous}":1000},"byDayMs":{},"idleTimeoutMs":300000,"updatedAt":null}`;
    assert.throws(
      () => parseAndVerifySnapshot(makeRawSnapshotWithKnowledgeTime(rawJson)),
      SnapshotCorruptError,
      `expected SnapshotCorruptError for dangerous key ${dangerous}`,
    );

    const directMap: Record<string, number> = {};
    Object.defineProperty(directMap, dangerous, { value: 1000, enumerable: true });
    assert.throws(() =>
      validateKnowledgeReadingTime({
        totalMs: 1000,
        byEntryMs: directMap,
        byDayMs: {},
        idleTimeoutMs: 300000,
        updatedAt: null,
      }),
    );
  }

  // Reject invalid keys and negative/float map values
  assert.throws(
    () =>
      parseAndVerifySnapshot(
        makeRawSnapshotWithKnowledgeTime(
          JSON.stringify({
            totalMs: 1000,
            byEntryMs: { 'invalid/key': 1000 },
            byDayMs: {},
            idleTimeoutMs: 300000,
            updatedAt: null,
          }),
        ),
      ),
    SnapshotCorruptError,
  );
  assert.throws(
    () =>
      parseAndVerifySnapshot(
        makeRawSnapshotWithKnowledgeTime(
          JSON.stringify({
            totalMs: 1000,
            byEntryMs: {},
            byDayMs: { '2026-6-1': 1000 },
            idleTimeoutMs: 300000,
            updatedAt: null,
          }),
        ),
      ),
    SnapshotCorruptError,
  );
  assert.throws(
    () =>
      parseAndVerifySnapshot(
        makeRawSnapshotWithKnowledgeTime(
          JSON.stringify({
            totalMs: 1000,
            byEntryMs: { valid: -5 },
            byDayMs: {},
            idleTimeoutMs: 300000,
            updatedAt: null,
          }),
        ),
      ),
    SnapshotCorruptError,
  );
  assert.throws(
    () =>
      parseAndVerifySnapshot(
        makeRawSnapshotWithKnowledgeTime(
          JSON.stringify({
            totalMs: 1000,
            byEntryMs: {},
            byDayMs: { '2026-06-15': 1.5 },
            idleTimeoutMs: 300000,
            updatedAt: null,
          }),
        ),
      ),
    SnapshotCorruptError,
  );

  // Reject cardinality > 500 for byEntryMs
  const tooManyEntries: Record<string, number> = {};
  for (let i = 0; i <= MAX_KNOWLEDGE_ENTRIES; i++) {
    tooManyEntries[`e-${i}`] = 100;
  }
  assert.throws(
    () =>
      parseAndVerifySnapshot(
        makeRawSnapshotWithKnowledgeTime(
          JSON.stringify({
            totalMs: 50_100,
            byEntryMs: tooManyEntries,
            byDayMs: {},
            idleTimeoutMs: 300000,
            updatedAt: null,
          }),
        ),
      ),
    SnapshotCorruptError,
  );

  // Reject cardinality > 3650 for byDayMs
  const tooManyDays: Record<string, number> = {};
  const baseUtc = Date.UTC(2016, 0, 1);
  for (let i = 0; i <= MAX_KNOWLEDGE_DAYS; i++) {
    const day = new Date(baseUtc + i * 86_400_000).toISOString().slice(0, 10);
    tooManyDays[day] = 100;
  }
  assert.throws(
    () =>
      parseAndVerifySnapshot(
        makeRawSnapshotWithKnowledgeTime(
          JSON.stringify({
            totalMs: 365_100,
            byEntryMs: {},
            byDayMs: tooManyDays,
            idleTimeoutMs: 300000,
            updatedAt: null,
          }),
        ),
      ),
    SnapshotCorruptError,
  );
});

test('mergeSnapshotData performs deterministic Smart Merge for study:knowledge_reading_time', () => {
  const emptyData = (kt?: KnowledgeReadingTime, rowUpdatedAt = '2026-06-15T10:00:00.000Z'): SyncSnapshotData => ({
    sessions: [],
    attempts: [],
    questionResults: [],
    learnerState: kt
      ? [{ key: KNOWLEDGE_READING_TIME_KEY, value: JSON.stringify(kt), updatedAt: rowUpdatedAt }]
      : [],
  });

  // Case 1: Union of byEntryMs/byDayMs with Math.max; totalMs takes max over merged sums; remote newer updatedAt wins idleTimeoutMs
  const local1: KnowledgeReadingTime = {
    totalMs: 50_000,
    byEntryMs: { 'a': 30_000, 'b': 20_000 },
    byDayMs: { '2026-06-14': 50_000 },
    idleTimeoutMs: 300000,
    updatedAt: '2026-06-15T10:00:00.000Z',
  };
  const remote1: KnowledgeReadingTime = {
    totalMs: 60_000,
    byEntryMs: { 'b': 40_000, 'c': 20_000 },
    byDayMs: { '2026-06-14': 20_000, '2026-06-15': 40_000 },
    idleTimeoutMs: 600000,
    updatedAt: '2026-06-15T12:00:00.000Z',
  };
  const merged1 = mergeSnapshotData(
    emptyData(local1, local1.updatedAt!),
    emptyData(remote1, remote1.updatedAt!),
  );
  const row1 = merged1.learnerState.find((r) => r.key === KNOWLEDGE_READING_TIME_KEY)!;
  const parsed1 = JSON.parse(row1.value) as KnowledgeReadingTime;
  assert.deepEqual(parsed1.byEntryMs, { a: 30_000, b: 40_000, c: 20_000 }); // sum = 90_000
  assert.deepEqual(parsed1.byDayMs, { '2026-06-14': 50_000, '2026-06-15': 40_000 }); // sum = 90_000
  assert.equal(parsed1.totalMs, 90_000);
  assert.equal(parsed1.idleTimeoutMs, 600000); // remote newer wins
  assert.equal(parsed1.updatedAt, '2026-06-15T12:00:00.000Z');

  // Round-trip through buildSnapshot + parseAndVerifySnapshot
  const snap1 = buildSnapshot(merged1, '2026-06-15T12:01:00.000Z');
  const verified1 = parseAndVerifySnapshot(JSON.stringify(snap1));
  assert.equal(verified1.data.learnerState.length, 1);

  // Case 2: Exact updatedAt tie -> local idleTimeoutMs wins; totalMs respects larger local.totalMs
  const local2: KnowledgeReadingTime = {
    totalMs: 200_000, // larger than remote & merged map sums (e.g. ticks without entryId)
    byEntryMs: { a: 10_000 },
    byDayMs: { '2026-06-15': 50_000 },
    idleTimeoutMs: 600000,
    updatedAt: '2026-06-15T12:00:00.000Z',
  };
  const remote2: KnowledgeReadingTime = {
    totalMs: 80_000,
    byEntryMs: { a: 20_000 },
    byDayMs: { '2026-06-15': 80_000 },
    idleTimeoutMs: 300000,
    updatedAt: '2026-06-15T12:00:00.000Z',
  };
  const merged2 = mergeSnapshotData(
    emptyData(local2, local2.updatedAt!),
    emptyData(remote2, remote2.updatedAt!),
  );
  const parsed2 = JSON.parse(
    merged2.learnerState.find((r) => r.key === KNOWLEDGE_READING_TIME_KEY)!.value,
  ) as KnowledgeReadingTime;
  assert.equal(parsed2.totalMs, 200_000);
  assert.equal(parsed2.idleTimeoutMs, 600000); // tie -> local wins

  // Case 3: Local newer updatedAt wins idleTimeoutMs; sum(mergedByDayMs) > sum(mergedByEntryMs)
  const local3: KnowledgeReadingTime = {
    totalMs: 10_000,
    byEntryMs: { a: 5_000 },
    byDayMs: { '2026-06-14': 60_000 },
    idleTimeoutMs: 300000,
    updatedAt: '2026-06-15T15:00:00.000Z',
  };
  const remote3: KnowledgeReadingTime = {
    totalMs: 10_000,
    byEntryMs: { b: 5_000 },
    byDayMs: { '2026-06-15': 70_000 },
    idleTimeoutMs: 600000,
    updatedAt: '2026-06-15T14:00:00.000Z',
  };
  const merged3 = mergeSnapshotData(
    emptyData(local3, local3.updatedAt!),
    emptyData(remote3, remote3.updatedAt!),
  );
  const parsed3 = JSON.parse(
    merged3.learnerState.find((r) => r.key === KNOWLEDGE_READING_TIME_KEY)!.value,
  ) as KnowledgeReadingTime;
  assert.equal(parsed3.totalMs, 130_000); // sum(mergedByDayMs) = 60k + 70k
  assert.equal(parsed3.idleTimeoutMs, 300000); // local newer wins
  assert.equal(parsed3.updatedAt, '2026-06-15T15:00:00.000Z');

  // Case 4: Union of >500 entries stays within cap and passes parseAndVerifySnapshot
  const localEntries: Record<string, number> = {};
  const remoteEntries: Record<string, number> = {};
  for (let i = 0; i < 300; i++) {
    localEntries[`local-${i}`] = 1000 + i;
    remoteEntries[`remote-${i}`] = 2000 + i;
  }
  const mergedCap = mergeSnapshotData(
    emptyData({
      totalMs: 400_000,
      byEntryMs: localEntries,
      byDayMs: { '2026-06-14': 400_000 },
      idleTimeoutMs: 300000,
      updatedAt: '2026-06-15T10:00:00.000Z',
    }),
    emptyData({
      totalMs: 700_000,
      byEntryMs: remoteEntries,
      byDayMs: { '2026-06-15': 700_000 },
      idleTimeoutMs: 300000,
      updatedAt: '2026-06-15T11:00:00.000Z',
    }),
  );
  const parsedCap = JSON.parse(
    mergedCap.learnerState.find((r) => r.key === KNOWLEDGE_READING_TIME_KEY)!.value,
  ) as KnowledgeReadingTime;
  assert.equal(Object.keys(parsedCap.byEntryMs).length, MAX_KNOWLEDGE_ENTRIES);
  const capSnap = buildSnapshot(mergedCap, '2026-06-15T11:01:00.000Z');
  assert.doesNotThrow(() => parseAndVerifySnapshot(JSON.stringify(capSnap)));
});
