import { useMemo, useState } from 'react';

import { DOMAIN_NAME, DOMAIN_WEIGHT } from '../lib/domains.ts';
import { ALL_KNOWLEDGE_ENTRIES, type KnowledgeEntry } from '../lib/knowledgeBase.ts';
import type {
  DomainId,
  ExerciseSummary,
  MockExamSummary,
  StudyPathSummary,
} from '../lib/types.ts';
import { BrandLogo } from './BrandLogo.tsx';
import { LegalFooter } from './LegalFooter.tsx';
import { LockButton } from './LockScreenGate.tsx';
import { PendingApprovalBanner } from './PendingApprovalBanner.tsx';
import { ReadOnlyPreviewBanner } from './ReadOnlyPreviewBanner.tsx';
import { ThemeToggle } from './ThemeToggle.tsx';

export type PreviewTab = 'labs' | 'exams' | 'paths' | 'knowledge' | 'changelog';

export interface CurriculumPreviewViewProps {
  mode: 'readonly_preview' | 'pending_approval';
  exercises?: ExerciseSummary[];
  exams?: MockExamSummary[];
  studyPaths?: StudyPathSummary[];
  changelog?: string | null;
  loading?: boolean;
  notice?: string | null;
  /** Optional sign-in href/callback for `readonly_preview`. */
  signInHref?: string | null;
  onSignIn?: () => void;
  /** Pending-approval props. */
  userEmail?: string | null;
  labAccessReason?: string | null;
  checkingApproval?: boolean;
  signingOut?: boolean;
  onCheckApproval?: () => void;
  onSignOut?: () => void;
  /** Optional lock button when lock screen is enabled. */
  onLock?: () => void;
  locking?: boolean;
  /** Optional initial active tab for SSR/unit tests. */
  initialTab?: PreviewTab;
  /** Optional fallback knowledge catalog override for tests. */
  knowledgeEntries?: KnowledgeEntry[];
}

const DOMAIN_ORDER: DomainId[] = [
  'troubleshooting',
  'cluster-architecture',
  'services-networking',
  'workloads-scheduling',
  'storage',
];

const PREVIEW_TABS: Array<{ id: PreviewTab; label: string }> = [
  { id: 'labs', label: 'Labs' },
  { id: 'exams', label: 'Mock Exams' },
  { id: 'paths', label: 'Study Paths' },
  { id: 'knowledge', label: 'Knowledge Notes' },
  { id: 'changelog', label: 'Changelog' },
];

/**
 * Read-only curriculum explorer shared by both:
 *   1. Unauthenticated read-only preview (`readonly_preview`)
 *   2. Authenticated accounts pending owner approval (`pending_approval`)
 *
 * Uses only zero-DB public curriculum metadata when supplied and bundled
 * Knowledge notes, never exposes session/history/sync mutations, and disables
 * all live lab provisioning triggers.
 */
