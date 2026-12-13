import test from 'node:test';
import assert from 'node:assert/strict';

import {
  bindKnowledgeReadingListeners,
  clampTickDelta,
  createKnowledgeTimerController,
  formatKnowledgeUsageMetric,
  formatReadingClock,
  formatReadingDurationHMS,
  isReadingKey,
  shanghaiDay,
  splitDeltaChunks,
  type DocumentLike,
  type EventTargetLike,
  type KnowledgeTimerSnapshot,
} from '../src/lib/knowledgeTime.ts';
import type { KnowledgeIdleTimeoutMs, KnowledgeReadingTime } from '../src/lib/types.ts';

class FakeClock {
  currentMs: number;
  private nextId = 1;
  private intervals = new Map<number, { fn: () => void; everyMs: number; nextRunMs: number }>();

  constructor(startIso = '2026-12-12T08:00:00.000Z') {
    this.currentMs = Date.parse(startIso);
  }

  now = (): number => this.currentMs;

  setInterval = (fn: () => void, ms: number): ReturnType<typeof setInterval> => {
    const id = this.nextId++;
    this.intervals.set(id, { fn, everyMs: ms, nextRunMs: this.currentMs + ms });
    return id as unknown as ReturnType<typeof setInterval>;
  };

  clearInterval = (handle: ReturnType<typeof setInterval>): void => {
    this.intervals.delete(handle as unknown as number);
  };

  /** Advance simulated time by `ms`, firing scheduled intervals in chronological order. */
  advance(ms: number): void {
    const target = this.currentMs + ms;
    while (true) {
      let nextEntry: { id: number; fn: () => void; everyMs: number; nextRunMs: number } | null = null;
      for (const [id, entry] of this.intervals.entries()) {
        if (entry.nextRunMs <= target && (!nextEntry || entry.nextRunMs < nextEntry.nextRunMs)) {
          nextEntry = { id, ...entry };
        }
      }
      if (!nextEntry) break;
      this.currentMs = nextEntry.nextRunMs;
      const live = this.intervals.get(nextEntry.id);
      if (!live) continue;
      live.nextRunMs = this.currentMs + live.everyMs;
      live.fn();
    }
    this.currentMs = target;
  }

  /** Jump wall clock directly (simulating OS sleep without intermediate ticks), then fire one wake tick. */
  sleepAndWake(gapMs: number): void {
    this.currentMs += gapMs;
    for (const entry of [...this.intervals.values()]) {
      entry.nextRunMs = this.currentMs + entry.everyMs;
      entry.fn();
    }
  }
}

interface RecordedListener {
  type: string;
  listener: EventListenerOrEventListenerObject;
  options?: boolean | AddEventListenerOptions;
}

class FakeEventTarget implements EventTargetLike {
  readonly registered: RecordedListener[] = [];

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): void {
    this.registered.push({ type, listener, options });
  }

  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
  ): void {
    const idx = this.registered.findIndex((r) => r.type === type && r.listener === listener);
    if (idx >= 0) this.registered.splice(idx, 1);
  }

  dispatch(type: string, event: Partial<KeyboardEvent> = {}): void {
    for (const item of [...this.registered]) {
      if (item.type !== type) continue;
      if (typeof item.listener === 'function') {
        item.listener(event as Event);
      } else {
        item.listener.handleEvent(event as Event);
      }
    }
  }
}

