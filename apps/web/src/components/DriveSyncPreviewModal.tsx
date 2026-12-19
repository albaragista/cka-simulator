import { useEffect, useRef, useState } from 'react';

import {
  DRIVE_STRATEGY_META,
  type DriveSyncErrorAction,
} from '../lib/driveSync.ts';
import type {
  DriveLocalSummaryWire,
  DrivePreviewWire,
  DriveRemoteSummaryWire,
  DriveSyncStrategy,
} from '../lib/types.ts';
import { formatDateTime } from '../lib/workspaceLabels.ts';

export interface DriveSyncPreviewModalProps {
  open: boolean;
  loading: boolean;
  preview: DrivePreviewWire | null;
  previewError: DriveSyncErrorAction | null;
  submitting: boolean;
  submitError: DriveSyncErrorAction | null;
  onConfirm: (strategy: DriveSyncStrategy) => void;
  onRetryPreview: () => void;
  onReconnectDrive: () => void;
  onClose: () => void;
}

const CONFLICT_STRATEGIES: DriveSyncStrategy[] = ['merge', 'upload_local', 'restore_drive'];

function formatOptionalTimestamp(iso: string | null | undefined): string {
  if (!iso) return 'Not yet recorded';
  return formatDateTime(iso);
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const selector = [
    'button:not([disabled])',
    'input:not([disabled])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    'a[href]',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');
  return Array.from(container.querySelectorAll<HTMLElement>(selector));
}