export function CurriculumPreviewView({
  mode,
  exercises = [],
  exams = [],
  studyPaths = [],
  changelog = null,
  loading = false,
  notice = null,
  signInHref,
  onSignIn,
  userEmail,
  labAccessReason,
  checkingApproval = false,
  signingOut = false,
  onCheckApproval,
  onSignOut,
  onLock,
  locking = false,
  initialTab = 'labs',
  knowledgeEntries = ALL_KNOWLEDGE_ENTRIES,
}: CurriculumPreviewViewProps) {
  const [tab, setTab] = useState<PreviewTab>(initialTab);
  const [query, setQuery] = useState('');

  const normalizedQuery = query.trim().toLowerCase();

  const filteredExercises = useMemo(() => {
    const sorted = [...exercises].sort((a, b) => a.number - b.number);
    if (!normalizedQuery) return sorted;
    return sorted.filter(
      (ex) =>
        ex.title.toLowerCase().includes(normalizedQuery) ||
        ex.domainName.toLowerCase().includes(normalizedQuery) ||
        ex.summary.toLowerCase().includes(normalizedQuery),
    );
  }, [exercises, normalizedQuery]);

  const filteredKnowledge = useMemo(() => {
    if (!normalizedQuery) return knowledgeEntries;
    return knowledgeEntries.filter(
      (entry) =>
        entry.title.toLowerCase().includes(normalizedQuery) ||
        entry.domain.toLowerCase().includes(normalizedQuery) ||
        entry.studyCase.toLowerCase().includes(normalizedQuery),
    );
  }, [knowledgeEntries, normalizedQuery]);

  const ctaLabel =
    mode === 'pending_approval' ? 'Pending approval' : 'Sign in to launch';

  return (
    <div
      data-testid="curriculum-preview-shell"
      data-preview-mode={mode}
      className="flex min-h-full flex-col bg-ink text-inv"
    >
      <header className="sticky top-0 z-20 flex min-h-14 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-ink-line bg-ink-2/95 px-4 py-2 backdrop-blur-xs sm:px-6">
        <div className="flex min-w-0 items-center gap-3">
          <BrandLogo size="md" variant="full" />
          <span className="hidden rounded-md border border-ink-line bg-ink px-2 py-0.5 font-mono text-[10.5px] uppercase tracking-[0.1em] text-inv-muted sm:inline">
            Read-only
          </span>
        </div>

        <div className="flex items-center gap-2">
          <ThemeToggle compact />
          {onLock ? <LockButton onLock={onLock} locking={locking} /> : null}
          {mode === 'readonly_preview' && (signInHref || onSignIn) ? (
            signInHref ? (
              <a
                href={signInHref}
                data-testid="preview-header-signin"
                className="inline-flex min-h-[44px] items-center justify-center rounded-md bg-green px-3.5 py-2 text-[12.5px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-green"
              >
                Sign in
              </a>
            ) : (
              <button
                type="button"
                data-testid="preview-header-signin"
                onClick={onSignIn}
                className="inline-flex min-h-[44px] items-center justify-center rounded-md bg-green px-3.5 py-2 text-[12.5px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-green"
              >
                Sign in
              </button>
            )
          ) : null}
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col px-4 py-6 sm:px-6 sm:py-8">
        {mode === 'pending_approval' ? (
          <PendingApprovalBanner
            email={userEmail}
            reason={labAccessReason}
            checking={checkingApproval}
            signingOut={signingOut}
            onCheckStatus={onCheckApproval}
            onSignOut={onSignOut}
            className="mb-6"
          />
        ) : (
          <ReadOnlyPreviewBanner
            signInHref={signInHref}
            onSignIn={onSignIn}
            className="mb-6"
          />
        )}

        {notice ? (
          <div
            role="status"
            data-testid="preview-notice"
            className="mb-5 rounded-lg border border-ink-line bg-ink-2 px-4 py-2.5 text-[12.5px] text-inv-muted"
          >
            {notice}
          </div>
        ) : null}

        <section className="mb-6">
          <h1 className="text-[24px] font-semibold tracking-tight text-inv sm:text-[28px]">
            CKA Exam Curriculum
          </h1>
          <p className="mt-1 text-[13.5px] text-inv-muted">
            Official CKA domain weights and read-only lab overview. Live cluster provisioning and grading are locked in read-only mode.
          </p>

          <dl className="mt-4 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-5">
            {DOMAIN_ORDER.map((id) => (
              <div
                key={id}
                className="rounded-lg border border-ink-line bg-ink-2 px-3 py-2.5"
              >
                <dt className="truncate text-[11px] font-medium text-inv-muted" title={DOMAIN_NAME[id]}>
                  {DOMAIN_NAME[id]}
                </dt>
                <dd className="mt-0.5 font-mono text-[18px] font-semibold text-green">
                  {Math.round(DOMAIN_WEIGHT[id] * 100)}%
                </dd>
              </div>
            ))}
          </dl>
        </section>

        <div className="mb-5 flex flex-wrap items-center justify-between gap-3 border-b border-ink-line pb-3">
          <div role="tablist" aria-label="Curriculum preview sections" className="flex flex-wrap gap-1.5">
            {PREVIEW_TABS.map((item) => {
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`preview-tab-${item.id}`}
                  onClick={() => setTab(item.id)}
                  className={`inline-flex min-h-[44px] items-center rounded-md px-3 py-1.5 text-[12.5px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-green ${
                    active
                      ? 'bg-ink-3 text-inv ring-1 ring-inset ring-green/40'
                      : 'text-inv-muted hover:bg-white/5 hover:text-inv'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </div>

          {tab === 'labs' || tab === 'knowledge' ? (
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={tab === 'labs' ? 'Filter labs…' : 'Filter notes…'}
              aria-label="Filter curriculum items"
              data-testid="preview-search-input"
              className="min-h-[44px] w-full rounded-md border border-ink-line bg-ink-2 px-3 py-2 text-[13px] text-inv placeholder:text-inv-muted/70 focus-visible:border-green focus-visible:outline-2 focus-visible:outline-green sm:w-56"
            />
          ) : null}
        </div>

        <div className="flex-1">
          {tab === 'labs' ? (
            loading && exercises.length === 0 ? (
              <p className="font-mono text-[12.5px] text-inv-muted">Loading curriculum labs…</p>
            ) : filteredExercises.length > 0 ? (
              <ul data-testid="preview-labs-list" className="grid gap-3 md:grid-cols-2">
                {filteredExercises.map((ex) => (
                  <li
                    key={ex.id}
                    className="flex flex-col justify-between gap-3 rounded-lg border border-ink-line bg-ink-2 p-4"
                  >
                    <div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono text-[11px] font-semibold uppercase tracking-[0.12em] text-green">
                          Lab {ex.number}
                        </span>
                        <span className="rounded border border-ink-line bg-ink px-2 py-0.5 text-[11px] text-inv-muted">
                          {ex.domainName}
                        </span>
                      </div>
                      <h2 className="mt-1.5 text-[14.5px] font-semibold text-inv">{ex.title}</h2>
                      <p className="mt-1 line-clamp-2 text-[12.5px] leading-relaxed text-inv-muted">
                        {ex.summary}
                      </p>
                    </div>
                    <div className="flex items-center justify-between gap-2 border-t border-ink-line pt-2.5">
                      <span className="font-mono text-[11px] text-inv-muted">
                        {ex.difficulty ?? 'Standard'}
                        {ex.estimatedMinutes ? ` · ~${ex.estimatedMinutes}m` : ''}
                      </span>
                      <button
                        type="button"
                        disabled
                        data-testid="preview-lab-launch-disabled"
                        className="rounded-md border border-ink-line bg-ink px-2.5 py-1.5 text-[11.5px] font-medium text-inv-muted opacity-70"
                      >
                        {ctaLabel}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <div data-testid="preview-labs-fallback" className="space-y-3">
                <p className="text-[12.5px] text-inv-muted">
                  Live lab catalog is unavailable without preview API access. Showing bundled CKA lab summaries instead.
                </p>
                <ul className="grid gap-3 md:grid-cols-2">
                  {filteredKnowledge
                    .filter((entry) => entry.kind === 'lab')
                    .map((entry) => (
                      <li
                        key={entry.id}
                        className="flex flex-col justify-between gap-3 rounded-lg border border-ink-line bg-ink-2 p-4"
                      >
                        <div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-[11px] font-semibold uppercase tracking-[0.12em] text-green">
                              Lab {entry.labNumber}
                            </span>
                            <span className="rounded border border-ink-line bg-ink px-2 py-0.5 text-[11px] text-inv-muted">
                              {entry.domain}
                            </span>
                          </div>
                          <h2 className="mt-1.5 text-[14.5px] font-semibold text-inv">{entry.title}</h2>
                          <p className="mt-1 text-[12.5px] leading-relaxed text-inv-muted">
                            {entry.studyCase}
                          </p>
                        </div>
                        <div className="flex justify-end border-t border-ink-line pt-2.5">
                          <button
                            type="button"
                            disabled
                            data-testid="preview-lab-launch-disabled"
                            className="rounded-md border border-ink-line bg-ink px-2.5 py-1.5 text-[11.5px] font-medium text-inv-muted opacity-70"
                          >
                            {ctaLabel}
                          </button>
                        </div>
                      </li>
                    ))}
                </ul>
              </div>
            )
          ) : null}

          {tab === 'exams' ? (
            exams.length > 0 ? (
              <ul data-testid="preview-exams-list" className="grid gap-3 md:grid-cols-2">
                {exams.map((exam) => (
                  <li
                    key={exam.id}
                    className="flex flex-col justify-between gap-3 rounded-lg border border-ink-line bg-ink-2 p-4"
                  >
                    <div>
                      <span className="font-mono text-[11px] uppercase tracking-[0.12em] text-green">
                        Mock Exam {exam.number}
                      </span>
                      <h2 className="mt-1 text-[15px] font-semibold text-inv">{exam.title}</h2>
                      <p className="mt-1 font-mono text-[12px] text-inv-muted">
                        {exam.questionCount} questions · {exam.durationMinutes} min · Pass {exam.passingScore}%
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled
                      data-testid="preview-exam-launch-disabled"
                      className="self-end rounded-md border border-ink-line bg-ink px-2.5 py-1.5 text-[11.5px] font-medium text-inv-muted opacity-70"
                    >
                      {ctaLabel}
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="rounded-lg border border-ink-line bg-ink-2 px-4 py-5 text-[13px] text-inv-muted">
                Mock exam outlines are loaded when the backend enables public read-only curriculum preview (`CKA_LOCKSCREEN_ENABLED=false`).
              </p>
            )
          ) : null}

          {tab === 'paths' ? (
            studyPaths.length > 0 ? (
              <ul data-testid="preview-paths-list" className="grid gap-3 md:grid-cols-2">
                {studyPaths.map((path) => (
                  <li
                    key={path.id}
                    className="rounded-lg border border-ink-line bg-ink-2 p-4"
                  >
                    <span className="font-mono text-[11px] uppercase tracking-[0.12em] text-green">
                      Path {path.number}
                    </span>
                    <h2 className="mt-1 text-[15px] font-semibold text-inv">{path.title}</h2>
                    <p className="mt-1 text-[12.5px] text-inv-muted">{path.condition}</p>
                    <p className="mt-2 font-mono text-[11.5px] text-inv-muted">
                      {path.stepCount} steps · {path.totalMinutes} min{path.timeline ? ` · ${path.timeline}` : ''}
                    </p>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="rounded-lg border border-ink-line bg-ink-2 px-4 py-5 text-[13px] text-inv-muted">
                Study paths are loaded from `/api/study/paths` when public read-only curriculum preview is enabled.
              </p>
            )
          ) : null}

          {tab === 'knowledge' ? (
            <ul data-testid="preview-knowledge-list" className="grid gap-3 md:grid-cols-2">
              {filteredKnowledge.map((entry) => (
                <li
                  key={entry.id}
                  className="rounded-lg border border-ink-line bg-ink-2 p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-[11px] font-semibold uppercase tracking-[0.1em] text-green">
                      {entry.kind === 'lab' ? `Lab ${entry.labNumber}` : 'Fundamental'}
                    </span>
                    <span className="rounded border border-ink-line bg-ink px-2 py-0.5 text-[11px] text-inv-muted">
                      {entry.domain}
                    </span>
                  </div>
                  <h2 className="mt-1.5 text-[14.5px] font-semibold text-inv">{entry.title}</h2>
                  <p className="mt-1 text-[12.5px] leading-relaxed text-inv-muted">
                    {entry.studyCase}
                  </p>
                  {entry.mainCommands.length > 0 ? (
                    <pre className="mt-2.5 overflow-x-auto rounded-md border border-ink-line bg-ink p-2.5 font-mono text-[11.5px] text-inv">
                      <code>{entry.mainCommands[0]}</code>
                    </pre>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}

          {tab === 'changelog' ? (
            changelog ? (
              <pre
                data-testid="preview-changelog-content"
                className="overflow-x-auto whitespace-pre-wrap rounded-lg border border-ink-line bg-ink-2 p-4 font-mono text-[12px] leading-relaxed text-inv"
              >
                {changelog}
              </pre>
            ) : (
              <p className="rounded-lg border border-ink-line bg-ink-2 px-4 py-5 text-[13px] text-inv-muted">
                Changelog preview is loaded from `/api/changelog` when public read-only curriculum preview is enabled.
              </p>
            )
          ) : null}
        </div>

        <LegalFooter />
      </main>
    </div>
  );
}
