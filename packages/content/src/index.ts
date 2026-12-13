/**
 * Content importer: reads the pinned content submodule and produces the JSON
 * the app ships with, plus an import report of what parsed and what did not.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { parseExercise } from './exercise.ts';
import { parseDomains, parseStudyGuide, readmeDomainAnchors, matchDomainName, inferDomain } from './domains.ts';
import { attachSolutions, parseMockExam, parseMockSolutions } from './mockExam.ts';
import { extractExamTips, parseExamEnvironment, parseGrading, parseKnowledgeDoc, parseSkeleton } from './knowledge.ts';
import { parseStrategy } from './strategy.ts';
import type { Domain, DomainId, DomainSource, Exercise, ImportReport, Meta, MockExam } from './types.ts';

export interface ImportResult {
  exercises: Exercise[];
  mockExams: MockExam[];
  meta: Meta;
  report: ImportReport;
}

export const LICENSE_PATH = 'LICENSE';
export const REPO_URL = 'https://github.com/theplatformlab/CKA-Certified-Kubernetes-Administrator';

function read(root: string, rel: string): string {
  return readFileSync(join(root, rel), 'utf8');
}

function readIfExists(root: string, rel: string): string | null {
  try {
    return read(root, rel);
  } catch {
    return null;
  }
}

function listDirs(root: string, rel: string): string[] {
  return readdirSync(join(root, rel))
    .filter((name) => {
      try {
        return statSync(join(root, rel, name)).isDirectory();
      } catch {
        return false;
      }
    })
    .sort();
}

function listFiles(root: string, rel: string, ext: string): string[] {
  return readdirSync(join(root, rel))
    .filter((name) => name.endsWith(ext))
    .sort();
}

export function parseRepository(contentRoot: string): ImportResult {
  const report: ImportReport = {
    generatedAt: new Date().toISOString(),
    contentRoot,
    counts: {
      exerciseFiles: 0,
      exercisesParsed: 0,
      mockExams: 0,
      questions: 0,
      questionsWithSolution: 0,
      skeletons: 0,
      knowledgeDocs: 0,
    },
    exercises: [],
    mockExams: [],
    domainConflicts: [],
    notParsed: [],
    unparsedSections: [],
    unknownSections: [],
  };

  // ---- Domains ------------------------------------------------------------
  const domainsMd = read(contentRoot, 'DOMAINS.md');
  const domainMap = parseDomains(domainsMd);
  report.domainConflicts = domainMap.conflicts;

  const readmeMd = readIfExists(contentRoot, 'README.md') ?? '';
  const anchors = readmeDomainAnchors(readmeMd);

  const studyGuide = parseStudyGuide(readIfExists(contentRoot, 'mock-exams/README.md') ?? '');

  /**
   * A few labs are not mapped to a domain anywhere in the repository. These are
   * curated decisions, recorded here so they stay reviewable.
   */
  const EXERCISE_DOMAIN_OVERRIDES: Record<number, DomainId> = {
    // Argo CD is a cluster extension (CRDs), not a workload lab, even though
    // its front-matter link points at the Deployments section of the README.
    31: 'cluster-architecture',
  };

  const resolver = (input: {
    number: number;
    frontMatterText: string;
    relatedAnchors: string[];
    haystack: string;
  }): { domain: DomainId; source: DomainSource } => {
    const fromTable = domainMap.table.get(input.number);
    if (fromTable) return { domain: fromTable, source: 'domains.md' };

    const override = EXERCISE_DOMAIN_OVERRIDES[input.number];
    if (override) return { domain: override, source: 'study-guide' };

    const stated = /Domain:\s*([^|>\n]+)/i.exec(input.frontMatterText)?.[1];
    if (stated) {
      const d = matchDomainName(stated);
      if (d) return { domain: d, source: 'frontmatter-domain' };
    }

    const fromStudyGuide = studyGuide.get(input.number);
    if (fromStudyGuide) return { domain: fromStudyGuide, source: 'study-guide' };

    for (const href of input.relatedAnchors) {
      const anchor = href.split('#')[1];
      if (!anchor) continue;
      const d = anchors.get(anchor);
      if (d) return { domain: d, source: 'frontmatter-related' };
    }

    const fromChecklist = domainMap.checklist.get(input.number);
    if (fromChecklist) return { domain: fromChecklist, source: 'domains.md' };

    return { domain: inferDomain(input.haystack), source: 'inferred' };
  };

  // ---- Exercises ----------------------------------------------------------
  const exerciseDirs = listDirs(contentRoot, 'exercises').filter((d) => /^\d{2}-/.test(d));
  report.counts.exerciseFiles = exerciseDirs.length;

  const exercises: Exercise[] = [];
  for (const dir of exerciseDirs) {
    const rel = `exercises/${dir}/README.md`;
    const markdown = read(contentRoot, rel);
    const number = Number(/^(\d{2})/.exec(dir)![1]);
    const exercise = parseExercise(markdown, {
      id: dir,
      relPath: rel,
      sourcePath: rel,
      bytes: Buffer.byteLength(markdown, 'utf8'),
      resolveDomain: resolver,
      supplementalLabs: domainMap.supplemental,
    });

    const domain = domainMap.domains.find((d) => d.id === exercise.domain)!;
    exercise.domainName = domain.name;
    exercise.domainWeight = exercise.countsTowardWeight ? domain.weight : 0;

    exercises.push(exercise);

    report.exercises.push({
      id: exercise.id,
      title: exercise.title,
      domain: exercise.domain,
      domainSource: exercise.domainSource,
      runnable: exercise.runnable,
      requirements: exercise.requirements,
      tasks: exercise.taskText.length,
      hintRungs: exercise.hints.length,
      verifyBlocks: exercise.verifyBlocks.length,
      solutionBlocks: exercise.solution.blocks.length,
      bytes: exercise.sourceBytes,
      warnings: exercise.warnings,
    });

    for (const section of exercise.sections) {
      if (section.key === 'other') report.unknownSections.push({ exerciseId: exercise.id, title: section.title });
      if (['background', 'diagnostic', 'scenarios', 'resources', 'conventions', 'key-learning'].includes(section.key)) {
        report.unparsedSections.push({ exerciseId: exercise.id, title: section.title, key: section.key });
      }
    }
  }
  report.counts.exercisesParsed = exercises.length;

  const extraLabs = exercises.filter((e) => e.number > 32);
  if (extraLabs.length) {
    report.notParsed.push({
      item: 'exercises/',
      detail: `The pinned upstream content ships ${exercises.length} labs; the project brief described 32. New upstream labs: ${extraLabs.map((e) => e.id).join(', ')}.`,
      severity: 'info',
    });
  }

  // ---- Mock exams ---------------------------------------------------------
  const mockExams: MockExam[] = [];
  for (const n of [1, 2]) {
    const qPath = `mock-exams/MOCK-EXAM-0${n}.md`;
    const sPath = `mock-exams/MOCK-EXAM-0${n}-SOLUTIONS.md`;
    const questionsMd = readIfExists(contentRoot, qPath);
    if (!questionsMd) {
      report.notParsed.push({ item: qPath, detail: 'Questions file not found.', severity: 'error' });
      continue;
    }
    const exam = parseMockExam(questionsMd, n);
    exam.solutionsPath = sPath;
    for (const q of exam.questions) q.sourcePath = qPath;

    const solutionsMd = readIfExists(contentRoot, sPath);
    if (solutionsMd) attachSolutions(exam, parseMockSolutions(solutionsMd));
    else report.notParsed.push({ item: sPath, detail: 'Solutions file not found.', severity: 'error' });

    const missing = exam.questions.filter((q) => !q.solution).map((q) => q.number);
    if (missing.length) {
      report.notParsed.push({
        item: qPath,
        detail: `No solution found for question(s): ${missing.join(', ')}`,
        severity: 'warning',
      });
    }

    mockExams.push(exam);
    report.mockExams.push({
      id: exam.id,
      questions: exam.questions.length,
      questionsWithSolution: exam.questions.length - missing.length,
      totalPoints: Math.round(exam.questions.reduce((s, q) => s + q.points, 0) * 10) / 10,
      missingSolutions: missing,
      warnings: exam.warnings,
    });
  }
  report.counts.mockExams = mockExams.length;
  report.counts.questions = mockExams.reduce((s, e) => s + e.questions.length, 0);
  report.counts.questionsWithSolution = mockExams.reduce((s, e) => s + e.questions.filter((q) => q.solution).length, 0);

  // ---- Knowledge documents -----------------------------------------------
  const strategyMd = read(contentRoot, 'EXAM_STRATEGY.md');
  const docs: Record<string, { path: string; doc: Meta['strategy'] }> = {
    strategy: { path: 'EXAM_STRATEGY.md', doc: parseKnowledgeDoc('exam-strategy', 'EXAM_STRATEGY.md', strategyMd) },
    cheatsheet: { path: 'cheatsheet/cka-cheatsheet.md', doc: parseKnowledgeDoc('cheatsheet', 'cheatsheet/cka-cheatsheet.md', read(contentRoot, 'cheatsheet/cka-cheatsheet.md')) },
    troubleshooting: { path: 'troubleshooting/README.md', doc: parseKnowledgeDoc('troubleshooting', 'troubleshooting/README.md', read(contentRoot, 'troubleshooting/README.md')) },
    diagnostics: { path: 'DIAGNOSTICS.md', doc: parseKnowledgeDoc('diagnostics', 'DIAGNOSTICS.md', read(contentRoot, 'DIAGNOSTICS.md')) },
    templates: { path: 'TEMPLATES.md', doc: parseKnowledgeDoc('templates', 'TEMPLATES.md', read(contentRoot, 'TEMPLATES.md')) },
  };
  report.counts.knowledgeDocs = Object.keys(docs).length;

  // ---- Skeletons ----------------------------------------------------------
  const skeletons = listFiles(contentRoot, 'skeletons', '.yaml').map((f) =>
    parseSkeleton(f.replace(/\.yaml$/, ''), `skeletons/${f}`, read(contentRoot, `skeletons/${f}`)),
  );
  report.counts.skeletons = skeletons.length;

  // ---- Environment + license ---------------------------------------------
  const examEnvironment = parseExamEnvironment('scripts/exam-setup.sh', readIfExists(contentRoot, 'scripts/exam-setup.sh') ?? '');
  const licenseText = readIfExists(contentRoot, LICENSE_PATH) ?? '';
  const licenseName = /^(MIT|Apache-2\.0|BSD-\d-Clause)/m.exec(licenseText)?.[1] ?? 'MIT';

  const meta: Meta = {
    repoUrl: REPO_URL,
    license: { name: licenseName, path: LICENSE_PATH, text: licenseText },
    kubernetesVersion: mockExams.map((e) => e.kubernetesVersion).find(Boolean),
    domains: domainMap.domains,
    grading: parseGrading(read(contentRoot, 'GRADING.md')),
    strategy: docs.strategy!.doc,
    cheatsheet: docs.cheatsheet!.doc,
    troubleshooting: docs.troubleshooting!.doc,
    diagnostics: docs.diagnostics!.doc,
    templates: docs.templates!.doc,
    skeletons,
    examEnvironment,
    examTips: extractExamTips(docs.strategy!.doc, docs.troubleshooting!.doc),
    strategyPlan: parseStrategy(strategyMd),
  };

  // ---- Report: what did not parse / needs attention -----------------------
  const gradedNumbers = new Set(meta.grading.rubrics.map((r) => r.exerciseNumber));
  const ungraded = exercises.filter((e) => !gradedNumbers.has(e.number)).map((e) => e.number);
  if (ungraded.length) {
    report.notParsed.push({
      item: 'GRADING.md',
      detail: `No self-grading rubric for exercise(s): ${ungraded.join(', ')}.`,
      severity: 'info',
    });
  }

  const withSetup = exercises.filter((e) => e.setupBlocks.length > 0).map((e) => e.id);
  report.notParsed.push({
    item: 'exercises/*/README.md (## Setup)',
    detail:
      withSetup.length > 0
        ? `Only ${withSetup.join(', ')} ship explicit setup commands. Every other lab needs an authored setup script before it can be seeded into a live cluster.`
        : 'No lab ships explicit setup commands; setup scripts must be authored.',
    severity: 'warning',
  });

  report.notParsed.push({
    item: 'machine-readable grading checks',
    detail:
      'The repository has no machine-readable assertions. GRADING.md is a human rubric and each lab\u2019s "## Verify" section is prose + kubectl commands. Per-check grading rules must be authored on top of the parsed verify steps.',
    severity: 'warning',
  });

  const inferredDomains = exercises.filter((e) => e.domainSource === 'inferred');
  if (inferredDomains.length) {
    report.notParsed.push({
      item: 'exercise domains',
      detail: `Domain inferred heuristically for: ${inferredDomains.map((e) => e.id).join(', ')}`,
      severity: 'warning',
    });
  }

  const notOnKind = exercises.filter((e) => e.runnable === 'not-on-kind');
  if (notOnKind.length) {
    report.notParsed.push({
      item: 'labs that cannot run on kind',
      detail: `Marked theory/guided only: ${notOnKind.map((e) => e.id).join(', ')}`,
      severity: 'info',
    });
  }

  return { exercises, mockExams, meta, report };
}

export type { Domain, Exercise, MockExam, Meta } from './types.ts';
export type { DomainId } from './types.ts';
export { DOMAIN_IDS, OFFICIAL_WEIGHTS, canonicalDomainName } from './domains.ts';

export {
  parseStrategy,
  selectStudyPath,
  pickBestPath,
  layoutStudyPath,
  exercisesIn,
  computeReadiness,
  priority,
  prioritySegments,
} from './strategy.ts';
export type {
  LearningPath,
  LearnerProfile,
  PathSegment,
  PathTransition,
  PriorityBucket,
  PriorityEntry,
  QuickLookupEntry,
  ReadinessVerdict,
  StrategyPlan,
  StudyPath,
  StudyPathStep,
} from './types.ts';
