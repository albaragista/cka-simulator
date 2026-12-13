/**
 * Domain mapping. `DOMAINS.md` is the source of truth for which lab belongs to
 * which CKA domain; the README headings and the per-exercise front matter are
 * fallbacks for the labs the table does not list (the supplemental ones).
 */

import { parseMarkdown, type Block } from './blocks.ts';
import { normalizeHeading, slugify, stripInline, links } from './inline.ts';
import type { Domain, DomainId } from './types.ts';

export const DOMAIN_IDS: DomainId[] = [
  'storage',
  'troubleshooting',
  'workloads-scheduling',
  'cluster-architecture',
  'services-networking',
];

/** Official CKA weights, as specified by the exam and used by this app. */
export const OFFICIAL_WEIGHTS: Record<DomainId, number> = {
  storage: 0.1,
  troubleshooting: 0.3,
  'workloads-scheduling': 0.15,
  'cluster-architecture': 0.25,
  'services-networking': 0.2,
};

const CANONICAL_NAMES: Record<DomainId, string> = {
  storage: 'Storage',
  troubleshooting: 'Troubleshooting',
  'workloads-scheduling': 'Workloads & Scheduling',
  'cluster-architecture': 'Cluster Architecture, Installation & Configuration',
  'services-networking': 'Services & Networking',
};

export function canonicalDomainName(id: DomainId): string {
  return CANONICAL_NAMES[id];
}

/** Map a free-text domain label from the repo onto a canonical domain id. */
export function matchDomainName(label: string): DomainId | null {
  const n = normalizeHeading(label);
  if (!n) return null;
  if (n.includes('storage')) return 'storage';
  if (n.includes('troubleshoot')) return 'troubleshooting';
  if (n.includes('workload')) return 'workloads-scheduling';
  if (n.includes('architect')) return 'cluster-architecture';
  if (n.includes('network')) return 'services-networking';
  return null;
}

export interface DomainMapResult {
  domains: Domain[];
  /** exercise number -> domain, from the "Official CKA Domains" table. */
  table: Map<number, DomainId>;
  /** exercise number -> domain, from the per-domain readiness checklists. */
  checklist: Map<number, DomainId>;
  supplemental: Set<number>;
  conflicts: { exerciseNumber: number; table: DomainId; checklist: DomainId }[];
}

function numbersFrom(text: string): number[] {
  return [...text.matchAll(/(\d{1,2})(?!\d)/g)].map((m) => Number(m[1]!));
}

/** Parse `DOMAINS.md`. */
export function parseDomains(markdown: string): DomainMapResult {
  const blocks = parseMarkdown(markdown);
  const table = new Map<number, DomainId>();
  const checklist = new Map<number, DomainId>();
  const supplemental = new Set<number>();
  const notesByDomain = new Map<DomainId, string>();

  let mode: 'table' | 'checklist' | 'supplemental' | 'none' = 'none';
  let currentChecklistDomain: DomainId | null = null;

  for (const block of blocks) {
    if (block.kind === 'heading') {
      const h = normalizeHeading(block.text);
      if (h.includes('supplemental')) {
        mode = 'supplemental';
        currentChecklistDomain = null;
        continue;
      }
      if (block.level === 2) {
        mode = h.includes('official') ? 'table' : 'none';
        currentChecklistDomain = null;
      } else if (block.level === 3) {
        const domain = matchDomainName(block.text);
        if (domain) {
          mode = 'checklist';
          currentChecklistDomain = domain;
        } else {
          mode = 'none';
          currentChecklistDomain = null;
        }
      }
      continue;
    }

    if (block.kind === 'table' && mode === 'table') {
      for (const row of block.lines) {
        const cells = row
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim());
        if (cells.length < 3) continue;
        const domain = matchDomainName(cells[0]!);
        if (!domain) continue;
        const weight = Number((/(\d{1,3})\s*%/.exec(cells[1] ?? '') ?? [])[1] ?? NaN);
        if (Number.isFinite(weight)) {
          // The literal table weight is authoritative for the report; the app
          // still uses OFFICIAL_WEIGHTS which the user pinned explicitly.
        }
        for (const n of numbersFrom(cells[2] ?? '')) table.set(n, domain);
        notesByDomain.set(domain, cells[3] ?? '');
      }
      continue;
    }

    if (block.kind === 'list' && mode === 'checklist' && currentChecklistDomain) {
      for (const item of block.items) {
        for (const n of numbersFrom(item.text)) {
          if (!checklist.has(n)) checklist.set(n, currentChecklistDomain);
        }
      }
      continue;
    }

    if (block.kind === 'list' && mode === 'supplemental') {
      for (const item of block.items) {
        for (const n of numbersFrom(item.text)) supplemental.add(n);
      }
    }
  }

  const conflicts: DomainMapResult['conflicts'] = [];
  for (const [n, d] of checklist) {
    const t = table.get(n);
    if (t && t !== d) conflicts.push({ exerciseNumber: n, table: t, checklist: d });
  }

  const labsFor = (id: DomainId) => [...table.entries()].filter(([, d]) => d === id).map(([n]) => n).sort((a, b) => a - b);
  const suppFor = (id: DomainId) => [...supplemental].filter((n) => checklist.get(n) === id).sort((a, b) => a - b);

  const domains: Domain[] = DOMAIN_IDS.map((id) => ({
    id,
    name: CANONICAL_NAMES[id],
    weight: OFFICIAL_WEIGHTS[id],
    labs: labsFor(id),
    supplementalLabs: suppFor(id),
    notes: notesByDomain.get(id),
  }));

  return { domains, table, checklist, supplemental, conflicts };
}

