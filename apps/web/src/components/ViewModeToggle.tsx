import {
  VIEW_MODE_OPTIONS,
  useMobileMode,
  type ViewModePreference,
} from '../lib/mobileMode.ts';

export interface ViewModeToggleProps {
  compact?: boolean;
  /** Optional overrides for deterministic SSR / unit tests. */
  preferenceOverride?: ViewModePreference;
  onChangeOverride?: (next: ViewModePreference) => void;
}

const OPTION_LABEL: Record<ViewModePreference, string> = {
  auto: 'Auto',
  mobile: 'Mobile',
  desktop: 'Desktop',
};

/**
 * Accessible WCAG AA (>= 4.5:1 in dark & light themes) segmented control
 * allowing learners to switch between Auto, Mobile, and Desktop layouts.
 */
export function ViewModeToggle({
  compact = false,
  preferenceOverride,
  onChangeOverride,
}: ViewModeToggleProps) {
  const { preference: hookPreference, setPreference } = useMobileMode();
  const activePreference = preferenceOverride ?? hookPreference;
  const handleSelect = onChangeOverride ?? setPreference;

  return (
    <div
      role="group"
      aria-label="View mode"
      data-testid="view-mode-toggle"
      className={`inline-flex items-center gap-0.5 rounded-md border border-ink-line bg-ink-2 p-0.5 ${
        compact ? '' : 'w-full'
      }`.trim()}
    >
      {VIEW_MODE_OPTIONS.map((option) => {
        const active = activePreference === option;
        return (
          <button
            key={option}
            type="button"
            data-testid={`view-mode-${option}`}
            aria-pressed={active}
            onClick={() => handleSelect(option)}
            className={`${
              compact ? 'h-7 px-2 text-[11.5px]' : 'min-h-[34px] flex-1 px-2.5 py-1 text-[12px]'
            } rounded font-medium transition-colors focus-visible:outline-2 focus-visible:outline-green ${
              active
                ? 'border border-emerald-500/50 bg-emerald-800 font-semibold text-emerald-50'
                : 'border border-transparent bg-ink-2 text-inv-muted hover:bg-surface-hover hover:text-inv'
            }`}
          >
            {OPTION_LABEL[option]}
          </button>
        );
      })}
    </div>
  );
}
