/**
 * Exam-strategy learning paths.
 *
 * `EXAM_STRATEGY.md` is a personalized study roadmap: it ships five pre-built
 * paths, a priority formula, per-score study buckets and a topic → exercise
 * lookup. This module parses that document into structured data and, given a
 * learner's self-assessment, picks the best-fit path and lays it out as
 * domain → domain segments (module → module inside a domain).
 */

import { parseMarkdown, type ListItem } from './blocks.ts';
import { DOMAIN_IDS, OFFICIAL_WEIGHTS, canonicalDomainName } from './domains.ts';
import { stripInline } from './inline.ts';
import type {
  DomainId,
  Exercise,
  LearnerProfile,
  LearningPath,
  PathSegment,
  PathTransition,
  PriorityBucket,
  QuickLookupEntry,
  ReadinessVerdict,
  StrategyPlan,
  StudyPath,
  StudyPathStep,
} from './types.ts';

/** Matches "Exercise 12", "Exercises 01, 02, 03", "Exercise 12 + 25". */
const EXERCISE_REF_RE = /\bExercises?\s+(\d{1,2}(?:\s*(?:,|\+|&|and|to)\s*\d{1,2})*)/gi;

/** Exercise numbers referenced by a line of text, in first-seen order. */
export function exercisesIn(text: string): number[] {
  const out: number[] = [];
  for (const match of text.matchAll(EXERCISE_REF_RE)) {
    for (const digits of match[1]!.match(/\d{1,2}/g) ?? []) {
      const value = Number(digits);
      if (value >= 1 && value <= 99 && !out.includes(value)) out.push(value);
    }
  }
  return out;
}

function minutesIn(text: string): number | undefined {
  const match = /(\d+)\s*min/.exec(text);
  return match ? Number(match[1]) : undefined;
}

function splitCells(line: string): string[] {
  return line.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((cell) => cell.trim());
}

function isSeparatorRow(line: string): boolean {
  return /^\s*\|[\s:|-]+\|\s*$/.test(line);
}

function tableRows(lines: string[]): string[][] {
  return lines.filter((line) => !isSeparatorRow(line)).map(splitCells);
}

function newPath(heading: string): StudyPath {
  const match = /^Path\s+(\d+)\s*:\s*(.+?)\s*(?:\(([^)]*)\))?\s*$/.exec(stripInline(heading));
  const number = match ? Number(match[1]) : 0;
  return {
    id: `path-${number}`,
    number,
    title: match?.[2]?.trim() ?? stripInline(heading),
    condition: match?.[3]?.trim() ?? '',
    steps: [],
  };
}

function newBucket(heading: string): PriorityBucket {
  const match = /^Score\s+(\d+)\s*-\s*(\d+)\s*(?:\(([^)]*)\))?\s*$/.exec(stripInline(heading));
  const min = match ? Number(match[1]) : 0;
  const max = match ? Number(match[2]) : 0;
  return { id: `${min}-${max}`, label: match?.[3]?.trim() ?? '', minScore: min, maxScore: max, entries: [] };
}

function flattenItemText(item: ListItem): string[] {
  return [item.text, ...item.children.flatMap(flattenItemText)];
}

function numList(cell: string | undefined): number[] {
  if (!cell) return [];
  const cleaned = cell.trim();
  if (!cleaned || cleaned === '—' || cleaned === '-') return [];
  return [...cleaned.matchAll(/\d{1,2}/g)].map((m) => Number(m[0])).filter((n) => n >= 1 && n <= 99);
}

/**
 * Parse `EXAM_STRATEGY.md` into its study paths, priority buckets, lookup table
 * and readiness guidance.
 */
