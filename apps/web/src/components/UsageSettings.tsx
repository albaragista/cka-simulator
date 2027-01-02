import { useCallback, useEffect, useState } from 'react';

import { cleanupClusters, getStudyProfile, getUsage, resetState, saveStudyProfile } from '../lib/api.ts';
import { RESET_DRIVE_SAFEGUARD_TEXT } from '../lib/driveSync.ts';
import { domainName } from '../lib/domains.ts';
import { formatKnowledgeUsageMetric } from '../lib/knowledgeTime.ts';
import { GoogleDriveSyncCard, type AuthNoticeBanner } from './GoogleDriveSyncCard.tsx';
import { Pagination } from './Pagination.tsx';
import { ViewModeToggle } from './ViewModeToggle.tsx';
import {
  RESET_SCOPE_ORDER,
  formatResetOutcome,
  nextResetStep,
  type ResetPhase,
} from '../lib/usage.ts';
import { formatDateTime, formatDurationMs, formatHours, statusTone, type StatusTone } from '../lib/workspaceLabels.ts';
import type { AuthSessionWire, DomainId, LearnerProfileWire, ResetScope, UsageSummary } from '../lib/types.ts';

interface UsageSettingsProps {
  /** Bump to force a re-fetch (e.g. after a graded attempt). */
  refreshToken?: number;
  /** Keep parent profile state synchronized when saved here. */
  onProfileSaved?: (profile: LearnerProfileWire) => void;
  /** Notify parent after a scoped reset so Dashboard/History/Paths refresh. */
  onAfterReset?: () => void;
  /** Notify parent after Drive sync mutates workspace data so Dashboard/History/Paths refresh. */
  onAfterDriveSync?: () => void;
  /** Google auth + Drive sync state owned by parent (`App.tsx`). */
  authSession?: AuthSessionWire | null;
  authLoading?: boolean;
  authSessionError?: string | null;
  authNotice?: AuthNoticeBanner | null;
  onDismissAuthNotice?: () => void;
  autoOpenDrivePreview?: boolean;
  onAutoOpenDrivePreviewConsumed?: () => void;
  onAuthSessionChange?: (next: AuthSessionWire) => void;
  onRefreshAuthSession?: () => Promise<AuthSessionWire | null>;
  /** Optional pre-seeded usage for SSR/unit tests without waiting on fetch. */
  initialUsage?: UsageSummary | null;
  /** Optional initial Drive preview modal open state for SSR/unit tests. */
  initialDrivePreviewOpen?: boolean;
}

const SCOPE_LABELS: Record<ResetScope, { title: string; description: string }> = {
  all: {
    title: 'All resources incl. plan',
    description: 'Clears plan, history, lab notes/timers, and every persisted session, destroying live clusters.',
  },
  plan: {
    title: 'Plan',
    description: 'Wipes the learner profile and study-path progress so a fresh path is chosen next time.',
  },
  history: {
    title: 'History',
    description: 'Deletes all graded attempt rows (exams and labs) and their per-question results.',
  },
  sessions: {
    title: 'Sessions',
    description: 'Removes practice/exam session rows, clears lab keys, and destroys any live clusters (best-effort).',
  },
};

/**
 * SPEC 3 (Task 9) — Usage & Settings.
 *
 * Three zones:
 *   1. Session list — current + previous sessions with domain/exam, status, duration.
 *   2. Activity history — totals + per-day activity buckets.
 *   3. Plan & workspace controls — domain self-scores + hours remaining (preloaded
 *      from `/api/study/profile`), plus a scope-checked destructive reset with an
 *      explicit confirmation gate for `all` / `sessions` and warning reporting.
 */