/**
 * Resolve the domain anchors used by exercise front matter, e.g.
 * `../../README.md#domain-5--services--networking-20`.
 * Built from the README's `### Domain N — <Name> (<weight>%)` headings so the
 * mapping follows the document instead of hard-coded anchors.
 */
export function readmeDomainAnchors(readmeMarkdown: string): Map<string, DomainId> {
  const anchors = new Map<string, DomainId>();
  for (const block of parseMarkdown(readmeMarkdown)) {
    if (block.kind !== 'heading') continue;
    if (block.level < 2 || block.level > 4) continue;
    const domain = matchDomainName(block.text);
    if (!domain) continue;
    if (!/domain\s*\d/i.test(block.text) && !/\((\d{1,3})\s*%\)/.test(block.text)) continue;
    anchors.set(slugify(block.text), domain);
  }
  return anchors;
}

/**
 * Expand compact lab lists such as "04, 08-10, 18, 26-27, 30" into numbers.
 */
export function expandLabNumbers(text: string): number[] {
  const out = new Set<number>();
  for (const m of text.matchAll(/(\d{1,2})\s*[–—-]\s*(\d{1,2})/g)) {
    const from = Number(m[1]);
    const to = Number(m[2]);
    if (to >= from && to - from <= 40) for (let n = from; n <= to; n++) out.add(n);
  }
  const withoutRanges = text.replace(/(\d{1,2})\s*[–—-]\s*(\d{1,2})/g, ' ');
  for (const n of numbersFrom(withoutRanges)) out.add(n);
  return [...out].sort((a, b) => a - b);
}

/**
 * `mock-exams/README.md` carries a "Domain-Specific Focus" list that is the
 * only place the repo maps the supplemental labs (18, 26, 27, 30) to a domain.
 */
export function parseStudyGuide(markdown: string): Map<number, DomainId> {
  const out = new Map<number, DomainId>();
  const blocks = parseMarkdown(markdown);
  let inFocus = false;

  for (const block of blocks) {
    if (block.kind === 'heading') {
      inFocus = normalizeHeading(block.text).includes('domain-specific-focus');
      continue;
    }
    if (!inFocus || block.kind !== 'list') continue;
    for (const item of block.items) {
      const label = /\*\*(.+?)\*\*/.exec(item.text)?.[1] ?? item.text;
      const domain = matchDomainName(label);
      if (!domain) continue;
      for (const n of expandLabNumbers(item.text)) if (!out.has(n)) out.set(n, domain);
    }
  }

  return out;
}

/** Last-resort domain guess from the exercise id/title/body. */
export function inferDomain(haystack: string): DomainId {
  const t = normalizeHeading(haystack);
  const rules: [RegExp, DomainId][] = [
    [/storageclass|persistentvolume|pvc|\bpv\b|storage/, 'storage'],
    [/troubleshoot|debug|diagnos|crashloop|notready|etcd-endpoint|repair/, 'troubleshooting'],
    [/networkpolicy|ingress|gateway|service|endpointslice|\bdns\b|clusterip|nodeport/, 'services-networking'],
    [/rbac|kubeadm|static-pod|cni|helm|kustomize|cordon|drain|upgrade|cluster-arch|installation/, 'cluster-architecture'],
    [/deployment|statefulset|daemonset|job|cronjob|hpa|priority|resource-request|scheduling|security-standard|pod/, 'workloads-scheduling'],
  ];
  for (const [re, id] of rules) if (re.test(t)) return id;
  return 'workloads-scheduling';
}

/** Extract `Exercise NN` references from a Markdown string. */
export function relatedExerciseNumbers(md: string): number[] {
  const out = new Set<number>();
  for (const l of links(md)) {
    for (const n of numbersFrom(stripInline(l.href).replace(/[^\d]+/g, ' '))) {
      if (n >= 1 && n <= 40) out.add(n);
    }
  }
  const text = stripInline(md);
  for (const m of text.matchAll(/[Ee]xercise\s+(\d{1,2})/g)) out.add(Number(m[1]!));
  return [...out].sort((a, b) => a - b);
}

export function blocksToText(blocks: Block[]): string[] {
  const out: string[] = [];
  for (const block of blocks) {
    if (block.kind === 'para' || block.kind === 'quote') out.push(...block.lines);
    else if (block.kind === 'list') out.push(...block.items.map((i) => i.text));
  }
  return out;
}
