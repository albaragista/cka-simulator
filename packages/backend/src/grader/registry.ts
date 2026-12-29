/**
 * Check-set resolution.
 *
 * `checkSetFor(exercise)` returns the hand-written check set when one exists
 * and otherwise derives a best-effort set from the lab's `## Verify` commands.
 * The derived set is deliberately conservative: it only keeps simple, single,
 * non-destructive kubectl invocations whose success can be asserted directly.
 * Anything with pipes, redirections, variables or shell control flow is skipped
 * because it cannot be judged without the learner's own context.
 */

import { AUTHORED_CHECK_SETS } from './checks.ts';
import type { Check, CheckSet, TaskCheck } from './types.ts';

/**
 * The parts of an exercise the deriver actually reads. `Exercise` is assignable
 * to this, and tests can pass a minimal object without building a whole lab.
 */
export interface DerivableExercise {
  number: number;
  verifyBlocks: { lang: string; content: string }[];
}

const AUTHORED_BY_NUMBER = new Map<number, CheckSet>(
  AUTHORED_CHECK_SETS.map((set) => [set.exerciseNumber, set]),
);

/** One `## Verify` line that can be asserted as-is: it starts with a kubectl
 * alias/command and contains no shell operators, substitutions or control
 * flow that would make its exit status meaningless out of context. */
