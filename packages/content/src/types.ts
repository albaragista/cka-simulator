/**
 * Structured content model produced by the importer and consumed by the
 * backend (task setup, grading) and the frontend (task panel, hints, review).
 */

import type { Block, ListItem } from './blocks.ts';

export type DomainId =
  | 'storage'
  | 'troubleshooting'
  | 'workloads-scheduling'
  | 'cluster-architecture'
  | 'services-networking';

export interface Domain {
  id: DomainId;
  /** Display name, e.g. "Cluster Architecture, Installation & Configuration". */
  name: string;
  /** Official exam weight as a fraction of 1 (0.25 == 25%). */
  weight: number;
  /** Lab numbers the source repo maps to this domain. */
  labs: number[];
  /** Exercises the repo maps here but that are practice-only (no exam weight). */
  supplementalLabs: number[];
  notes?: string;
}

export type DomainSource =
  | 'domains.md'
  | 'frontmatter-domain'
  | 'study-guide'
  | 'frontmatter-related'
  | 'inferred';

/**
 * How well an exercise runs on the disposable kind cluster the app provisions.
 * - `direct`        : works on a stock single/multi node kind cluster
 * - `requires-setup`: needs a component the backend must install first
 * - `not-on-kind`   : cannot be reproduced faithfully; surface as theory/guided only
 */
export type Runnable = 'direct' | 'requires-setup' | 'not-on-kind';

export type Requirement =
  | 'node-access'
  | 'networkpolicy-cni'
  | 'metrics-server'
  | 'ingress-controller'
  | 'gateway-api-crds'
  | 'helm'
  | 'kustomize'
  | 'container-runtime'
  | 'kubeadm'
  | 'audit-logs'
  | 'internet'
  | 'privileged';

export interface CodeBlock {
  lang: string;
  content: string;
  /** Where in the exercise this block came from. */
  role: 'setup' | 'verify' | 'cleanup' | 'solution' | 'example' | 'other';
  /** Section heading the block belongs to. */
  section: string;
}

export interface FrontMatter {
  /** Raw blockquote lines from the file header. */
  raw: string[];
  /** Markdown links found in the header (label + href). */
  links: { label: string; href: string }[];
  relatedExercises: number[];
  difficulty?: 'Easy' | 'Medium' | 'Hard';
  estimatedMinutes?: number;
  /** Domain literally stated in the header, e.g. "Domain: Services & Networking (20%)". */
  statedDomain?: string;
  supplemental: boolean;
}

export interface SectionRef {
  title: string;
  key: SectionKey;
  level: number;
  line: number;
}

export type SectionKey =
  | 'tasks'
  | 'hints'
  | 'verify'
  | 'cleanup'
  | 'setup'
  | 'gotchas'
  | 'key-learning'
  | 'conventions'
  | 'context'
  | 'resources'
  | 'diagnostic'
  | 'challenge'
  | 'scenarios'
  | 'background'
  | 'solution'
  | 'other';

export interface Hint {
  /** 1-based ladder position: 1 = nudge, last = full solution. */
  level: number;
  title: string;
  items: string[];
  /** Free-form prose hints that are not list items. */
  prose: string[];
}

export interface Gotcha {
  title?: string;
  body: string[];
}

export interface Exercise {
  /** Stable id, e.g. "01-pod-basics". */
  id: string;
  number: number;
  slug: string;
  title: string;
  /** H1 as written in the file (kept for fidelity checks). */
  rawTitle: string;

  domain: DomainId;
  domainName: string;
  domainWeight: number;
  domainSource: DomainSource;
  /** False for supplemental labs: displayed and drivable, but excluded from weights. */
  countsTowardWeight: boolean;

  difficulty?: 'Easy' | 'Medium' | 'Hard';
  estimatedMinutes?: number;

  summary: string;
  frontMatter: FrontMatter;
  sections: SectionRef[];

  /** Parsed `## Tasks` list, nested as in the source. */
  tasks: ListItem[];
  taskText: string[];

  /** Progressive hint ladder (hint 1..n) plus the full solution as the last rung. */
  hints: Hint[];
  solution: {
    summary: string;
    prose: string[];
    blocks: CodeBlock[];
  };

  gotchas: Gotcha[];
  keyLearning: string[];
  conventions: string[];
  context: string[];
  setupProse: string[];
  setupBlocks: CodeBlock[];
  verifyBlocks: CodeBlock[];
  cleanupBlocks: CodeBlock[];
  resources: string[];

  runnable: Runnable;
  runnableReason?: string;
  requirements: Requirement[];

  /** Source file, relative to the content repository root. */
  sourcePath: string;
  sourceBytes: number;
  warnings: string[];
  /** Raw parsed blocks, kept so nothing is silently dropped. */
  blocks: Block[];
}

export interface MockQuestion {
  number: number;
  id: string;
  title: string;
  domain: DomainId;
  domainSource: DomainSource;
  /** Relative weight derived from the question's own time budget. */
  points: number;
  timeBudgetMinutes?: number;
  prompt: string[];
  taskSteps: ListItem[];
  /** Commands the candidate is told to run, e.g. `kubectl config use-context`. */
  contextCommands: string[];
  solution: {
    prose: string[];
    blocks: CodeBlock[];
  } | null;
  sourcePath: string;
  warnings: string[];
}

export interface MockExam {
  id: string;
  number: number;
  title: string;
  kubernetesVersion?: string;
  durationMinutes: number;
  questionCount: number;
  passingScore: number;
  intro: string[];
  questions: MockQuestion[];
  solutionsPath?: string;
  warnings: string[];
}

