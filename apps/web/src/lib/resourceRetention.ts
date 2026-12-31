import type { ResourceRetentionWire } from './types.ts';

export function retentionKindLabel(retention: ResourceRetentionWire): string {
  return retention.sessionKind === 'path' ? 'Path' : 'standalone';
}

/** Format the server-owned ISO deadline in the contract's Jakarta/WIB display zone. */
export function formatRetentionDeadline(retention: ResourceRetentionWire): string | null {
  if (!retention.deletesAt) return null;
  const date = new Date(retention.deletesAt);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat('en-US', {
    timeZone: retention.displayTimeZone,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(date);
}

export function retentionMessage(retention: ResourceRetentionWire): {
  tone: 'warning' | 'danger' | 'neutral';
  text: string;
  deadline: string | null;
} {
  const kind = retentionKindLabel(retention);
  const deadline = formatRetentionDeadline(retention);
  if (retention.status === 'scheduled' && deadline) {
    return {
      tone: 'warning',
      text: `Paused/stopped ${kind} resources will be deleted after ${retention.retentionHours} hours of inactivity, at`,
      deadline,
    };
  }
  if (retention.status === 'recycled') {
    return {
      tone: 'danger',
      text: 'This container has reached its recycle threshold. Durable notes and Drive snapshots remain available.',
      deadline: null,
    };
  }
  return {
    tone: 'neutral',
    text: `If paused or stopped, ${kind} resources are retained for ${retention.retentionHours} hours before recycling.`,
    deadline: null,
  };
}