const VERIFY_COMMAND = /^(kubectl|k|kg|kn|kgp|kgs|kgn|kd|kaf|kdel)\b/;
const UNSAFE = /[|&;<>()`$]|\b(if|then|else|for|while|do|done|echo|exit)\b/;

/** How many derived checks a single lab may contribute. */
const MAX_DERIVED = 8;

/** A custom-columns pod listing must contain a data row, not just its header. */
function expectationFor(command: string): Check['expect'] {
  if (/^(?:kubectl|k)\s+get\s+pods\b[^\n]*\s-l\s+[^\n]*\s-o\s+custom-columns=/i.test(command)) {
    return {
      kind: 'matches',
      pattern: '^(?!NAME\\s+UID\\s+NODE\\s*$)\\S+\\s+\\S+\\s+\\S+\\s*$|\\n(?!NAME\\s+UID\\s+NODE\\s*$)\\S+\\s+\\S+\\s+\\S+\\s*(?:\\n|$)',
      flags: 'm',
    };
  }
  return { kind: 'exit-zero' };
}

function candidateCommands(exercise: DerivableExercise): string[] {
  const seen = new Set<string>();
  const commands: string[] = [];
  for (const block of exercise.verifyBlocks) {
    if (!/^(bash|sh|shell|console|)\s*$/i.test(block.lang)) continue;
    for (const raw of block.content.split('\n')) {
      const line = raw.trim().replace(/^[-*]\s+/, '');
      if (!line || line.startsWith('#')) continue;
      if (!VERIFY_COMMAND.test(line)) continue;
      if (UNSAFE.test(line)) continue;
      if (seen.has(line)) continue;
      seen.add(line);
      commands.push(line);
    }
  }
  return commands;
}

function isActionableCheck(check: Check): boolean {
  return Boolean(check.title.trim() && (check.script?.trim() || check.args.length > 0));
}

const EVIDENCE_ONLY = /\bevidence[- ]only\b|\bnon[- ]scoring\b/i;
const CONDITION = /\b(?:should|must|expected(?:\s+to)?|requires?)\b\s*(.*)$/i;

/** Convert a Verify comment such as `# Should show "Bound"` into a check expectation. */
function conditionExpectation(condition: string): Check['expect'] | null {
  const text = condition.replace(/^[:=-]\s*/, '').trim();
  if (!text) return null;
  const quoted = text.match(/["“”']([^"“”']+)["“”']/)?.[1];
  const value = quoted ?? text.replace(/^(?:show|output|contain(?:s)?|return|be|is)\s+/i, '').trim();
  if (!value || /^(?:successfully|correctly|as expected)$/i.test(value)) return null;
  return { kind: 'contains', value };
}

interface ParsedVerifyCheck { command: string; expect: Check['expect']; title?: string }

/** Parse command + adjacent validation comments while retaining evidence-only intent. */
export function parseVerifyChecks(exercise: DerivableExercise): ParsedVerifyCheck[] {
  const parsed: ParsedVerifyCheck[] = [];
  const seen = new Set<string>();
  for (const block of exercise.verifyBlocks) {
    if (!/^(bash|sh|shell|console|)\s*$/i.test(block.lang) || EVIDENCE_ONLY.test(block.content)) continue;
    let pending: { condition: string; title: string } | null = null;
    for (const raw of block.content.split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      const comment = line.match(/^#\s*(.*)$/)?.[1]?.trim();
      if (comment) {
        const match = comment.match(CONDITION);
        if (match) pending = { condition: match[1] ?? '', title: comment };
        else if (/\bevidence[- ]only\b|\bnon[- ]scoring\b/i.test(comment)) pending = null;
        continue;
      }
      const command = line.replace(/\s+#\s*(?:should|must|expected)\b.*$/i, '').trim();
      if (!VERIFY_COMMAND.test(command) || UNSAFE.test(command)) { pending = null; continue; }
      const inline = line.match(/\s+#\s*(?:should|must|expected)\b\s*(.*)$/i);
      const expectation = conditionExpectation(inline?.[1] ?? pending?.condition ?? '');
      if (seen.has(command)) { pending = null; continue; }
      seen.add(command);
      if (expectation) parsed.push({ command, expect: expectation, title: pending?.title ?? inline?.[1] });
      else parsed.push({ command, expect: expectationFor(command) });
      pending = null;
    }
  }
  return parsed;
}

/**
 * Best-effort checks derived from a lab's `## Verify` section. Each surviving
 * command becomes a script check that must exit zero. These are weaker than
 * authored checks — they confirm the verify command runs, not that the learner
 * produced the required state — so the set is marked `derived`.
 */
export function deriveChecks(exercise: DerivableExercise): CheckSet {
  const parsed = parseVerifyChecks(exercise).slice(0, MAX_DERIVED);
  // Keep legacy simple-command fallback semantics, but make authored
  // command+condition pairs actionable by default.
  const explicitlyEvidenceOnly = exercise.verifyBlocks.some((block) => EVIDENCE_ONLY.test(block.content));
  const commands = parsed.length || explicitlyEvidenceOnly ? parsed : candidateCommands(exercise).slice(0, MAX_DERIVED).map((command) => ({ command, expect: expectationFor(command) }));
  const checks: Check[] = commands.map(({ command, expect }, index) => ({
    id: `${String(exercise.number).padStart(2, '0')}-derived-${index + 1}`,
    title: `Verify step ${index + 1}: ${command}`,
    args: [],
    script: command,
    expect,
    hint: 'Derived from the lab\u2019s "## Verify" section; run it by hand if it fails.',
  }));
  return { exerciseNumber: exercise.number, source: 'derived', checks };
}

/** The applicable check set for an exercise: authored when reviewed, else derived. */
export function checkSetFor(exercise: DerivableExercise): CheckSet {
  const set = AUTHORED_BY_NUMBER.get(exercise.number) ?? deriveChecks(exercise);
  return { ...set, checks: set.checks.filter(isActionableCheck) };
}

/** The authored set for a lab, or `undefined` when grading falls back to derivation. */
export function authoredCheckSet(exerciseNumber: number): CheckSet | undefined {
  const set = AUTHORED_BY_NUMBER.get(exerciseNumber);
  return set ? { ...set, checks: set.checks.filter(isActionableCheck) } : undefined;
}

/** One checklist row per check in the lab's check set, preserving order and title. */
export function labTaskChecks(exercise: DerivableExercise): TaskCheck[] {
  return checkSetFor(exercise).checks.map((check) => ({ title: check.title, check }));
}
