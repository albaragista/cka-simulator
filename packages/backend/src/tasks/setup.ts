/**
 * Task setup: seed a lab into a freshly created cluster by running its `## Setup`
 * commands under the exam bootstrap.
 *
 * Most labs in the content repository ship no setup commands (the importer
 * reports this), so an empty report is normal and means "nothing to seed".
 */

import type { ClusterClient, CommandResult } from '../grader/types.ts';

/** The parts of an exercise task setup reads. `Exercise` is assignable to this. */
export interface SettableExercise {
  number: number;
  setupBlocks: { lang: string; content: string }[];
}

export interface SetupStepResult {
  /** First line of the block that was run. */
  command: string;
  ok: boolean;
  result: CommandResult;
}

export interface SetupReport {
  exerciseNumber: number;
  ok: boolean;
  steps: SetupStepResult[];
}

const SHELL_LANGS = /^(bash|sh|shell|console|)\s*$/i;

function firstLine(text: string): string {
  return text.split('\n').find((line) => line.trim())?.trim() ?? text.trim();
}

export interface SetupOptions {
  timeoutMs?: number;
}

/**
 * Run every shell setup block for the exercise. Blocks are run in order; a
 * failing block is recorded but does not stop the rest, so the learner sees the
 * full picture of what seeded and what did not.
 */
export async function setupExercise(
  exercise: SettableExercise,
  client: ClusterClient,
  options: SetupOptions = {},
): Promise<SetupReport> {
  const steps: SetupStepResult[] = [];

  for (const block of exercise.setupBlocks) {
    if (!SHELL_LANGS.test(block.lang)) continue;
    const content = block.content.trim();
    if (!content) continue;
    const result = await client.shell(content, options.timeoutMs ? { timeoutMs: options.timeoutMs } : undefined);
    steps.push({ command: firstLine(content), ok: result.code === 0, result });
  }

  return { exerciseNumber: exercise.number, ok: steps.every((step) => step.ok), steps };
}
