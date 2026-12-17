/**
 * Public surface of the backend package.
 */

export { loadContent, defaultContentDir, REPO_ROOT, type ContentBundle } from './content.ts';

export { ClusterManager, KIND_NODE_IMAGE, sessionClusterName, type ClusterHandle, type ClusterManagerLike } from './cluster/kind.ts';
export {
  PreviewMockClusterManager,
  createPreviewMockClusterClient,
  createPreviewMockPty,
  PREVIEW_MOCK_NODE_VERSION,
} from './previewMockRunner.ts';
export { createClusterClient, type ClusterClientOptions } from './cluster/client.ts';

export { SessionManager, type Session, type SessionManagerDeps, type CreateSessionOptions } from './sessions.ts';
export { startExam, submitExam, examStatus, MINUTE_MS, type ExamState, type ExamTiming, type SubmitReason } from './exam.ts';
export { setupExercise, type SetupReport, type SetupStepResult, type SettableExercise } from './tasks/setup.ts';

export { buildServer, type ServerDeps } from './server.ts';
export {
  attachTerminal,
  prepareTerminalShell,
  type PtyProcessLike,
  type TerminalShell,
  type TerminalSocket,
} from './terminal.ts';

export { gradeCheckSet, evaluateExpectation, describeExpectation, commandOf } from './grader/engine.ts';
export { checkSetFor, deriveChecks, authoredCheckSet } from './grader/registry.ts';
export type { Check, CheckSet, CheckResult, ClusterClient, Expectation, GradeReport } from './grader/types.ts';

export { examShellBootstrap, EXAM_ALIASES, EXAM_VARS } from './examEnv.ts';
export { createProcessRunner, createRecordedRunner, CommandFailed, type CommandRunner, type CommandResult } from './shell.ts';

export { parseEncryptionKey, encryptToken, decryptToken, randomToken, sha256Hex, sha256Base64Url } from './crypto.ts';
export {
  resolveAuthConfig,
  resolveAllowedCorsOrigin,
  resolveSanitizedPreviewOrigins,
  parseVercelPreviewOrigin,
  isValidReturnTo,
  sanitizeReturnTo,
  hasDriveScope,
  isAllowedCsrfOrigin,
  verifyGoogleIdToken,
  GoogleJwksCache,
  type AuthConfig,
  type AuthEnvInput,
  type FetchLike,
} from './auth/google.ts';
export {
  DRIVE_SNAPSHOT_FILENAME,
  MAX_SNAPSHOT_BYTES,
  SnapshotTooLargeError,
  SnapshotCorruptError,
  isAllowedLearnerStateKey,
  parseAndVerifySnapshot,
  buildSnapshot,
  mergeSnapshotData,
  summarizeSnapshotData,
  type SyncSnapshotV1,
  type SyncSnapshotData,
  type SnapshotSummary,
} from './sync/snapshot.ts';
export {
  KNOWLEDGE_READING_TIME_KEY,
  DEFAULT_KNOWLEDGE_IDLE_TIMEOUT_MS,
  MAX_KNOWLEDGE_ENTRIES,
  MAX_KNOWLEDGE_DAYS,
  defaultKnowledgeReadingTime,
  validateKnowledgeReadingTime,
  mergeKnowledgeReadingTime,
  applyKnowledgeReadingTick,
  parseKnowledgeIdleOverrideMs,
  resolveEffectiveIdleTimeoutMs,
  KnowledgeTimeCapError,
  type KnowledgeIdleTimeoutMs,
  type KnowledgeReadingTime,
  type KnowledgeReadingTimeResponse,
} from './knowledgeTime.ts';
export {
  EXAM_CALENDAR_KEY,
  DEFAULT_COVERAGE_MODE,
  DEFAULT_DAILY_MINUTES,
  MIN_DAILY_MINUTES,
  MAX_DAILY_MINUTES,
  DEFAULT_INCLUDE_WEEKENDS,
  DEFAULT_TARGET_SCORE,
  MIN_TARGET_SCORE,
  MAX_TARGET_SCORE,
  PASSING_SCORE,
  MIN_PLANNER_DATE,
  MAX_PLANNER_DATE,
  MAX_HORIZON_DAYS,
  defaultExamCalendarConfig,
  isRealCalendarDate,
  isValidPlannerDate,
  isValidCoverageMode,
  isValidDailyMinutes,
  isValidIncludeWeekends,
  isValidTargetScore,
  resolvePlannerToday,
  validateExamCalendarConfig,
  normalizeStoredExamCalendarConfig,
  applyExamCalendarPatch,
  mergeExamCalendarConfig,
  buildCalendarPlannerReport,
  computeCalendarPlannerFromStore,
  ExamCalendarValidationError,
  type CoverageMode,
  type CalendarExerciseStatus,
  type OnTrackStatus,
  type ExamCalendarConfig,
  type SelectedPathCoverage,
  type AllExercisesCoverage,
  type CalendarStatusCounts,
  type CalendarMilestoneMarker,
  type CalendarScheduledExercise,
  type CalendarScheduleDay,
  type CalendarExerciseItem,
  type CalendarProjection,
  type CalendarPlannerReport,
} from './calendarPlanner.ts';
export {
  parseTargetScoreQuery,
  buildScorePredictionReport,
  computeScorePredictionFromStore,
  type PredictionConfidence,
  type PassVerdict,
  type ScorePredictionOverall,
  type ScorePredictionMilestone,
  type DomainPrediction,
  type MockExamPrediction,
  type ExercisePrediction,
  type ScoreTopAction,
  type ScorePredictionReport,
} from './scorePrediction.ts';