export function DriveSyncPreviewModal({
  open,
  loading,
  preview,
  previewError,
  submitting,
  submitError,
  onConfirm,
  onRetryPreview,
  onReconnectDrive,
  onClose,
}: DriveSyncPreviewModalProps) {
  const [selectedStrategy, setSelectedStrategy] = useState<DriveSyncStrategy>(
    preview?.recommendedStrategy ?? 'merge',
  );
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (preview) {
      setSelectedStrategy(preview.recommendedStrategy);
    }
  }, [preview]);

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const dialogEl = dialogRef.current;
    if (dialogEl) {
      const focusables = getFocusableElements(dialogEl);
      if (focusables.length > 0) {
        focusables[0]!.focus();
      } else {
        dialogEl.focus();
      }
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (!submitting) {
          event.preventDefault();
          onClose();
        }
        return;
      }
      if (event.key === 'Tab' && dialogRef.current) {
        const focusables = getFocusableElements(dialogRef.current);
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (event.shiftKey) {
          if (document.activeElement === first || document.activeElement === dialogRef.current) {
            event.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      previousFocusRef.current?.focus();
    };
  }, [open, submitting, onClose]);

  if (!open) return null;

  const effectiveStrategy: DriveSyncStrategy = preview
    ? preview.conflict
      ? selectedStrategy
      : preview.recommendedStrategy
    : selectedStrategy;

  const singleDirectionLabel =
    effectiveStrategy === 'restore_drive'
      ? 'Restore from Google Drive'
      : preview && !preview.hasLocalData && !preview.hasRemoteData
        ? 'Enable Google Drive Sync'
        : 'Upload Local Progress to Google Drive';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 px-4 py-6 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="drive-preview-modal-title"
        aria-describedby="drive-preview-modal-desc"
        tabIndex={-1}
        data-testid="drive-sync-preview-modal"
        className="max-h-[90dvh] w-full max-w-2xl overflow-y-auto rounded-xl border border-ink-line bg-ink-2 shadow-lift focus:outline-none"
      >
        <div className="flex items-start justify-between gap-4 border-b border-ink-line px-5 py-4">
          <div className="min-w-0">
            <p className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
              Google Drive Sync Setup
            </p>
            <h2
              id="drive-preview-modal-title"
              className="mt-1 text-[18px] font-semibold leading-snug text-inv"
            >
              {preview?.conflict
                ? 'Choose how to sync local and Drive progress'
                : 'Review initial Google Drive sync'}
            </h2>
            <p id="drive-preview-modal-desc" className="mt-1 text-[12.5px] text-inv-muted">
              {preview?.conflict
                ? 'Progress exists both on this device and in your Google Drive app backup. Pick a merge or overwrite option before enabling sync.'
                : 'Confirm the initial sync direction for your workspace attempts, completed labs, study profile, read articles, and theme.'}
            </p>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="Close Google Drive sync setup"
            data-testid="drive-preview-close-button"
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-md border border-ink-line bg-ink-2 px-3 py-2 text-[12.5px] font-medium text-inv-muted transition-colors hover:bg-surface-hover hover:text-inv focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
          >
            Close
          </button>
        </div>

        <div className="space-y-4 px-5 py-5">
          {loading ? (
            <div role="status" aria-live="polite" className="rounded-lg border border-ink-line bg-ink px-4 py-6 text-center">
              <p className="font-mono text-[12.5px] text-inv">Checking local workspace and Google Drive backup…</p>
              <p className="mt-1 text-[12px] text-inv-muted">
                Comparing attempts, completed exercises, and read articles.
              </p>
            </div>
          ) : previewError ? (
            <div className="space-y-3">
              <div
                role="alert"
                data-testid="drive-preview-error"
                className="rounded-lg border border-critical/40 bg-critical/12 px-4 py-3 text-[12.5px] text-critical"
              >
                <p className="font-medium">{previewError.message}</p>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {previewError.canRetry ? (
                    <button
                      type="button"
                      disabled={submitting}
                      data-testid="drive-preview-retry-button"
                      onClick={onRetryPreview}
                      className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md bg-red-700 px-3.5 py-2 text-[12.5px] font-semibold text-white transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      Retry preview
                    </button>
                  ) : null}
                  {previewError.canOverwriteRemote ? (
                    <button
                      type="button"
                      disabled={submitting}
                      aria-busy={submitting}
                      data-testid="drive-preview-upload-local-fallback"
                      onClick={() => onConfirm('upload_local')}
                      className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md bg-green px-3.5 py-2 text-[12.5px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      {submitting
                        ? 'Uploading local progress…'
                        : 'Upload local progress (overwrite corrupt backup)'}
                    </button>
                  ) : null}
                  {previewError.needsReconnect ? (
                    <button
                      type="button"
                      disabled={submitting}
                      data-testid="drive-preview-reconnect-button"
                      onClick={onReconnectDrive}
                      className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md bg-green px-3.5 py-2 text-[12.5px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      Reconnect Google Drive
                    </button>
                  ) : null}
                </div>
              </div>
              {submitError ? (
                <div
                  role="alert"
                  data-testid="drive-init-error"
                  className="rounded-lg border border-critical/40 bg-critical/12 px-3.5 py-2.5 text-[12.5px] text-critical"
                >
                  <p className="font-medium">{submitError.message}</p>
                  {submitError.needsReconnect ? (
                    <button
                      type="button"
                      onClick={onReconnectDrive}
                      className="mt-2 inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md bg-green px-3.5 py-2 text-[12.5px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-green"
                    >
                      Reconnect Google Drive
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : preview ? (
            <>
              {preview.conflict && preview.remoteSummary ? (
                <>
                  <div
                    data-testid="drive-conflict-comparison"
                    className="grid gap-3 sm:grid-cols-2"
                  >
                    <SummaryCard
                      title="This device (Local)"
                      testId="drive-local-summary"
                      attempts={preview.localSummary.attempts}
                      completedExercises={preview.localSummary.completedExercises}
                      knowledgeRead={preview.localSummary.knowledgeRead}
                      hasProfile={preview.localSummary.hasProfile}
                      timestampLabel="Last updated"
                      timestamp={formatOptionalTimestamp(preview.localSummary.lastUpdatedAt)}
                    />
                    <SummaryCard
                      title="Google Drive backup (Remote)"
                      testId="drive-remote-summary"
                      attempts={preview.remoteSummary.attempts}
                      completedExercises={preview.remoteSummary.completedExercises}
                      knowledgeRead={preview.remoteSummary.knowledgeRead}
                      hasProfile={preview.remoteSummary.hasProfile}
                      timestampLabel="Last backed up"
                      timestamp={formatOptionalTimestamp(preview.remoteSummary.exportedAt)}
                    />
                  </div>

                  <fieldset className="space-y-2.5" disabled={submitting}>
                    <legend className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-inv-muted">
                      Sync strategy
                    </legend>
                    <div role="radiogroup" aria-label="Choose initial sync strategy" className="space-y-2">
                      {CONFLICT_STRATEGIES.map((strategy) => {
                        const meta = DRIVE_STRATEGY_META[strategy];
                        const checked = selectedStrategy === strategy;
                        return (
                          <label
                            key={strategy}
                            data-testid={`drive-strategy-option-${strategy}`}
                            className={`flex min-h-[44px] cursor-pointer items-start gap-3 rounded-lg border px-3.5 py-3 transition-colors ${
                              checked
                                ? 'border-green bg-green/10'
                                : 'border-ink-line bg-ink hover:border-inv-muted'
                            }`}
                          >
                            <input
                              type="radio"
                              name="drive-sync-strategy"
                              value={strategy}
                              checked={checked}
                              onChange={() => setSelectedStrategy(strategy)}
                              data-testid={`drive-strategy-radio-${strategy}`}
                              className="mt-0.5 h-4 w-4 accent-green"
                            />
                            <span className="min-w-0 flex-1">
                              <span className="flex flex-wrap items-center gap-2">
                                <span className="text-[13px] font-semibold text-inv">{meta.title}</span>
                                {strategy === preview.recommendedStrategy ? (
                                  <span className="rounded bg-green/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wide text-green">
                                    Recommended
                                  </span>
                                ) : null}
                              </span>
                              <span className="mt-0.5 block text-[12px] text-inv-muted">
                                {meta.description}
                              </span>
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </fieldset>
                </>
              ) : (
                <SingleDirectionPreview
                  preview={preview}
                  localSummary={preview.localSummary}
                  remoteSummary={preview.remoteSummary}
                />
              )}

              {submitError ? (
                <div
                  role="alert"
                  data-testid="drive-init-error"
                  className="rounded-lg border border-critical/40 bg-critical/12 px-3.5 py-2.5 text-[12.5px] text-critical"
                >
                  <p className="font-medium">{submitError.message}</p>
                  {submitError.needsReconnect ? (
                    <button
                      type="button"
                      onClick={onReconnectDrive}
                      className="mt-2 inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md bg-green px-3.5 py-2 text-[12.5px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-green"
                    >
                      Reconnect Google Drive
                    </button>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-ink-line px-5 py-4">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            data-testid="drive-preview-cancel-button"
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-ink-line bg-ink-2 px-4 py-2 text-[12.5px] font-medium text-inv-muted transition-colors hover:bg-surface-hover hover:text-inv focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
          >
            Cancel
          </button>
          {preview && !loading && !previewError ? (
            <button
              type="button"
              disabled={submitting}
              onClick={() => onConfirm(effectiveStrategy)}
              data-testid="drive-preview-confirm-button"
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md bg-green px-4 py-2 text-[12.5px] font-semibold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-green disabled:cursor-not-allowed disabled:opacity-45"
            >
              {submitting
                ? 'Syncing…'
                : preview.conflict
                  ? DRIVE_STRATEGY_META[effectiveStrategy].ctaLabel
                  : singleDirectionLabel}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function SingleDirectionPreview({
  preview,
  localSummary,
  remoteSummary,
}: {
  preview: DrivePreviewWire;
  localSummary: DriveLocalSummaryWire;
  remoteSummary: DriveRemoteSummaryWire | null;
}) {
  if (preview.recommendedStrategy === 'restore_drive' && remoteSummary) {
    return (
      <div className="space-y-3" data-testid="drive-single-restore-preview">
        <p className="text-[13px] text-inv">
          A Google Drive backup was found while this device has no local progress yet. Enabling sync will restore your backup to this workspace.
        </p>
        <SummaryCard
          title="Google Drive backup (Will be restored)"
          testId="drive-remote-summary"
          attempts={remoteSummary.attempts}
          completedExercises={remoteSummary.completedExercises}
          knowledgeRead={remoteSummary.knowledgeRead}
          hasProfile={remoteSummary.hasProfile}
          timestampLabel="Last backed up"
          timestamp={formatOptionalTimestamp(remoteSummary.exportedAt)}
        />
      </div>
    );
  }

  if (preview.hasLocalData) {
    return (
      <div className="space-y-3" data-testid="drive-single-upload-preview">
        <p className="text-[13px] text-inv">
          No existing Google Drive backup was found. Enabling sync will upload your current local workspace progress to your private Drive appData folder.
        </p>
        <SummaryCard
          title="This device (Will be uploaded)"
          testId="drive-local-summary"
          attempts={localSummary.attempts}
          completedExercises={localSummary.completedExercises}
          knowledgeRead={localSummary.knowledgeRead}
          hasProfile={localSummary.hasProfile}
          timestampLabel="Last updated"
          timestamp={formatOptionalTimestamp(localSummary.lastUpdatedAt)}
        />
      </div>
    );
  }

  return (
    <div
      data-testid="drive-single-empty-preview"
      className="rounded-lg border border-ink-line bg-ink px-4 py-3 text-[13px] text-inv-muted"
    >
      Neither this device nor Google Drive has saved progress yet. Enabling sync will initialize an empty Drive backup file and keep future progress synced automatically.
    </div>
  );
}

function SummaryCard({
  title,
  testId,
  attempts,
  completedExercises,
  knowledgeRead,
  hasProfile,
  timestampLabel,
  timestamp,
}: {
  title: string;
  testId: string;
  attempts: number;
  completedExercises: number;
  knowledgeRead: number;
  hasProfile: boolean;
  timestampLabel: string;
  timestamp: string;
}) {
  return (
    <div
      data-testid={testId}
      className="rounded-lg border border-ink-line bg-ink p-3.5"
    >
      <h3 className="font-mono text-[11px] font-semibold uppercase tracking-[0.12em] text-inv-muted">
        {title}
      </h3>
      <dl className="mt-2.5 space-y-1.5 text-[12.5px]">
        <div className="flex items-center justify-between gap-2">
          <dt className="text-inv-muted">Graded attempts</dt>
          <dd className="font-mono font-medium tabular-nums text-inv">{attempts}</dd>
        </div>
        <div className="flex items-center justify-between gap-2">
          <dt className="text-inv-muted">Completed exercises</dt>
          <dd className="font-mono font-medium tabular-nums text-inv">{completedExercises}</dd>
        </div>
        <div className="flex items-center justify-between gap-2">
          <dt className="text-inv-muted">Knowledge articles</dt>
          <dd className="font-mono font-medium tabular-nums text-inv">{knowledgeRead}</dd>
        </div>
        <div className="flex items-center justify-between gap-2">
          <dt className="text-inv-muted">Study profile</dt>
          <dd className="font-mono text-inv">{hasProfile ? 'Saved' : 'None'}</dd>
        </div>
        <div className="flex items-center justify-between gap-2 border-t border-ink-line pt-1.5">
          <dt className="text-inv-muted">{timestampLabel}</dt>
          <dd className="font-mono text-[11.5px] tabular-nums text-inv-muted">{timestamp}</dd>
        </div>
      </dl>
    </div>
  );
}
