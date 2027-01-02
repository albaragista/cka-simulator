/**
 * Runtime access to the JSON the content importer produces.
 *
 * The backend never re-parses the Markdown at request time; it reads the
 * pre-generated `content/*.json` bundle and indexes it. Re-run `npm run import`
 * to refresh that bundle from the content submodule.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseStrategy, type Exercise, type MockExam, type StrategyPlan } from '@cka/content';

const HERE = dirname(fileURLToPath(import.meta.url));

/** Repository root: `<repo>/packages/backend/src` → `<repo>`. */
export const REPO_ROOT = resolve(HERE, '../../..');

export function defaultContentDir(): string {
  return process.env.CKA_CONTENT_DIR ?? join(REPO_ROOT, 'content');
}

export interface ContentBundle {
  dir: string;
  exercises: Exercise[];
  byNumber: Map<number, Exercise>;
  /** Legacy exercise numbers accepted at API boundaries but absent from the catalog. */
  aliases: ReadonlyMap<number, number>;
  mockExams: MockExam[];
  mockById: Map<string, MockExam>;
  /** Parsed EXAM_STRATEGY.md: 5 pre-built paths, priority buckets, readiness. */
  strategyPlan: StrategyPlan;
}

/**
 * The upstream catalog briefly shipped CRI-dockerd twice (Exercises 18 and 26).
 * Exercise 18 is the established learner-facing identity; 26 remains a
 * compatibility alias so old links, sessions, and imported progress keep
 * resolving to the same lab without creating a second catalog item.
 */
export const CONTENT_EXERCISE_ALIASES: ReadonlyMap<number, number> = new Map([[26, 18]]);

export function resolveExerciseNumber(number: number, aliases: ReadonlyMap<number, number> = CONTENT_EXERCISE_ALIASES): number {
  return aliases.get(number) ?? number;
}

function canonicalizeStrategyPlan(plan: StrategyPlan, aliases: ReadonlyMap<number, number>): StrategyPlan {
  return {
    ...plan,
    paths: plan.paths.map((path) => ({
      ...path,
      steps: path.steps.map((step) => ({ ...step, exercises: step.exercises.map((n) => resolveExerciseNumber(n, aliases)) })),
    })),
    priorityBuckets: plan.priorityBuckets.map((bucket) => ({
      ...bucket,
      entries: bucket.entries.map((entry) => ({
        ...entry,
        exercise: resolveExerciseNumber(entry.exercise, aliases),
        nextExercises: entry.nextExercises.map((n) => resolveExerciseNumber(n, aliases)),
      })),
    })),
    quickLookup: plan.quickLookup.map((entry) => ({
      ...entry,
      primary: resolveExerciseNumber(entry.primary, aliases),
      secondary: entry.secondary.map((n) => resolveExerciseNumber(n, aliases)),
      tertiary: entry.tertiary.map((n) => resolveExerciseNumber(n, aliases)),
    })),
  };
}

/**
 * Static-pod exercises edit the kubelet node filesystem. The learner terminal
 * is deliberately a separate read-only container, so those commands must run
 * through the broker's node shell rather than in the workstation shell.
 * Normalize the legacy bundled exercise here because the content submodule is
 * not present in every native checkout used to run the app.
 */
const NODE_FILESYSTEM_LABS = new Set([10, 11, 12, 29]);

/**
 * The workstation is intentionally read-only and the broker forwards node
 * filesystem paths.  Older bundled exercises still teach `sudo`, which is not
 * installed in kindest/node and causes a valid workflow to fail before the
 * broker can forward it.  Normalize every learner-facing text surface (tasks,
 * hints and solutions), not only the Lab 10 solution/cleanup blocks.
 */
function stripSudoDeep(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(/\bsudo\s+/g, '');
  if (Array.isArray(value)) return value.map(stripSudoDeep);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, stripSudoDeep(child)]));
  }
  return value;
}

function normalizeNodeFilesystemExercise(exercise: Exercise): Exercise {
  // Preserve Lab 10's reviewed node-shell choreography while fixing the
  // learner-facing sudo command in the later node-filesystem labs.
  if (exercise.number === 10) {
    const solutionBlocks = exercise.solution.blocks.map((block) => {
      if (!block.content.includes('/etc/kubernetes/manifests') || block.content.includes('ssh control-plane')) return block;
      return { ...block, content: `ssh control-plane\n${block.content}\nexit` };
    });
    const cleanupBlocks = exercise.cleanupBlocks.map((block) => {
      if (!block.content.includes('/etc/kubernetes/manifests') || block.content.includes('ssh control-plane')) return block;
      return { ...block, content: `ssh control-plane "${block.content.replace(/\n/g, ' && ')}"` };
    });
    exercise = { ...exercise, solution: { ...exercise.solution, blocks: solutionBlocks }, cleanupBlocks };
  }
  if (!NODE_FILESYSTEM_LABS.has(exercise.number)) return exercise;
  return stripSudoDeep(exercise) as Exercise;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

/**
 * Load the exercise + mock exam bundle and index it. Throws a readable error
 * when the bundle is missing, which is the common "forgot to run the importer"
 * failure.
 */
export function loadContent(dir: string = defaultContentDir()): ContentBundle {
  const exercisesPath = join(dir, 'exercises.json');
  if (!existsSync(exercisesPath)) {
    throw new Error(
      `Content bundle not found at ${exercisesPath}.\n` +
        'Run `npm run import` to generate content/*.json from the content submodule, ' +
        'or point CKA_CONTENT_DIR at an existing bundle.',
    );
  }

  const aliases = CONTENT_EXERCISE_ALIASES;
  const exercises = readJson<Exercise[]>(exercisesPath)
    .filter((exercise) => resolveExerciseNumber(exercise.number, aliases) === exercise.number)
    .map(normalizeNodeFilesystemExercise);
  const byNumber = new Map<number, Exercise>();
  for (const exercise of exercises) byNumber.set(exercise.number, exercise);

  const mockExamsPath = join(dir, 'mock-exams.json');
  const mockExams = existsSync(mockExamsPath) ? readJson<MockExam[]>(mockExamsPath) : [];
  const mockById = new Map<string, MockExam>();
  for (const exam of mockExams) mockById.set(exam.id, exam);

  // The parsed strategy plan ships inside `meta.json` (written by the importer).
  // Fall back to parsing EXAM_STRATEGY.md directly for an older bundle.
  const metaPath = join(dir, 'meta.json');
  let strategyPlan: StrategyPlan | undefined = existsSync(metaPath)
    ? readJson<{ strategyPlan?: StrategyPlan }>(metaPath).strategyPlan
    : undefined;
  if (!strategyPlan) {
    const strategyMd = join(dir, 'EXAM_STRATEGY.md');
    strategyPlan = existsSync(strategyMd) ? parseStrategy(readFileSync(strategyMd, 'utf8')) : {
      sourcePath: 'EXAM_STRATEGY.md',
      formula: '',
      paths: [],
      priorityBuckets: [],
      quickLookup: [],
      readiness: { ready: [], borderline: [], notReady: [] },
    };
  }

  return { dir, exercises, byNumber, aliases, mockExams, mockById, strategyPlan: canonicalizeStrategyPlan(strategyPlan, aliases) };
}
