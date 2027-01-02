import { useCallback, useEffect, useRef, useState } from 'react';
import { applySyncedTheme, getThemeSyncPayload, hydrateStoredTheme } from './lib/theme.ts';
import {
  canAutoSync,
  classifyDriveError,
  createDebouncedAutoSync,
  shouldResumeAutoSync,
  type AutoSyncController,
} from './lib/driveSync.ts';
import {
  consumeNeonAuthCallback,
  formatNeonAuthErrorReason,
  resolveAuthCallbackViewState,
  type AuthCallbackViewState,
} from './lib/neonAuth.ts';
import {
  canFetchPersonalWorkspaceData,
  canLaunchLiveLab,
  formatLabAccessBlockedMessage,
  resolveAppAccessMode,
} from './lib/readOnlyPreview.ts';
import type { AuthNoticeBanner } from './components/GoogleDriveSyncCard.tsx';
import {
  AuthGate,
  formatBootstrapError,
  isUnauthorizedApiError,
  shouldRequireInitialAuthGate,
} from './components/AuthGate.tsx';
import { BrandLogo } from './components/BrandLogo.tsx';
import { CurriculumPreviewView } from './components/CurriculumPreviewView.tsx';
import { LockScreenGate } from './components/LockScreenGate.tsx';
import { LabPrepDialog } from './components/LabPrepDialog.tsx';
import type { LabPrepPhase } from './lib/labPrepProgress.ts';
import { canOpenSessionView, createLatestRequestGuard, isAbortError, type LatestRequestGuard } from './lib/labSwitch.ts';
import {
  createInitialLockscreenState,
  createLockscreenController,
  shouldShowLockButton,
  type LockscreenController,
  type LockscreenState,
} from './lib/lockscreen.ts';

import { ExamScreen } from './screens/ExamScreen.tsx';
import { HistoryDetailScreen } from './screens/HistoryDetailScreen.tsx';
import { PrepScreen } from './screens/PrepScreen.tsx';
import { StartScreen } from './screens/StartScreen.tsx';
import type { MainView } from './components/Sidebar.tsx';
import {
  bypassPreviewGoogleAuth,
  createSession,
  destroySession,
  exchangeNeonAuthSession,
  getAttendance,
  getAuthSession,
  getChangelog,
  getHistoryDetail,
  getMockExam,
  getSession,
  getStudyPlan,
  getStudyProfile,
  getStudyProgress,
  isAccountBannedError,
  isLabAccessPendingApprovalError,
  isLockscreenRequiredError,
  listExercises,
  listHistory,
  listMockExams,
  listStudyPaths,
  isResourceCapacityReachedError,
  logoutAuth,
  pauseSession,
  runDriveSync,
  syncTerminalWorkspace,
  saveStudyProfile,
  saveStudyProgress,
} from './lib/api.ts';
import type {
  AuthSessionWire,
  DayActivity,
  ExamPrepWire,
  ExerciseSummary,
  HistoryDetail,
  HistoryEntry,
  LearnerProfileWire,
  MockExamDetail,
  MockExamSummary,
  PathProgressWire,
  SessionView,
  StudyPathSummary,
  StudyPathView,
} from './lib/types.ts';

/** Survives a reload so the UI can re-attach to the attempt still held by the backend. */
const ATTEMPT_KEY = 'cka-active-attempt';

interface StoredAttempt {
  sessionId: string;
  examId: string | null;
}

