/**
 * Typed fetch client for the backend. Every call goes through `request`, which
 * turns a non-2xx response into an ApiRequestError preferring the server's
 * human-readable `{ message }` over `{ error }` while preserving the machine
 * error code on `error.code`.
 */

import type {
  AuthSessionWire,
  CalendarPlannerReport,
  ChangelogResponse,
  CoverageMode,
  DayActivity,
  DriveInitRequest,
  DriveInitResponse,
  DrivePreviewWire,
  DriveSyncRequest,
  DriveSyncResponse,
  DriveSyncSettingsPatch,
  DriveSyncStateWire,
  ExamCalendarConfigPatch,
  ExamPrepWire,
  ExamTiming,
  ExerciseSummary,
  GoogleAuthScope,
  GradeReportWire,
  HistoryDetail,
  HistoryEntry,
  InsightReport,
  KnowledgeIdleTimeoutMs,
  KnowledgeReadingTime,
  LearnerProfileWire,
  MappingReport,
  MockExamDetail,
  MockExamSummary,
  PathProgressWire,
  QuestionResultWire,
  ResetResult,
  ResetScope,
  ScorePredictionReport,
  SessionListWire,
  SessionStatus,
  SessionView,
  SetupReportWire,
  SolutionBlock,
  StudyPathSummary,
  StudyPathView,
  SubmitReason,
  TaskVerifyResultWire,
  UsageSummary,
} from './types.ts';

export class ApiRequestError extends Error {
  readonly status: number;
  /** Optional machine-readable error code from the server's `{ error }` payload. */
  readonly code?: string;
  /** Set when the backend no longer knows the session (it restarted). */
  sessionsLost = false;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.code = code;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(apiUrl(path), {
    credentials: 'include',
    headers: init?.body ? { 'content-type': 'application/json' } : undefined,
    ...init,
  });

  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text) as unknown;
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    const obj =
      payload && typeof payload === 'object'
        ? (payload as { message?: unknown; error?: unknown })
        : null;
    const rawMessage =
      obj && typeof obj.message === 'string' && obj.message.trim().length > 0
        ? obj.message.trim()
        : null;
    const rawError =
      obj && 'error' in obj && obj.error !== undefined && obj.error !== null && String(obj.error).trim().length > 0
        ? String(obj.error).trim()
        : null;
    const code = rawError ?? undefined;
    const statusText = response.statusText?.trim();
    const statusFallback = statusText
      ? `request failed (${response.status} ${statusText})`
      : `request failed (${response.status})`;
    const message = rawMessage ?? rawError ?? statusFallback;

    // The backend keeps sessions in memory: a restart makes every held session
    // id 404. The flag lets the screen start over instead of ticking at zero.
    if (response.status === 404 && response.headers.has('x-sessions-since-restart')) {
      const error = new ApiRequestError(message, response.status, code);
      error.sessionsLost = true;
      throw error;
    }
    throw new ApiRequestError(message, response.status, code);
  }

  return payload as T;
}

type RuntimeEnv = { VITE_API_BASE_URL?: string; VITE_WS_BASE_URL?: string };

export function validateBaseUrl(value: string, kind: 'api' | 'ws'): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`Invalid ${kind.toUpperCase()} base URL configuration.`); }
  const protocol = kind === 'api' ? 'https:' : 'wss:';
  if (url.protocol !== protocol || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error(`${kind.toUpperCase()} base URL must use ${protocol.slice(0, -1).toUpperCase()} and contain no credentials, query, or fragment.`);
  }
  return value.trim().replace(/\/+$/, '');
}

export function configuredBaseUrl(value: string | undefined, kind: 'api' | 'ws', production: boolean): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    if (production) throw new Error(`Missing production ${kind.toUpperCase()} base URL configuration.`);
    return '';
  }
  return validateBaseUrl(trimmed, kind);
}

function runtimeEnv(): RuntimeEnv {
  return (import.meta as ImportMeta & { env?: RuntimeEnv }).env ?? {};
}