class FakeDocument extends FakeEventTarget implements DocumentLike {
  visibilityState: string = 'visible';
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeServerHarness(initial: Partial<KnowledgeReadingTime> = {}) {
  const state: KnowledgeReadingTime = {
    totalMs: initial.totalMs ?? 0,
    byEntryMs: { ...(initial.byEntryMs ?? {}) },
    byDayMs: { ...(initial.byDayMs ?? {}) },
    idleTimeoutMs: initial.idleTimeoutMs ?? 300_000,
    effectiveIdleTimeoutMs: initial.effectiveIdleTimeoutMs ?? initial.idleTimeoutMs ?? 300_000,
    updatedAt: initial.updatedAt ?? null,
  };

  const tickCalls: {
    body: { deltaMs: number; entryId: string; day: string };
    keepalive?: boolean;
  }[] = [];
  const settingsCalls: KnowledgeIdleTimeoutMs[] = [];
  let failTicks = false;
  let failSettings = false;

  return {
    state,
    tickCalls,
    settingsCalls,
    setFailTicks(next: boolean) {
      failTicks = next;
    },
    setFailSettings(next: boolean) {
      failSettings = next;
    },
    getTime: async (): Promise<KnowledgeReadingTime> => ({
      ...state,
      byEntryMs: { ...state.byEntryMs },
      byDayMs: { ...state.byDayMs },
    }),
    tickTime: async (
      body: { deltaMs: number; entryId: string; day: string },
      options?: { keepalive?: boolean },
    ): Promise<KnowledgeReadingTime> => {
      tickCalls.push({ body, keepalive: options?.keepalive });
      if (failTicks) {
        throw new TypeError('Failed to fetch');
      }
      state.totalMs += body.deltaMs;
      state.byEntryMs[body.entryId] = (state.byEntryMs[body.entryId] ?? 0) + body.deltaMs;
      state.byDayMs[body.day] = (state.byDayMs[body.day] ?? 0) + body.deltaMs;
      state.updatedAt = '2026-12-12T08:05:00.000Z';
      return {
        ...state,
        byEntryMs: { ...state.byEntryMs },
        byDayMs: { ...state.byDayMs },
      };
    },
    updateSettings: async (idleTimeoutMs: KnowledgeIdleTimeoutMs): Promise<KnowledgeReadingTime> => {
      settingsCalls.push(idleTimeoutMs);
      if (failSettings) {
        throw new Error('Server rejected settings');
      }
      state.idleTimeoutMs = idleTimeoutMs;
      state.effectiveIdleTimeoutMs = idleTimeoutMs;
      state.updatedAt = '2026-12-12T08:06:00.000Z';
      return {
        ...state,
        byEntryMs: { ...state.byEntryMs },
        byDayMs: { ...state.byDayMs },
      };
    },
  };
}

test('formatters format MM:SS, HH:MM:SS, Asia/Shanghai YYYY-MM-DD, and Usage KPI metrics', () => {
  assert.equal(formatReadingClock(-500), '00:00');
  assert.equal(formatReadingClock(0), '00:00');
  assert.equal(formatReadingClock(65_000), '01:05');
  assert.equal(formatReadingClock(3_599_000), '59:59');
  assert.equal(formatReadingClock(3_600_000), '01:00:00');
  assert.equal(formatReadingClock(7_325_000), '02:02:05');

  assert.equal(formatReadingDurationHMS(65_000), '00:01:05');
  assert.equal(formatReadingDurationHMS(3_661_000), '01:01:01');

  // 2026-12-12T17:30:00Z is 2026-12-13 01:30:00 in Asia/Shanghai (UTC+8)
  assert.equal(shanghaiDay(Date.parse('2026-12-12T17:30:00.000Z')), '2026-12-13');
  assert.equal(shanghaiDay(Date.parse('2026-12-12T08:00:00.000Z')), '2026-12-12');

  assert.deepEqual(formatKnowledgeUsageMetric(1.5, 90), { primary: '1.5h', detail: '90m' });
  assert.deepEqual(formatKnowledgeUsageMetric(undefined, 30), { primary: '0.5h', detail: '30m' });
  assert.deepEqual(formatKnowledgeUsageMetric(2.25, undefined), { primary: '2.3h' });
  assert.deepEqual(formatKnowledgeUsageMetric(undefined, undefined), { primary: '0.0h' });
});

test('clampTickDelta clamps brief stutters to 5000ms and detects OS sleep beyond effectiveIdleTimeoutMs', () => {
  assert.deepEqual(clampTickDelta(1_000, 300_000), { deltaMs: 1_000, sleepDetected: false });
  assert.deepEqual(clampTickDelta(12_000, 300_000), { deltaMs: 5_000, sleepDetected: false });
  assert.deepEqual(clampTickDelta(301_000, 300_000), { deltaMs: 0, sleepDetected: true });
  assert.deepEqual(clampTickDelta(0, 300_000), { deltaMs: 0, sleepDetected: false });

  assert.deepEqual(splitDeltaChunks(15_000), [15_000]);
  assert.deepEqual(splitDeltaChunks(125_000), [60_000, 60_000, 5_000]);
  assert.deepEqual(splitDeltaChunks(0), []);

  assert.equal(isReadingKey('ArrowDown'), true);
  assert.equal(isReadingKey('ArrowUp'), true);
  assert.equal(isReadingKey('PageDown'), true);
  assert.equal(isReadingKey('PageUp'), true);
  assert.equal(isReadingKey(' ', 'Space'), true);
  assert.equal(isReadingKey('a', 'KeyA'), false);
});

test('auto-continues from saved totalMs on mount, increments 1s/tick, and clamps OS sleep ticks', async () => {
  const clock = new FakeClock('2026-12-12T08:00:00.000Z');
  const server = makeServerHarness({
    totalMs: 42_000,
    byEntryMs: { 'f-architecture': 12_000 },
    idleTimeoutMs: 300_000,
    effectiveIdleTimeoutMs: 300_000,
  });

  const snapshots: KnowledgeTimerSnapshot[] = [];
  const controller = createKnowledgeTimerController({
    initialEntryId: 'f-architecture',
    getTime: server.getTime,
    tickTime: server.tickTime,
    updateSettings: server.updateSettings,
    now: clock.now,
    setIntervalFn: clock.setInterval,
    clearIntervalFn: clock.clearInterval,
    onStateChange: (s) => snapshots.push(s),
  });

  controller.start();
  await flushMicrotasks();

  assert.equal(controller.getSnapshot().status, 'counting');
  assert.equal(controller.getSnapshot().totalMs, 42_000);
  assert.equal(controller.getSnapshot().currentEntryMs, 12_000);
  assert.equal(controller.getSnapshot().announcement, '');

  // 3 normal 1-second ticks
  clock.advance(3_000);
  assert.equal(controller.getSnapshot().totalMs, 45_000);
  assert.equal(controller.getSnapshot().currentEntryMs, 15_000);
  // 1-second ticks must never emit live announcements
  assert.equal(controller.getSnapshot().announcement, '');

  // Brief OS stutter (12s jump < 300s idle timeout) clamps single tick delta to 5000ms
  clock.sleepAndWake(12_000);
  assert.equal(controller.getSnapshot().status, 'counting');
  assert.equal(controller.getSnapshot().totalMs, 50_000);
  assert.equal(controller.getSnapshot().currentEntryMs, 20_000);

  // Large OS sleep gap (> 300s effectiveIdleTimeoutMs) triggers Paused (Idle) without adding sleep time
  clock.sleepAndWake(350_000);
  await flushMicrotasks();
  assert.equal(controller.getSnapshot().status, 'paused_idle');
  assert.equal(controller.getSnapshot().totalMs, 50_000);
  assert.equal(controller.getSnapshot().announcement, 'Paused (Idle)');
  // Previously buffered 8s (3s + 5s clamped) was flushed on pause
  assert.equal(server.tickCalls.length, 1);
  assert.equal(server.tickCalls[0]!.body.deltaMs, 8_000);

  controller.dispose();
});

test('idle pause at effectiveIdleTimeoutMs flushes delta and passive scroll / key / click resume immediately', async () => {
  const clock = new FakeClock('2026-12-12T08:00:00.000Z');
  const server = makeServerHarness({
    totalMs: 10_000,
    byEntryMs: { 'lab-1': 10_000 },
    idleTimeoutMs: 300_000,
    effectiveIdleTimeoutMs: 4_000, // backend test override
  });

  let progressChangedCount = 0;
  const controller = createKnowledgeTimerController({
    initialEntryId: 'lab-1',
    getTime: server.getTime,
    tickTime: server.tickTime,
    updateSettings: server.updateSettings,
    onProgressChanged: () => {
      progressChangedCount += 1;
    },
    now: clock.now,
    setIntervalFn: clock.setInterval,
    clearIntervalFn: clock.clearInterval,
  });

  const fakeWin = new FakeEventTarget();
  const fakeDoc = new FakeDocument();
  const fakeContainer = new FakeEventTarget();

  const detach = bindKnowledgeReadingListeners({
    windowTarget: fakeWin,
    documentTarget: fakeDoc,
    containerTarget: fakeContainer,
    onActivity: () => controller.recordActivity(),
    onHidden: () => controller.handleVisibilityHidden(),
    onVisible: () => controller.handleVisibilityVisible(),
    onPageHide: () => controller.handlePageHide(),
    now: clock.now,
  });

  // Verify { passive: true } on scroll, wheel, touchmove
  const scrollReg = fakeWin.registered.find((r) => r.type === 'scroll');
  const wheelReg = fakeWin.registered.find((r) => r.type === 'wheel');
  const touchReg = fakeWin.registered.find((r) => r.type === 'touchmove');
  assert.equal((scrollReg?.options as AddEventListenerOptions)?.passive, true);
  assert.equal((wheelReg?.options as AddEventListenerOptions)?.passive, true);
  assert.equal((touchReg?.options as AddEventListenerOptions)?.passive, true);

  controller.start();
  await flushMicrotasks();

  // Advance 4s with no activity -> hits effectiveIdleTimeoutMs (4s) -> Paused (Idle) + flush
  clock.advance(4_000);
  await flushMicrotasks();
  assert.equal(controller.getSnapshot().status, 'paused_idle');
  assert.equal(controller.getSnapshot().totalMs, 14_000);
  assert.equal(controller.getSnapshot().announcement, 'Paused (Idle)');
  assert.equal(server.tickCalls.length, 1);
  assert.equal(server.tickCalls[0]!.body.deltaMs, 4_000);
  assert.equal(progressChangedCount, 1);

  // Additional idle seconds must NOT increment totalMs
  clock.advance(5_000);
  assert.equal(controller.getSnapshot().totalMs, 14_000);

  // Passive scroll resumes immediately and announces Resumed
  fakeWin.dispatch('scroll');
  assert.equal(controller.getSnapshot().status, 'counting');
  assert.equal(controller.getSnapshot().announcement, 'Resumed');

  // Scroll events within 500ms are throttled (do not extend idle countdown prematurely)
  clock.advance(200);
  fakeWin.dispatch('scroll');
  clock.advance(2_000);
  assert.equal(controller.getSnapshot().totalMs, 16_000);

  // Reading key (PageDown) resets idle countdown; non-reading key does not
  clock.advance(2_000); // would have hit 4s idle, wait: let's hit idle first then verify click & key resume
  await flushMicrotasks();
  assert.equal(controller.getSnapshot().status, 'paused_idle');

  fakeWin.dispatch('keydown', { key: 'x', code: 'KeyX' });
  assert.equal(controller.getSnapshot().status, 'paused_idle');

  fakeWin.dispatch('keydown', { key: 'PageDown', code: 'PageDown' });
  assert.equal(controller.getSnapshot().status, 'counting');
  assert.equal(controller.getSnapshot().announcement, 'Resumed');

  // Pause idle again (resumed at .2s offset, so next 1s tick past 4s idle fires at +4.8s) and verify click resumes
  clock.advance(4_800);
  await flushMicrotasks();
  assert.equal(controller.getSnapshot().status, 'paused_idle');

  fakeContainer.dispatch('click');
  assert.equal(controller.getSnapshot().status, 'counting');

  detach();
  controller.dispose();
  assert.equal(fakeWin.registered.length, 0);
  assert.equal(fakeDoc.registered.length, 0);
  assert.equal(fakeContainer.registered.length, 0);
});

test('visibilitychange hidden sets Paused (Away) with keepalive flush, ignores hidden duration, and resumes on visible; unmount flushes with keepalive', async () => {
  const clock = new FakeClock('2026-12-12T08:00:00.000Z');
  const server = makeServerHarness({ totalMs: 60_000 });
  const controller = createKnowledgeTimerController({
    initialEntryId: 'f-etcd',
    getTime: server.getTime,
    tickTime: server.tickTime,
    updateSettings: server.updateSettings,
    now: clock.now,
    setIntervalFn: clock.setInterval,
    clearIntervalFn: clock.clearInterval,
  });

  const fakeWin = new FakeEventTarget();
  const fakeDoc = new FakeDocument();
  const detach = bindKnowledgeReadingListeners({
    windowTarget: fakeWin,
    documentTarget: fakeDoc,
    onActivity: () => controller.recordActivity(),
    onHidden: () => controller.handleVisibilityHidden(),
    onVisible: () => controller.handleVisibilityVisible(),
    onPageHide: () => controller.handlePageHide(),
    now: clock.now,
  });

  controller.start();
  await flushMicrotasks();

  clock.advance(6_000);
  assert.equal(controller.getSnapshot().totalMs, 66_000);

  // Switch tab away -> Paused (Away) + keepalive: true flush
  fakeDoc.visibilityState = 'hidden';
  fakeDoc.dispatch('visibilitychange');
  await flushMicrotasks();

  assert.equal(controller.getSnapshot().status, 'paused_away');
  assert.equal(controller.getSnapshot().announcement, 'Paused (Away)');
  assert.equal(server.tickCalls.length, 1);
  assert.equal(server.tickCalls[0]!.keepalive, true);
  assert.equal(server.tickCalls[0]!.body.deltaMs, 6_000);
  assert.equal(server.tickCalls[0]!.body.entryId, 'f-etcd');
  assert.equal(server.tickCalls[0]!.body.day, '2026-12-12');

  // Time spent away (60s) must NOT be counted
  clock.advance(60_000);
  assert.equal(controller.getSnapshot().totalMs, 66_000);

  // Return to tab -> auto-resumes Counting without adding hidden duration
  fakeDoc.visibilityState = 'visible';
  fakeDoc.dispatch('visibilitychange');
  assert.equal(controller.getSnapshot().status, 'counting');
  assert.equal(controller.getSnapshot().announcement, 'Resumed');
  assert.equal(controller.getSnapshot().totalMs, 66_000);

  // Count 5 more seconds, then unmount -> keepalive: true flush
  clock.advance(5_000);
  assert.equal(controller.getSnapshot().totalMs, 71_000);

  detach();
  controller.dispose();
  await flushMicrotasks();

  assert.equal(server.tickCalls.length, 2);
  assert.equal(server.tickCalls[1]!.keepalive, true);
  assert.equal(server.tickCalls[1]!.body.deltaMs, 5_000);
});

test('periodic 15s flush, entry switch flush, offline retry buffering with >60s chunking, and 5m/10m settings persistence', async () => {
  const clock = new FakeClock('2026-12-12T08:00:00.000Z');
  const server = makeServerHarness({
    totalMs: 0,
    idleTimeoutMs: 300_000,
    effectiveIdleTimeoutMs: 300_000,
  });

  let progressSyncCount = 0;
  const controller = createKnowledgeTimerController({
    initialEntryId: 'f-architecture',
    getTime: server.getTime,
    tickTime: server.tickTime,
    updateSettings: server.updateSettings,
    onProgressChanged: () => {
      progressSyncCount += 1;
    },
    now: clock.now,
    setIntervalFn: clock.setInterval,
    clearIntervalFn: clock.clearInterval,
  });

  controller.start();
  await flushMicrotasks();

  // 15s continuous reading triggers periodic flush
  clock.advance(15_000);
  await flushMicrotasks();
  assert.equal(server.tickCalls.length, 1);
  assert.equal(server.tickCalls[0]!.body.deltaMs, 15_000);
  assert.equal(server.tickCalls[0]!.body.entryId, 'f-architecture');
  assert.equal(server.tickCalls[0]!.keepalive, false);
  assert.equal(progressSyncCount, 1);

  // Entry switch after 4s flushes previous entry immediately
  clock.advance(4_000);
  controller.setActiveEntry('lab-2');
  await flushMicrotasks();
  assert.equal(server.tickCalls.length, 2);
  assert.equal(server.tickCalls[1]!.body.deltaMs, 4_000);
  assert.equal(server.tickCalls[1]!.body.entryId, 'f-architecture');
  assert.equal(controller.getSnapshot().currentEntryId, 'lab-2');
  assert.equal(controller.getSnapshot().currentEntryMs, 0);

  // Simulate offline for 75s -> UI timer keeps advancing, failed flush stays buffered and splits into <=60s chunks when back online
  server.setFailTicks(true);
  for (let i = 0; i < 5; i++) {
    controller.recordActivity();
    clock.advance(15_000);
    await flushMicrotasks();
  }
  // 19s already saved + 75s buffered offline = 94s displayed live
  assert.equal(controller.getSnapshot().totalMs, 94_000);
  assert.equal(controller.getSnapshot().currentEntryMs, 75_000);

  // Come back online and flush -> 75_000 ms split into 60_000 + 15_000
  server.setFailTicks(false);
  const callsBeforeRetry = server.tickCalls.length;
  await controller.flush({ keepalive: false });
  const retryCalls = server.tickCalls.slice(callsBeforeRetry);
  assert.deepEqual(
    retryCalls.map((c) => c.body.deltaMs),
    [60_000, 15_000],
  );
  assert.equal(controller.getSnapshot().totalMs, 94_000);
  assert.equal(server.state.totalMs, 94_000);

  // 5m / 10m settings persistence via PATCH
  await controller.setIdleTimeout(600_000);
  assert.deepEqual(server.settingsCalls, [600_000]);
  assert.equal(controller.getSnapshot().idleTimeoutMs, 600_000);
  assert.equal(controller.getSnapshot().effectiveIdleTimeoutMs, 600_000);

  // Settings PATCH failure reverts cleanly
  server.setFailSettings(true);
  await controller.setIdleTimeout(300_000);
  assert.equal(controller.getSnapshot().idleTimeoutMs, 600_000);
  assert.ok(controller.getSnapshot().error);

  controller.dispose();
});
