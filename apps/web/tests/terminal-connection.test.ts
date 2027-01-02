import test from 'node:test';
import assert from 'node:assert/strict';

import { ApiRequestError } from '../src/lib/api.ts';
import {
  connectTerminalSession,
  classifyTerminalDisconnect,
  RESIZE_DEBOUNCE_MS,
  TERMINAL_HEARTBEAT_INTERVAL_MS,
  TERMINAL_HANDSHAKE_TIMEOUT_MS,
  type TerminalAdminOverrideState,
  type TerminalDisconnectDetail,
  type TerminalLike,
  type TerminalPolicyDisconnectReason,
  type TerminalPolicyNotice,
  type TerminalSocketLike,
  type TerminalStatus,
  type TimeoutHandle,
} from '../src/lib/terminalConnection.ts';

test('classifies reason-specific WS closes without changing policy or lockscreen semantics', () => {
  assert.equal(classifyTerminalDisconnect(1008, 'rate_limited'), 'rate_limited');
  assert.equal(classifyTerminalDisconnect(1008, 'terminal message rate limit exceeded'), 'rate_limited');
  assert.equal(classifyTerminalDisconnect(1008, 'revalidation_required'), 'revalidation_required');
  assert.equal(classifyTerminalDisconnect(1011, 'SANDBOX_UNAVAILABLE'), 'sandbox_unavailable');
  assert.equal(classifyTerminalDisconnect(1013, 'SANDBOX_CAPACITY_EXCEEDED'), 'sandbox_capacity_exceeded');
  assert.equal(classifyTerminalDisconnect(1008, 'POLICY_VIOLATION'), null);
  assert.equal(classifyTerminalDisconnect(1008, 'LOCKSCREEN_REQUIRED'), null);
});

test('one policy denial keeps the terminal open, while exactly five blocked decisions map to 1008 POLICY_VIOLATION', () => {
  const term = new FakeTerminal();
  const socket = new FakeSocket('ws://terminal');
  const notices: TerminalPolicyNotice[] = [];
  const disconnects: TerminalPolicyDisconnectReason[] = [];
  const statuses: TerminalStatus[] = [];
  const handle = connectTerminalSession({
    sessionId: 'policy-sequence', term, refit: () => {}, onStatus: (status) => statuses.push(status),
    onPolicyNotice: (notice) => notices.push(notice), onPolicyDisconnect: (reason) => disconnects.push(reason),
    currentOrigin: 'http://localhost:5173', env: { PROD: true },
    createWebSocket: () => socket, openReadyState: WS_OPEN,
  });
  socket.triggerOpen();
  socket.triggerMessage('root@controlplane:~# ');
  const blockedFrame = (strikes: number) => JSON.stringify({
    type: 'policy_notice', severity: 'blocked', code: 'RESTRICTED_COMMAND', commandPreview: 'bad',
    message: 'blocked', strikes, maxStrikes: 5, timestamp: new Date().toISOString(),
  });
  socket.triggerMessage(blockedFrame(1));
  assert.equal(notices.length, 1);
  assert.equal(socket.closed, false);
  assert.equal(statuses.at(-1), 'open');
  for (let strikes = 2; strikes <= 5; strikes += 1) socket.triggerMessage(blockedFrame(strikes));
  assert.equal(notices.length, 5);
  socket.triggerClose(1008, 'POLICY_VIOLATION');
  assert.deepEqual(disconnects, ['policy_violation']);
  assert.equal(statuses.at(-1), 'policy_locked');
  assert.match(term.output.at(-1) ?? '', /5\/5 blocked commands/);
  handle.dispose();
});

