/**
 * Wire types for the backend API. Kept hand-written (rather than generated) so
 * the UI never imports backend runtime code — the boundary is plain JSON.
 */

export type DomainId =
  | 'storage'
  | 'troubleshooting'
  | 'workloads-scheduling'
  | 'cluster-architecture'
  | 'services-networking';

export type SubmitReason = 'manual' | 'timeout';

export interface ExamTiming {
  examId: string;
  durationMinutes: number;
  startedAt: number;
  deadline: number;
  submittedAt: number | null;
  submittedReason: SubmitReason | null;
  /** Epoch ms to count down to, anchored to server time. */
  clockDeadline: number;
  remainingMs: number;
  elapsedMs: number;
  expired: boolean;
  submitted: boolean;
  revealedQuestions: number[];
}

export type PrepStepStatus = 'pending' | 'running' | 'ok' | 'failed';

/** One environment-preparation step, mirroring the backend `ExamPrepStepState`. */
export interface PrepStepWire {
  questionNumber: number;
  title: string;
  status: PrepStepStatus;
  /** Failure detail when status === 'failed'. */
  error?: string;
}

/** Mock-exam environment preparation progress. */
export interface ExamPrepWire {
  status: 'running' | 'done';
  startedAt: string;
  finishedAt: string | null;
  /** null until the run finishes. */
  ok: boolean | null;
  steps: PrepStepWire[];
}

export interface SessionView {
  id: string;
  cluster: string;
  context: string;
  createdAt: string;
  /** null while the environment is still being prepared (or for practice sessions). */
  exam: ExamTiming | null;
  /** null for practice sessions and for sessions created without a mock exam. */
  prep: ExamPrepWire | null;
  /** Set when this session is a single-lab practice attempt started from a lab. */
  exerciseNumber: number | null;
  /** Ordered lab numbers when started as a guided Plan Path session. */
  planPath?: number[] | null;
  /** Custom user-assigned title (e.g. for Blank Cluster sessions). */
  title?: string | null;
  /**
   * Lifecycle status. Optional so older `/api/sessions/:id` payloads (and
   * test fixtures) that predate paused sessions still type-check.
   */
  status?: SessionStatus;
  resourceRetention?: ResourceRetentionWire;
  resourceCapacity?: ResourceCapacityWire;
}

export interface ResourceCapacityWire {
  limit: 7;
  used: number;
  available: number;
}

export interface ResourceRetentionWire {
  sessionKind: 'path' | 'standalone';
  retentionHours: 24 | 48;
  status: 'active' | 'scheduled' | 'recycled' | 'unknown';
  lastActivityAt: string | null;
  deletesAt: string | null;
  displayTimeZone: 'Asia/Jakarta';
}

export interface MockExamSummary {
  id: string;
  number: number;
  title: string;
  kubernetesVersion?: string;
  durationMinutes: number;
  questionCount: number;
  passingScore: number;
}

export interface TaskStep {
  marker: string;
  indent: number;
  text: string;
  continuation: string[];
  children: TaskStep[];
}

export interface SolutionBlock {
  lang: string;
  content: string;
  role?: string;
  section?: string;
}

export interface MockQuestion {
  number: number;
  id: string;
  title: string;
  domain: DomainId;
  points: number;
  timeBudgetMinutes?: number;
  prompt: string[];
  taskSteps: TaskStep[];
  contextCommands: string[];
  /** Ordered checklist row titles for the live per-task verification (server-sourced). */
  taskChecks: string[];
  solution?: { prose: string[]; blocks: SolutionBlock[] } | null;
}

export interface MockExamDetail extends MockExamSummary {
  intro: string[];
  questions: MockQuestion[];
}

export interface ExerciseSummary {
  number: number;
  id: string;
  title: string;
  domain: DomainId;
  domainName: string;
  domainWeight: number;
  difficulty?: 'Easy' | 'Medium' | 'Hard';
  estimatedMinutes?: number;
  runnable: 'direct' | 'requires-setup' | 'not-on-kind';
  requirements: string[];
  countsTowardWeight: boolean;
  summary: string;
  hints: { level: number; title: string; items: string[]; prose: string[] }[];
  setupBlocks: SolutionBlock[];
  solution: { summary: string; prose: string[]; blocks: SolutionBlock[] };
  tasks: TaskStep[];
  taskText: string[];
  gotchas: { title?: string; body: string[] }[];
  keyLearning: string[];
  conventions: string[];
  context: string[];
  setupProse: string[];
  verifyBlocks: SolutionBlock[];
  cleanupBlocks: SolutionBlock[];
  resources: string[];
  runnableReason?: string;
  /** Ordered checklist row titles for the live per-task verification (server-sourced). */
  taskChecks: string[];
  /** Authored documentation / reference links from lab front matter. */
  links?: { label: string; href: string }[];
  /** Stable local reference link to the CKA cheatsheet. */
  cheatsheetHref?: string;
}

