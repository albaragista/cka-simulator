/**
 * Pure, deterministic preparation progress model for lab and Learning Path
 * environment startup (`POST /api/sessions`).
 *
 * Models the real cka-simulator provisioning stages with weights summing to 100:
 *  1. cluster   (30) — Kind cluster & node readiness
 *  2. sandbox   (25) — Sandbox workspace & kubeconfig
 *  3. manifests (30) — Lab / Learning Path manifests & fixtures
 *  4. session   (15) — Terminal & check hydration
 *
 * Guarantees finite integer percentages in [0, 100], bounded asymptotic progress
 * while `POST /api/sessions` is in flight (never prematurely hitting 100%), and
 * strict monotonicity via `advanceLabPrepSnapshot`.
 */

import type { ExamPrepWire } from './types.ts';

export type LabPrepPhase = 'provisioning' | 'hydrating' | 'ready';

export type LabPrepItemId = 'cluster' | 'sandbox' | 'manifests' | 'session';

export type LabPrepItemStatus = 'done' | 'active' | 'pending';

export type LabPrepTarget =
  | { kind: 'lab'; labNumber: number; title?: string }
  | { kind: 'plan-path'; labNumber?: number | null; totalLabs?: number };

export interface LabPrepItemState {
  id: LabPrepItemId;
  label: string;
  detail: string;
  weight: number;
  status: LabPrepItemStatus;
  /** Scaled integer percentage in 0..100 for this item. */
  percent: number;
}

export interface LabPrepSnapshot {
  phase: LabPrepPhase;
  title: string;
  elapsedMs: number;
  overallPercent: number;
  activeItemId: LabPrepItemId | null;
  activeDetail: string;
  items: LabPrepItemState[];
}

export interface LabPrepProgressInput {
  target: LabPrepTarget;
  phase: LabPrepPhase;
  elapsedMs: number;
  /** Optional elapsed ms since entering the hydrating phase. */
  hydratingElapsedMs?: number;
  /** Optional server-reported prep state from `SessionView.prep`. */
  serverPrep?: ExamPrepWire | null;
}

export const LAB_PREP_WEIGHTS: Record<LabPrepItemId, number> = {
  cluster: 30,
  sandbox: 25,
  manifests: 30,
  session: 15,
};

/** Duration budgets for early provisioning stages while POST /api/sessions runs. */
const CLUSTER_STAGE_MS = 1800;
const SANDBOX_STAGE_MS = 1600;
const MANIFESTS_START_MS = CLUSTER_STAGE_MS + SANDBOX_STAGE_MS;
const MANIFESTS_TAU_MS = 9000;
const HYDRATING_TAU_MS = 600;

/** Strict upper bounds before completion so the UI never fakes 100% early. */
export const IN_FLIGHT_ITEM_CAP_PERCENT = 92;
export const IN_FLIGHT_OVERALL_CAP_PERCENT = 94;

const PHASE_RANK: Record<LabPrepPhase, number> = {
  provisioning: 0,
  hydrating: 1,
  ready: 2,
};

const STATUS_RANK: Record<LabPrepItemStatus, number> = {
  pending: 0,
  active: 1,
  done: 2,
};