export function parseStrategy(markdown: string, sourcePath = 'EXAM_STRATEGY.md'): StrategyPlan {
  const plan: StrategyPlan = {
    sourcePath,
    formula: '',
    paths: [],
    priorityBuckets: [],
    quickLookup: [],
    readiness: { ready: [], borderline: [], notReady: [] },
  };

  let h2 = '';
  let path: StudyPath | null = null;
  let step: StudyPathStep | null = null;
  let bucket: PriorityBucket | null = null;
  let readinessKey: keyof StrategyPlan['readiness'] | null = null;

  for (const block of parseMarkdown(markdown)) {
    if (block.kind === 'heading') {
      if (block.level === 2) {
        h2 = stripInline(block.text);
        path = null;
        step = null;
        bucket = null;
        readinessKey = null;
      } else if (block.level === 3) {
        const title = block.text;
        if (/pre-built study paths/i.test(h2)) {
          path = newPath(title);
          plan.paths.push(path);
          step = null;
        } else if (/step 5/i.test(h2)) {
          bucket = newBucket(title);
          plan.priorityBuckets.push(bucket);
        }
      }
      continue;
    }

    // Priority formula (Step 3).
    if (/step 3/i.test(h2) && block.kind === 'fence' && /priority\s*=/i.test(block.content) && !plan.formula) {
      plan.formula = block.content.trim().split('\n')[0]!.trim();
    }

    // ---- Pre-built study paths -------------------------------------------
    if (path) {
      if (block.kind === 'para') {
        const raw = block.lines.join(' ').trim();
        const timeline = /^\*\*timeline:\s*(.+?)\*\*\s*$/i.exec(raw);
        if (timeline) {
          path.timeline = stripInline(timeline[1]!);
        } else {
          const bold = /^\*\*(.+?)\*\*\s*$/.exec(raw);
          if (bold) {
            step = { label: stripInline(bold[1]!), exercises: exercisesIn(raw), notes: [] };
            path.steps.push(step);
          } else {
            const text = stripInline(raw);
            if (text) {
              if (step) {
                step.notes.push(text);
                step.exercises = uniqNums([...step.exercises, ...exercisesIn(raw)]);
              } else {
                step = { label: text, exercises: exercisesIn(raw), notes: [] };
                path.steps.push(step);
              }
            }
          }
        }
      } else if (block.kind === 'list') {
        for (const item of block.items) {
          const rawAll = [item.text, ...item.children.flatMap(flattenItemText)].join(' ');
          const items = exercisesIn(rawAll);
          const childNotes = item.children.flatMap(flattenItemText).map((t) => stripInline(t)).filter(Boolean);
          const labelled = /^\*\*(.+?)\*\*\s*:?\s*(.*)$/.exec(item.text.trim());
          if (labelled) {
            const rest = stripInline(labelled[2]!);
            step = {
              label: stripInline(labelled[1]!).replace(/\s*:\s*$/, ''),
              exercises: items,
              notes: [rest, ...childNotes].filter(Boolean),
            };
            path.steps.push(step);
          } else if (step) {
            step.notes.push(stripInline(item.text), ...childNotes);
            step.exercises = uniqNums([...step.exercises, ...items]);
          } else {
            path.steps.push({ label: stripInline(item.text), exercises: items, notes: childNotes });
          }
        }
      }
      continue;
    }

    // ---- Priority buckets (Step 5) ---------------------------------------
    if (bucket) {
      if (block.kind === 'table') {
        for (const row of tableRows(block.lines).slice(1)) {
          const [exercise, domain, time, nextSteps] = row;
          if (!exercise || !/^\d+$/.test(exercise)) continue;
          const next = nextSteps ?? '';
          bucket.entries.push({
            exercise: Number(exercise),
            domainLabel: domain ?? '',
            minutes: time ? minutesIn(time) : undefined,
            nextSteps: next,
            nextExercises: exercisesIn(next),
          });
        }
      }
      continue;
    }

    // ---- Quick lookup table ----------------------------------------------
    if (/quick lookup/i.test(h2) && block.kind === 'table') {
      for (const row of tableRows(block.lines).slice(1)) {
        const [topic, primary, secondary, tertiary, reference] = row;
        if (!topic || !primary || !/^\d+$/.test(primary)) continue;
        plan.quickLookup.push({
          topic,
          primary: Number(primary),
          secondary: numList(secondary),
          tertiary: numList(tertiary),
          reference: reference && reference !== '—' && reference !== '-' ? reference : undefined,
        });
      }
      continue;
    }

    // ---- Readiness (Validation) ------------------------------------------
    if (/validation/i.test(h2)) {
      if (block.kind === 'para') {
        const bold = /^\*\*(.+?)\*\*\s*$/.exec(block.lines.join(' ').trim());
        if (bold) {
          const label = stripInline(bold[1]!);
          readinessKey = /not ready/i.test(label)
            ? 'notReady'
            : /borderline/i.test(label)
              ? 'borderline'
              : /ready/i.test(label)
                ? 'ready'
                : null;
        }
      } else if (block.kind === 'list' && readinessKey) {
        for (const item of block.items) {
          const text = stripInline(item.text);
          if (text) plan.readiness[readinessKey].push(text);
        }
      }
    }
  }

  return plan;
}

