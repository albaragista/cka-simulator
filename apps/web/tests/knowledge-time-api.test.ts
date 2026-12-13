import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ApiRequestError,
  getKnowledgeTime,
  tickKnowledgeTime,
  updateKnowledgeTimeSettings,
} from '../src/lib/api.ts';
import type { KnowledgeReadingTime } from '../src/lib/types.ts';

type FetchCall = [string, RequestInit | undefined];

function stubFetch(response: Response): { calls: FetchCall[]; restore: () => void } {
  const original = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push([url, init]);
    return response;
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makePayload(overrides: Partial<KnowledgeReadingTime> = {}): KnowledgeReadingTime {
  return {
    totalMs: 120_000,
    byEntryMs: { 'f-architecture': 75_000 },
    byDayMs: { '2026-12-12': 120_000 },
    idleTimeoutMs: 300_000,
    effectiveIdleTimeoutMs: 300_000,
    updatedAt: '2026-12-12T08:00:00.000Z',
    ...overrides,
  };
}

test('getKnowledgeTime calls GET /api/study/knowledge-time with credentials: include', async () => {
  const payload = makePayload();
  const stub = stubFetch(jsonResponse(payload));
  try {
    const result = await getKnowledgeTime();
    assert.deepEqual(result, payload);
    assert.equal(stub.calls.length, 1);
    assert.equal(stub.calls[0]![0], '/api/study/knowledge-time');
    assert.equal(stub.calls[0]![1]?.credentials, 'include');
  } finally {
    stub.restore();
  }
});

test('tickKnowledgeTime sends POST /api/study/knowledge-time/tick with credentials: include, JSON headers, and optional keepalive', async () => {
  const payload = makePayload({ totalMs: 135_000 });
  const stub = stubFetch(jsonResponse(payload));
  try {
    const result = await tickKnowledgeTime(
      { deltaMs: 15_000, entryId: 'f-architecture', day: '2026-12-12' },
      { keepalive: true },
    );
    assert.deepEqual(result, payload);
    assert.equal(stub.calls.length, 1);
    const [url, init] = stub.calls[0]!;
    assert.equal(url, '/api/study/knowledge-time/tick');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.credentials, 'include');
    assert.equal(init?.keepalive, true);
    assert.deepEqual(init?.headers, { 'content-type': 'application/json' });
    assert.deepEqual(JSON.parse(String(init?.body)), {
      deltaMs: 15_000,
      entryId: 'f-architecture',
      day: '2026-12-12',
    });
  } finally {
    stub.restore();
  }
});

test('updateKnowledgeTimeSettings sends PATCH /api/study/knowledge-time/settings with idleTimeoutMs', async () => {
  const payload = makePayload({ idleTimeoutMs: 600_000, effectiveIdleTimeoutMs: 600_000 });
  const stub = stubFetch(jsonResponse(payload));
  try {
    const result = await updateKnowledgeTimeSettings(600_000);
    assert.deepEqual(result, payload);
    const [url, init] = stub.calls[0]!;
    assert.equal(url, '/api/study/knowledge-time/settings');
    assert.equal(init?.method, 'PATCH');
    assert.equal(init?.credentials, 'include');
    assert.deepEqual(JSON.parse(String(init?.body)), { idleTimeoutMs: 600_000 });
  } finally {
    stub.restore();
  }
});

test('knowledge time API methods raise ApiRequestError on non-2xx responses', async () => {
  const stub = stubFetch(jsonResponse({ error: 'invalid_delta', message: 'deltaMs out of range' }, 400));
  try {
    await assert.rejects(
      () => tickKnowledgeTime({ deltaMs: 99_999, entryId: 'f-architecture', day: '2026-12-12' }),
      (err: unknown) =>
        err instanceof ApiRequestError &&
        err.status === 400 &&
        err.code === 'invalid_delta' &&
        err.message === 'deltaMs out of range',
    );
  } finally {
    stub.restore();
  }
});