function configuredApiBase(): string {
  return configuredBaseUrl(runtimeEnv().VITE_API_BASE_URL, 'api', Boolean(import.meta.env?.PROD));
}

function configuredWsBase(): string {
  const configured = configuredBaseUrl(runtimeEnv().VITE_WS_BASE_URL, 'ws', Boolean(import.meta.env?.PROD));
  if (configured) return configured;
  if (typeof window === 'undefined') return '';
  return `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}`;
}

const PRODUCTION_ORIGIN = 'https://cka-simulator.duckdns.org';
const PREVIEW_ORIGINS = new Set([
  'https://cka-sigma.vercel.app',
  'https://v0-cka-simulator.vercel.app',
]);

function browserOrigin(): string {
  return typeof window === 'undefined' ? 'http://localhost:5173' : window.location.origin;
}

export type WebRuntime = 'production' | 'preview' | 'local';

/** Resolve the only API origins the frontend is allowed to use. */
export function runtimeOrigin(currentOrigin = browserOrigin()): string {
  const origin = currentOrigin.replace(/\/$/, '');
  if (origin === PRODUCTION_ORIGIN) return PRODUCTION_ORIGIN;
  if (PREVIEW_ORIGINS.has(origin)) return origin;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin;
  throw new Error(`Unsupported frontend origin: ${origin}`);
}

export function runtimeEnvironment(currentOrigin = browserOrigin()): WebRuntime {
  const origin = runtimeOrigin(currentOrigin);
  if (origin === PRODUCTION_ORIGIN) return 'production';
  if (PREVIEW_ORIGINS.has(origin)) return 'preview';
  return 'local';
}

export function apiUrl(path: string, currentOrigin = browserOrigin()): string {
  const base = configuredApiBase() || (runtimeEnvironment(currentOrigin) === 'local' ? '' : runtimeOrigin(currentOrigin));
  if (runtimeEnvironment(currentOrigin) === 'local') return path.startsWith('/') ? path : `/${path}`;
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

export interface TerminalTicketResponse {
  ticket: string;
}

/** First WebSocket frame: ticket only, before any resize/input frames. */
export function terminalTicketFrame(ticket: string): string {
  if (!ticket) throw new Error('Terminal ticket is required');
  return JSON.stringify({ type: 'ticket', ticket });
}

/** Request a one-use ticket for an owned session; the ticket is never persisted. */
export function requestTerminalTicket(sessionId: string): Promise<TerminalTicketResponse> {
  return request<TerminalTicketResponse>(
    `/api/production/sessions/${encodeURIComponent(sessionId)}/terminal-ticket`,
    {
      method: 'POST',
      body: JSON.stringify({ runner: runtimeEnvironment() === 'preview' ? 'mock' : 'production' }),
    },
  );
}

export function listMockExams(): Promise<MockExamSummary[]> {
  return request<MockExamSummary[]>('/api/mock-exams');
}

export function getMockExam(id: string, options: { withSolutions?: boolean } = {}): Promise<MockExamDetail> {
  const suffix = options.withSolutions ? '?solutions=1' : '';
  return request<MockExamDetail>(`/api/mock-exams/${encodeURIComponent(id)}${suffix}`);
}

export function createSession(
  body: { examId?: string; durationMinutes?: number; exerciseNumber?: number; planPath?: number[] } = {},
): Promise<SessionView> {
  return request<SessionView>('/api/sessions', { method: 'POST', body: JSON.stringify(body) });
}

export function getSession(id: string): Promise<SessionView> {
  return request<SessionView>(`/api/sessions/${encodeURIComponent(id)}`);
}

export interface PrepResponse {
  sessionId: string;
  prep: ExamPrepWire | null;
  exam: ExamTiming | null;
}

/** Poll environment-preparation progress for a session. */
export function getPrep(sessionId: string): Promise<PrepResponse> {
  return request<PrepResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/prep`);
}

export function destroySession(id: string): Promise<{ deleted: boolean }> {
  return request<{ deleted: boolean }>(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// ---- Durable practice sessions --------------------------------------------

/** All persisted sessions, newest activity first (`GET /api/sessions`). */
export function listSessions(filter?: {
  kind?: 'exam' | 'exercise';
  status?: SessionStatus[];
}): Promise<SessionListWire> {
  const params = new URLSearchParams();
  if (filter?.kind) params.set('kind', filter.kind);
  if (filter?.status && filter.status.length > 0) params.set('status', filter.status.join(','));
  const query = params.toString();
  return request<SessionListWire>(query ? `/api/sessions?${query}` : '/api/sessions');
}

/** Detach the terminal but keep workloads alive (`POST /api/sessions/:id/pause`). */
export function updateSessionExercise(id: string, exerciseNumber: number): Promise<SessionView> {
  return request<SessionView>(`/api/sessions/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ exerciseNumber }),
  });
}