export interface GradingRubric {
  exerciseNumber: number;
  title: string;
  bands: { label: string; items: string[] }[];
  belowThreshold?: string;
}

export interface DocSection {
  id: string;
  title: string;
  key: SectionKey;
  blocks: Block[];
}

export interface KnowledgeDoc {
  id: string;
  title: string;
  path: string;
  intro: string[];
  sections: DocSection[];
}

export interface TemplateEntry {
  id: string;
  title: string;
  path: string;
  kind?: string;
  raw: string;
}

export interface ExamEnvironment {
  scriptPath: string;
  aliases: Record<string, string>;
  exports: Record<string, string>;
  raw: string;
}

/**
 * Learning paths parsed from `EXAM_STRATEGY.md` — the repository's personalized
 * study roadmap. See `strategy.ts` for the parser and the best-fit selector.
 */
export interface StudyPathStep {
  /** Phase label, e.g. "Week 2: Critical Path — Storage" or "Day 1". */
  label: string;
  exercises: number[];
  notes: string[];
}

export interface StudyPath {
  id: string;
  number: number;
  title: string;
  /** When the path applies, e.g. "Average Score <4". */
  condition: string;
  timeline?: string;
  steps: StudyPathStep[];
}

/** One row of "Your Exercises by Priority": study this for that score band. */
export interface PriorityEntry {
  exercise: number;
  /** Domain label exactly as the doc writes it, e.g. "Storage", "RBAC". */
  domainLabel: string;
  minutes?: number;
  nextSteps: string;
  nextExercises: number[];
}

export interface PriorityBucket {
  id: string;
  label: string;
  minScore: number;
  maxScore: number;
  entries: PriorityEntry[];
}

export interface QuickLookupEntry {
  topic: string;
  primary: number;
  secondary: number[];
  tertiary: number[];
  reference?: string;
}

export interface ReadinessLevels {
  ready: string[];
  borderline: string[];
  notReady: string[];
}

export interface StrategyPlan {
  sourcePath: string;
  /** Weighting formula, e.g. "Priority = (10 - your_score) × domain_weight". */
  formula: string;
  paths: StudyPath[];
  priorityBuckets: PriorityBucket[];
  quickLookup: QuickLookupEntry[];
  readiness: ReadinessLevels;
}

export type ReadinessVerdict = 'ready' | 'borderline' | 'not-ready' | 'unknown';

/** What the learner tells the app about themselves, used to pick a path. */
export interface LearnerProfile {
  /** Self-assessed score 0-10 per official domain (from GRADING.md). */
  domainScores?: Partial<Record<DomainId, number>>;
  /** Hours left before the exam, when the learner knows it. */
  hoursRemaining?: number;
}

/** A run of work inside one domain: the "module → module" stretch. */
export interface PathSegment {
  domain: DomainId;
  domainName: string;
  domainWeight: number;
  exercises: number[];
  notes: string[];
}

/** A move from one domain to the next: the "domain → another domain" step. */
export interface PathTransition {
  from: DomainId;
  fromName: string;
  to: DomainId;
  toName: string;
  reason: string;
}

export interface LearningPath {
  pathId: string;
  pathTitle: string;
  /** True when the plan was generated by the selector rather than shipping as-is. */
  custom: boolean;
  timeline?: string;
  matchedCondition?: string;
  reasons: string[];
  focusDomains: DomainId[];
  segments: PathSegment[];
  transitions: PathTransition[];
  readiness: ReadinessVerdict;
}

export interface Meta {
  repoUrl: string;
  license: { name: string; path: string; text: string };
  kubernetesVersion?: string;
  domains: Domain[];
  grading: { path: string; scale: { score: string; interpretation: string; action: string }[]; rubrics: GradingRubric[] };
  strategy: KnowledgeDoc;
  cheatsheet: KnowledgeDoc;
  troubleshooting: KnowledgeDoc;
  diagnostics: KnowledgeDoc;
  templates: KnowledgeDoc;
  skeletons: TemplateEntry[];
  examEnvironment: ExamEnvironment;
  examTips: {
    beforeExam: string[];
    duringExam: string[];
    afterExam: string[];
  };
  /** Structured learning paths and priority rules from EXAM_STRATEGY.md. */
  strategyPlan: StrategyPlan;
}

export interface ImportReport {
  generatedAt: string;
  contentRoot: string;
  /** Pinned commit of the content submodule, when it can be resolved. */
  contentCommit?: string;
  counts: {
    exerciseFiles: number;
    exercisesParsed: number;
    mockExams: number;
    questions: number;
    questionsWithSolution: number;
    skeletons: number;
    knowledgeDocs: number;
  };
  exercises: {
    id: string;
    title: string;
    domain: DomainId;
    domainSource: DomainSource;
    runnable: Runnable;
    requirements: Requirement[];
    tasks: number;
    hintRungs: number;
    verifyBlocks: number;
    solutionBlocks: number;
    bytes: number;
    warnings: string[];
  }[];
  mockExams: {
    id: string;
    questions: number;
    questionsWithSolution: number;
    totalPoints: number;
    missingSolutions: number[];
    warnings: string[];
  }[];
  domainConflicts: { exerciseNumber: number; table: DomainId; checklist: DomainId }[];
  notParsed: {
    item: string;
    detail: string;
    severity: 'info' | 'warning' | 'error';
  }[];
  unparsedSections: { exerciseId: string; title: string; key: SectionKey }[];
  unknownSections: { exerciseId: string; title: string }[];
}