function sanitizeNonNegativeMs(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  const rounded = Math.round(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

function easeOutQuad(ratio: number): number {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  return 1 - (1 - clamped) * (1 - clamped);
}

/** Smooth bounded asymptotic curve from `start` toward `cap` with time constant `tauMs`. */
export function asymptoticPercent(elapsedMs: number, start: number, cap: number, tauMs: number): number {
  const safeMs = sanitizeNonNegativeMs(elapsedMs);
  const safeTau = Number.isFinite(tauMs) && tauMs > 0 ? tauMs : 1000;
  const curve = 1 - Math.exp(-safeMs / safeTau);
  return clampInt(start + (cap - start) * curve, Math.min(start, cap), Math.max(start, cap));
}

/** Format elapsed preparation duration into a compact monospace readout. */
export function formatElapsedSeconds(elapsedMs: number): string {
  const safeMs = sanitizeNonNegativeMs(elapsedMs);
  if (safeMs < 60_000) {
    return `${(safeMs / 1000).toFixed(1)}s`;
  }
  const totalSeconds = Math.floor(safeMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}

function targetDescriptors(target: LabPrepTarget): {
  title: string;
  manifestsLabel: string;
  manifestsDetail: string;
  readyDetail: string;
} {
  if (target.kind === 'plan-path') {
    return {
      title: 'Preparing Learning Path',
      manifestsLabel: 'Learning Path manifests & fixtures',
      manifestsDetail: 'Applying Learning Path resources & task fixtures…',
      readyDetail: 'Learning Path environment ready.',
    };
  }
  const labNum = Number.isFinite(target.labNumber) && target.labNumber > 0 ? Math.floor(target.labNumber) : 1;
  return {
    title: `Preparing Lab ${labNum}`,
    manifestsLabel: `Lab ${labNum} manifests & fixtures`,
    manifestsDetail: `Applying Lab ${labNum} resources & task fixtures…`,
    readyDetail: `Lab ${labNum} environment ready.`,
  };
}

/** Weighted overall percentage across all items, respecting the active phase cap. */
export function computeWeightedOverallPercent(
  items: readonly Pick<LabPrepItemState, 'weight' | 'percent'>[],
  phase: LabPrepPhase,
): number {
  if (phase === 'ready') return 100;
  const weighted = items.reduce((sum, item) => {
    const safeWeight = Number.isFinite(item.weight) && item.weight > 0 ? item.weight : 0;
    const safePercent = clampInt(item.percent, 0, 100);
    return sum + (safeWeight * safePercent) / 100;
  }, 0);
  const cap = phase === 'provisioning' ? IN_FLIGHT_OVERALL_CAP_PERCENT : 99;
  return clampInt(weighted, 0, cap);
}

function computeServerPrepManifestState(
  serverPrep: ExamPrepWire,
  elapsedMs: number,
  fallbackDetail: string,
): { status: LabPrepItemStatus; percent: number; detail: string } {
  const steps = serverPrep.steps ?? [];
  if (serverPrep.status === 'done') {
    return { status: 'done', percent: 100, detail: fallbackDetail };
  }
  if (steps.length === 0) {
    return {
      status: 'active',
      percent: asymptoticPercent(elapsedMs, 8, IN_FLIGHT_ITEM_CAP_PERCENT, MANIFESTS_TAU_MS),
      detail: fallbackDetail,
    };
  }
  const settled = steps.filter((s) => s.status === 'ok' || s.status === 'failed').length;
  const running = steps.find((s) => s.status === 'running');
  const nextPending = steps.find((s) => s.status === 'pending');
  const focus = running ?? nextPending;
  const detail = focus ? `Preparing Q${focus.questionNumber}: ${focus.title}…` : fallbackDetail;

  const baseRatio = settled / steps.length;
  const runningFraction = running ? (1 / steps.length) * (0.2 + 0.65 * (1 - Math.exp(-elapsedMs / 4500))) : 0;
  const rawPercent = (baseRatio + runningFraction) * 100;
  return {
    status: 'active',
    percent: clampInt(rawPercent, 1, IN_FLIGHT_ITEM_CAP_PERCENT),
    detail,
  };
}

/**
 * Pure snapshot computation for a given target, phase, and elapsed time.
 */
export function computeLabPrepSnapshot(input: LabPrepProgressInput): LabPrepSnapshot {
  const elapsedMs = sanitizeNonNegativeMs(input.elapsedMs);
  const hydratingElapsedMs = sanitizeNonNegativeMs(input.hydratingElapsedMs ?? 0);
  const desc = targetDescriptors(input.target);

  let clusterStatus: LabPrepItemStatus = 'pending';
  let clusterPercent = 0;
  let sandboxStatus: LabPrepItemStatus = 'pending';
  let sandboxPercent = 0;
  let manifestsStatus: LabPrepItemStatus = 'pending';
  let manifestsPercent = 0;
  let manifestsDetail = desc.manifestsDetail;
  let sessionStatus: LabPrepItemStatus = 'pending';
  let sessionPercent = 0;

  if (input.phase === 'ready') {
    clusterStatus = 'done';
    clusterPercent = 100;
    sandboxStatus = 'done';
    sandboxPercent = 100;
    manifestsStatus = 'done';
    manifestsPercent = 100;
    sessionStatus = 'done';
    sessionPercent = 100;
  } else if (input.phase === 'hydrating') {
    clusterStatus = 'done';
    clusterPercent = 100;
    sandboxStatus = 'done';
    sandboxPercent = 100;
    manifestsStatus = 'done';
    manifestsPercent = 100;
    sessionStatus = 'active';
    sessionPercent = asymptoticPercent(hydratingElapsedMs, 35, 95, HYDRATING_TAU_MS);
  } else if (input.serverPrep && input.serverPrep.steps.length > 0) {
    // Once backend `SessionView.prep` is available, cluster & sandbox already exist.
    clusterStatus = 'done';
    clusterPercent = 100;
    sandboxStatus = 'done';
    sandboxPercent = 100;
    const m = computeServerPrepManifestState(input.serverPrep, elapsedMs, desc.manifestsDetail);
    manifestsStatus = m.status;
    manifestsPercent = m.percent;
    manifestsDetail = m.detail;
    if (manifestsStatus === 'done') {
      sessionStatus = 'active';
      sessionPercent = asymptoticPercent(hydratingElapsedMs, 35, 95, HYDRATING_TAU_MS);
    }
  } else if (elapsedMs < CLUSTER_STAGE_MS) {
    clusterStatus = 'active';
    clusterPercent = clampInt(5 + 94 * easeOutQuad(elapsedMs / CLUSTER_STAGE_MS), 1, 99);
  } else if (elapsedMs < MANIFESTS_START_MS) {
    clusterStatus = 'done';
    clusterPercent = 100;
    sandboxStatus = 'active';
    sandboxPercent = clampInt(
      5 + 94 * easeOutQuad((elapsedMs - CLUSTER_STAGE_MS) / SANDBOX_STAGE_MS),
      1,
      99,
    );
  } else {
    clusterStatus = 'done';
    clusterPercent = 100;
    sandboxStatus = 'done';
    sandboxPercent = 100;
    manifestsStatus = 'active';
    manifestsPercent = asymptoticPercent(
      elapsedMs - MANIFESTS_START_MS,
      4,
      IN_FLIGHT_ITEM_CAP_PERCENT,
      MANIFESTS_TAU_MS,
    );
  }

  const items: LabPrepItemState[] = [
    {
      id: 'cluster',
      label: 'Kind cluster & node readiness',
      detail: 'Verifying kind control-plane & node readiness…',
      weight: LAB_PREP_WEIGHTS.cluster,
      status: clusterStatus,
      percent: clusterPercent,
    },
    {
      id: 'sandbox',
      label: 'Sandbox workspace & kubeconfig',
      detail: 'Staging isolated lab-workspace & kubeconfig context…',
      weight: LAB_PREP_WEIGHTS.sandbox,
      status: sandboxStatus,
      percent: sandboxPercent,
    },
    {
      id: 'manifests',
      label: desc.manifestsLabel,
      detail: manifestsDetail,
      weight: LAB_PREP_WEIGHTS.manifests,
      status: manifestsStatus,
      percent: manifestsPercent,
    },
    {
      id: 'session',
      label: 'Terminal & check hydration',
      detail: 'Attaching session terminal & task verification checks…',
      weight: LAB_PREP_WEIGHTS.session,
      status: sessionStatus,
      percent: sessionPercent,
    },
  ];

  const activeItem = items.find((item) => item.status === 'active') ?? null;
  const overallPercent = computeWeightedOverallPercent(items, input.phase);

  return {
    phase: input.phase,
    title: desc.title,
    elapsedMs,
    overallPercent,
    activeItemId: activeItem ? activeItem.id : null,
    activeDetail: activeItem ? activeItem.detail : desc.readyDetail,
    items,
  };
}

/**
 * Strictly monotonic transition helper: guarantees neither `overallPercent`,
 * nor any `item.percent`, nor `elapsedMs`, nor `phase` ever moves backward.
 */
export function advanceLabPrepSnapshot(
  prev: LabPrepSnapshot | null,
  nextInput: LabPrepProgressInput,
): LabPrepSnapshot {
  const candidate = computeLabPrepSnapshot(nextInput);
  if (!prev) return candidate;

  const effectiveElapsedMs = Math.max(prev.elapsedMs, candidate.elapsedMs);

  // Never allow phase to regress (e.g. hydrating -> provisioning).
  if (PHASE_RANK[candidate.phase] < PHASE_RANK[prev.phase]) {
    return {
      ...prev,
      elapsedMs: effectiveElapsedMs,
    };
  }

  if (candidate.phase === 'ready') {
    return {
      ...candidate,
      elapsedMs: effectiveElapsedMs,
      overallPercent: 100,
    };
  }

  const prevById = new Map(prev.items.map((item) => [item.id, item]));
  const mergedItems: LabPrepItemState[] = candidate.items.map((item) => {
    const prior = prevById.get(item.id);
    if (!prior) return item;

    const mergedPercent = clampInt(Math.max(prior.percent, item.percent), 0, 100);
    let mergedStatus: LabPrepItemStatus;
    if (mergedPercent >= 100 || prior.status === 'done' || item.status === 'done') {
      mergedStatus = 'done';
    } else if (STATUS_RANK[prior.status] > STATUS_RANK[item.status]) {
      mergedStatus = prior.status;
    } else {
      mergedStatus = item.status;
    }

    const finalPercent =
      mergedStatus === 'done'
        ? 100
        : mergedStatus === 'active'
          ? clampInt(Math.max(1, mergedPercent), 1, 99)
          : 0;

    return {
      ...item,
      status: mergedStatus,
      percent: finalPercent,
    };
  });

  const cap = candidate.phase === 'provisioning' ? IN_FLIGHT_OVERALL_CAP_PERCENT : 99;
  const weighted = computeWeightedOverallPercent(mergedItems, candidate.phase);
  const overallPercent = clampInt(Math.max(prev.overallPercent, weighted), 0, cap);

  const activeItem = mergedItems.find((item) => item.status === 'active') ?? null;
  const desc = targetDescriptors(nextInput.target);

  return {
    phase: candidate.phase,
    title: candidate.title,
    elapsedMs: effectiveElapsedMs,
    overallPercent,
    activeItemId: activeItem ? activeItem.id : null,
    activeDetail: activeItem ? activeItem.detail : desc.readyDetail,
    items: mergedItems,
  };
}
