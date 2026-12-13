/**
 * Tests for the exam-strategy learning paths: parsing EXAM_STRATEGY.md and
 * picking the best-fit path for a learner profile.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { exercisesIn, parseStrategy, selectStudyPath } from '../src/strategy.ts';
import { parseRepository } from '../src/index.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const CONTENT_ROOT = join(REPO_ROOT, 'vendor/CKA-Certified-Kubernetes-Administrator');
const hasContent = existsSync(join(CONTENT_ROOT, 'DOMAINS.md'));

const FIXTURE = [
  '# Exam Strategy',
  '',
  '## Step 3: Calculate Your Priority Score',
  '',
  '**Formula:**',
  '```',
  'Priority = (10 - your_score) × domain_weight',
  '```',
  '',
  '## Step 5: Your Exercises by Priority',
  '',
  '### Score 1-2 (CRITICAL — Study First)',
  '',
  '| Exercise | Domain | Time | Next Steps |',
  '|----------|--------|------|-----------|',
  '| 12 | Storage | 90 min | PVC flowchart, then Exercise 25 |',
  '| 04 | RBAC | 75 min | Subresources gotcha, then Exercise 10 |',
  '',
  '### Score 9-10 (NONE — Test Day Confidence)',
  '',
  'No study needed. You are ready.',
  '',
  '## Pre-Built Study Paths',
  '',
  '### Path 1: Complete Beginner (Average Score <4)',
  '**Timeline: 45-50 hours over 5 weeks**',
  '',
  '**Week 1: Foundations**',
  '- Exercises 01, 02, 03 (Pod basics)',
  '- Read: DOMAINS.md',
  '',
  '**Week 2: Storage**',
  '- Exercise 12 (90 min)',
  '',
  '### Path 4: One Week Left (Cram Mode)',
  '**Timeline: 20-25 hours intensive**',
  '',
  '1. **Day 1:** Take Mock Exam 1, score',
  '2. **Days 2-4:** Fix the biggest gaps',
  '   - 60 min per gap',
  '',
  '## Quick Lookup: Find Your Exercise',
  '',
  '| Topic | Primary Exercise | Secondary | Tertiary | Reference |',
  '|-------|------------------|-----------|----------|-----------|',
  '| Pod Basics | 01 | 02 | 17 | |',
  '| Storage PV/PVC | 12 | 25 | 03 | DIAGNOSTICS.md |',
  '',
  '## Validation: Am I Ready for the Exam?',
  '',
  '**READY (80%+ pass likely):**',
  '- All domains ≥7/10',
  '',
  '**BORDERLINE:**',
  '- Average 5-7/10',
  '',
  '**NOT READY (<50% pass):**',
  '- Average <5/10',
].join('\n');

test('strategy: reads the priority formula', () => {
  const plan = parseStrategy(FIXTURE);
  assert.equal(plan.formula, 'Priority = (10 - your_score) × domain_weight');
});

test('strategy: parses pre-built paths, steps and timelines', () => {
  const plan = parseStrategy(FIXTURE);
  assert.equal(plan.paths.length, 2);

  const path1 = plan.paths[0]!;
  assert.equal(path1.id, 'path-1');
  assert.equal(path1.title, 'Complete Beginner');
  assert.equal(path1.condition, 'Average Score <4');
  assert.equal(path1.timeline, '45-50 hours over 5 weeks');
  assert.deepEqual(
    path1.steps.map((s) => s.label),
    ['Week 1: Foundations', 'Week 2: Storage'],
  );
  assert.deepEqual(path1.steps[0]!.exercises, [1, 2, 3]);
  assert.deepEqual(path1.steps[1]!.exercises, [12]);

  const path4 = plan.paths[1]!;
  assert.equal(path4.id, 'path-4');
  assert.equal(path4.steps[0]!.label, 'Day 1');
  assert.deepEqual(path4.steps[0]!.notes, ['Take Mock Exam 1, score']);
  assert.equal(path4.steps[1]!.label, 'Days 2-4');
  assert.ok(path4.steps[1]!.notes.includes('60 min per gap'), 'nested list items become notes');
});

test('strategy: parses priority buckets and the quick lookup table', () => {
  const plan = parseStrategy(FIXTURE);
  assert.equal(plan.priorityBuckets.length, 2);

  const critical = plan.priorityBuckets[0]!;
  assert.equal(critical.id, '1-2');
  assert.equal(critical.label, 'CRITICAL — Study First');
  assert.equal(critical.entries.length, 2);
  assert.equal(critical.entries[0]!.exercise, 12);
  assert.equal(critical.entries[0]!.minutes, 90);
  assert.deepEqual(critical.entries[0]!.nextExercises, [25]);

  assert.equal(plan.priorityBuckets[1]!.entries.length, 0, 'score 9-10 has no table');

  assert.equal(plan.quickLookup.length, 2);
  assert.deepEqual(plan.quickLookup[0], {
    topic: 'Pod Basics',
    primary: 1,
    secondary: [2],
    tertiary: [17],
    reference: undefined,
  });
  assert.equal(plan.quickLookup[1]!.reference, 'DIAGNOSTICS.md');
});

test('strategy: parses readiness guidance', () => {
  const plan = parseStrategy(FIXTURE);
  assert.equal(plan.readiness.ready.length, 1);
  assert.equal(plan.readiness.borderline.length, 1);
  assert.equal(plan.readiness.notReady.length, 1);
  assert.match(plan.readiness.notReady[0]!, /Average <5\/10/);
});

test('strategy: exercisesIn finds single, listed and chained references', () => {
  assert.deepEqual(exercisesIn('Exercise 12 (90 min)'), [12]);
  assert.deepEqual(exercisesIn('Exercises 01, 02, 03 (Pod basics)'), [1, 2, 3]);
  assert.deepEqual(exercisesIn('Exercise 12 + 25 practice'), [12, 25]);
  assert.deepEqual(exercisesIn('then Exercise 25'), [25]);
  assert.deepEqual(exercisesIn('no references here'), []);
});

// ---------------------------------------------------------------------------
// Best-fit selection
// ---------------------------------------------------------------------------

function realExercises() {
  return parseRepository(CONTENT_ROOT).exercises;
}

test('select: a learner with no scores starts on the beginner path', { skip: !hasContent }, () => {
  const plan = parseStrategy(readFileSync(join(CONTENT_ROOT, 'EXAM_STRATEGY.md'), 'utf8'));
  const learning = selectStudyPath(plan, realExercises(), {});

  assert.equal(learning.pathId, 'path-1');
  assert.equal(learning.custom, false);
  assert.equal(learning.readiness, 'unknown');
  assert.ok(learning.segments.length >= 3, 'beginner path spans several domains');
  assert.equal(learning.transitions.length, learning.segments.length - 1);
});

test('select: hours remaining override the score-based choice', { skip: !hasContent }, () => {
  const plan = parseStrategy(readFileSync(join(CONTENT_ROOT, 'EXAM_STRATEGY.md'), 'utf8'));
  const exercises = realExercises();

  const final = selectStudyPath(plan, exercises, { hoursRemaining: 48 });
  assert.equal(final.pathId, 'path-5');
  // Path 5 names whole domains, so concrete exercises are derived from priorities.
  assert.ok(final.segments.length > 0, 'time-boxed path still yields domain segments');
  assert.ok(final.segments.length <= 2, 'final-72-hours limits to the weakest domains');
  assert.equal(final.transitions.length, final.segments.length - 1);

  const week = selectStudyPath(plan, exercises, { hoursRemaining: 120 });
  assert.equal(week.pathId, 'path-4');
  assert.ok(week.segments.length > 0 && week.segments.length <= 3);
});

test('select: storage-only weakness picks the storage path', { skip: !hasContent }, () => {
  const plan = parseStrategy(readFileSync(join(CONTENT_ROOT, 'EXAM_STRATEGY.md'), 'utf8'));
  const learning = selectStudyPath(plan, realExercises(), {
    domainScores: { storage: 3, troubleshooting: 7, 'workloads-scheduling': 7, 'cluster-architecture': 7, 'services-networking': 7 },
  });
  assert.equal(learning.pathId, 'path-2');
});

test('select: RBAC-only weakness picks the RBAC path', { skip: !hasContent }, () => {
  const plan = parseStrategy(readFileSync(join(CONTENT_ROOT, 'EXAM_STRATEGY.md'), 'utf8'));
  const learning = selectStudyPath(plan, realExercises(), {
    domainScores: { storage: 7, troubleshooting: 7, 'workloads-scheduling': 7, 'cluster-architecture': 3, 'services-networking': 7 },
  });
  assert.equal(learning.pathId, 'path-3');
});

test('select: a mixed profile gets a priority-driven plan across domains', { skip: !hasContent }, () => {
  const plan = parseStrategy(readFileSync(join(CONTENT_ROOT, 'EXAM_STRATEGY.md'), 'utf8'));
  // Sarah's profile from EXAM_STRATEGY.md: Storage 3, RBAC 5, Troubles. 6, rest good.
  const learning = selectStudyPath(plan, realExercises(), {
    domainScores: { storage: 3, troubleshooting: 6, 'workloads-scheduling': 7, 'cluster-architecture': 5, 'services-networking': 8 },
  });

  assert.equal(learning.custom, true);
  assert.equal(learning.readiness, 'borderline');
  assert.equal(learning.segments[0]!.domain, 'cluster-architecture', 'highest priority (5/10 × 25%) leads');
  assert.ok(
    learning.segments.every((s) => s.exercises.length > 0),
    'every domain segment carries at least one module',
  );
  assert.equal(learning.transitions.length, learning.segments.length - 1);
  assert.match(learning.transitions[0]!.reason, /→|to/);
});

test('select: strong everywhere is reported ready', { skip: !hasContent }, () => {
  const plan = parseStrategy(readFileSync(join(CONTENT_ROOT, 'EXAM_STRATEGY.md'), 'utf8'));
  const learning = selectStudyPath(plan, realExercises(), {
    domainScores: { storage: 8, troubleshooting: 8, 'workloads-scheduling': 8, 'cluster-architecture': 8, 'services-networking': 8 },
  });
  assert.equal(learning.readiness, 'ready');
});

// ---------------------------------------------------------------------------
// Against the real content submodule
// ---------------------------------------------------------------------------

test('real content: EXAM_STRATEGY.md parses into its paths and tables', { skip: !hasContent }, () => {
  const plan = parseStrategy(readFileSync(join(CONTENT_ROOT, 'EXAM_STRATEGY.md'), 'utf8'));

  assert.equal(plan.paths.length, 5, 'five pre-built study paths');
  assert.deepEqual(
    plan.paths.map((p) => p.number),
    [1, 2, 3, 4, 5],
  );
  assert.equal(plan.priorityBuckets.length, 5, 'score buckets 1-2 … 9-10');
  assert.ok(plan.quickLookup.length >= 25, `expected the topic lookup table, got ${plan.quickLookup.length}`);
  assert.match(plan.formula, /Priority = \(10 - your_score\)/);

  const beginner = plan.paths[0]!;
  assert.equal(beginner.title, 'Complete Beginner');
  const allBeginnerExercises = beginner.steps.flatMap((s) => s.exercises);
  for (const n of [1, 2, 3, 12, 25, 4, 10, 11, 5, 17, 16]) {
    assert.ok(allBeginnerExercises.includes(n), `beginner path should cover exercise ${n}`);
  }
});