export function pauseSession(id: string): Promise<SessionView> {
  return request<SessionView>(`/api/sessions/${encodeURIComponent(id)}/pause`, { method: 'POST' });
}

/** Re-attach the terminal to the same cluster (`POST /api/sessions/:id/resume`). */
export function resumeSession(id: string): Promise<SessionView> {
  return request<SessionView>(`/api/sessions/${encodeURIComponent(id)}/resume`, { method: 'POST' });
}

// ---- Usage, insight & admin reset -----------------------------------------

/** Aggregated study usage (totals + per-day activity). */
export function getUsage(): Promise<UsageSummary> {
  return request<UsageSummary>('/api/usage');
}

/** Aggregated analytics: trend, lab completion, domain breakdown, focus. */
export function getInsight(): Promise<InsightReport> {
  return request<InsightReport>('/api/insight');
}

/** Destructive, scope-limited reset of persisted workspace data. */
export function resetState(scopes: ResetScope[]): Promise<ResetResult> {
  return request<ResetResult>('/api/admin/reset', { method: 'POST', body: JSON.stringify({ scopes }) });
}

export interface AdminClusterItem {
  name: string;
  sessionId: string | null;
  status: string;
  dockerState?: string;
}

export function listAdminClusters(prefix = 'cka-*'): Promise<{ clusters: AdminClusterItem[] }> {
  return request<{ clusters: AdminClusterItem[] }>(
    `/api/admin/clusters?prefix=${encodeURIComponent(prefix)}`,
  );
}

export function attachCluster(name: string): Promise<SessionView> {
  return request<SessionView>(`/api/admin/clusters/${encodeURIComponent(name)}/attach`, {
    method: 'POST',
  });
}

export function stopCluster(name: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/admin/clusters/${encodeURIComponent(name)}/stop`, {
    method: 'POST',
  });
}

export function startCluster(name: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/admin/clusters/${encodeURIComponent(name)}/start`, {
    method: 'POST',
  });
}

export function deleteCluster(name: string): Promise<{ removed: string[]; warnings: string[] }> {
  return request<{ removed: string[]; warnings: string[] }>(
    `/api/admin/clusters/${encodeURIComponent(name)}/delete`,
    { method: 'POST' },
  );
}

export function cleanupClusters(
  prefix = 'cka-*',
  names?: string[],
): Promise<{ removed: string[]; warnings: string[] }> {
  return request<{ removed: string[]; warnings: string[] }>('/api/admin/cleanup-clusters', {
    method: 'POST',
    body: JSON.stringify({ prefix, names }),
  });
}

export interface SubmitExamResult {
  sessionId: string;
  exam: ExamTiming;
  alreadySubmitted: boolean;
  attemptId: string | null;
  score: number;
  passingScore: number;
  passed: boolean;
  questionResults: QuestionResultWire[];
}

/**
 * Submit an exam. The backend grades **every** question server-side and returns
 * the full breakdown, so the caller renders results from this response directly.
 */
export function submitExam(id: string, reason: SubmitReason): Promise<SubmitExamResult> {
  return request<SubmitExamResult>(
    `/api/sessions/${encodeURIComponent(id)}/submit`,
    { method: 'POST', body: JSON.stringify({ reason }) },
  );
}

