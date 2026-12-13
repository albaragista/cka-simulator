/**
 * Importer CLI.
 *
 *   npm run import                     # parse vendor/…, write ./content/*.json
 *   npm run import -- --root <dir>     # parse a different content checkout
 *   npm run import -- --out <dir>      # write the JSON somewhere else
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseRepository } from '../index.ts';
import { selectStudyPath } from '../strategy.ts';
import type { Exercise, ImportReport, LearnerProfile, StrategyPlan } from '../types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../../../');

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function defaultContentRoot(): string {
  const candidates = [
    join(REPO_ROOT, 'vendor/CKA-Certified-Kubernetes-Administrator'),
    resolve(REPO_ROOT, '../CKA/CKA-Certified-Kubernetes-Administrator'),
  ];
  const found = candidates.find((c) => existsSync(join(c, 'DOMAINS.md')));
  if (!found) {
    throw new Error(
      `Could not find the content repository. Looked in:\n  ${candidates.join('\n  ')}\n` +
        'Run `git submodule update --init --recursive`, or pass --root <dir>.',
    );
  }
  return found;
}

const SAMPLE_PROFILES: { label: string; profile: LearnerProfile }[] = [
  { label: 'no self-assessment yet', profile: {} },
  { label: '48 hours remaining', profile: { hoursRemaining: 48 } },
  {
    label: 'storage 3/10, everything else 8/10',
    profile: {
      domainScores: { storage: 3, troubleshooting: 8, 'workloads-scheduling': 8, 'cluster-architecture': 8, 'services-networking': 8 },
    },
  },
  {
    label: 'RBAC 3/10, the rest strong',
    profile: {
      domainScores: { storage: 7, troubleshooting: 8, 'workloads-scheduling': 7, 'cluster-architecture': 3, 'services-networking': 8 },
    },
  },
  {
    label: 'mixed profile (4-7/10 across the board)',
    profile: {
      domainScores: { storage: 4, troubleshooting: 6, 'workloads-scheduling': 5, 'cluster-architecture': 5, 'services-networking': 7 },
    },
  },
];

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** The exam-strategy learning paths, plus a best-fit pick per sample profile. */
function strategySection(plan: StrategyPlan, exercises: Exercise[]): string[] {
  const lines: string[] = [];
  lines.push('Learning paths (exam strategy)');
  lines.push('-'.repeat(72));
  lines.push(`  priority budget : ${plan.formula}`);
  lines.push(
    `  pre-built paths : ${plan.paths.length}   priority buckets: ${plan.priorityBuckets.length}   quick-lookup rows: ${plan.quickLookup.length}`,
  );
  for (const p of plan.paths) {
    lines.push(`    Path ${p.number} — ${p.title}  [${p.condition}]${p.timeline ? `  timeline: ${p.timeline}` : ''}`);
    for (const step of p.steps) {
      const ex = step.exercises.length ? step.exercises.map(pad).join(', ') : '—';
      lines.push(`        ${step.label.padEnd(38)} ex ${ex}`);
    }
  }
  lines.push('');

  lines.push('  Best fit for a given learner (module → module, domain → domain)');
  for (const sample of SAMPLE_PROFILES) {
    const path = selectStudyPath(plan, exercises, sample.profile);
    const pick = path.custom ? 'custom plan' : `${path.pathTitle} (${path.pathId.replace(/^path-/, 'Path ')})`;
    lines.push(`    ${sample.label}`);
    lines.push(`      → ${pick}   (readiness: ${path.readiness})`);
    for (const reason of path.reasons) lines.push(`        · ${reason}`);
    for (const seg of path.segments) {
      lines.push(`        [${seg.domainName}]  modules: ex ${seg.exercises.map(pad).join(', ')}`);
    }
    for (const t of path.transitions) {
      lines.push(`        ${t.fromName} → ${t.toName}: ${t.reason}`);
    }
  }
  lines.push('');
  return lines;
}

