import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { InlineText, StepList, TaskChecklist } from './QuestionPanel.tsx';
import { CheckResultList } from './CheckResultList.tsx';
import { domainName } from '../lib/domains.ts';
import {
  exerciseDetail,
  hintLabel,
  labYamlBlocks,
  manifestOverview,
  nextYamlPeekState,
  runnableExercises,
  setupCommands,
  type YamlPeekState,
} from '../lib/exercises.ts';
import { sequenceNext, sequenceOrder, sequenceProgress } from '../lib/exercisePath.ts';
import {
  formatLabElapsed,
  gradeSummary,
  normalizeNote,
  seedElapsedMs,
  shouldPersistElapsed,
  type LabGradeSummary,
} from '../lib/labSession.ts';
import { gradeExercise, getLabProgress, saveLabProgress } from '../lib/api.ts';
import type {
  ExerciseSummary,
  GradeReportWire,
  TaskRowState,
  TaskSystemState,
  TaskVerifyResultWire,
} from '../lib/types.ts';

/** Per-row verification state handed to the checklist for the lab on screen. */
export interface LabTaskState {
  states: TaskRowState[];
  system: Record<number, TaskSystemState>;
  results: Record<number, TaskVerifyResultWire>;
  selfChecked: Set<number>;
}

export const EMPTY_LAB_TASK_STATE: LabTaskState = {
  states: [],
  system: {},
  results: {},
  selfChecked: new Set(),
};

interface ExercisePanelProps {
  exercises: ExerciseSummary[];
  /** The lab on screen, or null while the bundle loads. */
  currentNumber: number | null;
  /** The live session that grades these labs (persisted note, timer, grade). */
  sessionId: string;
  onSelect: (number: number) => void;
  onRetry: () => void;
  /** Called after a lab is graded so history refreshes. */
  onGraded: () => void;
  /** Called when a lab passes grading (used for Plan Path auto-advance). */
  onLabPassed?: (exerciseNumber: number) => void;
  /** Whether the right-hand Knowledge Reference panel is open. */
  referenceOpen?: boolean;
  /** Toggle the right-hand Knowledge Reference panel for the active lab. */
  onToggleReference?: () => void;
  /** Open an internal/markdown doc link inside the right-hand panel. */
  onOpenDoc?: (label: string, href: string) => void;
  /** Ordered lab numbers when running a guided Plan Path session. */
  planPath?: number[] | null;
  /**
   * Lab numbers with a persisted passing attempt in history. Completion is
   * earned by grading, never self-marked, so the ladder always reflects history.
   */
  passedNumbers: Set<number>;
  /** Verification state for the lab currently on screen. */
  taskState: LabTaskState;
  /** Read-only probe; works on every row, including locked ones. */
  onPrecheck: (index: number) => void;
  /** Committing check; only the first not-passed row can act. */
  onVerify: (index: number) => void;
  /** Learner's own journey tick; never authoritative. */
  onSelfCheck: (index: number) => void;
  /** Refresh the account-scoped Saved Notes index after a successful save. */
  onNotesChanged?: () => void;
  /** When true (Mobile Mode), fill full available pane width instead of fixed desktop sidebar width. */
  fullWidth?: boolean;
}

/**
 * Exercise mode: a real study path. The rail is the whole authored ladder in
 * ascending lab-number order; each lab opens as a run-book — what to do first,
 * the tasks, then hints revealed one rung at a time up to the solution. A lab
 * is done once it has a passing grade in history.
 */
