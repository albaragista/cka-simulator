/**
 * Helpers for rendering and tracking a laid-out study path. Pure functions over
 * the JSON the backend returns (the engine itself runs server-side) so the UI
 * just formats + tracks.
 */

import type { DomainId, PathProgressWire, PathSegmentWire, StudyPathSummary, StudyPathView } from './types.ts';

/** Ordered, de-duplicated lab numbers across a path's segments (first-seen). */
export function pathExerciseList(path: StudyPathView): number[] {
  const out: number[] = [];
  for (const segment of path.segments) {
    for (const n of segment.exercises) if (!out.includes(n)) out.push(n);
  }
  return out;
}

/** Non-empty segments of a laid-out path (time-boxed paths may yield none). */
export function pathSegments(path: StudyPathView): PathSegmentWire[] {
  return path.segments.filter((s) => s.exercises.length > 0);
}

/** Whether one lab is checked off on the active path. */
export function isDone(progress: PathProgressWire, exerciseNumber: number): boolean {
  return progress.done.includes(exerciseNumber);
}

/** Aggregate checklist progress over a laid-out path. */
export function pathProgress(
  path: StudyPathView,
  progress: PathProgressWire,
): { total: number; done: number; remaining: number; percent: number } {
  const labs = pathExerciseList(path);
  const total = labs.length;
  const done = labs.filter((n) => progress.done.includes(n)).length;
  const percent = total === 0 ? 0 : Math.round((done / total) * 100);
  return { total, done, remaining: total - done, percent };
}

/** Completion earned from unique required exercises that have passed at least once. */
export function passedPathProgress(
  path: StudyPathView,
  passedExercises: ReadonlySet<number>,
): { total: number; done: number; remaining: number; percent: number } {
  const labs = pathExerciseList(path);
  const done = labs.filter((number) => passedExercises.has(number)).length;
  const total = labs.length;
  return { total, done, remaining: total - done, percent: total === 0 ? 0 : Math.round((done / total) * 100) };
}

/**
 * Format a minute total for a path card header: `2h 30m`, `45m`, or `—` when
 * the path ships no timed labs.
 */
export function formatPathMinutes(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return '—';
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hours === 0) return `${mins}m`;
  return mins === 0 ? `${hours}h` : `${hours}h ${mins}m`;
}

/** A short readiness label + tailwind text color for a laid-out path. */
export function readinessLabel(readiness: StudyPathView['readiness']): {
  label: string;
  className: string;
} {
  switch (readiness) {
    case 'ready':
      return { label: 'Ready', className: 'text-green-400' };
    case 'borderline':
      return { label: 'Borderline', className: 'text-amber-400' };
    case 'not-ready':
      return { label: 'Not ready', className: 'text-red-400' };
    default:
      return { label: 'Assess to gauge', className: 'text-slate-400' };
  }
}

/** Whether the learner is currently on this path (drives the Resume affordance). */
export function isActivePath(progress: PathProgressWire, pathId: string): boolean {
  return progress.pathId === pathId;
}

/**
 * Normalized integer percentage weight per unique lab in `path`, summing to
 * exactly 100% when the path has labs (rounding remainder assigned to the last
 * lab). Derived strictly from `segment.domainWeight` across each segment's labs.
 */
export function computeLabWeights(path: StudyPathView): Map<number, number> {
  const ordered = pathExerciseList(path);
  const out = new Map<number, number>();
  if (ordered.length === 0) return out;

  const rawByLab = new Map<number, number>();
  for (const segment of pathSegments(path)) {
    const share = segment.exercises.length > 0 ? segment.domainWeight / segment.exercises.length : 0;
    for (const ex of segment.exercises) {
      rawByLab.set(ex, (rawByLab.get(ex) ?? 0) + share);
    }
  }

  const totalRaw = ordered.reduce((sum, n) => sum + (rawByLab.get(n) ?? 0), 0);
  if (totalRaw <= 0) {
    const base = Math.floor(100 / ordered.length);
    let assigned = 0;
    ordered.forEach((n, idx) => {
      const val = idx === ordered.length - 1 ? 100 - assigned : base;
      out.set(n, val);
      assigned += val;
    });
    return out;
  }

  let running = 0;
  ordered.forEach((n, idx) => {
    if (idx === ordered.length - 1) {
      out.set(n, Math.max(0, 100 - running));
    } else {
      const pct = Math.round(((rawByLab.get(n) ?? 0) / totalRaw) * 100);
      out.set(n, pct);
      running += pct;
    }
  });
  return out;
}

export interface DomainNextStep {
  domain: DomainId;
  domainName: string;
  weightPercent: number;
  nextExercise: number | null;
  completedCount: number;
  totalCount: number;
}

/**
 * Per-domain summary in the path's priority order: official weight percentage,
 * next recommended (uncompleted) lab in that domain, and completion count.
 */
export function domainNextSteps(path: StudyPathView, progress: PathProgressWire): DomainNextStep[] {
  const byDomain = new Map<DomainId, { domainName: string; domainWeight: number; exercises: number[] }>();
  for (const seg of pathSegments(path)) {
    const existing = byDomain.get(seg.domain);
    if (!existing) {
      byDomain.set(seg.domain, {
        domainName: seg.domainName,
        domainWeight: seg.domainWeight,
        exercises: [...new Set(seg.exercises)],
      });
    } else {
      for (const ex of seg.exercises) {
        if (!existing.exercises.includes(ex)) existing.exercises.push(ex);
      }
    }
  }

  const doneSet = new Set(progress.done);
  return [...byDomain.entries()].map(([domain, info]) => ({
    domain,
    domainName: info.domainName,
    weightPercent: Math.round(info.domainWeight * 100),
    nextExercise: info.exercises.find((n) => !doneSet.has(n)) ?? null,
    completedCount: info.exercises.filter((n) => doneSet.has(n)).length,
    totalCount: info.exercises.length,
  }));
}

/** Re-exported so the UI can treat summaries + views uniformly where needed. */
export type { StudyPathSummary, StudyPathView };