export interface CheckResultWire {
  id: string;
  title: string;
  passed: boolean;
  weight: number;
  command: string;
  observed: string;
  expected: string;
  hint?: string;
}

export interface GradeReportWire {
  exerciseNumber: number;
  source: 'authored' | 'derived';
  score: number;
  passed: number;
  total: number;
  results: CheckResultWire[];
}

export interface SetupReportWire {
  exerciseNumber: number;
  ok: boolean;
  steps: { command: string; ok: boolean; result: { code: number; stdout: string; stderr: string } }[];
}

/** One task-verification verdict from the backend (`verify-task`). */
export interface TaskVerifyResultWire {
  index: number;
  title: string;
  passed: boolean;
  command: string;
  observed: string;
  expected: string;
  hint?: string;
}

/** One graded exam question's breakdown (server `question_results`). */
export interface QuestionResultWire {
  questionNumber: number;
  points: number;
  awarded: number;
  score: number;
  passed: boolean;
  report: GradeReportWire;
  suggestion: string;
}

/** Summary row in the History list (newest first). */
export interface HistoryEntry {
  id: string;
  kind: 'exam' | 'exercise';
  title: string;
  domain: string | null;
  score: number | null;
  passed: boolean;
  durationMs: number | null;
  submittedAt: string;
  /** The lab this practice attempt graded; null for exam attempts. */
  exerciseNumber: number | null;
}

/** Full attempt detail for the History detail screen. */
export interface HistoryDetail {
  id: string;
  kind: 'exam' | 'exercise';
  examId: string | null;
  exerciseNumber: number | null;
  title: string;
  domain: string | null;
  score: number | null;
  passed: boolean;
  durationMs: number | null;
  startedAt: string | null;
  submittedAt: string;
  detail: unknown;
  questionResults: QuestionResultWire[];
}

/** What the server says about a task right now. */
export type TaskSystemState = 'unknown' | 'checking' | 'correct' | 'incorrect';

/** UI state of one checklist row, derived from server verdicts + position. */
export type TaskRowState = 'locked' | 'idle' | 'checking' | 'passed' | 'failed';

/** One Asia/Shanghai calendar day of tracked study activity (from the backend). */
export interface DayActivity {
  /** `YYYY-MM-DD` in Asia/Shanghai. */
  date: string;
  /** Tracked study minutes that day (summed attempt durations). */
  minutes: number;
}

// ---- Pre-built study paths (engine-backed; served as plain JSON) ----------

/** Self-assessment profile powering readiness + path choice (persisted). */
export interface LearnerProfileWire {
  /** Self-score 0-10 per domain; a domain left out is treated as unscored. */
  domainScores?: Partial<Record<DomainId, number>>;
  /** Hours the learner has left before the exam (drives the cram paths). */
  hoursRemaining?: number;
}

/** One of the five pre-built paths as listed on the Start screen. */
export interface StudyPathSummary {
  id: string;
  number: number;
  title: string;
  condition: string;
  /** Human timeline, e.g. `45-50 hours over 5 weeks`. null when untimed. */
  timeline: string | null;
  /** Number of labelled steps the path ships. */
  stepCount: number;
  /** Domains this path touches (derived from its concrete labs). */
  focusDomains: DomainId[];
  /** Total estimated time across its recommended labs. */
  totalMinutes: number;
}

/** One domain-segment of a laid-out path (the engine's ordering). */
export interface PathSegmentWire {
  domain: DomainId;
  domainName: string;
  domainWeight: number;
  exercises: number[];
  notes: string[];
}

/** A pre-built path laid out for a learner, ready to render + track. */
export interface StudyPathView {
  pathId: string;
  pathTitle: string;
  custom: boolean;
  timeline: string | null;
  /** The doc's condition this path matched, or a generated description. */
  matchedCondition: string | null;
  reasons: string[];
  focusDomains: DomainId[];
  segments: PathSegmentWire[];
  readiness: 'ready' | 'borderline' | 'not-ready' | 'unknown';
}

/** Which path the learner is on + which labs they've checked off. */
export interface PathProgressWire {
  pathId: string | null;
  /** Exercise numbers the learner marked done on the active path. */
  done: number[];
}

