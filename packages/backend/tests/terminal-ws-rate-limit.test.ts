import assert from 'node:assert/strict';
import test from 'node:test';
import WebSocket from 'ws';

import { loadContent } from '../src/content.ts';
import { MetricsRegistry } from '../src/observability.ts';
import {
  TERMINAL_MAX_PAYLOAD_BYTES,
  TERMINAL_RESIZE_MIN_INTERVAL_MS,
  TERMINAL_WS_BYTE_BURST,
  TERMINAL_WS_BYTES_PER_SEC,
  TERMINAL_WS_MESSAGE_BURST,
  TERMINAL_WS_MESSAGES_PER_SEC,
  TerminalWsRateLimiter,
  buildServer,
  resolveTerminalWsRateLimitConfig,
} from '../src/server.ts';
import {
  TERMINAL_MAX_COLS,
  TERMINAL_MAX_ROWS,
  TERMINAL_MIN_COLS,
  TERMINAL_MIN_ROWS,
  validateTerminalDimensions,
  type PtyProcessLike,
} from '../src/terminal.ts';
import { getSharedTestSandboxRuntimeDir } from './helpers/sandboxRuntimeDir.ts';

interface FakePtyRecorder {
  pty: PtyProcessLike;
  writes: string[];
  resizes: Array<{ cols: number; rows: number }>;
  killed: boolean;
  emitData: (chunk: string) => void;
  emitExit: (exitCode?: number) => void;
}

function createFakePtyRecorder(initialPrompt = 'cka$ '): FakePtyRecorder {
  const dataHandlers: Array<(chunk: string) => void> = [];
  const exitHandlers: Array<(ev: { exitCode: number }) => void> = [];
  const recorder: FakePtyRecorder = {
    writes: [],
    resizes: [],
    killed: false,
    emitData(chunk: string) {
      for (const h of dataHandlers) h(chunk);
    },
    emitExit(exitCode = 0) {
      for (const h of exitHandlers) h({ exitCode });
    },
    pty: {
      onData(handler) {
        dataHandlers.push(handler);
        queueMicrotask(() => handler(initialPrompt));
      },
      onExit(handler) {
        exitHandlers.push(handler);
      },
      write(data) {
        recorder.writes.push(data);
      },
      resize(cols, rows) {
        recorder.resizes.push({ cols, rows });
      },
      kill() {
        recorder.killed = true;
      },
    },
  };
  return recorder;
}

function parsePromSample(text: string, sampleName: string): number {
  const escaped = sampleName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`^${escaped}\\s+([0-9.eE+-]+)$`, 'm').exec(text);
  return match ? Number(match[1]) : 0;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2_000,
  stepMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(stepMs);
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function makeLiveSession(id: string, clusterName = 'cka-ws-rate-test') {
  return {
    id,
    status: 'running' as const,
    cluster: { name: clusterName, context: `kind-${clusterName}`, kubeconfig: '/tmp/nonexistent-ws-rate-k' },
    createdAt: '2026-06-01T00:00:00.000Z',
  };
}

// ---------------------------------------------------------------------------
// 1. WSRATE-01 Unit: Dual Token Buckets (Frames + Bytes) & Config Validation
// ---------------------------------------------------------------------------

