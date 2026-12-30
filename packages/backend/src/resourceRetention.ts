export type ResourceSessionKind = 'path' | 'standalone';
export type ResourceRetentionStatus = 'active' | 'scheduled' | 'recycled' | 'unknown';

export interface ResourceRetention {
  sessionKind: ResourceSessionKind;
  retentionHours: 24 | 48;
  status: ResourceRetentionStatus;
  lastActivityAt: string | null;
  deletesAt: string | null;
  displayTimeZone: 'Asia/Jakarta';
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
