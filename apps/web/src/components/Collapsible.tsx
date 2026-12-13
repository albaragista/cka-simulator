import { useId, useState, type ReactNode } from 'react';

interface CollapsibleProps {
  title: string;
  /** Optional one-line summary/count shown at the right of the header. */
  summary?: string;
  defaultOpen?: boolean;
  children: ReactNode;
  className?: string;
}

/**
 * Accessible collapsible container. Height + opacity animate via the CSS grid
 * `0fr -> 1fr` technique (no JS measurement or max-height jumps).
 */
export function Collapsible({
  title,
  summary,
  defaultOpen = false,
  children,
  className,
}: CollapsibleProps) {
  const [open, setOpen] = useState(defaultOpen);
  const baseId = useId();
  const headerId = `${baseId}-header`;
  const regionId = `${baseId}-region`;

  return (
    <div className={`rounded-lg border border-ink-line bg-ink-2 ${className ?? ''}`}>
      <button
        id={headerId}
        type="button"
        aria-expanded={open}
        aria-controls={regionId}
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full items-center gap-3 rounded-lg px-4 py-3 text-left transition-colors hover:bg-white/5"
      >
        <span className="flex-1 text-[13px] font-medium text-inv">{title}</span>
        {summary ? (
          <span className="font-mono text-[11.5px] text-inv-muted">{summary}</span>
        ) : null}
        <svg
          aria-hidden
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={`h-3.5 w-3.5 shrink-0 text-inv-muted transition-transform duration-200 ${
            open ? 'rotate-180' : ''
          }`}
        >
          <path d="M4 6l4 4 4-4" />
        </svg>
      </button>

      <div
        id={regionId}
        role="region"
        aria-labelledby={headerId}
        aria-hidden={!open}
        className="grid transition-[grid-template-rows,opacity] duration-200 ease-out"
        style={{
          gridTemplateRows: open ? '1fr' : '0fr',
          opacity: open ? 1 : 0,
        }}
      >
        <div className="overflow-hidden">
          <div className="border-t border-ink-line px-4 py-4">{children}</div>
        </div>
      </div>
    </div>
  );
}