export function ExercisePanel({
  exercises,
  currentNumber,
  sessionId,
  onSelect,
  onRetry,
  onGraded,
  onLabPassed,
  referenceOpen = false,
  onToggleReference,
  onOpenDoc,
  planPath,
  passedNumbers,
  taskState,
  onPrecheck,
  onVerify,
  onSelfCheck,
  onNotesChanged,
  fullWidth = false,
}: ExercisePanelProps) {
  const path = useMemo(() => {
    const runnable = runnableExercises(exercises);
    if (planPath && planPath.length > 0) {
      const byNum = new Map(runnable.map((ex) => [ex.number, ex]));
      const ordered = planPath.map((n) => byNum.get(n)).filter((ex): ex is ExerciseSummary => Boolean(ex));
      if (ordered.length > 0) return ordered;
    }
    return sequenceOrder(runnable);
  }, [exercises, planPath]);
  const progress = sequenceProgress(path, passedNumbers);
  const detail = currentNumber === null ? null : exerciseDetail(exercises, currentNumber);

  const sectionClass = fullWidth
    ? 'flex min-h-0 w-full flex-1 flex-col bg-panel'
    : 'flex min-h-0 w-full flex-1 flex-col bg-panel lg:w-[30rem] lg:shrink-0';

  if (exercises.length === 0) {
    return (
      <section className={sectionClass}>
        <div className="grid h-full place-items-center text-center text-[13px] text-fg-soft">
          <div className="px-6">
            <p>The exercise path could not be loaded.</p>
            <button
              type="button"
              onClick={onRetry}
              className="mt-3 rounded border border-line-2 px-2.5 py-1 text-[12px] text-fg transition-colors hover:bg-fg/5"
            >
              Retry
            </button>
          </div>
        </div>
      </section>
    );
  }

  if (!detail) {
    return (
      <section className={sectionClass}>
        <div className="grid h-full place-items-center text-[13px] text-fg-soft">Select a lab from the path</div>
      </section>
    );
  }

  const next = sequenceNext(path, passedNumbers, detail.exercise.number);
  const isDone = passedNumbers.has(detail.exercise.number);

  return (
    <section className={sectionClass}>
      <div className="min-h-0 flex-1 overflow-y-auto scroll-slim px-5 py-5 sm:px-6">
        <p className="font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-fg-soft">
          {planPath && planPath.length > 0 ? 'Plan path' : 'Exercise sequence'} · {progress.done}/{progress.total} passed
        </p>
        <LabBody
          key={detail.exercise.number}
          detail={detail}
          sessionId={sessionId}
          onGraded={onGraded}
          onLabPassed={onLabPassed}
          taskState={taskState}
          onPrecheck={onPrecheck}
          onVerify={onVerify}
          onSelfCheck={onSelfCheck}
          onNotesChanged={onNotesChanged}
          referenceOpen={referenceOpen}
          onToggleReference={onToggleReference}
          onOpenDoc={onOpenDoc}
        />
      </div>

      <div className="flex shrink-0 items-center gap-2 border-t border-line bg-panel px-5 py-3 sm:px-6">
        <button
          type="button"
          onClick={() => next && onSelect(next.number)}
          disabled={!next}
          data-testid="lab-next-button"
          className="h-8 rounded-md border border-line-2 px-2.5 text-[12.5px] font-medium text-fg transition-colors hover:bg-fg/5 disabled:cursor-not-allowed disabled:opacity-45"
        >
          Next lab{next ? ` · Lab ${next.number}` : ''}
        </button>
        <div className="ml-auto flex items-center gap-2">
          <span
            data-testid="lab-done-badge"
            className={`h-8 inline-flex items-center rounded-md border px-2.5 text-[12.5px] font-medium ${
              isDone ? 'border-green/40 bg-green/12 text-green' : 'border-line-2 text-fg-muted'
            }`}
          >
            {isDone ? 'Passed' : 'Not passed yet'}
          </span>
        </div>
      </div>
    </section>
  );
}

type RunbookSectionKey = 'gotchas' | 'instructions' | 'actionable' | 'verification';
type RunbookSections = Record<RunbookSectionKey, boolean>;

const DEFAULT_RUNBOOK_SECTIONS: RunbookSections = {
  gotchas: false,
  instructions: true,
  actionable: false,
  verification: false,
};

function readRunbookSections(exerciseNumber: number): RunbookSections {
  try {
    const raw = window.localStorage.getItem(`cka:runbook-sections:${exerciseNumber}`);
    if (!raw) return DEFAULT_RUNBOOK_SECTIONS;
    const parsed = JSON.parse(raw) as Partial<RunbookSections>;
    return {
      gotchas: parsed.gotchas === true,
      instructions: parsed.instructions !== false,
      actionable: parsed.actionable === true,
      verification: parsed.verification === true,
    };
  } catch {
    return DEFAULT_RUNBOOK_SECTIONS;
  }
}

