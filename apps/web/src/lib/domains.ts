import type { DomainId } from './types.ts';

/** Official cluster names, matched to the weights the backend reports. */
export const DOMAIN_NAME: Record<DomainId, string> = {
  storage: 'Storage',
  troubleshooting: 'Troubleshooting',
  'workloads-scheduling': 'Workloads & Scheduling',
  'cluster-architecture': 'Cluster Architecture, Installation & Configuration',
  'services-networking': 'Services & Networking',
};

export const DOMAIN_WEIGHT: Record<DomainId, number> = {
  storage: 0.1,
  troubleshooting: 0.3,
  'workloads-scheduling': 0.15,
  'cluster-architecture': 0.25,
  'services-networking': 0.2,
};

export function domainName(id: DomainId): string {
  return DOMAIN_NAME[id] ?? id;
}

export function domainWeightPercent(id: DomainId): number {
  return Math.round((DOMAIN_WEIGHT[id] ?? 0) * 100);
}