// ---- Durable practice sessions ---------------------------------------------

/** Lifecycle of a persisted practice session (paused is durable/resumable). */
export type SessionStatus =
  | 'preparing'
  | 'running'
  | 'paused'
  | 'grading'
  | 'completed'
  | 'failed'
  | 'interrupted';

/** One row of the Practice list (`GET /api/sessions`, newest activity first). */
export interface SessionSummaryWire {
  id: string;
  clusterName: string | null;
  clusterContext?: string | null;
  kind: 'exam' | 'exercise';
  exerciseNumber: number | null;
  planPath?: number[] | null;
  title?: string | null;
  status: SessionStatus;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
  resourceRetention: ResourceRetentionWire;
  resourceCapacity: ResourceCapacityWire;
}

/** `GET /api/sessions` payload. */
export interface SessionListWire {
  sessions: SessionSummaryWire[];
}

/** One session in the Usage aggregate (status + duration bookkeeping). */
export interface UsageSessionWire {
  id: string;
  kind: 'exam' | 'exercise';
  exerciseNumber: number | null;
  domain: string | null;
  status: SessionStatus;
  clusterName: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
  durationMs: number | null;
}

/** `/api/usage` aggregate — no duplicated counters, derived server-side. */
export interface UsageSummary {
  sessions: UsageSessionWire[];
  totals: {
    sessions: number;
    activeMinutes: number;
    attempts: number;
    examHours: number;
    practiceHours: number;
    knowledgeMinutes?: number;
    knowledgeHours?: number;
  };
  activities: { date: string; minutes: number; total: number }[];
}

/** Allowed idle auto-pause thresholds (5m or 10m) for the Knowledge Reading timer. */
export type KnowledgeIdleTimeoutMs = 300000 | 600000;

/** Persisted Knowledge Reading timer state (`GET/POST/PATCH /api/study/knowledge-time*`). */
export interface KnowledgeReadingTime {
  totalMs: number;
  byEntryMs: Record<string, number>;
  byDayMs: Record<string, number>;
  idleTimeoutMs: KnowledgeIdleTimeoutMs;
  effectiveIdleTimeoutMs: number;
  updatedAt: string | null;
}

/** Per-day labs attempted/passed pair from `/api/insight`. */
export interface InsightTrendPoint {
  date: string;
  labsAttempted: number;
  labsPassed: number;
}

/** One lab ranked by completion percentage (descending). */
export interface InsightLabOrder {
  exerciseNumber: number;
  title?: string;
  percent: number;
  passed: number;
  attempts: number;
}

/** One domain row: official weight vs. actual practice share. */
export interface InsightDomainBreakdown {
  domain: DomainId | null;
  officialWeight: number;
  attempts: number;
  hours: number;
  practiceShare: number;
  selfScore: number | null;
}

/** One weak domain, ranked by `(10 - selfScore) * officialWeight` desc. */
export interface InsightWeakDomain {
  domain: DomainId;
  rank: number;
}

/** Next-action note for one weak domain, derived from strategy + failed tasks. */
export interface InsightStudyFocus {
  domain: DomainId;
  note: string;
}

/** One "what should I do next" item. */
export interface InsightChecklistItem {
  title: string;
  detail?: string;
  percent: number;
  done: boolean;
}

/** `/api/insight` payload (aggregate over attempts + sessions + profile). */
export interface InsightReport {
  trend: InsightTrendPoint[];
  labOrder: InsightLabOrder[];
  domainBreakdown: InsightDomainBreakdown[];
  weakDomains: InsightWeakDomain[];
  studyFocus: InsightStudyFocus[];
  checklist: InsightChecklistItem[];
}

/** Which parts of the persisted workspace a destructive reset clears. */
export type ResetScope = 'all' | 'plan' | 'history' | 'sessions';

/** Result of `POST /api/admin/reset`. */
export interface ResetResult {
  applied: string[];
  counts: Record<string, number>;
  warnings?: string[];
}


export interface MappingItem {
  kind: 'practice' | 'mock';
  id: string;
  number: number;
  title: string;
  domain: DomainId;
  topic: string;
  attempts: number;
  passed: number;
  completionPercent: number;
  done: boolean;
}

export interface MappingTopicGroup {
  topic: string;
  items: MappingItem[];
  practiceCount: number;
  practicePassed: number;
  mockCount: number;
  mockPassed: number;
  completionPercent: number;
  done: boolean;
}

