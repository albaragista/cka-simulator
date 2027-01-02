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
import type { Check, CheckSet, Expectation, TaskCheck } from './types.ts';

/**
 * The parts of an exercise the deriver actually reads. `Exercise` is assignable
 * to this, and tests can pass a minimal object without building a whole lab.
 */
export interface DerivableExercise {
  number: number;
  verifyBlocks: { lang: string; content: string }[];
  actionableChecks?: unknown[];
  commandValidations?: unknown[];
}

/** Lossless backend-to-frontend contract for a check row. */
export interface ActionableCheck {
  id: string;
  title: string;
  executionMode: 'argv' | 'script';
  argv?: string[];
  script?: string;
  expectationKind: Expectation['kind'];
  expectedValue?: string;
  /** Legacy authoring/API alias for the expectation value. Kept alongside the
   * lossless expectation fields so older admin data can round-trip. */
  expectedOutput?: string;
  pattern?: string;
  flags?: string;
  phase?: 'live' | 'post-cleanup';
  hint?: string;
  weight?: number;
}

const AUTHORED_BY_NUMBER = new Map<number, CheckSet>(
  AUTHORED_CHECK_SETS.map((set) => [set.exerciseNumber, set]),
);

/** One `## Verify` line that can be asserted as-is: it starts with a kubectl
 * alias/command and contains no shell operators, substitutions or control
 * flow that would make its exit status meaningless out of context. */