/**
 * The graded review for an exam that was already submitted (a reload of the
 * attempt). Same payload as `submitExam`'s response.
 */
export function getSubmittedExam(id: string): Promise<SubmitExamResult> {
  return request<SubmitExamResult>(`/api/sessions/${encodeURIComponent(id)}/submit`);
}

/** WebSocket URL for the interactive terminal of a session. */
export function terminalUrl(sessionId: string, currentOrigin = browserOrigin()): string {
  const base = configuredWsBase() || (runtimeEnvironment(currentOrigin) === 'local' ? `${currentOrigin.replace(/^http/, 'ws')}` : runtimeOrigin(currentOrigin).replace(/^http/, 'ws'));
  return `${base}/ws/terminal?session=${encodeURIComponent(sessionId)}`;
}

export function listExercises(): Promise<ExerciseSummary[]> {
  return request<ExerciseSummary[]>('/api/exercises');
}

export function setupExercise(sessionId: string, exerciseNumber: number): Promise<SetupReportWire> {
  return request<SetupReportWire>(`/api/sessions/${encodeURIComponent(sessionId)}/setup`, {
    method: 'POST',
    body: JSON.stringify({ exerciseNumber }),
  });
}

export function gradeExercise(sessionId: string, exerciseNumber: number): Promise<GradeReportWire> {
  return request<GradeReportWire>(`/api/sessions/${encodeURIComponent(sessionId)}/grade`, {
    method: 'POST',
    body: JSON.stringify({ exerciseNumber }),
  });
}

/** Grade a single mock-exam question against the live cluster state. */
export function gradeExam(sessionId: string, questionNumber: number): Promise<GradeReportWire> {
  return request<GradeReportWire>(`/api/sessions/${encodeURIComponent(sessionId)}/grade`, {
    method: 'POST',
    body: JSON.stringify({ questionNumber }),
  });
}

/** Reveal a mock-exam question's solution after it has been submitted. */
export function revealAnswer(
  sessionId: string,
  questionNumber: number,
): Promise<{
  sessionId: string;
  exam: ExamTiming;
  questionNumber: number;
  solution: { prose: string[]; blocks: SolutionBlock[] } | null;
}> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/reveal`, {
    method: 'POST',
    body: JSON.stringify({ questionNumber }),
  });
}

/** Run one task check against the live cluster (Precheck and Check task both use it). */
export function verifyTask(
  sessionId: string,
  target: { questionNumber?: number; exerciseNumber?: number; index: number },
): Promise<TaskVerifyResultWire> {
  return request<TaskVerifyResultWire>(`/api/sessions/${encodeURIComponent(sessionId)}/verify-task`, {
    method: 'POST',
    body: JSON.stringify(target),
  });
}

/** Persisted attempt history, newest first. Optional kind filter. */
export function listHistory(kind?: 'exam' | 'exercise'): Promise<HistoryEntry[]> {
  const query = kind ? `?kind=${kind}` : '';
  return request<HistoryEntry[]>(`/api/history${query}`);
}

/** Full attempt detail (exam breakdown with suggestions, or exercise summary). */
export function getHistoryDetail(id: string): Promise<HistoryDetail> {
  return request<HistoryDetail>(`/api/history/${encodeURIComponent(id)}`);
}

/** Per-day study activity (Asia/Shanghai) powering the attendance dashboard. */
export function getAttendance(): Promise<{ days: DayActivity[] }> {
  return request<{ days: DayActivity[] }>('/api/attendance');
}

/** A lab's persisted progress: its free-text note and the elapsed timer. */
export interface LabProgress {
  note: string;
  elapsedMs: number;
}

/** The lab's persisted progress (note + elapsed timer); zeroes when unset. */
export function getLabProgress(sessionId: string, exerciseNumber: number): Promise<LabProgress> {
  return request<LabProgress>(labProgressPath(sessionId, exerciseNumber));
}

/** Save a lab's note and/or elapsed timer (server merges with what is stored). */
export function saveLabProgress(
  sessionId: string,
  exerciseNumber: number,
  patch: { note?: string; elapsedMs?: number },
): Promise<LabProgress> {
  return request<LabProgress>(labProgressPath(sessionId, exerciseNumber), {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
}

function labProgressPath(sessionId: string, exerciseNumber: number): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/labs/${encodeURIComponent(exerciseNumber)}/progress`;
}