export interface MappingDomainGroup {
  domain: DomainId;
  officialWeight: number;
  topics: MappingTopicGroup[];
  practiceCount: number;
  practicePassed: number;
  practiceCompletionPercent: number;
  mockCount: number;
  mockPassed: number;
  mockCompletionPercent: number;
  completionPercent: number;
}

export interface MappingReport {
  summary: {
    overallCompletionPercent: number;
    domainsCovered: number;
    totalDomains: number;
    practicePassed: number;
    practiceTotal: number;
    practiceCompletionPercent: number;
    mockPassed: number;
    mockTotal: number;
    mockCompletionPercent: number;
  };
  domains: MappingDomainGroup[];
}

export interface ChangelogResponse {
  content: string;
}

// ---- Google Login & Drive Progress Sync ------------------------------------

export type DriveSyncStatus = 'idle' | 'syncing' | 'synced' | 'error';

export type DriveSyncStrategy = 'upload_local' | 'restore_drive' | 'merge';

export type DriveSyncDirection = 'merge' | 'push' | 'pull';

export type GoogleAuthScope = 'profile' | 'drive';

export interface AuthUserWire {
  id: string;
  email: string;
  name: string | null;
  pictureUrl: string | null;
}

export interface DriveSyncStateWire {
  scopeGranted: boolean;
  enabled: boolean;
  autoSync: boolean;
  lastSyncedAt: string | null;
  lastStatus: DriveSyncStatus;
  lastError: string | null;
  syncDebounceMs?: number;
}

export interface AuthSessionWire {
  configured: boolean;
  authenticated: boolean;
  user: AuthUserWire | null;
  drive: DriveSyncStateWire;
  previewBypassAvailable?: boolean;
  isPreviewBypass?: boolean;
  /** Track B locked session fields (optional for backwards compatibility). */
  authMode?: 'google' | 'neon' | 'preview' | 'anonymous' | 'local';
  neonAuthConfigured?: boolean;
  labAccessApproved?: boolean;
  labAccessReason?: string | null;
}

export interface DriveLocalSummaryWire {
  attempts: number;
  completedExercises: number;
  knowledgeRead: number;
  hasProfile: boolean;
  lastUpdatedAt: string | null;
}

export interface DriveRemoteSummaryWire {
  driveFileId: string;
  attempts: number;
  completedExercises: number;
  knowledgeRead: number;
  hasProfile: boolean;
  exportedAt: string;
}

export interface DrivePreviewWire {
  hasLocalData: boolean;
  hasRemoteData: boolean;
  conflict: boolean;
  recommendedStrategy: DriveSyncStrategy;
  localSummary: DriveLocalSummaryWire;
  remoteSummary: DriveRemoteSummaryWire | null;
}

export interface ClientLocalStoragePayload {
  theme: 'dark' | 'light';
  updatedAt: string;
}

export interface DriveSyncSummaryWire {
  attempts: number;
  completedExercises: number;
  knowledgeRead: number;
}

export interface DriveInitRequest {
  strategy: DriveSyncStrategy;
  clientLocalStorage: ClientLocalStoragePayload;
}

export interface DriveInitResponse {
  ok: true;
  strategyApplied: string;
  driveFileId: string;
  syncedAt: string;
  summary: DriveSyncSummaryWire;
  clientLocalStorage: { theme: 'dark' | 'light' };
}

export interface DriveSyncRequest {
  direction: DriveSyncDirection;
  clientLocalStorage: ClientLocalStoragePayload;
}

export interface DriveSyncResponse {
  ok: true;
  syncedAt: string;
  summary: DriveSyncSummaryWire;
  clientLocalStorage: { theme: 'dark' | 'light' };
}

export interface DriveSyncSettingsPatch {
  enabled?: boolean;
  autoSync?: boolean;
}

export type WorkspaceSyncStatus = 'restoring' | 'synced' | 'syncing' | 'error' | 'blocked';
export interface WorkspacePreflightResponse {
  ok: true;
  status: 'ready';
  revision: string | null;
  fileCount: number;
  byteCount: number;
}
export interface WorkspaceRestoreResponse {
  ok: true;
  restoredFileCount: number;
  byteCount: number;
  revision: string | null;
  status: 'synced';
}
export interface WorkspaceSyncResponse {
  ok: true;
  revision: string;
  syncedAt: string;
  fileCount: number;
  byteCount: number;
  status: 'synced';
}
export interface WorkspaceConflict {
  path: string;
  local: { sha256: string; modifiedAt: string } | null;
  drive: { sha256: string; modifiedAt: string } | null;
}

