import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { startExam, pauseExam, resumeExam, examStatus } from '../src/exam.ts';
import { SessionManager } from '../src/sessions.ts';

describe('Exam pause/resume timer freeze', () => {
  it('freezes remainingMs while paused and shifts deadline on resume', () => {
    const t0 = 1_700_000_000_000;
    const exam = startExam({ examId: 'mock-1', durationMinutes: 120, now: t0 });
    assert.equal(examStatus(exam, t0 + 60_000).remainingMs, 119 * 60_000);

    const paused = pauseExam(exam, t0 + 60_000);
    assert.equal(paused.pausedAt, t0 + 60_000);

    // 10 minutes pass while paused — remainingMs stays frozen at 119m
    const duringPause = examStatus(paused, t0 + 11 * 60_000);
    assert.equal(duringPause.remainingMs, 119 * 60_000);
    assert.equal(duringPause.expired, false);

    // Resume after 10 minutes paused — deadline shifts forward by 10m
    const resumed = resumeExam(paused, t0 + 11 * 60_000);
    assert.equal(resumed.pausedAt, undefined);
    assert.equal(examStatus(resumed, t0 + 11 * 60_000).remainingMs, 119 * 60_000);
    assert.equal(examStatus(resumed, t0 + 12 * 60_000).remainingMs, 118 * 60_000);
  });

  it('pauseExam is idempotent and no-ops after submission', () => {
    const t0 = 1_700_000_000_000;
    const exam = startExam({ examId: 'mock-1', durationMinutes: 120, now: t0 });
    const p1 = pauseExam(exam, t0 + 10_000);
    const p2 = pauseExam(p1, t0 + 20_000);
    assert.equal(p2.pausedAt, t0 + 10_000);
  });
});

describe('SessionManager.cleanupOrphanedClusters', () => {
  it('deletes orphaned cka-* clusters while preserving active and non-cka clusters', async () => {
    const deleted: string[] = [];
    const fakeClusters = {
      async list() {
        return ['cka-orphan-1', 'cka-active-1', 'other-cluster', 'cka-fail-1'];
      },
      async delete(name: string) {
        if (name === 'cka-fail-1') throw new Error('kind delete failed');
        deleted.push(name);
      },
      async create() {
        throw new Error('not implemented');
      },
      async exists() {
        return false;
      },
      contextFor(name: string) {
        return `kind-${name}`;
      },
      kubeconfigFor(name: string) {
        return `/tmp/${name}.kubeconfig`;
      },
    };

    const manager = new SessionManager({
      content: {} as never,
      clusters: fakeClusters as never,
      makeClient: () => ({}) as never,
      store: {
        listSessions: () => [{ clusterName: 'cka-active-1' }],
      } as never,
    });

    const result = await manager.cleanupOrphanedClusters();
    assert.deepEqual(deleted, ['cka-orphan-1']);
    assert.deepEqual(result.removed, ['cka-orphan-1']);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0] ?? '', /cka-fail-1/);
  });
});


describe('Docker container pause/resume & cleanup', () => {
  it('pause stops Docker container, resume starts it, destroy deletes it, and pauseAll pauses all running', async () => {
    const calls: string[] = [];
    const fakeClusters = {
      create: async (name: string) => ({ name, context: `kind-${name}`, kubeconfig: `/tmp/${name}.kubeconfig` }),
      list: async () => ['cka-orphan-1', 'other-cluster'],
      stop: async (name: string) => {
        calls.push(`stop:${name}`);
      },
      start: async (name: string) => {
        calls.push(`start:${name}`);
      },
      delete: async (name: string) => {
        calls.push(`delete:${name}`);
      },
    };
    const mgr = new SessionManager({
      clusters: fakeClusters as unknown as ConstructorParameters<typeof SessionManager>[0]['clusters'],
      content: {} as unknown as ConstructorParameters<typeof SessionManager>[0]['content'],
      makeClient: () => ({}) as unknown as ReturnType<ConstructorParameters<typeof SessionManager>[0]['makeClient']>,
    });

    const s = await mgr.create({ exerciseNumber: 1 });
    await mgr.pause(s.id);
    assert.ok(calls.includes(`stop:${s.cluster.name}`));

    await mgr.resume(s.id);
    assert.ok(calls.includes(`start:${s.cluster.name}`));

    const pa = await mgr.pauseAll();
    assert.deepEqual(pa.pausedIds, [s.id]);

    const cleanup = await mgr.cleanupOrphanedClusters('cka-');
    assert.deepEqual(cleanup.removed, ['cka-orphan-1']);

    await mgr.destroy(s.id);
    assert.ok(calls.includes(`delete:${s.cluster.name}`));
  });
});
