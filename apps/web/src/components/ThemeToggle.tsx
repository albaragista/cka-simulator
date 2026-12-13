import { useTheme } from '../lib/theme.ts';

interface ThemeToggleProps {
  compact?: boolean;
}

export function ThemeToggle({ compact = false }: ThemeToggleProps) {
  const [theme, setTheme] = useTheme();
  const isLight = theme === 'light';
  const next = isLight ? 'dark' : 'light';

  return (
    <button
      type="button"
      role="switch"
      aria-checked={isLight}
      aria-label={`Switch to ${next} mode`}
      data-testid="theme-toggle"
      onClick={() => setTheme(next)}
      title={`Switch to ${next} mode`}
      className={
        compact
          ? 'flex h-8 items-center gap-1.5 rounded-md border border-ink-line px-2.5 text-[12px] font-medium text-inv-muted transition-colors hover:bg-surface-hover hover:text-inv'
          : 'flex w-full items-center justify-between rounded-md border border-ink-line bg-ink px-3 py-2 text-[12.5px] font-medium text-inv-muted transition-colors hover:bg-surface-hover hover:text-inv'
      }
    >
      <span className="flex items-center gap-2">
        {isLight ? (
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} className="h-3.5 w-3.5 text-amber-500" aria-hidden>
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
          </svg>
        ) : (
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} className="h-3.5 w-3.5 text-sky-400" aria-hidden>
            <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
          </svg>
        )}
        <span>{isLight ? 'Light' : 'Dark'}</span>
      </span>
      {!compact ? (
        <span
          aria-hidden
          className={`inline-flex h-4 w-7 items-center rounded-full p-0.5 transition-colors ${
            isLight ? 'bg-green/30' : 'bg-ink-3'
          }`}
        >
          <span
            className={`h-3 w-3 rounded-full transition-transform ${
              isLight ? 'translate-x-3 bg-green' : 'translate-x-0 bg-inv-muted'
            }`}
          />
        </span>
      ) : null}
    </button>
  );
}