// ---- Calendar Planner Exam & Score Prediction ------------------------------

export type CoverageMode = 'selected_path' | 'all_exercises';
export type CalendarExerciseStatus =
  | 'completed'
  | 'in_progress'
  | 'need_to_improve'
  | 'backlog';
export type OnTrackStatus = 'on_track' | 'tight' | 'at_risk' | 'unscheduled';

export interface ExamCalendarConfig {
  exam1Date: string | null;
  killerShDate: string | null;
  coverageMode: CoverageMode;
  dailyMinutes: number; // 15..480
  includeWeekends: boolean;
  targetScore: number; // 66..100
  updatedAt: string | null;
}

export type ExamCalendarConfigPatch = Partial<
  Pick<
    ExamCalendarConfig,
    | 'exam1Date'
    | 'killerShDate'
    | 'coverageMode'
    | 'dailyMinutes'
    | 'includeWeekends'
    | 'targetScore'
  >
>;

export interface CalendarPlannerExercise {
  number: number;
  title: string;
  domain: string;
  domainName: string;
  difficulty: string;
  inSelectedPath: boolean;
  status: CalendarExerciseStatus;
  latestScore: number | null;
  estimatedMinutes: number;
  scheduledDate: string | null;
}

export interface CalendarPlannerScheduleExercise {
  number: number;
  title: string;
  domain: string;
  status: CalendarExerciseStatus;
  estimatedMinutes: number;
}

export interface CalendarPlannerScheduleDay {
  date: string;
  label: string;
  milestone: string | null;
  allocatedMinutes: number;
  budgetMinutes: number;
  exercises: CalendarPlannerScheduleExercise[];
}

export interface CalendarPlannerReport {
  today: string;
  config: ExamCalendarConfig;
  selectedPath: {
    id: string;
    title: string;
    totalExercises: number;
    completedCount: number;
    coveragePercent: number;
  };
  allCoverage: {
    totalExercises: number;
    completedCount: number;
    coveragePercent: number;
  };
  statusCounts: {
    completed: number;
    inProgress: number;
    needToImprove: number;
    backlog: number;
  };
  projection: {
    totalRemainingMinutes: number;
    projectedCompletionDate: string | null;
    daysUntilKillerSh: number | null;
    daysUntilExam1: number | null;
    requiredDailyMinutesForKillerSh: number | null;
    requiredDailyMinutesForExam1: number | null;
    onTrackStatus: OnTrackStatus;
  };
  exercises: CalendarPlannerExercise[];
  schedule: CalendarPlannerScheduleDay[];
}

export type ScorePredictionConfidence = 'low' | 'medium' | 'high';
export type ScorePredictionVerdict = 'likely_pass' | 'borderline' | 'at_risk';

export interface ScorePredictionMilestone {
  label: string;
  date: string | null;
  predictedScore: number;
  deltaFromToday: number;
}

export interface ScorePredictionDomain {
  domain: string;
  domainName: string;
  officialWeight: number;
  currentScore: number;
  projectedScore: number;
  attempts: number;
  mockQuestionsGraded: number;
  selfScore: number | null;
  status: string;
}

export interface ScorePredictionMockExam {
  examId: string;
  title: string;
  passingScore: number;
  latestActualScore: number | null;
  predictedCurrentScore: number;
  predictedGoalScore: number;
  passVerdict: ScorePredictionVerdict;
}

export interface ScorePredictionExercise {
  exerciseNumber: number;
  title: string;
  domain: string;
  status: CalendarExerciseStatus;
  latestActualScore: number | null;
  predictedCurrentScore: number;
  predictedGoalScore: number;
  estimatedImpactPoints: number;
}

export interface ScorePredictionAction {
  kind: 'exercise' | 'mock';
  id: string;
  exerciseNumber?: number;
  examId?: string;
  title: string;
  domain: string;
  reason: string;
  estimatedGainPoints: number;
}

export interface ScorePredictionReport {
  generatedAt: string;
  passingScore: number;
  targetScore: number;
  confidence: ScorePredictionConfidence;
  confidenceNote: string;
  overall: {
    currentExamScore: number;
    projectedExamScore: number;
    currentExerciseAvg: number;
    projectedExerciseAvg: number;
    passVerdict: ScorePredictionVerdict;
    gapToPass: number;
    gapToTarget: number;
  };
  milestones: ScorePredictionMilestone[];
  domains: ScorePredictionDomain[];
  mockExams: ScorePredictionMockExam[];
  exercises: ScorePredictionExercise[];
  topActions: ScorePredictionAction[];
}
