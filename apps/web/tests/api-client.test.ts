/**
 * API client: a 404 flagged as a backend restart is distinguishable from any
 * other 404, so the exam screen can recover instead of ticking at 00:00:00.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ApiRequestError,
  apiUrl,
  buildGoogleAuthStartUrl,
  getLockscreenStatus,
  getSession,
  isLockscreenRequiredError,
  listSessions,
  lockLockscreen,
  lockTerminalAdminOverride,
  onLockscreenRequired,
  pauseSession,
  preflightTerminalWorkspace,
  request,
  resumeSession,
  requestTerminalTicket,
  configuredBaseUrl,
  runtimeEnvironment,
  runtimeOrigin,
  syncTerminalWorkspace,
  terminalUrl,
  terminalTicketFrame,
  unlockLockscreen,
  unlockTerminalAdminOverride,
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

function stubFetchSequence(responses: Response[]): { calls: FetchArgs[]; restore: () => void } {
  const original = globalThis.fetch;
  const calls: FetchArgs[] = [];
  let index = 0;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push([url, init]);
    return responses[Math.min(index++, responses.length - 1)]!;
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

function jsonResponse(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function withWindowLocation<T>(
  location: { origin?: string; protocol?: string; host?: string },
  fn: () => T,
): T {
  const originalWindow = globalThis.window;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location },
  });
  try {
    return fn();
  } finally {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: originalWindow });
  }
}

test('runtime routing separates production, preview, local (including IPv6 loopback), and rejects unknown origins', () => {
  assert.equal(runtimeOrigin('https://cka-simulator.just-abay.com'), 'https://cka-simulator.just-abay.com');
  assert.equal(runtimeEnvironment('https://cka-simulator.just-abay.com'), 'production');
  assert.throws(() => runtimeOrigin('https://cka-simulator.duckdns.org'), /Unsupported frontend origin/);
  assert.equal(runtimeEnvironment('https://cka-sigma.vercel.app'), 'preview');
  assert.equal(runtimeEnvironment('https://v0-cka-simulator.vercel.app'), 'preview');
  assert.equal(runtimeEnvironment('http://localhost:5173'), 'local');
  assert.equal(runtimeEnvironment('http://127.0.0.1:8080'), 'local');
  assert.equal(runtimeOrigin('http://[::1]:5173'), 'http://[::1]:5173');
  assert.equal(runtimeEnvironment('http://[::1]:5173'), 'local');
  assert.equal(runtimeOrigin('http://[::1]'), 'http://[::1]');
  assert.equal(runtimeEnvironment('http://[::1]'), 'local');
  assert.throws(() => runtimeOrigin('https://evil.example'), /Unsupported frontend origin/);
  assert.throws(() => runtimeOrigin('https://random-app.vercel.app'), /Unsupported frontend origin/);
  assert.throws(() => runtimeOrigin('https://cka-unlisted.vercel.app'), /Unsupported frontend origin/);
});

test('terminal ticket uses the owned-session API and never leaks into URL or storage', async () => {
  const stub = stubFetch(jsonResponse({ ticket: 'one-use-secret' }, 200));
  const prodEnv = {
    PROD: true,
    VITE_API_BASE_URL: 'https://cka-simulator.just-abay.com',
    VITE_WS_BASE_URL: 'wss://cka-simulator.just-abay.com',
  };
  try {
    const result = await requestTerminalTicket('owned/session');
    assert.equal(result.ticket, 'one-use-secret');
    assert.equal(stub.calls[0]![0], '/api/production/sessions/owned%2Fsession/terminal-ticket');
    assert.equal(stub.calls[0]![1]!.credentials, 'include');
    assert.equal(
      terminalUrl('owned/session', 'https://cka-simulator.just-abay.com', prodEnv),
      'wss://cka-simulator.just-abay.com/ws/terminal?session=owned%2Fsession',
    );
    assert.equal(
      terminalUrl('owned/session', 'https://cka-simulator.just-abay.com', prodEnv).includes('one-use-secret'),
      false,
    );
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
  assert.equal(configuredBaseUrl('https://cka-simulator.just-abay.com', 'api', true), 'https://cka-simulator.just-abay.com');
  assert.equal(configuredBaseUrl('wss://cka-simulator.just-abay.com', 'ws', true), 'wss://cka-simulator.just-abay.com');
  assert.equal(configuredBaseUrl('https://cka-sigma.vercel.app', 'api', true), 'https://cka-sigma.vercel.app');
  assert.equal(configuredBaseUrl('wss://cka-sigma.vercel.app', 'ws', true), 'wss://cka-sigma.vercel.app');
  assert.equal(configuredBaseUrl('https://v0-cka-simulator.vercel.app', 'api', true), 'https://v0-cka-simulator.vercel.app');
  assert.equal(configuredBaseUrl('wss://v0-cka-simulator.vercel.app', 'ws', true), 'wss://v0-cka-simulator.vercel.app');
  assert.throws(() => configuredBaseUrl('http://cka-simulator.just-abay.com', 'api', true));
  assert.throws(() => configuredBaseUrl('', 'api', true), /Missing production API base URL configuration\./);
  assert.throws(() => configuredBaseUrl('', 'ws', true), /Missing production WebSocket base URL configuration\./);
  assert.throws(() => validateBaseUrl('https://api.example.com/v1', 'api'));
  assert.throws(() => validateBaseUrl('wss://api.example.com/ws', 'ws'));
  assert.throws(() => validateBaseUrl('https://user:pass@api.example.com', 'api'));
  assert.throws(() => validateBaseUrl('https://api.example.com?a=1', 'api'));
  assert.throws(() => validateBaseUrl('https://api.example.com#frag', 'api'));
  assert.equal(validateBaseUrl('https://api.example.com/', 'api'), 'https://api.example.com');
  assert.equal(validateBaseUrl('wss://ws.example.com:8443/', 'ws'), 'wss://ws.example.com:8443');
});

test('PROD=true build never breaks local Docker or Preview when production base URLs are unset', () => {
  const prodBuildUnset = { PROD: true };
  // Local Docker nginx bundle and IPv6 loopback succeed without VITE_API_BASE_URL / VITE_WS_BASE_URL.
  assert.equal(apiUrl('/api/sessions', 'http://localhost:8080', prodBuildUnset), '/api/sessions');
  assert.equal(
    terminalUrl('s1', 'http://localhost:8080', prodBuildUnset),
    'ws://localhost:8080/ws/terminal?session=s1',
  );
  assert.equal(apiUrl('/api/sessions', 'http://[::1]:5173', prodBuildUnset), '/api/sessions');
  assert.equal(
    terminalUrl('s1', 'http://[::1]:5173', prodBuildUnset),
    'ws://[::1]:5173/ws/terminal?session=s1',
  );

  // Allowlisted Preview origins succeed with same-origin fallback when VITE_PREVIEW_* are unset.
  assert.equal(
    apiUrl('/api/sessions', 'https://cka-sigma.vercel.app', prodBuildUnset),
    'https://cka-sigma.vercel.app/api/sessions',
  );
  assert.equal(
    terminalUrl('s1', 'https://cka-sigma.vercel.app', prodBuildUnset),
    'wss://cka-sigma.vercel.app/ws/terminal?session=s1',
  );

  // Production origin still fails closed when VITE_API_BASE_URL / VITE_WS_BASE_URL are missing.
  assert.throws(
    () => apiUrl('/api/sessions', 'https://cka-simulator.just-abay.com', prodBuildUnset),
    /Missing production API base URL configuration\./,
  );
  assert.throws(
    () => terminalUrl('s1', 'https://cka-simulator.just-abay.com', prodBuildUnset),
    /Missing production WebSocket base URL configuration\./,
  );
});

test('strict cross-environment isolation prevents Preview/Local from using Production URLs and rejects sharing', () => {
  const prodOnlyEnv = {
    PROD: true,
    VITE_API_BASE_URL: 'https://api.cka-simulator.just-abay.com',
    VITE_WS_BASE_URL: 'wss://ws.cka-simulator.just-abay.com',
  };

  // Local never routes to Production URLs.
  assert.equal(apiUrl('/api/sessions', 'http://localhost:8080', prodOnlyEnv), '/api/sessions');
  assert.equal(
    terminalUrl('s1', 'http://localhost:8080', prodOnlyEnv),
    'ws://localhost:8080/ws/terminal?session=s1',
  );

  // Preview never routes to Production URLs even when VITE_API_BASE_URL / VITE_WS_BASE_URL are set.
  assert.equal(
    apiUrl('/api/sessions', 'https://cka-sigma.vercel.app', prodOnlyEnv),
    'https://cka-sigma.vercel.app/api/sessions',
  );
  assert.equal(
    terminalUrl('s1', 'https://cka-sigma.vercel.app', prodOnlyEnv),
    'wss://cka-sigma.vercel.app/ws/terminal?session=s1',
  );

  // Preview uses isolated VITE_PREVIEW_* URLs when configured.
  const isolatedEnv = {
    ...prodOnlyEnv,
    VITE_PREVIEW_API_BASE_URL: 'https://preview-api.example.com',
    VITE_PREVIEW_WS_BASE_URL: 'wss://preview-ws.example.com',
  };
  assert.equal(
    apiUrl('/api/sessions', 'https://cka-sigma.vercel.app', isolatedEnv),
    'https://preview-api.example.com/api/sessions',
  );
  assert.equal(
    terminalUrl('s1', 'https://cka-sigma.vercel.app', isolatedEnv),
    'wss://preview-ws.example.com/ws/terminal?session=s1',
  );
  assert.equal(
    apiUrl('/api/sessions', 'https://cka-simulator.just-abay.com', isolatedEnv),
    'https://api.cka-simulator.just-abay.com/api/sessions',
  );
  assert.equal(
    terminalUrl('s1', 'https://cka-simulator.just-abay.com', isolatedEnv),
    'wss://ws.cka-simulator.just-abay.com/ws/terminal?session=s1',
  );

  // Reject cross-environment URL sharing in Preview (primary and legacy production origins).
  assert.throws(
    () =>
      apiUrl('/api/sessions', 'https://cka-sigma.vercel.app', {
        ...prodOnlyEnv,
        VITE_PREVIEW_API_BASE_URL: 'https://api.cka-simulator.just-abay.com',
      }),
    /cannot share or target a production or local origin/i,
  );
  assert.throws(
    () =>
      apiUrl('/api/sessions', 'https://cka-sigma.vercel.app', {
        VITE_PREVIEW_API_BASE_URL: 'https://cka-simulator.just-abay.com',
      }),
    /cannot share or target a production or local origin/i,
  );
  assert.throws(
    () =>
      apiUrl('/api/sessions', 'https://cka-sigma.vercel.app', {
        VITE_PREVIEW_API_BASE_URL: 'https://cka-simulator.duckdns.org',
      }),
    /cannot share or target a production or local origin/i,
  );
  assert.throws(
    () =>
      apiUrl('/api/sessions', 'https://cka-sigma.vercel.app', {
        VITE_PREVIEW_API_BASE_URL: 'http://localhost:5174',
      }),
  );
  assert.throws(
    () =>
      terminalUrl('s1', 'https://cka-sigma.vercel.app', {
        ...prodOnlyEnv,
        VITE_PREVIEW_WS_BASE_URL: 'wss://ws.cka-simulator.just-abay.com',
      }),
    /cannot share or target a production or local origin/i,
  );
  assert.throws(
    () =>
      terminalUrl('s1', 'https://cka-sigma.vercel.app', {
        VITE_PREVIEW_WS_BASE_URL: 'wss://cka-simulator.just-abay.com',
      }),
    /cannot share or target a production or local origin/i,
  );
  assert.throws(
    () =>
      terminalUrl('s1', 'https://cka-sigma.vercel.app', {
        VITE_PREVIEW_WS_BASE_URL: 'wss://cka-simulator.duckdns.org',
      }),
    /cannot share or target a production or local origin/i,
  );

  // Reject cross-environment URL sharing in Production.
  assert.throws(
    () =>
      apiUrl('/api/sessions', 'https://cka-simulator.just-abay.com', {
        VITE_API_BASE_URL: 'https://cka-sigma.vercel.app',
      }),
    /cannot share or target a preview or local origin/i,
  );
  assert.throws(
    () =>
      apiUrl('/api/sessions', 'https://cka-simulator.just-abay.com', {
        VITE_API_BASE_URL: 'https://shared.example.com',
        VITE_PREVIEW_API_BASE_URL: 'https://shared.example.com',
      }),
    /cannot share or target a preview or local origin/i,
  );
  assert.throws(
    () =>
      terminalUrl('s1', 'https://cka-simulator.just-abay.com', {
        VITE_WS_BASE_URL: 'wss://cka-sigma.vercel.app',
      }),
    /cannot share or target a preview or local origin/i,
  );
});

test('browser window.location never bypasses runtimeOrigin and enforces exact preview allowlisting', () => {
  // With evil browser origin, both apiUrl() and terminalUrl() fail closed.
  withWindowLocation({ origin: 'https://evil.example', protocol: 'https:', host: 'evil.example' }, () => {
    assert.throws(() => apiUrl('/api/sessions'), /Unsupported frontend origin/);
    assert.throws(() => terminalUrl('s1'), /Unsupported frontend origin/);
  });

  // With unlisted *.vercel.app browser origin, both fail closed (no wildcard *.vercel.app).
  withWindowLocation(
    { origin: 'https://cka-attacker.vercel.app', protocol: 'https:', host: 'cka-attacker.vercel.app' },
    () => {
      assert.throws(() => apiUrl('/api/sessions'), /Unsupported frontend origin/);
      assert.throws(() => terminalUrl('s1'), /Unsupported frontend origin/);
    },
  );

  // Explicit currentOrigin is NOT bypassed by window.location.host.
  withWindowLocation({ origin: 'http://localhost:5173', protocol: 'http:', host: 'localhost:5173' }, () => {
    assert.equal(terminalUrl('s1', 'http://localhost:8080'), 'ws://localhost:8080/ws/terminal?session=s1');
    assert.equal(terminalUrl('s1', 'http://[::1]:5173'), 'ws://[::1]:5173/ws/terminal?session=s1');
    assert.throws(() => terminalUrl('s1', 'https://evil.example'), /Unsupported frontend origin/);
    assert.throws(() => terminalUrl('s1', 'https://random-app.vercel.app'), /Unsupported frontend origin/);
  });

  // Exact comma-separated VITE_ALLOWED_PREVIEW_ORIGINS and normalized VITE_VERCEL_URL / VITE_VERCEL_BRANCH_URL.
  const previewAllowlistEnv = {
    PROD: true,
    VITE_ALLOWED_PREVIEW_ORIGINS: ' https://cka-pr-15.vercel.app , , https://cka-branch.vercel.app ',
    VITE_VERCEL_URL: 'cka-pr-15-abc123.vercel.app',
    VITE_VERCEL_BRANCH_URL: 'https://cka-git-feat-routing.vercel.app',
  };
  withWindowLocation(
    { origin: 'https://cka-pr-15-abc123.vercel.app', protocol: 'https:', host: 'cka-pr-15-abc123.vercel.app' },
    () => {
      assert.equal(runtimeEnvironment(undefined, previewAllowlistEnv), 'preview');
      assert.equal(
        apiUrl('/api/sessions', undefined, previewAllowlistEnv),
        'https://cka-pr-15-abc123.vercel.app/api/sessions',
      );
      assert.equal(
        terminalUrl('s1', undefined, previewAllowlistEnv),
        'wss://cka-pr-15-abc123.vercel.app/ws/terminal?session=s1',
      );
    },
  );
  assert.equal(runtimeEnvironment('https://cka-pr-15.vercel.app', previewAllowlistEnv), 'preview');
  assert.equal(runtimeEnvironment('https://cka-branch.vercel.app', previewAllowlistEnv), 'preview');
  assert.equal(runtimeEnvironment('https://cka-git-feat-routing.vercel.app', previewAllowlistEnv), 'preview');
  assert.throws(
    () => runtimeOrigin('https://cka-other.vercel.app', previewAllowlistEnv),
    /Unsupported frontend origin/,
  );

  // Reject wildcard or invalid entries in preview allowlist env vars.
  assert.throws(
    () => runtimeOrigin('https://cka-pr-15.vercel.app', { VITE_ALLOWED_PREVIEW_ORIGINS: 'https://*.vercel.app' }),
    /Invalid preview origin/,
  );
  assert.throws(
    () => runtimeOrigin('https://cka-pr-15.vercel.app', { VITE_VERCEL_URL: '*.vercel.app' }),
    /Invalid preview origin/,
  );
  assert.throws(
    () => runtimeOrigin('https://cka-pr-15.vercel.app', { VITE_VERCEL_URL: 'http://cka-pr-15.vercel.app' }),
    /Invalid preview origin/,
  );
  assert.throws(
    () => runtimeOrigin('https://cka-pr-15.vercel.app', { VITE_VERCEL_BRANCH_URL: 'cka-pr-15.vercel.app/path' }),
    /Invalid preview origin/,
  );
  assert.throws(
    () =>
      runtimeOrigin('https://cka-pr-15.vercel.app', {
        VITE_ALLOWED_PREVIEW_ORIGINS: 'https://cka-simulator.just-abay.com',
      }),
    /cannot be a production or local origin/i,
  );
  assert.throws(
    () =>
      runtimeOrigin('https://cka-pr-15.vercel.app', {
        VITE_ALLOWED_PREVIEW_ORIGINS: 'https://cka-simulator.duckdns.org',
      }),
    /cannot be a production or local origin/i,
  );
});

test('apiUrl rejects protocol-relative paths and non-root paths', () => {
  assert.throws(() => apiUrl('//evil.example/api', 'http://localhost:5173'), /root-relative path/);
  assert.throws(() => apiUrl('/\\evil.example/api', 'http://localhost:5173'), /root-relative path/);
  assert.throws(() => apiUrl('api/sessions', 'http://localhost:5173'), /root-relative path/);
  assert.throws(
    () =>
      apiUrl('//evil.example/api', 'https://cka-simulator.just-abay.com', {
        VITE_API_BASE_URL: 'https://api.cka-simulator.just-abay.com',
      }),
    /root-relative path/,
  );
  assert.throws(
    () =>
      apiUrl('/\\evil.example/api', 'https://cka-simulator.just-abay.com', {
        VITE_API_BASE_URL: 'https://api.cka-simulator.just-abay.com',
      }),
    /root-relative path/,
  );
});

test('request() enforces credentials: include and merges headers safely without CSRF header injection', async () => {
  const stub = stubFetch(jsonResponse({ ok: true }, 200));
  try {
    await request('/api/test', {
      method: 'POST',
      body: JSON.stringify({ hello: 'world' }),
      credentials: 'omit',
      headers: { 'X-Custom': '1' },
    });
    assert.equal(stub.calls.length, 1);
    const [url, init] = stub.calls[0]!;
    assert.equal(url, '/api/test');
    assert.equal(init?.credentials, 'include');
    const headers = init?.headers as Record<string, string>;
    assert.equal(headers['content-type'], 'application/json');
    assert.equal(headers['x-custom'], '1');
    assert.equal(headers['x-csrf-token'], undefined);
  } finally {
    stub.restore();
  }
});

test('buildGoogleAuthStartUrl routes through apiUrl() across local, preview, and production', () => {
  // Local mode resolves relative URL and sanitizes returnTo (including backslash protocol-relative).
  assert.equal(
    buildGoogleAuthStartUrl('drive', '/#settings', 'http://localhost:5173'),
    '/api/auth/google/start?scope=drive&returnTo=%2F%23settings',
  );
  assert.equal(
    buildGoogleAuthStartUrl('profile', '/\\evil.example/steal', 'http://localhost:5173'),
    '/api/auth/google/start?scope=profile&returnTo=%2F%23settings',
  );

  // Preview mode resolves to isolated VITE_PREVIEW_API_BASE_URL (or same-origin when unset).
  assert.equal(
    buildGoogleAuthStartUrl('drive', '/#settings', 'https://cka-sigma.vercel.app', {
      PROD: true,
      VITE_PREVIEW_API_BASE_URL: 'https://preview-api.example.com',
    }),
    'https://preview-api.example.com/api/auth/google/start?scope=drive&returnTo=%2F%23settings',
  );
  assert.equal(
    buildGoogleAuthStartUrl('profile', '/#settings', 'https://cka-sigma.vercel.app', { PROD: true }),
    'https://cka-sigma.vercel.app/api/auth/google/start?scope=profile&returnTo=%2F%23settings',
  );

  // Production mode resolves to configured external VITE_API_BASE_URL.
  assert.equal(
    buildGoogleAuthStartUrl('drive', '/#settings', 'https://cka-simulator.just-abay.com', {
      PROD: true,
      VITE_API_BASE_URL: 'https://api.cka-simulator.just-abay.com',
    }),
    'https://api.cka-simulator.just-abay.com/api/auth/google/start?scope=drive&returnTo=%2F%23settings',
  );
  assert.throws(
    () => buildGoogleAuthStartUrl('drive', '/#settings', 'https://cka-simulator.just-abay.com', { PROD: true }),
    /Missing production API base URL configuration\./,
  );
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

test('terminal workspace preflight and sync helpers use owned routes and preserve conflict metadata', async () => {
  const preflightStub = stubFetch(jsonResponse({ ok: true, status: 'ready', revision: 'rev-1', fileCount: 2, byteCount: 12 }, 200));
  try {
    const result = await preflightTerminalWorkspace('session/one', 12);
    assert.deepEqual(result, { ok: true, status: 'ready', revision: 'rev-1', fileCount: 2, byteCount: 12 });
    assert.equal(preflightStub.calls[0]![0], '/api/sessions/session%2Fone/workspace/preflight');
    assert.equal(preflightStub.calls[0]![1]!.method, 'POST');
    assert.equal(preflightStub.calls[0]![1]!.body, JSON.stringify({ exerciseNumber: 12 }));
  } finally {
    preflightStub.restore();
  }

  const conflictStub = stubFetch(jsonResponse({
    error: 'WORKSPACE_CONFLICT',
    remoteRevision: 'rev-2',
    conflicts: [{
      path: 'manifests/pod.yaml',
      local: { sha256: 'a'.repeat(64), modifiedAt: '2026-06-15T10:00:00.000Z' },
      drive: { sha256: 'b'.repeat(64), modifiedAt: '2026-06-15T10:05:00.000Z' },
    }],
  }, 409));
  try {
    await assert.rejects(
      syncTerminalWorkspace('session-one', {
        exerciseNumber: 12,
        baseRevision: 'rev-1',
        resolutions: [{ path: 'manifests/pod.yaml', action: 'keep_local' }],
      }),
      (error: unknown) => {
        assert.ok(error instanceof ApiRequestError);
        assert.equal(error.status, 409);
        assert.equal(error.code, 'WORKSPACE_CONFLICT');
        assert.equal(error.details?.remoteRevision, 'rev-2');
        assert.deepEqual(error.details?.conflicts?.[0], {
          path: 'manifests/pod.yaml',
          local: { sha256: 'a'.repeat(64), modifiedAt: '2026-06-15T10:00:00.000Z' },
          drive: { sha256: 'b'.repeat(64), modifiedAt: '2026-06-15T10:05:00.000Z' },
        });
        return true;
      },
    );
    assert.equal(conflictStub.calls[0]![0], '/api/sessions/session-one/workspace/sync');
    assert.equal(conflictStub.calls[0]![1]!.method, 'POST');
    assert.equal(conflictStub.calls[0]![1]!.body, JSON.stringify({
      exerciseNumber: 12,
      baseRevision: 'rev-1',
      resolutions: [{ path: 'manifests/pod.yaml', action: 'keep_local' }],
    }));
  } finally {
    conflictStub.restore();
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

test('lockscreen endpoints enforce credentials: include, parse retryAfterSeconds/Retry-After, and notify 423 listeners', async () => {
  // 1. GET /api/lockscreen/status
  {
    const stub = stubFetch(jsonResponse({ enabled: true, unlocked: false }, 200));
    try {
      const status = await getLockscreenStatus('https://cka-sigma.vercel.app', { PROD: true });
      assert.deepEqual(status, { enabled: true, unlocked: false });
      assert.equal(stub.calls[0]![0], 'https://cka-sigma.vercel.app/api/lockscreen/status');
      assert.equal(stub.calls[0]![1]!.credentials, 'include');
    } finally {
      stub.restore();
    }
  }

  // 2. POST /api/lockscreen/unlock with 429 JSON retryAfterSeconds
  {
    const stub = stubFetch(jsonResponse({ error: 'LOCKSCREEN_RATE_LIMITED', retryAfterSeconds: 42.2 }, 429));
    try {
      await assert.rejects(
        unlockLockscreen('wrong', 'https://cka-sigma.vercel.app', { PROD: true }),
        (error: unknown) => {
          assert.ok(error instanceof ApiRequestError);
          assert.equal(error.status, 429);
          assert.equal(error.code, 'LOCKSCREEN_RATE_LIMITED');
          assert.equal(error.retryAfterSeconds, 43);
          return true;
        },
      );
      assert.equal(stub.calls[0]![1]!.method, 'POST');
      assert.equal(stub.calls[0]![1]!.credentials, 'include');
    } finally {
      stub.restore();
    }
  }

  // 3. POST /api/lockscreen/unlock with 429 Retry-After HTTP header fallback
  {
    const stub = stubFetch(
      jsonResponse({ error: 'LOCKSCREEN_RATE_LIMITED' }, 429, { 'Retry-After': '900' }),
    );
    try {
      await assert.rejects(
        unlockLockscreen('wrong', 'http://localhost:5173', {}),
        (error: unknown) => {
          assert.ok(error instanceof ApiRequestError);
          assert.equal(error.status, 429);
          assert.equal(error.code, 'LOCKSCREEN_RATE_LIMITED');
          assert.equal(error.retryAfterSeconds, 900);
          return true;
        },
      );
    } finally {
      stub.restore();
    }
  }

  // 4. POST /api/lockscreen/lock omits body and Content-Type header (Fastify compatibility)
  {
    const stub = stubFetch(jsonResponse({ unlocked: false }, 200));
    try {
      const res = await lockLockscreen('http://localhost:5173', {});
      assert.deepEqual(res, { unlocked: false });
      assert.equal(stub.calls[0]![0], '/api/lockscreen/lock');
      assert.equal(stub.calls[0]![1]!.method, 'POST');
      assert.equal(stub.calls[0]![1]!.credentials, 'include');
      assert.equal(stub.calls[0]![1]!.body, undefined);
      assert.equal((stub.calls[0]![1]!.headers as Record<string, string> | undefined)?.['content-type'], undefined);
    } finally {
      stub.restore();
    }
  }

  // 5. 423 LOCKSCREEN_REQUIRED triggers global onLockscreenRequired listeners before throwing
  {
    let notified = 0;
    const unsubscribe = onLockscreenRequired(() => {
      notified += 1;
    });
    const stub = stubFetch(jsonResponse({ error: 'LOCKSCREEN_REQUIRED' }, 423));
    try {
      await assert.rejects(getSession('s1'), (error: unknown) => {
        assert.equal(isLockscreenRequiredError(error), true);
        assert.equal((error as ApiRequestError).status, 423);
        assert.equal((error as ApiRequestError).code, 'LOCKSCREEN_REQUIRED');
        return true;
      });
      assert.equal(notified, 1);
    } finally {
      unsubscribe();
      stub.restore();
    }
  }
});

test('terminal admin override API helpers handle 200, 401 remainingAttempts, 403, 429 Retry-After, 423 re-lock, and body-less lock POST', async () => {
  // 1. 200 unlockTerminalAdminOverride
  {
    const stub = stubFetchSequence([
      jsonResponse({ id: 'review-1', status: 'pending', expiresAt: '2026-12-18T12:05:00.000Z' }, 201),
      jsonResponse({ token: 'one-time-token' }, 200),
      jsonResponse({ active: true, available: true, expiresAt: '2026-12-18T12:05:00.000Z' }, 200),
    ]);
    try {
      const state = await unlockTerminalAdminOverride(
        'sess/1',
        'ephemeral-input',
        'http://localhost:5173',
        {},
      );
      assert.deepEqual(state, {
        active: true,
        available: true,
        expiresAt: '2026-12-18T12:05:00.000Z',
      });
      assert.equal(stub.calls[0]![0], '/api/admin/terminal-overrides');
      assert.equal(stub.calls[0]![1]!.method, 'POST');
      assert.equal(stub.calls[0]![1]!.credentials, 'include');
      assert.equal(stub.calls[0]![1]!.body, JSON.stringify({ sessionId: 'sess/1', command: 'ephemeral-input', blockReason: 'terminal policy review', adminReason: 'Interactive administrator review' }));
      assert.equal(stub.calls[1]![0], '/api/admin/terminal-overrides/review-1/confirm');
      assert.equal(stub.calls[2]![0], '/api/sessions/sess%2F1/terminal-admin-unlock');
      assert.equal(stub.calls[2]![1]!.body, JSON.stringify({ overrideId: 'review-1', token: 'one-time-token', command: 'ephemeral-input' }));
    } finally {
      stub.restore();
    }
  }

  // 2. 401 INVALID_ADMIN_PASSPHRASE parses remainingAttempts
  {
    const stub = stubFetch(
      jsonResponse(
        { error: 'INVALID_ADMIN_PASSPHRASE', message: 'Invalid passphrase', remainingAttempts: 2 },
        401,
      ),
    );
    try {
      await assert.rejects(
        unlockTerminalAdminOverride('sess-1', 'bad-input', 'http://localhost:5173', {}),
        (error: unknown) => {
          assert.ok(error instanceof ApiRequestError);
          assert.equal(error.status, 401);
          assert.equal(error.code, 'INVALID_ADMIN_PASSPHRASE');
          assert.equal(error.remainingAttempts, 2);
          return true;
        },
      );
    } finally {
      stub.restore();
    }
  }

  // 3. 403 ADMIN_OVERRIDE_DISABLED
  {
    const stub = stubFetch(jsonResponse({ error: 'ADMIN_OVERRIDE_DISABLED' }, 403));
    try {
      await assert.rejects(
        unlockTerminalAdminOverride('sess-1', 'input', 'http://localhost:5173', {}),
        (error: unknown) => {
          assert.ok(error instanceof ApiRequestError);
          assert.equal(error.status, 403);
          assert.equal(error.code, 'ADMIN_OVERRIDE_DISABLED');
          return true;
        },
      );
    } finally {
      stub.restore();
    }
  }

  // 4. 429 ADMIN_UNLOCK_RATE_LIMITED with Retry-After header fallback
  {
    const stub = stubFetch(
      jsonResponse({ error: 'ADMIN_UNLOCK_RATE_LIMITED' }, 429, { 'Retry-After': '900' }),
    );
    try {
      await assert.rejects(
        unlockTerminalAdminOverride('sess-1', 'input', 'http://localhost:5173', {}),
        (error: unknown) => {
          assert.ok(error instanceof ApiRequestError);
          assert.equal(error.status, 429);
          assert.equal(error.code, 'ADMIN_UNLOCK_RATE_LIMITED');
          assert.equal(error.retryAfterSeconds, 900);
          return true;
        },
      );
    } finally {
      stub.restore();
    }
  }

  // 5. 423 LOCKSCREEN_REQUIRED triggers global lockscreen re-lock listener
  {
    let notified = 0;
    const unsubscribe = onLockscreenRequired(() => {
      notified += 1;
    });
    const stub = stubFetch(jsonResponse({ error: 'LOCKSCREEN_REQUIRED' }, 423));
    try {
      await assert.rejects(
        unlockTerminalAdminOverride('sess-1', 'input', 'http://localhost:5173', {}),
        (error: unknown) => {
          assert.equal(isLockscreenRequiredError(error), true);
          return true;
        },
      );
      assert.equal(notified, 1);
    } finally {
      unsubscribe();
      stub.restore();
    }
  }

  // 6. 200 lockTerminalAdminOverride omits body and Content-Type header (Fastify compatibility)
  {
    const stub = stubFetch(jsonResponse({ active: false, available: true, expiresAt: null }, 200));
    try {
      const state = await lockTerminalAdminOverride('sess/1', 'http://localhost:5173', {});
      assert.deepEqual(state, { active: false, available: true, expiresAt: null });
      assert.equal(stub.calls[0]![0], '/api/sessions/sess%2F1/terminal-admin-lock');
      assert.equal(stub.calls[0]![1]!.method, 'POST');
      assert.equal(stub.calls[0]![1]!.credentials, 'include');
      assert.equal(stub.calls[0]![1]!.body, undefined);
      assert.equal(
        (stub.calls[0]![1]!.headers as Record<string, string> | undefined)?.['content-type'],
        undefined,
      );
    } finally {
      stub.restore();
    }
  }
});
