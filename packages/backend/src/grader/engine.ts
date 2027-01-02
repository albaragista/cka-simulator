/**
 * The grading engine: run each check against the cluster client and score it.
 */

import type { Check, CheckResult, CheckSet, ClusterClient, Expectation, GradeReport } from './types.ts';

export function describeExpectation(expect: Expectation): string {
  switch (expect.kind) {
    case 'exit-zero':
      return 'command succeeds (exit 0)';
    case 'exit-nonzero':
      return 'command fails (non-zero exit)';
    case 'contains':
      return `output contains ${JSON.stringify(expect.value)}`;
    case 'not-contains':
      return `output does not contain ${JSON.stringify(expect.value)}`;
    case 'matches':
      return `output matches /${expect.pattern}/${expect.flags ?? ''}`;
    case 'equals':
      return `output equals ${JSON.stringify(expect.value)}`;
  }
}

export function evaluateExpectation(expect: Expectation, result: { code: number; stdout: string; stderr: string }): boolean {
  const combined = result.stderr ? `${result.stdout}\n${result.stderr}` : result.stdout;
  switch (expect.kind) {
    case 'exit-zero':
      return result.code === 0;
    case 'exit-nonzero':
      return result.code !== 0;
    case 'contains': {
      const haystack = expect.ignoreCase ? combined.toLowerCase() : combined;
      const needle = expect.ignoreCase ? expect.value.toLowerCase() : expect.value;
      return haystack.includes(needle);
    }
    case 'not-contains': {
      const haystack = expect.ignoreCase ? combined.toLowerCase() : combined;
      const needle = expect.ignoreCase ? expect.value.toLowerCase() : expect.value;
      return !haystack.includes(needle);
    }
    case 'matches':
      return new RegExp(expect.pattern, expect.flags ?? '').test(combined);
    case 'equals': {
      const got = expect.trim === false ? result.stdout : result.stdout.trim();
      const want = expect.trim === false ? expect.value : expect.value.trim();
      return got === want;
    }
  }
}

/** Check exit status first, then evaluate the declared output/exit predicate. */
export function evaluateCheck(check: Check, result: { code: number; stdout: string; stderr: string }): boolean {
  if (check.expectedExitCode !== undefined && result.code !== check.expectedExitCode) return false;
  return evaluateExpectation(check.expect, result);
}

export function commandOf(check: Check): string {
  if (check.displayCommand) return check.displayCommand;
  if (check.script) {
    const first = check.script.split('\n').find((line) => line.trim() && !line.trim().startsWith('#'));
    return first?.trim() ?? check.script.trim();
  }
  return `kubectl ${check.args.join(' ')}`;
}

function snippet(text: string, max = 240): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

export interface SingleCheckVerdict {
  passed: boolean;
  command: string;
  observed: string;
  expected: string;
}

/** Run one check against the cluster and describe the verdict (used by verify-task). */
export async function runSingleCheck(check: Check, client: ClusterClient): Promise<SingleCheckVerdict> {
  const result = check.script ? await client.shell(check.script) : await client.kubectl(check.args);
  return {
    passed: evaluateCheck(check, result),
    command: commandOf(check),
    observed: snippet(`${result.stdout}${result.stderr ? `\n${result.stderr}` : ''}`),
    expected: describeExpectation(check.expect),
  };
}

export async function gradeCheckSet(
  checkSet: CheckSet,
  client: ClusterClient,
  options: { priorPassed?: Readonly<Record<string, boolean>> } = {},
): Promise<GradeReport> {
  const results: CheckResult[] = [];
  let weightSum = 0;
  let awarded = 0;
  let passed = 0;

  for (const check of checkSet.checks) {
    const weight = check.weight ?? 1;
    weightSum += weight;

    const preserved = check.phase === 'live' && options.priorPassed?.[check.id] === true;
    const result = preserved ? { code: 0, stdout: 'preserved live verdict', stderr: '' } : check.script
      ? await client.shell(check.script)
      : await client.kubectl(check.args);
    const ok = preserved || evaluateCheck(check, result);
    if (ok) {
      awarded += weight;
      passed += 1;
    }

    const resultRow: CheckResult = {
      id: check.id,
      title: check.title,
      passed: ok,
      weight,
      command: commandOf(check),
      observed: snippet(`${result.stdout}${result.stderr ? `\n${result.stderr}` : ''}`),
      expected: describeExpectation(check.expect),
    };
    if (check.hint) resultRow.hint = check.hint;
    results.push(resultRow);
  }

  return {
    exerciseNumber: checkSet.exerciseNumber,
    source: checkSet.source,
    score: weightSum > 0 ? Math.round((awarded / weightSum) * 100) : 0,
    passed,
    total: checkSet.checks.length,
    results,
  };
}