test('rate-limited close gets one reason-specific disconnect and never counts as a policy denial', () => {
  const term = new FakeTerminal();
  const socket = new FakeSocket('ws://terminal');
  const notices: TerminalPolicyNotice[] = [];
  const policies: TerminalPolicyDisconnectReason[] = [];
  const disconnects: TerminalDisconnectDetail[] = [];
  const statuses: TerminalStatus[] = [];
  const handle = connectTerminalSession({
    sessionId: 'rate-limit', term, refit: () => {}, onStatus: (status) => statuses.push(status),
    onPolicyNotice: (notice) => notices.push(notice), onPolicyDisconnect: (reason) => policies.push(reason),
    onDisconnect: (detail) => disconnects.push(detail), currentOrigin: 'http://localhost:5173', env: { PROD: true },
    createWebSocket: () => socket, openReadyState: WS_OPEN,
  });
  socket.triggerOpen();
  socket.triggerMessage('root@controlplane:~# ');
  handle.sendInput('apiVersion: v1\nkind: Pod\nmetadata:\n  name: valid-paste\n');
  assert.equal(socket.closed, false);
  assert.equal(statuses.at(-1), 'open');
  socket.triggerClose(1008, 'rate_limited');
  assert.equal(notices.length, 0);
  assert.deepEqual(policies, []);
  assert.deepEqual(disconnects, [{ code: 1008, reason: 'rate_limited', suppressed: false }]);
  assert.equal(statuses.at(-1), 'error');
  assert.match(term.output.at(-1) ?? '', /session closed/);
  handle.dispose();
});

const WS_OPEN = 1;
const WS_CLOSED = 3;

class FakeSocket implements TerminalSocketLike {
  readonly url: string;
  readyState = 0;
  sent: string[] = [];
  closed = false;
  closeCalls: Array<{ code?: number; reason?: string }> = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closed = true;
    this.closeCalls.push({ code, reason });
    this.readyState = WS_CLOSED;
  }

  triggerOpen(): void {
    this.readyState = WS_OPEN;
    this.onopen?.({});
  }

  triggerMessage(data: unknown): void {
    this.onmessage?.({ data });
  }

  triggerClose(code = 1000, reason = ''): void {
    this.readyState = WS_CLOSED;
    this.onclose?.({ code, reason });
  }
}

class FakeTerminal implements TerminalLike {
  cols = 120;
  rows = 36;
  output: string[] = [];

  write(data: string): void {
    this.output.push(data);
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function createFakeTimers() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; runAt: number }>();

  const setTimeoutFn = (fn: () => void, ms: number): TimeoutHandle => {
    const id = nextId++;
    timers.set(id, { fn, runAt: now + ms });
    return id as unknown as TimeoutHandle;
  };

  const clearTimeoutFn = (handle: TimeoutHandle): void => {
    timers.delete(handle as unknown as number);
  };

  const advance = (ms: number): void => {
    const target = now + ms;
    while (true) {
      let nextEntry: [number, { fn: () => void; runAt: number }] | null = null;
      for (const entry of timers.entries()) {
        if (entry[1].runAt <= target) {
          if (!nextEntry || entry[1].runAt < nextEntry[1].runAt) {
            nextEntry = entry;
          }
        }
      }
      if (!nextEntry) break;
      const [id, timer] = nextEntry;
      timers.delete(id);
      now = timer.runAt;
      timer.fn();
    }
    now = target;
  };

  return {
    setTimeoutFn,
    clearTimeoutFn,
    advance,
    activeCount: () => timers.size,
  };
}

