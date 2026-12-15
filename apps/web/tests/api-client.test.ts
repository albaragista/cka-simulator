/**
 * API client: a 404 flagged as a backend restart is distinguishable from any
 * other 404, so the exam screen can recover instead of ticking at 00:00:00.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ApiRequestError,
  getSession,
  listSessions,
  pauseSession,
  resumeSession,
  requestTerminalTicket,
  configuredBaseUrl,
  runtimeEnvironment,
  runtimeOrigin,
  terminalUrl,
  terminalTicketFrame,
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

test('runtime routing separates production, preview, and rejects unknown origins', () => {
  assert.equal(runtimeOrigin('https://cka-simulator.duckdns.org'), 'https://cka-simulator.duckdns.org');
  assert.equal(runtimeEnvironment('https://cka-sigma.vercel.app'), 'preview');
  assert.equal(runtimeEnvironment('https://v0-cka-simulator.vercel.app'), 'preview');
  assert.throws(() => runtimeOrigin('https://evil.example'), /Unsupported frontend origin/);
});

test('terminal ticket uses the owned-session API and never leaks into URL or storage', async () => {
  const stub = stubFetch(jsonResponse({ ticket: 'one-use-secret' }, 200));
  try {
    const result = await requestTerminalTicket('owned/session');
    assert.equal(result.ticket, 'one-use-secret');
    assert.equal(stub.calls[0]![0], '/api/production/sessions/owned%2Fsession/terminal-ticket');
    assert.equal(stub.calls[0]![1]!.credentials, 'include');
    assert.equal(terminalUrl('owned/session', 'https://cka-simulator.duckdns.org'), 'wss://cka-simulator.duckdns.org/ws/terminal?session=owned%2Fsession');
    assert.equal(terminalUrl('owned/session', 'https://cka-simulator.duckdns.org').includes('one-use-secret'), false);
  } finally {
    stub.restore();
  }
});

test('terminal ticket preserves credentials and surfaces Backend Origin/Referer CSRF rejection', async () => {
  // Origin is browser-managed; Backend's isAllowedCsrfOrigin owns exact Origin
  // and Referer fallback validation. A rejected POST cannot mint a ticket.
  for (const body of [
    { error: 'CSRF_FORBIDDEN', message: 'Missing or disallowed Origin/Referer header.' },
    { error: 'CSRF_FORBIDDEN', message: 'Origin mismatch' },
  ]) {
    const stub = stubFetch(jsonResponse(body, 403));
    try {
      await assert.rejects(requestTerminalTicket('owned'), (error: unknown) => {
        assert.equal((error as ApiRequestError).status, 403);
        assert.equal((error as ApiRequestError).code, 'CSRF_FORBIDDEN');
        return true;
      });
      assert.equal(stub.calls.length, 1);
      assert.equal(stub.calls[0]![1]!.credentials, 'include');
      assert.equal((stub.calls[0]![1]!.headers as Record<string, string>)['x-csrf-token'], undefined);
    } finally {
      stub.restore();
    }
  }
});

test('configured API and WSS origins accept only protocol-safe PR12 values', () => {
  assert.equal(configuredBaseUrl('https://cka-simulator.duckdns.org', 'api', true), 'https://cka-simulator.duckdns.org');
  assert.equal(configuredBaseUrl('wss://cka-simulator.duckdns.org', 'ws', true), 'wss://cka-simulator.duckdns.org');
  assert.equal(configuredBaseUrl('https://cka-sigma.vercel.app', 'api', true), 'https://cka-sigma.vercel.app');
  assert.equal(configuredBaseUrl('wss://cka-sigma.vercel.app', 'ws', true), 'wss://cka-sigma.vercel.app');
  assert.equal(configuredBaseUrl('https://v0-cka-simulator.vercel.app', 'api', true), 'https://v0-cka-simulator.vercel.app');
  assert.equal(configuredBaseUrl('wss://v0-cka-simulator.vercel.app', 'ws', true), 'wss://v0-cka-simulator.vercel.app');
  assert.throws(() => configuredBaseUrl('http://cka-simulator.duckdns.org', 'api', true));
  assert.throws(() => configuredBaseUrl('', 'api', true));
});

test('terminal handshake sends the ticket first and rejects empty tickets', () => {
  assert.deepEqual(JSON.parse(terminalTicketFrame('owned-once')), { type: 'ticket', ticket: 'owned-once' });
  assert.throws(() => terminalTicketFrame(''), /ticket is required/);
});

test('mock WS gateway closes before PTY attach for missing, invalid, replayed, or foreign tickets', () => {
  const used = new Set<string>();
  const valid = new Map([['owned-once', 'session-a']]);
  const attempts = [undefined, 'wrong', 'owned-once', 'owned-once'];
  let attached = 0;
  for (const ticket of attempts) {
    const session = typeof ticket === 'string' ? valid.get(ticket) : undefined;
    if (!ticket || !session || used.has(ticket) || session !== 'session-a') continue;
    used.add(ticket);
    attached += 1;
  }
  assert.equal(attached, 1);
  assert.deepEqual([...used], ['owned-once']);
});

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
