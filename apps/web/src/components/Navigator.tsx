import type { ExerciseSummary } from '../lib/types.ts';
import { runnableExercises } from '../lib/exercises.ts';
import { sequenceOrder } from '../lib/exercisePath.ts';

interface NavigatorProps {
  total: number;
  current: number;
  answered: Set<number>;
  flagged: Set<number>;
  visited: Set<number>;
  /** Every question is marked done. */
  allDone: boolean;
  onSelect: (question: number) => void;
  /** Render as a fitted full-pane touch selector grid inside Mobile Mode's Nav tab. */
  mobileMode?: boolean;
  mode?: 'exam' | 'exercise';
  exercises?: ExerciseSummary[];
  passedNumbers?: Set<number>;
  noteNumbers?: Set<number>;
  onOpenNotes?: () => void;
}

type ChipState = 'answered' | 'flagged' | 'visited' | 'unseen';

function chipState(question: number, answered: Set<number>, flagged: Set<number>, visited: Set<number>): ChipState {
  if (answered.has(question)) return 'answered';
  if (flagged.has(question)) return 'flagged';
  if (visited.has(question)) return 'visited';
  return 'unseen';
}

/**
 * The 1..N question rail. Chips carry the three states the exam cares about —
 * answered (green), flagged (amber), visited (dim) — with the current question
 * ringed. Vertical on desktop, a strip on narrow screens.
 */
export function Navigator({
  total,
  current,
  answered,
  flagged,
  visited,
  allDone,
  onSelect,
  mobileMode = false,
  mode = 'exam',
  exercises = [],
  passedNumbers = new Set<number>(),
  noteNumbers = new Set<number>(),
  onOpenNotes,
}: NavigatorProps) {
  if (mode === 'exercise') {
    return (
      <ExerciseNavigator
        exercises={exercises}
        current={current}
        passedNumbers={passedNumbers}
        noteNumbers={noteNumbers}
        onSelect={onSelect}
        onOpenNotes={onOpenNotes}
        mobileMode={mobileMode}
      />
    );
  }

  const questions = Array.from({ length: total }, (_, index) => index + 1);

  if (mobileMode) {
    return (
      <nav
        aria-label="Question navigator"
        data-testid="mobile-question-navigator"
        className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-ink p-4 text-inv"
      >
        <div className="flex items-center justify-between gap-2 border-b border-ink-line pb-3">
          <div>
            <p className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
              Question Navigator
            </p>
            <p className="mt-0.5 text-[12px] text-inv-muted">
              Tap a question to jump straight to its task.
            </p>
          </div>
          <span className={`font-mono text-[13px] font-semibold tabular-nums ${allDone ? 'text-green' : 'text-inv'}`}>
            {answered.size}/{total} done
          </span>
        </div>

        <div className="mt-4 grid grid-cols-5 gap-2.5 sm:grid-cols-6">
          {questions.map((question) => (
            <Chip
              key={question}
              question={question}
              state={chipState(question, answered, flagged, visited)}
              active={question === current}
              onSelect={onSelect}
              mobileMode
            />
          ))}
        </div>

        <div className="mt-5 flex flex-wrap gap-3 border-t border-ink-line pt-3 text-[11.5px] text-inv-muted">
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden className="h-2.5 w-2.5 rounded bg-green" /> Answered
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden className="h-2.5 w-2.5 rounded bg-time" /> Flagged
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden className="h-2.5 w-2.5 rounded bg-ink-3" /> Visited
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden className="h-2.5 w-2.5 rounded border border-ink-line" /> Unseen
          </span>
        </div>
      </nav>
    );
  }

  return (
    <nav
      aria-label="Question navigator"
      className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-t border-ink-line bg-ink px-3 py-2 lg:w-[72px] lg:flex-col lg:overflow-x-hidden lg:overflow-y-auto lg:border-l lg:border-t-0 lg:px-2.5 lg:py-3"
    >
      <div className="mr-1 hidden shrink-0 text-center lg:block">
        <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-inv-muted">Nav</p>
        <p className={`font-mono text-[11px] tabular-nums ${allDone ? 'text-green' : 'text-inv'}`}>
          {answered.size}/{total}
        </p>
      </div>

      {questions.map((question) => (
        <Chip
          key={question}
          question={question}
          state={chipState(question, answered, flagged, visited)}
          active={question === current}
          onSelect={onSelect}
        />
      ))}
    </nav>
  );
}