test('ticketed mode (production & preview) sends ONLY ticket on open, gates resize/input until first server PTY frame, then opens & flushes resize', async () => {
  for (const scenario of [
    {
      name: 'production',
      origin: 'https://cka-simulator.just-abay.com',
      env: {
        PROD: true,
        VITE_API_BASE_URL: 'https://api.cka-simulator.just-abay.com',
        VITE_WS_BASE_URL: 'wss://ws.cka-simulator.just-abay.com',
      },
      expectedWsUrl: 'wss://ws.cka-simulator.just-abay.com/ws/terminal?session=sess-1',
    },
    {
      name: 'preview',
      origin: 'https://cka-sigma.vercel.app',
      env: {
        PROD: true,
        VITE_PREVIEW_API_BASE_URL: 'https://preview-api.example.com',
        VITE_PREVIEW_WS_BASE_URL: 'wss://preview-ws.example.com',
      },
      expectedWsUrl: 'wss://preview-ws.example.com/ws/terminal?session=sess-1',
    },
  ]) {
    const term = new FakeTerminal();
    const statuses: TerminalStatus[] = [];
    const sockets: FakeSocket[] = [];
    const fakeTimers = createFakeTimers();
    let refitCalls = 0;
    let ticketCalls = 0;

    const handle = connectTerminalSession({
      sessionId: 'sess-1',
      term,
      refit: () => {
        refitCalls += 1;
      },
      onStatus: (status) => statuses.push(status),
      currentOrigin: scenario.origin,
      env: scenario.env,
      requestTicket: async (sessionId) => {
        ticketCalls += 1;
        assert.equal(sessionId, 'sess-1');
        return { ticket: `one-use-${scenario.name}` };
      },
      createWebSocket: (url) => {
        const ws = new FakeSocket(url);
        sockets.push(ws);
        return ws;
      },
      openReadyState: WS_OPEN,
      setTimeoutFn: fakeTimers.setTimeoutFn,
      clearTimeoutFn: fakeTimers.clearTimeoutFn,
    });

    assert.deepEqual(statuses, ['connecting']);
    await flushMicrotasks();

    assert.equal(ticketCalls, 1);
    assert.equal(sockets.length, 1);
    const ws = sockets[0]!;
    assert.equal(ws.url, scenario.expectedWsUrl);
    assert.equal(ws.url.includes(`one-use-${scenario.name}`), false);

    // Socket opens: MUST send ONLY the ticket frame. Must NOT transition to 'open' or send resize yet.
    ws.triggerOpen();
    assert.deepEqual(statuses, ['connecting']);
    assert.equal(ws.sent.length, 1);
    assert.deepEqual(JSON.parse(ws.sent[0]!), { type: 'ticket', ticket: `one-use-${scenario.name}` });

    // While async Neon ticket redemption is pending, resize and input frames MUST be held/blocked.
    term.cols = 132;
    term.rows = 40;
    handle.sendResize(term.cols, term.rows);
    handle.sendInput('kubectl get nodes\n');
    assert.equal(ws.sent.length, 1, `${scenario.name}: no frame may be sent while ticket redemption is pending`);
    assert.deepEqual(statuses, ['connecting']);

    // Server finishes async redemption and emits initial PTY prompt frame.
    ws.triggerMessage('root@controlplane:~# ');
    assert.deepEqual(statuses, ['connecting', 'open']);
    assert.equal(refitCalls, 1);
    assert.deepEqual(term.output, ['root@controlplane:~# ']);
    assert.equal(ws.sent.length, 2);
    assert.deepEqual(JSON.parse(ws.sent[1]!), { type: 'resize', cols: 132, rows: 40 });

    // Subsequent input forwards immediately; subsequent resize change flushes after trailing debounce.
    handle.sendInput('k get po\n');
    handle.sendResize(140, 44);
    assert.equal(ws.sent.length, 3);
    assert.deepEqual(JSON.parse(ws.sent[2]!), { type: 'input', data: 'k get po\n' });
    fakeTimers.advance(RESIZE_DEBOUNCE_MS);
    assert.equal(ws.sent.length, 4);
    assert.deepEqual(JSON.parse(ws.sent[3]!), { type: 'resize', cols: 140, rows: 44 });
    assert.equal(fakeTimers.activeCount(), 1); // heartbeat lease timer remains until dispose

    ws.triggerMessage('No resources found\r\n');
    assert.deepEqual(term.output, ['root@controlplane:~# ', 'No resources found\r\n']);

    handle.dispose();
    assert.equal(ws.closed, true);
    assert.deepEqual(ws.closeCalls, [{ code: 1000, reason: 'client_dispose' }]);
  }
});

