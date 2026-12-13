/**
 * Read-only aggregation over the durable session + attempt rows.
 *
 * These are pure functions — no database access, no React — so the usage and
 * insight endpoints stay trivial to wire and easy to unit-test. They must not
 * duplicate the official domain-weight literals; those are imported from
 * `@cka/content` so a change to `EXAM_STRATEGY.md` propagates automatically.
 */

import { DOMAIN_IDS, OFFICIAL_WEIGHTS, type DomainId } from '@cka/content';

import type { AttemptRow, SessionRow, SessionStatus } from './store.ts';

// ---- wire shapes (mirror apps/web/src/lib/types.ts; plain JSON boundary) ----

export interface UsageSessionWire {
  id: string;
  kind: 'exam' | 'exercise';
  exerciseNumber: number | null;
  domain: string | null;
  status: SessionStatus;
  clusterName: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
  durationMs: number | null;
}

export interface UsageSummary {
  sessions: UsageSessionWire[];
  totals: {
    sessions: number;
    activeMinutes: number;
    attempts: number;
    examHours: number;
    practiceHours: number;
    knowledgeMinutes: number;
    knowledgeHours: number;
  };
  activities: { date: string; minutes: number; total: number }[];
}

export interface InsightReport {
  trend: { date: string; labsAttempted: number; labsPassed: number }[];
  labOrder: { exerciseNumber: number; title?: string; percent: number; passed: number; attempts: number }[];
  domainBreakdown: {
    domain: DomainId | null;
    officialWeight: number;
    attempts: number;
    hours: number;
    practiceShare: number;
    selfScore: number | null;
  }[];
  weakDomains: { domain: DomainId; rank: number }[];
  studyFocus: { domain: DomainId; note: string }[];
  checklist: { title: string; detail?: string; percent: number; done: boolean }[];
}

export interface LearnerProfile {
  domainScores?: Partial<Record<DomainId, number>>;
  hoursRemaining?: number;
}