const VERIFY_COMMAND = /^(kubectl|k|kg|kn|kgp|kgs|kgn|kd|kaf|kdel)\b/;
const UNSAFE = /[|&;<>()`$]|\b(if|then|else|for|while|do|done|echo|exit)\b/;
const ACTIONABLE_UNSAFE = /[\r\n;`]|&&|\|\||\$\(|[<>]/;

export function tokenizeKubectl(command: string): string[] | null {
  const trimmed = command.trim();
  if (!/^(?:kubectl|k)\s/.test(trimmed) || ACTIONABLE_UNSAFE.test(trimmed)) return null;
  const tokens = trimmed.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  if (tokens.length < 2) return null;
  return tokens.slice(1).map((token) => token.replace(/^["']|["']$/g, ''));
}

function actionableExpectation(row: Record<string, unknown>): Expectation {
  const kind = row.expectationKind;
  const value = typeof row.expectedValue === 'string' ? row.expectedValue : undefined;
  if (kind === 'exit-zero' || kind === 'exit-nonzero') return { kind };
  if (kind === 'contains' && value !== undefined) return { kind, value, ignoreCase: row.ignoreCase === true };
  if (kind === 'not-contains' && value !== undefined) return { kind, value, ignoreCase: row.ignoreCase === true };
  if (kind === 'equals' && value !== undefined) return { kind, value, trim: row.trim !== false };
  if (kind === 'matches' && (typeof row.pattern === 'string' || value !== undefined)) {
    return { kind, pattern: typeof row.pattern === 'string' ? row.pattern : value!, flags: typeof row.flags === 'string' ? row.flags : undefined };
  }
  if (typeof row.pattern === 'string' && row.pattern.length > 0) return { kind: 'matches', pattern: row.pattern, flags: typeof row.flags === 'string' ? row.flags : undefined };
  if (typeof row.expectedOutput === 'string' && row.expectedOutput.length > 0) return { kind: 'equals', value: row.expectedOutput };
  if (typeof row.expected === 'string' && row.expected.length > 0) return { kind: 'contains', value: row.expected };
  if (row.expect && typeof row.expect === 'object' && !Array.isArray(row.expect)) {
    const expect = row.expect as Record<string, unknown>;
    if (expect.kind === 'exit-zero' || expect.kind === 'exit-nonzero') return { kind: expect.kind };
    if (expect.kind === 'contains' && typeof expect.value === 'string') return { kind: 'contains', value: expect.value, ignoreCase: expect.ignoreCase === true };
    if (expect.kind === 'matches' && typeof expect.pattern === 'string') return { kind: 'matches', pattern: expect.pattern, flags: typeof expect.flags === 'string' ? expect.flags : undefined };
    if (expect.kind === 'equals' && typeof expect.value === 'string') return { kind: 'equals', value: expect.value, trim: expect.trim !== false };
  }
  return { kind: 'exit-zero' };
}

function normalizeRows(exerciseNumber: number, rows: unknown[] = [], kind: 'verification' | 'actionable'): Check[] {
  const normalized: Check[] = [];
  rows.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const row = raw as Record<string, unknown>;
    if (kind === 'verification' && row.gradeable === false) return;
    const argvRaw = Array.isArray(row.argv) && row.argv.every((item) => typeof item === 'string') ? row.argv as string[] : undefined;
    const argvCommand = argvRaw && argvRaw.length > 0 ? `kubectl ${argvRaw.join(' ')}` : undefined;
    const scriptRaw = typeof row.script === 'string' ? row.script : undefined;
    const script = scriptRaw && scriptRaw.trim() ? scriptRaw : undefined;
    const command = script ?? (typeof row.command === 'string' ? row.command.trim() : argvCommand ?? '');
    if (!command) return;
    if (/\x00/.test(command) || (!script && /[\r\n]/.test(command))) return;
    const args = script ? null : argvRaw ? [...argvRaw] : tokenizeKubectl(command);
    if (!script && !args) return;
    const idRaw = typeof row.id === 'string' ? row.id.trim() : '';
    const id = idRaw || `${String(exerciseNumber).padStart(2, '0')}-${kind}-${index + 1}`;
    const title = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : `${kind === 'verification' ? 'Verification' : 'Actionable check'} ${index + 1}`;
    const expect = actionableExpectation(row);
    const check: Check = {
      id, title, args: args ?? [], ...(script ? { script } : {}),
      executionMode: args ? 'argv' : 'script', expectationKind: expect.kind,
      ...(expect.kind === 'contains' || expect.kind === 'not-contains' || expect.kind === 'equals' ? { expectedValue: expect.value } : {}),
      ...(expect.kind === 'matches' ? { pattern: expect.pattern, ...(expect.flags ? { flags: expect.flags } : {}) } : {}),
      expect, expectedExitCode: typeof row.expectedExitCode === 'number' ? row.expectedExitCode : 0,
    };
    if (typeof row.hint === 'string' && row.hint.trim()) check.hint = row.hint.trim();
    if (typeof row.weight === 'number' && Number.isFinite(row.weight) && row.weight > 0) check.weight = row.weight;
    if (row.phase === 'live' || row.phase === 'post-cleanup') check.phase = row.phase;
    normalized.push(check);
  });
  return normalized;
}

export function normalizeVerificationChecks(exerciseNumber: number, rows: unknown[] = []): Check[] { return normalizeRows(exerciseNumber, rows, 'verification'); }
export function normalizeActionableChecks(exerciseNumber: number, rows: unknown[] = []): Check[] { return normalizeRows(exerciseNumber, rows, 'actionable'); }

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

function canonicalCommandText(command: string): string {
  return command.trim().replace(/^k(?=\s)/, 'kubectl').replace(/\s+/g, ' ');
}

function expectationKey(expect: Check['expect']): string {
  return JSON.stringify(expect);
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

interface ParsedVerifyCheck { command: string; expect: Check['expect']; title?: string; script?: string }

/** Parse command + adjacent validation comments while retaining evidence-only intent. */
export function parseVerifyChecks(exercise: DerivableExercise): ParsedVerifyCheck[] {
  const parsed: ParsedVerifyCheck[] = [];
  const seen = new Set<string>();
  for (const block of exercise.verifyBlocks) {
    if (!/^(bash|sh|shell|console|)\s*$/i.test(block.lang) || EVIDENCE_ONLY.test(block.content)) continue;
    let pending: { condition: string; title: string } | null = null;
    const assignments = new Map<string, string>();
    for (const raw of block.content.split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      const assignment = line.match(/^([A-Z][A-Z0-9_]*)=(.+)$/);
      if (assignment) {
        const rhs = assignment[2]!.trim();
        const substitution = rhs.match(/^\$\((.*)\)$/);
        if (substitution && /^(?:kubectl|k)\b/.test(substitution[1]!) && !/[\r\n;`]|&&|\|\||[<>]/.test(substitution[1]!)) assignments.set(assignment[1]!, line);
        continue;
      }
      const comment = line.match(/^#\s*(.*)$/)?.[1]?.trim();
      if (comment) {
        const match = comment.match(CONDITION);
        if (match) pending = { condition: match[1] ?? '', title: comment };
        else if (/\bevidence[- ]only\b|\bnon[- ]scoring\b/i.test(comment)) pending = null;
        continue;
      }
      const command = line.replace(/\s+#\s*(?:should|must|expected)\b.*$/i, '').trim();
      const variables = [...command.matchAll(/\$([A-Z][A-Z0-9_]*)/g)].map((match) => match[1]!);
      const variableSafe = variables.length > 0 && variables.every((name) => assignments.has(name)) && !/[|&;<>()`]/.test(command);
      if (!VERIFY_COMMAND.test(command) || (UNSAFE.test(command) && !variableSafe)) { pending = null; continue; }
      const inline = line.match(/\s+#\s*(?:should|must|expected)\b\s*(.*)$/i);
      const expectation = conditionExpectation(inline?.[1] ?? pending?.condition ?? '');
      const script = variables.length ? `${variables.map((name) => assignments.get(name)).join('\n')}\n${command}` : undefined;
      const expect = expectation ?? expectationFor(command);
      // Verify content is often duplicated across imported blocks and may use
      // `k` in one place and `kubectl` in another. Keep the first occurrence;
      // its condition is the strongest authored signal for that command.
      const key = canonicalCommandText(command);
      if (seen.has(key)) { pending = null; continue; }
      seen.add(key);
      if (expectation) parsed.push({ command, expect, title: pending?.title ?? inline?.[1], script });
      else parsed.push({ command, expect, script });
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
  const parsed = parseVerifyChecks(exercise);
  // Keep legacy simple-command fallback semantics, but make authored
  // command+condition pairs actionable by default.
  const explicitlyEvidenceOnly = exercise.verifyBlocks.some((block) => EVIDENCE_ONLY.test(block.content));
  const commands: Array<{ command: string; expect: Check['expect']; title?: string; script?: string }> = parsed.length || explicitlyEvidenceOnly
    ? parsed
    : candidateCommands(exercise).map((command) => ({ command, expect: expectationFor(command) }));
  const checks: Check[] = commands.map(({ command, expect, title, script }, index) => ({
    id: `${String(exercise.number).padStart(2, '0')}-derived-${index + 1}`,
    title: title?.trim() || `Verify step ${index + 1}: ${command}`,
    args: [],
    script: script ?? command,
    ...(script ? { displayCommand: command } : {}),
    expect,
    expectedExitCode: 0,
    hint: 'Derived from the lab\u2019s "## Verify" section; run it by hand if it fails.',
  }));
  return { exerciseNumber: exercise.number, source: 'derived', checks };
}

/** The applicable check set for an exercise: authored when reviewed, else derived. */
export function checkSetFor(exercise: DerivableExercise): CheckSet {
  const explicit = [...normalizeVerificationChecks(exercise.number, exercise.commandValidations), ...normalizeActionableChecks(exercise.number, exercise.actionableChecks)];
  const authored = AUTHORED_BY_NUMBER.get(exercise.number);
  const set = authored ?? (explicit.length > 0 ? { exerciseNumber: exercise.number, source: 'derived' as const, checks: [] } : deriveChecks(exercise));
  const checks: Check[] = set.checks.filter(isActionableCheck).map((check) => ({ ...check, expectedExitCode: check.expectedExitCode ?? 0 }));
  if (authored) return { ...set, checks };
  const canonicalCommand = (check: Check): string => {
    if (check.script) return canonicalCommandText(check.script);
    return canonicalCommandText(`kubectl ${check.args.join(' ')}`).replace(/^kubectl kubectl\b/, 'kubectl').replace(/^kubectl k\b/, 'kubectl');
  };
  const seenIds = new Set(checks.map((check) => check.id));
  const seenChecks = new Set(checks.map((check) => `${canonicalCommand(check)}\n${expectationKey(check.expect)}`));
  for (const check of explicit) {
    const command = canonicalCommand(check);
    const key = `${command}\n${expectationKey(check.expect)}`;
    if (seenIds.has(check.id) || seenChecks.has(key)) continue;
    seenIds.add(check.id);
    seenChecks.add(key);
    checks.push(check);
  }
  return { ...set, checks };
}

export function actionableCheckFromCheck(check: Check): ActionableCheck {
  const authored = check.expect;
  const expectedValue = check.expectedValue ?? (authored.kind === 'contains' || authored.kind === 'not-contains' || authored.kind === 'equals' ? authored.value : undefined);
  const pattern = check.pattern ?? (authored.kind === 'matches' ? authored.pattern : undefined);
  const flags = check.flags ?? (authored.kind === 'matches' ? authored.flags : undefined);
  return {
    id: check.id,
    title: check.title,
    executionMode: check.executionMode ?? (check.script ? 'script' : 'argv'),
    ...(check.script ? { script: check.script } : { argv: [...check.args] }),
    expectationKind: check.expectationKind ?? check.expect.kind,
    ...(expectedValue !== undefined ? { expectedValue } : {}),
    ...(expectedValue !== undefined && (authored.kind === 'equals' || authored.kind === 'contains') ? { expectedOutput: expectedValue } : {}),
    ...(pattern !== undefined ? { pattern } : {}),
    ...(flags !== undefined ? { flags } : {}),
    ...(check.hint !== undefined ? { hint: check.hint } : {}),
    ...(check.weight !== undefined ? { weight: check.weight } : {}),
    ...(check.phase !== undefined ? { phase: check.phase } : {}),
  };
}

/** The authored set for a lab, or `undefined` when grading falls back to derivation. */
export function authoredCheckSet(exerciseNumber: number): CheckSet | undefined {
  const set = AUTHORED_BY_NUMBER.get(exerciseNumber);
  return set ? { ...set, checks: set.checks.filter(isActionableCheck).map((check) => ({ ...check, expectedExitCode: check.expectedExitCode ?? 0 })) } : undefined;
}

/** One checklist row per check in the lab's check set, preserving order and title. */
export function labTaskChecks(exercise: DerivableExercise): TaskCheck[] {
  return checkSetFor(exercise).checks.map((check) => ({ title: check.title, check }));
}
