export type ResourceSessionKind = 'path' | 'standalone';
export type ResourceRetentionStatus = 'active' | 'scheduled' | 'recycled' | 'unknown';

/** Server-authoritative maximum of concurrently retained learner resources. */
export const MAX_CONCURRENT_LEARNER_RESOURCES = 7 as const;

export interface ResourceCapacity {
  limit: typeof MAX_CONCURRENT_LEARNER_RESOURCES;
  used: number;
  available: number;
}

export interface ResourceRetention {
  sessionKind: ResourceSessionKind;
  retentionHours: 24 | 48;
  status: ResourceRetentionStatus;
  lastActivityAt: string | null;
  deletesAt: string | null;
  displayTimeZone: 'Asia/Jakarta';
}

export function resourceCapacityFor(used: number): ResourceCapacity {
  const boundedUsed = Math.max(0, Math.min(MAX_CONCURRENT_LEARNER_RESOURCES, Math.trunc(used)));
  return {
    limit: MAX_CONCURRENT_LEARNER_RESOURCES,
    used: boundedUsed,
    available: MAX_CONCURRENT_LEARNER_RESOURCES - boundedUsed,
  };
}

const DISPLAY_TIME_ZONE = 'Asia/Jakarta' as const;

export function resourceSessionKind(planPath?: number[] | null): ResourceSessionKind {
  return planPath && planPath.length > 0 ? 'path' : 'standalone';
}

export function resourceRetentionFor(params: {
  status: string;
  planPath?: number[] | null;
  lastActivityAt?: string | null;
  nowMs?: number;
}): ResourceRetention {
  const sessionKind = resourceSessionKind(params.planPath);
  const retentionHours = sessionKind === 'path' ? 48 : 24;
  const lastActivityAt = params.lastActivityAt ?? null;
  const scheduled = params.status === 'paused' || params.status === 'interrupted';
  const recycled = params.status === 'completed' || params.status === 'failed';
  const deletesAt = scheduled && lastActivityAt
    ? new Date(new Date(lastActivityAt).getTime() + retentionHours * 60 * 60 * 1000).toISOString()
    : null;
  const expired = Boolean(deletesAt && new Date(deletesAt).getTime() <= (params.nowMs ?? Date.now()));

  return {
    sessionKind,
    retentionHours,
    status: recycled || expired ? 'recycled' : scheduled ? 'scheduled' : params.status === 'running' || params.status === 'preparing' ? 'active' : 'unknown',
    lastActivityAt,
    deletesAt,
    displayTimeZone: DISPLAY_TIME_ZONE,
  };
}