// ---- Pre-built study paths -------------------------------------------------

/** The five pre-built paths (engine-backed) with focus domains + total time. */
export function listStudyPaths(): Promise<StudyPathSummary[]> {
  return request<StudyPathSummary[]>('/api/study/paths');
}

/** One path laid out for the learner; omit pathId to let the engine auto-pick. */
export function getStudyPlan(pathId?: string): Promise<StudyPathView> {
  const query = pathId ? `?pathId=${encodeURIComponent(pathId)}` : '';
  return request<StudyPathView>(`/api/study/plan${query}`);
}

/** The learner's self-assessment profile (domain scores, hours remaining). */
export function getStudyProfile(): Promise<{ profile: LearnerProfileWire }> {
  return request<{ profile: LearnerProfileWire }>('/api/study/profile');
}

/** Save the learner's self-assessment profile. */
export function saveStudyProfile(profile: LearnerProfileWire): Promise<{ profile: LearnerProfileWire }> {
  return request<{ profile: LearnerProfileWire }>('/api/study/profile', {
    method: 'PUT',
    body: JSON.stringify(profile),
  });
}

/** The active path + which labs the learner checked off. */
export function getStudyProgress(): Promise<{ progress: PathProgressWire }> {
  return request<{ progress: PathProgressWire }>('/api/study/progress');
}

/** Save the active path + the set of labs checked off. */
export function saveStudyProgress(progress: PathProgressWire): Promise<{ progress: PathProgressWire }> {
  return request<{ progress: PathProgressWire }>('/api/study/progress', {
    method: 'PUT',
    body: JSON.stringify(progress),
  });
}

export function getMappingReport(): Promise<MappingReport> {
  return request<MappingReport>('/api/study/mapping');
}

export function getChangelog(): Promise<ChangelogResponse> {
  return request<ChangelogResponse>('/api/changelog');
}


export function getKnowledgeRead(): Promise<{ readIds: string[] }> {
  return request<{ readIds: string[] }>('/api/study/knowledge-read');
}

export function setKnowledgeRead(readIds: string[]): Promise<{ readIds: string[] }> {
  return request<{ readIds: string[] }>('/api/study/knowledge-read', {
    method: 'PUT',
    body: JSON.stringify({ readIds }),
  });
}

export function getKnowledgeTime(): Promise<KnowledgeReadingTime> {
  return request<KnowledgeReadingTime>('/api/study/knowledge-time');
}

export function tickKnowledgeTime(
  body: { deltaMs: number; entryId: string; day: string },
  options: { keepalive?: boolean } = {},
): Promise<KnowledgeReadingTime> {
  return request<KnowledgeReadingTime>('/api/study/knowledge-time/tick', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    ...(options.keepalive ? { keepalive: true } : {}),
  });
}

export function updateKnowledgeTimeSettings(
  idleTimeoutMs: KnowledgeIdleTimeoutMs,
): Promise<KnowledgeReadingTime> {
  return request<KnowledgeReadingTime>('/api/study/knowledge-time/settings', {
    method: 'PATCH',
    body: JSON.stringify({ idleTimeoutMs }),
  });
}

export function pauseAllSessions(): Promise<{ pausedIds: string[] }> {
  return request<{ pausedIds: string[] }>('/api/admin/pause-all', { method: 'POST' });
}

export function createBlankCluster(
  title?: string,
): Promise<{ id: string; name: string; context: string; kubeconfig: string; title: string }> {
  return request<{ id: string; name: string; context: string; kubeconfig: string; title: string }>(
    '/api/admin/blank-cluster',
    {
      method: 'POST',
      body: JSON.stringify({ title }),
    },
  );
}