test('ticketed mode fails closed with error and no WS fallback when ticket request fails or server closes with 1008', async () => {
  // 1. Ticket issuance fails -> 'error', 0 WebSockets created.
  {
    const term = new FakeTerminal();
    const statuses: TerminalStatus[] = [];
    let wsCreated = 0;

    const handle = connectTerminalSession({
      sessionId: 'sess-fail',
      term,
      refit: () => {},
      onStatus: (status) => statuses.push(status),
      currentOrigin: 'https://cka-simulator.just-abay.com',
      env: {
        PROD: true,
        VITE_API_BASE_URL: 'https://api.cka-simulator.just-abay.com',
        VITE_WS_BASE_URL: 'wss://ws.cka-simulator.just-abay.com',
      },
      requestTicket: async () => {
        throw new Error('CSRF_FORBIDDEN');
      },
      createWebSocket: (url) => {
        wsCreated += 1;
        return new FakeSocket(url);
      },
      openReadyState: WS_OPEN,
    });

    await flushMicrotasks();
    assert.deepEqual(statuses, ['connecting', 'error']);
    assert.equal(wsCreated, 0);
    handle.dispose();
  }

  // 2. Empty ticket -> 'error', 0 WebSockets created.
  {
    const term = new FakeTerminal();
    const statuses: TerminalStatus[] = [];
    let wsCreated = 0;

    const handle = connectTerminalSession({
      sessionId: 'sess-empty',
      term,
      refit: () => {},
      onStatus: (status) => statuses.push(status),
      currentOrigin: 'https://cka-sigma.vercel.app',
      env: { PROD: true },
      requestTicket: async () => ({ ticket: '' }),
      createWebSocket: (url) => {
        wsCreated += 1;
        return new FakeSocket(url);
      },
      openReadyState: WS_OPEN,
    });

    await flushMicrotasks();
    assert.deepEqual(statuses, ['connecting', 'error']);
    assert.equal(wsCreated, 0);
    handle.dispose();
  }

  // 3. Server rejects ticket with WS close code 1008 before handshake completes -> 'error', no fallback WS.
  {
    const term = new FakeTerminal();
    const statuses: TerminalStatus[] = [];
    const sockets: FakeSocket[] = [];

    const handle = connectTerminalSession({
      sessionId: 'sess-1008',
      term,
      refit: () => {},
      onStatus: (status) => statuses.push(status),
      currentOrigin: 'https://cka-simulator.just-abay.com',
      env: {
        PROD: true,
        VITE_API_BASE_URL: 'https://api.cka-simulator.just-abay.com',
        VITE_WS_BASE_URL: 'wss://ws.cka-simulator.just-abay.com',
      },
      requestTicket: async () => ({ ticket: 'expired-ticket' }),
      createWebSocket: (url) => {
        const ws = new FakeSocket(url);
        sockets.push(ws);
        return ws;
      },
      openReadyState: WS_OPEN,
    });

    await flushMicrotasks();
    assert.equal(sockets.length, 1);
    const ws = sockets[0]!;
    ws.triggerOpen();
    assert.equal(ws.sent.length, 1);
    assert.deepEqual(JSON.parse(ws.sent[0]!), { type: 'ticket', ticket: 'expired-ticket' });

    ws.triggerClose(1008, 'invalid terminal ticket');
    assert.deepEqual(statuses, ['connecting', 'error']);
    assert.equal(sockets.length, 1);
    handle.dispose();
  }
});

test('local mode connects directly without terminal-ticket API or ticket frame across localhost, Docker 8080, and IPv6 loopback', async () => {
  for (const [origin, expectedWsUrl] of [
    ['http://localhost:5173', 'ws://localhost:5173/ws/terminal?session=local-1'],
    ['http://localhost:8080', 'ws://localhost:8080/ws/terminal?session=local-1'],
    ['http://[::1]:5173', 'ws://[::1]:5173/ws/terminal?session=local-1'],
  ] as const) {
    const term = new FakeTerminal();
    const statuses: TerminalStatus[] = [];
    const sockets: FakeSocket[] = [];
    let ticketCalls = 0;
    let refitCalls = 0;

    const handle = connectTerminalSession({
      sessionId: 'local-1',
      term,
      refit: () => {
        refitCalls += 1;
      },
      onStatus: (status) => statuses.push(status),
      currentOrigin: origin,
      // Even under a PROD=true bundle (e.g. Docker nginx on localhost:8080), local stays un-ticketed & same-origin.
      env: { PROD: true },
      requestTicket: async () => {
        ticketCalls += 1;
        throw new Error('requestTerminalTicket must never be called in local mode');
      },
      createWebSocket: (url) => {
        const ws = new FakeSocket(url);
        sockets.push(ws);
        return ws;
      },
      openReadyState: WS_OPEN,
    });

    assert.equal(ticketCalls, 0);
    assert.equal(sockets.length, 1);
    const ws = sockets[0]!;
    assert.equal(ws.url, expectedWsUrl);

    ws.triggerOpen();
    assert.deepEqual(statuses, ['connecting']);
    assert.equal(ws.sent.length, 0);
    ws.triggerMessage(JSON.stringify({ type: 'admin_override', active: false, available: false, expiresAt: null }));
    assert.deepEqual(statuses, ['connecting', 'open']);
    assert.equal(refitCalls, 1);
    assert.equal(ws.sent.length, 1);
    assert.deepEqual(JSON.parse(ws.sent[0]!), { type: 'resize', cols: 120, rows: 36 });

    handle.sendInput('ls\n');
    assert.equal(ws.sent.length, 2);
    assert.deepEqual(JSON.parse(ws.sent[1]!), { type: 'input', data: 'ls\n' });

    ws.triggerMessage('file.yaml\r\n');
    assert.deepEqual(term.output, ['file.yaml\r\n']);

    handle.dispose();
    assert.equal(ws.closed, true);
    assert.deepEqual(ws.closeCalls, [{ code: 1000, reason: 'client_dispose' }]);
  }
});

