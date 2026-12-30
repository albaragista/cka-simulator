import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { TopBar, type Mode } from '../components/TopBar.tsx';
import { SessionTabs } from '../components/SessionTabs.tsx';
import { QuestionPanel } from '../components/QuestionPanel.tsx';
import { ExercisePanel, EMPTY_LAB_TASK_STATE, type LabTaskState } from '../components/ExercisePanel.tsx';
import { TerminalPane } from '../components/TerminalPane.tsx';
import { Navigator } from '../components/Navigator.tsx';
import { useCountdown } from '../hooks/useCountdown.ts';
import { useVisualViewport } from '../hooks/useVisualViewport.ts';
import { useMobileMode } from '../lib/mobileMode.ts';
import {
  getKnowledgeRead,
  getLabNotes,
  getSession,
  getSubmittedExam,
  listExercises,
  listSessions,
  resumeSession,
  revealAnswer,
  setKnowledgeRead,
  submitExam,
  updateSessionExercise,
  verifyTask,
  type ApiRequestError,
  type SubmitExamResult,
} from '../lib/api.ts';
import { KnowledgeArticleCard } from '../components/KnowledgeArticleCard.tsx';
import { MarkdownReader } from '../components/MarkdownReader.tsx';
import {
  createLabSwitchController,
  createLatestRequestGuard,
  createTabSwitchController,
  isAbortError,
  type LabSwitchController,
  type LabSwitchState,
  type LatestRequestGuard,
  type TabSwitchController,
  type TabSwitchState,
} from '../lib/labSwitch.ts';
import { getKnowledgeForLab } from '../lib/knowledgeBase.ts';
import { deadlineAfterSubmit, deadlineFrom, isRevealed, isSubmitted, nextRevealPhase, nextSubmitPhase, revealedCount, submitButton, submitToast, type RevealPhase, type SubmitPhase } from '../lib/examState.ts';
import { formatDuration, pauseRemaining, resumeDeadline } from '../lib/timer.ts';
import { PauseOverlay } from '../components/PauseOverlay.tsx';
import type { ExerciseSummary, HistoryEntry, MockExamDetail, MockQuestion, QuestionResultWire, ResourceRetentionWire, SessionSummaryWire, SessionView, SubmitReason, TaskSystemState, TaskVerifyResultWire } from '../lib/types.ts';
import { allPassed, nextUnlockedIndex, rowStates } from '../lib/taskChecklist.ts';
import { passingExerciseNumbers } from '../lib/history.ts';
import type { LabNoteSummary } from '../lib/api.ts';

const RESYNC_MS = 30_000;
const CONFIRM_MS = 4_000;
/** Re-render at least this often so the clock never waits on the server resync. */
const MIN_TICK_MS = 500;
const TASK_PANE_DEFAULT_PX = 480;
const TASK_PANE_MIN_PX = 352;
const TASK_PANE_MAX_RATIO = 0.55;

export type MobileWorkspaceTab = 'task' | 'terminal' | 'aux';

interface ExamScreenProps {
  session: SessionView;
  /** Null for a lab-only practice session opened from the sequence. */
  exam: MockExamDetail | null;
  onExit: () => void;
  /** Pause the lab session server-side (keep cluster alive) and return to Practice. */
  onPauseSession?: () => void;
  pausingSession?: boolean;
  /** Called after a successful submit or lab grade so history refreshes. */
  onGraded: () => void;
  /** Attempt history, so exercise completion reflects persisted passing grades. */
  history: HistoryEntry[];
  /** Switch to another active or paused session from the tab strip. */
  onSwitchSession?: (session: SessionView) => void;
  /** True while App is transitioning to another session. */
  switchingSession?: boolean;
  /** True while App is tearing down / exiting the current session. */
  exitingSession?: boolean;
  /** Called when the server confirms an updated SessionView (e.g. lab switch PATCH). */
  onSessionUpdated?: (session: SessionView) => void;
  /** Latest Drive workspace revision for conflict-aware pause/end sync. */
  onWorkspaceRevisionChange?: (revision: string | null) => void;
  /** Present when the server admin passphrase lock screen is enabled and unlocked. */
  onLock?: () => void;
  locking?: boolean;
  /** Optional mobile-mode override for deterministic SSR/unit tests (defaults to useMobileMode().isMobileMode). */
  mobileMode?: boolean;
  /** Optional initial mobile workspace tab for deterministic SSR/unit tests. */
  initialMobileTab?: MobileWorkspaceTab;
  /** Optional initial exercises list for deterministic SSR/unit tests. */
  initialExercises?: ExerciseSummary[];
}

/** Verification state for one question or one lab: server verdicts + self notes. */
interface TaskVerifyStore {
  results: Record<number, TaskVerifyResultWire>;
  system: Record<number, TaskSystemState>;
  selfChecked: Set<number>;
}

const EMPTY_STORE: TaskVerifyStore = { results: {}, system: {}, selfChecked: new Set() };

/** Which checklist the action targets: a mock question or a practice lab. */
type VerifyTarget = { kind: 'question'; number: number } | { kind: 'lab'; number: number };

