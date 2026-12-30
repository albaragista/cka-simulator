import { useEffect, useMemo, useState } from 'react';
import { formatDateTime } from '../lib/workspaceLabels.ts';

import type {
  AuthSessionWire,
  DayActivity,
  ExerciseSummary,
  HistoryEntry,
  LearnerProfileWire,
  MappingReport,
  MockExamSummary,
  PathProgressWire,
  SessionView,
  StudyPathSummary,
  StudyPathView,
} from '../lib/types.ts';
import { DOMAIN_NAME, domainName } from '../lib/domains.ts';
import { formatPathMinutes } from '../lib/studyPath.ts';
import { formatOfficialWeightPercent } from '../lib/scorePrediction.ts';
import {
  currentStreak,
  longestStreak,
  shanghaiToday,
  totalMinutes,
} from '../lib/attendance.ts';
import { computeMainStats, type CoverageOverride, type MainStats } from '../lib/stats.ts';
import { AttendanceDashboard } from '../components/AttendanceDashboard.tsx';
import { BrandLogo } from '../components/BrandLogo.tsx';
import { CalendarPlannerView } from '../components/CalendarPlannerView.tsx';
import { ChangelogView } from '../components/ChangelogView.tsx';
import { LegalFooter } from '../components/LegalFooter.tsx';
import { PAGE_SIZE, Pagination, paginateSlice } from '../components/Pagination.tsx';
import { KnowledgeView } from '../components/KnowledgeView.tsx';
import { InsightView } from '../components/InsightView.tsx';
import { MappingView } from '../components/MappingView.tsx';
import { PlanPathView } from '../components/PlanPathView.tsx';
import { PracticeSessions } from '../components/PracticeSessions.tsx';
import { ScorePredictionView } from '../components/ScorePredictionView.tsx';
import { Sidebar, type MainView } from '../components/Sidebar.tsx';
import { LockButton } from '../components/LockScreenGate.tsx';
import { ViewModeToggle } from '../components/ViewModeToggle.tsx';
import { CommandPalette } from '../components/CommandPalette.tsx';
import { StatsStrip } from '../components/StatsStrip.tsx';
import { StudyPathDetail } from '../components/StudyPathDetail.tsx';
import { UsageSettings } from '../components/UsageSettings.tsx';
import { AdminConsoleView } from '../components/AdminConsoleView.tsx';
import type { AuthNoticeBanner } from '../components/GoogleDriveSyncCard.tsx';
import { getCalendarPlanner, getMappingReport, getSession, getStudyPlan, listSessions, resumeSession } from '../lib/api.ts';
import type { SessionSummaryWire } from '../lib/types.ts';
import { SESSION_STATUS_LABEL, statusTone } from '../lib/workspaceLabels.ts';
import {
  filterHistory,
  formatElapsed,
  formatWhen,
  latestExerciseScore,
  passingExerciseNumbers,
  type HistoryKind,
} from '../lib/history.ts';

interface StartScreenProps {
  exams: MockExamSummary[];
  loading: boolean;
  creatingId: string | null;
  error: string | null;
  onStart: (examId: string) => void;
  /** The authored lab ladder, ordered by lab number. */
  exercises: ExerciseSummary[];
  /** The learner's attempt history, newest first. */
  history: HistoryEntry[];
  /** SPEC 3: per-day study activity powering the attendance dashboard. */
  attendance: DayActivity[];
  attendanceLoading: boolean;
  /** The lab currently being provisioned (to show busy state on its button). */
  startingLab: number | null;
  onStartLab: (number: number) => void;
  /** Whether a Plan Path guided session is currently being started/resumed. */
  startingPlanPath?: boolean;
  onStartPlanPath?: (planPath: number[], initialLab?: number) => void;
  /** Open a resumed SessionView directly without spawning/re-posting. */
  onOpenResumedSession?: (session: SessionView) => void;
  /** Non-sensitive global capacity rejection from the latest lab start. */
  resourceCapacityError?: boolean;
  onResourceCapacityRefresh?: () => void;
  /** Banner displayed at the top of Practice after pausing a live lab. */
  practiceBanner?: string | null;
  onDismissPracticeBanner?: () => void;
  sessionsRefreshToken?: number;
  onAfterReset?: () => void;
  onAfterDriveSync?: () => void;
  onProgressChanged?: () => void;
  authSession?: AuthSessionWire | null;
  authLoading?: boolean;
  authSessionError?: string | null;
  authNotice?: AuthNoticeBanner | null;
  onDismissAuthNotice?: () => void;
  autoOpenDrivePreview?: boolean;
  onAutoOpenDrivePreviewConsumed?: () => void;
  onAuthSessionChange?: (next: AuthSessionWire) => void;
  onRefreshAuthSession?: () => Promise<AuthSessionWire | null>;
  /** Opening a past attempt's detail. */
  onOpenHistory: (id: string) => void;
  // ---- SPEC 4: pre-built study paths ----
  studyPaths: StudyPathSummary[];
  studyPathsLoading: boolean;
  studyProfile: LearnerProfileWire;
  studyProgress: PathProgressWire;
  studySaving: boolean;
  /** The laid-out path shown in the detail modal (null = closed). */
  openPathView: StudyPathView | null;
  openPathLoading: boolean;
  onSaveProfile: (profile: LearnerProfileWire) => void;
  onProfileSaved?: (profile: LearnerProfileWire) => void;
  onStartPath: (pathId: string) => void;
  onToggleDone: (exerciseNumber: number) => void;
  onViewPath: (pathId: string) => void;
  onClosePath: () => void;
  // ---- UI revamp: app shell ----
  activeView: MainView;
  onSelectView: (view: MainView) => void;
  mobileOpen: boolean;
  onMobileChange: (open: boolean) => void;
  /** Present when the server admin passphrase lock screen is enabled and unlocked. */
  onLock?: () => void;
  locking?: boolean;
}