export function UsageSettings({
  refreshToken = 0,
  onProfileSaved,
  onAfterReset,
  onAfterDriveSync,
  authSession,
  authLoading,
  authSessionError,
  authNotice,
  onDismissAuthNotice,
  autoOpenDrivePreview,
  onAutoOpenDrivePreviewConsumed,
  onAuthSessionChange,
  onRefreshAuthSession,
  initialUsage = null,
  initialDrivePreviewOpen = false,
}: UsageSettingsProps) {
  const [usage, setUsage] = useState<UsageSummary | null>(initialUsage);
  const [profile, setProfile] = useState<Partial<Record<DomainId, number>>>({});
  const [hours, setHours] = useState<number | ''>('');
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileMessage, setProfileMessage] = useState<string | null>(null);

  const [scopes, setScopes] = useState<Set<ResetScope>>(new Set());
  const [resetPhase, setResetPhase] = useState<ResetPhase>('idle');
  const [resetting, setResetting] = useState(false);
  const [resetResult, setResetResult] = useState<string | null>(null);
  const [cleaningClusters, setCleaningClusters] = useState(false);
  const [cleanupResult, setCleanupResult] = useState<string | null>(null);
  const [resetWarnings, setResetWarnings] = useState<string[]>([]);
  const [sessionPage, setSessionPage] = useState(1);

  const [error, setError] = useState<string | null>(null);

  const applyLoadedProfile = useCallback((loaded: LearnerProfileWire) => {
    setProfile(loaded.domainScores ?? {});
    setHours(loaded.hoursRemaining !== undefined ? loaded.hoursRemaining : '');
  }, []);

  useEffect(() => {
    // Wait for auth bootstrap and avoid protected learner calls for anonymous
    // sessions. The undefined checks preserve the component's standalone test
    // seam, where no auth props are supplied.
    if (authLoading || (authSession !== undefined && !authSession?.authenticated)) return;
    let active = true;
    Promise.all([getUsage(), getStudyProfile()])
      .then(([nextUsage, profRes]) => {
        if (!active) return;
        setUsage(nextUsage);
        applyLoadedProfile(profRes.profile);
      })
      .catch((cause: unknown) => {
        if (active) setError((cause as Error).message);
      });
    return () => {
      active = false;
    };
  }, [refreshToken, applyLoadedProfile, authLoading, authSession]);

  const reload = useCallback(() => {
    if (authLoading || (authSession !== undefined && !authSession?.authenticated)) return;
    Promise.all([getUsage(), getStudyProfile()])
      .then(([nextUsage, profRes]) => {
        setUsage(nextUsage);
        applyLoadedProfile(profRes.profile);
      })
      .catch(() => undefined);
  }, [applyLoadedProfile, authLoading, authSession]);

  const executeReset = async (targetScopes: ResetScope[]) => {
    setResetting(true);
    setResetResult(null);
    setResetWarnings([]);
    try {
      const res = await resetState(targetScopes);
      const outcome = formatResetOutcome(res);
      setResetResult(outcome.summary);
      setResetWarnings(outcome.warnings);
      setScopes(new Set());
      setResetPhase('idle');
      reload();
      onAfterReset?.();
    } catch (cause: unknown) {
      setResetResult((cause as Error).message);
    } finally {
      setResetting(false);
    }
  };

  const handleDriveDataSynced = useCallback(() => {
    reload();
    if (onAfterDriveSync) {
      onAfterDriveSync();
    } else {
      onAfterReset?.();
    }
  }, [reload, onAfterDriveSync, onAfterReset]);

  const pageSize = 10;
  const totalSessionPages = usage ? Math.max(1, Math.ceil(usage.sessions.length / pageSize)) : 1;
  const safeSessionPage = Math.min(sessionPage, totalSessionPages);
  const pagedSessions = usage
    ? usage.sessions.slice((safeSessionPage - 1) * pageSize, safeSessionPage * pageSize)
    : [];

  return (
    <div className="space-y-4">
      {/* 1. Compact Activity KPI Strip (or usage loading/error placeholder in the same slot) */}
      {usage ? (
        <section aria-label="Activity summary" className="space-y-2.5">
          {(() => {
            const knowledgeMetric = formatKnowledgeUsageMetric(
              usage.totals.knowledgeHours,
              usage.totals.knowledgeMinutes,
            );
            return (
              <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                <Metric label="Total sessions" value={String(usage.totals.sessions)} />
                <Metric label="Active time" value={formatDurationMs(usage.totals.activeMinutes * 60_000)} />
                <Metric label="Exam hours" value={formatHours(usage.totals.examHours)} />
                <Metric label="Practice hours" value={formatHours(usage.totals.practiceHours)} />
                <Metric
                  label="Knowledge hours"
                  value={knowledgeMetric.primary}
                  hint={knowledgeMetric.detail}
                  testId="usage-knowledge-hours"
                />
              </dl>
            );
          })()}
          {usage.activities.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5 rounded-card border border-ink-line bg-ink-2 px-3.5 py-2 font-mono text-[11px] text-inv-muted">
              <span className="mr-1 text-[10px] font-semibold uppercase tracking-[0.12em] text-ink-soft">
                Recent days:
              </span>
              {usage.activities.slice(0, 6).map((a) => (
                <span key={a.date} className="rounded border border-ink-line bg-ink px-2 py-0.5 tabular-nums">
                  {a.date} · {a.minutes}m ({a.total})
                </span>
              ))}
            </div>
          ) : null}
        </section>
      ) : error ? (
        <p className="rounded-lg border border-critical/40 bg-critical/12 px-4 py-3 text-[13px] text-critical">
          {error}
        </p>
      ) : (
        <p className="font-mono text-[12.5px] text-inv-muted">Loading usage…</p>
      )}

      {/* 2. Google Account & Drive Progress Sync (stays mounted in a stable tree slot while usage loads) */}
      <GoogleDriveSyncCard
        key="google-drive-sync"
        session={authSession}
        loading={authLoading}
        sessionError={authSessionError}
        authNotice={authNotice}
        onDismissAuthNotice={onDismissAuthNotice}
        autoOpenPreview={autoOpenDrivePreview}
        onAutoOpenPreviewConsumed={onAutoOpenDrivePreviewConsumed}
        onSessionChange={onAuthSessionChange}
        onRefreshSession={onRefreshAuthSession}
        onDataSynced={handleDriveDataSynced}
        initialPreviewOpen={initialDrivePreviewOpen}
      />

      {/* 2b. Display & View Mode Override */}
      <section
        aria-label="Display and view mode"
        className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-ink-line bg-ink-2 p-4"
      >
        <div className="min-w-0">
          <h2 className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
            Display &amp; View Mode
          </h2>
          <p className="mt-1 text-[12px] text-inv-muted">
            Auto detects mobile browsers and Telegram WebViews. Override to Mobile or Desktop anytime.
          </p>
        </div>
        <div className="shrink-0">
          <ViewModeToggle compact />
        </div>
      </section>

      {/* 3. Plan Profile & Reset Controls + 4. Paginated Sessions List */}
      {usage ? (
        <>
          <div className="grid gap-4 lg:grid-cols-2 lg:items-start">
        {/* 2a. Plan config (EXAM_STRATEGY self-assessment) */}
        <section className="rounded-card border border-ink-line bg-ink-2 p-4">
          <h2 className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
            Exercise plan &amp; profile
          </h2>
          <p className="mt-1 text-[12px] text-inv-muted">
            Self-score each domain 0–10 (higher = more confident). Drives study-path selection.
          </p>
          <ul className="mt-3 space-y-2">
            {(Object.keys(DOMAIN_IDS) as DomainId[]).map((id) => (
              <li key={id} className="flex items-center gap-3">
                <label htmlFor={`settings-score-${id}`} className="min-w-0 flex-1 truncate text-[12.5px] text-inv">
                  {domainName(id)}
                </label>
                <input
                  id={`settings-score-${id}`}
                  type="number"
                  min={0}
                  max={10}
                  value={profile[id] ?? ''}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setProfile((prev) => {
                      const next = { ...prev };
                      if (raw === '') delete next[id];
                      else next[id] = Math.max(0, Math.min(10, Number(raw)));
                      return next;
                    });
                  }}
                  placeholder="—"
                  className="h-8 w-16 rounded-md border border-ink-line bg-ink px-2 font-mono text-base sm:text-[12.5px] tabular-nums text-inv focus-visible:border-green focus-visible:outline-2 focus-visible:outline-green"
                />
              </li>
            ))}
          </ul>
          <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-ink-line pt-3">
            <label htmlFor="settings-hours-remaining" className="text-[12.5px] text-inv">
              Hours remaining
            </label>
            <input
              id="settings-hours-remaining"
              type="number"
              min={0}
              value={hours}
              onChange={(e) => setHours(e.target.value === '' ? '' : Math.max(0, Number(e.target.value)))}
              placeholder="—"
              className="h-8 w-20 rounded-md border border-ink-line bg-ink px-2 font-mono text-base sm:text-[12.5px] tabular-nums text-inv focus-visible:border-green focus-visible:outline-2 focus-visible:outline-green"
            />
            <button
              type="button"
              onClick={async () => {
                setSavingProfile(true);
                setProfileMessage(null);
                try {
                  const payload: LearnerProfileWire = {
                    domainScores: profile,
                    ...(hours !== '' ? { hoursRemaining: hours } : {}),
                  };
                  const saved = await saveStudyProfile(payload);
                  applyLoadedProfile(saved.profile);
                  onProfileSaved?.(saved.profile);
                  setProfileMessage('Saved.');
                } catch (cause: unknown) {
                  setProfileMessage((cause as Error).message);
                } finally {
                  setSavingProfile(false);
                }
              }}
              disabled={savingProfile}
              className="ml-auto h-8 rounded-md bg-green px-3.5 text-[12.5px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
            >
              {savingProfile ? 'Saving…' : 'Save plan'}
            </button>
          </div>
          {profileMessage ? (
            <p role="status" aria-live="polite" className="mt-2 font-mono text-[11.5px] text-green">
              {profileMessage}
            </p>
          ) : null}
        </section>

        {/* 2b. Scoped Reset */}
        <section className="rounded-card border border-critical/30 bg-critical/8 p-4">
          <h2 className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-critical">
            Reset workspace
          </h2>
          <p className="mt-1 text-[12px] text-inv-muted">
            Scope hierarchy: all resources incl. plan &gt; plan &gt; history &gt; sessions.
          </p>
          <p
            data-testid="reset-drive-safeguard"
            className="mt-2 rounded-md border border-ink-line bg-ink px-3 py-2 text-[12px] text-inv"
          >
            {RESET_DRIVE_SAFEGUARD_TEXT}
          </p>
          <ul className="mt-3 space-y-2">
            {RESET_SCOPE_ORDER.map((scope) => (
              <li key={scope}>
                <label className="flex cursor-pointer items-start gap-2.5">
                  <input
                    type="checkbox"
                    checked={scopes.has(scope)}
                    onChange={(e) => {
                      setResetPhase('idle');
                      setScopes((prev) => {
                        const next = new Set(prev);
                        if (e.target.checked) next.add(scope);
                        else next.delete(scope);
                        return next;
                      });
                    }}
                    data-testid={`reset-scope-${scope}`}
                    className="mt-0.5 h-4 w-4 accent-green"
                  />
                  <span className="min-w-0">
                    <span className="block text-[12.5px] font-medium text-inv">{SCOPE_LABELS[scope].title}</span>
                    <span className="block text-[11px] text-inv-muted">{SCOPE_LABELS[scope].description}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>

        {resetPhase === 'confirming' ? (
          <div
            role="alert"
            data-testid="reset-confirm-banner"
            className="mt-4 rounded-md border border-critical/40 bg-critical/15 px-3.5 py-3 text-[12.5px] text-inv"
          >
            <p className="font-medium text-critical">
              Confirm destructive reset ({scopes.has('all') ? 'all resources incl. plan' : [...scopes].join(', ')})?
            </p>
            <p className="mt-0.5 text-[11.5px] text-inv-muted">
              Paused and live session clusters will be torn down (best-effort) and cannot be recovered. {RESET_DRIVE_SAFEGUARD_TEXT}
            </p>
            <div className="mt-2.5 flex items-center gap-2">
              <button
                type="button"
                disabled={resetting}
                data-testid="reset-confirm-button"
                onClick={() => {
                  const step = nextResetStep(resetPhase, 'confirm', scopes);
                  if (step.execute) void executeReset(step.scopes);
                }}
                className="h-8 rounded-md bg-critical px-3.5 text-[12.5px] font-semibold text-white transition-colors hover:bg-critical/90 disabled:opacity-45"
              >
                {resetting ? 'Resetting…' : 'Confirm reset'}
              </button>
              <button
                type="button"
                disabled={resetting}
                data-testid="reset-cancel-button"
                onClick={() => setResetPhase(nextResetStep(resetPhase, 'cancel', scopes).phase)}
                className="h-8 rounded-md border border-ink-3 px-3 text-[12.5px] text-inv-muted transition-colors hover:bg-white/5 hover:text-inv"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <button
              type="button"
              data-testid="reset-submit-button"
              onClick={() => {
                const step = nextResetStep(resetPhase, 'press', scopes);
                setResetPhase(step.phase);
                if (step.execute) {
                  void executeReset(step.scopes);
                }
              }}
              disabled={resetting || scopes.size === 0}
              className="h-9 rounded-md bg-critical px-4 text-[13px] font-semibold text-white transition-colors hover:bg-critical/90 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {resetting ? 'Resetting…' : 'Reset selected'}
            </button>
            {resetResult ? <span className="text-[12px] text-inv-muted" data-testid="reset-result">{resetResult}</span> : null}
          </div>
        )}

        {resetPhase === 'confirming' && resetResult ? (
          <p className="mt-2 text-[12px] text-inv-muted" data-testid="reset-result">{resetResult}</p>
        ) : null}

        {resetWarnings.length > 0 ? (
          <ul
            role="status"
            data-testid="reset-warnings"
            className="mt-3 space-y-1 rounded border border-caution/40 bg-caution/10 px-3 py-2 text-[12px] text-caution"
          >
            {resetWarnings.map((warning, i) => (
              <li key={i}>Warning: {warning}</li>
            ))}
          </ul>
        ) : null}

        <div className="mt-5 flex flex-wrap items-center gap-3 border-t border-ink-line pt-4">
          <button
            type="button"
            disabled={cleaningClusters}
            onClick={async () => {
              setCleaningClusters(true);
              setCleanupResult(null);
              try {
                const res = await cleanupClusters();
                setCleanupResult(
                  res.removed.length > 0
                    ? `Removed ${res.removed.length} orphaned cluster(s): ${res.removed.join(', ')}`
                    : 'No orphaned cka-* clusters found.',
                );
              } catch (err) {
                setCleanupResult(err instanceof Error ? err.message : 'Cluster cleanup failed');
              } finally {
                setCleaningClusters(false);
              }
            }}
            data-testid="cleanup-clusters-button"
            className="h-9 rounded-md border border-ink-line bg-ink-3 px-4 text-[13px] font-medium text-inv transition-colors hover:bg-ink-4 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {cleaningClusters ? 'Cleaning…' : 'Cleanup orphaned clusters'}
          </button>
          {cleanupResult ? <span className="text-[12px] text-inv-muted">{cleanupResult}</span> : null}
        </div>
      </section>
      </div>

      {/* 3. Paginated Sessions List */}
      <section className="rounded-card border border-ink-line bg-ink-2 p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h2 className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
              Sessions
            </h2>
            <p className="mt-0.5 text-[11.5px] text-inv-muted">
              Every practice and exam session, newest activity first.
            </p>
          </div>
          <span className="font-mono text-[11px] tabular-nums text-inv-muted">
            {usage.sessions.length} total
          </span>
        </div>
        {usage.sessions.length === 0 ? (
          <p className="mt-3 text-[13px] text-inv-muted">No sessions yet.</p>
        ) : (
          <>
            <ul className="mt-3 divide-y divide-ink-line">
              {pagedSessions.map((s) => (
                <li key={s.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2 text-[12.5px]">
                  <span className="font-mono font-medium text-inv">
                    {s.kind === 'exam' ? 'Exam' : `Lab ${s.exerciseNumber ?? '?'}`}
                  </span>
                  <span className="text-inv-muted">
                    {s.kind === 'exam' ? 'exam' : s.domain ? domainName(s.domain as DomainId) : '—'}
                  </span>
                  <span className={`rounded border border-ink-line bg-ink px-1.5 py-0.5 font-mono text-[10.5px] ${statusToneText(statusTone(s.status))}`}>
                    {s.status}
                  </span>
                  <span className="font-mono tabular-nums text-inv-muted">{formatDurationMs(s.durationMs)}</span>
                  <span className="ml-auto font-mono text-[11px] tabular-nums text-inv-muted">{formatDateTime(s.updatedAt)}</span>
                </li>
              ))}
            </ul>
            <Pagination
              page={safeSessionPage}
              totalItems={usage.sessions.length}
              pageSize={pageSize}
              onPageChange={setSessionPage}
            />
          </>
        )}
      </section>
        </>
      ) : null}
    </div>
  );
}

const DOMAIN_IDS: Record<DomainId, true> = {
  storage: true,
  troubleshooting: true,
  'workloads-scheduling': true,
  'cluster-architecture': true,
  'services-networking': true,
};

function statusToneText(tone: StatusTone): string {
  switch (tone) {
    case 'live':
      return 'text-green';
    case 'paused':
      return 'text-caution';
    case 'done':
      return 'text-inv';
    default:
      return 'text-inv-muted';
  }
}

function Metric({
  label,
  value,
  hint,
  testId,
}: {
  label: string;
  value: string;
  hint?: string;
  testId?: string;
}) {
  return (
    <div data-testid={testId}>
      <dt className="text-[10.5px] font-medium uppercase tracking-[0.14em] text-inv-muted">{label}</dt>
      <dd className="mt-1 font-mono text-[20px] font-light text-inv">
        {value}
        {hint ? <span className="ml-1.5 text-[12px] text-inv-muted">{hint}</span> : null}
      </dd>
    </div>
  );
}