function ExerciseNavigator({
  exercises,
  current,
  passedNumbers,
  noteNumbers,
  onSelect,
  onOpenNotes,
  mobileMode,
}: {
  exercises: ExerciseSummary[];
  current: number;
  passedNumbers: Set<number>;
  noteNumbers: Set<number>;
  onSelect: (number: number) => void;
  onOpenNotes?: () => void;
  mobileMode: boolean;
}) {
  const labs = sequenceOrder(runnableExercises(exercises));
  const passed = labs.filter((lab) => passedNumbers.has(lab.number)).length;

  if (mobileMode) {
    return (
      <nav
        aria-label="Lab navigator"
        data-testid="mobile-lab-navigator"
        className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-ink p-4 text-inv"
      >
        <div className="flex items-center justify-between gap-2 border-b border-ink-line pb-3">
          <div>
            <p className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-inv-muted">Lab navigator</p>
            <p className="mt-0.5 text-[12px] text-inv-muted">Tap a lab to jump to its task.</p>
          </div>
          <span className="font-mono text-[13px] font-semibold tabular-nums text-inv">{passed}/{labs.length} passed</span>
        </div>
        <div className="mt-4 grid grid-cols-5 gap-2.5 sm:grid-cols-6">
          {labs.map((lab) => (
            <LabChip
              key={lab.number}
              lab={lab}
              active={lab.number === current}
              passed={passedNumbers.has(lab.number)}
              hasNote={noteNumbers.has(lab.number)}
              onSelect={onSelect}
              mobileMode
            />
          ))}
        </div>
        {onOpenNotes ? (
          <button
            type="button"
            onClick={onOpenNotes}
            data-testid="saved-notes-button"
            className="mt-5 min-h-[44px] rounded-md border border-ink-line bg-ink-2 px-3 text-left text-[12.5px] font-medium text-inv transition-colors hover:bg-surface-hover"
          >
            Saved notes
          </button>
        ) : null}
      </nav>
    );
  }

  return (
    <nav
      aria-label="Lab navigator"
      data-testid="desktop-lab-navigator"
      className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-t border-ink-line bg-ink px-3 py-2 lg:w-[72px] lg:flex-col lg:overflow-x-hidden lg:overflow-y-auto lg:border-l lg:border-t-0 lg:px-2.5 lg:py-3"
    >
      <div className="mr-1 hidden shrink-0 text-center lg:block">
        <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-inv-muted">Labs</p>
        <p className="font-mono text-[11px] tabular-nums text-inv">{passed}/{labs.length}</p>
      </div>
      {labs.map((lab) => (
        <LabChip
          key={lab.number}
          lab={lab}
          active={lab.number === current}
          passed={passedNumbers.has(lab.number)}
          hasNote={noteNumbers.has(lab.number)}
          onSelect={onSelect}
        />
      ))}
      {onOpenNotes ? (
        <button
          type="button"
          onClick={onOpenNotes}
          data-testid="saved-notes-button"
          title="Saved notes"
          aria-label="Saved notes"
          className="mt-2 grid h-9 w-9 place-items-center rounded-md border border-ink-line bg-transparent text-[11px] font-medium text-inv-muted transition-colors hover:bg-ink-3 hover:text-inv"
        >
          ✎
        </button>
      ) : null}
    </nav>
  );
}

function LabChip({
  lab,
  active,
  passed,
  hasNote,
  onSelect,
  mobileMode = false,
}: {
  lab: ExerciseSummary;
  active: boolean;
  passed: boolean;
  hasNote: boolean;
  onSelect: (number: number) => void;
  mobileMode?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={() => onSelect(lab.number)}
      aria-current={active ? 'true' : undefined}
      aria-label={`Lab ${lab.number}: ${lab.title}${passed ? ', passed' : ''}${hasNote ? ', has saved note' : ''}`}
      title={`Lab ${lab.number} — ${lab.title}${hasNote ? ' · saved note' : ''}`}
      className={`relative grid shrink-0 place-items-center rounded-md font-mono font-medium transition-transform hover:scale-105 ${
        mobileMode ? 'min-h-[44px] w-full text-[13px]' : 'h-8 w-8 text-[12px] lg:h-9 lg:w-9'
      } ${passed ? 'bg-green text-white' : 'border border-ink-line bg-transparent text-inv-muted'} ${
        active ? 'ring-2 ring-white/80 ring-offset-1 ring-offset-ink' : ''
      }`}
    >
      {lab.number}
      {hasNote ? <span aria-hidden className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-time" /> : null}
    </button>
  );
}

const STATE_CLASS: Record<ChipState, string> = {
  answered: 'bg-green text-white',
  flagged: 'bg-time text-ink',
  visited: 'bg-ink-3 text-inv',
  unseen: 'border border-ink-line bg-transparent text-inv-muted',
};

const STATE_TITLE: Record<ChipState, string> = {
  answered: 'answered',
  flagged: 'flagged for review',
  visited: 'visited',
  unseen: 'not visited',
};

function Chip({
  question,
  state,
  active,
  onSelect,
  mobileMode = false,
}: {
  question: number;
  state: ChipState;
  active: boolean;
  onSelect: (question: number) => void;
  mobileMode?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={() => onSelect(question)}
      aria-current={active ? 'true' : undefined}
      title={`Question ${question} — ${STATE_TITLE[state]}`}
      className={`grid shrink-0 place-items-center rounded-md font-mono font-medium transition-transform hover:scale-105 ${
        mobileMode ? 'min-h-[44px] w-full text-[13px]' : 'h-8 w-8 text-[12px] lg:h-9 lg:w-9'
      } ${STATE_CLASS[state]} ${active ? 'ring-2 ring-white/80 ring-offset-1 ring-offset-ink' : ''}`}
    >
      {question}
    </button>
  );
}
