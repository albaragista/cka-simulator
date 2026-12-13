export const PAGE_SIZE = 10;

export function paginateSlice<T>(items: T[], page: number, pageSize = PAGE_SIZE): T[] {
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const start = (safePage - 1) * pageSize;
  return items.slice(start, start + pageSize);
}

interface PaginationProps {
  page: number;
  totalItems: number;
  pageSize?: number;
  onPageChange: (page: number) => void;
}

/**
 * Global pagination bar (`<< < 1 2 3 4 5 … > >>`), hidden when totalItems <= pageSize.
 */
export function Pagination({
  page,
  totalItems,
  pageSize = PAGE_SIZE,
  onPageChange,
}: PaginationProps) {
  if (totalItems <= pageSize) return null;

  const totalPages = Math.ceil(totalItems / pageSize);
  const safePage = Math.min(Math.max(1, page), totalPages);
  const startItem = (safePage - 1) * pageSize + 1;
  const endItem = Math.min(safePage * pageSize, totalItems);

  // Window of up to 5 page numbers around safePage
  const maxWindow = 5;
  let winStart = Math.max(1, safePage - 2);
  let winEnd = Math.min(totalPages, winStart + maxWindow - 1);
  if (winEnd - winStart + 1 < maxWindow) {
    winStart = Math.max(1, winEnd - maxWindow + 1);
  }
  const pages: number[] = [];
  for (let p = winStart; p <= winEnd; p++) pages.push(p);

  const btnCls =
    'grid h-7 min-w-7 place-items-center rounded border border-ink-line bg-ink px-2 font-mono text-[11.5px] text-inv-muted transition-colors hover:bg-white/5 hover:text-inv disabled:cursor-not-allowed disabled:opacity-35';

  return (
    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs">
      <span className="font-mono text-[11.5px] text-inv-muted">
        Showing {startItem}–{endItem} of {totalItems}
      </span>
      <nav aria-label="Pagination" className="flex items-center gap-1">
        <button
          type="button"
          onClick={() => onPageChange(1)}
          disabled={safePage === 1}
          aria-label="First page"
          className={btnCls}
        >
          &lt;&lt;
        </button>
        <button
          type="button"
          onClick={() => onPageChange(safePage - 1)}
          disabled={safePage === 1}
          aria-label="Previous page"
          className={btnCls}
        >
          &lt;
        </button>

        {winStart > 1 ? (
          <>
            <button type="button" onClick={() => onPageChange(1)} className={btnCls}>
              1
            </button>
            {winStart > 2 ? <span className="px-1 text-inv-muted">…</span> : null}
          </>
        ) : null}

        {pages.map((p) => (
          <button
            key={p}
            type="button"
            onClick={() => onPageChange(p)}
            aria-current={p === safePage ? 'page' : undefined}
            className={`grid h-7 min-w-7 place-items-center rounded border px-2 font-mono text-[11.5px] transition-colors ${
              p === safePage
                ? 'border-green/60 bg-green/20 font-semibold text-green'
                : 'border-ink-line bg-ink text-inv-muted hover:bg-white/5 hover:text-inv'
            }`}
          >
            {p}
          </button>
        ))}

        {winEnd < totalPages ? (
          <>
            {winEnd < totalPages - 1 ? <span className="px-1 text-inv-muted">…</span> : null}
            <button type="button" onClick={() => onPageChange(totalPages)} className={btnCls}>
              {totalPages}
            </button>
          </>
        ) : null}

        <button
          type="button"
          onClick={() => onPageChange(safePage + 1)}
          disabled={safePage === totalPages}
          aria-label="Next page"
          className={btnCls}
        >
          &gt;
        </button>
        <button
          type="button"
          onClick={() => onPageChange(totalPages)}
          disabled={safePage === totalPages}
          aria-label="Last page"
          className={btnCls}
        >
          &gt;&gt;
        </button>
      </nav>
    </div>
  );
}