function readStoredAttempt(): StoredAttempt | null {
  try {
    const raw = sessionStorage.getItem(ATTEMPT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const { sessionId, examId } = parsed as { sessionId?: unknown; examId?: unknown };
    if (typeof sessionId !== 'string') return null;
    // examId is null for a lab session, a string for an exam session.
    if (examId !== null && typeof examId !== 'string') return null;
    return { sessionId, examId };
  } catch {
    return null;
  }
}

function forgetAttempt() {
  try {
    sessionStorage.removeItem(ATTEMPT_KEY);
  } catch {
    // Storage can throw (private mode, quota); the in-memory state still resets.
  }
}

export function App() {
  const [exams, setExams] = useState<MockExamSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [creatingId, setCreatingId] = useState<string | null>(null);
  const [startingLab, setStartingLab] = useState<number | null>(null);
  const [startingPlanPath, setStartingPlanPath] = useState(false);
  const [labPrepPhase, setLabPrepPhase] = useState<LabPrepPhase>('provisioning');
  const [error, setError] = useState<string | null>(null);

  const [session, setSession] = useState<SessionView | null>(null);
  const workspaceRevisionRef = useRef<string | null>(null);
  const [exam, setExam] = useState<MockExamDetail | null>(null);
  const [exercises, setExercises] = useState<ExerciseSummary[]>([]);

  // SPEC 2: attempt history + the open detail screen.
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [historyDetail, setHistoryDetail] = useState<HistoryDetail | null>(null);

  // SPEC 3: per-day study activity for the attendance dashboard.
  const [attendance, setAttendance] = useState<DayActivity[]>([]);
  const [attendanceLoading, setAttendanceLoading] = useState(true);

  // SPEC 4: pre-built study paths, the learner's profile and per-path progress.
  const [studyPaths, setStudyPaths] = useState<StudyPathSummary[]>([]);
  const [studyPathsLoading, setStudyPathsLoading] = useState(true);
  const [studyProfile, setStudyProfile] = useState<LearnerProfileWire>({});
  const [studyProgress, setStudyProgress] = useState<PathProgressWire>({ pathId: null, done: [] });
  const [studySaving, setStudySaving] = useState(false);
  const [openPathView, setOpenPathView] = useState<StudyPathView | null>(null);
  const [openPathLoading, setOpenPathLoading] = useState(false);

  // UI revamp: active sidebar view + mobile drawer open state.
  const [activeView, setActiveView] = useState<MainView>(() => {
    const h = (window.location.hash.replace(/^#/, '').split('?')[0] ?? '') as MainView;
    const valid: MainView[] = [
      'dashboard', 'labs', 'practice', 'session', 'plan', 'calendar', 'prediction',
      'insight', 'mapping', 'knowledge', 'progress', 'history', 'changelog', 'settings',
      'admin',
    ];
    return valid.includes(h) ? h : 'dashboard';
  });

  // Admin passphrase lock screen state (boot-first gate before any /api/* calls).
  const [lockscreen, setLockscreen] = useState<LockscreenState>(() => createInitialLockscreenState());
  const lockscreenControllerRef = useRef<LockscreenController | null>(null);
  const lockscreenUnlocked = lockscreen.phase === 'unlocked';

  // Google account & Drive sync state
  const [authSession, setAuthSession] = useState<AuthSessionWire | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authSessionError, setAuthSessionError] = useState<string | null>(null);
  const [authNotice, setAuthNotice] = useState<AuthNoticeBanner | null>(null);
  const [autoOpenDrivePreview, setAutoOpenDrivePreview] = useState(false);
  const [authRequired, setAuthRequired] = useState(() => shouldRequireInitialAuthGate());
  const [previewBypassing, setPreviewBypassing] = useState(false);
  const [previewRequested, setPreviewRequested] = useState(false);
  const [callbackState, setCallbackState] = useState<AuthCallbackViewState>({ kind: 'idle' });
  const [changelogContent, setChangelogContent] = useState<string | null>(null);
  const [checkingApproval, setCheckingApproval] = useState(false);
  const [signingOutPending, setSigningOutPending] = useState(false);

  const authSessionRef = useRef<AuthSessionWire | null>(null);
  authSessionRef.current = authSession;

  const autoSyncRef = useRef<AutoSyncController | null>(null);
  if (!autoSyncRef.current) {
    autoSyncRef.current = createDebouncedAutoSync({
      getSession: () => authSessionRef.current,
      syncFn: () =>
        runDriveSync({
          direction: 'merge',
          clientLocalStorage: getThemeSyncPayload(),
        }),
      onSyncStart: () => {
        if (authSessionRef.current) {
          authSessionRef.current = {
            ...authSessionRef.current,
            drive: {
              ...authSessionRef.current.drive,
              lastStatus: 'syncing',
              lastError: null,
            },
          };
        }
        setAuthSession((prev) => {
          const next = prev
            ? { ...prev, drive: { ...prev.drive, lastStatus: 'syncing' as const, lastError: null } }
            : prev;
          authSessionRef.current = next;
          return next;
        });
      },
      onSyncSuccess: (res) => {
        applySyncedTheme(res.clientLocalStorage, res.syncedAt);
        if (authSessionRef.current) {
          authSessionRef.current = {
            ...authSessionRef.current,
            drive: {
              ...authSessionRef.current.drive,
              lastSyncedAt: res.syncedAt,
              lastStatus: 'synced',
              lastError: null,
            },
          };
        }
        setAuthSession((prev) => {
          const next = prev
            ? {
                ...prev,
                drive: {
                  ...prev.drive,
                  lastSyncedAt: res.syncedAt,
                  lastStatus: 'synced' as const,
                  lastError: null,
                },
              }
            : prev;
          authSessionRef.current = next;
          return next;
        });
      },
      onSyncError: (cause) => {
        const classified = classifyDriveError(cause);
        if (authSessionRef.current) {
          authSessionRef.current = {
            ...authSessionRef.current,
            drive: {
              ...authSessionRef.current.drive,
              lastStatus: 'error',
              lastError: classified.message,
            },
          };
        }
        setAuthSession((prev) => {
          const next = prev
            ? {
                ...prev,
                drive: {
                  ...prev.drive,
                  lastStatus: 'error' as const,
                  lastError: classified.message,
                },
              }
            : prev;
          authSessionRef.current = next;
          return next;
        });
      },
    });
  }

  const scheduleAutoSync = useCallback(() => {
    autoSyncRef.current?.schedule();
  }, []);

  const cancelAutoSync = useCallback(() => {
    autoSyncRef.current?.cancel();
  }, []);

  const [mobileOpen, setMobileOpen] = useState(false);
  const [pausingSession, setPausingSession] = useState(false);
  const [switchingSession, setSwitchingSession] = useState(false);
  const [exitingSession, setExitingSession] = useState(false);
  const [practiceBanner, setPracticeBanner] = useState<string | null>(null);
  const [sessionsRefreshToken, setSessionsRefreshToken] = useState(0);
  const [resourceCapacityError, setResourceCapacityError] = useState(false);
  const [pendingPrepare, setPendingPrepare] = useState<{ kind: 'path' | 'standalone'; start: () => void } | null>(null);
  const [preparationFailure, setPreparationFailure] = useState<{
    kind: 'path' | 'standalone';
    exerciseNumber?: number;
    planPath?: number[];
    initialLab?: number;
    message: string;
  } | null>(null);

  // A slow restore must never clobber an attempt the user started manually.
  const startedRef = useRef(false);
  const restoredAttemptRef = useRef(false);
  const sessionSwitchGuardRef = useRef<LatestRequestGuard | null>(null);
  // Latest progress mirror so rapid toggle/start calls don't read a stale closure.
  const studyProgressRef = useRef<PathProgressWire>({ pathId: null, done: [] });
  studyProgressRef.current = studyProgress;

  useEffect(() => {
    const guard = createLatestRequestGuard();
    sessionSwitchGuardRef.current = guard;
    return () => {
      guard.dispose();
      if (sessionSwitchGuardRef.current === guard) {
        sessionSwitchGuardRef.current = null;
      }
    };
  }, []);

  const clearSessionViewState = useCallback(() => {
    sessionSwitchGuardRef.current?.invalidate();
    autoSyncRef.current?.cancel();
    startedRef.current = false;
    setSession(null);
    setExam(null);
    setHistoryDetail(null);
    setCreatingId(null);
    setStartingLab(null);
    setStartingPlanPath(false);
    setLabPrepPhase('provisioning');
    setPausingSession(false);
    setSwitchingSession(false);
    setExitingSession(false);
    setError(null);
    setOpenPathView(null);
    setPracticeBanner(null);
  }, []);

  const handleAuthSessionChange = useCallback(
    (next: AuthSessionWire) => {
      authSessionRef.current = next;
      setAuthSession(next);
      setAuthSessionError(null);
      if (next.authenticated) {
        setAuthRequired(false);
      } else if (shouldRequireInitialAuthGate()) {
        setAuthRequired(true);
        clearSessionViewState();
        forgetAttempt();
      }
      if (shouldResumeAutoSync(next)) {
        autoSyncRef.current?.resume();
      }
      if (!canAutoSync(next)) {
        cancelAutoSync();
      }
    },
    [cancelAutoSync, clearSessionViewState],
  );

  const handlePreviewBypass = useCallback(async () => {
    setPreviewBypassing(true);
    setAuthSessionError(null);
    setAuthNotice(null);
    try {
      const nextSession = await bypassPreviewGoogleAuth();
      handleAuthSessionChange(nextSession);
    } catch (cause) {
      if (!isLockscreenRequiredError(cause)) {
        setAuthSessionError(
          cause instanceof Error && cause.message.trim().length > 0
            ? cause.message
            : 'Could not enter Preview Mode. Please try again.',
        );
      }
    } finally {
      setPreviewBypassing(false);
    }
  }, [handleAuthSessionChange]);

  const refreshAuthSession = useCallback(async (): Promise<AuthSessionWire | null> => {
    try {
      const next = await getAuthSession();
      authSessionRef.current = next;
      setAuthSession(next);
      setAuthSessionError(null);
      if (next.authenticated) {
        setAuthRequired(false);
      } else if (shouldRequireInitialAuthGate()) {
        setAuthRequired(true);
      }
      if (shouldResumeAutoSync(next)) {
        autoSyncRef.current?.resume();
      }
      if (!canAutoSync(next)) {
        cancelAutoSync();
      }
      return next;
    } catch (cause) {
      if (!isLockscreenRequiredError(cause)) {
        setAuthSessionError(cause instanceof Error ? cause.message : 'Could not check Google session.');
      }
      return null;
    } finally {
      setAuthLoading(false);
    }
  }, [cancelAutoSync]);

  useEffect(() => {
    hydrateStoredTheme();
    return () => {
      autoSyncRef.current?.cancel();
    };
  }, []);

  // Boot-first gate: probe GET /api/lockscreen/status before any other /api/* call,
  // and subscribe to global 423 / WS 1008 LOCKSCREEN_REQUIRED re-lock events.
  useEffect(() => {
    const controller = createLockscreenController({
      onLocked: clearSessionViewState,
    });
    lockscreenControllerRef.current = controller;
    setLockscreen(controller.getState());
    const unsubscribe = controller.subscribe((next) => {
      setLockscreen(next);
    });
    void controller.checkStatus();
    return () => {
      unsubscribe();
      controller.dispose();
      if (lockscreenControllerRef.current === controller) {
        lockscreenControllerRef.current = null;
      }
    };
  }, [clearSessionViewState]);

  const handleLockscreenUnlock = useCallback(
    async (passphrase: string, onPassphraseCleared?: () => void) => {
      const controller = lockscreenControllerRef.current;
      if (!controller) {
        onPassphraseCleared?.();
        return false;
      }
      return controller.submitPassphrase(passphrase, onPassphraseCleared);
    },
    [],
  );

  const handleLockscreenRetryStatus = useCallback(() => {
    void lockscreenControllerRef.current?.checkStatus();
  }, []);

  const handleManualLock = useCallback(() => {
    void lockscreenControllerRef.current?.manualLock();
  }, []);

  const accessMode = resolveAppAccessMode({
    authRequired,
    authSession,
    previewRequested,
  });
  const canFetchPersonal =
    canFetchPersonalWorkspaceData(accessMode) &&
    !authLoading &&
    authSession?.authenticated === true;
  const canStartLiveLab = canLaunchLiveLab(accessMode);

  useEffect(() => {
    if (!lockscreenUnlocked) return;
    const callback = consumeNeonAuthCallback();
    if (callback) {
      if (callback.status === 'drive_connected' || callback.status === 'ok') {
        setActiveView('settings');
      }
      if (callback.status === 'processing') {
        setCallbackState(resolveAuthCallbackViewState(callback));
      }
    }
    let active = true;

    const completeAuthBoot = async () => {
      if (callback?.neonJwt) {
        try {
          const exchanged = await exchangeNeonAuthSession(callback.neonJwt);
          if (!active) return;
          authSessionRef.current = exchanged;
          setAuthSession(exchanged);
          setAuthSessionError(null);
          setAuthRequired(!exchanged.authenticated && shouldRequireInitialAuthGate());
          if (exchanged.authenticated) {
            setPreviewRequested(false);
          }
          const resolved = resolveAuthCallbackViewState(
            { provider: 'neon', status: callback.mode === 'signup' ? 'signup_ok' : 'ok', mode: callback.mode },
            exchanged,
          );
          setCallbackState(resolved);
          setAuthNotice({
            tone:
              resolved.kind === 'pending_approval' ||
              (resolved.kind === 'signed_up' && resolved.pendingApproval)
                ? 'info'
                : 'success',
            message: resolved.kind === 'idle' ? 'Signed in with Google.' : resolved.message,
          });
          setAuthLoading(false);
          return;
        } catch (cause) {
          if (!active) return;
          if (!isLockscreenRequiredError(cause)) {
            if (isAccountBannedError(cause)) {
              const message = formatNeonAuthErrorReason('ACCOUNT_BANNED');
              setCallbackState({ kind: 'banned', reason: 'ACCOUNT_BANNED', message });
              setAuthNotice({ tone: 'error', message });
            } else {
              const message =
                cause instanceof Error && cause.message.trim().length > 0
                  ? cause.message
                  : formatNeonAuthErrorReason('exchange_failed');
              setCallbackState({ kind: 'error', reason: 'exchange_failed', message, retryable: true });
              setAuthNotice({ tone: 'error', message });
            }
          }
        } finally {
          if (active) setAuthLoading(false);
        }
        return;
      }

      const fetched = await refreshAuthSession();
      if (!active || !callback) return;
      const resolved = resolveAuthCallbackViewState(callback, fetched);
      setCallbackState(resolved);
      if (callback.status === 'ok' || callback.status === 'signup_ok') {
        setAuthNotice({
          tone:
            resolved.kind === 'pending_approval' ||
            (resolved.kind === 'signed_up' && resolved.pendingApproval)
              ? 'info'
              : 'success',
          message: resolved.kind === 'idle' ? 'Signed in with Google.' : resolved.message,
        });
      } else if (callback.status === 'pending_approval') {
        setAuthNotice({
          tone: 'info',
          message: resolved.kind === 'idle' ? formatNeonAuthErrorReason('pending_approval') : resolved.message,
        });
      } else if (callback.status === 'drive_connected') {
        if (fetched?.authenticated && fetched.drive.scopeGranted && !fetched.drive.enabled) {
          setAuthNotice({
            tone: 'info',
            message: 'Google Drive connected. Review your initial sync setup below.',
          });
          setAutoOpenDrivePreview(true);
        } else {
          setAuthNotice({ tone: 'success', message: 'Google Drive connected.' });
        }
      } else if (callback.status === 'error') {
        setAuthNotice({ tone: 'error', message: formatNeonAuthErrorReason(callback.reason) });
      }
    };

    void completeAuthBoot();
    return () => {
      active = false;
    };
  }, [lockscreenUnlocked, refreshAuthSession]);

  useEffect(() => {
    if (!lockscreenUnlocked) return;
    window.location.hash = activeView;
  }, [lockscreenUnlocked, activeView]);

  // Read-only curriculum metadata allowed without cka_session when
  // CKA_LOCKSCREEN_ENABLED=false: /api/mock-exams, /api/exercises,
  // /api/study/paths, /api/changelog.
  useEffect(() => {
    if (!lockscreenUnlocked) return;
    if (accessMode === 'auth_gate') {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    listMockExams()
      .then((list) => {
        if (!active) return;
        setExams(list);
        if (accessMode === 'interactive') {
          setAuthRequired(false);
        }
        setError(null);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        if (isLockscreenRequiredError(cause)) {
          setError(null);
        } else if (isUnauthorizedApiError(cause)) {
          if (accessMode === 'interactive') {
            setAuthRequired(true);
          }
          setError(null);
        } else if (accessMode === 'interactive') {
          setError(formatBootstrapError(cause));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [lockscreenUnlocked, accessMode]);

  // The exercise ladder feeds the "Exercise by sequence" section; history feeds
  // both that section's completion badges and the History section.
  const handlePersonalRequestError = useCallback((cause: unknown) => {
    if (!isUnauthorizedApiError(cause)) return;
    setAuthRequired(true);
    setAuthSession((previous) =>
      previous ? { ...previous, authenticated: false, user: null } : previous,
    );
    clearSessionViewState();
    forgetAttempt();
  }, [clearSessionViewState]);

  const refreshHistory = useCallback(() => {
    listHistory()
      .then(setHistory)
      .catch(handlePersonalRequestError);
  }, [handlePersonalRequestError]);

  // SPEC 3: attendance days are derived from graded attempts, so they refresh
  // alongside history.
  const refreshAttendance = useCallback(() => {
    getAttendance()
      .then((res) => setAttendance(res.days))
      .catch(handlePersonalRequestError)
      .finally(() => setAttendanceLoading(false));
  }, [handlePersonalRequestError]);

  // SPEC 4: study paths refresh when the profile changes (auto-pick may shift).
  const refreshStudyPaths = useCallback(() => {
    listStudyPaths()
      .then(setStudyPaths)
      .catch(handlePersonalRequestError)
      .finally(() => setStudyPathsLoading(false));
  }, [handlePersonalRequestError]);

  /**
   * After a graded attempt: refresh badges/history/attendance, and SPEC 4 — if a
   * lab was just passed, auto-check it in the active study path.
   */
  const onGraded = useCallback(() => {
    refreshHistory();
    refreshAttendance();
    refreshStudyPaths();
    listHistory()
      .then((entries) => {
        const latest = entries[0];
        if (
          !latest ||
          latest.kind !== 'exercise' ||
          !latest.passed ||
          latest.exerciseNumber === null
        )
          return;
        const base = studyProgressRef.current;
        if (base.pathId === null || base.done.includes(latest.exerciseNumber)) return;
        const next: PathProgressWire = {
          ...base,
          done: [...base.done, latest.exerciseNumber].sort((a, b) => a - b),
        };
        studyProgressRef.current = next;
        setStudyProgress(next);
        saveStudyProgress(next)
          .then((res) => setStudyProgress(res.progress))
          .catch(() => undefined);
      })
      .catch(() => undefined);
    scheduleAutoSync();
  }, [refreshHistory, refreshAttendance, refreshStudyPaths, scheduleAutoSync]);

  useEffect(() => {
    if (!lockscreenUnlocked) return;
    if (accessMode === 'auth_gate') return;
    let active = true;
    listExercises()
      .then((list) => {
        if (active) setExercises(list);
      })
      .catch((cause: unknown) => {
        if (active && accessMode === 'interactive' && isUnauthorizedApiError(cause)) {
          setAuthRequired(true);
        }
      });
    refreshStudyPaths();
    if (accessMode === 'readonly_preview' || accessMode === 'pending_approval') {
      getChangelog()
        .then((res) => {
          if (active) setChangelogContent(res.content);
        })
        .catch(() => undefined);
      return () => {
        active = false;
      };
    }
    // Personal learner endpoints require a settled authenticated session. This
    // also covers local/anonymous boot, where the UI remains usable without a
    // Google session but must not probe protected history or study APIs.
    if (!canFetchPersonal) return;
    refreshHistory();
    refreshAttendance();
    // SPEC 4: load study data on mount (profile + progress + paths).
    getStudyProfile()
      .then((res) => { if (active) setStudyProfile(res.profile); })
      .catch(handlePersonalRequestError);
    getStudyProgress()
      .then((res) => { if (active) setStudyProgress(res.progress); })
      .catch(handlePersonalRequestError);
    return () => {
      active = false;
    };
  }, [lockscreenUnlocked, accessMode, canFetchPersonal, refreshHistory, refreshAttendance, refreshStudyPaths, handlePersonalRequestError]);

  // Restore an in-flight attempt (exam or lab) across a reload once unlocked.
  useEffect(() => {
    if (!lockscreenUnlocked || !canFetchPersonal) return;
    if (restoredAttemptRef.current) return;
    restoredAttemptRef.current = true;
    const stored = readStoredAttempt();
    if (!stored) return;
    let active = true;
    Promise.all([
      getSession(stored.sessionId),
      stored.examId ? getMockExam(stored.examId) : Promise.resolve(null),
    ])
      .then(([fresh, detail]) => {
        if (!active || startedRef.current) return;
        if (fresh.status === 'paused') {
          forgetAttempt();
          return;
        }
        setSession(fresh);
        setExam(detail);
      })
      .catch(() => {
        // The stored attempt is gone (the backend restarted). Start clean, quietly.
        forgetAttempt();
      });
    return () => {
      active = false;
    };
  }, [lockscreenUnlocked, authRequired, authSession?.authenticated]);

  const rememberAttempt = useCallback((created: SessionView, examId: string | null) => {
    try {
      sessionStorage.setItem(ATTEMPT_KEY, JSON.stringify({ sessionId: created.id, examId }));
    } catch {
      // Storage can throw; the attempt itself is unaffected.
    }
  }, []);

  const handleSessionStartError = useCallback(
    (cause: unknown) => {
      if (isResourceCapacityReachedError(cause)) {
        setResourceCapacityError(true);
        setError(null);
        return;
      }
      if (isLabAccessPendingApprovalError(cause)) {
        setError(formatLabAccessBlockedMessage('pending_approval', (cause as Error).message));
        void refreshAuthSession();
        return;
      }
      if (isAccountBannedError(cause)) {
        const message = formatNeonAuthErrorReason('ACCOUNT_BANNED');
        setCallbackState({ kind: 'banned', reason: 'ACCOUNT_BANNED', message });
        setAuthNotice({ tone: 'error', message });
        setError(message);
        void refreshAuthSession();
        return;
      }
      setError((cause as Error).message);
    },
    [refreshAuthSession],
  );

  const start = useCallback(async (examId: string) => {
    if (!canStartLiveLab) {
      setError(formatLabAccessBlockedMessage(accessMode, authSession?.labAccessReason));
      return;
    }
    sessionSwitchGuardRef.current?.invalidate();
    setSwitchingSession(false);
    setExitingSession(false);
    startedRef.current = true;
    setCreatingId(examId);
    setError(null);
    try {
      const [detail, created] = await Promise.all([getMockExam(examId), createSession({ examId })]);
      setExam(detail);
      setSession(created);
      setHistoryDetail(null);
      rememberAttempt(created, examId);
    } catch (cause) {
      handleSessionStartError(cause);
    } finally {
      setCreatingId(null);
    }
  }, [accessMode, authSession?.labAccessReason, canStartLiveLab, handleSessionStartError, rememberAttempt]);

  /** Start (or resume) a single-lab practice session from the sequence. */
  const beginLab = useCallback(async (exerciseNumber: number) => {
    if (!canStartLiveLab) {
      setError(formatLabAccessBlockedMessage(accessMode, authSession?.labAccessReason));
      return;
    }
    sessionSwitchGuardRef.current?.invalidate();
    setSwitchingSession(false);
    setExitingSession(false);
    startedRef.current = true;
    setLabPrepPhase('provisioning');
    setStartingLab(exerciseNumber);
    setError(null);
    setResourceCapacityError(false);
    setPracticeBanner(null);
    setPreparationFailure(null);
    try {
      const created = await createSession({ exerciseNumber });
      setLabPrepPhase('hydrating');
      setExam(null);
      setSession(created);
      setHistoryDetail(null);
      rememberAttempt(created, null);
      setLabPrepPhase('ready');
    } catch (cause) {
      handleSessionStartError(cause);
      if (
        !isResourceCapacityReachedError(cause) &&
        !isLabAccessPendingApprovalError(cause) &&
        !isAccountBannedError(cause) &&
        !isLockscreenRequiredError(cause)
      ) {
        setPreparationFailure({
          kind: 'standalone',
          exerciseNumber,
          message: 'Lab preparation failed. Check your connection and retry.',
        });
      }
    } finally {
      setStartingLab(null);
      setLabPrepPhase('provisioning');
    }
  }, [accessMode, authSession?.labAccessReason, canStartLiveLab, handleSessionStartError, rememberAttempt]);

  const startLab = useCallback((exerciseNumber: number) => {
    setPendingPrepare({ kind: 'standalone', start: () => void beginLab(exerciseNumber) });
  }, [beginLab]);

  /** Start or resume the single guided Plan Path session. */
  const beginPlanPath = useCallback(async (planPath: number[], initialLab?: number) => {
    if (planPath.length === 0) return;
    if (!canStartLiveLab) {
      setError(formatLabAccessBlockedMessage(accessMode, authSession?.labAccessReason));
      return;
    }
    sessionSwitchGuardRef.current?.invalidate();
    setSwitchingSession(false);
    setExitingSession(false);
    startedRef.current = true;
    setLabPrepPhase('provisioning');
    setStartingPlanPath(true);
    setError(null);
    setResourceCapacityError(false);
    setPracticeBanner(null);
    setPreparationFailure(null);
    try {
      const created = await createSession({
        planPath,
        exerciseNumber: initialLab ?? planPath[0],
      });
      setLabPrepPhase('hydrating');
      setExam(null);
      setSession(created);
      setHistoryDetail(null);
      rememberAttempt(created, null);
      setLabPrepPhase('ready');
    } catch (cause) {
      handleSessionStartError(cause);
      if (
        !isResourceCapacityReachedError(cause) &&
        !isLabAccessPendingApprovalError(cause) &&
        !isAccountBannedError(cause) &&
        !isLockscreenRequiredError(cause)
      ) {
        setPreparationFailure({
          kind: 'path',
          planPath: [...planPath],
          initialLab,
          message: 'Learning Path preparation failed. Check your connection and retry.',
        });
      }
    } finally {
      setStartingPlanPath(false);
      setLabPrepPhase('provisioning');
    }
  }, [accessMode, authSession?.labAccessReason, canStartLiveLab, handleSessionStartError, rememberAttempt]);

  const startPlanPath = useCallback((planPath: number[], initialLab?: number) => {
    setPendingPrepare({ kind: 'path', start: () => void beginPlanPath(planPath, initialLab) });
  }, [beginPlanPath]);

  /** Open an already-resumed SessionView directly without a redundant POST /api/sessions. */
  const openResumedSession = useCallback(async (resumed: SessionView) => {
    if (!canStartLiveLab) {
      setError(formatLabAccessBlockedMessage(accessMode, authSession?.labAccessReason));
      return;
    }
    if (!canOpenSessionView(resumed)) return;
    const guard = sessionSwitchGuardRef.current ?? createLatestRequestGuard();
    sessionSwitchGuardRef.current = guard;
    const ticket = guard.next();
    startedRef.current = true;
    setSwitchingSession(true);
    setError(null);
    setPracticeBanner(null);
    let detail: MockExamDetail | null = null;
    try {
      if (resumed.exam?.examId) {
        try {
          detail = await getMockExam(resumed.exam.examId, { signal: ticket.signal });
        } catch (cause) {
          if (!ticket.isCurrent() || isAbortError(cause)) return;
          detail = null;
        }
      }
      if (!ticket.isCurrent()) return;
      setExam(detail);
      setSession(resumed);
      setHistoryDetail(null);
      rememberAttempt(resumed, detail?.id ?? null);
    } finally {
      if (ticket.isCurrent()) {
        setSwitchingSession(false);
      }
    }
  }, [rememberAttempt]);

  /** Pause the live lab session server-side, keep its cluster alive, and return to Practice. */
  const pauseAndLeave = useCallback(async () => {
    if (!session) return;
    sessionSwitchGuardRef.current?.invalidate();
    setSwitchingSession(false);
    setPausingSession(true);
    setError(null);
    try {
      if (session.exerciseNumber) {
        await syncTerminalWorkspace(session.id, {
          exerciseNumber: session.exerciseNumber,
          baseRevision: workspaceRevisionRef.current ?? undefined,
        });
      }
      await pauseSession(session.id);
      setSession(null);
      setExam(null);
      forgetAttempt();
      setActiveView('practice');
      setPracticeBanner('Session paused — workloads kept alive.');
      setSessionsRefreshToken((n) => n + 1);
      refreshHistory();
      refreshAttendance();
    } catch (cause) {
      setError(`Could not pause session: ${(cause as Error).message}`);
    } finally {
      setPausingSession(false);
    }
  }, [session, refreshHistory, refreshAttendance]);

  const exit = useCallback(async () => {
    sessionSwitchGuardRef.current?.invalidate();
    setSwitchingSession(false);
    setExitingSession(true);
    const activeSession = session;
    const id = activeSession?.id;
    try {
      if (!id) return;
      if (activeSession?.exerciseNumber) {
        await syncTerminalWorkspace(id, {
          exerciseNumber: activeSession.exerciseNumber,
          baseRevision: workspaceRevisionRef.current ?? undefined,
        });
      }
      await destroySession(id);
      setSession(null);
      setExam(null);
      forgetAttempt();
      refreshHistory(); // a graded attempt may have landed; refresh the badges
      refreshAttendance();
      setSessionsRefreshToken((n) => n + 1);
    } catch (cause) {
      setError(`Cluster teardown failed: ${(cause as Error).message}`);
    } finally {
      setExitingSession(false);
    }
  }, [session, refreshHistory, refreshAttendance]);

  const handleWorkspaceRevisionChange = useCallback((revision: string | null) => {
    workspaceRevisionRef.current = revision;
  }, []);

  useEffect(() => {
    workspaceRevisionRef.current = null;
  }, [session?.id]);

  const handleSessionUpdated = useCallback((updated: SessionView) => {
    setSession((prev) => (prev && prev.id === updated.id ? { ...prev, ...updated } : prev));
  }, []);

  const refreshPrep = useCallback((prep: ExamPrepWire) => {
    setSession((prev) => (prev ? { ...prev, prep } : prev));
  }, []);

  const enterExam = useCallback(async () => {
    if (!session) return;
    try {
      const fresh = await getSession(session.id);
      setSession(fresh); // fresh.exam is non-null once prep is done, which swaps to ExamScreen
    } catch (cause) {
      setError((cause as Error).message);
    }
  }, [session?.id]);

  /** Open a past attempt's detail; back returns to the start screen. */
  const openHistory = useCallback(async (id: string) => {
    setError(null);
    try {
      const detail = await getHistoryDetail(id);
      setHistoryDetail(detail);
    } catch (cause) {
      setError((cause as Error).message);
    }
  }, []);

  const closeHistory = useCallback(() => setHistoryDetail(null), []);

  // ---- SPEC 4: study paths ----

  /** Save the profile, then re-lay out paths (auto-pick may shift). */
  const saveProfile = useCallback((profile: LearnerProfileWire) => {
    setStudySaving(true);
    setStudyProfile(profile); // optimistic so sliders feel live
    saveStudyProfile(profile)
      .then((res) => {
        setStudyProfile(res.profile);
        scheduleAutoSync();
      })
      .catch(() => undefined)
      .finally(() => {
        setStudySaving(false);
        refreshStudyPaths();
      });
  }, [refreshStudyPaths, scheduleAutoSync]);

  /** Sync an already-saved profile (e.g. from Settings) without a duplicate PUT. */
  const applySavedProfile = useCallback((profile: LearnerProfileWire) => {
    setStudyProfile(profile);
    refreshStudyPaths();
    scheduleAutoSync();
  }, [refreshStudyPaths, scheduleAutoSync]);

  /** Mark a path as the active one (progress.pathId). */
  const startPath = useCallback((pathId: string) => {
    const next: PathProgressWire = { ...studyProgressRef.current, pathId };
    studyProgressRef.current = next;
    setStudyProgress(next);
    setStudySaving(true);
    saveStudyProgress(next)
      .then((res) => {
        setStudyProgress(res.progress);
        scheduleAutoSync();
      })
      .catch(() => undefined)
      .finally(() => setStudySaving(false));
  }, [scheduleAutoSync]);

  /** Toggle a lab's done flag inside the active path, persisting the change. */
  const toggleDone = useCallback((exerciseNumber: number) => {
    const base = studyProgressRef.current;
    const set = new Set(base.done);
    if (set.has(exerciseNumber)) set.delete(exerciseNumber);
    else set.add(exerciseNumber);
    const next: PathProgressWire = { ...base, done: [...set].sort((a, b) => a - b) };
    studyProgressRef.current = next;
    setStudyProgress(next);
    setStudySaving(true);
    saveStudyProgress(next)
      .then((res) => {
        setStudyProgress(res.progress);
        scheduleAutoSync();
      })
      .catch(() => undefined)
      .finally(() => setStudySaving(false));
  }, [scheduleAutoSync]);

  /** Open the laid-out detail view for one path. */
  const viewPath = useCallback((pathId: string) => {
    setOpenPathLoading(true);
    setOpenPathView(null);
    getStudyPlan(pathId)
      .then(setOpenPathView)
      .catch(() => setOpenPathView(null))
      .finally(() => setOpenPathLoading(false));
  }, []);

  const closePath = useCallback(() => setOpenPathView(null), []);

  const refreshWorkspaceAfterChange = useCallback(() => {
    refreshHistory();
    refreshAttendance();
    refreshStudyPaths();
    getStudyProfile()
      .then((res) => setStudyProfile(res.profile))
      .catch(() => undefined);
    getStudyProgress()
      .then((res) => {
        studyProgressRef.current = res.progress;
        setStudyProgress(res.progress);
      })
      .catch(() => undefined);
    setOpenPathView(null);
    setPracticeBanner(null);
    setSessionsRefreshToken((n) => n + 1);
  }, [refreshHistory, refreshAttendance, refreshStudyPaths]);

  const handleAfterReset = useCallback(() => {
    // US-6 safeguard: local reset must never trigger auto-sync (cancel any queued timer).
    cancelAutoSync();
    refreshWorkspaceAfterChange();
  }, [cancelAutoSync, refreshWorkspaceAfterChange]);

  const handleAfterDriveSync = useCallback(() => {
    refreshWorkspaceAfterChange();
  }, [refreshWorkspaceAfterChange]);

  const canManualLock = shouldShowLockButton(lockscreen);
  const onLockAction = canManualLock ? handleManualLock : undefined;

  // Keep these callbacks in the unconditional hook section. The lockscreen can
  // transition from locked to unlocked without remounting App.
  const handleCheckApprovalStatus = useCallback(() => {
    setCheckingApproval(true);
    void refreshAuthSession().finally(() => setCheckingApproval(false));
  }, [refreshAuthSession]);

  const handleSignOutPending = useCallback(() => {
    setSigningOutPending(true);
    void logoutAuth()
      .then(() => refreshAuthSession())
      .then(() => {
        setPreviewRequested(false);
        setCallbackState({ kind: 'idle' });
      })
      .finally(() => setSigningOutPending(false));
  }, [refreshAuthSession]);

  if (lockscreen.phase === 'checking') {
    return (
      <main
        data-testid="lockscreen-checking"
        aria-busy="true"
        className="flex min-h-full items-center justify-center bg-ink px-4 py-12 text-inv"
      >
        <div className="w-full max-w-md rounded-2xl border border-ink-line bg-ink-2 p-7 shadow-lift">
          <div className="flex items-center gap-2.5">
            <BrandLogo size="md" variant="full" />
          </div>
          <p className="mt-5 font-mono text-[12.5px] text-inv-muted">
            Checking environment access…
          </p>
        </div>
      </main>
    );
  }

  if (lockscreen.phase === 'locked') {
    return (
      <LockScreenGate
        statusError={lockscreen.statusError}
        errorMessage={lockscreen.errorMessage}
        cooldownSeconds={lockscreen.cooldownSeconds}
        submitting={lockscreen.submitting}
        checkingStatus={lockscreen.checkingStatus}
        onUnlock={handleLockscreenUnlock}
        onRetryStatus={handleLockscreenRetryStatus}
      />
    );
  }

  if (accessMode === 'auth_gate') {
    return (
      <AuthGate
        authSession={authSession}
        authLoading={authLoading}
        authNotice={authNotice}
        authSessionError={authSessionError}
        callbackState={callbackState}
        onDismissCallback={() => {
          setCallbackState({ kind: 'idle' });
          setAuthNotice(null);
        }}
        onDismissAuthNotice={() => setAuthNotice(null)}
        onPreviewBypass={handlePreviewBypass}
        previewBypassing={previewBypassing}
        onEnterPreview={() => setPreviewRequested(true)}
        onAuthSessionChange={handleAuthSessionChange}
        onLock={onLockAction}
        locking={lockscreen.locking}
      />
    );
  }

  if (accessMode === 'readonly_preview' || accessMode === 'pending_approval') {
    return (
      <CurriculumPreviewView
        mode={accessMode}
        exercises={exercises}
        exams={exams}
        studyPaths={studyPaths}
        changelog={changelogContent}
        loading={loading}
        notice={error}
        onSignIn={accessMode === 'readonly_preview' ? () => setPreviewRequested(false) : undefined}
        userEmail={authSession?.user?.email}
        labAccessReason={authSession?.labAccessReason}
        checkingApproval={checkingApproval}
        signingOut={signingOutPending}
        onCheckApproval={handleCheckApprovalStatus}
        onSignOut={handleSignOutPending}
        onLock={onLockAction}
        locking={lockscreen.locking}
      />
    );
  }

  if (historyDetail) {
    return (
      <HistoryDetailScreen
        detail={historyDetail}
        onBack={closeHistory}
        onLock={onLockAction}
        locking={lockscreen.locking}
      />
    );
  }

  if (session && exam) {
    // The exam clock only starts once the environment is seeded.
    if (!session.exam) {
      return (
        <PrepScreen
          session={session}
          exam={exam}
          prep={session.prep}
          onRefresh={refreshPrep}
          onEnter={() => void enterExam()}
          onBack={() => void exit()}
          onLock={onLockAction}
          locking={lockscreen.locking}
        />
      );
    }
    // Keyed on the session so a new attempt remounts the screen with a fresh
    // clock instead of inheriting the previous attempt's state.
    return (
      <ExamScreen
        key={session.id}
        session={session}
        exam={exam}
        history={history}
        onExit={() => void exit()}
        onGraded={onGraded}
        onSwitchSession={openResumedSession}
        switchingSession={switchingSession}
        exitingSession={exitingSession}
        onSessionUpdated={handleSessionUpdated}
        onWorkspaceRevisionChange={handleWorkspaceRevisionChange}
        onLock={onLockAction}
        locking={lockscreen.locking}
      />
    );
  }

  // A lab-only session (no mock exam) opens straight into the lab panel.
  if (session && !exam) {
    return (
      <ExamScreen
        key={session.id}
        session={session}
        exam={null}
        history={history}
        onExit={() => void exit()}
        onPauseSession={() => void pauseAndLeave()}
        pausingSession={pausingSession}
        onGraded={onGraded}
        onSwitchSession={openResumedSession}
        switchingSession={switchingSession}
        exitingSession={exitingSession}
        onSessionUpdated={handleSessionUpdated}
        onWorkspaceRevisionChange={handleWorkspaceRevisionChange}
        onLock={onLockAction}
        locking={lockscreen.locking}
      />
    );
  }

  return (
    <>
      <StartScreen
        exams={exams}
        loading={loading}
        creatingId={creatingId}
        error={error}
        onStart={(id) => void start(id)}
        exercises={exercises}
        history={history}
        attendance={attendance}
        attendanceLoading={attendanceLoading}
        startingLab={startingLab}
        onStartLab={(number) => void startLab(number)}
        startingPlanPath={startingPlanPath}
        onStartPlanPath={(planPath, initialLab) => void startPlanPath(planPath, initialLab)}
        onOpenResumedSession={openResumedSession}
        resourceCapacityError={resourceCapacityError}
        onResourceCapacityRefresh={() => setResourceCapacityError(false)}
        practiceBanner={practiceBanner}
        onDismissPracticeBanner={() => setPracticeBanner(null)}
        sessionsRefreshToken={sessionsRefreshToken}
        onAfterReset={handleAfterReset}
        onAfterDriveSync={handleAfterDriveSync}
        onProgressChanged={scheduleAutoSync}
        authSession={authSession}
        authLoading={authLoading}
        authSessionError={authSessionError}
        authNotice={authNotice}
        onDismissAuthNotice={() => setAuthNotice(null)}
        autoOpenDrivePreview={autoOpenDrivePreview}
        onAutoOpenDrivePreviewConsumed={() => setAutoOpenDrivePreview(false)}
        onAuthSessionChange={handleAuthSessionChange}
        onRefreshAuthSession={refreshAuthSession}
        onOpenHistory={(id) => void openHistory(id)}
        studyPaths={studyPaths}
        studyPathsLoading={studyPathsLoading}
        studyProfile={studyProfile}
        studyProgress={studyProgress}
        studySaving={studySaving}
        openPathView={openPathView}
        openPathLoading={openPathLoading}
        onSaveProfile={saveProfile}
        onProfileSaved={applySavedProfile}
        onStartPath={startPath}
        onToggleDone={toggleDone}
        onViewPath={viewPath}
        onClosePath={closePath}
        activeView={activeView}
        onSelectView={setActiveView}
        mobileOpen={mobileOpen}
        onMobileChange={setMobileOpen}
        onLock={onLockAction}
        locking={lockscreen.locking}
      />

      {startingLab !== null || startingPlanPath ? (
        <LabPrepDialog
          target={
            startingPlanPath
              ? { kind: 'plan-path' }
              : {
                  kind: 'lab',
                  labNumber: startingLab!,
                  title: exercises.find((e) => e.number === startingLab)?.title,
                }
          }
          phase={labPrepPhase}
        />
      ) : null}
      {pendingPrepare ? (
        <aside
          role="alertdialog"
          aria-label="Resource retention before lab preparation"
          className="fixed inset-x-3 bottom-3 z-50 mx-auto max-w-xl rounded-lg border border-time/50 bg-ink-2 p-4 shadow-2xl sm:inset-x-auto sm:right-5"
        >
          <h2 className="text-sm font-semibold text-inv">Before preparing this session</h2>
          <p className="mt-1 text-[12.5px] leading-5 text-inv-muted">
            {pendingPrepare.kind === 'path' ? 'Path resources are retained for 48 hours' : 'Standalone resources are retained for 24 hours'} after a pause or stop. The exact deletion deadline appears in Asia/Jakarta (GMT+7 / WIB) after pause/stop. Maximum active learner container resources: 7.
          </p>
          <div className="mt-3 flex justify-end gap-2">
            <button type="button" onClick={() => setPendingPrepare(null)} className="rounded border border-ink-line px-3 py-1.5 text-xs text-inv-muted">Cancel</button>
            <button type="button" onClick={() => { const next = pendingPrepare.start; setPendingPrepare(null); next(); }} className="rounded border border-green/50 bg-green/15 px-3 py-1.5 text-xs font-semibold text-green">Continue to prepare</button>
          </div>
        </aside>
      ) : null}
      {preparationFailure ? (
        <aside
          role="alertdialog"
          aria-label="Lab preparation failed"
          data-testid="lab-preparation-error"
          className="fixed inset-x-3 bottom-3 z-50 mx-auto max-w-xl rounded-lg border border-critical/50 bg-ink-2 p-4 shadow-2xl sm:inset-x-auto sm:right-5"
        >
          <h2 className="text-sm font-semibold text-inv">Preparation could not finish</h2>
          <p className="mt-1 text-[12.5px] leading-5 text-critical">{preparationFailure.message}</p>
          <div className="mt-3 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setPreparationFailure(null)}
              className="min-h-[44px] rounded border border-ink-line px-3 py-1.5 text-xs text-inv-muted"
            >
              Dismiss
            </button>
            <button
              type="button"
              data-testid="lab-preparation-retry"
              onClick={() => {
                const failure = preparationFailure;
                setPreparationFailure(null);
                if (failure.kind === 'path' && failure.planPath) {
                  void beginPlanPath(failure.planPath, failure.initialLab);
                } else if (failure.exerciseNumber != null) {
                  void beginLab(failure.exerciseNumber);
                }
              }}
              className="min-h-[44px] rounded border border-green/50 bg-green/15 px-3 py-1.5 text-xs font-semibold text-green"
            >
              Retry preparation
            </button>
          </div>
        </aside>
      ) : null}
    </>
  );
}
