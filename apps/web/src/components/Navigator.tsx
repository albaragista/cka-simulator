interface NavigatorProps {
  total: number;
  current: number;
  answered: Set<number>;
  flagged: Set<number>;
  visited: Set<number>;
  /** Every question is marked done. */
  allDone: boolean;
  onSelect: (question: number) => void;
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
export function Navigator({ total, current, answered, flagged, visited, allDone, onSelect }: NavigatorProps) {
  const questions = Array.from({ length: total }, (_, index) => index + 1);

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
}: {
  question: number;
  state: ChipState;
  active: boolean;
  onSelect: (question: number) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onSelect(question)}
      aria-current={active ? 'true' : undefined}
      title={`Question ${question} — ${STATE_TITLE[state]}`}
      className={`grid h-8 w-8 shrink-0 place-items-center rounded-md font-mono text-[12px] font-medium transition-transform hover:scale-105 lg:h-9 lg:w-9 ${
        STATE_CLASS[state]
      } ${active ? 'ring-2 ring-white/80 ring-offset-1 ring-offset-ink' : ''}`}
    >
      {question}
    </button>
  );
}