test('WSRATE-01 unit: TerminalWsRateLimiter enforces locked defaults, lazy monotonic refill, clock-skew guard, and env validation', () => {
  assert.equal(TERMINAL_WS_MESSAGE_BURST, 240);
  assert.equal(TERMINAL_WS_MESSAGES_PER_SEC, 60);
  assert.equal(TERMINAL_WS_BYTE_BURST, 262_144);
  assert.equal(TERMINAL_WS_BYTES_PER_SEC, 65_536);

  let now = 5_000;
  const limiter = new TerminalWsRateLimiter(undefined, () => now);
  assert.equal(limiter.availableFrameTokens, 240);
  assert.equal(limiter.availableByteTokens, 262_144);

  // Consume entire frame burst at t = 5_000
  for (let i = 0; i < TERMINAL_WS_MESSAGE_BURST; i += 1) {
    assert.deepEqual(limiter.consume(8), { allowed: true });
  }
  // 241st frame in same instant fails with limitKind: 'frames'
  assert.deepEqual(limiter.consume(8), { allowed: false, limitKind: 'frames' });

  // Backward clock jump does NOT grant tokens or produce NaN
  now = 4_000;
  assert.deepEqual(limiter.consume(8), { allowed: false, limitKind: 'frames' });

  // Advance 500ms from lastRefillMs (5_000 -> 5_500): refills 30 frames & 32 KiB
  now = 5_500;
  assert.equal(limiter.availableFrameTokens, 30);
  assert.deepEqual(limiter.consume(8), { allowed: true });

  // Advance 10s: caps cleanly at burst capacity (never overflows above burst)
  now = 15_500;
  assert.equal(limiter.availableFrameTokens, TERMINAL_WS_MESSAGE_BURST);
  assert.equal(limiter.availableByteTokens, TERMINAL_WS_BYTE_BURST);

  // Byte bucket exhaustion: 4 x 60 KiB allowed (240 KiB <= 256 KiB), 5th fails with limitKind: 'bytes'
  const sixtyKiB = 60 * 1024;
  for (let i = 0; i < 4; i += 1) {
    assert.deepEqual(limiter.consume(sixtyKiB), { allowed: true });
  }
  const framesBeforeByteReject = limiter.availableFrameTokens;
  assert.deepEqual(limiter.consume(sixtyKiB), { allowed: false, limitKind: 'bytes' });
  // Rejection must not deduct frame tokens
  assert.equal(limiter.availableFrameTokens, framesBeforeByteReject);

  // Env config parsing and fail-closed validation
  assert.deepEqual(
    resolveTerminalWsRateLimitConfig({
      CKA_WS_MAX_FRAME_BURST: '300',
      CKA_WS_FRAME_REFILL_PER_SEC: '50',
      CKA_WS_MAX_BYTE_BURST: '524288',
      CKA_WS_BYTE_REFILL_PER_SEC: '131072',
    }),
    {
      messageBurst: 300,
      messagesPerSec: 50,
      byteBurst: 524_288,
      bytesPerSec: 131_072,
    },
  );
  assert.throws(() => resolveTerminalWsRateLimitConfig({ CKA_WS_MAX_FRAME_BURST: '0' }));
  assert.throws(() => resolveTerminalWsRateLimitConfig({ CKA_WS_MAX_FRAME_BURST: '-5' }));
  assert.throws(() => resolveTerminalWsRateLimitConfig({ CKA_WS_MAX_FRAME_BURST: '12.5' }));
  assert.throws(() => resolveTerminalWsRateLimitConfig({ CKA_WS_FRAME_REFILL_PER_SEC: 'abc' }));
  assert.throws(() => resolveTerminalWsRateLimitConfig({ CKA_WS_MAX_BYTE_BURST: '100' }));
});

// ---------------------------------------------------------------------------
// 2. WSRATE-01 Integration: Sustained Multi-Window Interactive Session (>500 frames)
// ---------------------------------------------------------------------------