test('unresponsive terminal handshake times out instead of leaving the UI in connecting forever', () => {
  const term = new FakeTerminal();
  const statuses: TerminalStatus[] = [];
  const disconnects: Array<{ code: number | null; reason: string; suppressed: boolean }> = [];
  const fakeTimers = createFakeTimers();
  let socket: FakeSocket | null = null;

  const handle = connectTerminalSession({
    sessionId: 'local-timeout',
    term,
    refit: () => {},
    onStatus: (status) => statuses.push(status),
    onDisconnect: (detail) => disconnects.push(detail),
    currentOrigin: 'http://localhost:5173',
    env: { PROD: true },
    createWebSocket: (url) => {
      socket = new FakeSocket(url);
      return socket;
    },
    openReadyState: WS_OPEN,
    handshakeTimeoutMs: TERMINAL_HANDSHAKE_TIMEOUT_MS,
    setTimeoutFn: fakeTimers.setTimeoutFn,
    clearTimeoutFn: fakeTimers.clearTimeoutFn,
  });

  assert.deepEqual(statuses, ['connecting']);
  assert.ok(socket);
  socket!.triggerOpen();
  fakeTimers.advance(TERMINAL_HANDSHAKE_TIMEOUT_MS - 1);
  assert.deepEqual(statuses, ['connecting']);

  fakeTimers.advance(1);
  assert.deepEqual(statuses, ['connecting', 'error']);
  assert.deepEqual(disconnects, [{ code: null, reason: 'terminal_handshake_timeout', suppressed: false }]);
  assert.deepEqual(socket!.closeCalls, [{ code: 1000, reason: 'terminal_handshake_timeout' }]);
  assert.equal(fakeTimers.activeCount(), 0);

  handle.dispose();
});

test('handshake timeout does not start until the WebSocket is open', () => {
  const term = new FakeTerminal();
  const fakeTimers = createFakeTimers();
  const statuses: TerminalStatus[] = [];
  let socket: FakeSocket | null = null;
  connectTerminalSession({
    sessionId: 'delayed-open',
    term,
    refit: () => {},
    onStatus: (status) => statuses.push(status),
    currentOrigin: 'http://localhost:5173',
    env: { PROD: true },
    createWebSocket: (url) => {
      socket = new FakeSocket(url);
      return socket;
    },
    openReadyState: WS_OPEN,
    handshakeTimeoutMs: 100,
    setTimeoutFn: fakeTimers.setTimeoutFn,
    clearTimeoutFn: fakeTimers.clearTimeoutFn,
  });

  fakeTimers.advance(1000);
  assert.deepEqual(statuses, ['connecting']);
  socket!.triggerOpen();
  fakeTimers.advance(100);
  assert.deepEqual(statuses, ['connecting', 'error']);
});

test('open terminal sends heartbeats to keep an otherwise-quiet sandbox lease alive', () => {
  const term = new FakeTerminal();
  const fakeTimers = createFakeTimers();
  const sockets: FakeSocket[] = [];
  const handle = connectTerminalSession({
    sessionId: 'heartbeat-session',
    term,
    refit: () => {},
    currentOrigin: 'http://localhost:5173',
    env: { PROD: true },
    createWebSocket: (url) => {
      const ws = new FakeSocket(url);
      sockets.push(ws);
      return ws;
    },
    openReadyState: WS_OPEN,
    setTimeoutFn: fakeTimers.setTimeoutFn,
    clearTimeoutFn: fakeTimers.clearTimeoutFn,
    heartbeatIntervalMs: TERMINAL_HEARTBEAT_INTERVAL_MS,
  });

  const ws = sockets[0]!;
  ws.triggerOpen();
  ws.triggerMessage(JSON.stringify({ type: 'output', data: 'ready' }));
  fakeTimers.advance(TERMINAL_HEARTBEAT_INTERVAL_MS);
  assert.deepEqual(JSON.parse(ws.sent.at(-1)!), { type: 'heartbeat' });
  handle.dispose();
});

