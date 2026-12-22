export type BrandLogoSize = 'sm' | 'md' | 'lg';
export type BrandLogoVariant = 'full' | 'mark' | 'wordmark';

export interface BrandLogoProps {
  size?: BrandLogoSize;
  variant?: BrandLogoVariant;
  subtitle?: string;
  className?: string;
}

const MARK_SIZE_CLASS: Record<BrandLogoSize, string> = {
  sm: 'h-5 w-5 rounded',
  md: 'h-6 w-6 rounded-md',
  lg: 'h-8 w-8 rounded-lg',
};

const WORDMARK_SIZE_CLASS: Record<BrandLogoSize, string> = {
  sm: 'text-[11px] tracking-[0.12em]',
  md: 'text-[11.5px] tracking-[0.14em] sm:text-[12px] sm:tracking-[0.16em]',
  lg: 'text-[13px] tracking-[0.16em] sm:text-[14px] sm:tracking-[0.18em]',
};

/**
 * Shared desktop/mobile brand lockup for CKA Simulator.
 * Renders the geometric cluster ring + `>_` prompt mark in dark charcoal
 * (#14171c) and emerald (#2fb36d -> #38c77b). Does not use the CNCF wheel.
 */
export function BrandLogo({
  size = 'md',
  variant = 'full',
  subtitle,
  className = '',
}: BrandLogoProps) {
  const showMark = variant === 'full' || variant === 'mark';
  const showWordmark = variant === 'full' || variant === 'wordmark';

  return (
    <span
      data-testid="brand-logo"
      data-brand-variant={variant}
      data-brand-size={size}
      className={`inline-flex min-w-0 items-center gap-2 ${className}`.trim()}
    >
      {showMark ? (
        <span
          aria-hidden="true"
          className={`grid shrink-0 place-items-center bg-[#14171c] ring-1 ring-inset ring-green/40 shadow-soft ${MARK_SIZE_CLASS[size]}`}
        >
          <svg
            viewBox="0 0 64 64"
            fill="none"
            className="h-[88%] w-[88%]"
            aria-hidden="true"
          >
            <defs>
              <linearGradient id="cka-brand-emerald" x1="8" y1="8" x2="56" y2="56" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#2fb36d" />
                <stop offset="100%" stopColor="#38c77b" />
              </linearGradient>
            </defs>
            <polygon
              points="32,8 52.8,20 52.8,44 32,56 11.2,44 11.2,20"
              stroke="url(#cka-brand-emerald)"
              strokeWidth="4.2"
              strokeLinejoin="round"
            />
            <circle cx="32" cy="8" r="2.8" fill="#38c77b" />
            <circle cx="52.8" cy="44" r="2.8" fill="#2fb36d" />
            <circle cx="11.2" cy="44" r="2.8" fill="#2fb36d" />
            <path
              d="M21.5 25.5 30.5 32l-9 6.5"
              stroke="#e6ebf2"
              strokeWidth="4.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M33.5 38.5h9.5"
              stroke="url(#cka-brand-emerald)"
              strokeWidth="4.2"
              strokeLinecap="round"
            />
          </svg>
        </span>
      ) : null}

      {showWordmark ? (
        <span className="flex min-w-0 flex-col leading-tight">
          <span
            className={`truncate font-mono font-semibold text-inv ${WORDMARK_SIZE_CLASS[size]}`}
          >
            CKA SIMULATOR
          </span>
          {subtitle ? (
            <span className="truncate text-[11px] font-normal text-inv-muted">
              {subtitle}
            </span>
          ) : null}
        </span>
      ) : null}

      {!showWordmark ? <span className="sr-only">CKA Simulator</span> : null}
    </span>
  );
}
