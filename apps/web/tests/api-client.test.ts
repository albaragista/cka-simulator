/**
 * API client: a 404 flagged as a backend restart is distinguishable from any
 * other 404, so the exam screen can recover instead of ticking at 00:00:00.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ApiRequestError,
  apiUrl,
  configuredBaseUrl,
  getSession,
  joinBaseUrl,
  listSessions,
  pauseSession,
  resumeSession,
  terminalUrl,
  validateBaseUrl,
  verifyTask,
} from '../src/lib/api.ts';

type FetchArgs = [string, RequestInit | undefined];

function stubFetch(response: Response): { calls: FetchArgs[]; restore: () => void } {
  const original = globalThis.fetch;
  const calls: FetchArgs[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push([url, init]);
    return response;
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

function jsonResponse(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

test('a restart-flagged 404 raises sessionsLost', async () => {
  const stub = stubFetch(jsonResponse({ error: 'session not found' }, 404, { 'x-sessions-since-restart': '2026-01-01T00:00:00.000Z' }));
  try {
    await assert.rejects(getSession('gone'), (error: unknown) => {
      assert.ok(error instanceof ApiRequestError);
      assert.equal(error.status, 404);
      assert.equal(error.sessionsLost, true);
      return true;
    });
  } finally {
    stub.restore();
  }
});

test('a plain 404 leaves sessionsLost off', async () => {
  const stub = stubFetch(jsonResponse({ error: 'session not found' }, 404));
  try {
    await assert.rejects(getSession('gone'), (error: unknown) => {
      assert.equal((error as ApiRequestError).sessionsLost, false);
      return true;
    });
  } finally {
    stub.restore();
  }
});

test('a successful read returns the payload', async () => {
  const stub = stubFetch(jsonResponse({ id: 's1', cluster: 'c', context: 'x', createdAt: '', exam: null }, 200));
  try {
    const session = await getSession('s1');
    assert.equal(session.id, 's1');
    assert.equal(stub.calls[0]![0], '/api/sessions/s1');
  } finally {
    stub.restore();
  }
});

test('URL configuration preserves same-origin defaults and joins configured origins safely', () => {
  assert.equal(apiUrl('/api/sessions'), '/api/sessions');
  assert.equal(joinBaseUrl('https://api.example.test/', '/api/sessions'), 'https://api.example.test/api/sessions');
  assert.equal(terminalUrl('s/1', 'wss://socket.example.test/'), 'wss://socket.example.test/ws/terminal?session=s%2F1');
});

test('production endpoint configuration requires HTTPS/WSS and never falls back to localhost', () => {
  assert.equal(configuredBaseUrl('https://api.example.test///', 'api', true), 'https://api.example.test');
  assert.equal(configuredBaseUrl('wss://api.example.test/', 'ws', true), 'wss://api.example.test');
  assert.throws(() => validateBaseUrl('http://api.example.test', 'api'), /HTTPS/);
  assert.throws(() => validateBaseUrl('ws://api.example.test', 'ws'), /WSS/);
  assert.throws(() => configuredBaseUrl(undefined, 'api', true), /Missing production/);
  assert.throws(() => configuredBaseUrl('not-a-url', 'ws', true), /Invalid/);
  assert.equal(configuredBaseUrl(undefined, 'api', false), '');
});

test('REST requests include credentials and convert network failures to actionable errors', async () => {
  const original = globalThis.fetch;
  let requestInit: RequestInit | undefined;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    requestInit = init;
    throw new TypeError('secret internal detail');
  }) as typeof fetch;
  try {
    await assert.rejects(listSessions(), (error: unknown) => {
      assert.ok(error instanceof ApiRequestError);
      assert.equal(error.status, 0);
      assert.equal(error.code, 'NETWORK_ERROR');
      assert.match(error.message, /Unable to reach the API/);
      assert.doesNotMatch(error.message, /secret internal detail/);
      return true;
    });
    assert.equal(requestInit?.credentials, 'include');
  } finally {
    globalThis.fetch = original;
  }
});

test('verifyTask posts a mock-question target and returns the verdict', async () => {
  const verdict = { index: 1, title: 't', passed: true, command: 'c', observed: 'o', expected: 'e' };
  const stub = stubFetch(jsonResponse(verdict, 200));
  try {
    const result = await verifyTask('abc', { questionNumber: 2, index: 1 });

    assert.equal(stub.calls[0]![0], '/api/sessions/abc/verify-task');
    assert.equal(stub.calls[0]![1]!.method, 'POST');
    assert.equal(stub.calls[0]![1]!.body, JSON.stringify({ questionNumber: 2, index: 1 }));
    assert.deepEqual(result, verdict);
  } finally {
    stub.restore();
  }
});

test('verifyTask posts a lab exercise target to the same path', async () => {
  const stub = stubFetch(jsonResponse({ index: 0, title: 't', passed: false, command: 'c', observed: 'o', expected: 'e' }, 200));
  try {
    await verifyTask('abc', { exerciseNumber: 5, index: 0 });

    assert.equal(stub.calls[0]![0], '/api/sessions/abc/verify-task');
    assert.equal(stub.calls[0]![1]!.method, 'POST');
    assert.equal(stub.calls[0]![1]!.body, JSON.stringify({ exerciseNumber: 5, index: 0 }));
  } finally {
    stub.restore();
  }
});

test('listSessions, pauseSession and resumeSession hit canonical /api/sessions routes', async () => {
  const listStub = stubFetch(jsonResponse({ sessions: [] }, 200));
  try {
    await listSessions({ kind: 'exercise', status: ['running', 'paused'] });
    assert.equal(listStub.calls[0]![0], '/api/sessions?kind=exercise&status=running%2Cpaused');
  } finally {
    listStub.restore();
  }

  const pauseStub = stubFetch(jsonResponse({ id: 's1', cluster: 'cka-s1', context: 'kind-cka-s1', createdAt: '', exam: null, prep: null, exerciseNumber: 1, status: 'paused' }, 200));
  try {
    await pauseSession('s1');
    assert.equal(pauseStub.calls[0]![0], '/api/sessions/s1/pause');
    assert.equal(pauseStub.calls[0]![1]!.method, 'POST');
  } finally {
    pauseStub.restore();
  }

  const resumeStub = stubFetch(jsonResponse({ id: 's1', cluster: 'cka-s1', context: 'kind-cka-s1', createdAt: '', exam: null, prep: null, exerciseNumber: 1, status: 'running' }, 200));
  try {
    await resumeSession('s1');
    assert.equal(resumeStub.calls[0]![0], '/api/sessions/s1/resume');
    assert.equal(resumeStub.calls[0]![1]!.method, 'POST');
  } finally {
    resumeStub.restore();
  }
});