export function ExamScreen({
  session,
  exam,
  onExit,
  onPauseSession,
  pausingSession = false,
  onGraded,
  history,
  onSwitchSession,
  switchingSession = false,
  exitingSession = false,
  onSessionUpdated,
  onWorkspaceRevisionChange,
  onLock,
  locking = false,
  mobileMode,
  initialMobileTab = 'task',
  initialExercises,
}: ExamScreenProps) {
  const { isMobileMode: detectedMobileMode } = useMobileMode();
  const isMobileMode = mobileMode ?? detectedMobileMode;
  const isLabOnly = exam === null;
  useVisualViewport({ pinScrollTop: isMobileMode });

  const [mobileTab, setMobileTab] = useState<MobileWorkspaceTab>(initialMobileTab);
  const [mobileAuxView, setMobileAuxView] = useState<'nav' | 'ref'>(() => (isLabOnly && initialMobileTab === 'aux' ? 'ref' : 'nav'));
  const [taskPeekExpanded, setTaskPeekExpanded] = useState(false);
  const [taskPaneWidth, setTaskPaneWidth] = useState(() => {
    try {
      const stored = Number(window.localStorage.getItem('cka:task-pane-width'));
      return Number.isFinite(stored) && stored >= TASK_PANE_MIN_PX ? stored : TASK_PANE_DEFAULT_PX;
    } catch {
      return TASK_PANE_DEFAULT_PX;
    }
  });
  const [labNotes, setLabNotes] = useState<LabNoteSummary[]>([]);
  const [notesOpen, setNotesOpen] = useState(false);
  const noteFocusRef = useRef<number | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem('cka:task-pane-width', String(taskPaneWidth));
    } catch {
      // Browser storage is optional.
    }
  }, [taskPaneWidth]);

  const questions = exam?.questions ?? [];
  const first = questions[0]?.number ?? 1;
  const total = questions.length;

  // A lab-only session opens straight into exercise mode; an exam opens on exam mode.
  const [mode, setMode] = useState<Mode>(isLabOnly ? 'exercise' : 'exam');
  const [current, setCurrent] = useState(first);
  const [answered, setAnswered] = useState<Set<number>>(() => new Set());
  const [flagged, setFlagged] = useState<Set<number>>(() => new Set());
  const [visited, setVisited] = useState<Set<number>>(() => new Set([first]));

  // The deadline must come from the attempt the server just created. Seeding
  // it from `session.exam` alone froze the clock at 00:00:00 whenever that
  // payload arrived without timing (the create response used to send `exam:null`).
  // A lab-only session has no exam clock.
  const [deadlineAt, setDeadlineAt] = useState<number | null>(() => deadlineFrom(session.exam, Date.now()));
  const [phase, setPhase] = useState<SubmitPhase>(isSubmitted(session.exam) ? 'submitted' : 'idle');
  const [submitError, setSubmitError] = useState<string | null>(null);
  // The full weighted result (score/pass/per-question + suggestions). Comes
  // straight from the submit response, or re-fetched after a reload so a
  // submitted attempt still shows its review without re-grading twice.
  const [result, setResult] = useState<SubmitExamResult | null>(null);

  const [revealPhases, setRevealPhases] = useState<Record<number, RevealPhase>>({});
  // Seeded from the session payload so a reload keeps the answers already revealed.
  const [revealedNumbers, setRevealedNumbers] = useState<Set<number>>(
    () => new Set(session.exam?.revealedQuestions ?? []),
  );
  const [revealError, setRevealError] = useState<string | null>(null);
  // Solutions are not part of the exam payload; they arrive only from the reveal
  // endpoint, so keep what it returned for the rest of the attempt.
  const [revealedSolutions, setRevealedSolutions] = useState<Record<number, NonNullable<MockQuestion['solution']>>>({});

  // Live per-task verification, keyed by question number and by lab number.
  // The server verdicts are authoritative (they gate unlocking and completion);
  // the self-check ticks are the learner's own journey notes and never gate.
  const [questionTask, setQuestionTask] = useState<Record<number, TaskVerifyStore>>({});
  const [labTask, setLabTask] = useState<Record<number, TaskVerifyStore>>({});

  const questionTaskRef = useRef(questionTask);
  questionTaskRef.current = questionTask;
  const labTaskRef = useRef(labTask);
  labTaskRef.current = labTask;

  const phaseRef = useRef(phase);
  phaseRef.current = phase;

  const allDone = answered.size === total;
  const submitted = phase === 'submitted';

  // Even with a correct deadline the screen only re-renders when the set state
  // changes; this watermark makes the clock tick by itself.
  const [, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (submitted || deadlineAt === null) return;
    const timer = window.setInterval(() => setNow(Date.now()), MIN_TICK_MS);
    return () => window.clearInterval(timer);
  }, [submitted, deadlineAt]);

  const doSubmit = useCallback(
    async (reason: SubmitReason) => {
      if (phaseRef.current === 'submitted' || phaseRef.current === 'submitting') return;
      phaseRef.current = 'submitting';
      setPhase('submitting'); // guards the auto-submit/manual race
      try {
        // The backend grades every question and returns the full weighted
        // breakdown; render results straight from this response (no re-grade).
        const outcome = await submitExam(session.id, reason);
        setDeadlineAt(deadlineAfterSubmit(outcome.exam));
        setSubmittedState();
        setSubmitError(null);
        setResult(outcome);
        onGraded();
      } catch (error) {
        phaseRef.current = 'idle';
        setPhase('idle');
        setSubmitError((error as Error).message);
      }
    },
    [session.id, onGraded],
  );

  function setSubmittedState() {
    phaseRef.current = 'submitted';
    setPhase('submitted');
  }

  const remainingMs = useCountdown(deadlineAt, () => {
    // A paused session must not auto-submit even if the underlying (still
    // ticking) deadline lapses while paused — the frozen clock is what the
    // learner sees, and resume will re-anchor it.
    if (pausedRef.current) return;
    void doSubmit('timeout');
  });

  // Pause is a client-only freeze of the practice clock (lab-only exercise
  // sessions). While paused we stop charging time: the frozen remaining is
  // captured at the pause instant, the expiry auto-submit is suppressed, and
  // the server resync is not allowed to re-anchor the deadline. Resume
  // re-anchors a fresh deadline from the frozen value.
  const [paused, setPaused] = useState(false);
  const [pausedRemainingMs, setPausedRemainingMs] = useState(0);
  const pausedRef = useRef(false);
  pausedRef.current = paused;

  // A lab-only practice session has no exam clock (`deadlineAt === null`, the
  // TopBar reads 00:00:00), so the gate must not require remaining > 0 — pause
  // is still meaningful there as a freeze of the (absent) countdown plus the
  // blurred overlay. Everything else still requires an active exercise attempt.
  const canPause = isLabOnly && mode === 'exercise' && !submitted;

  const togglePause = useCallback(() => {
    if (pausedRef.current) {
      // Resume: re-anchor the live deadline from the frozen remaining so the
      // time spent paused is not deducted. A session that had no clock to begin
      // with (lab-only) keeps `null` — resuming must not mint a fresh deadline
      // out of a zero frozen value, which would instantly lapse and auto-submit.
      setDeadlineAt(deadlineAt === null ? null : resumeDeadline(pausedRemainingMs, Date.now()));
      pausedRef.current = false;
      setPaused(false);
      return;
    }
    if (!canPause) return;
    // Capture the frozen remaining at the pause instant; `null` stays `null`
    // (nothing to freeze) and resume preserves that.
    setPausedRemainingMs(deadlineAt === null ? 0 : pauseRemaining(deadlineAt, Date.now()));
    pausedRef.current = true;
    setPaused(true);
  }, [canPause, deadlineAt, pausedRemainingMs]);

  // The displayed clock reads the frozen value while paused, otherwise the live
  // countdown. Suppress the auto-submit while paused so holding the deadline at
  // (or near) zero cannot fire a timeout submit.
  const displayRemainingMs = paused ? pausedRemainingMs : remainingMs;

  // If the attempt was already submitted before this screen mounted (a reload
  // or a resync after a backend restart), fetch its graded review so the
  // results are shown without re-grading each question separately.
  useEffect(() => {
    if (!submitted || result) return;
    let active = true;
    void getSubmittedExam(session.id)
      .then((review) => {
        if (active) setResult(review);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [submitted, result, session.id]);

  // Re-align with the server clock periodically so tab throttling or clock skew
  // cannot extend the attempt. A 404 after a backend restart means the attempt
  // is gone; the held session state would otherwise tick at 00:00:00 forever.
  const [lost, setLost] = useState(false);
  useEffect(() => {
    if (submitted || lost) return;
    let active = true;
    const probe = async () => {
      try {
        const fresh = await getSession(session.id);
        if (!active) return;
        if (!fresh.exam) return;
        // While paused, keep the frozen clock: do not let the server re-anchor
        // the deadline or a resync would silently un-pause the session.
        if (!pausedRef.current) setDeadlineAt(deadlineFrom(fresh.exam, Date.now()));
        if (fresh.exam.submitted && phaseRef.current !== 'submitted') setSubmittedState();
      } catch (error) {
        if (active && (error as ApiRequestError).sessionsLost) setLost(true);
      }
    };
    void probe(); // immediately, so a restart is caught without waiting a resync
    const timer = window.setInterval(probe, RESYNC_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [session.id, submitted, lost]);

  useEffect(() => {
    if (phase !== 'confirming') return;
    const timer = window.setTimeout(() => setPhase((prev) => (prev === 'confirming' ? 'idle' : prev)), CONFIRM_MS);
    return () => window.clearTimeout(timer);
  }, [phase]);

  const handleManualSubmit = useCallback(() => {
    const next = nextSubmitPhase(phaseRef.current, allDone);
    if (next === 'submitting') {
      void doSubmit('manual');
      return;
    }
    phaseRef.current = next;
    setPhase(next);
  }, [allDone, doSubmit]);

  const goTo = (number: number) => {
    if (number < 1 || number > questions.length) return;
    setCurrent(number);
    setVisited((prev) => (prev.has(number) ? prev : new Set(prev).add(number)));
  };

  const question = questions.find((candidate) => candidate.number === current) ?? questions[0] ?? null;
  const index = question ? questions.findIndex((candidate) => candidate.number === question.number) : 0;

  const toggle = (setter: typeof setAnswered) => {
    if (!question) return;
    const number = question.number;
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(number)) next.delete(number);
      else next.add(number);
      return next;
    });
  };

  const phaseFor = (n: number): RevealPhase => revealPhases[n] ?? 'idle';

  const storeFor = (target: VerifyTarget): TaskVerifyStore =>
    (target.kind === 'question' ? questionTaskRef.current[target.number] : labTaskRef.current[target.number]) ??
    EMPTY_STORE;

  const updateStore = (target: VerifyTarget, mutate: (store: TaskVerifyStore) => TaskVerifyStore) => {
    if (target.kind === 'question') {
      setQuestionTask((prev) => ({ ...prev, [target.number]: mutate(prev[target.number] ?? EMPTY_STORE) }));
    } else {
      setLabTask((prev) => ({ ...prev, [target.number]: mutate(prev[target.number] ?? EMPTY_STORE) }));
    }
  };

  const callVerify = (target: VerifyTarget, index: number) =>
    verifyTask(
      session.id,
      target.kind === 'question'
        ? { questionNumber: target.number, index }
        : { exerciseNumber: target.number, index },
    );

  // Precheck answers "is my task already correct?" without committing anything:
  // it only refreshes the system indicator, so a locked row stays locked.
  const handlePrecheck = async (target: VerifyTarget, index: number) => {
    if (storeFor(target).system[index] === 'checking') return;
    updateStore(target, (store) => ({ ...store, system: { ...store.system, [index]: 'checking' } }));
    try {
      const result = await callVerify(target, index);
      updateStore(target, (store) => ({
        ...store,
        system: { ...store.system, [index]: result.passed ? 'correct' : 'incorrect' },
      }));
    } catch {
      updateStore(target, (store) => ({ ...store, system: { ...store.system, [index]: 'incorrect' } }));
    }
  };

  // Check task is the committing check: it records the verdict (unlocking the
  // next row) and auto-completes a question once every row has passed.
  const handleVerify = async (target: VerifyTarget, index: number, total: number) => {
    const store = storeFor(target);
    if (store.system[index] === 'checking') return;
    if (nextUnlockedIndex(store.results, total) !== index) return;
    updateStore(target, (prev) => ({ ...prev, system: { ...prev.system, [index]: 'checking' } }));
    try {
      const result = await callVerify(target, index);
      const results = { ...store.results, [index]: result };
      updateStore(target, (prev) => ({
        ...prev,
        results,
        system: { ...prev.system, [index]: result.passed ? 'correct' : 'incorrect' },
      }));
      if (target.kind === 'question' && allPassed(results, total)) {
        setAnswered((prev) => (prev.has(target.number) ? prev : new Set(prev).add(target.number)));
      }
    } catch {
      updateStore(target, (prev) => ({ ...prev, system: { ...prev.system, [index]: 'incorrect' } }));
    }
  };

  // The self-check tick is the learner's own note; it never gates or completes.
  const handleSelfCheck = (target: VerifyTarget, index: number) => {
    updateStore(target, (store) => {
      const selfChecked = new Set(store.selfChecked);
      if (selfChecked.has(index)) selfChecked.delete(index);
      else selfChecked.add(index);
      return { ...store, selfChecked };
    });
  };

  // Reveal is a one-way gate: press opens the warning, confirm fetches the
  // solution, and a revealed answer stays revealed for the rest of the attempt.
  const handleRevealPress = () => {
    if (!question) return;
    const n = question.number;
    setRevealError(null);
    setRevealPhases((prev) => ({ ...prev, [n]: nextRevealPhase(prev[n] ?? 'idle', 'press') }));
  };

  const handleRevealCancel = () => {
    if (!question) return;
    const n = question.number;
    setRevealPhases((prev) => ({ ...prev, [n]: nextRevealPhase(prev[n] ?? 'idle', 'cancel') }));
  };

  const handleRevealConfirm = async () => {
    if (!question) return;
    const n = question.number;
    setRevealError(null);
    setRevealPhases((prev) => ({ ...prev, [n]: 'revealing' }));
    try {
      const result = await revealAnswer(session.id, n);
      if (result.solution) setRevealedSolutions((prev) => ({ ...prev, [n]: result.solution as NonNullable<MockQuestion['solution']> }));
      setRevealedNumbers((prev) => new Set([...prev, ...(result.exam.revealedQuestions ?? [n])]));
      setRevealPhases((prev) => ({ ...prev, [n]: nextRevealPhase('revealing', 'done') }));
    } catch (error) {
      setRevealError((error as Error).message);
      setRevealPhases((prev) => ({ ...prev, [n]: 'warning' }));
    }
  };

  // A reload brings revealedNumbers back but not the solution text, so re-fetch
  // the solution for questions already revealed (the endpoint is idempotent).
  useEffect(() => {
    if (submitted) return;
    for (const n of revealedNumbers) {
      if (revealedSolutions[n]) continue;
      void revealAnswer(session.id, n)
        .then((result) => {
          if (result.solution) {
            setRevealedSolutions((prev) => ({ ...prev, [n]: result.solution as NonNullable<MockQuestion['solution']> }));
          }
        })
        .catch(() => undefined);
    }
  }, [revealedNumbers, revealedSolutions, session.id, submitted]);

  // Keyboard: j/k or arrows step, d marks done, f flags.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA)$/.test(target.tagName))) return;
      if (mode !== 'exam') return;
      switch (event.key) {
        case 'j':
        case 'ArrowDown':
          event.preventDefault();
          goTo(current + 1);
          break;
        case 'k':
        case 'ArrowUp':
          event.preventDefault();
          goTo(current - 1);
          break;
        case 'd':
          toggle(setAnswered);
          break;
        case 'f':
          toggle(setFlagged);
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // Exercise mode runs off the authored practice bundle, loaded once.
  // Seed `lab` from `session.exerciseNumber` so starting or resuming Lab N opens Lab N directly.
  const isBlankCluster = !session.exam && session.exerciseNumber == null;
  const hasExam = Boolean(session.exam);
  const [exercises, setExercises] = useState<ExerciseSummary[]>(() => initialExercises ?? []);
  const [activeSessions, setActiveSessions] = useState<SessionSummaryWire[]>([]);
  const labSwitchControllerRef = useRef<LabSwitchController | null>(null);
  const onSessionUpdatedRef = useRef(onSessionUpdated);
  onSessionUpdatedRef.current = onSessionUpdated;
  const [labSwitchState, setLabSwitchState] = useState<LabSwitchState>(() => ({
    selectedLab: session.exerciseNumber ?? null,
    confirmedLab: session.exerciseNumber ?? null,
    inFlightLab: null,
    pendingLab: null,
    error: null,
    failedLab: null,
  }));
  const lab = labSwitchState.selectedLab;
  const [referenceOpen, setReferenceOpen] = useState(false);
  const [knowledgeReadIds, setKnowledgeReadIds] = useState<Set<string>>(new Set());
  const [docViewer, setDocViewer] = useState<{
    label: string;
    href: string;
    content: string | null;
    loading: boolean;
    error: string | null;
  } | null>(null);

  const docGuardRef = useRef<LatestRequestGuard | null>(null);
  useEffect(() => {
    const guard = createLatestRequestGuard();
    docGuardRef.current = guard;
    return () => {
      guard.dispose();
      if (docGuardRef.current === guard) {
        docGuardRef.current = null;
      }
    };
  }, []);

  const openDoc = useCallback(async (label: string, href: string) => {
    const guard = docGuardRef.current ?? createLatestRequestGuard();
    docGuardRef.current = guard;
    const ticket = guard.next();
    setDocViewer({ label, href, content: null, loading: true, error: null });
    if (isMobileMode) {
      setMobileTab('aux');
    }
    try {
      const res = await fetch(href, { signal: ticket.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (!ticket.isCurrent()) return;
      setDocViewer({ label, href, content: text, loading: false, error: null });
    } catch (err) {
      if (!ticket.isCurrent() || isAbortError(err)) return;
      setDocViewer({
        label,
        href,
        content: null,
        loading: false,
        error: err instanceof Error ? err.message : 'Failed to load document',
      });
    }
  }, [isMobileMode]);

  useEffect(() => {
    let cancelled = false;
    getKnowledgeRead()
      .then((res) => {
        if (!cancelled) setKnowledgeReadIds(new Set(res.readIds));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const toggleKnowledgeRead = useCallback((id: string) => {
    setKnowledgeReadIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      void setKnowledgeRead([...next]).catch(() => {});
      return next;
    });
  }, []);

  const activeKnowledge = useMemo(() => getKnowledgeForLab(lab), [lab]);

  useEffect(() => {
    const controller = createLabSwitchController({
      initialLab: session.exerciseNumber ?? null,
      persistToServer: !hasExam && !isBlankCluster,
      patchExercise: (exerciseNumber) => updateSessionExercise(session.id, exerciseNumber),
      onConfirmed: (updated, confirmedLab) => {
        onSessionUpdatedRef.current?.(updated);
        setActiveSessions((prev) =>
          prev.map((row) =>
            row.id === session.id ? { ...row, exerciseNumber: confirmedLab } : row,
          ),
        );
      },
      onSessionLost: () => setLost(true),
    });
    labSwitchControllerRef.current = controller;
    setLabSwitchState(controller.getState());
    const unsubscribe = controller.subscribe(setLabSwitchState);
    return () => {
      unsubscribe();
      controller.dispose();
      if (labSwitchControllerRef.current === controller) {
        labSwitchControllerRef.current = null;
      }
    };
  }, [session.id, hasExam, isBlankCluster]);

  const selectLab = useCallback((nextLab: number) => {
    void labSwitchControllerRef.current?.selectLab(nextLab);
  }, []);

  const refreshLabNotes = useCallback(() => {
    if (!isLabOnly) return;
    void getLabNotes(session.id)
      .then((result) => setLabNotes(result.notes))
      .catch(() => undefined);
  }, [isLabOnly, session.id]);

  useEffect(() => {
    refreshLabNotes();
  }, [refreshLabNotes]);

  useEffect(() => {
    if (noteFocusRef.current !== lab) return;
    const target = noteFocusRef.current;
    noteFocusRef.current = null;
    window.requestAnimationFrame(() => document.getElementById(`lab-note-${target}`)?.focus());
  }, [lab]);

  const jumpToSavedNote = useCallback((exerciseNumber: number) => {
    noteFocusRef.current = exerciseNumber;
    setNotesOpen(false);
    setMobileAuxView('nav');
    setMobileTab('task');
    selectLab(exerciseNumber);
  }, [selectLab]);

  const exercisesGuardRef = useRef<LatestRequestGuard | null>(null);
  useEffect(() => {
    const guard = createLatestRequestGuard();
    exercisesGuardRef.current = guard;
    return () => {
      guard.dispose();
      if (exercisesGuardRef.current === guard) {
        exercisesGuardRef.current = null;
      }
    };
  }, []);

  const loadExercises = useCallback(() => {
    let active = true;
    const guard = exercisesGuardRef.current ?? createLatestRequestGuard();
    exercisesGuardRef.current = guard;
    const ticket = guard.next();
    listExercises()
      .then((list) => {
        if (!active || !ticket.isCurrent()) return;
        setExercises(list);
        if (!isBlankCluster) {
          const currentSelected = labSwitchControllerRef.current?.getState().selectedLab ?? null;
          const hasCurrent =
            currentSelected !== null && list.some((ex) => ex.number === currentSelected);
          if (!hasCurrent) {
            labSwitchControllerRef.current?.syncInitialLab(list[0]?.number ?? null);
          }
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
      guard.invalidate();
    };
  }, [isBlankCluster]);
  useEffect(loadExercises, [loadExercises]);

  // The checklist for the lab on screen; the panel only needs its own rows.
  const labStore = lab === null ? EMPTY_STORE : labTask[lab] ?? EMPTY_STORE;
  const labTaskCount = lab === null ? 0 : exercises.find((item) => item.number === lab)?.taskChecks.length ?? 0;
  const labTaskState: LabTaskState =
    lab === null || labTaskCount === 0
      ? EMPTY_LAB_TASK_STATE
      : {
          states: rowStates(labStore.results, labTaskCount),
          system: labStore.system,
          results: labStore.results,
          selfChecked: labStore.selfChecked,
        };

  const questionStore = question ? questionTask[question.number] ?? EMPTY_STORE : EMPTY_STORE;
  const questionTaskCount = question?.taskChecks.length ?? 0;

  // Exercise completion is earned: a lab is done only once history holds a
  // passing grade for it, so the ladder always mirrors persisted attempts.
  const passedNumbers = useMemo(() => passingExerciseNumbers(history), [history]);

  const toast = submitToast(phase, answered.size, total, submitError);
  const button = submitButton(phase, allDone);

  // Derive the review table from the single weighted result (each question's
  // points were applied server-side and the total is their sum, not an average).
  const questionResults: QuestionResultWire[] = result?.questionResults ?? [];
  const passingScore = result?.passingScore ?? 66;
  const examPercent = result?.score ?? 0;
  const examPassed = result?.passed ?? false;
  const revealView = { revealedQuestions: [...revealedNumbers] };
  const revealedTotal = revealedCount(revealView);
  // Active & paused sessions for the Chrome-style tab strip below TopBar.
  const sessionsListGuardRef = useRef<LatestRequestGuard | null>(null);
  const refreshActiveSessions = useCallback(() => {
    const guard = sessionsListGuardRef.current ?? createLatestRequestGuard();
    sessionsListGuardRef.current = guard;
    const ticket = guard.next();
    listSessions(undefined, { signal: ticket.signal })
      .then((res) => {
        if (!ticket.isCurrent()) return;
        setActiveSessions(res.sessions);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    const guard = createLatestRequestGuard();
    sessionsListGuardRef.current = guard;
    refreshActiveSessions();
    return () => {
      guard.dispose();
      if (sessionsListGuardRef.current === guard) {
        sessionsListGuardRef.current = null;
      }
    };
  }, [session.id, refreshActiveSessions]);

  const onSwitchSessionRef = useRef(onSwitchSession);
  onSwitchSessionRef.current = onSwitchSession;
  const tabSwitchControllerRef = useRef<TabSwitchController | null>(null);
  const [tabSwitchState, setTabSwitchState] = useState<TabSwitchState>({
    switchingId: null,
    error: null,
  });

  useEffect(() => {
    const controller = createTabSwitchController({
      currentSessionId: session.id,
      fetchSession: (target, signal) =>
        target.status === 'paused'
          ? resumeSession(target.id, { signal })
          : getSession(target.id, { signal }),
      onSwitch: (view) => {
        onSwitchSessionRef.current?.(view);
      },
      onRefreshSessions: refreshActiveSessions,
    });
    tabSwitchControllerRef.current = controller;
    setTabSwitchState(controller.getState());
    const unsubscribe = controller.subscribe(setTabSwitchState);
    return () => {
      unsubscribe();
      controller.dispose();
      if (tabSwitchControllerRef.current === controller) {
        tabSwitchControllerRef.current = null;
      }
    };
  }, [session.id, refreshActiveSessions]);

  const handleSelectSessionTab = useCallback((target: SessionSummaryWire) => {
    if (!onSwitchSessionRef.current) return;
    void tabSwitchControllerRef.current?.selectTab(target);
  }, []);

  const suppressTerminalDisconnect = Boolean(
    pausingSession ||
      exitingSession ||
      switchingSession ||
      tabSwitchState.switchingId !== null ||
      locking,
  );

  const exerciseTitles = useMemo(() => {
    const map: Record<number, string> = {};
    for (const ex of exercises) map[ex.number] = ex.title;
    return map;
  }, [exercises]);

  // Which question's suggestion is expanded (SPEC 2: every graded question
  // carries a suggestion the learner can open from the results table).
  const [openSuggestion, setOpenSuggestion] = useState<number | null>(null);

  const isBlankClusterScreen = !exam && session.exerciseNumber == null;
  const showMobileWorkspaceTabs = isMobileMode && !isBlankClusterScreen;
  const activeExercise = lab === null ? null : exercises.find((ex) => ex.number === lab) ?? null;
  const taskPeekTitle =
    mode === 'exercise'
      ? activeExercise
        ? `Lab ${activeExercise.number}: ${activeExercise.title}`
        : lab !== null
          ? `Lab ${lab}`
          : 'Practice Lab'
      : question
        ? `Q${question.number}: ${question.title} · ${question.points} pts`
        : 'Exam Question';
  const taskPeekSummary =
    mode === 'exercise'
      ? (activeExercise?.summary ?? '')
      : (question?.prompt[0] ?? '');

  return (
    <div
      className="relative flex h-full flex-col overflow-hidden bg-ink"
      style={{ height: 'var(--app-vvh, 100dvh)' }}
    >
      <TopBar
        mode={mode}
        onModeChange={setMode}
        visibleModes={isBlankClusterScreen ? [] : isLabOnly ? ['exercise'] : ['exam']}
        remainingMs={displayRemainingMs}
        cluster={session.cluster}
        submitted={submitted}
        // A lab-only session has no exam to submit; "End session" is its primary action.
        submitLabel={isLabOnly ? '' : button.label}
        submitDisabled={button.disabled}
        showDoneDot={button.showDot}
        allDone={allDone}
        onSubmit={handleManualSubmit}
        onEnd={isLabOnly ? () => void onExit() : undefined}
        onPauseSession={onPauseSession}
        pausingSession={pausingSession}
        paused={paused}
        onTogglePause={canPause || paused ? togglePause : undefined}
        onLock={onLock}
        locking={locking}
      />

      {session.resourceRetention ? (
        <ResourceRetentionBanner retention={session.resourceRetention} />
      ) : null}

      {showMobileWorkspaceTabs ? (
        <div
          role="tablist"
          aria-label="Mobile workspace panels"
          data-testid="mobile-workspace-tabs"
          className="grid shrink-0 grid-cols-3 gap-1 border-b border-ink-line bg-ink-2 p-1.5"
        >
          <button
            type="button"
            role="tab"
            data-testid="mobile-tab-task"
            aria-selected={mobileTab === 'task'}
            onClick={() => setMobileTab('task')}
            className={`min-h-[40px] rounded-md border px-2 text-[12.5px] transition-colors focus-visible:outline-2 focus-visible:outline-green ${
              mobileTab === 'task'
                ? 'border-emerald-500/50 bg-emerald-800 font-semibold text-emerald-50'
                : 'border-ink-line bg-ink-3 font-medium text-inv hover:bg-surface-hover'
            }`}
          >
            Task
          </button>
          <button
            type="button"
            role="tab"
            data-testid="mobile-tab-terminal"
            aria-selected={mobileTab === 'terminal'}
            onClick={() => setMobileTab('terminal')}
            className={`min-h-[40px] rounded-md border px-2 text-[12.5px] transition-colors focus-visible:outline-2 focus-visible:outline-green ${
              mobileTab === 'terminal'
                ? 'border-emerald-500/50 bg-emerald-800 font-semibold text-emerald-50'
                : 'border-ink-line bg-ink-3 font-medium text-inv hover:bg-surface-hover'
            }`}
          >
            Terminal
          </button>
          <button
            type="button"
            role="tab"
            data-testid="mobile-tab-aux"
            aria-selected={mobileTab === 'aux'}
            onClick={() => setMobileTab('aux')}
            className={`min-h-[40px] rounded-md border px-2 text-[12.5px] transition-colors focus-visible:outline-2 focus-visible:outline-green ${
              mobileTab === 'aux'
                ? 'border-emerald-500/50 bg-emerald-800 font-semibold text-emerald-50'
                : 'border-ink-line bg-ink-3 font-medium text-inv hover:bg-surface-hover'
            }`}
          >
            {mode === 'exercise' ? 'Ref' : 'Nav'}
          </button>
        </div>
      ) : null}

      {onSwitchSession ? (
        <SessionTabs
          currentSessionId={session.id}
          sessions={activeSessions}
          exerciseTitles={exerciseTitles}
          switchingId={tabSwitchState.switchingId}
          onSelect={handleSelectSessionTab}
        />
      ) : null}

      {labSwitchState.error ? (
        <div
          role="alert"
          aria-live="assertive"
          data-testid="lab-switch-error-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-b-critical/50 border-l-4 border-l-critical bg-ink-2 px-4 py-1.5 text-[12px] text-inv"
        >
          <span>{labSwitchState.error}</span>
          <div className="flex shrink-0 items-center gap-2">
            {labSwitchState.failedLab !== null ? (
              <button
                type="button"
                data-testid="lab-switch-error-retry"
                onClick={() => void labSwitchControllerRef.current?.retryFailed()}
                className="rounded border border-ink-line bg-ink-3 px-2 py-0.5 text-[11.5px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-green"
              >
                Retry
              </button>
            ) : null}
            <button
              type="button"
              data-testid="lab-switch-error-dismiss"
              onClick={() => labSwitchControllerRef.current?.clearError()}
              className="rounded border border-ink-line bg-ink-3 px-2 py-0.5 text-[11.5px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-green"
            >
              Dismiss
            </button>
          </div>
        </div>
      ) : null}

      {tabSwitchState.error ? (
        <div
          role="alert"
          aria-live="assertive"
          data-testid="tab-switch-error-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-b-critical/50 border-l-4 border-l-critical bg-ink-2 px-4 py-1.5 text-[12px] text-inv"
        >
          <span>{tabSwitchState.error}</span>
          <button
            type="button"
            data-testid="tab-switch-error-dismiss"
            onClick={() => tabSwitchControllerRef.current?.clearError()}
            className="rounded border border-ink-line bg-ink-3 px-2 py-0.5 text-[11.5px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-green"
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {paused ? (
        <PauseOverlay
          remainingLabel={formatDuration(displayRemainingMs)}
          onResume={togglePause}
        />
      ) : null}

      {lost ? (
        <div
          role="alert"
          className="flex shrink-0 items-center gap-2 border-b border-time/30 bg-time/12 px-4 py-1.5 text-[12px] text-caution"
        >
          The backend restarted and no longer knows this attempt (the cluster is still up).
          <button
            type="button"
            onClick={async () => {
              setLost(false);
              try {
                const fresh = await getSession(session.id);
                setDeadlineAt(deadlineFrom(fresh.exam, Date.now()));
                if (fresh.exam && isSubmitted(fresh.exam)) setSubmittedState();
              } catch (error) {
                if ((error as ApiRequestError).sessionsLost) setLost(true);
              }
            }}
            className="rounded border border-time/40 px-2 py-0.5 text-[11.5px] text-caution transition-colors hover:bg-time/10"
          >
            Recheck
          </button>
          <span className="text-caution/80">If it persists, end the session and start again.</span>
        </div>
      ) : null}

      {toast ? (
        <div
          role="status"
          className={`shrink-0 border-b px-4 py-1.5 text-[12px] ${
            toast.tone === 'error'
              ? 'border-critical/30 bg-critical/12 text-critical'
              : toast.tone === 'warning'
                ? 'border-time/30 bg-time/12 text-caution'
                : 'border-ink-line bg-ink-2 text-inv-muted'
          }`}
        >
          {toast.text}
        </div>
      ) : null}

      <div className={`flex min-h-0 flex-1 flex-col ${isMobileMode ? '' : 'lg:flex-row'} animate-fade`}>
        {isBlankClusterScreen ? (
          <TerminalPane
            sessionId={session.id}
            cluster={session.cluster}
            onBackHome={onExit}
            mobileMode={isMobileMode}
            visible={true}
            suppressDisconnectBanner={suppressTerminalDisconnect}
            onWorkspaceRevisionChange={onWorkspaceRevisionChange}
          />
        ) : (
          <>
            <div
              data-testid="exam-task-pane-slot"
              className={
                isMobileMode
                  ? mobileTab === 'task'
                    ? 'flex min-h-0 w-full flex-1 flex-col'
                    : 'hidden'
                  : 'flex max-h-[45%] min-h-0 w-full shrink-0 flex-col overflow-hidden border-b border-ink-line lg:max-h-none lg:w-auto lg:border-b-0'
              }
              style={!isMobileMode ? { width: `${taskPaneWidth}px` } : undefined}
            >
              {mode === 'exercise' ? (
                <ExercisePanel
                  exercises={exercises}
                  currentNumber={lab}
                  sessionId={session.id}
                  onSelect={selectLab}
                  onRetry={loadExercises}
                  onGraded={onGraded}
                  planPath={session.planPath ?? null}
                  onLabPassed={(passedLab) => {
                    const plan = session.planPath;
                    if (!plan || plan.length === 0) return;
                    const nextPassed = new Set(passedNumbers);
                    nextPassed.add(passedLab);
                    const idx = plan.indexOf(passedLab);
                    const after = idx >= 0 ? plan.slice(idx + 1).find((n) => !nextPassed.has(n)) : undefined;
                    const nextLab = after ?? plan.find((n) => n !== passedLab && !nextPassed.has(n));
                    if (nextLab !== undefined) {
                      selectLab(nextLab);
                    }
                  }}
                  passedNumbers={passedNumbers}
                  taskState={labTaskState}
                  onPrecheck={(index) => {
                    if (lab !== null) void handlePrecheck({ kind: 'lab', number: lab }, index);
                  }}
                  onVerify={(index) => {
                    if (lab !== null) void handleVerify({ kind: 'lab', number: lab }, index, labTaskCount);
                  }}
                  onSelfCheck={(index) => {
                    if (lab !== null) handleSelfCheck({ kind: 'lab', number: lab }, index);
                  }}
                  onNotesChanged={refreshLabNotes}
                  referenceOpen={referenceOpen}
                  onToggleReference={() => {
                    setDocViewer(null);
                    if (isMobileMode) {
                      setReferenceOpen(true);
                      setMobileAuxView('ref');
                      setMobileTab('aux');
                    } else {
                      setReferenceOpen((v) => !v);
                    }
                  }}
                  onOpenDoc={(label, href) => void openDoc(label, href)}
                  fullWidth={isMobileMode}
                />
              ) : (
                <QuestionPanel
                  question={question}
                  index={index}
                  total={questions.length}
                  answered={question ? answered.has(question.number) : false}
                  flagged={question ? flagged.has(question.number) : false}
                  revealed={submitted || (question ? revealedNumbers.has(question.number) : false)}
                  revealedSolution={question ? revealedSolutions[question.number] ?? question.solution ?? null : null}
                  revealPhase={question ? phaseFor(question.number) : 'idle'}
                  submitted={submitted}
                  onRevealPress={handleRevealPress}
                  onRevealConfirm={handleRevealConfirm}
                  onRevealCancel={handleRevealCancel}
                  revealError={revealError}
                  canGoPrev={index > 0}
                  canGoNext={index >= 0 && index < questions.length - 1}
                  onPrev={() => goTo(current - 1)}
                  onNext={() => goTo(current + 1)}
                  onToggleAnswered={() => toggle(setAnswered)}
                  onToggleFlag={() => toggle(setFlagged)}
                  taskStates={rowStates(questionStore.results, questionTaskCount)}
                  taskSystem={questionStore.system}
                  taskResults={questionStore.results}
                  taskSelfChecked={questionStore.selfChecked}
                  onPrecheck={(taskIndex) => {
                    if (question) void handlePrecheck({ kind: 'question', number: question.number }, taskIndex);
                  }}
                  onVerify={(taskIndex) => {
                    if (question) void handleVerify({ kind: 'question', number: question.number }, taskIndex, questionTaskCount);
                  }}
                  onSelfCheck={(taskIndex) => {
                    if (question) handleSelfCheck({ kind: 'question', number: question.number }, taskIndex);
                  }}
                  fullWidth={isMobileMode}
                />
              )}
            </div>

            {!isMobileMode ? (
              <TaskPaneResizeHandle width={taskPaneWidth} onWidthChange={setTaskPaneWidth} />
            ) : null}

            <div
              data-testid="exam-terminal-pane-slot"
              className={
                isMobileMode
                  ? mobileTab === 'terminal'
                    ? 'flex min-h-0 min-w-0 flex-1 flex-col'
                    : 'hidden'
                  : 'flex min-h-0 min-w-0 flex-1 flex-col'
              }
            >
              {isMobileMode ? (
                <div
                  data-testid="mobile-task-peek"
                  className="shrink-0 border-b border-ink-line bg-ink-2 px-3 py-1.5 text-[12px] text-inv"
                >
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setTaskPeekExpanded((prev) => !prev)}
                      aria-expanded={taskPeekExpanded}
                      className="min-w-0 flex-1 truncate text-left font-medium text-inv focus-visible:outline-2 focus-visible:outline-green"
                    >
                      {taskPeekTitle}
                    </button>
                    <button
                      type="button"
                      onClick={() => setMobileTab('task')}
                      className="shrink-0 rounded border border-ink-line bg-ink-3 px-2 py-0.5 text-[11px] font-medium text-inv transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-green"
                    >
                      Task
                    </button>
                  </div>
                  {taskPeekExpanded && taskPeekSummary ? (
                    <p className="mt-1.5 border-t border-ink-line pt-1.5 text-[12px] leading-snug text-inv-muted">
                      {taskPeekSummary}
                    </p>
                  ) : null}
                </div>
              ) : null}
              <TerminalPane
                sessionId={session.id}
                exerciseNumber={lab ?? session.exerciseNumber ?? null}
                cluster={session.cluster}
                onBackHome={onExit}
                mobileMode={isMobileMode}
                visible={!isMobileMode || mobileTab === 'terminal'}
                suppressDisconnectBanner={suppressTerminalDisconnect}
                onWorkspaceRevisionChange={onWorkspaceRevisionChange}
              />
            </div>

            {isMobileMode && mode === 'exercise' && mobileTab === 'aux' ? (
              <div role="tablist" aria-label="Mobile exercise auxiliary view" className="flex shrink-0 gap-1 border-t border-ink-line bg-ink-2 p-1.5">
                <button type="button" role="tab" aria-selected={mobileAuxView === 'nav'} onClick={() => setMobileAuxView('nav')} className={`min-h-[36px] flex-1 rounded border px-2 text-[12px] ${mobileAuxView === 'nav' ? 'border-green/50 bg-green/15 text-green' : 'border-ink-line text-inv-muted'}`}>Navigate</button>
                <button type="button" role="tab" aria-selected={mobileAuxView === 'ref'} onClick={() => setMobileAuxView('ref')} className={`min-h-[36px] flex-1 rounded border px-2 text-[12px] ${mobileAuxView === 'ref' ? 'border-green/50 bg-green/15 text-green' : 'border-ink-line text-inv-muted'}`}>Reference</button>
              </div>
            ) : null}

            {!isMobileMode || (mobileTab === 'aux' && (mode === 'exam' || mobileAuxView === 'nav')) ? (
              <Navigator
                total={questions.length}
                current={current}
                answered={answered}
                flagged={flagged}
                visited={visited}
                allDone={allDone}
                mobileMode={isMobileMode}
                mode={mode}
                exercises={exercises}
                passedNumbers={passedNumbers}
                noteNumbers={new Set(labNotes.map((note) => note.exerciseNumber))}
                onOpenNotes={mode === 'exercise' ? () => setNotesOpen(true) : undefined}
                onSelect={(n) => {
                  if (mode === 'exercise') selectLab(n);
                  else goTo(n);
                  if (isMobileMode) setMobileTab('task');
                }}
              />
            ) : null}

            {mode === 'exercise' && notesOpen ? (
              <SavedNotesDrawer notes={labNotes} exercises={exercises} onClose={() => setNotesOpen(false)} onSelect={jumpToSavedNote} />
            ) : null}

            {mode === 'exercise' &&
            (isMobileMode
              ? mobileTab === 'aux' && mobileAuxView === 'ref'
              : Boolean(docViewer || (referenceOpen && activeKnowledge))) ? (
              <aside
                aria-label={docViewer ? docViewer.label : 'Lab Knowledge Reference'}
                data-testid="lab-reference-panel"
                className={
                  isMobileMode
                    ? 'flex min-h-0 w-full max-w-none flex-1 flex-col bg-ink text-inv'
                    : 'flex max-h-[30%] min-h-0 w-full shrink-0 flex-col overflow-hidden border-t border-ink-line bg-ink text-inv lg:max-h-none lg:max-w-[460px] lg:border-t-0 lg:border-l'
                }
              >
                <div className="flex items-center justify-between gap-2 border-b border-ink-line px-4 py-2.5">
                  <span className="truncate text-xs font-semibold uppercase tracking-wider text-inv-muted">
                    {docViewer ? docViewer.label : 'Knowledge Reference'}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {docViewer && activeKnowledge ? (
                      <button
                        type="button"
                        onClick={() => {
                          setDocViewer(null);
                          setReferenceOpen(true);
                        }}
                        className="rounded px-2 py-0.5 text-xs font-medium text-green transition-colors hover:bg-white/10"
                      >
                        Lab Ref
                      </button>
                    ) : null}
                    <button
                      type="button"
                      data-testid="lab-reference-close"
                      onClick={() => {
                        setDocViewer(null);
                        setReferenceOpen(false);
                        if (isMobileMode) {
                          setMobileAuxView('nav');
                          setMobileTab('task');
                        }
                      }}
                      aria-label="Close reference panel"
                      className="rounded px-2 py-0.5 text-xs font-medium text-inv-muted transition-colors hover:bg-white/10 hover:text-inv"
                    >
                      ✕ Close
                    </button>
                  </div>
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto p-4">
                  {docViewer ? (
                    docViewer.loading ? (
                      <p className="font-mono text-xs text-inv-muted">Loading {docViewer.label}…</p>
                    ) : docViewer.error ? (
                      <p className="font-mono text-xs text-critical">Failed to load: {docViewer.error}</p>
                    ) : docViewer.content !== null ? (
                      /\.md($|[?#])/i.test(docViewer.href) ? (
                        <MarkdownReader markdown={docViewer.content} />
                      ) : (
                        <pre className="whitespace-pre-wrap font-mono text-xs text-inv">{docViewer.content}</pre>
                      )
                    ) : null
                  ) : activeKnowledge ? (
                    <KnowledgeArticleCard
                      entry={activeKnowledge}
                      read={knowledgeReadIds.has(activeKnowledge.id)}
                      onToggleRead={toggleKnowledgeRead}
                      compact
                    />
                  ) : (
                    <div
                      data-testid="lab-reference-empty"
                      className="rounded-lg border border-ink-line bg-ink-2 p-4 text-[13px] text-inv-muted"
                    >
                      No knowledge article or document is open yet. Select a doc link or CKA cheatsheet from the Task tab to read it here.
                    </div>
                  )}
                </div>
              </aside>
            ) : null}
          </>
        )}
      </div>

      {submitted ? (
        <div className="shrink-0 border-t border-ink-line bg-ink-2 px-4 py-2 flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-4 text-[12px] text-inv-muted">
            <span>
              Exam submitted. {result ? `${questionResults.filter((q) => q.passed).length}/${questionResults.length} questions fully passed, ` : ''}
              {revealedTotal} revealed.
            </span>
            {result ? (
              <span className="font-mono text-inv">
                Score: {examPercent}%{examPassed ? ' · PASS' : ' · below passing'} (pass ≥ {passingScore}%)
              </span>
            ) : (
              <span className="font-mono text-inv-muted">Scoring…</span>
            )}
            <button
              type="button"
              onClick={onExit}
              className="rounded border border-ink-line px-2 py-0.5 text-[11.5px] text-inv transition-colors hover:bg-white/5"
            >
              End session
            </button>
          </div>
          <div className="overflow-x-auto rounded border border-ink-line/50 bg-ink/20 text-[11px]">
            <table className="w-full border-collapse text-left">
              <thead className="bg-ink/10">
                <tr>
                  <th className="border border-ink-line/50 px-2 py-1">Q</th>
                  <th className="border border-ink-line/50 px-2 py-1">Score</th>
                  <th className="border border-ink-line/50 px-2 py-1">Points</th>
                  <th className="border border-ink-line/50 px-2 py-1">Status</th>
                  <th className="border border-ink-line/50 px-2 py-1">Revealed</th>
                  <th className="border border-ink-line/50 px-2 py-1 text-right">Suggestion</th>
                </tr>
              </thead>
              <tbody>
                {questions.map((q) => {
                  const graded = questionResults.find((item) => item.questionNumber === q.number);
                  const open = openSuggestion === q.number;
                  return (
                    [
                      <tr key={q.number}>
                        <td className="border border-ink-line/50 px-2 py-1 font-mono">{q.number}</td>
                        <td className="border border-ink-line/50 px-2 py-1">{graded ? `${graded.score}%` : '—'}</td>
                        <td className="border border-ink-line/50 px-2 py-1">
                          {graded ? `${graded.awarded}/${graded.points}` : '—'}
                        </td>
                        <td className="border border-ink-line/50 px-2 py-1 text-[10px]">
                          {graded ? (graded.passed ? 'Passed' : 'Failed') : '—'}
                        </td>
                        <td className="border border-ink-line/50 px-2 py-1 text-[10px]">
                          {isRevealed(revealView, q.number) ? <span className="text-caution">Revealed</span> : ''}
                        </td>
                        <td className="border border-ink-line/50 px-2 py-1 text-right">
                          {graded ? (
                            <button
                              type="button"
                              onClick={() => setOpenSuggestion(open ? null : q.number)}
                              aria-expanded={open}
                              className="text-[11px] text-inv-muted transition-colors hover:text-inv"
                            >
                              {open ? 'Hide ▲' : 'Why? ▼'}
                            </button>
                          ) : null}
                        </td>
                      </tr>,
                      open && graded ? (
                        <tr key={`${q.number}-why`} className="bg-ink/20">
                          <td colSpan={6} className="border border-ink-line/50 px-2 py-2 text-[11.5px] leading-5 text-caution">
                            {graded.suggestion}
                          </td>
                        </tr>
                      ) : null,
                    ] as React.ReactNode[]
                  );
                })}
                <tr className="bg-ink/10 font-bold">
                  <td className="border border-ink-line/50 px-2 py-1">Total</td>
                  <td className="border border-ink-line/50 px-2 py-1">{result ? `${examPercent}%` : '—'}</td>
                  <td className="border border-ink-line/50 px-2 py-1">
                    {result ? `${examPercent}/100` : '—'}
                  </td>
                  <td className="border border-ink-line/50 px-2 py-1 text-[10px]">
                    {result ? (examPassed ? 'PASS' : 'FAIL') : '—'}
                  </td>
                  <td className="border border-ink-line/50 px-2 py-1" />
                  <td className="border border-ink-line/50 px-2 py-1" />
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ResourceRetentionBanner({ retention }: { retention: ResourceRetentionWire }) {
  const deadline = retention.deletesAt
    ? new Intl.DateTimeFormat('en-US', {
        timeZone: retention.displayTimeZone,
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'short',
      }).format(new Date(retention.deletesAt))
    : null;
  const scheduled = retention.status === 'scheduled';
  const recycled = retention.status === 'recycled';

  return (
    <aside
      role={scheduled || recycled ? 'alert' : 'status'}
      data-testid="resource-retention-banner"
      className={[
        'flex shrink-0 items-start gap-2 border-b px-3 py-2 text-[12px] leading-[1.45] sm:px-4',
        scheduled
          ? 'border-time/40 bg-time/10 text-caution'
          : recycled
            ? 'border-critical/40 bg-critical/10 text-critical'
            : 'border-ink-line bg-ink-2 text-inv-muted',
      ].join(' ')}
    >
      <span aria-hidden className="mt-0.5 text-[14px]">{scheduled ? '⚠' : recycled ? '!' : '◷'}</span>
      <div>
        {scheduled && deadline ? (
          <p>
            This {retention.sessionKind === 'path' ? 'Path' : 'standalone'} container is scheduled for deletion after {retention.retentionHours} hours of inactivity, at <strong>{deadline} (GMT+7 / WIB)</strong>. Save important work; notes and Drive snapshots remain available.
          </p>
        ) : recycled ? (
          <p>This container has reached its recycle threshold. Durable notes and Drive snapshots remain available.</p>
        ) : (
          <p>
            If paused or stopped, this {retention.sessionKind === 'path' ? 'Path' : 'standalone'} container is retained for {retention.retentionHours} hours before recycling.
          </p>
        )}
      </div>
    </aside>
  );
}

function TaskPaneResizeHandle({
  width,
  onWidthChange,
}: {
  width: number;
  onWidthChange: (width: number) => void;
}) {
  const dragging = useRef(false);
  const startX = useRef(0);
  const startWidth = useRef(width);
  const viewportWidth = typeof window === 'undefined' ? 1280 : window.innerWidth;

  useEffect(() => {
    const move = (event: PointerEvent) => {
      if (!dragging.current) return;
      const max = Math.max(TASK_PANE_MIN_PX, Math.round(window.innerWidth * TASK_PANE_MAX_RATIO));
      onWidthChange(Math.min(max, Math.max(TASK_PANE_MIN_PX, startWidth.current + event.clientX - startX.current)));
    };
    const up = () => {
      dragging.current = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
  }, [onWidthChange]);

  const setBound = (value: number) => {
    const max = Math.max(TASK_PANE_MIN_PX, Math.round(viewportWidth * TASK_PANE_MAX_RATIO));
    onWidthChange(Math.min(max, Math.max(TASK_PANE_MIN_PX, value)));
  };

  return (
    <div
      role="separator"
      aria-label="Resize task panel"
      aria-orientation="vertical"
      aria-valuemin={TASK_PANE_MIN_PX}
      aria-valuemax={Math.max(TASK_PANE_MIN_PX, Math.round(viewportWidth * TASK_PANE_MAX_RATIO))}
      aria-valuenow={Math.round(width)}
      tabIndex={0}
      data-testid="task-pane-resizer"
      onPointerDown={(event) => {
        dragging.current = true;
        startX.current = event.clientX;
        startWidth.current = width;
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
        event.preventDefault();
      }}
      onKeyDown={(event) => {
        if (event.key === 'ArrowLeft') {
          event.preventDefault();
          setBound(width - 24);
        } else if (event.key === 'ArrowRight') {
          event.preventDefault();
          setBound(width + 24);
        } else if (event.key === 'Home') {
          event.preventDefault();
          setBound(TASK_PANE_MIN_PX);
        } else if (event.key === 'End') {
          event.preventDefault();
          setBound(Math.round(window.innerWidth * TASK_PANE_MAX_RATIO));
        }
      }}
      className="hidden w-1 shrink-0 cursor-col-resize border-x border-ink-line bg-ink-2 transition-colors hover:bg-green/30 focus:bg-green/30 focus:outline-none lg:block"
    />
  );
}

function SavedNotesDrawer({
  notes,
  exercises,
  onClose,
  onSelect,
}: {
  notes: LabNoteSummary[];
  exercises: ExerciseSummary[];
  onClose: () => void;
  onSelect: (exerciseNumber: number) => void;
}) {
  const titles = new Map(exercises.map((exercise) => [exercise.number, exercise.title]));
  return (
    <aside
      aria-label="Saved notes"
      data-testid="saved-notes-drawer"
      className="absolute inset-y-0 right-[72px] z-20 flex w-[min(22rem,calc(100%-72px))] flex-col border-l border-ink-line bg-ink-2 shadow-lift"
    >
      <div className="flex items-center justify-between gap-3 border-b border-ink-line px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold text-inv">Saved notes</h2>
          <p className="text-[11.5px] text-inv-muted">Account notes by lab</p>
        </div>
        <button type="button" onClick={onClose} aria-label="Close saved notes" className="rounded px-2 py-1 text-inv-muted hover:bg-white/5 hover:text-inv">✕</button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {notes.length === 0 ? (
          <p className="rounded-md border border-ink-line bg-ink px-3 py-4 text-[12.5px] leading-5 text-inv-muted">No saved notes yet. Add a note from any lab to keep it here.</p>
        ) : (
          <ul className="space-y-2">
            {notes.map((note) => (
              <li key={note.exerciseNumber}>
                <button type="button" onClick={() => onSelect(note.exerciseNumber)} className="w-full rounded-md border border-ink-line bg-ink px-3 py-2 text-left transition-colors hover:border-green/50 hover:bg-ink-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] text-green">Lab {note.exerciseNumber}</span>
                    <time className="text-[10.5px] text-inv-muted">{new Date(note.updatedAt).toLocaleDateString()}</time>
                  </div>
                  <p className="mt-1 text-[12px] font-medium text-inv">{titles.get(note.exerciseNumber) ?? 'Untitled lab'}</p>
                  <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-[12px] leading-5 text-inv-muted">{note.note}</p>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}
