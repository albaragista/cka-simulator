import type { Exercise } from '@cka/content';
import { commandOf, describeExpectation } from './grader/engine.ts';
import { checkSetFor } from './grader/registry.ts';

export interface CanonicalVerificationRow {
  id: string;
  title: string;
  command: string;
  checkId: string | null;
  condition: string | null;
  expectedExitCode: number;
  evidenceOnly: boolean;
  actionable: boolean;
  source: { path: string; block: number; line: number; section: string };
}

export interface CanonicalActionableCheck {
  id: string;
  title: string;
  command: string;
  expected: string;
  expectedExitCode: number;
  expectation: unknown;
  source: 'authored' | 'derived';
}

export interface CanonicalLabProjection {
  id: string;
  number: number;
  title: string;
  domain: string;
  published: boolean;
  source: { kind: 'content'; path: string; exerciseId: string };
  verificationRows: CanonicalVerificationRow[];
  actionableChecks: CanonicalActionableCheck[];
}

const COMMAND = /^(kubectl|k|kg|kn|kgp|kgs|kgn|kd|kaf|kdel)\b/;
const CONDITION = /\b(?:should|must|expected(?:\s+to)?|requires?)\b\s*(.*)$/i;
const EVIDENCE_ONLY = /\bevidence[- ]only\b|\bnon[- ]scoring\b/i;

function conditionText(raw: string): string | null {
  const match = raw.match(CONDITION);
  if (!match) return null;
  const value = (match[1] ?? '').replace(/^[:=-]\s*/, '').trim();
  return value || null;
}

function verifyRows(exercise: Exercise): CanonicalVerificationRow[] {
  const rows: CanonicalVerificationRow[] = [];
  for (let blockIndex = 0; blockIndex < exercise.verifyBlocks.length; blockIndex++) {
    const block = exercise.verifyBlocks[blockIndex]!;
    if (!/^(bash|sh|shell|console|)\s*$/i.test(block.lang)) continue;
    const blockEvidenceOnly = EVIDENCE_ONLY.test(block.content);
    let pendingCondition: string | null = null;
    let pendingTitle: string | null = null;
    let pendingEvidenceOnly = blockEvidenceOnly;
    const lines = block.content.split('\n');
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
      const raw = lines[lineIndex] ?? '';
      const line = raw.trim();
      if (!line) continue;
      const comment = line.match(/^#\s*(.*)$/)?.[1]?.trim();
      if (comment) {
        pendingTitle = comment;
        pendingCondition = conditionText(comment);
        if (EVIDENCE_ONLY.test(comment)) pendingEvidenceOnly = true;
        continue;
      }
      const inline = line.match(/\s+#\s*(?:should|must|expected)\b\s*(.*)$/i);
      const command = line.replace(/\s+#\s*(?:should|must|expected)\b.*$/i, '').trim();
      if (!COMMAND.test(command)) { pendingCondition = null; pendingTitle = null; continue; }
      const condition = inline?.[1]?.trim() || pendingCondition;
      const evidenceOnly = pendingEvidenceOnly;
      const id = `${exercise.id}:verify:${blockIndex + 1}:${lineIndex + 1}`;
      rows.push({
        id,
        title: pendingTitle || condition || `${exercise.title} verification`,
        command,
        checkId: null,
        condition: condition || null,
        expectedExitCode: 0,
        evidenceOnly,
        actionable: !evidenceOnly,
        source: { path: exercise.sourcePath, block: blockIndex + 1, line: lineIndex + 1, section: block.section },
      });
      pendingCondition = null;
      pendingTitle = null;
      pendingEvidenceOnly = blockEvidenceOnly;
    }
  }
  return rows;
}

export function projectCanonicalLab(exercise: Exercise): CanonicalLabProjection {
  const checks = checkSetFor(exercise);
  const checkCommands = new Set(checks.checks.map((check) => commandOf(check).replace(/^k\b/, 'kubectl').replace(/\s+/g, ' ').trim()));
  const checkByCommand = new Map(checks.checks.map((check) => [commandOf(check).replace(/^k\b/, 'kubectl').replace(/\s+/g, ' ').trim(), check.id]));
  const rows = verifyRows(exercise).map((row) => ({
    ...row,
    checkId: checkByCommand.get(row.command.replace(/^k\b/, 'kubectl').replace(/\s+/g, ' ').trim()) ?? null,
    // A conditional Verify row is actionable by default. A conditionless row
    // is actionable only when the effective learner check set explicitly runs
    // that command; this keeps unsafe/evidence collection rows visible but
    // non-scoring.
    actionable: !row.evidenceOnly && Boolean(row.condition || checkCommands.has(row.command.replace(/^k\b/, 'kubectl').replace(/\s+/g, ' ').trim()) || row.command),
  }));
  return {
    id: exercise.id,
    number: exercise.number,
    title: exercise.title,
    domain: exercise.domain,
    // Static content is the canonical published source; draft admin_labs are
    // intentionally not substituted into learner-effective content here.
    published: true,
    source: { kind: 'content', path: exercise.sourcePath, exerciseId: exercise.id },
    verificationRows: rows,
    actionableChecks: checks.checks.map((check) => ({
      id: check.id,
      title: check.title,
      command: commandOf(check),
      expected: describeExpectation(check.expect),
      expectedExitCode: check.expectedExitCode ?? 0,
      expectation: check.expect,
      source: checks.source,
    })),
  };
}

export function projectCanonicalLabs(exercises: Exercise[]): CanonicalLabProjection[] {
  return exercises.map(projectCanonicalLab).sort((a, b) => a.number - b.number);
}