function uniqNums(values: number[]): number[] {
  return [...new Set(values)];
}

function mean(values: number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

/**
 * Readiness verdict for a self-assessed profile, derived from the average score
 * and how many domains are weak. Exported so the app can show it directly.
 */
export function computeReadiness(
  scores: Partial<Record<DomainId, number>>,
  weightOf: (domain: DomainId) => number,
): ReadinessVerdict {
  const entries = DOMAIN_IDS.flatMap((domain) =>
    typeof scores[domain] === 'number' ? ([[domain, scores[domain]!]] as [DomainId, number][]) : [],
  );
  if (!entries.length) return 'unknown';

  const avg = mean(entries.map(([, v]) => v));
  const veryWeak = entries.filter(([, v]) => v < 4);
  const weak = entries.filter(([, v]) => v >= 4 && v <= 6);

  if (avg < 5 || veryWeak.length >= 2) return 'not-ready';
  if (avg >= 7) {
    if (entries.every(([, v]) => v >= 7)) return 'ready';
    if (weak.length === 1 && veryWeak.length === 0 && weightOf(weak[0]![0]) < 0.15) return 'ready';
    if (entries.every(([, v]) => v >= 6)) return 'ready';
    return 'borderline';
  }
  return 'borderline';
}

/**
 * Pick the best-fit pre-built path for a learner — the doc's conditions decide
 * which of the 5 ships applies, or `null` when none match (the caller then falls
 * back to a generated priority-driven plan). Exported so the backend's
 * "auto-pick a path" endpoint reuses this exact heuristic.
 */
export function pickBestPath(
  paths: StudyPath[],
  profile: LearnerProfile,
): { path: StudyPath | null; reasons: string[] } {
  const scores = profile.domainScores ?? {};
  const scored = DOMAIN_IDS.filter((domain) => typeof scores[domain] === 'number');
  const avg = scored.length ? mean(scored.map((d) => scores[d]!)) : null;
  const hours = profile.hoursRemaining;

  const reason: string[] = [];

  const strong = (domain: DomainId) => (scores[domain] ?? 0) >= 6;
  const storageWeak = typeof scores.storage === 'number' && scores.storage < 5;
  const othersStrong = DOMAIN_IDS.filter((d) => d !== 'storage' && typeof scores[d] === 'number').every(strong);
  const rbacWeak = typeof scores['cluster-architecture'] === 'number' && scores['cluster-architecture'] < 5;
  const othersMostlyStrong =
    DOMAIN_IDS.filter((d) => d !== 'cluster-architecture' && typeof scores[d] === 'number').filter(strong).length >= 3;

  const byNumber = (n: number) => paths.find((p) => p.number === n) ?? null;
  let chosenNumber: number | null = null;

  if (typeof hours === 'number' && hours <= 72) {
    chosenNumber = 5;
    reason.push(`${hours}h left — final stretch: hit one critical domain, then both mock exams.`);
  } else if (typeof hours === 'number' && hours <= 7 * 24) {
    chosenNumber = 4;
    reason.push(`${hours}h left (about a week) — cram mode: mock exam first, then fix the two or three biggest gaps.`);
  } else if (avg === null) {
    chosenNumber = 1;
    reason.push('No self-assessment yet — start from the foundations path so the scores mean something.');
  } else if (avg < 4) {
    chosenNumber = 1;
    reason.push(`Average self-score ${avg.toFixed(1)}/10 — complete-beginner path.`);
  } else if (storageWeak && othersStrong) {
    chosenNumber = 2;
    reason.push(`Storage ${scores.storage}/10 while every other domain is 6+ — focused storage path.`);
  } else if (rbacWeak && othersMostlyStrong) {
    chosenNumber = 3;
    reason.push(`RBAC (Cluster Architecture) ${scores['cluster-architecture']}/10, the rest strong — focused RBAC path.`);
  }

  if (avg !== null && chosenNumber !== null) reason.unshift(`Average self-score ${avg.toFixed(1)}/10.`);

  return { path: chosenNumber === null ? null : byNumber(chosenNumber), reasons: reason };
}

/**
 * Pick the best-fit learning path for a learner and lay it out as
 * domain → domain segments. Falls back to a generated priority-driven plan when
 * none of the doc's pre-built conditions match.
 */
export function selectStudyPath(
  plan: StrategyPlan,
  exercises: Exercise[],
  profile: LearnerProfile = {},
): LearningPath {
  const scores = profile.domainScores ?? {};
  const domainOf = new Map<number, DomainId>();
  for (const exercise of exercises) domainOf.set(exercise.number, exercise.domain);

  const { path: chosen, reasons: reason } = pickBestPath(plan.paths, profile);

  if (!chosen) {
    return buildCustomPath(plan, exercises, profile, domainOf, reason);
  }

  return layoutStudyPath(plan, chosen, exercises, profile, reason);
}

/**
 * Lay a **specific** pre-built path out as domain → domain segments for a
 * learner. The detail view calls this when the candidate picks a path directly
 * (rather than letting `selectStudyPath` auto-pick the best fit). Time-boxed
 * paths (4 & 5) name whole domains rather than exercises, so their concrete
 * exercise order is derived from the learner's weakest domains.
 */
export function layoutStudyPath(
  plan: StrategyPlan,
  path: StudyPath,
  exercises: Exercise[],
  profile: LearnerProfile,
  seedReasons: string[] = [],
): LearningPath {
  const scores = profile.domainScores ?? {};
  const domainOf = new Map<number, DomainId>();
  const weightOf = (domain: DomainId) => OFFICIAL_WEIGHTS[domain];
  for (const exercise of exercises) domainOf.set(exercise.number, exercise.domain);

  const reason = [...seedReasons];

  // ---- Lay the chosen path out as domain segments ------------------------
  const ordered: number[] = [];
  for (const s of path.steps) for (const n of s.exercises) if (!ordered.includes(n)) ordered.push(n);

  if (!ordered.length) {
    const limit = path.number === 5 ? 2 : 3;
    const segments = prioritySegments(plan, exercises, profile, domainOf, limit);
    reason.push(
      `Path ${path.number} is time-boxed, so the order below follows your weakest domains (${limit} max).`,
    );
    return {
      pathId: path.id,
      pathTitle: path.title,
      custom: false,
      timeline: path.timeline,
      matchedCondition: path.condition,
      reasons: reason,
      focusDomains: segments.map((s) => s.domain),
      segments,
      transitions: transitionsBetween(segments),
      readiness: computeReadiness(scores, weightOf),
    };
  }

  const segments: PathSegment[] = [];
  for (const n of ordered) {
    const domain = domainOf.get(n);
    if (!domain) continue;
    const last = segments[segments.length - 1];
    if (last && last.domain === domain) last.exercises.push(n);
    else segments.push({ domain, domainName: canonicalDomainName(domain), domainWeight: weightOf(domain), exercises: [n], notes: [] });
  }

  const focusDomains = [...new Set(segments.map((s) => s.domain))];

  return {
    pathId: path.id,
    pathTitle: path.title,
    custom: false,
    timeline: path.timeline,
    matchedCondition: path.condition,
    reasons: reason,
    focusDomains,
    segments,
    transitions: transitionsBetween(segments),
    readiness: computeReadiness(scores, weightOf),
  };
}

/** Priority of one domain: weakest + highest-weight first. Exported for the UI. */
export function priority(domain: DomainId, scores: Partial<Record<DomainId, number>>): number {
  const score = scores[domain] ?? 5;
  return (10 - score) * OFFICIAL_WEIGHTS[domain] * 100;
}

/**
 * Lay a plan out as priority-ordered domain segments (weakest, highest-weight
 * domains first). Exported so the app can reuse the engine's ordering.
 */
export function prioritySegments(
  plan: StrategyPlan,
  exercises: Exercise[],
  profile: LearnerProfile,
  domainOf: Map<number, DomainId>,
  domainLimit?: number,
): PathSegment[] {
  const scores = profile.domainScores ?? {};

  // Order exercises referenced by the priority buckets, weakest band first.
  const bucketOrder: number[] = [];
  for (const bucket of [...plan.priorityBuckets].sort((a, b) => a.minScore - b.minScore)) {
    for (const entry of bucket.entries) if (!bucketOrder.includes(entry.exercise)) bucketOrder.push(entry.exercise);
  }

  let domainsByPriority = [...DOMAIN_IDS].sort((a, b) => priority(b, scores) - priority(a, scores));
  if (domainLimit !== undefined) domainsByPriority = domainsByPriority.slice(0, domainLimit);

  const segments: PathSegment[] = [];
  for (const domain of domainsByPriority) {
    const fromBuckets = bucketOrder.filter((n) => domainOf.get(n) === domain);
    const fallback = exercises
      .filter((e) => e.domain === domain && !fromBuckets.includes(e.number))
      .map((e) => e.number)
      .sort((a, b) => a - b);
    const list = [...fromBuckets, ...fallback];
    if (!list.length) continue;
    segments.push({
      domain,
      domainName: canonicalDomainName(domain),
      domainWeight: OFFICIAL_WEIGHTS[domain],
      exercises: list,
      notes: [],
    });
  }
  return segments;
}

function buildCustomPath(
  plan: StrategyPlan,
  exercises: Exercise[],
  profile: LearnerProfile,
  domainOf: Map<number, DomainId>,
  seedReasons: string[],
): LearningPath {
  const scores = profile.domainScores ?? {};
  const weightOf = (domain: DomainId) => OFFICIAL_WEIGHTS[domain];

  const segments = prioritySegments(plan, exercises, profile, domainOf);

  const reasons = [
    ...seedReasons,
    'No pre-built path matches this profile, so the plan is ordered by priority = (10 − score) × domain weight.',
  ];
  if (scores.storage !== undefined) {
    reasons.push(`Storage ${scores.storage}/10 (weight 10%) → priority ${Math.round(priority('storage', scores))}.`);
  }
  if (scores.troubleshooting !== undefined) {
    reasons.push(
      `Troubleshooting ${scores.troubleshooting}/10 (weight 30%) → priority ${Math.round(priority('troubleshooting', scores))}.`,
    );
  }

  return {
    pathId: 'custom',
    pathTitle: 'Priority-driven plan',
    custom: true,
    reasons,
    focusDomains: segments.map((s) => s.domain),
    segments,
    transitions: transitionsBetween(segments),
    readiness: computeReadiness(scores, weightOf),
  };
}

function transitionsBetween(segments: PathSegment[]): PathTransition[] {
  const transitions: PathTransition[] = [];
  for (let i = 0; i < segments.length - 1; i++) {
    const from = segments[i]!;
    const to = segments[i + 1]!;
    transitions.push({
      from: from.domain,
      fromName: from.domainName,
      to: to.domain,
      toName: to.domainName,
      reason:
        `Finish ${from.exercises.join(', ')} (${from.domainName}), ` +
        `then move to ${to.domainName} — it carries ${Math.round(to.domainWeight * 100)}% of the exam.`,
    });
  }
  return transitions;
}
