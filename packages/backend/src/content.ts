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
  mockExams: MockExam[];
  mockById: Map<string, MockExam>;
  /** Parsed EXAM_STRATEGY.md: 5 pre-built paths, priority buckets, readiness. */
  strategyPlan: StrategyPlan;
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

  const exercises = readJson<Exercise[]>(exercisesPath);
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

  return { dir, exercises, byNumber, mockExams, mockById, strategyPlan };
}