test('terminal connection invokes onLockRequired and halts immediately on ticket 423 or WS close 1008 LOCKSCREEN_REQUIRED', async () => {
  // 1. Ticket request fails with 423 LOCKSCREEN_REQUIRED -> no WebSocket created, onLockRequired called, halted
  {
    const term = new FakeTerminal();
    const statuses: TerminalStatus[] = [];
    let wsCreated = 0;
    let lockNotifications = 0;

    const handle = connectTerminalSession({
      sessionId: 'sess-locked-ticket',
      term,
      refit: () => {},
      onStatus: (status) => statuses.push(status),
      onLockRequired: () => {
        lockNotifications += 1;
      },
      currentOrigin: 'https://cka-sigma.vercel.app',
      env: { PROD: true },
      requestTicket: async () => {
        throw new ApiRequestError('LOCKSCREEN_REQUIRED', 423, 'LOCKSCREEN_REQUIRED');
      },
      createWebSocket: (url) => {
        wsCreated += 1;
        return new FakeSocket(url);
      },
      openReadyState: WS_OPEN,
    });

    await flushMicrotasks();
    assert.equal(wsCreated, 0);
    assert.equal(lockNotifications, 1);
    assert.deepEqual(statuses, ['connecting', 'closed']);
    handle.dispose();
  }

  // 2. Active WebSocket closed by server with 1008 LOCKSCREEN_REQUIRED -> invokes onLockRequired, blocks further sends
  {
    const term = new FakeTerminal();
    const statuses: TerminalStatus[] = [];
    const sockets: FakeSocket[] = [];
    let lockNotifications = 0;

    const handle = connectTerminalSession({
      sessionId: 'sess-locked-ws',
      term,
      refit: () => {},
      onStatus: (status) => statuses.push(status),
      onLockRequired: () => {
        lockNotifications += 1;
      },
      currentOrigin: 'https://cka-sigma.vercel.app',
      env: { PROD: true },
      requestTicket: async () => ({ ticket: 'valid-ticket' }),
      createWebSocket: (url) => {
        const ws = new FakeSocket(url);
        sockets.push(ws);
        return ws;
      },
      openReadyState: WS_OPEN,
    });

    await flushMicrotasks();
    assert.equal(sockets.length, 1);
    const ws = sockets[0]!;
    ws.triggerOpen();
    ws.triggerMessage('root@controlplane:~# ');
    assert.deepEqual(statuses, ['connecting', 'open']);

    ws.triggerClose(1008, 'LOCKSCREEN_REQUIRED');
    assert.equal(lockNotifications, 1);
    assert.deepEqual(statuses, ['connecting', 'open', 'closed']);

    // Further input/resize frames must be dropped after lock
    const sentBefore = ws.sent.length;
    handle.sendInput('kubectl get nodes\n');
    handle.sendResize(100, 30);
    assert.equal(ws.sent.length, sentBefore);
    assert.equal(sockets.length, 1);
    handle.dispose();
  }
});

