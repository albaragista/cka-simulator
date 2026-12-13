/**
 * The exercise practice path, built from the content bundle the API already
 * serves. The path only shows labs that run on a stock kind cluster — a lab
 * that cannot be reproduced would read as a broken study ladder.
 *
 * Hints follow the authored 1..n ladder: rung `n` is the full solution, so the
 * last rung is labelled as such instead of as "hint n".
 */

import type { ExerciseSummary } from './types.ts';

/** Run book for one exercise: what to do, then progressively what to run. */
export interface ExerciseDetail {
  exercise: ExerciseSummary;
  position: number;
  total: number;
  /** Authored hints, nudges first and the full solution last. */
  hints: ExerciseSummary['hints'];
}

export function runnableExercises(exercises: ExerciseSummary[]): ExerciseSummary[] {
  return exercises.filter((exercise) => exercise.runnable !== 'not-on-kind');
}

export function exerciseDetail(exercises: ExerciseSummary[], number: number): ExerciseDetail | null {
  const path = runnableExercises(exercises);
  const position = path.findIndex((exercise) => exercise.number === number);
  if (position < 0) return null;
  const exercise = path[position]!;
  return {
    exercise,
    position: position + 1,
    total: path.length,
    hints: [...exercise.hints].sort((a, b) => a.level - b.level),
  };
}

export function hintLabel(hint: { level: number }, index: number, count: number): string {
  return index === count - 1 && hint.level > 1 ? 'Full solution' : `Hint ${hint.level}`;
}

/** `kubectl apply` targets found in the exercise's setup, ready to re-run. */
export function setupCommands(exercise: ExerciseSummary): string[] {
  return exercise.setupBlocks
    .filter((block) => block.lang === 'bash' && block.content.trim().length > 0)
    .map((block) => block.content.trim());
}

/** One resource a lab's solution touches, e.g. `apps/v1 Deployment payments`. */
export interface ManifestResource {
  kind: string;
  name: string;
}

/**
 * Manifest overview: the Kubernetes resources a lab's solution manipulates,
 * parsed from the solution's YAML blocks. This shows the *shape* of the answer
 * (which kinds/names) without dumping the full solution text — the reveal-with-
 * warning flow remains the only path to the raw YAML.
 *
 * Falls back to the authored `resources` list when the solution has no YAML to
 * parse, so the overview is never empty for a lab that declares resources.
 */
export function manifestOverview(exercise: ExerciseSummary): ManifestResource[] {
  const seen = new Map<string, ManifestResource>();
  for (const block of exercise.solution.blocks) {
    if (block.lang !== 'yaml') continue;
    for (const resource of parseYamlResources(block.content)) {
      const key = `${resource.kind}:${resource.name}`;
      if (!seen.has(key)) seen.set(key, resource);
    }
  }
  if (seen.size > 0) return [...seen.values()];

  // No parseable YAML — derive a coarse summary from the authored resource list
  // (entries like "deployment/my-app" or "configmap"). Keep it name-level only.
  for (const entry of exercise.resources) {
    const kind = entry.split('/')[0] ?? entry;
    const name = entry.includes('/') ? (entry.split('/')[1] ?? '') : '';
    const key = `${kind}:${name}`;
    if (!seen.has(key)) seen.set(key, { kind: capitalizeKind(kind), name });
  }
  return [...seen.values()];
}

/**
 * Best-effort parse of `kind`/`name` from a multi-document YAML string. Only
 * reads the top-level scalars of each document, so nested `name:` fields (e.g.
 * inside containers) are ignored by tracking indentation.
 */
function parseYamlResources(yaml: string): ManifestResource[] {
  const resources: ManifestResource[] = [];
  const lines = yaml.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const kindMatch = /^(\s*)kind:\s*(\S+)/.exec(lines[i]!);
    if (!kindMatch) continue;
    const indent = kindMatch[1]!.length;
    let name = '';
    // The document `metadata.name` is the first `name:` nested exactly one level.
    for (let j = i + 1; j < lines.length; j++) {
      const nameMatch = /^(\s*)name:\s*(\S+)/.exec(lines[j]!);
      if (!nameMatch) continue;
      const nameIndent = nameMatch[1]!.length;
      if (nameIndent <= indent) break; // left the document
      if (name === '' && nameIndent > indent) {
        name = nameMatch[2]!;
        break;
      }
    }
    resources.push({ kind: kindMatch[2]!, name });
  }
  return resources;
}

/** `deployment` -> `Deployment`. */
function capitalizeKind(kind: string): string {
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}

/** Disclosure phase for revealing authored YAML in a lab's Resource spec. */
export type YamlPeekState = 'collapsed' | 'warning' | 'revealed';

/** Exact authored YAML blocks for a lab (never synthesized from prose). */
export function labYamlBlocks(exercise: ExerciseSummary): { lang: string; content: string }[] {
  return exercise.solution.blocks.filter((block) => block.lang === 'yaml' && block.content.trim().length > 0);
}

/** Whether the lab ships any authored YAML blocks to disclose. */
export function hasLabYaml(exercise: ExerciseSummary): boolean {
  return labYamlBlocks(exercise).length > 0;
}

/**
 * Two-step gate before revealing authored solution YAML:
 * collapsed -> warning -> revealed -> collapsed.
 */
export function nextYamlPeekState(
  state: YamlPeekState,
  action: 'toggle' | 'confirm' | 'cancel',
): YamlPeekState {
  if (action === 'cancel') return 'collapsed';
  if (action === 'confirm') return state === 'warning' ? 'revealed' : state;
  if (state === 'collapsed') return 'warning';
  return 'collapsed';
}