/** Session duration in ms from started_at/finished_at, or null when unknown. */
function sessionDurationMs(row: SessionRow): number | null {
  if (!row.startedAt || !row.finishedAt) return null;
  const start = Date.parse(row.startedAt);
  const end = Date.parse(row.finishedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return end - start;
}

/** Asia/Shanghai calendar day (`YYYY-MM-DD`) for an ISO timestamp. */
function shanghaiDay(iso: string): string {
  // UTC+8 has no DST, so a fixed offset matches Intl's Asia/Shanghai exactly.
  const shifted = new Date(Date.parse(iso) + 8 * 60 * 60 * 1000);
  return shifted.toISOString().slice(0, 10);
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

/**
 * Aggregate every session + attempt into the Usage & Settings summary.
 * `domainOf` maps an exercise number to its canonical domain; when omitted the
 * session's `domain` stays null (exam sessions never have one).
 */
export function summariseUsage(
  sessionRows: SessionRow[],
  attemptRows: AttemptRow[],
  domainOf?: Map<number, DomainId>,
  knowledgeMs = 0,
): UsageSummary {
  const sessions: UsageSessionWire[] = sessionRows.map((row) => {
    const domain =
      row.kind === 'exercise' && row.exerciseNumber != null
        ? (domainOf?.get(row.exerciseNumber) ?? null)
        : null;
    return {
      id: row.id,
      kind: row.kind,
      exerciseNumber: row.exerciseNumber,
      domain,
      status: row.status,
      clusterName: row.clusterName,
      createdAt: row.createdAt,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      updatedAt: row.updatedAt,
      durationMs: sessionDurationMs(row),
    };
  });

  const activeMinutes = Math.round(
    sessions.reduce((sum, s) => sum + (s.durationMs ?? 0), 0) / 60_000,
  );

  const examMs = attemptRows
    .filter((a) => a.kind === 'exam')
    .reduce((sum, a) => sum + (a.durationMs ?? 0), 0);
  const practiceMs = attemptRows
    .filter((a) => a.kind === 'exercise')
    .reduce((sum, a) => sum + (a.durationMs ?? 0), 0);

  // Activity buckets — Asia/Shanghai calendar days (UTC+8, no DST).
  const buckets = new Map<string, { minutes: number; total: number }>();
  for (const a of attemptRows) {
    const day = shanghaiDay(a.submittedAt);
    const b = buckets.get(day) ?? { minutes: 0, total: 0 };
    b.minutes += Math.round((a.durationMs ?? 0) / 60_000);
    b.total += 1;
    buckets.set(day, b);
  }
  const activities = [...buckets.entries()]
    .map(([date, b]) => ({ date, minutes: b.minutes, total: b.total }))
    .sort((x, y) => x.date.localeCompare(y.date));

  const safeKnowledgeMs =
    typeof knowledgeMs === 'number' && Number.isFinite(knowledgeMs) && knowledgeMs > 0
      ? knowledgeMs
      : 0;

  return {
    sessions,
    totals: {
      sessions: sessions.length,
      activeMinutes,
      attempts: attemptRows.length,
      examHours: round1(examMs / 3_600_000),
      practiceHours: round1(practiceMs / 3_600_000),
      knowledgeMinutes: Math.round(safeKnowledgeMs / 60_000),
      knowledgeHours: round1(safeKnowledgeMs / 3_600_000),
    },
    activities,
  };
}

/** Per-domain practice stats (exercise attempts only; exam rows have no domain). */
export function aggregateAttemptsByDomain(
  attemptRows: AttemptRow[],
): Map<DomainId, { attempts: number; hours: number; scores: number[] }> {
  const out = new Map<DomainId, { attempts: number; hours: number; scores: number[] }>();
  for (const a of attemptRows) {
    if (a.kind !== 'exercise' || a.domain == null) continue;
    const domain = a.domain as DomainId;
    if (!DOMAIN_IDS.includes(domain)) continue;
    const agg = out.get(domain) ?? { attempts: 0, hours: 0, scores: [] };
    agg.attempts += 1;
    agg.hours += (a.durationMs ?? 0) / 3_600_000;
    if (a.score != null) agg.scores.push(a.score);
    out.set(domain, agg);
  }
  return out;
}

/**
 * Rank domains weakest-first using the engine's priority formula
 * `(10 - selfScore) * officialWeight`, descending. Unscored domains default to
 * a neutral 5, matching `priority()` in the study-path engine.
 */
export function weakDomainRank(
  domainScores: Partial<Record<DomainId, number>> = {},
): { domain: DomainId; rank: number }[] {
  const ranked = DOMAIN_IDS.map((domain) => {
    const score = domainScores[domain] ?? 5;
    return { domain, rank: (10 - score) * OFFICIAL_WEIGHTS[domain] };
  });
  ranked.sort((a, b) => b.rank - a.rank || a.domain.localeCompare(b.domain));
  return ranked;
}

/**
 * Per-lab completion percentage.
 *
 * Metric (documented in the UI caption): the share of a lab's graded attempts
 * that fully passed (`passed === 1`). Ordered percent-descending so the Insight
 * view can show "labs by completion" top-down.
 */
export function labCompletionPercent(
  attemptRows: AttemptRow[],
  titleByExercise?: Map<number, string>,
): { exerciseNumber: number; title?: string; percent: number; passed: number; attempts: number }[] {
  const byLab = new Map<number, { passed: number; attempts: number }>();
  for (const a of attemptRows) {
    if (a.kind !== 'exercise' || a.exerciseNumber == null) continue;
    const agg = byLab.get(a.exerciseNumber) ?? { passed: 0, attempts: 0 };
    agg.attempts += 1;
    if (a.passed === 1) agg.passed += 1;
    byLab.set(a.exerciseNumber, agg);
  }
  const rows = [...byLab.entries()].map(([exerciseNumber, agg]) => {
    const title = titleByExercise?.get(exerciseNumber);
    return {
      exerciseNumber,
      ...(title ? { title } : {}),
      passed: agg.passed,
      attempts: agg.attempts,
      percent: agg.attempts > 0 ? Math.round((agg.passed / agg.attempts) * 100) : 0,
    };
  });
  rows.sort((a, b) => b.percent - a.percent || a.exerciseNumber - b.exerciseNumber);
  return rows;
}

/**
 * Build the Insight report: trend, lab ordering, domain breakdown, weak-domain
 * ranking, study-focus notes and a next-step checklist.
 *
 * `nextLabByDomain` optionally supplies the next recommended lab number per
 * domain (from the plan path); when present the study-focus notes reference it.
 */
export function summariseInsight(
  attemptRows: AttemptRow[],
  _sessionRows: SessionRow[],
  profile: LearnerProfile = {},
  opts: { nextLabByDomain?: Partial<Record<DomainId, number>>; titleByExercise?: Map<number, string> } = {},
): InsightReport {
  // Trend: per Asia/Shanghai day, labs attempted vs labs passed.
  const trendBuckets = new Map<string, { labsAttempted: number; labsPassed: number }>();
  for (const a of attemptRows) {
    if (a.kind !== 'exercise') continue;
    const day = shanghaiDay(a.submittedAt);
    const b = trendBuckets.get(day) ?? { labsAttempted: 0, labsPassed: 0 };
    b.labsAttempted += 1;
    if (a.passed === 1) b.labsPassed += 1;
    trendBuckets.set(day, b);
  }
  const trend = [...trendBuckets.entries()]
    .map(([date, b]) => ({ date, ...b }))
    .sort((x, y) => x.date.localeCompare(y.date));

  const domainAgg = aggregateAttemptsByDomain(attemptRows);
  const totalHours = [...domainAgg.values()].reduce((sum, d) => sum + d.hours, 0);
  const domainScores = profile.domainScores ?? {};

  const domainBreakdown = DOMAIN_IDS.map((domain) => {
    const agg = domainAgg.get(domain);
    const hours = agg?.hours ?? 0;
    return {
      domain,
      officialWeight: OFFICIAL_WEIGHTS[domain],
      attempts: agg?.attempts ?? 0,
      hours: round1(hours),
      practiceShare: totalHours > 0 ? round1((hours / totalHours) * 100) / 100 : 0,
      selfScore: domainScores[domain] ?? null,
    };
  });

  const weakDomains = weakDomainRank(domainScores);

  const studyFocus = weakDomains
    .filter((w) => (domainScores[w.domain] ?? 5) < 7)
    .map((w) => {
      const next = opts.nextLabByDomain?.[w.domain];
      const nextNote = next != null ? ` Start with lab ${next}.` : '';
      return {
        domain: w.domain,
        note: `Self-score is ${domainScores[w.domain] ?? 5}/10 for a high-weight exam domain. Schedule focused practice here.${nextNote}`,
      };
    });

  // Checklist: derive a deterministic next-step list from the data.
  const checklist: InsightReport['checklist'] = [];
  const labs = labCompletionPercent(attemptRows, opts.titleByExercise);
  const weakest = weakDomains[0];
  if (weakest) {
    const next = opts.nextLabByDomain?.[weakest.domain];
    checklist.push({
      title: `Focus on ${weakest.domain}`,
      detail: next != null ? `Next recommended lab: ${next}.` : undefined,
      percent: Math.round((10 - (domainScores[weakest.domain] ?? 5)) * 10),
      done: (domainScores[weakest.domain] ?? 5) >= 7,
    });
  }
  const struggling = labs.filter((l) => l.percent < 100 && l.attempts > 0);
  for (const lab of struggling.slice(0, 3)) {
    checklist.push({
      title: `Re-attempt lab ${lab.exerciseNumber}`,
      detail: `${lab.passed}/${lab.attempts} attempts passed.`,
      percent: lab.percent,
      done: lab.percent === 100,
    });
  }

  return { trend, labOrder: labs, domainBreakdown, weakDomains, studyFocus, checklist };
}

export interface MappingItem {
  kind: 'practice' | 'mock';
  id: string;
  number: number;
  title: string;
  domain: DomainId;
  topic: string;
  attempts: number;
  passed: number;
  completionPercent: number;
  done: boolean;
}

export interface MappingTopicGroup {
  topic: string;
  items: MappingItem[];
  practiceCount: number;
  practicePassed: number;
  mockCount: number;
  mockPassed: number;
  completionPercent: number;
  done: boolean;
}

export interface MappingDomainGroup {
  domain: DomainId;
  officialWeight: number;
  topics: MappingTopicGroup[];
  practiceCount: number;
  practicePassed: number;
  practiceCompletionPercent: number;
  mockCount: number;
  mockPassed: number;
  mockCompletionPercent: number;
  completionPercent: number;
}

export interface MappingReport {
  summary: {
    overallCompletionPercent: number;
    domainsCovered: number;
    totalDomains: number;
    practicePassed: number;
    practiceTotal: number;
    practiceCompletionPercent: number;
    mockPassed: number;
    mockTotal: number;
    mockCompletionPercent: number;
  };
  domains: MappingDomainGroup[];
}

const TOPIC_RULES: Array<[RegExp, string]> = [
  [/rbac|role|clusterrole|serviceaccount|kubeconfig|certificate|csr|tls/i, 'Security & RBAC'],
  [/etcd|backup|restore|upgrade|kubeadm|cluster/i, 'Cluster Lifecycle & Etcd'],
  [/networkpolicy|ingress|service|dns|coredns|endpoint|gateway/i, 'Services & Networking'],
  [/pv|pvc|storageclass|volume|hostpath|emptydir/i, 'Storage'],
  [/deployment|daemonset|statefulset|job|cronjob|replicaset|rollout|scale|hpa/i, 'Deployments & Scaling'],
  [/pod|init|sidecar|probe|resource|limit|taint|toleration|affinity|scheduler|static/i, 'Pods & Scheduling'],
  [/troubleshoot|debug|fix|crash|pending|broken|logs|node/i, 'Troubleshooting'],
];

function inferTopic(title: string, domain: DomainId): string {
  for (const [pattern, label] of TOPIC_RULES) {
    if (pattern.test(title)) return label;
  }
  switch (domain) {
    case 'cluster-architecture':
      return 'Cluster Architecture';
    case 'workloads-scheduling':
      return 'Workloads & Scheduling';
    case 'services-networking':
      return 'Services & Networking';
    case 'storage':
      return 'Storage';
    case 'troubleshooting':
      return 'Troubleshooting';
  }
}

export function summariseMapping(
  exercises: Array<{ number: number; id: string; title: string; domain: DomainId }>,
  mockExams: Array<{ id: string; title: string; questions: Array<{ id: string; number: number; title: string; domain: DomainId }> }>,
  attemptRows: AttemptRow[],
): MappingReport {
  const labStats = new Map<number, { attempts: number; passed: number }>();
  const examStats = new Map<string, { attempts: number; passed: number }>();

  for (const row of attemptRows) {
    if (row.kind === 'exercise' && row.exerciseNumber != null) {
      const cur = labStats.get(row.exerciseNumber) ?? { attempts: 0, passed: 0 };
      cur.attempts += 1;
      if (row.passed === 1) cur.passed += 1;
      labStats.set(row.exerciseNumber, cur);
    } else if (row.kind === 'exam' && row.examId) {
      const cur = examStats.get(row.examId) ?? { attempts: 0, passed: 0 };
      cur.attempts += 1;
      if (row.passed === 1) cur.passed += 1;
      examStats.set(row.examId, cur);
    }
  }

  const itemsByDomain = new Map<DomainId, MappingItem[]>();
  for (const d of DOMAIN_IDS) itemsByDomain.set(d, []);

  for (const ex of exercises) {
    const st = labStats.get(ex.number) ?? { attempts: 0, passed: 0 };
    const done = st.passed > 0;
    const completionPercent = done ? 100 : st.attempts > 0 ? Math.round((st.passed / st.attempts) * 100) : 0;
    itemsByDomain.get(ex.domain)?.push({
      kind: 'practice',
      id: ex.id,
      number: ex.number,
      title: ex.title,
      domain: ex.domain,
      topic: inferTopic(ex.title, ex.domain),
      attempts: st.attempts,
      passed: st.passed,
      completionPercent,
      done,
    });
  }

  for (const exam of mockExams) {
    const st = examStats.get(exam.id) ?? { attempts: 0, passed: 0 };
    const done = st.passed > 0;
    const completionPercent = done ? 100 : 0;
    for (const q of exam.questions) {
      itemsByDomain.get(q.domain)?.push({
        kind: 'mock',
        id: `${exam.id}:${q.id}`,
        number: q.number,
        title: `${exam.title} · Q${q.number}: ${q.title}`,
        domain: q.domain,
        topic: inferTopic(q.title, q.domain),
        attempts: st.attempts,
        passed: st.passed,
        completionPercent,
        done,
      });
    }
  }

  let totalPractice = 0;
  let totalPracticePassed = 0;
  let totalMock = 0;
  let totalMockPassed = 0;
  let domainsCovered = 0;

  const domains: MappingDomainGroup[] = DOMAIN_IDS.map((domain) => {
    const items = itemsByDomain.get(domain) ?? [];
    const topicMap = new Map<string, MappingItem[]>();
    for (const item of items) {
      const list = topicMap.get(item.topic) ?? [];
      list.push(item);
      topicMap.set(item.topic, list);
    }

    const topics: MappingTopicGroup[] = [...topicMap.entries()].map(([topic, topicItems]) => {
      const practiceItems = topicItems.filter((i) => i.kind === 'practice');
      const mockItems = topicItems.filter((i) => i.kind === 'mock');
      const practicePassed = practiceItems.filter((i) => i.done).length;
      const mockPassed = mockItems.filter((i) => i.done).length;
      const total = topicItems.length;
      const passed = practicePassed + mockPassed;
      const completionPercent = total > 0 ? Math.round((passed / total) * 100) : 0;
      return {
        topic,
        items: topicItems,
        practiceCount: practiceItems.length,
        practicePassed,
        mockCount: mockItems.length,
        mockPassed,
        completionPercent,
        done: total > 0 && passed === total,
      };
    });

    const practiceItems = items.filter((i) => i.kind === 'practice');
    const mockItems = items.filter((i) => i.kind === 'mock');
    const practicePassed = practiceItems.filter((i) => i.done).length;
    const mockPassed = mockItems.filter((i) => i.done).length;
    const practiceCompletionPercent =
      practiceItems.length > 0 ? Math.round((practicePassed / practiceItems.length) * 100) : 0;
    const mockCompletionPercent =
      mockItems.length > 0 ? Math.round((mockPassed / mockItems.length) * 100) : 0;
    const total = items.length;
    const passed = practicePassed + mockPassed;
    const completionPercent = total > 0 ? Math.round((passed / total) * 100) : 0;

    if (passed > 0) domainsCovered += 1;
    totalPractice += practiceItems.length;
    totalPracticePassed += practicePassed;
    totalMock += mockItems.length;
    totalMockPassed += mockPassed;

    return {
      domain,
      officialWeight: OFFICIAL_WEIGHTS[domain],
      topics,
      practiceCount: practiceItems.length,
      practicePassed,
      practiceCompletionPercent,
      mockCount: mockItems.length,
      mockPassed,
      mockCompletionPercent,
      completionPercent,
    };
  });

  const totalItems = totalPractice + totalMock;
  const totalPassed = totalPracticePassed + totalMockPassed;
  const overallCompletionPercent = totalItems > 0 ? Math.round((totalPassed / totalItems) * 100) : 0;
  const practiceCompletionPercent = totalPractice > 0 ? Math.round((totalPracticePassed / totalPractice) * 100) : 0;
  const mockCompletionPercent = totalMock > 0 ? Math.round((totalMockPassed / totalMock) * 100) : 0;

  return {
    summary: {
      overallCompletionPercent,
      domainsCovered,
      totalDomains: DOMAIN_IDS.length,
      practicePassed: totalPracticePassed,
      practiceTotal: totalPractice,
      practiceCompletionPercent,
      mockPassed: totalMockPassed,
      mockTotal: totalMock,
      mockCompletionPercent,
    },
    domains,
  };
}