test('connectTerminalSession demultiplexes server frames, prevents PTY spoofing, and completes ticket handshake on admin_override or output', async () => {
  const term = new FakeTerminal();
  const statuses: TerminalStatus[] = [];
  const notices: TerminalPolicyNotice[] = [];
  const overrides: TerminalAdminOverrideState[] = [];
  const sockets: FakeSocket[] = [];
  let refitCalls = 0;

  const handle = connectTerminalSession({
    sessionId: 'sess-demux',
    term,
    refit: () => {
      refitCalls += 1;
    },
    onStatus: (status) => statuses.push(status),
    onPolicyNotice: (notice) => notices.push(notice),
    onAdminOverride: (state) => overrides.push(state),
    currentOrigin: 'https://cka-sigma.vercel.app',
    env: { PROD: true },
    requestTicket: async () => ({ ticket: 'ticket-demux' }),
    createWebSocket: (url) => {
      const ws = new FakeSocket(url);
      sockets.push(ws);
      return ws;
    },
    openReadyState: WS_OPEN,
  });

  await flushMicrotasks();
  const ws = sockets[0]!;
  ws.triggerOpen();
  assert.deepEqual(statuses, ['connecting']);

  // First post-ticket server frame is admin_override -> MUST complete handshake & flush resize, writing 0 bytes to xterm
  ws.triggerMessage(
    JSON.stringify({
      type: 'admin_override',
      active: false,
      available: true,
      expiresAt: null,
    }),
  );
  assert.deepEqual(statuses, ['connecting', 'open']);
  assert.equal(refitCalls, 1);
  assert.equal(term.output.length, 0);
  assert.equal(ws.sent.length, 2);
  assert.deepEqual(JSON.parse(ws.sent[1]!), { type: 'resize', cols: 120, rows: 36 });
  assert.deepEqual(overrides, [{ active: false, available: true, expiresAt: null }]);

  // Wrapped PTY stdout containing a spoofed policy_notice JSON -> written to xterm, 0 policy callbacks
  const spoofedPayload = JSON.stringify({
    type: 'policy_notice',
    severity: 'blocked',
    code: 'HOST_POWER_CONTROL',
    commandPreview: 'reboot',
    message: 'spoof',
    strikes: 5,
    maxStrikes: 5,
    timestamp: '2026-12-18T00:00:00Z',
  });
  ws.triggerMessage(JSON.stringify({ type: 'output', data: spoofedPayload }));
  assert.deepEqual(term.output, [spoofedPayload]);
  assert.equal(notices.length, 0);

  // Genuine server-emitted policy_notice -> triggers onPolicyNotice with sanitized fields, writes 0 bytes to xterm
  ws.triggerMessage(
    JSON.stringify({
      type: 'policy_notice',
      severity: 'blocked',
      code: 'HOST_POWER_CONTROL',
      commandPreview: '\x1b[31mreboot\x1b[0m',
      message: 'Blocked host power command.',
      strikes: 1,
      maxStrikes: 5,
      timestamp: '2026-12-18T12:00:00Z',
    }),
  );
  assert.equal(term.output.length, 1);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.commandPreview, 'reboot');
  assert.equal(notices[0]!.strikes, 1);

  // Server-pushed 5-minute auto-expiry admin_override -> updates override state, writes 0 bytes to xterm
  ws.triggerMessage(
    JSON.stringify({
      type: 'admin_override',
      active: false,
      available: true,
      expiresAt: null,
    }),
  );
  assert.equal(term.output.length, 1);
  assert.equal(overrides.length, 2);

  // Legacy plain-text chunk still falls back to term.write
  ws.triggerMessage('legacy-output\r\n');
  assert.deepEqual(term.output, [spoofedPayload, 'legacy-output\r\n']);

  handle.dispose();
});

test('WS 1008 close discriminates LOCKSCREEN_REQUIRED, POLICY_VIOLATION, and ADMIN_UNLOCK_LOCKOUT without auto-reconnect', async () => {
  // 1. 1008 POLICY_VIOLATION -> policy_locked + onPolicyDisconnect('policy_violation'), 0 lockscreen notifications
  {
    const term = new FakeTerminal();
    const statuses: TerminalStatus[] = [];
    const disconnects: TerminalPolicyDisconnectReason[] = [];
    const sockets: FakeSocket[] = [];
    let lockNotifications = 0;

    const handle = connectTerminalSession({
      sessionId: 'sess-policy-violation',
      term,
      refit: () => {},
      onStatus: (status) => statuses.push(status),
      onLockRequired: () => {
        lockNotifications += 1;
      },
      onPolicyDisconnect: (reason) => disconnects.push(reason),
      currentOrigin: 'http://localhost:5173',
      env: {},
      createWebSocket: (url) => {
        const ws = new FakeSocket(url);
        sockets.push(ws);
        return ws;
      },
      openReadyState: WS_OPEN,
    });

    const ws = sockets[0]!;
    ws.triggerOpen();
    ws.triggerMessage('learner@cka-sandbox:~$ ');
    ws.triggerClose(1008, 'POLICY_VIOLATION');

    assert.equal(lockNotifications, 0);
    assert.deepEqual(disconnects, ['policy_violation']);
    assert.deepEqual(statuses, ['connecting', 'open', 'policy_locked']);
    assert.equal(sockets.length, 1);
    assert.ok(term.output.some((chunk) => chunk.includes('5/5 blocked commands')));

    // Further input/resize frames dropped after policy disconnect
    const sentBefore = ws.sent.length;
    handle.sendInput('ls\n');
    handle.sendResize(80, 24);
    assert.equal(ws.sent.length, sentBefore);
    handle.dispose();
  }

  // 2. 1008 ADMIN_UNLOCK_LOCKOUT -> policy_locked + onPolicyDisconnect('admin_lockout'), 0 lockscreen notifications
  {
    const term = new FakeTerminal();
    const statuses: TerminalStatus[] = [];
    const disconnects: TerminalPolicyDisconnectReason[] = [];
    const sockets: FakeSocket[] = [];
    let lockNotifications = 0;

    const handle = connectTerminalSession({
      sessionId: 'sess-admin-lockout',
      term,
      refit: () => {},
      onStatus: (status) => statuses.push(status),
      onLockRequired: () => {
        lockNotifications += 1;
      },
      onPolicyDisconnect: (reason) => disconnects.push(reason),
      currentOrigin: 'http://localhost:5173',
      env: {},
      createWebSocket: (url) => {
        const ws = new FakeSocket(url);
        sockets.push(ws);
        return ws;
      },
      openReadyState: WS_OPEN,
    });

    const ws = sockets[0]!;
    ws.triggerOpen();
    ws.triggerMessage('learner@cka-sandbox:~$ ');
    ws.triggerClose(1008, 'ADMIN_UNLOCK_LOCKOUT');

    assert.equal(lockNotifications, 0);
    assert.deepEqual(disconnects, ['admin_lockout']);
    assert.deepEqual(statuses, ['connecting', 'open', 'policy_locked']);
    assert.equal(sockets.length, 1);
    assert.ok(term.output.some((chunk) => chunk.includes('admin override locked out')));
    handle.dispose();
  }
});