function RunbookSection({
  title,
  open,
  onToggle,
  children,
  className = 'mt-4',
}: {
  title: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
  className?: string;
}) {
  const headingId = `runbook-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  const contentId = `${headingId}-content`;
  return (
    <section className={className} data-testid={`runbook-section-${headingId}`}>
      <button
        type="button"
        id={headingId}
        aria-expanded={open}
        aria-controls={contentId}
        onClick={onToggle}
        className="flex w-full items-center gap-2 border-b border-line pb-2 text-left text-[12px] font-semibold uppercase tracking-[0.12em] text-fg-soft transition-colors hover:text-fg"
      >
        <span aria-hidden className={`text-base leading-none transition-transform duration-200 ${open ? 'rotate-90' : ''}`}>›</span>
        <span className="flex-1">{title}</span>
        <span className="text-[10px] font-medium normal-case tracking-normal text-fg-muted">{open ? 'Hide' : 'Show'}</span>
      </button>
      {open ? (
        <div id={contentId} role="region" aria-labelledby={headingId} className="pt-3">
          {children}
        </div>
      ) : null}
    </section>
  );
}

function LabBody({
  detail,
  sessionId,
  onGraded,
  onLabPassed,
  taskState,
  onPrecheck,
  onVerify,
  onSelfCheck,
  onNotesChanged,
  referenceOpen = false,
  onToggleReference,
  onOpenDoc,
}: {
  detail: NonNullable<ReturnType<typeof exerciseDetail>>;
  sessionId: string;
  onGraded: () => void;
  onLabPassed?: (exerciseNumber: number) => void;
  taskState: LabTaskState;
  onPrecheck: (index: number) => void;
  onVerify: (index: number) => void;
  onSelfCheck: (index: number) => void;
  onNotesChanged?: () => void;
  referenceOpen?: boolean;
  onToggleReference?: () => void;
  onOpenDoc?: (label: string, href: string) => void;
}) {
  const { exercise, position, total, hints } = detail;
  const [revealed, setRevealed] = useState(0); // rungs unlocked
  const [sections, setSections] = useState<RunbookSections>(() => readRunbookSections(exercise.number));
  const commands = setupCommands(exercise);
  const manifests = useMemo(() => manifestOverview(exercise), [exercise]);
  const [showManifest, setShowManifest] = useState(false);

  useEffect(() => setRevealed(0), [exercise.number]);
  useEffect(() => setSections(readRunbookSections(exercise.number)), [exercise.number]);
  useEffect(() => {
    try {
      window.localStorage.setItem(`cka:runbook-sections:${exercise.number}`, JSON.stringify(sections));
    } catch {
      // Browser storage is optional; the in-memory disclosure state remains usable.
    }
  }, [exercise.number, sections]);

  const toggleSection = (section: RunbookSectionKey) => {
    setSections((previous) => ({ ...previous, [section]: !previous[section] }));
  };

  return (
    <>
      <div className="mt-5 flex flex-wrap items-center gap-2">
        <span className="rounded border border-green/30 bg-green/10 px-2 py-0.5 text-[10.5px] font-semibold uppercase tracking-[0.1em] text-green">
          {domainName(exercise.domain)}
        </span>
        <span className="font-mono text-[11px] uppercase tracking-[0.14em] text-fg-soft">
          {position} of {total}
        </span>
      </div>
      <h1 className="mt-2 text-[19px] font-semibold leading-snug text-fg">
        <span className="text-fg-soft">Lab {exercise.number}.</span> {exercise.title}
      </h1>
      <div className="mt-1 flex flex-wrap gap-x-3 text-[12px] text-fg-muted">
        {exercise.difficulty ? <span>{exercise.difficulty}</span> : null}
        {exercise.estimatedMinutes ? <span>~{exercise.estimatedMinutes} min</span> : null}
        <span className={exercise.runnable === 'requires-setup' ? 'text-caution' : ''}>{exercise.runnable}</span>
      </div>

      {exercise.summary ? (
        <p className="mt-4 text-[13.5px] leading-6 text-fg">
          <InlineText text={exercise.summary} />
        </p>
      ) : null}

      {exercise.requirements.length > 0 ? (
        <div className="mt-4">
          <p className="mb-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-fg-soft">Requirements</p>
          <ul className="space-y-1">
            {exercise.requirements.map((requirement, index) => (
              <li key={index} className="text-[13px] leading-6 text-fg-muted">
                · <InlineText text={requirement} />
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {exercise.gotchas.length > 0 ? (
        <RunbookSection title="What tripped me up" open={sections.gotchas} onToggle={() => toggleSection('gotchas')}>
          <ul className="space-y-1">
            {exercise.gotchas.map((gotcha, index) => (
              <li key={index} className="rounded-md border border-time/30 bg-time/8 px-3 py-2 text-[14px] leading-[1.65] text-fg-muted">
                {gotcha.title ? <span className="font-semibold text-caution">{gotcha.title}: </span> : null}
                {gotcha.body.map((line, lineIndex) => (
                  <InlineText key={lineIndex} text={line} />
                ))}
              </li>
            ))}
          </ul>
        </RunbookSection>
      ) : null}

      <LabTools
        sessionId={sessionId}
        exercise={exercise}
        onGraded={onGraded}
        onLabPassed={onLabPassed}
        onNoteSaved={onNotesChanged}
      />

      <ManifestOverview
        resources={manifests}
        yamlBlocks={labYamlBlocks(exercise)}
        open={showManifest}
        onToggle={() => setShowManifest((prev) => !prev)}
      />

      <DocsReferences
        links={exercise.links ?? []}
        cheatsheetHref={exercise.cheatsheetHref ?? '/api/docs/cheatsheet/cka-cheatsheet.md'}
        onOpenDoc={onOpenDoc}
      />

      {onToggleReference ? (
        <div className="mt-4">
          <button
            type="button"
            data-testid="lab-reference-button"
            onClick={onToggleReference}
            aria-expanded={referenceOpen}
            className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-[12px] font-medium transition-colors ${
              referenceOpen
                ? 'border-sky-500/50 bg-sky-500/15 text-sky-300'
                : 'border-line bg-panel-2 text-fg hover:border-line-strong hover:text-fg'
            }`}
          >
            {referenceOpen ? 'Hide Reference' : 'Reference'}
          </button>
        </div>
      ) : null}

      {commands.length > 0 ? (
        <div className="mt-5">
          <p className="mb-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-fg-soft">Run first</p>
          <pre className="overflow-x-auto rounded-md border border-line bg-panel-2 px-3 py-2 font-mono text-[12px] leading-5 text-fg">
            {commands.join('\n')}
          </pre>
        </div>
      ) : null}

      {exercise.tasks.length > 0 ? (
        <RunbookSection title="Task instructions" open={sections.instructions} onToggle={() => toggleSection('instructions')} className="mt-6">
          <p className="mb-3 text-[14px] leading-[1.65] text-fg-muted">Follow the authored lab instructions below. These prose steps are not individual checkboxes.</p>
          <StepList steps={exercise.tasks} />
        </RunbookSection>
      ) : null}

      {exercise.taskChecks.length > 0 ? (
        <RunbookSection title="Actionable checks" open={sections.actionable} onToggle={() => toggleSection('actionable')} className="mt-6">
          <TaskChecklist
            titles={exercise.taskChecks}
            states={taskState.states}
            system={taskState.system}
            results={taskState.results}
            selfChecked={taskState.selfChecked}
            onPrecheck={onPrecheck}
            onVerify={onVerify}
            onSelfCheck={onSelfCheck}
            showHeading={false}
          />
        </RunbookSection>
      ) : null}

      {exercise.verifyBlocks.length > 0 ? (
        <RunbookSection title="Verification evidence" open={sections.verification} onToggle={() => toggleSection('verification')} className="mt-6">
          <p className="mb-2 text-[14px] leading-[1.65] text-fg-muted">Use these commands to inspect your work. Their output is evidence for you, separate from the actionable checks above.</p>
          <pre className="overflow-x-auto rounded-md border border-line bg-panel-2 px-3 py-2 font-mono text-[12px] leading-5 text-fg">
            {exercise.verifyBlocks.map((block) => block.content).join('\n')}
          </pre>
        </RunbookSection>
      ) : null}

      {hints.length > 0 ? (
        <div className="mt-6 border-t border-line pt-4">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-fg-soft">Hints</p>
            <button
              type="button"
              onClick={() => setRevealed((prev) => Math.min(prev + 1, hints.length))}
              disabled={revealed >= hints.length}
              className="rounded border border-line-2 px-2 py-0.5 text-[11.5px] text-fg transition-colors hover:bg-fg/5 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {revealed === 0
                ? 'Show hint'
                : revealed >= hints.length
                  ? 'All shown'
                  : revealed === hints.length - 1 && hints.length > 1
                    ? 'Next hint (full solution)'
                    : 'Next hint'}
            </button>
          </div>
          <div className="mt-3 space-y-3">
            {hints.slice(0, revealed).map((hint, index) => (
              <div key={hint.level} className="rounded-md border border-line bg-panel-2 px-3 py-2">
                <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-time">
                  {hintLabel(hint, index, hints.length)}
                  {hint.title ? <span className="ml-2 normal-case tracking-normal text-fg-muted">{hint.title}</span> : null}
                </p>
                {hint.prose.map((line, lineIndex) => (
                  <p key={lineIndex} className="mt-1 text-[13px] leading-6 text-fg-muted">
                    <InlineText text={line} />
                  </p>
                ))}
                {hint.items.length > 0 ? (
                  <ul className="mt-1 space-y-1">
                    {hint.items.map((item, itemIndex) => (
                      <li key={itemIndex} className="text-[13px] leading-6 text-fg-muted">
                        · <InlineText text={item} />
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </>
  );
}

/** Heartbeat for the lab timer persistence (avoid a store write every tick). */
const PERSIST_INTERVAL_MS = 30_000;

/**
 * Per-lab working tools: the count-up timer (seeded from + persisted to the
 * attempt, targeting the lab's estimated minutes), the free-text note (persisted
 * and restored on resume), and the "Grade this lab" action whose outcome is
 * written to history.
 */
function LabTools({
  sessionId,
  exercise,
  onGraded,
  onLabPassed,
  onNoteSaved,
}: {
  sessionId: string;
  exercise: ExerciseSummary;
  onGraded: () => void;
  onLabPassed?: (exerciseNumber: number) => void;
  onNoteSaved?: () => void;
}) {
  const targetMs = (exercise.estimatedMinutes ?? 0) * 60_000;
  const [elapsedMs, setElapsedMs] = useState(0);
  const [note, setNote] = useState('');
  const [grade, setGrade] = useState<{ summary: LabGradeSummary; report: GradeReportWire } | null>(null);
  const [grading, setGrading] = useState(false);
  const [gradeError, setGradeError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [noteStatus, setNoteStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const noteHydratedRef = useRef(false);
  const noteSaveTimerRef = useRef<number | null>(null);
  const lastSavedRef = useRef(0);

  // Seed the timer + note from what is already persisted for this lab.
  useEffect(() => {
    let active = true;
    void getLabProgress(sessionId, exercise.number)
      .then((progress) => {
        if (!active) return;
        setElapsedMs(seedElapsedMs(progress.elapsedMs));
        setNote(typeof progress.note === 'string' ? progress.note : '');
        noteHydratedRef.current = true;
        setNoteStatus(progress.note ? 'saved' : 'idle');
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [sessionId, exercise.number]);

  // Count up live while the lab is open.
  useEffect(() => {
    const timer = window.setInterval(() => setElapsedMs((prev) => prev + 1000), 1000);
    return () => window.clearInterval(timer);
  }, []);

  // Persist the elapsed time on the heartbeat, and on the way out.
  useEffect(() => {
    if (!shouldPersistElapsed(elapsedMs, lastSavedRef.current, PERSIST_INTERVAL_MS)) return;
    lastSavedRef.current = elapsedMs;
    void saveLabProgress(sessionId, exercise.number, { elapsedMs }).catch(() => undefined);
  }, [elapsedMs, sessionId, exercise.number]);

  const persistNote = async () => {
    const normalized = normalizeNote(note);
    setNote(normalized);
    setNoteStatus('saving');
    try {
      await saveLabProgress(sessionId, exercise.number, { note: normalized });
      setNoteStatus('saved');
      onNoteSaved?.();
    } catch {
      setNoteStatus('error');
    }
  };

  useEffect(() => {
    if (!noteHydratedRef.current) return;
    if (noteSaveTimerRef.current !== null) window.clearTimeout(noteSaveTimerRef.current);
    setNoteStatus('saving');
    noteSaveTimerRef.current = window.setTimeout(() => {
      noteSaveTimerRef.current = null;
      void persistNote();
    }, 650);
    return () => {
      if (noteSaveTimerRef.current !== null) window.clearTimeout(noteSaveTimerRef.current);
    };
  }, [note]);

  useEffect(() => {
    return () => {
      if (lastSavedRef.current > 0) {
        void saveLabProgress(sessionId, exercise.number, { elapsedMs: lastSavedRef.current }).catch(() => undefined);
      }
    };
  }, [sessionId, exercise.number]);

  const saveNote = () => {
    if (noteSaveTimerRef.current !== null) window.clearTimeout(noteSaveTimerRef.current);
    noteSaveTimerRef.current = null;
    void persistNote();
  };

  const runGrade = async () => {
    setGrading(true);
    setGradeError(null);
    try {
      const report = await gradeExercise(sessionId, exercise.number);
      const summary = gradeSummary(report);
      setGrade({ summary, report });
      onGraded();
      if (summary.passed) {
        onLabPassed?.(exercise.number);
      }
    } catch (error) {
      setGradeError((error as Error).message);
    } finally {
      setGrading(false);
    }
  };

  const targetReached = targetMs > 0 && elapsedMs >= targetMs;

  return (
    <div className="mt-5 space-y-3 rounded-md border border-line bg-panel-2 px-3 py-3">
      <div className="flex flex-wrap items-center gap-3">
        <div>
          <p className="text-[10.5px] font-semibold uppercase tracking-[0.12em] text-fg-soft">Timer</p>
          <p className="font-mono text-[16px] text-fg" data-testid="lab-timer">
            {formatLabElapsed(elapsedMs)}
          </p>
          {targetMs > 0 ? (
            <p className={`text-[10.5px] ${targetReached ? 'text-caution' : 'text-fg-muted'}`}>
              target ~{exercise.estimatedMinutes} min{targetReached ? ' · over' : ''}
            </p>
          ) : null}
        </div>
        <div className="ml-auto flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              if (!confirmReset) {
                setConfirmReset(true);
                return;
              }
              setConfirmReset(false);
              setElapsedMs(0);
              setNote('');
              setGrade(null);
              setGradeError(null);
              lastSavedRef.current = 0;
              void saveLabProgress(sessionId, exercise.number, { elapsedMs: 0, note: '' }).catch(() => {});
            }}
            onBlur={() => setConfirmReset(false)}
            data-testid="lab-reset-button"
            className={`h-8 rounded-md border px-2.5 text-[12px] font-medium transition-colors ${
              confirmReset
                ? 'border-critical/50 bg-critical/15 text-critical'
                : 'border-ink-line bg-ink text-inv-muted hover:text-inv'
            }`}
          >
            {confirmReset ? 'Confirm reset' : 'Reset lab'}
          </button>
          <button
            type="button"
            onClick={() => void runGrade()}
            disabled={grading}
            data-testid="lab-grade-button"
            className="h-8 rounded-md border border-green/40 bg-green/12 px-3 text-[12.5px] font-medium text-green transition-colors hover:bg-green/20 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {grading ? 'Grading…' : grade ? 'Re-grade' : 'Grade this lab'}
          </button>
        </div>
      </div>

      {gradeError ? <p className="text-[12px] text-caution">{gradeError}</p> : null}

      {grade ? (
        <div data-testid="lab-grade-outcome">
          <p className="text-[12.5px]">
            <span className={grade.summary.passed ? 'font-semibold text-green' : 'font-semibold text-caution'}>
              {grade.summary.passed ? 'Passed' : 'Not passed'}
            </span>{' '}
            <span className="font-mono text-fg-muted">
              · {grade.summary.score}% · {grade.summary.passedChecks}/{grade.summary.totalChecks} checks
            </span>
          </p>
          <CheckResultList results={grade.report.results} />
        </div>
      ) : null}

      <div>
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={`lab-note-${exercise.number}`} className="text-[10.5px] font-semibold uppercase tracking-[0.12em] text-fg-soft">Note</label>
          <span data-testid="lab-note-status" className={`text-[11px] ${noteStatus === 'error' ? 'text-critical' : noteStatus === 'saving' ? 'text-caution' : 'text-fg-muted'}`}>
            {noteStatus === 'saving' ? 'Saving…' : noteStatus === 'saved' ? 'Saved' : noteStatus === 'error' ? 'Save failed' : ''}
          </span>
        </div>
        <textarea
          id={`lab-note-${exercise.number}`}
          data-testid="lab-note"
          rows={3}
          value={note}
          onChange={(event) => setNote(event.target.value)}
          onBlur={saveNote}
          placeholder="Jot what clicked (or didn't) for this lab…"
          className="mt-1 w-full resize-y rounded-md border border-line bg-panel px-2.5 py-2 text-base sm:text-[14px] leading-[1.55] text-fg outline-none transition-colors focus:border-fg-soft/40"
        />
      </div>
    </div>
  );
}

function isInlineDocHref(href: string): boolean {
  return href.startsWith('/api/docs/') || /\.md($|[?#])/i.test(href);
}

/** Compact Docs & CKA cheatsheet reference links (from frontMatter.links + vendor cheatsheet). */
function DocsReferences({
  links,
  cheatsheetHref,
  onOpenDoc,
}: {
  links: { label: string; href: string }[];
  cheatsheetHref: string;
  onOpenDoc?: (label: string, href: string) => void;
}) {
  return (
    <div className="mt-4">
      <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] text-fg-soft">
        Docs &amp; references
      </p>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-fg-muted" data-testid="lab-docs-links">
        {links.map((link, idx) => (
          <li key={`${link.href}:${idx}`}>
            {onOpenDoc && isInlineDocHref(link.href) ? (
              <button
                type="button"
                onClick={() => onOpenDoc(link.label, link.href)}
                className="underline decoration-line-2 underline-offset-2 transition-colors hover:text-fg hover:decoration-fg-muted"
              >
                {link.label}
              </button>
            ) : (
              <a
                href={link.href}
                target="_blank"
                rel="noreferrer"
                className="underline decoration-line-2 underline-offset-2 transition-colors hover:text-fg hover:decoration-fg-muted"
              >
                {link.label}
              </a>
            )}
          </li>
        ))}
        <li>
          {onOpenDoc && isInlineDocHref(cheatsheetHref) ? (
            <button
              type="button"
              onClick={() => onOpenDoc('CKA cheatsheet', cheatsheetHref)}
              data-testid="lab-cheatsheet-link"
              className="underline decoration-line-2 underline-offset-2 transition-colors hover:text-fg hover:decoration-fg-muted"
            >
              CKA cheatsheet
            </button>
          ) : (
            <a
              href={cheatsheetHref}
              target="_blank"
              rel="noreferrer"
              data-testid="lab-cheatsheet-link"
              className="underline decoration-line-2 underline-offset-2 transition-colors hover:text-fg hover:decoration-fg-muted"
            >
              CKA cheatsheet
            </a>
          )}
        </li>
      </ul>
    </div>
  );
}

/**
 * Collapsed-by-default summary of the resources a lab's solution manipulates,
 * with a warning-gated "Resource spec" disclosure that reveals authored YAML
 * blocks only when available (no YAML in DOM when collapsed or warning).
 */
function ManifestOverview({
  resources,
  yamlBlocks,
  open,
  onToggle,
}: {
  resources: { kind: string; name: string }[];
  yamlBlocks: { lang: string; content: string }[];
  open: boolean;
  onToggle: () => void;
}) {
  const [yamlState, setYamlState] = useState<YamlPeekState>('collapsed');
  if (resources.length === 0 && yamlBlocks.length === 0) return null;
  return (
    <div className="mt-4">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] text-fg-soft transition-colors hover:text-fg"
      >
        <span className={`inline-block transition-transform duration-200 ${open ? 'rotate-90' : ''}`}>›</span>
        Manifest overview
      </button>
      <div
        className="grid transition-[grid-template-rows,opacity] duration-200 ease-out"
        style={{ gridTemplateRows: open ? '1fr' : '0fr', opacity: open ? 1 : 0 }}
        aria-hidden={!open}
      >
        <div className="overflow-hidden">
          {resources.length > 0 ? (
            <ul className="mt-2 flex flex-wrap gap-1.5">
              {resources.map((resource, index) => (
                <li
                  key={`${resource.kind}:${resource.name}:${index}`}
                  className="rounded border border-line-2 bg-panel-2 px-2 py-1 font-mono text-[11px] text-fg-muted"
                >
                  <span className="text-fg">{resource.kind}</span>
                  {resource.name ? ` ${resource.name}` : ''}
                </li>
              ))}
            </ul>
          ) : null}

          {/* SPEC 6 / Task 10: collapsed Resource spec disclosure, gated by a warning before revealing solution YAML. */}
          {yamlBlocks.length > 0 ? (
            <div className="mt-3" data-testid="lab-resource-spec">
              <button
                type="button"
                onClick={() => setYamlState((prev) => nextYamlPeekState(prev, 'toggle'))}
                aria-expanded={yamlState === 'revealed'}
                data-testid="lab-yaml-toggle"
                className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] text-fg-soft transition-colors hover:text-fg"
              >
                <span className={`inline-block transition-transform duration-200 ${yamlState !== 'collapsed' ? 'rotate-90' : ''}`}>›</span>
                {yamlState === 'revealed' ? 'Hide resource spec (YAML)' : 'Resource spec (YAML)'}
              </button>

              {yamlState === 'warning' ? (
                <div
                  role="alert"
                  data-testid="lab-yaml-warning"
                  className="mt-2 rounded-md border border-time/40 bg-time/10 px-3 py-2.5 text-[12px] text-fg"
                >
                  <p className="text-caution font-medium">
                    Contains authored solution YAML for this lab.
                  </p>
                  <p className="mt-0.5 text-[11.5px] text-fg-muted">
                    Revealing shows the target manifest specification. Try solving from the tasks and hints first.
                  </p>
                  <div className="mt-2 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setYamlState((prev) => nextYamlPeekState(prev, 'confirm'))}
                      data-testid="lab-yaml-confirm"
                      className="h-7 rounded border border-time/50 bg-time/15 px-2.5 text-[11.5px] font-medium text-caution transition-colors hover:bg-time/25"
                    >
                      Reveal YAML
                    </button>
                    <button
                      type="button"
                      onClick={() => setYamlState((prev) => nextYamlPeekState(prev, 'cancel'))}
                      data-testid="lab-yaml-cancel"
                      className="h-7 rounded border border-line-2 px-2.5 text-[11.5px] text-fg-muted transition-colors hover:bg-fg/5 hover:text-fg"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : null}

              {yamlState === 'revealed' ? (
                <div className="mt-2 space-y-3" data-testid="lab-yaml-content">
                  {yamlBlocks.map((block, index) => (
                    <pre
                      key={index}
                      className="overflow-x-auto rounded border border-line-2 bg-ink-2 p-3 font-mono text-[11.5px] leading-5 text-fg"
                    >
                      <code>{block.content}</code>
                    </pre>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