/**
 * Entry point, now an app shell: a left sidebar (persistent on desktop, drawer
 * on mobile) plus a main area that switches between a Dashboard overview and the
 * focused section views. Picking an exam or a lab still provisions a disposable
 * kind cluster the same way the real exam hands you a fresh environment.
 */
export function StartScreen({
  exams,
  loading,
  creatingId,
  error,
  onStart,
  exercises,
  history,
  attendance,
  attendanceLoading,
  startingLab,
  onStartLab,
  startingPlanPath = false,
  onStartPlanPath,
  onOpenResumedSession,
  resourceCapacityError = false,
  onResourceCapacityRefresh,
  practiceBanner = null,
  onDismissPracticeBanner,
  sessionsRefreshToken = 0,
  onAfterReset,
  onAfterDriveSync,
  onProgressChanged,
  authSession,
  authLoading,
  authSessionError,
  authNotice,
  onDismissAuthNotice,
  autoOpenDrivePreview,
  onAutoOpenDrivePreviewConsumed,
  onAuthSessionChange,
  onRefreshAuthSession,
  onOpenHistory,
  studyPaths,
  studyPathsLoading,
  studyProfile,
  studyProgress,
  studySaving,
  openPathView,
  openPathLoading: _openPathLoading,
  onSaveProfile,
  onProfileSaved,
  onStartPath,
  onToggleDone,
  onViewPath,
  onClosePath,
  activeView,
  onSelectView,
  mobileOpen,
  onMobileChange,
  onLock,
  locking = false,
}: StartScreenProps) {
  // Overview numbers for the StatsStrip.
  const today = useMemo(() => shanghaiToday(), []);
  const [activeSessions, setActiveSessions] = useState<SessionSummaryWire[]>([]);
  const [mappingDomains, setMappingDomains] = useState<MappingReport['domains']>([]);
  const [resumingSessionId, setResumingSessionId] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [requiredPathExercises, setRequiredPathExercises] = useState<number[]>([]);
  const [dashboardCoverage, setDashboardCoverage] = useState<CoverageOverride | undefined>();

  useEffect(() => {
    if (activeView !== 'dashboard') return;
    let active = true;
    listSessions({ status: ['running', 'paused'] })
      .then((res) => {
        if (active) setActiveSessions(res.sessions);
      })
      .catch(() => {
        // Non-fatal on dashboard overview
      });
    getMappingReport()
      .then((res) => {
        if (active) setMappingDomains(res.domains);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [activeView, sessionsRefreshToken]);

  // The summary's stepCount is not the required-exercise denominator. Load the
  // authenticated laid-out path so Dashboard uses the same concrete exercise
  // set as Calendar Planner's selected-path coverage.
  useEffect(() => {
    if (!studyProgress.pathId) {
      setRequiredPathExercises([]);
      return;
    }
    let active = true;
    getStudyPlan(studyProgress.pathId)
      .then((view) => {
        if (!active) return;
        const numbers = [...new Set(view.segments.flatMap((segment) => segment.exercises))];
        setRequiredPathExercises(numbers);
      })
      .catch(() => {
        if (active) setRequiredPathExercises([]);
      });
    return () => { active = false; };
  }, [studyProgress.pathId]);

  useEffect(() => {
    if (activeView !== 'dashboard') return;
    let active = true;
    getCalendarPlanner('all_exercises')
      .then((report) => {
        if (!active) return;
        setDashboardCoverage({
          all: { completed: report.allCoverage.completedCount, total: report.allCoverage.totalExercises },
          selectedPath: { completed: report.selectedPath.completedCount, total: report.selectedPath.totalExercises },
        });
      })
      .catch(() => { if (active) setDashboardCoverage(undefined); });
    return () => { active = false; };
  }, [activeView, sessionsRefreshToken, history.length]);

  const labTitles = useMemo(() => {
    const map = new Map<number, string>();
    for (const ex of exercises) map.set(ex.number, ex.title);
    return map;
  }, [exercises]);

  const handleResumeSession = async (id: string, status?: string) => {
    setResumingSessionId(id);
    setSessionError(null);
    try {
      const view = status === 'running' ? await getSession(id) : await resumeSession(id);
      onOpenResumedSession?.(view);
    } catch (cause: unknown) {
      setSessionError((cause as Error).message);
      listSessions({ status: ['running', 'paused', 'preparing'] })
        .then((res) => setActiveSessions(res.sessions))
        .catch(() => {});
    } finally {
      setResumingSessionId(null);
    }
  };
  const stats = useMemo(
    () => computeMainStats(history, studyPaths, studyProgress, exercises, requiredPathExercises, dashboardCoverage),
    [history, studyPaths, studyProgress, exercises, requiredPathExercises, dashboardCoverage],
  );
  const attendanceStats = useMemo(
    () => ({
      current: currentStreak(attendance, today),
      longest: longestStreak(attendance),
      totalMinutes: totalMinutes(attendance),
    }),
    [attendance, today],
  );

  // Counts for the collapsible summaries on the Dashboard.
  const passedLabs = useMemo(() => passingExerciseNumbers(history).size, [history]);
  const orderedExercises = useMemo(
    () => [...exercises].sort((a, b) => a.number - b.number),
    [exercises],
  );

  const busy = creatingId !== null || startingLab !== null;
  const [paletteOpen, setPaletteOpen] = useState(false);
  const authUser = authSession?.user as (AuthSessionWire['user'] & { role?: string }) | null | undefined;
  const canAccessAdmin = Boolean(
    authUser &&
      (authUser.role === 'CKA_ADMIN' || authUser.email.trim().toLowerCase() === 'agista.albar1@gmail.com'),
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <div className="flex min-h-full bg-ink">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-md focus:bg-green focus:px-3 focus:py-1.5 focus:text-xs focus:font-semibold focus:text-ink"
      >
        Skip to main content
      </a>
      <Sidebar
        active={activeView}
        onSelect={(view) => {
          onSelectView(view);
          onMobileChange(false);
        }}
        mobileOpen={mobileOpen}
        onCloseMobile={() => onMobileChange(false)}
        onOpenCommandPalette={() => setPaletteOpen(true)}
        showAdmin={canAccessAdmin}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top bar: mobile hamburger (< lg) plus ViewModeToggle and optional Lock action (always visible on mobile & desktop). */}
        <header className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-ink-line px-3 py-1.5 sm:px-4">
          <div className="flex min-w-0 items-center gap-2 sm:gap-3 lg:hidden">
            <button
              type="button"
              onClick={() => onMobileChange(true)}
              aria-label="Open navigation"
              className="grid h-8 w-8 shrink-0 place-items-center rounded-md border border-ink-line text-inv-muted transition-colors hover:bg-white/5 hover:text-inv"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" className="h-4 w-4" aria-hidden>
                <path d="M4 7h16M4 12h16M4 17h16" />
              </svg>
            </button>
            <BrandLogo size="sm" variant="full" />
          </div>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <ViewModeToggle compact />
            {onLock ? <LockButton onLock={onLock} locking={locking} /> : null}
          </div>
        </header>

        <main
          id="main-content"
          key={activeView}
          className={`mx-auto w-full flex-1 px-5 py-6 sm:px-7 sm:py-7 lg:px-8 ${
            activeView === 'knowledge' ? 'max-w-7xl' : 'max-w-5xl'
          }`}
        >
          {error ? (
            <div className="mb-6 rounded-lg border border-critical/40 bg-critical/12 px-4 py-3 text-[13px] text-critical">
              {error}
            </div>
          ) : null}

          <div className="animate-enter">{renderView()}</div>

          <LegalFooter />
        </main>
      </div>

      {renderPathModal()}
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onSelectView={onSelectView}
      />
    </div>
  );

  function renderView() {
    switch (activeView) {
      case 'labs':
        return (
          <Section title="Mock exams" subtitle="Full timed attempts against a real cluster">
            <MockExams exams={exams} loading={loading} creatingId={creatingId} onStart={onStart} />
          </Section>
        );
      case 'practice':
        return (
          <Section title="Practice" subtitle={`${passedLabs}/${orderedExercises.length} passed`}>
            {practiceBanner ? (
              <div
                role="status"
                data-testid="practice-paused-banner"
                className="mb-5 flex items-center justify-between gap-3 rounded-lg border border-green/40 bg-green/10 px-4 py-2.5 text-[13px] text-green"
              >
                <span>{practiceBanner}</span>
                {onDismissPracticeBanner ? (
                  <button
                    type="button"
                    onClick={onDismissPracticeBanner}
                    className="rounded px-2 py-0.5 text-[11.5px] text-green/80 transition-colors hover:bg-green/15 hover:text-green"
                  >
                    Dismiss
                  </button>
                ) : null}
              </div>
            ) : null}
            <h2 className="mb-3 text-[13px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
              Exercise by sequence
            </h2>
            <ExerciseSequence
              exercises={exercises}
              history={history}
              startingLab={startingLab}
              creatingExam={creatingId !== null}
              onStartLab={onStartLab}
            />
          </Section>
        );
      case 'session':
        return (
          <Section title="Session" subtitle="Active and paused lab or mock sessions">
            <PracticeSessions
              exercises={exercises}
              refreshToken={sessionsRefreshToken}
              onResumed={(resumed) => {
                if (onOpenResumedSession) {
                  onOpenResumedSession(resumed);
                } else if (resumed.exerciseNumber != null) {
                  onStartLab(resumed.exerciseNumber);
                }
              }}
              resourceCapacityError={resourceCapacityError}
              onResourceCapacityRefresh={onResourceCapacityRefresh}
            />
          </Section>
        );
      case 'plan':
        return (
          <Section title="Exercise by Plan Path" subtitle="Ordered labs with your recommended next step">
            <PlanPathView
              exercises={exercises}
              onStartLab={onStartLab}
              startingLab={startingLab}
              onStartPlanPath={onStartPlanPath}
              startingPlanPath={startingPlanPath}
              busy={busy}
            />
          </Section>
        );
      case 'calendar':
        return (
          <Section
            title="Calendar Planner Exam"
            subtitle="Exam 1 & Killer.sh milestones, daily study budget, and dual exercise coverage"
          >
            <CalendarPlannerView
              refreshToken={sessionsRefreshToken}
              startingLab={startingLab}
              busy={busy}
              onStartLab={onStartLab}
              onProgressChanged={onProgressChanged}
            />
          </Section>
        );
      case 'prediction':
        return (
          <Section
            title="Score Prediction"
            subtitle="Weighted CKA pass forecast, milestone trajectory, and highest-impact actions"
          >
            <ScorePredictionView
              refreshToken={sessionsRefreshToken}
              startingLab={startingLab}
              creatingExamId={creatingId}
              busy={busy}
              onStartLab={onStartLab}
              onStartMock={onStart}
              onProgressChanged={onProgressChanged}
            />
          </Section>
        );
      case 'insight':
        return (
          <Section title="Insight" subtitle="Completion, effort and domain rankings over time">
            <InsightView onStartLab={onStartLab} onStartMock={onStart} />
          </Section>
        );
      case 'mapping':
        return (
          <Section
            title="Mapping"
            subtitle="Practice labs and mock exam questions aggregated by domain, sub-domain topic and checklist status"
          >
            <MappingView onStartLab={onStartLab} onStartMock={onStart} />
          </Section>
        );
      case 'changelog':
        return (
          <Section title="Changelog" subtitle="Project history and notable changes">
            <ChangelogView />
          </Section>
        );
      case 'knowledge':
        return (
          <Section
            title="Knowledge reading"
            subtitle="CKA Fundamentals & Labs 1–34 Wiki — commands, flags, selectors, diagrams & official docs"
          >
            <KnowledgeView
              refreshToken={sessionsRefreshToken}
              onProgressChanged={onProgressChanged}
            />
          </Section>
        );
      case 'settings':
        return (
          <Section title="Usage & Settings" subtitle="Spend, plan rebuild strategy and workspace controls">
            <UsageSettings
              refreshToken={sessionsRefreshToken}
              onProfileSaved={onProfileSaved}
              onAfterReset={onAfterReset}
              onAfterDriveSync={onAfterDriveSync}
              authSession={authSession}
              authLoading={authLoading}
              authSessionError={authSessionError}
              authNotice={authNotice}
              onDismissAuthNotice={onDismissAuthNotice}
              autoOpenDrivePreview={autoOpenDrivePreview}
              onAutoOpenDrivePreviewConsumed={onAutoOpenDrivePreviewConsumed}
              onAuthSessionChange={onAuthSessionChange}
              onRefreshAuthSession={onRefreshAuthSession}
            />
          </Section>
        );
      case 'admin':
        if (!canAccessAdmin) {
          return <UnauthorizedAdminView />;
        }
        return (
          <Section title="Admin Console" subtitle="Users, activity, labs, permissions and read-only infrastructure views">
            <AdminConsoleView />
          </Section>
        );
      case 'progress':
        return (
          <Section title="Study paths" subtitle="Assess yourself, pick a path, track progress">
            <StudyPaths
              paths={studyPaths}
              loading={studyPathsLoading}
              profile={studyProfile}
              progress={studyProgress}
              activeCoverage={stats.activePath}
              startingLab={startingLab}
              busy={busy}
              saving={studySaving}
              onSaveProfile={onSaveProfile}
              onStartPath={onStartPath}
              onStartLab={onStartLab}
              onToggleDone={onToggleDone}
              onViewPath={onViewPath}
            />
          </Section>
        );
      case 'history':
        return (
          <Section title="History" subtitle={`${history.length} attempt${history.length === 1 ? '' : 's'}`}>
            <HistorySection history={history} onOpen={onOpenHistory} />
          </Section>
        );
      case 'dashboard':
      default:
        return (
          <div className="space-y-6">
            <header className="flex flex-wrap items-end justify-between gap-4">
              <div>
                <h1 className="text-[26px] font-semibold leading-tight text-inv sm:text-[30px]">
                  CKA Dashboard
                </h1>
                <p className="mt-1 text-[13.5px] text-inv-muted">
                  Real single-node kind clusters · 120-minute exam clock
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => onSelectView('plan')}
                  className="rounded-md bg-green px-3 py-1.5 text-[12px] font-semibold text-ink transition-opacity hover:opacity-90"
                >
                  Plan Path
                </button>
                <button
                  type="button"
                  onClick={() => onSelectView('practice')}
                  className="rounded-md border border-ink-3 bg-ink-2 px-3 py-1.5 text-[12px] font-medium text-inv hover:bg-white/5"
                >
                  Practice
                </button>
                <button
                  type="button"
                  onClick={() => onSelectView('knowledge')}
                  className="rounded-md border border-ink-3 bg-ink-2 px-3 py-1.5 text-[12px] font-medium text-inv hover:bg-white/5"
                >
                  Knowledge
                </button>
              </div>
            </header>

            <StatsStrip stats={stats} attendance={attendanceStats} />

            <div className="grid gap-5 lg:grid-cols-2">
              <section
                aria-label="Active & Paused Sessions"
                className={`rounded-lg border bg-ink-2 p-5 ${
                  activeSessions.length > 0 ? 'border-green/40' : 'border-ink-line'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h2 className="font-mono text-[11px] uppercase tracking-[0.14em] text-inv-muted">
                      Active &amp; Paused Sessions
                    </h2>
                    {activeSessions.length > 0 ? (
                      <span className="rounded-full bg-green/15 px-2 py-0.5 font-mono text-[11px] font-medium text-green">
                        {activeSessions.length}
                      </span>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    onClick={() => onSelectView('session')}
                    className="font-mono text-[11px] text-inv-muted hover:text-inv"
                  >
                    Manage all →
                  </button>
                </div>

                {sessionError ? (
                  <p className="mt-2 text-[12.5px] text-critical">{sessionError}</p>
                ) : null}

                {activeSessions.length === 0 ? (
                  <p className="mt-3 text-[13px] text-inv-muted">No active sessions</p>
                ) : (
                  <ul className="mt-3 max-h-60 divide-y divide-ink-line overflow-y-auto pr-1">
                    {activeSessions.map((s) => {
                      const label =
                        s.kind === 'exercise'
                          ? s.exerciseNumber != null
                            ? `Lab ${s.exerciseNumber}: ${labTitles.get(s.exerciseNumber) ?? `Lab ${s.exerciseNumber}`}`
                            : s.title || 'Blank Cluster'
                          : 'Mock Exam';
                      const tone = statusTone(s.status);
                      const toneCls =
                        tone === 'live'
                          ? 'bg-green/15 text-green'
                          : tone === 'paused'
                            ? 'bg-warn/15 text-warn'
                            : 'bg-ink-3 text-inv-muted';
                      return (
                        <li key={s.id} className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
                          <div className="min-w-0">
                            <p className="truncate text-[13.5px] font-medium text-inv">{label}</p>
                            <div className="mt-0.5 flex items-center gap-2 text-[11.5px] text-inv-muted">
                              <span className={`rounded px-1.5 py-0.5 font-mono text-[10.5px] ${toneCls}`}>
                                {SESSION_STATUS_LABEL[s.status]}
                              </span>
                              {s.kind === 'exercise' && (
                                <span
                                  className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
                                    s.exerciseNumber == null
                                      ? 'bg-slate-700/70 text-slate-300'
                                      : s.planPath && s.planPath.length > 0
                                        ? 'bg-sky-500/20 text-sky-300'
                                        : 'bg-slate-700/70 text-slate-300'
                                  }`}
                                >
                                  {s.exerciseNumber == null
                                    ? 'Blank'
                                    : s.planPath && s.planPath.length > 0
                                      ? 'Path'
                                      : 'Standalone'}
                                </span>
                              )}
                              <span>{formatDateTime(s.updatedAt)}</span>
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={busy || resumingSessionId !== null}
                            onClick={() => void handleResumeSession(s.id, s.status)}
                            className="shrink-0 rounded-md bg-green px-3 py-1.5 text-[12.5px] font-medium text-ink transition-opacity hover:opacity-90 disabled:opacity-50"
                          >
                            {resumingSessionId === s.id
                              ? s.status === 'running'
                                ? 'Opening…'
                                : 'Resuming…'
                              : s.status === 'running'
                                ? 'Open'
                                : 'Resume'}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              <section aria-label="Domain Readiness" className="rounded-card border border-ink-line bg-ink-2 p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    {mappingDomains.length > 0 ? (() => {
                      const avg = Math.round(
                        mappingDomains.reduce((s, d) => s + d.completionPercent, 0) / mappingDomains.length,
                      );
                      const r = 10;
                      const c = 2 * Math.PI * r;
                      const offset = c - (avg / 100) * c;
                      return (
                        <svg viewBox="0 0 26 26" className="h-6 w-6 shrink-0 -rotate-90" aria-hidden>
                          <circle cx="13" cy="13" r={r} fill="none" stroke="var(--color-track)" strokeWidth="3" />
                          <circle
                            cx="13"
                            cy="13"
                            r={r}
                            fill="none"
                            stroke="var(--color-green)"
                            strokeWidth="3"
                            strokeDasharray={c}
                            strokeDashoffset={offset}
                            strokeLinecap="round"
                          />
                        </svg>
                      );
                    })() : null}
                    <h2 className="font-mono text-[11px] uppercase tracking-[0.12em] text-inv-muted">
                      Domain Readiness
                    </h2>
                  </div>
                  <button
                    type="button"
                    onClick={() => onSelectView('mapping')}
                    className="font-mono text-[11px] text-inv-muted hover:text-inv"
                  >
                    Full mapping →
                  </button>
                </div>
                {mappingDomains.length === 0 ? (
                  <p className="mt-3 text-[13px] text-inv-muted">Loading domain progress…</p>
                ) : (
                  <ul className="mt-3 space-y-3">
                    {mappingDomains.map((dom) => (
                      <li key={dom.domain} className="space-y-1">
                        <div className="flex items-baseline justify-between gap-2 text-[12px]">
                          <span className="truncate text-inv">
                            {domainName(dom.domain)}{' '}
                            <span className="text-inv-muted">({formatOfficialWeightPercent(dom.officialWeight)}%)</span>
                          </span>
                          <span className="shrink-0 font-mono text-[11.5px] text-inv-muted">
                            {dom.completionPercent}%
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-ink">
                          <div
                            className="h-full rounded-full bg-green transition-all"
                            style={{ width: `${dom.completionPercent}%` }}
                          />
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>

            <AttendanceDashboard inline days={attendance} loading={attendanceLoading} />
          </div>
        );
    }
  }

  function renderPathModal() {
    if (!openPathView) return null;
    return (
      <StudyPathDetail
        view={openPathView}
        progress={studyProgress}
        history={history}
        startingLab={startingLab}
        busy={busy}
        saving={studySaving}
        onToggleDone={onToggleDone}
        onStartLab={onStartLab}
        onStartPath={() => onStartPath(openPathView.pathId)}
        onClose={onClosePath}
      />
    );
  }
}

function UnauthorizedAdminView() {
  return (
    <section
      aria-label="Unauthorized Admin Console"
      data-testid="admin-unauthorized"
      className="relative min-h-[min(70vh,42rem)] overflow-hidden rounded-2xl border border-ink-line bg-ink-2"
    >
      <div aria-hidden className="pointer-events-none select-none space-y-6 p-8 opacity-70 blur-md">
        <div className="h-8 w-56 rounded bg-ink-3" />
        <div className="grid gap-4 sm:grid-cols-3">
          <div className="h-28 rounded-lg bg-ink-3" />
          <div className="h-28 rounded-lg bg-ink-3" />
          <div className="h-28 rounded-lg bg-ink-3" />
        </div>
        <div className="h-72 rounded-lg bg-ink-3" />
      </div>
      <div className="absolute inset-0 grid place-items-center bg-ink/70 px-6 text-center backdrop-blur-[2px]">
        <p className="font-mono text-sm font-semibold uppercase tracking-[0.18em] text-inv sm:text-base">UNAUTHORIZED, sorry :p</p>
      </div>
    </section>
  );
}

/** A focused-view heading (title + muted subtitle) above the section body. */
function Section({ title, subtitle, children }: { title: string; subtitle: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-4">
        <h1 className="text-[24px] font-semibold leading-tight text-inv sm:text-[28px]">{title}</h1>
        <p className="mt-1 text-[13px] text-inv-muted">{subtitle}</p>
      </div>
      {children}
    </div>
  );
}

function MockExams({
  exams,
  loading,
  creatingId,
  onStart,
}: {
  exams: MockExamSummary[];
  loading: boolean;
  creatingId: string | null;
  onStart: (examId: string) => void;
}) {
  if (loading) {
    return <p className="font-mono text-[12.5px] text-inv-muted">Loading content bundle…</p>;
  }
  return (
    <ul className="grid gap-3 sm:grid-cols-2">
      {exams.map((exam) => (
        <li key={exam.id}>
          <article className="flex h-full flex-col rounded-lg border border-ink-line bg-ink-2 p-5 transition-colors hover:border-ink-3">
            <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-inv-muted">
              {exam.kubernetesVersion ? `Kubernetes ${exam.kubernetesVersion}` : 'Mock exam'}
            </p>
            <h2 className="mt-2 text-[16px] font-semibold leading-snug text-inv">{exam.title}</h2>

            <dl className="mt-4 flex flex-wrap gap-x-5 gap-y-1 text-[12.5px] text-inv-muted">
              <div className="flex gap-1.5">
                <dt>Questions</dt>
                <dd className="font-mono text-inv">{exam.questionCount}</dd>
              </div>
              <div className="flex gap-1.5">
                <dt>Time</dt>
                <dd className="font-mono text-inv">{exam.durationMinutes} min</dd>
              </div>
              <div className="flex gap-1.5">
                <dt>Pass</dt>
                <dd className="font-mono text-inv">{exam.passingScore}%</dd>
              </div>
            </dl>

            <button
              type="button"
              onClick={() => onStart(exam.id)}
              disabled={creatingId !== null}
              className="mt-5 h-9 rounded-md bg-green px-4 text-[13px] font-semibold text-white transition-colors hover:bg-green-2 disabled:cursor-not-allowed disabled:bg-ink-3 disabled:text-inv-muted sm:w-auto"
            >
              {creatingId === exam.id ? 'Provisioning cluster…' : creatingId ? 'Busy…' : 'Start exam'}
            </button>
          </article>
        </li>
      ))}
    </ul>
  );
}

/** SPEC 4: pre-built study paths — profile editor, readiness, and the 5 paths. */
function StudyPaths({
  paths,
  loading,
  profile,
  progress,
  activeCoverage,
  startingLab: _startingLab,
  busy: _busy,
  saving,
  onSaveProfile,
  onStartPath: _onStartPath,
  onStartLab: _onStartLab,
  onToggleDone: _onToggleDone,
  onViewPath,
}: {
  paths: StudyPathSummary[];
  loading: boolean;
  profile: LearnerProfileWire;
  progress: PathProgressWire;
  activeCoverage: MainStats['activePath'];
  startingLab: number | null;
  busy: boolean;
  saving: boolean;
  onSaveProfile: (profile: LearnerProfileWire) => void;
  onStartPath: (pathId: string) => void;
  onStartLab: (exerciseNumber: number) => void;
  onToggleDone: (exerciseNumber: number) => void;
  onViewPath: (pathId: string) => void;
}) {
  // Local draft of the profile so sliders feel responsive; commits on change.
  const [draft, setDraft] = useState<LearnerProfileWire>(profile);
  const [hours, setHours] = useState<string>(
    profile.hoursRemaining !== undefined ? String(profile.hoursRemaining) : '',
  );

  // Keep the draft in sync if the server profile changes under us (e.g. reload).
  useEffect(() => {
    setDraft(profile);
    setHours(profile.hoursRemaining !== undefined ? String(profile.hoursRemaining) : '');
  }, [profile]);

  function commitScores(next: LearnerProfileWire) {
    setDraft(next);
    onSaveProfile(next);
  }

  function commitHours(raw: string) {
    setHours(raw);
    const parsed = Number(raw);
    if (raw.trim() === '' || !Number.isFinite(parsed) || parsed < 0) {
      const { hoursRemaining: _drop, ...rest } = draft;
      onSaveProfile(rest);
      return;
    }
    onSaveProfile({ ...draft, hoursRemaining: parsed });
  }

  const [page, setPage] = useState(1);
  const activePath = paths.find((p) => p.id === progress.pathId) ?? paths[0] ?? null;
  const activeDoneCount = activeCoverage?.done ?? 0;
  const activeTotalCount = activeCoverage?.total ?? 0;
  const activePct = activeCoverage?.percent ?? 0;

  return (
    <div className="space-y-5">
      {/* Minimalist Active Goal & Progress Bar */}
      {activePath ? (
        <section className="rounded-lg border border-ink-line bg-ink-2 p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <span className="rounded bg-green/15 px-2 py-0.5 font-mono text-[10.5px] font-semibold uppercase tracking-wider text-green">
                Progress Goal
              </span>
              <h3 className="mt-1.5 text-[16px] font-semibold text-inv">{activePath.title}</h3>
              <p className="mt-0.5 text-[12.5px] text-inv-muted">
                {activePath.condition}{activePath.timeline ? ` · ${activePath.timeline}` : ''}
              </p>
            </div>
            <button
              type="button"
              onClick={() => onViewPath(activePath.id)}
              className="rounded-md border border-ink-3 px-3 py-1.5 text-[12px] font-medium text-inv hover:bg-white/5"
            >
              View steps
            </button>
          </div>
          <div className="mt-4 space-y-1.5">
            <div className="flex justify-between font-mono text-[11.5px] text-inv-muted">
              <span>{activeDoneCount}/{activeTotalCount} required exercises completed · {activePct}% coverage</span>
              <span className="font-semibold text-inv">{activePct}%</span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-ink">
              <div className="h-full rounded-full bg-green transition-all" style={{ width: `${activePct}%` }} />
            </div>
          </div>
          <div className="mt-4 grid gap-2.5 border-t border-ink-line pt-4 sm:grid-cols-2 lg:grid-cols-3">
            {(Object.keys(DOMAIN_NAME) as (keyof typeof DOMAIN_NAME)[]).map((domain) => {
              const score = draft.domainScores?.[domain] ?? 5;
              const pct = Math.round((score / 10) * 100);
              return (
                <div key={domain} className="rounded border border-ink-line bg-ink/70 p-2.5">
                  <div className="flex justify-between text-[11.5px]">
                    <span className="truncate text-inv">{domainName(domain)}</span>
                    <span className="font-mono text-inv-muted">{score}/10</span>
                  </div>
                  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-ink-2">
                    <div className="h-full rounded-full bg-green" style={{ width: `${pct}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* Collapsible Self-Assessment */}
      <details className="rounded-lg border border-ink-line bg-ink-2 p-4">
        <summary className="cursor-pointer select-none text-[13.5px] font-semibold text-inv">
          Self-assessment & exam hours {hours ? `(${hours}h left)` : ''}
        </summary>
        <p className="mt-1 text-[12px] text-inv-muted">
          Rate each domain 0–10 so we can pick a path and order it by priority.
        </p>

        <ul className="mt-4 grid gap-3 sm:grid-cols-2">
          {(Object.keys(DOMAIN_NAME) as (keyof typeof DOMAIN_NAME)[]).map((domain) => {
            const value = draft.domainScores?.[domain];
            return (
              <li key={domain} className="flex items-center gap-3">
                <label className="flex-1 text-[12.5px] text-inv" htmlFor={`score-${domain}`}>
                  {domainName(domain)}
                </label>
                <input
                  id={`score-${domain}`}
                  type="range"
                  min={0}
                  max={10}
                  step={1}
                  value={value ?? 5}
                  disabled={saving}
                  onChange={(e) =>
                    commitScores({
                      ...draft,
                      domainScores: { ...draft.domainScores, [domain]: Number(e.target.value) },
                    })
                  }
                  className="w-32 accent-green"
                />
                <span className="w-6 text-right font-mono text-[12px] text-inv-muted">{value ?? 5}</span>
              </li>
            );
          })}
        </ul>

        <div className="mt-4 flex items-center gap-3">
          <label className="text-[12.5px] text-inv" htmlFor="hours-remaining">
            Hours left before the exam
          </label>
          <input
            id="hours-remaining"
            type="number"
            min={0}
            step={1}
            placeholder="e.g. 40"
            value={hours}
            disabled={saving}
            onChange={(e) => commitHours(e.target.value)}
            className="h-8 w-24 rounded-md border border-ink-3 bg-ink px-2 text-base sm:text-[12.5px] text-inv"
          />
        </div>
      </details>

      {/* The paths */}
      {loading ? (
        <p className="mt-4 font-mono text-[12.5px] text-inv-muted">Loading study paths…</p>
      ) : (
        <>
          <ul className="grid gap-3 sm:grid-cols-2">
            {paginateSlice(paths, page, PAGE_SIZE).map((path) => {
            const active = progress.pathId === path.id;
            return (
              <li key={path.id}>
                <article className="flex h-full flex-col rounded-lg border border-ink-line bg-ink-2 p-5 transition-colors hover:border-ink-3">
                  <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-inv-muted">
                    Path {path.number}
                    {active ? ' · active' : ''}
                  </p>
                  <h4 className="mt-1.5 text-[16px] font-semibold leading-snug text-inv">{path.title}</h4>
                  <p className="mt-1 text-[12px] text-inv-muted">{path.condition}</p>
                  {path.timeline ? (
                    <p className="mt-1 text-[12px] text-inv-muted">{path.timeline}</p>
                  ) : null}

                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {path.focusDomains.length === 0 ? (
                      <span className="text-[12px] text-inv-muted">Whole-exam cram</span>
                    ) : (
                      path.focusDomains.map((d) => (
                        <span key={d} className="rounded bg-inv/5 px-2 py-0.5 text-[11.5px] text-inv-muted">
                          {domainName(d)}
                        </span>
                      ))
                    )}
                  </div>

                  <p className="mt-3 font-mono text-[12px] text-inv">
                    {formatPathMinutes(path.totalMinutes)}
                    {path.stepCount > 0 ? ` · ${path.stepCount} steps` : ''}
                  </p>

                  <div className="mt-4 flex gap-2">
                    <button
                      type="button"
                      onClick={() => onViewPath(path.id)}
                      className="h-8 rounded-md border border-ink-3 px-3 text-[12.5px] font-medium text-inv transition-colors hover:bg-white/5"
                    >
                      View plan
                    </button>
                    {active ? (
                      <button
                        type="button"
                        onClick={() => onViewPath(path.id)}
                        className="h-8 rounded-md bg-green/15 px-3 text-[12.5px] font-semibold text-green"
                      >
                        Resume
                      </button>
                    ) : null}
                  </div>
                </article>
              </li>
            );
          })}
        </ul>
        <Pagination page={page} totalItems={paths.length} pageSize={PAGE_SIZE} onPageChange={setPage} />
        </>
      )}
    </div>
  );
}

/** SPEC 1: the ordered practice ladder with per-lab domain, time and completion. */
function ExerciseSequence({
  exercises,
  history,
  startingLab,
  creatingExam,
  onStartLab,
}: {
  exercises: ExerciseSummary[];
  history: HistoryEntry[];
  startingLab: number | null;
  creatingExam: boolean;
  onStartLab: (number: number) => void;
}) {
  // The sequence reads in lab-number order (1, 2, 3…) rather than the panel's
  // domain-weight order — this is the authored "work through them in order" list.
  const [page, setPage] = useState(1);
  const ordered = useMemo(
    () => [...exercises].sort((a, b) => a.number - b.number),
    [exercises],
  );
  const paged = useMemo(() => paginateSlice(ordered, page, PAGE_SIZE), [ordered, page]);
  const latest = useMemo(() => latestExerciseScore(history), [history]);
  const passed = useMemo(() => passingExerciseNumbers(history), [history]);
  const busy = startingLab !== null || creatingExam;

  if (exercises.length === 0) return null;

  return (
    <>
    <ol className="divide-y divide-ink-line overflow-hidden rounded-lg border border-ink-line bg-ink-2">
      {paged.map((exercise) => {
        const outcome = latest.get(exercise.number);
        const isPassed = passed.has(exercise.number);
        const isStarting = startingLab === exercise.number;
        return (
          <li key={exercise.number} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 sm:px-5">
            <span
              aria-hidden
              className={`grid h-7 w-7 shrink-0 place-items-center rounded font-mono text-[12px] font-semibold ${
                isPassed ? 'bg-green text-ink' : 'border border-ink-3 text-inv-muted'
              }`}
            >
              {isPassed ? '✓' : exercise.number}
            </span>

            <div className="min-w-0 flex-1">
              <h3 className="truncate text-[14px] font-medium leading-snug text-inv">{exercise.title}</h3>
              <p className="mt-0.5 flex flex-wrap items-center gap-x-3 text-[12px] text-inv-muted">
                <span>{domainName(exercise.domain)}</span>
                {exercise.estimatedMinutes ? <span>~{exercise.estimatedMinutes} min</span> : null}
                {outcome ? (
                  <span className={isPassed ? 'text-green' : 'text-caution'}>
                    last {outcome.score}%
                  </span>
                ) : null}
              </p>
            </div>

            <button
              type="button"
              onClick={() => onStartLab(exercise.number)}
              disabled={busy}
              className="h-8 rounded-md border border-ink-3 px-3 text-[12.5px] font-medium text-inv transition-colors hover:bg-white/5 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {isStarting ? 'Provisioning…' : outcome ? 'Retry lab' : 'Start lab'}
            </button>
          </li>
        );
      })}
    </ol>
    <Pagination page={page} totalItems={ordered.length} pageSize={PAGE_SIZE} onPageChange={setPage} />
    </>
  );
}

/** SPEC 2: the attempt history, newest first, filterable by kind. */
function HistorySection({
  history,
  onOpen,
}: {
  history: HistoryEntry[];
  onOpen: (id: string) => void;
}) {
  const [kind, setKind] = useState<HistoryKind>('all');
  const [page, setPage] = useState(1);
  const shown = useMemo(() => filterHistory(history, kind), [history, kind]);
  const paged = useMemo(() => paginateSlice(shown, page, PAGE_SIZE), [shown, page]);

  return (
    <div>
      <div className="mb-3 flex justify-end">
        <KindFilter kind={kind} onChange={setKind} />
      </div>

      {shown.length === 0 ? (
        <p className="rounded-lg border border-ink-line bg-ink-2 px-4 py-6 text-center text-[13px] text-inv-muted">
          No attempts yet. Submit an exam or grade a lab to build your history.
        </p>
      ) : (
        <>
        <ul className="divide-y divide-ink-line overflow-hidden rounded-lg border border-ink-line bg-ink-2">
          {paged.map((attempt) => (
            <li key={attempt.id}>
              <button
                type="button"
                onClick={() => onOpen(attempt.id)}
                className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-left transition-colors hover:bg-white/5 sm:px-5"
              >
                <KindBadge kind={attempt.kind} />
                <div className="min-w-0 flex-1">
                  <h3 className="truncate text-[14px] font-medium leading-snug text-inv">{attempt.title}</h3>
                  <p className="mt-0.5 flex flex-wrap items-center gap-x-3 text-[12px] text-inv-muted">
                    {attempt.domain ? <span>{attempt.domain}</span> : null}
                    <span>{formatWhen(attempt.submittedAt)}</span>
                    {attempt.durationMs !== null ? <span>{formatElapsed(attempt.durationMs)}</span> : null}
                  </p>
                </div>
                <div className="flex items-center gap-3">
                  {attempt.score !== null ? (
                    <span className="font-mono text-[13px] text-inv">{attempt.score}%</span>
                  ) : null}
                  <span
                    className={`rounded px-2 py-0.5 text-[11px] font-semibold ${
                      attempt.passed ? 'bg-green/15 text-green' : 'bg-critical/15 text-critical'
                    }`}
                  >
                    {attempt.passed ? 'PASS' : 'FAIL'}
                  </span>
                </div>
              </button>
            </li>
          ))}
        </ul>
        <Pagination page={page} totalItems={shown.length} pageSize={PAGE_SIZE} onPageChange={setPage} />
        </>
      )}
    </div>
  );
}

function KindFilter({ kind, onChange }: { kind: HistoryKind; onChange: (kind: HistoryKind) => void }) {
  const options: { id: HistoryKind; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'exam', label: 'Exams' },
    { id: 'exercise', label: 'Exercises' },
  ];
  return (
    <div role="group" aria-label="Filter history by kind" className="flex items-center gap-0.5 rounded-md bg-ink-2 p-0.5">
      {options.map((option) => (
        <button
          key={option.id}
          role="button"
          aria-pressed={kind === option.id}
          type="button"
          onClick={() => onChange(option.id)}
          className={`rounded px-2.5 py-1 text-[12px] font-medium transition-colors ${
            kind === option.id ? 'bg-ink-3 text-inv' : 'text-inv-muted hover:text-inv'
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function KindBadge({ kind }: { kind: 'exam' | 'exercise' }) {
  return (
    <span
      className={`shrink-0 rounded px-2 py-0.5 font-mono text-[10.5px] font-semibold uppercase tracking-[0.1em] ${
        kind === 'exam' ? 'bg-inv/10 text-inv' : 'bg-inv/5 text-inv-muted'
      }`}
    >
      {kind}
    </span>
  );
}