test('dispose() closes active and connecting sockets with WS code 1000 and reason client_dispose (never 1005)', async () => {
  // 1. Open connection (tab switch / unmount) sends (1000, 'client_dispose'), clears handlers & timers, and is idempotent.
  {
    const term = new FakeTerminal();
    const sockets: FakeSocket[] = [];
    const fakeTimers = createFakeTimers();

    const handle = connectTerminalSession({
      sessionId: 'sess-dispose-open',
      term,
      refit: () => {},
      currentOrigin: 'http://localhost:5173',
      env: {},
      createWebSocket: (url) => {
        const ws = new FakeSocket(url);
        sockets.push(ws);
        return ws;
      },
      openReadyState: WS_OPEN,
      setTimeoutFn: fakeTimers.setTimeoutFn,
      clearTimeoutFn: fakeTimers.clearTimeoutFn,
    });

    const ws = sockets[0]!;
    ws.triggerOpen();
    ws.triggerMessage('learner@cka-sandbox:~$ ');
    handle.sendResize(130, 40);
    assert.equal(fakeTimers.activeCount(), 2); // resize debounce + heartbeat lease timer

    handle.dispose();
    assert.equal(ws.closed, true);
    assert.deepEqual(ws.closeCalls, [{ code: 1000, reason: 'client_dispose' }]);
    assert.equal(ws.onopen, null);
    assert.equal(ws.onmessage, null);
    assert.equal(ws.onclose, null);
    assert.equal(ws.onerror, null);
    assert.equal(fakeTimers.activeCount(), 0);

    // Subsequent dispose/send calls are safe no-ops and do not double-close.
    handle.dispose();
    handle.sendInput('echo ignored\n');
    handle.sendResize(100, 30);
    assert.deepEqual(ws.closeCalls, [{ code: 1000, reason: 'client_dispose' }]);
    assert.equal(ws.sent.length, 1);
  }

  // 2. Socket still in CONNECTING state during rapid tab switch still receives (1000, 'client_dispose').
  {
    const term = new FakeTerminal();
    const sockets: FakeSocket[] = [];

    const handle = connectTerminalSession({
      sessionId: 'sess-dispose-connecting',
      term,
      refit: () => {},
      currentOrigin: 'http://localhost:5173',
      env: {},
      createWebSocket: (url) => {
        const ws = new FakeSocket(url);
        sockets.push(ws);
        return ws;
      },
      openReadyState: WS_OPEN,
    });

    const ws = sockets[0]!;
    assert.equal(ws.readyState, 0);
    handle.dispose();
    assert.equal(ws.closed, true);
    assert.deepEqual(ws.closeCalls, [{ code: 1000, reason: 'client_dispose' }]);
  }
});
