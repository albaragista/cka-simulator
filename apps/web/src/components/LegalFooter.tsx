import { LEGAL_LINKS, LEGAL_PRODUCT_NAME } from '../lib/legal.ts';

export interface LegalFooterProps {
  /** Compact variant for auth/lockscreen cards; default includes content attribution. */
  compact?: boolean;
  /** Optional class override for outer spacing. */
  className?: string;
}

/**
 * Shared legal footer linking to the zero-JS static policy pages
 * (`/ref/policy` and `/ref/terms`). Keeps >= 44px vertical tap targets on links
 * and avoids claiming data never leaves the machine in cloud/preview modes.
 */
export function LegalFooter({ compact = false, className = '' }: LegalFooterProps) {
  return (
    <footer
      data-testid="legal-footer"
      className={`${
        compact
          ? 'mt-5 border-t border-ink-line pt-3 text-center text-[12px] text-inv-muted'
          : 'mt-10 border-t border-ink-line pt-5 text-[12px] leading-5 text-inv-muted'
      } ${className}`.trim()}
    >
      {!compact ? (
        <p className="mb-2">
          Content and grading rubric come from the MIT-licensed{' '}
          <a
            className="text-inv underline decoration-ink-3 underline-offset-2 hover:decoration-inv"
            href="https://github.com/theplatformlab/CKA-Certified-Kubernetes-Administrator"
            target="_blank"
            rel="noreferrer"
          >
            theplatformlab/CKA-Certified-Kubernetes-Administrator
          </a>{' '}
          repository. CKA Simulator is an independent study environment and is not affiliated with CNCF or the Linux Foundation.
        </p>
      ) : null}

      <div
        className={`flex flex-wrap items-center gap-x-4 gap-y-1 ${
          compact ? 'justify-center' : 'justify-between'
        }`}
      >
        <span className="text-[11.5px] text-inv-muted">
          © {new Date().getUTCFullYear()} {LEGAL_PRODUCT_NAME}
        </span>
        <nav aria-label="Legal" className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {LEGAL_LINKS.map((link) => (
            <a
              key={link.href}
              href={link.href}
              data-testid={link.testId}
              className="inline-flex min-h-[44px] items-center px-1 text-[12px] text-inv-muted underline decoration-ink-3 underline-offset-2 transition-colors hover:text-inv hover:decoration-inv focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-green"
            >
              {link.label}
            </a>
          ))}
        </nav>
      </div>
    </footer>
  );
}
