import type {
  MockQuestion,
  TaskRowState,
  TaskStep,
  TaskSystemState,
  TaskVerifyResultWire,
} from '../lib/types.ts';
import { domainName, domainWeightPercent } from '../lib/domains.ts';
import { revealButton, type RevealPhase } from '../lib/examState.ts';

interface QuestionPanelProps {
  question: MockQuestion | null;
  index: number;
  total: number;
  answered: boolean;
  flagged: boolean;
  /** True when the solution should be shown (submitted attempt or revealed). */
  revealed: boolean;
  /** Solution text to display (server-revealed, or from the payload when present). */
  revealedSolution: NonNullable<MockQuestion['solution']> | null;
  revealPhase: RevealPhase;
  submitted: boolean;
  onRevealPress: () => void;
  onRevealConfirm: () => void;
  onRevealCancel: () => void;
  revealError?: string | null;
  canGoPrev: boolean;
  canGoNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  onToggleAnswered: () => void;
  onToggleFlag: () => void;
  /** Gated row states for the question on screen, derived from server verdicts. */
  taskStates: TaskRowState[];
  /** Live system indicator per checklist row. */
  taskSystem: Record<number, TaskSystemState>;
  /** Last server verdict per checklist row. */
  taskResults: Record<number, TaskVerifyResultWire>;
  /** Rows the learner ticked for their own journey. */
  taskSelfChecked: Set<number>;
  /** Read-only probe; works on every row, including locked ones. */
  onPrecheck: (index: number) => void;
  /** Committing check; only the first not-passed row can act. */
  onVerify: (index: number) => void;
  /** Learner's own journey tick; never authoritative. */
  onSelfCheck: (index: number) => void;
  /** When true (Mobile Mode), fill full available pane width instead of fixed desktop sidebar width. */
  fullWidth?: boolean;
}

