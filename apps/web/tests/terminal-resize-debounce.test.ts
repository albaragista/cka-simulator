import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  connectTerminalSession,
  createTerminalRefitScheduler,
  normalizeResizeDimensions,
  RESIZE_DEBOUNCE_MS,
  type TerminalLike,
  type TerminalSocketLike,
  type TerminalStatus,
  type TimeoutHandle,
} from '../src/lib/terminalConnection.ts';

const WS_OPEN = 1;
const WS_CLOSED = 3;
const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

class FakeSocket implements TerminalSocketLike {
  readonly url: string;
  readyState = 0;
  sent: string[] = [];
  closed = false;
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

  close(): void {
    this.closed = true;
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

  triggerError(): void {
    this.onerror?.({});
  }
}

class FakeTerminal implements TerminalLike {
  cols: number;
  rows: number;
  output: string[] = [];

  constructor(cols = 80, rows = 24) {
    this.cols = cols;
    this.rows = rows;
  }

  write(data: string): void {
    this.output.push(data);
  }
}

function createFakeTimers() {
  let now = 0;
  let nextId = 1;
  let scheduledCount = 0;
  const timers = new Map<number, { fn: () => void; runAt: number }>();

  const setTimeoutFn = (fn: () => void, ms: number): TimeoutHandle => {
    scheduledCount += 1;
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
    scheduledCount: () => scheduledCount,
  };
}

function createFakeRaf() {
  let nextId = 1;
  const queued = new Map<number, () => void>();
  let totalScheduled = 0;

  const requestFrame = (cb: () => void): number => {
    totalScheduled += 1;
    const id = nextId++;
    queued.set(id, cb);
    return id;
  };

  const cancelFrame = (id: number): void => {
    queued.delete(id);
  };

  const flushFrame = (): void => {
    const batch = [...queued.entries()];
    queued.clear();
    for (const [, cb] of batch) {
      cb();
    }
  };

  return {
    requestFrame,
    cancelFrame,
    flushFrame,
    pendingCount: () => queued.size,
    totalScheduled: () => totalScheduled,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function resizeFrames(ws: FakeSocket): Array<{ type: 'resize'; cols: number; rows: number }> {
  return ws.sent
    .map((raw) => JSON.parse(raw) as Record<string, unknown>)
    .filter((msg) => msg.type === 'resize') as Array<{ type: 'resize'; cols: number; rows: number }>;
}

test('1. Initial connect sends resize once immediately in both local and ticketed modes without breaking SEC-15-01 handshake gate', async () => {
  assert.equal(RESIZE_DEBOUNCE_MS, 100);

  // 1a. Local unticketed mode: pre-open sendResize flushes once immediately on open
  {
    const term = new FakeTerminal(80, 24);
    const sockets: FakeSocket[] = [];
    const timers = createFakeTimers();

    const handle = connectTerminalSession({
      sessionId: 'local-init',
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
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    // Resize called before open is held as pending and flushed immediately on open
    handle.sendResize(96, 28);
    const ws = sockets[0]!;
    assert.equal(ws.sent.length, 0);

    ws.triggerOpen();
    ws.triggerMessage('learner@cka-sandbox:~$ ');
    assert.deepEqual(resizeFrames(ws), [{ type: 'resize', cols: 96, rows: 28 }]);
    assert.equal(timers.activeCount(), 1, 'the heartbeat lease remains scheduled while the socket is open');
    assert.equal(timers.scheduledCount(), 2, 'handshake and heartbeat timers were scheduled');

    handle.dispose();
  }

  // 1b. Ticketed production mode: ONLY ticket on open, 0 resize frames before first server message, 1 immediate resize once handshake completes
  {
    const term = new FakeTerminal(80, 24);
    const statuses: TerminalStatus[] = [];
    const sockets: FakeSocket[] = [];
    const timers = createFakeTimers();

    const handle = connectTerminalSession({
      sessionId: 'prod-init',
      term,
      refit: () => {},
      onStatus: (s) => statuses.push(s),
      currentOrigin: 'https://cka-simulator.just-abay.com',
      env: {
        PROD: true,
        VITE_API_BASE_URL: 'https://api.cka-simulator.just-abay.com',
        VITE_WS_BASE_URL: 'wss://ws.cka-simulator.just-abay.com',
      },
      requestTicket: async () => ({ ticket: 'sec-15-01-ticket' }),
      createWebSocket: (url) => {
        const ws = new FakeSocket(url);
        sockets.push(ws);
        return ws;
      },
      openReadyState: WS_OPEN,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    await flushMicrotasks();
    const ws = sockets[0]!;
    ws.triggerOpen();
    assert.deepEqual(statuses, ['connecting']);
    assert.equal(ws.sent.length, 1);
    assert.deepEqual(JSON.parse(ws.sent[0]!), { type: 'ticket', ticket: 'sec-15-01-ticket' });

    // Multiple pre-handshake sendResize calls emit 0 frames while ticket redemption is in flight
    handle.sendResize(84, 24);
    handle.sendResize(90, 30);
    assert.equal(resizeFrames(ws).length, 0);
    assert.equal(timers.activeCount(), 1, 'the handshake timeout remains armed before the first server frame');

    // Server confirms handshake -> flushes latest pending resize once immediately
    ws.triggerMessage('root@controlplane:~# ');
    assert.deepEqual(statuses, ['connecting', 'open']);
    assert.deepEqual(resizeFrames(ws), [{ type: 'resize', cols: 90, rows: 30 }]);
    assert.equal(timers.activeCount(), 1, 'the heartbeat lease remains scheduled after handshake');

    handle.dispose();
  }
});

test('2. Rapid identical (cols, rows) spam emits 0 extra WS frames and schedules no resize timers, and invalid dimensions are rejected', () => {
  assert.equal(normalizeResizeDimensions(0, 24), null);
  assert.equal(normalizeResizeDimensions(80, 0), null);
  assert.equal(normalizeResizeDimensions(-1, 24), null);
  assert.equal(normalizeResizeDimensions(80, -10), null);
  assert.equal(normalizeResizeDimensions(Number.NaN, 24), null);
  assert.equal(normalizeResizeDimensions(80, Number.POSITIVE_INFINITY), null);
  assert.deepEqual(normalizeResizeDimensions(80.9, 24.1), { cols: 80, rows: 24 });

  const term = new FakeTerminal(80, 24);
  const sockets: FakeSocket[] = [];
  const timers = createFakeTimers();

  const handle = connectTerminalSession({
    sessionId: 'local-spam',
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
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  const ws = sockets[0]!;
  ws.triggerOpen();
    ws.triggerMessage('learner@cka-sandbox:~$ ');
  assert.deepEqual(resizeFrames(ws), [{ type: 'resize', cols: 80, rows: 24 }]);

  // 50 consecutive identical resize calls (simulating 60fps Mobile Safari rAF ticks) -> 0 extra frames, 0 timers
  for (let i = 0; i < 50; i += 1) {
    handle.sendResize(80, 24);
  }
  // Invalid/zero dimensions are also silently ignored
  handle.sendResize(0, 0);
  handle.sendResize(80, 0);
  handle.sendResize(-5, 24);
  handle.sendResize(Number.NaN, 24);
  handle.sendResize(80, Number.POSITIVE_INFINITY);

  timers.advance(500);
  assert.deepEqual(resizeFrames(ws), [{ type: 'resize', cols: 80, rows: 24 }]);
  assert.equal(timers.activeCount(), 1, 'the heartbeat lease remains scheduled while the socket is open');
  assert.equal(timers.scheduledCount(), 2, 'handshake and heartbeat timers were scheduled');

  handle.dispose();
});

test('3. Rapid changing resize storm collapses via ~100ms trailing debounce to 1 final frame, and oscillations cancel to 0 frames', () => {
  const term = new FakeTerminal(80, 24);
  const sockets: FakeSocket[] = [];
  const timers = createFakeTimers();

  const handle = connectTerminalSession({
    sessionId: 'local-debounce',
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
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  const ws = sockets[0]!;
  ws.triggerOpen();
  ws.triggerMessage('learner@cka-sandbox:~$ ');
  assert.deepEqual(resizeFrames(ws), [{ type: 'resize', cols: 80, rows: 24 }]);

  // 3a. Rapid changing storm within < 100ms collapses to 1 final frame
  handle.sendResize(80, 23);
  timers.advance(16);
  handle.sendResize(80, 21);
  timers.advance(16);
  handle.sendResize(80, 19);
  timers.advance(16);
  handle.sendResize(80, 16);

  // Just before 100ms elapses: 0 intermediate frames emitted
  timers.advance(99);
  assert.deepEqual(resizeFrames(ws), [{ type: 'resize', cols: 80, rows: 24 }]);
  assert.equal(timers.activeCount(), 2, 'heartbeat plus the pending resize timer are active');

  // At 100ms: 1 trailing frame with final dimensions
  timers.advance(1);
  assert.deepEqual(resizeFrames(ws), [
    { type: 'resize', cols: 80, rows: 24 },
    { type: 'resize', cols: 80, rows: 16 },
  ]);
  assert.equal(timers.activeCount(), 1, 'the heartbeat lease remains scheduled after resize');

  // 3b. Oscillation 80x16 -> 80x20 -> 80x16 within < 100ms cancels out and emits 0 extra frames
  handle.sendResize(80, 20);
  assert.equal(timers.activeCount(), 2, 'heartbeat plus the pending resize timer are active');
  timers.advance(40);
  handle.sendResize(80, 16);
  assert.equal(timers.activeCount(), 1, 'the heartbeat lease remains scheduled after oscillation cancellation');
  timers.advance(200);
  assert.deepEqual(resizeFrames(ws), [
    { type: 'resize', cols: 80, rows: 24 },
    { type: 'resize', cols: 80, rows: 16 },
  ]);

  // 3c. Repeated identical new size does not starve the debounce timer
  handle.sendResize(80, 28);
  timers.advance(50);
  handle.sendResize(80, 28);
  timers.advance(50);
  assert.deepEqual(resizeFrames(ws), [
    { type: 'resize', cols: 80, rows: 24 },
    { type: 'resize', cols: 80, rows: 16 },
    { type: 'resize', cols: 80, rows: 28 },
  ]);
  assert.equal(timers.activeCount(), 1, 'the heartbeat lease remains scheduled after the trailing resize');

  handle.dispose();
});

test('4. Reconnect cleanly resets lastSentResize so the new connection immediately sends current dimensions once', () => {
  const term = new FakeTerminal(80, 24);
  const sockets: FakeSocket[] = [];
  const timers = createFakeTimers();

  const openConnection = () =>
    connectTerminalSession({
      sessionId: 'local-reconnect',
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
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

  const conn1 = openConnection();
  const ws1 = sockets[0]!;
  ws1.triggerOpen();
  ws1.triggerMessage('learner@cka-sandbox:~$ ');
  assert.deepEqual(resizeFrames(ws1), [{ type: 'resize', cols: 80, rows: 24 }]);

  // Simulate disconnect + reconnect with unchanged terminal dimensions (80x24)
  ws1.triggerClose(1006, 'abnormal closure');
  conn1.dispose();

  const conn2 = openConnection();
  const ws2 = sockets[1]!;
  ws2.triggerOpen();
  ws2.triggerMessage('learner@cka-sandbox:~$ ');
  assert.deepEqual(resizeFrames(ws2), [{ type: 'resize', cols: 80, rows: 24 }]);
  assert.equal(timers.activeCount(), 1, 'the heartbeat lease remains scheduled after reconnect');

  // Deduplication still holds on the reconnected socket
  conn2.sendResize(80, 24);
  timers.advance(200);
  assert.deepEqual(resizeFrames(ws2), [{ type: 'resize', cols: 80, rows: 24 }]);

  conn2.dispose();
});

test('5. Dispose, socket onclose, and socket onerror cancel pending debounce timers with 0 leaks and 0 late frames', () => {
  for (const termination of ['dispose', 'onclose', 'onerror'] as const) {
    const term = new FakeTerminal(80, 24);
    const sockets: FakeSocket[] = [];
    const timers = createFakeTimers();

    const handle = connectTerminalSession({
      sessionId: `local-cancel-${termination}`,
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
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    const ws = sockets[0]!;
    ws.triggerOpen();
    ws.triggerMessage('learner@cka-sandbox:~$ ');
    assert.equal(resizeFrames(ws).length, 1);

    // Queue a debounced resize change
    handle.sendResize(80, 16);
    assert.equal(timers.activeCount(), 2, 'heartbeat plus the pending resize timer are active');
    timers.advance(50);

    if (termination === 'dispose') {
      handle.dispose();
    } else if (termination === 'onclose') {
      ws.triggerClose(1000, 'closed');
    } else {
      ws.triggerError();
    }

    assert.equal(timers.activeCount(), 0, `${termination} must immediately clear pending resize timer`);
    timers.advance(500);
    assert.deepEqual(
      resizeFrames(ws),
      [{ type: 'resize', cols: 80, rows: 24 }],
      `${termination} must prevent any late debounced resize frame`,
    );

    handle.dispose();
  }
});

test('6. Refit consolidation preserves zero-dimension host guard, coalesces overlapping rAFs, skips unchanged host fits, and cleans up on dispose', () => {
  const raf = createFakeRaf();
  const timers = createFakeTimers();
  const sockets: FakeSocket[] = [];
  const term = new FakeTerminal(80, 24);
  let container: { clientWidth: number; clientHeight: number } | null = {
    clientWidth: 0,
    clientHeight: 0,
  };
  let fitCalls = 0;

  let connection: ReturnType<typeof connectTerminalSession> | null = null;
  const scheduler = createTerminalRefitScheduler({
    getContainer: () => container,
    fit: () => {
      fitCalls += 1;
      if (container && container.clientWidth === 390 && container.clientHeight === 520) {
        term.cols = 44;
        term.rows = 22;
      } else if (container && container.clientWidth === 390 && container.clientHeight === 280) {
        term.cols = 44;
        term.rows = 11;
      }
    },
    getTerminalSize: () => ({ cols: term.cols, rows: term.rows }),
    onResize: (cols, rows) => connection?.sendResize(cols, rows),
    requestFrame: raf.requestFrame,
    cancelFrame: raf.cancelFrame,
  });

  connection = connectTerminalSession({
    sessionId: 'mobile-consolidated',
    term,
    refit: () => {
      scheduler.refitNow({ force: true, emitResize: false });
    },
    currentOrigin: 'http://localhost:5173',
    env: {},
    createWebSocket: (url) => {
      const ws = new FakeSocket(url);
      sockets.push(ws);
      return ws;
    },
    openReadyState: WS_OPEN,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  const ws = sockets[0]!;
  ws.triggerOpen();
  ws.triggerMessage('learner@cka-sandbox:~$ ');
  // Hidden mobile tab (0x0): fit() MUST NOT run, initial default term dimensions sent once
  assert.equal(fitCalls, 0);
  assert.deepEqual(resizeFrames(ws), [{ type: 'resize', cols: 80, rows: 24 }]);

  // Scheduling refits while hidden (0x0, 390x0, null) produces 0 fit() calls and 0 resize frames
  scheduler.scheduleRefit();
  raf.flushFrame();
  container = { clientWidth: 390, clientHeight: 0 };
  scheduler.scheduleRefit();
  raf.flushFrame();
  container = null;
  scheduler.scheduleRefit();
  raf.flushFrame();
  assert.equal(fitCalls, 0);
  assert.equal(resizeFrames(ws).length, 1);

  // User switches from Tasks tab -> Terminal tab (390x520): multiple overlapping requests coalesce into 1 rAF & 1 fit
  container = { clientWidth: 390, clientHeight: 520 };
  for (let i = 0; i < 10; i += 1) {
    scheduler.scheduleRefit({ force: i === 0 });
  }
  assert.equal(raf.pendingCount(), 1);
  raf.flushFrame();
  assert.equal(fitCalls, 1);
  timers.advance(RESIZE_DEBOUNCE_MS);
  assert.deepEqual(resizeFrames(ws), [
    { type: 'resize', cols: 80, rows: 24 },
    { type: 'resize', cols: 44, rows: 22 },
  ]);

  // Spurious ResizeObserver callbacks at identical 390x520 skip fit() completely
  scheduler.scheduleRefit();
  raf.flushFrame();
  assert.equal(fitCalls, 1);

  // Forced refit on tab re-entry at unchanged 390x520 runs fit() once for canvas repaint,
  // but terminalConnection deduplicates unchanged (44, 22) -> 0 WS frames & 0 timers!
  scheduler.scheduleRefit({ force: true });
  raf.flushFrame();
  assert.equal(fitCalls, 2);
  assert.equal(timers.activeCount(), 1, 'the heartbeat lease remains scheduled until dispose');
  assert.equal(resizeFrames(ws).length, 2);

  // Keyboard opens (390x280) -> single coalesced fit -> debounced 100ms -> 1 resize frame
  container = { clientWidth: 390, clientHeight: 280 };
  scheduler.scheduleRefit();
  scheduler.scheduleRefit();
  raf.flushFrame();
  assert.equal(fitCalls, 3);
  timers.advance(RESIZE_DEBOUNCE_MS);
  assert.deepEqual(resizeFrames(ws), [
    { type: 'resize', cols: 80, rows: 24 },
    { type: 'resize', cols: 44, rows: 22 },
    { type: 'resize', cols: 44, rows: 11 },
  ]);

  // Disposing cancels any queued rAF cleanly
  container = { clientWidth: 390, clientHeight: 520 };
  scheduler.scheduleRefit();
  assert.equal(raf.pendingCount(), 1);
  scheduler.dispose();
  assert.equal(raf.pendingCount(), 0);
  raf.flushFrame();
  assert.equal(fitCalls, 3);

  connection.dispose();

  // Source-level regression guards for TerminalPane.tsx & useTerminal.ts consolidation
  const terminalPaneSrc = readFileSync(
    path.join(WEB_ROOT, 'src/components/TerminalPane.tsx'),
    'utf8',
  );
  const useTerminalSrc = readFileSync(path.join(WEB_ROOT, 'src/hooks/useTerminal.ts'), 'utf8');

  // TerminalPane must not run a double-rAF loop or re-trigger refit on keyboardOpen state churn
  const paneRefitBlock = terminalPaneSrc.match(
    /const prevVisibleRef = useRef\(visible\);[\s\S]*?refitTerminal,\s*\n\s*\]\);/,
  );
  assert.ok(paneRefitBlock, 'Expected consolidated TerminalPane refit effect');
  assert.doesNotMatch(paneRefitBlock[0], /requestAnimationFrame/);
  assert.doesNotMatch(paneRefitBlock[0], /\bkeyboardOpen\b/);

  // useTerminal hideKeyboard must not schedule an untracked extra requestAnimationFrame
  const hideBlock = useTerminalSrc.match(
    /const hideKeyboard = useCallback\([\s\S]*?\}, \[refitTerminal, updateKeyboardState\]\);/,
  );
  assert.ok(hideBlock, 'Expected consolidated hideKeyboard callback');
  assert.doesNotMatch(hideBlock[0], /requestAnimationFrame/);
});