test('WSRATE-01 integration: sustained multi-window typing (>600 frames including frame #65..#600) stays connected with 0 rejections', async () => {
  const sessionId = 'sess-ws-sustained';
  const session = makeLiveSession(sessionId);
  const ptyRec = createFakePtyRecorder();
  const metricsRegistry = new MetricsRegistry({ environment: 'local' });
  const auditLogs: Array<Record<string, unknown>> = [];
  let nowMs = 1_000;

  const app = buildServer({
    content: loadContent(),
    sessions: {
      get: (id: string) => (id === sessionId ? session : null),
      attachSocket: () => () => {},
      now: () => new Date('2026-06-01T00:00:00.000Z'),
    } as never,
    createPty: async () => ptyRec.pty,
    sandboxRuntimeDir: getSharedTestSandboxRuntimeDir(),
    metricsRegistry,
    monotonicNowMs: () => nowMs,
    terminalPolicyAuditLog: (entry) => auditLogs.push(entry),
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/terminal?session=${sessionId}`);
    let closedEarly = false;
    ws.once('close', () => {
      closedEarly = true;
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('message', () => resolve());
      ws.once('error', reject);
    });

    // Simulate 30 paced windows of 20 frames each (= 600 frames total, well past old 64-frame cap and 240 burst).
    // Advancing monotonic clock by 500ms per 20 frames = 40 frames/sec (< 60 frames/sec sustained refill).
    const totalBatches = 30;
    const framesPerBatch = 20;
    const totalInputFrames = totalBatches * framesPerBatch;
    for (let batch = 0; batch < totalBatches; batch += 1) {
      for (let i = 0; i < framesPerBatch; i += 1) {
        ws.send(JSON.stringify({ type: 'input', data: 'a' }));
      }
      const expectedSoFar = (batch + 1) * framesPerBatch;
      await waitForCondition(() => ptyRec.writes.length >= expectedSoFar);
      nowMs += 500;
    }

    assert.equal(closedEarly, false);
    assert.equal(ws.readyState, WebSocket.OPEN);
    assert.equal(ptyRec.writes.length, totalInputFrames);
    assert.equal(
      parsePromSample(
        metricsRegistry.renderPrometheusText(),
        'cka_ws_terminal_rejections_total{reason="message_limit"}',
      ),
      0,
    );
    assert.equal(
      auditLogs.filter((e) => e.event === 'terminal_ws_rate_limited').length,
      0,
    );

    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
      ws.close();
    });
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// 3. WSRATE-01 & WSRATE-04 Integration: Frame Burst Flood + One-Shot Guard + Redacted Audit
// ---------------------------------------------------------------------------

test('WSRATE-01 & WSRATE-04: rapid frame flood is non-fatal, drops excess frames, and emits redacted metadata-only audit', async () => {
  const sessionId = 'sess-ws-frame-flood';
  const session = makeLiveSession(sessionId);
  const ptyRec = createFakePtyRecorder();
  const metricsRegistry = new MetricsRegistry({ environment: 'local' });
  const auditLogs: Array<Record<string, unknown>> = [];
  const payloadCanary = 'ws-flood-marker-alpha';
  const nowMs = 10_000;

  const app = buildServer({
    content: loadContent(),
    sessions: {
      get: (id: string) => (id === sessionId ? session : null),
      attachSocket: () => () => {},
      now: () => new Date('2026-06-01T00:00:00.000Z'),
    } as never,
    createPty: async () => ptyRec.pty,
    sandboxRuntimeDir: getSharedTestSandboxRuntimeDir(),
    metricsRegistry,
    monotonicNowMs: () => nowMs,
    terminalPolicyAuditLog: (entry) => auditLogs.push(entry),
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const closeInfo = await new Promise<{ closed: boolean; code?: number; reason?: string }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/terminal?session=${sessionId}`);
      ws.once('message', () => {
        // Send 240 burst + 30 extra frames synchronously at frozen clock to verify one-shot guard.
        for (let i = 0; i < TERMINAL_WS_MESSAGE_BURST + 30; i += 1) {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: 'input', data: `${payloadCanary}_${i}` }));
          }
        }
      });
      const timer = setTimeout(() => {
        ws.close();
        resolve({ closed: false });
      }, 100);
      ws.once('close', (code, reason) => {
        clearTimeout(timer);
        resolve({ closed: true, code, reason: reason.toString('utf8') });
      });
      ws.once('error', reject);
    });

    assert.equal(closeInfo.closed, false);

    // Exactly 240 allowed frames reached the PTY; 0 excess frames forwarded.
    assert.equal(ptyRec.writes.length, TERMINAL_WS_MESSAGE_BURST);

    // Rate limiting is not a policy strike and does not close the socket.
    assert.equal(
      parsePromSample(
        metricsRegistry.renderPrometheusText(),
        'cka_ws_terminal_rejections_total{reason="message_limit"}',
      ),
      1,
    );
    const rateLimitAudits = auditLogs.filter((e) => e.event === 'terminal_ws_rate_limited');
    assert.equal(rateLimitAudits.length, 1);
    assert.equal(rateLimitAudits[0]!.reason, 'message_limit');
    assert.equal(rateLimitAudits[0]!.limitKind, 'frames');
    assert.equal(rateLimitAudits[0]!.sessionId, sessionId);
    assert.equal(rateLimitAudits[0]!.accountId, null);

    // Zero raw payload bytes / canary leakage in any audit record.
    const serializedAudits = JSON.stringify(auditLogs);
    assert.equal(serializedAudits.includes(payloadCanary), false);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// 4. WSRATE-01 & WSRATE-04 Integration: Companion Byte-Bucket Flood
