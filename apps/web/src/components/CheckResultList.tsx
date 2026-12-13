import type { CheckResultWire } from '../lib/types.ts';

/**
 * Read-only per-check breakdown of a graded lab. Distinct from the interactive
 * `TaskChecklist` (which drives verification); this just shows what the grader
 * observed when the learner clicked "Grade this lab".
 */
export function CheckResultList({ results }: { results: CheckResultWire[] }) {
  if (results.length === 0) return null;
  const passed = results.filter((result) => result.passed).length;
  return (
    <div className="mt-3 space-y-1.5" data-testid="lab-check-results">
      <p className="font-mono text-[11px] text-fg-muted">
        {passed}/{results.length} checks passed
      </p>
      <ul className="space-y-1">
        {results.map((result) => (
          <li
            key={result.id}
            className={`rounded-md border px-3 py-2 text-[12px] leading-5 ${
              result.passed ? 'border-green/30 bg-green/8' : 'border-caution/40 bg-caution/8'
            }`}
          >
            <p className="flex items-start gap-2">
              <span className={result.passed ? 'text-green' : 'text-caution'}>{result.passed ? '✓' : '✗'}</span>
              <span className="text-fg">{result.title}</span>
            </p>
            {!result.passed && result.expected ? (
              <p className="mt-1 pl-5 text-[11px] text-fg-muted">
                Expected <code className="font-mono">{result.expected}</code>
                {result.observed ? (
                  <>
                    {' '}
                    — got <code className="font-mono">{result.observed}</code>
                  </>
                ) : null}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