function formatReport(report: ImportReport, outDir: string, plan: StrategyPlan, exercises: Exercise[]): string {
  const lines: string[] = [];
  const c = report.counts;

  lines.push('');
  lines.push('CKA content import report');
  lines.push('='.repeat(72));
  lines.push('');
  if (report.contentCommit) lines.push(`content commit: ${report.contentCommit}`);
  lines.push(`content root : ${report.contentRoot}`);
  lines.push(`output       : ${outDir}`);
  lines.push(`generated    : ${report.generatedAt}`);
  lines.push('');

  lines.push('Counts');
  lines.push('-'.repeat(72));
  lines.push(`  exercise files parsed   : ${c.exercisesParsed}/${c.exerciseFiles}`);
  lines.push(`  mock exams              : ${c.mockExams}`);
  lines.push(`  mock questions          : ${c.questions}`);
  lines.push(`  questions with solution : ${c.questionsWithSolution}/${c.questions}`);
  lines.push(`  skeletons               : ${c.skeletons}`);
  lines.push(`  knowledge docs          : ${c.knowledgeDocs}`);
  lines.push('');

  lines.push('Exercises');
  lines.push('-'.repeat(72));
  lines.push(
    '  id'.padEnd(40) +
      'domain'.padEnd(24) +
      'src'.padEnd(22) +
      'tasks'.padEnd(7) +
      'hints'.padEnd(7) +
      'verify'.padEnd(8) +
      'sol'.padEnd(5) +
      'runnable',
  );
  for (const e of report.exercises) {
    lines.push(
      `  ${e.id}`.padEnd(40) +
        e.domain.padEnd(24) +
        e.domainSource.padEnd(22) +
        String(e.tasks).padEnd(7) +
        String(e.hintRungs).padEnd(7) +
        String(e.verifyBlocks).padEnd(8) +
        String(e.solutionBlocks).padEnd(5) +
        e.runnable,
    );
  }
  lines.push('');

  const domainTally = new Map<string, number>();
  for (const e of report.exercises) domainTally.set(e.domain, (domainTally.get(e.domain) ?? 0) + 1);
  lines.push('Domain distribution (labs)');
  lines.push('-'.repeat(72));
  for (const [domain, count] of [...domainTally].sort()) lines.push(`  ${domain.padEnd(26)} ${count}`);
  lines.push('');

  if (report.domainConflicts.length) {
    lines.push('Domain conflicts (DOMAINS.md table vs readiness checklist)');
    lines.push('-'.repeat(72));
    for (const c2 of report.domainConflicts) {
      lines.push(`  exercise ${String(c2.exerciseNumber).padStart(2)}: table=${c2.table}  checklist=${c2.checklist}`);
    }
    lines.push('');
  }

  lines.push('Mock exams');
  lines.push('-'.repeat(72));
  for (const m of report.mockExams) {
    lines.push(`  ${m.id}: ${m.questions} questions, ${m.questionsWithSolution} with solutions, ${m.totalPoints} points total`);
    for (const w of m.warnings) lines.push(`      warning: ${w}`);
  }
  lines.push('');

  lines.push(...strategySection(plan, exercises));

  lines.push('What did not parse / needs attention');
  lines.push('-'.repeat(72));
  for (const n of report.notParsed) lines.push(`  [${n.severity}] ${n.item}\n      ${n.detail}`);
  lines.push('');

  if (report.unknownSections.length) {
    lines.push('Unrecognised H2 sections (kept as raw blocks)');
    lines.push('-'.repeat(72));
    for (const s of report.unknownSections) lines.push(`  ${s.exerciseId}: ${s.title}`);
    lines.push('');
  }

  const withWarnings = report.exercises.filter((e) => e.warnings.length);
  if (withWarnings.length) {
    lines.push('Per-exercise parser warnings');
    lines.push('-'.repeat(72));
    for (const e of withWarnings) for (const w of e.warnings) lines.push(`  ${e.id}: ${w}`);
    lines.push('');
  }

  return lines.join('\n');
}

function resolveCommit(root: string): string | undefined {
  try {
    return execSync('git rev-parse HEAD', { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
  } catch {
    return undefined;
  }
}

function main(): void {
  const root = argValue('--root') ?? defaultContentRoot();
  const outDir = resolve(argValue('--out') ?? join(REPO_ROOT, 'content'));

  const result = parseRepository(root);
  result.report.contentCommit = resolveCommit(root);

  mkdirSync(outDir, { recursive: true });
  const write = (name: string, data: unknown) =>
    writeFileSync(join(outDir, name), `${JSON.stringify(data, null, 2)}\n`, 'utf8');

  write('exercises.json', result.exercises);
  write('mock-exams.json', result.mockExams);
  write('meta.json', result.meta);
  write('import-report.json', result.report);

  const text = formatReport(result.report, outDir, result.meta.strategyPlan, result.exercises);
  process.stdout.write(text);
  writeFileSync(join(outDir, 'import-report.txt'), `${text}\n`, 'utf8');
}

main();