// ---------------------------------------------------------------------------

test('WSRATE-01 & WSRATE-04: byte-bucket flood (5 x 60 KiB > 256 KiB, each <= 64 KiB) is non-fatal with limitKind=bytes and zero secret leakage', async () => {
  const sessionId = 'sess-ws-byte-flood';
  const session = makeLiveSession(sessionId);
  const ptyRec = createFakePtyRecorder();
  const metricsRegistry = new MetricsRegistry({ environment: 'local' });
  const auditLogs: Array<Record<string, unknown>> = [];
  const payloadCanary = 'ws-byte-marker-beta';
  const nowMs = 20_000;

  const app = buildServer({
    content: loadContent(),
    sessions: {
      get: (id: string) => (id === sessionId ? session : null),
      attachSocket: () => () => {},
      now: () => new Date('2026-06-01T00:00:00.000Z'),
    } as never,
    createPty: async () => ptyRec.pty,
    sandboxRuntimeDir: getSharedTestSandboxRuntimeDir(),
    metricsRegistry,
    monotonicNowMs: () => nowMs,
    terminalPolicyAuditLog: (entry) => auditLogs.push(entry),
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    // Craft a ~60 KiB JSON frame (strictly <= 64 KiB TERMINAL_MAX_PAYLOAD_BYTES).
    const prefix = `{"type":"input","data":"${payloadCanary}:`;
    const suffix = '"}';
    const targetFrameBytes = 60 * 1024;
    const filler = 'x'.repeat(targetFrameBytes - Buffer.byteLength(prefix) - Buffer.byteLength(suffix));
    const framePayload = `${prefix}${filler}${suffix}`;
    assert.equal(Buffer.byteLength(framePayload), targetFrameBytes);
    assert.ok(Buffer.byteLength(framePayload) <= TERMINAL_MAX_PAYLOAD_BYTES);

    const closeInfo = await new Promise<{ closed: boolean; code?: number; reason?: string }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/terminal?session=${sessionId}`);
      ws.once('message', () => {
        // 5 x 60 KiB = 300 KiB > 256 KiB byte burst; frames 1..4 fit (240 KiB), frame 5 triggers byte limit.
        for (let i = 0; i < 6; i += 1) {
          if (ws.readyState === ws.OPEN) ws.send(framePayload);
        }
      });
      const timer = setTimeout(() => {
        ws.close();
        resolve({ closed: false });
      }, 100);
      ws.once('close', (code, reason) => {
        clearTimeout(timer);
        resolve({ closed: true, code, reason: reason.toString('utf8') });
      });
      ws.once('error', reject);
    });

    assert.equal(closeInfo.closed, false);

    // Only the first 4 frames (240 KiB <= 256 KiB) were written to PTY.
    assert.equal(ptyRec.writes.length, 4);

    assert.equal(
      parsePromSample(
        metricsRegistry.renderPrometheusText(),
        'cka_ws_terminal_rejections_total{reason="message_limit"}',
      ),
      1,
    );
    const rateLimitAudits = auditLogs.filter((e) => e.event === 'terminal_ws_rate_limited');
    assert.equal(rateLimitAudits.length, 1);
    assert.equal(rateLimitAudits[0]!.reason, 'message_limit');
    assert.equal(rateLimitAudits[0]!.limitKind, 'bytes');
    assert.equal(rateLimitAudits[0]!.sessionId, sessionId);
    assert.equal(JSON.stringify(auditLogs).includes(payloadCanary), false);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// 5. WSRATE-02 Integration: Pre-Parse >64 KiB Size Limit Preserved
// ---------------------------------------------------------------------------

test('WSRATE-02: single frame > 64 KiB still closes with 1009 before JSON.parse and before PTY write', async () => {
  const sessionId = 'sess-ws-oversized';
  const session = makeLiveSession(sessionId);
  const ptyRec = createFakePtyRecorder();
  const metricsRegistry = new MetricsRegistry({ environment: 'local' });

  const app = buildServer({
    content: loadContent(),
    sessions: {
      get: (id: string) => (id === sessionId ? session : null),
      attachSocket: () => () => {},
      now: () => new Date('2026-06-01T00:00:00.000Z'),
    } as never,
    createPty: async () => ptyRec.pty,
    sandboxRuntimeDir: getSharedTestSandboxRuntimeDir(),
    metricsRegistry,
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const closeCode = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/terminal?session=${sessionId}`);
      ws.once('message', () => {
        ws.send('A'.repeat(TERMINAL_MAX_PAYLOAD_BYTES + 1024));
      });
      ws.once('close', (code) => resolve(code));
      ws.once('error', reject);
    });

    assert.equal(closeCode, 1009);
    assert.equal(ptyRec.writes.length, 0);
    assert.equal(
      parsePromSample(
        metricsRegistry.renderPrometheusText(),
        'cka_ws_terminal_rejections_total{reason="payload_too_large"}',
      ),
      1,
    );
    assert.equal(
      parsePromSample(
        metricsRegistry.renderPrometheusText(),
        'cka_ws_terminal_rejections_total{reason="message_limit"}',
      ),
      0,
    );
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// 6. WSRATE-03 Unit & Integration: Resize Validation, Dedup, Coalesce, Revert, Cleanup & Child PTY
// ---------------------------------------------------------------------------

test('WSRATE-03 unit: validateTerminalDimensions strictly enforces integer bounds [1..500] x [1..200] and drops invalid inputs', () => {
  assert.equal(TERMINAL_MIN_COLS, 1);
  assert.equal(TERMINAL_MAX_COLS, 500);
  assert.equal(TERMINAL_MIN_ROWS, 1);
  assert.equal(TERMINAL_MAX_ROWS, 200);

  assert.deepEqual(validateTerminalDimensions(1, 1), { cols: 1, rows: 1 });
  assert.deepEqual(validateTerminalDimensions(80, 24), { cols: 80, rows: 24 });
  assert.deepEqual(validateTerminalDimensions(500, 200), { cols: 500, rows: 200 });

  // Out-of-range, non-integer, NaN, Infinity, non-numeric -> silently dropped (null, NOT clamped)
  assert.equal(validateTerminalDimensions(0, 24), null);
  assert.equal(validateTerminalDimensions(-5, 24), null);
  assert.equal(validateTerminalDimensions(501, 24), null);
  assert.equal(validateTerminalDimensions(80, 0), null);
  assert.equal(validateTerminalDimensions(80, 201), null);
  assert.equal(validateTerminalDimensions(80.5, 24), null);
  assert.equal(validateTerminalDimensions(80, 24.1), null);
  assert.equal(validateTerminalDimensions(Number.NaN, 24), null);
  assert.equal(validateTerminalDimensions(Number.POSITIVE_INFINITY, 24), null);
  assert.equal(validateTerminalDimensions('80', 24), null);
  assert.equal(validateTerminalDimensions(80, null), null);
});

test('WSRATE-03 integration: muxPty.resize drops invalid frames, deduplicates unchanged dims, coalesces rapid resizes (<=10/s), cancels on revert, and clears timer on close', async () => {
  const sessionId = 'sess-ws-resize';
  const session = makeLiveSession(sessionId);
  const ptyRec = createFakePtyRecorder();

  const app = buildServer({
    content: loadContent(),
    sessions: {
      get: (id: string) => (id === sessionId ? session : null),
      attachSocket: () => () => {},
      now: () => new Date('2026-06-01T00:00:00.000Z'),
    } as never,
    createPty: async () => ptyRec.pty,
    sandboxRuntimeDir: getSharedTestSandboxRuntimeDir(),
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/terminal?session=${sessionId}`);
    await new Promise<void>((resolve, reject) => {
      ws.once('message', () => resolve());
      ws.once('error', reject);
    });

    // (a) Invalid resize payloads are silently dropped without calling pty.resize or crashing
    for (const invalid of [
      { type: 'resize', cols: 0, rows: 24 },
      { type: 'resize', cols: 501, rows: 24 },
      { type: 'resize', cols: 80, rows: 201 },
      { type: 'resize', cols: 80.5, rows: 24 },
      { type: 'resize', cols: '80', rows: 24 },
      { type: 'resize', cols: null, rows: 24 },
    ]) {
      ws.send(JSON.stringify(invalid));
    }
    // Send a marker input so we know all invalid resize frames above have been processed
    ws.send(JSON.stringify({ type: 'input', data: 'z' }));
    await waitForCondition(() => ptyRec.writes.length === 1);
    assert.equal(ptyRec.resizes.length, 0);

    // (b) Repeated identical (80, 24) frames invoke pty.resize ONCE
    for (let i = 0; i < 5; i += 1) {
      ws.send(JSON.stringify({ type: 'resize', cols: 80, rows: 24 }));
    }
    ws.send(JSON.stringify({ type: 'input', data: 'y' }));
    await waitForCondition(() => ptyRec.writes.length === 2);
    assert.deepEqual(ptyRec.resizes, [{ cols: 80, rows: 24 }]);

    // (c) Rapid distinct resize storm within < 100ms coalesces to ONE trailing resize with final (100, 30)
    for (let c = 81; c <= 100; c += 1) {
      ws.send(JSON.stringify({ type: 'resize', cols: c, rows: 30 }));
    }
    ws.send(JSON.stringify({ type: 'input', data: 'w' }));
    await waitForCondition(() => ptyRec.writes.length === 3);
    // Immediately after burst (< 50ms), still only the initial (80, 24) resize was applied.
    assert.deepEqual(ptyRec.resizes, [{ cols: 80, rows: 24 }]);
    // Wait for trailing coalesce timer to flush (100, 30).
    await waitForCondition(() => ptyRec.resizes.length === 2, 500);
    assert.deepEqual(ptyRec.resizes, [
      { cols: 80, rows: 24 },
      { cols: 100, rows: 30 },
    ]);

    // (d) Revert-before-flush: schedule (110, 35) within < 100ms, then immediately revert to (100, 30) -> cancels timer
    ws.send(JSON.stringify({ type: 'resize', cols: 110, rows: 35 }));
    ws.send(JSON.stringify({ type: 'resize', cols: 100, rows: 30 }));
    await delay(TERMINAL_RESIZE_MIN_INTERVAL_MS + 60);
    assert.deepEqual(ptyRec.resizes, [
      { cols: 80, rows: 24 },
      { cols: 100, rows: 30 },
    ]);

    // (e) Close-before-flush: first apply (115, 32) immediately (>= 100ms elapsed), then queue (125, 40) within < 100ms and close WS
    ws.send(JSON.stringify({ type: 'resize', cols: 115, rows: 32 }));
    await waitForCondition(() => ptyRec.resizes.length === 3, 500);
    ws.send(JSON.stringify({ type: 'resize', cols: 125, rows: 40 }));
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
      ws.close();
    });
    await delay(TERMINAL_RESIZE_MIN_INTERVAL_MS + 60);
    // Trailing (125, 40) timer must have been cleared by cleanupPty -> never fired on killed PTY!
    assert.equal(ptyRec.killed, true);
    assert.deepEqual(ptyRec.resizes, [
      { cols: 80, rows: 24 },
      { cols: 100, rows: 30 },
      { cols: 115, rows: 32 },
    ]);
  } finally {
    await app.close();
  }
});

test('WSRATE-03 integration: activeChildNodePty receives current dimensions on attach and deduplicates unchanged resizes', async () => {
  const sessionId = 'sess-ws-child-resize';
  const clusterName = 'cka-ws-child-node';
  const session = makeLiveSession(sessionId, clusterName);
  const workstationRec = createFakePtyRecorder('workstation$ ');
  const childRec = createFakePtyRecorder('root@controlplane:~# ');
  let ptyCount = 0;

  const sshHook: { fn: ((containerName: string) => Promise<void>) | null } = { fn: null };

  const fakeSandboxManager = {
    maxSandboxes: 4,
    touchActivity: () => {},
    invalidateSessionCache: () => {},
    reapSessionContainer: async () => {},
    provisionNodePolicy: async () => {},
    prepareLaunch: async (opts: { onInteractiveSsh?: (containerName: string) => Promise<void> }) => {
      sshHook.fn = opts.onInteractiveSsh ?? null;
      return {
        mode: 'container' as const,
        shell: '/bin/bash',
        args: [],
        env: {},
        cwd: '/workspace',
        launchGeneration: 1,
        broker: null,
        cleanupContainerOnly: async () => {},
      };
    },
  };

  let nowMs = 1_000;
  const app = buildServer({
    content: loadContent(),
    sessions: {
      get: (id: string) => (id === sessionId ? session : null),
      attachSocket: () => () => {},
      now: () => new Date('2026-06-01T00:00:00.000Z'),
    } as never,
    createPty: async () => {
      ptyCount += 1;
      return ptyCount === 1 ? workstationRec.pty : childRec.pty;
    },
    terminalSandboxManager: fakeSandboxManager as never,
    sandboxRuntimeDir: getSharedTestSandboxRuntimeDir(),
    monotonicNowMs: () => nowMs,
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/terminal?session=${sessionId}`);
    await new Promise<void>((resolve, reject) => {
      ws.once('message', () => resolve());
      ws.once('error', reject);
    });

    // Resize workstation to (112, 34) before entering node shell
    ws.send(JSON.stringify({ type: 'resize', cols: 112, rows: 34 }));
    await waitForCondition(() => workstationRec.resizes.length === 1);
    assert.deepEqual(workstationRec.resizes, [{ cols: 112, rows: 34 }]);

    // Attach interactive child node PTY -> must inherit (112, 34)
    assert.ok(sshHook.fn);
    await sshHook.fn(`${clusterName}-control-plane`);
    assert.deepEqual(childRec.resizes, [{ cols: 112, rows: 34 }]);

    // Redundant (112, 34) resize while in child node PTY -> deduplicated for BOTH workstation and child
    nowMs += 200;
    ws.send(JSON.stringify({ type: 'resize', cols: 112, rows: 34 }));
    ws.send(JSON.stringify({ type: 'input', data: 'k' }));
    await waitForCondition(() => childRec.writes.length === 1);
    assert.deepEqual(workstationRec.resizes, [{ cols: 112, rows: 34 }]);
    assert.deepEqual(childRec.resizes, [{ cols: 112, rows: 34 }]);

    // Changed (132, 42) resize after >= 100ms -> updates both workstation and child PTY
    nowMs += 200;
    ws.send(JSON.stringify({ type: 'resize', cols: 132, rows: 42 }));
    await waitForCondition(() => childRec.resizes.length === 2);
    assert.deepEqual(workstationRec.resizes, [
      { cols: 112, rows: 34 },
      { cols: 132, rows: 42 },
    ]);
    assert.deepEqual(childRec.resizes, [
      { cols: 112, rows: 34 },
      { cols: 132, rows: 42 },
    ]);

    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
      ws.close();
    });
  } finally {
    await app.close();
  }
});