export interface PrerequisiteCheck {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface PrerequisitesResponse {
  checks: PrerequisiteCheck[];
  checkedAt: string;
}

export function getPrerequisites(): Promise<PrerequisitesResponse> {
  return request<PrerequisitesResponse>('/api/prerequisites');
}

// ---- Google Login & Drive Progress Sync ------------------------------------

function normalizeRelativeReturnTo(returnTo?: string): string {
  if (!returnTo || !returnTo.startsWith('/') || returnTo.startsWith('//')) {
    return '/#settings';
  }
  return returnTo;
}

/** Build the same-origin OAuth start URL for a full-page browser redirect. */
export function buildGoogleAuthStartUrl(scope: GoogleAuthScope, returnTo?: string): string {
  const params = new URLSearchParams({
    scope,
    returnTo: normalizeRelativeReturnTo(returnTo),
  });
  return `/api/auth/google/start?${params.toString()}`;
}

/** Begin Google OAuth via full-page navigation (never fetch/XHR). */
export function startGoogleAuth(scope: GoogleAuthScope, returnTo?: string): void {
  window.location.assign(buildGoogleAuthStartUrl(scope, returnTo));
}

export function getAuthSession(): Promise<AuthSessionWire> {
  return request<AuthSessionWire>('/api/auth/session');
}

export function logoutAuth(): Promise<{ ok: true }> {
  return request<{ ok: true }>('/api/auth/logout', { method: 'POST' });
}

export function getDriveSyncPreview(): Promise<DrivePreviewWire> {
  return request<DrivePreviewWire>('/api/sync/drive/preview');
}

export function initDriveSync(body: DriveInitRequest): Promise<DriveInitResponse> {
  return request<DriveInitResponse>('/api/sync/drive/init', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function runDriveSync(body: DriveSyncRequest): Promise<DriveSyncResponse> {
  return request<DriveSyncResponse>('/api/sync/drive/sync', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function updateDriveSyncSettings(
  patch: DriveSyncSettingsPatch,
): Promise<{ ok: true; drive: DriveSyncStateWire }> {
  return request<{ ok: true; drive: DriveSyncStateWire }>('/api/sync/drive/settings', {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function deleteDriveRemoteBackup(): Promise<{ ok: true; deleted: true }> {
  return request<{ ok: true; deleted: true }>('/api/sync/drive/remote', {
    method: 'DELETE',
  });
}

// ---- Calendar Planner Exam & Score Prediction ------------------------------

export function getCalendarPlanner(coverageMode?: CoverageMode): Promise<CalendarPlannerReport> {
  const query = coverageMode ? `?coverageMode=${encodeURIComponent(coverageMode)}` : '';
  return request<CalendarPlannerReport>(`/api/study/calendar-planner${query}`);
}

export function updateCalendarPlanner(
  config: ExamCalendarConfigPatch,
): Promise<CalendarPlannerReport> {
  return request<CalendarPlannerReport>('/api/study/calendar-planner', {
    method: 'PUT',
    body: JSON.stringify(config),
  });
}

interface BackendScorePredictionReport {
  generatedAt: string;
  passingScore: number;
  targetScore: number;
  confidence: ScorePredictionReport['confidence'];
  confidenceNote: string;
  overall: ScorePredictionReport['overall'];
  milestones: Array<{
    label: string;
    date: string | null;
    predictedExamScore: number | null;
    predictedExerciseAvg?: number | null;
  }>;
  domains: Array<{
    domain: string;
    domainName: string;
    officialWeight: number;
    currentScore: number;
    projectedScore: number;
    attempts: number;
    attemptedExercises: number;
    mockQuestionsGraded?: number;
    selfScore: number | null;
  }>;
  mockExams: Array<{
    id: string;
    title: string;
    passingScore: number;
    latestScore: number | null;
    currentScore: number;
    projectedScore: number;
  }>;
  exercises: Array<{
    number: number;
    title: string;
    domainName: string;
    status: ScorePredictionReport['exercises'][number]['status'];
    latestScore: number | null;
    currentScore: number;
    projectedScore: number;
    estimatedGainPoints: number;
  }>;
  topActions: Array<{
    id: string;
    kind: 'exercise' | 'mock_exam';
    title: string;
    domainName: string | null;
    exerciseNumber: number | null;
    examId: string | null;
    reason: string;
    estimatedGainPoints: number;
  }>;
}

function adaptScorePredictionReport(
  raw: ScorePredictionReport | BackendScorePredictionReport,
): ScorePredictionReport {
  // The backend report uses its calculation-oriented names; the browser view
  // consumes a presentation-oriented wire model. Keep already-normalized
  // payloads intact for compatibility with API mocks and older servers.
  const firstDomain = raw.domains[0] as (typeof raw.domains)[number] & {
    attemptedExercises?: number;
  } | undefined;
  if (!firstDomain || !('attemptedExercises' in firstDomain)) {
    return raw as ScorePredictionReport;
  }

  const report = raw as BackendScorePredictionReport;
  const currentScore = report.overall.currentExamScore;
  return {
    generatedAt: report.generatedAt,
    passingScore: report.passingScore,
    targetScore: report.targetScore,
    confidence: report.confidence,
    confidenceNote: report.confidenceNote,
    overall: report.overall,
    milestones: report.milestones.map((milestone) => {
      const predictedScore = milestone.predictedExamScore ?? currentScore;
      return {
        label: milestone.label,
        date: milestone.date,
        predictedScore,
        deltaFromToday: Math.round((predictedScore - currentScore) * 10) / 10,
      };
    }),
    domains: report.domains.map((domain) => ({
      domain: domain.domain,
      domainName: domain.domainName,
      officialWeight: domain.officialWeight,
      currentScore: domain.currentScore,
      projectedScore: domain.projectedScore,
      attempts: domain.attempts,
      mockQuestionsGraded: domain.mockQuestionsGraded ?? 0,
      selfScore: domain.selfScore,
      status:
        domain.currentScore >= 80
          ? 'strong'
          : domain.currentScore >= report.passingScore
            ? 'borderline'
            : 'weak',
    })),
    mockExams: report.mockExams.map((exam) => ({
      examId: exam.id,
      title: exam.title,
      passingScore: exam.passingScore,
      latestActualScore: exam.latestScore,
      predictedCurrentScore: exam.currentScore,
      predictedGoalScore: exam.projectedScore,
      passVerdict:
        exam.projectedScore >= exam.passingScore
          ? 'likely_pass'
          : exam.projectedScore >= exam.passingScore - 5
            ? 'borderline'
            : 'at_risk',
    })),
    exercises: report.exercises.map((exercise) => ({
      exerciseNumber: exercise.number,
      title: exercise.title,
      domain: exercise.domainName,
      status: exercise.status,
      latestActualScore: exercise.latestScore,
      predictedCurrentScore: exercise.currentScore,
      predictedGoalScore: exercise.projectedScore,
      estimatedImpactPoints: exercise.estimatedGainPoints,
    })),
    topActions: report.topActions.map((action) => ({
      kind: action.kind === 'mock_exam' ? 'mock' : 'exercise',
      id: action.id,
      ...(action.exerciseNumber !== null ? { exerciseNumber: action.exerciseNumber } : {}),
      ...(action.examId !== null ? { examId: action.examId } : {}),
      title: action.title,
      domain: action.domainName ?? 'General',
      reason: action.reason,
      estimatedGainPoints: action.estimatedGainPoints,
    })),
  };
}

export async function getScorePrediction(targetScore?: number): Promise<ScorePredictionReport> {
  const query =
    targetScore !== undefined ? `?targetScore=${encodeURIComponent(String(targetScore))}` : '';
  const raw = await request<ScorePredictionReport | BackendScorePredictionReport>(
    `/api/study/score-prediction${query}`,
  );
  return adaptScorePredictionReport(raw);
}