/** Renders `code spans` inside task prose without a markdown dependency. */
export function InlineText({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`)/g);
  return (
    <>
      {parts.map((part, index) =>
        part.length > 1 && part.startsWith('`') && part.endsWith('`') ? (
          <code key={index} className="rounded bg-fg/5 px-1 py-px font-mono text-[12px] text-fg">
            {part.slice(1, -1)}
          </code>
        ) : (
          <span key={index}>{part}</span>
        ),
      )}
    </>
  );
}

export function StepList({ steps }: { steps: TaskStep[] }) {
  return (
    <ol className="space-y-2.5">
      {steps.map((step, index) => (
        <li key={index}>
          <div className="flex gap-2.5" style={{ paddingLeft: step.indent * 14 }}>
            <span className="mt-px w-5 shrink-0 text-right font-mono text-[12px] leading-6 text-fg-soft">
              {step.marker}
            </span>
            <div className="min-w-0">
              <p className="text-[13.5px] leading-6 text-fg">
                <InlineText text={step.text} />
              </p>
              {step.continuation.map((line, lineIndex) => (
                <p key={lineIndex} className="mt-1 text-[13px] leading-6 text-fg-muted">
                  <InlineText text={line} />
                </p>
              ))}
              {step.children.length > 0 ? (
                <div className="mt-2.5">
                  <StepList steps={step.children} />
                </div>
              ) : null}
            </div>
          </div>
        </li>
      ))}
    </ol>
  );
}

const SYSTEM_LABEL: Record<TaskSystemState, string> = {
  unknown: 'Not checked',
  checking: 'Checking…',
  correct: 'Correct',
  incorrect: 'Incorrect',
};

const SYSTEM_TONE: Record<TaskSystemState, string> = {
  unknown: 'border-line-2 text-fg-soft',
  checking: 'border-time/40 bg-time/12 text-caution',
  correct: 'border-green/40 bg-green/12 text-green',
  incorrect: 'border-critical/40 bg-critical/12 text-critical',
};

export interface TaskChecklistProps {
  /** Ordered row titles, one per server check. */
  titles: string[];
  /** Gated row states derived from the server verdicts. */
  states: TaskRowState[];
  /** Live system indicator per row. */
  system: Record<number, TaskSystemState>;
  /** Last server verdict per row, for the expected/observed detail. */
  results: Record<number, TaskVerifyResultWire>;
  /** Rows the learner marked for their own journey (never authoritative). */
  selfChecked: Set<number>;
  onPrecheck: (index: number) => void;
  onVerify: (index: number) => void;
  onSelfCheck: (index: number) => void;
  showHeading?: boolean;
}

/**
 * The live task checklist. Each row carries two independent indicators: the
 * system verdict (authoritative, produced by running the task's kubectl check)
 * and the learner's own self-check tick (journey tracking only). Precheck is a
 * read-only probe available on every row; Check task only commits on the first
 * not-passed row, so passing a task unlocks the next.
 */
export function TaskChecklist({
  titles,
  states,
  system,
  results,
  selfChecked,
  onPrecheck,
  onVerify,
  onSelfCheck,
  showHeading = true,
}: TaskChecklistProps) {
  if (titles.length === 0) return null;

  const passedCount = titles.reduce((count, _title, index) => (results[index]?.passed ? count + 1 : count), 0);
  const complete = passedCount === titles.length;
  const nextIndex = titles.findIndex((_title, index) => !results[index]?.passed);

  return (
    <div className="mt-4">
      {showHeading ? (
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-fg-soft">Actionable checks</p>
          <span data-testid="task-checklist-count" className="font-mono text-[11px] text-fg-muted">
            {passedCount} / {titles.length} passed
          </span>
          {complete ? (
            <span
              data-testid="task-checklist-complete"
              className="rounded border border-green/40 bg-green/12 px-1.5 py-px text-[10px] font-medium uppercase tracking-[0.1em] text-green"
            >
              All passed
            </span>
          ) : null}
          <span className="text-[10.5px] text-fg-soft">Authored checks; not one checkbox per instruction</span>
        </div>
      ) : (
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <span data-testid="task-checklist-count" className="font-mono text-[11px] text-fg-muted">
            {passedCount} / {titles.length} passed
          </span>
          {complete ? <span data-testid="task-checklist-complete" className="text-[10.5px] font-medium text-green">All passed</span> : null}
          <span className="text-[10.5px] text-fg-soft">Authored checks; not one checkbox per instruction</span>
        </div>
      )}
      <ul className="space-y-2">
        {titles.map((title, index) => {
          const rowState = states[index] ?? 'locked';
          const systemState = system[index] ?? 'unknown';
          const result = results[index];
          const selfCheckedOn = selfChecked.has(index);
          const canVerify = index === nextIndex;
          const locked = rowState === 'locked';

          return (
            <li
              key={index}
              data-testid={`task-row-${index}`}
              data-state={rowState}
              data-system={systemState}
              className={`rounded-md border px-2.5 py-2 transition-colors ${
                systemState === 'correct'
                  ? 'border-green/40 bg-green/8'
                  : systemState === 'incorrect'
                    ? 'border-critical/35 bg-critical/8'
                    : 'border-line bg-panel-2'
              } ${locked ? 'opacity-70' : ''}`}
            >
              <div className="flex flex-wrap items-start gap-2">
                <span className="mt-0.5 font-mono text-[11px] text-fg-soft">{index + 1}.</span>
                <span className="min-w-0 flex-1 text-[13px] leading-6 text-fg">{title}</span>
                <span
                  data-testid={`task-system-${index}`}
                  className={`shrink-0 rounded border px-1.5 py-px text-[10px] font-medium uppercase tracking-[0.08em] ${SYSTEM_TONE[systemState]}`}
                >
                  {SYSTEM_LABEL[systemState]}
                </span>
              </div>

              {locked ? (
                <p className="mt-1 text-[11.5px] text-fg-soft">
                  Locked — pass the task above first. You can still precheck.
                </p>
              ) : null}

              {result && !result.passed ? (
                <div className="mt-1.5 space-y-0.5 font-mono text-[11px] leading-5">
                  <p className="text-fg-muted">expected: {result.expected}</p>
                  <p className="text-fg-muted">observed: {result.observed || '(empty)'}</p>
                  {result.hint ? <p className="font-sans text-[11.5px] text-caution">Hint: {result.hint}</p> : null}
                </div>
              ) : null}

              {result?.passed ? (
                <p className="mt-1.5 font-mono text-[11px] leading-5 text-fg-muted">
                  observed: {result.observed || '(empty)'}
                </p>
              ) : null}

              <div className="mt-2 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={selfCheckedOn}
                  data-testid={`task-selfcheck-${index}`}
                  onClick={() => onSelfCheck(index)}
                  className="flex items-center gap-1.5 rounded px-1 py-0.5 text-[11.5px] text-fg-muted transition-colors hover:bg-fg/5"
                >
                  <span
                    aria-hidden
                    className={`grid h-3.5 w-3.5 place-items-center rounded border text-[9px] leading-none ${
                      selfCheckedOn ? 'border-fg-soft bg-fg/10 text-fg-muted' : 'border-line-2'
                    }`}
                  >
                    {selfCheckedOn ? '✓' : null}
                  </span>
                  My note
                </button>
                <button
                  type="button"
                  data-testid={`task-precheck-${index}`}
                  onClick={() => onPrecheck(index)}
                  disabled={systemState === 'checking'}
                  className="h-7 rounded border border-line-2 px-2 text-[11.5px] font-medium text-fg transition-colors hover:bg-fg/5 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  Precheck
                </button>
                <button
                  type="button"
                  data-testid={`task-verify-${index}`}
                  onClick={() => onVerify(index)}
                  disabled={!canVerify || systemState === 'checking'}
                  className="h-7 rounded border border-green/40 bg-green/12 px-2 text-[11.5px] font-medium text-green transition-colors hover:bg-green/20 disabled:cursor-not-allowed disabled:border-line-2 disabled:bg-transparent disabled:text-fg-soft disabled:opacity-60"
                >
                  Check task
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function QuestionPanel({
  question,
  index,
  total,
  answered,
  flagged,
  revealed,
  revealedSolution,
  revealPhase,
  submitted,
  onRevealPress,
  onRevealConfirm,
  onRevealCancel,
  revealError,
  canGoPrev,
  canGoNext,
  onPrev,
  onNext,
  onToggleAnswered,
  onToggleFlag,
  taskStates,
  taskSystem,
  taskResults,
  taskSelfChecked,
  onPrecheck,
  onVerify,
  onSelfCheck,
  fullWidth = false,
}: QuestionPanelProps) {
  const btn = revealButton(revealPhase, submitted);
  const solution = revealedSolution ?? question?.solution ?? null;
  return (
    <section
      className={
        fullWidth
          ? 'flex min-h-0 w-full flex-1 flex-col bg-panel'
          : 'flex min-h-0 w-full flex-1 flex-col bg-panel lg:w-[27rem] lg:shrink-0 xl:w-[30rem]'
      }
    >
      <div className="min-h-0 flex-1 overflow-y-auto scroll-slim px-5 py-5 sm:px-6">
        {question ? (
          <>
            <p className="font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-fg-soft">
              {domainName(question.domain)} · {domainWeightPercent(question.domain)}%
            </p>
            <h1 className="mt-2 text-[19px] font-semibold leading-snug text-fg">
              <span className="text-fg-soft">Question {question.number}.</span> {question.title}
            </h1>

            <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-fg-muted">
              <span className="font-medium text-fg-muted">{question.points} points</span>
              {question.timeBudgetMinutes ? (
                <>
                  <span aria-hidden className="text-line-2">
                    ·
                  </span>
                  <span>~{question.timeBudgetMinutes} min</span>
                </>
              ) : null}
              <span aria-hidden className="text-line-2">
                ·
              </span>
              <span>
                Question {index + 1} of {total}
              </span>
            </div>

            <div className="mt-5 space-y-3 border-t border-line pt-5">
              {question.prompt.map((paragraph, paragraphIndex) => (
                <p key={paragraphIndex} className="text-[13.5px] leading-6 text-fg">
                  <InlineText text={paragraph} />
                </p>
              ))}
            </div>

            {question.contextCommands.length > 0 ? (
              <div className="mt-5">
                <p className="mb-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-fg-soft">
                  Run first
                </p>
                <pre className="overflow-x-auto rounded-md border border-line bg-panel-2 px-3 py-2 font-mono text-[12px] leading-5 text-fg">
                  {question.contextCommands.join('\n')}
                </pre>
              </div>
            ) : null}

            {question.taskSteps.length > 0 ? (
              <div className="mt-6">
                <p className="mb-1 text-[11px] font-semibold uppercase tracking-[0.14em] text-fg-soft">Task instructions</p>
                <p className="mb-3 text-[12px] leading-5 text-fg-muted">
                  Follow the authored question instructions below. These prose steps are not individual checkboxes.
                </p>
                <StepList steps={question.taskSteps} />
              </div>
            ) : null}

            {question.taskChecks.length > 0 ? (
              <TaskChecklist
                titles={question.taskChecks}
                states={taskStates}
                system={taskSystem}
                results={taskResults}
                selfChecked={taskSelfChecked}
                onPrecheck={onPrecheck}
                onVerify={onVerify}
                onSelfCheck={onSelfCheck}
              />
            ) : null}

            <div className="mt-6 space-y-2 border-t border-line pt-4">
              {!revealed && !solution && btn.visible ? (
                <button
                  type="button"
                  data-testid="reveal-answer"
                  onClick={onRevealPress}
                  disabled={btn.disabled}
                  className="h-8 rounded-md border border-line-2 px-2.5 text-[12.5px] font-medium text-fg transition-colors hover:bg-fg/5 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {btn.label}
                </button>
              ) : null}

              {revealPhase === 'warning' ? (
                <div
                  role="alert"
                  className="rounded-md border border-time/40 bg-time/12 px-3 py-2 text-[12px] leading-5 text-caution"
                >
                  <p>
                    Revealing the answer will be recorded in your final result for this question. This cannot be
                    undone.
                  </p>
                  <div className="mt-2 flex items-center gap-2">
                    <button
                      type="button"
                      data-testid="reveal-confirm"
                      onClick={onRevealConfirm}
                      className="h-7 rounded border border-time/40 px-2 text-[12px] font-medium text-caution transition-colors hover:bg-time/10"
                    >
                      Confirm reveal
                    </button>
                    <button
                      type="button"
                      data-testid="reveal-cancel"
                      onClick={onRevealCancel}
                      className="h-7 rounded border border-line-2 px-2 text-[12px] font-medium text-fg transition-colors hover:bg-fg/5"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : null}

              {revealError ? <p className="text-[12px] leading-5 text-critical">{revealError}</p> : null}
            </div>

            {revealed && solution ? (
              <div className="mt-5">
                <div className="mb-3 flex items-center gap-2">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-fg-soft">Solution</p>
                  <span className="rounded border border-time/40 bg-time/12 px-1.5 py-px text-[10px] font-medium uppercase tracking-[0.1em] text-caution">
                    Revealed
                  </span>
                </div>
                <div className="space-y-3">
                  {solution.prose.map((paragraph, paragraphIndex) => (
                    <p key={paragraphIndex} className="text-[13px] leading-6 text-fg-muted">
                      <InlineText text={paragraph} />
                    </p>
                  ))}
                  {solution.blocks.map((block, blockIndex) => (
                    <pre
                      key={blockIndex}
                      className="overflow-x-auto rounded-md border border-line bg-panel-2 px-3 py-2 font-mono text-[12px] leading-5 text-fg"
                    >
                      {block.content}
                    </pre>
                  ))}
                </div>
              </div>
            ) : null}
          </>
        ) : (
          <div className="grid h-full place-items-center text-[13px] text-fg-soft">Select a question</div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2 border-t border-line bg-panel px-5 py-3 sm:px-6">
        <button
          type="button"
          onClick={onPrev}
          disabled={!canGoPrev}
          className="h-8 rounded-md border border-line-2 px-2.5 text-[12.5px] font-medium text-fg transition-colors hover:bg-fg/5 disabled:cursor-not-allowed disabled:opacity-45"
        >
          Prev
        </button>
        <button
          type="button"
          onClick={onNext}
          disabled={!canGoNext}
          className="h-8 rounded-md border border-line-2 px-2.5 text-[12.5px] font-medium text-fg transition-colors hover:bg-fg/5 disabled:cursor-not-allowed disabled:opacity-45"
        >
          Next
        </button>
        <div className="ml-auto flex items-center gap-2">
          <button
            type="button"
            onClick={onToggleFlag}
            aria-pressed={flagged}
            className={`h-8 rounded-md border px-2.5 text-[12.5px] font-medium transition-colors ${
              flagged
                ? 'border-time/40 bg-time/12 text-caution'
                : 'border-line-2 text-fg hover:bg-fg/5'
            }`}
          >
            {flagged ? 'Flagged' : 'Flag'}
          </button>
          <button
            type="button"
            onClick={onToggleAnswered}
            aria-pressed={answered}
            className={`h-8 rounded-md border px-2.5 text-[12.5px] font-medium transition-colors ${
              answered ? 'border-green/40 bg-green/12 text-green' : 'border-line-2 text-fg hover:bg-fg/5'
            }`}
          >
            {answered ? 'Done' : 'Mark done'}
          </button>
        </div>
      </div>
    </section>
  );
}
