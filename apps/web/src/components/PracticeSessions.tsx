import { Fragment, useEffect, useMemo, useState } from 'react';

import {
  attachCluster,
  cleanupClusters,
  createBlankCluster,
  deleteCluster,
  destroySession,
  getSession,
  listAdminClusters,
  listSessions,
  pauseAllSessions,
  resumeSession,
  startCluster,
  stopCluster,
  type AdminClusterItem,
} from '../lib/api.ts';
import {
  activePracticeSessions,
  filterPracticeSessions,
} from '../lib/practiceSession.ts';
import {
  SESSION_STATUS_LABEL,
  canDestroy,
  canResume,
  formatDateTime,
  statusTone,
  type StatusTone,
} from '../lib/workspaceLabels.ts';
import type { ExerciseSummary, ResourceRetentionWire, SessionSummaryWire, SessionView } from '../lib/types.ts';
import { retentionMessage } from '../lib/resourceRetention.ts';
import { PAGE_SIZE, Pagination, paginateSlice } from './Pagination.tsx';

interface PracticeSessionsProps {
  /** Called when a paused session is resumed so the app opens that SessionView directly. */
  onResumed?: (session: SessionView) => void;
  /** Authored exercises so rows display lab titles and filter by title. */
  exercises?: ExerciseSummary[];
  /** External refresh signal (bump the counter to reload the list). */
  refreshToken?: number;
  /** Show the non-sensitive global capacity state only when this account has no visible rows. */
  resourceCapacityError?: boolean;
  onResourceCapacityRefresh?: () => void;
}

/**
 * SPEC 2: the list of current + paused practice control planes shown at the top
 * of the Practice page. Each live row can be resumed (re-attach to the same
 * cluster, no new control plane) or destroyed (tear down the cluster).
 *
 * Rows come from `GET /api/sessions?kind=exercise&status=running,paused`,
 * already ordered newest-activity-first (`updatedAt DESC`), and are filtered
 * with a case-insensitive A–Z text box that narrows without changing the
 * underlying newest-first order.
 */
export function PracticeSessions({
  onResumed,
  exercises = [],
  refreshToken = 0,
  resourceCapacityError = false,
  onResourceCapacityRefresh,
}: PracticeSessionsProps) {
  const [rows, setRows] = useState<SessionSummaryWire[]>([]);
  const [retentionById, setRetentionById] = useState<Record<string, ResourceRetentionWire>>({});
  const [clusters, setClusters] = useState<AdminClusterItem[]>([]);
  const [filter, setFilter] = useState('');
  const [sessionPage, setSessionPage] = useState(1);
  const [dockerPage, setDockerPage] = useState(1);
  const [busy, setBusy] = useState<{ id: string; action: 'resume' | 'destroy' } | null>(null);
  const [adminBusy, setAdminBusy] = useState<string | null>(null);
  const [clusterPrefix, setClusterPrefix] = useState('cka-*');
  const [clearModal, setClearModal] = useState<{ items: AdminClusterItem[]; selected: Set<string> } | null>(null);
  const [blankModal, setBlankModal] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    Promise.all([
      listSessions({ kind: 'exercise', status: ['running', 'paused'] }, { signal: controller.signal }),
      listAdminClusters(clusterPrefix).catch(() => ({ clusters: [] })),
    ])
      .then(([sRes, cRes]) => {
        if (active) {
          setRows(sRes.sessions);
          setClusters(cRes.clusters);
          void Promise.all(
            sRes.sessions.map(async (row) => {
              try {
                const view = await getSession(row.id, { signal: controller.signal });
                return [row.id, view.resourceRetention] as const;
              } catch {
                return [row.id, undefined] as const;
              }
            }),
          ).then((details) => {
            if (!active) return;
            const next: Record<string, ResourceRetentionWire> = {};
            for (const [id, retention] of details) if (retention) next[id] = retention;
            setRetentionById(next);
          });
        }
      })
      .catch((cause: unknown) => {
        if (active) setError((cause as Error).message);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [refreshToken, clusterPrefix]);

  const reload = async () => {
    try {
      const [sRes, cRes] = await Promise.all([
        listSessions({ kind: 'exercise', status: ['running', 'paused'] }),
        listAdminClusters(clusterPrefix).catch(() => ({ clusters: [] })),
      ]);
      setRows(sRes.sessions);
      setClusters(cRes.clusters);
      const details = await Promise.all(
        sRes.sessions.map(async (row) => {
          try {
            const view = await getSession(row.id);
            return [row.id, view.resourceRetention] as const;
          } catch {
            return [row.id, undefined] as const;
          }
        }),
      );
      const next: Record<string, ResourceRetentionWire> = {};
      for (const [id, retention] of details) if (retention) next[id] = retention;
      setRetentionById(next);
    } catch (cause: unknown) {
      setError((cause as Error).message);
    }
  };

  const labTitles = useMemo(() => {
    const map = new Map<number, string>();
    for (const ex of exercises) map.set(ex.number, ex.title);
    return map;
  }, [exercises]);

  const active = useMemo(() => activePracticeSessions(rows), [rows]);
  const visible = useMemo(
    () => filterPracticeSessions(active, filter, labTitles),
    [active, filter, labTitles],
  );
  const pagedSessions = useMemo(() => paginateSlice(visible, sessionPage, PAGE_SIZE), [visible, sessionPage]);
  const pagedClusters = useMemo(() => paginateSlice(clusters, dockerPage, PAGE_SIZE), [clusters, dockerPage]);

  const capacityBanner = resourceCapacityError && active.length === 0 ? (
    <div
      role="alert"
      data-testid="resource-capacity-banner"
      className="rounded-lg border border-time/50 bg-time/10 px-4 py-3 text-[13px] text-caution"
    >
      <p className="font-semibold">Learner resource capacity is currently full.</p>
      <p className="mt-1 leading-5">
        The global limit is 7 active learner container resources. This account currently has no visible sessions. Refresh the Session page and retry later.
      </p>
      <button
        type="button"
        onClick={() => {
          onResourceCapacityRefresh?.();
          void reload();
        }}
        className="mt-2 rounded border border-time/50 px-2.5 py-1 text-[12px] font-semibold text-caution hover:bg-time/15"
      >
        Refresh sessions
      </button>
    </div>
  ) : null;

  const act = async (id: string, action: 'resume' | 'destroy', status?: string) => {
    setBusy({ id, action });
    setError(null);
    try {
      if (action === 'resume') {
        const view = status === 'running' ? await getSession(id) : await resumeSession(id);
        onResumed?.(view);
      } else {
        await destroySession(id);
      }
      await reload();
    } catch (cause: unknown) {
      setError((cause as Error).message);
      await reload();
    } finally {
      setBusy(null);
    }
  };

  const handlePauseAll = async () => {
    setAdminBusy('pause-all');
    setError(null);
    setNotice(null);
    try {
      const res = await pauseAllSessions();
      setNotice(`Paused ${res.pausedIds.length} active session(s) and stopped their Docker containers.`);
      await reload();
    } catch (cause: unknown) {
      setError((cause as Error).message);
    } finally {
      setAdminBusy(null);
    }
  };

  const handleClearResources = async () => {
    setAdminBusy('cleanup');
    setError(null);
    setNotice(null);
    try {
      const res = await listAdminClusters(clusterPrefix);
      if (res.clusters.length === 0) {
        setNotice(`No clusters found matching "${clusterPrefix}".`);
      } else {
        setClearModal({
          items: res.clusters,
          selected: new Set(res.clusters.map((c) => c.name)),
        });
      }
    } catch (cause: unknown) {
      setError((cause as Error).message);
    } finally {
      setAdminBusy(null);
    }
  };

  const confirmClearResources = async () => {
    if (!clearModal) return;
    const names = [...clearModal.selected];
    if (names.length === 0) {
      setClearModal(null);
      return;
    }
    setAdminBusy('cleanup');
    setError(null);
    setNotice(null);
    try {
      const res = await cleanupClusters(clusterPrefix, names);
      const warn = res.warnings.length ? ` (${res.warnings.join('; ')})` : '';
      setNotice(`Removed ${res.removed.length} cluster(s) matching "${clusterPrefix}"${warn}.`);
      setClearModal(null);
      await reload();
    } catch (cause: unknown) {
      setError((cause as Error).message);
    } finally {
      setAdminBusy(null);
    }
  };

  const handleCreateBlank = async () => {
    const title = (blankModal ?? '').trim() || 'Blank Cluster';
    setAdminBusy('blank');
    setError(null);
    setNotice(null);
    try {
      const res = await createBlankCluster(title);
      setNotice(`Created "${res.title}" (${res.name}, context: ${res.context}).`);
      setBlankModal(null);
      await reload();
    } catch (cause: unknown) {
      setError((cause as Error).message);
    } finally {
      setAdminBusy(null);
    }
  };

  const resourceBar = (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-ink-line bg-ink-2/60 p-3">
      <button
        type="button"
        onClick={() => void handlePauseAll()}
        disabled={adminBusy !== null || active.every((s) => s.status === 'paused')}
        className="rounded border border-ink-line bg-ink px-2.5 py-1 text-[12px] font-medium text-inv hover:bg-white/5 disabled:opacity-45"
      >
        {adminBusy === 'pause-all' ? 'Stopping…' : 'Pause / Stop All'}
      </button>

      <div className="flex items-center gap-1.5">
        <input
          type="text"
          value={clusterPrefix}
          onChange={(e) => setClusterPrefix(e.target.value)}
          placeholder="cka-*"
          aria-label="Cluster filter prefix"
          className="h-7 w-28 rounded border border-ink-line bg-ink px-2 font-mono text-base sm:text-[11.5px] text-inv focus:border-green focus:outline-none"
        />
        <button
          type="button"
          onClick={() => void handleClearResources()}
          disabled={adminBusy !== null}
          className="rounded border border-critical/40 bg-critical/10 px-2.5 py-1 text-[12px] font-medium text-critical hover:bg-critical/20 disabled:opacity-45"
        >
          {adminBusy === 'cleanup' ? 'Clearing…' : 'Clear Resources'}
        </button>
      </div>

      <button
        type="button"
        onClick={() => void reload()}
        disabled={adminBusy !== null}
        className="rounded border border-ink-line bg-ink px-2.5 py-1 text-[12px] font-medium text-inv-muted hover:bg-white/5 hover:text-inv disabled:opacity-45"
      >
        ↻ Refresh
      </button>

      <button
        type="button"
        onClick={() => setBlankModal('Blank Cluster')}
        disabled={adminBusy !== null}
        className="ml-auto rounded border border-green/40 bg-green/10 px-2.5 py-1 text-[12px] font-medium text-green hover:bg-green/20 disabled:opacity-45"
      >
        {adminBusy === 'blank' ? 'Creating…' : '+ Create Blank Cluster'}
      </button>
    </div>
  );

  const clearModalEl = clearModal ? (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Confirm clear resources"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
    >
      <div className="w-full max-w-md rounded-lg border border-ink-line bg-ink-2 p-5 shadow-xl">
        <h3 className="text-sm font-semibold text-inv">Clear Docker / kind Resources</h3>
        <p className="mt-1 text-xs text-inv-muted">
          Select the clusters matching <span className="font-mono text-inv">{clusterPrefix}</span> to destroy. Any linked active or paused session will also be terminated.
        </p>
        <ul className="mt-3 max-h-60 divide-y divide-ink-line overflow-y-auto rounded border border-ink-line bg-ink">
          {clearModal.items.map((item) => {
            const checked = clearModal.selected.has(item.name);
            return (
              <li key={item.name} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                <label className="flex min-w-0 cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => {
                      const next = new Set(clearModal.selected);
                      if (next.has(item.name)) next.delete(item.name);
                      else next.add(item.name);
                      setClearModal({ ...clearModal, selected: next });
                    }}
                  />
                  <span className="truncate font-mono text-inv">{item.name}</span>
                </label>
                <span
                  className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
                    item.status === 'orphaned'
                      ? 'bg-slate-700/70 text-slate-300'
                      : item.status === 'paused'
                        ? 'bg-warn/15 text-warn'
                        : 'bg-green/15 text-green'
                  }`}
                >
                  {item.status}
                </span>
              </li>
            );
          })}
        </ul>
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={() => setClearModal(null)}
            disabled={adminBusy !== null}
            className="rounded border border-ink-line px-3 py-1.5 text-xs font-medium text-inv-muted hover:bg-white/5"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void confirmClearResources()}
            disabled={adminBusy !== null || clearModal.selected.size === 0}
            className="rounded border border-critical/50 bg-critical/15 px-3 py-1.5 text-xs font-semibold text-critical hover:bg-critical/25 disabled:opacity-45"
          >
            {adminBusy === 'cleanup' ? 'Destroying…' : `Destroy Selected (${clearModal.selected.size})`}
          </button>
        </div>
      </div>
    </div>
  ) : null;

  const blankModalEl = blankModal !== null ? (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Create blank cluster"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleCreateBlank();
        }}
        className="w-full max-w-sm rounded-lg border border-ink-line bg-ink-2 p-5 shadow-xl"
      >
        <h3 className="text-sm font-semibold text-inv">Create Blank Cluster</h3>
        <p className="mt-1 text-xs text-inv-muted">
          Blank resources are standalone and retained for 24 hours after pause or stop. The exact deletion deadline appears in Asia/Jakarta (GMT+7 / WIB). Maximum active learner container resources: 7.
        </p>
        <input
          type="text"
          value={blankModal}
          onChange={(e) => setBlankModal(e.target.value)}
          placeholder="e.g. CNI Sandbox"
          aria-label="Blank cluster name"
          autoFocus
          className="mt-3 h-9 w-full rounded border border-ink-line bg-ink px-3 text-base sm:text-xs text-inv focus:border-green focus:outline-none"
        />
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={() => setBlankModal(null)}
            disabled={adminBusy !== null}
            className="rounded border border-ink-line px-3 py-1.5 text-xs font-medium text-inv-muted hover:bg-white/5"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={adminBusy !== null}
            className="rounded border border-green/50 bg-green/15 px-3 py-1.5 text-xs font-semibold text-green hover:bg-green/25 disabled:opacity-45"
          >
            {adminBusy === 'blank' ? 'Creating…' : 'Create'}
          </button>
        </div>
      </form>
    </div>
  ) : null;

  const handleClusterAction = async (name: string, action: 'attach' | 'stop' | 'start' | 'delete') => {
    setAdminBusy(`${action}:${name}`);
    setError(null);
    setNotice(null);
    try {
      if (action === 'attach') {
        const view = await attachCluster(name);
        onResumed?.(view);
      } else if (action === 'stop') {
        await stopCluster(name);
        setNotice(`Stopped Docker container(s) for ${name}.`);
      } else if (action === 'start') {
        await startCluster(name);
        setNotice(`Started Docker container(s) for ${name}.`);
      } else {
        await deleteCluster(name);
        setNotice(`Deleted cluster ${name}.`);
      }
      await reload();
    } catch (cause: unknown) {
      setError((cause as Error).message);
    } finally {
      setAdminBusy(null);
    }
  };

  const dockerContainersEl = (
    <div className="space-y-2 pt-2">
      <div className="flex items-center justify-between">
        <h3 className="text-[12px] font-semibold uppercase tracking-[0.12em] text-inv-muted">
          Docker Containers ({clusterPrefix}) · {clusters.length}
        </h3>
      </div>
      {clusters.length === 0 ? (
        <p className="rounded-lg border border-ink-line bg-ink-2/40 px-4 py-2.5 text-[12.5px] text-inv-muted">
          No matching Docker/kind clusters running or stopped.
        </p>
      ) : (
        <>
        <div className="overflow-hidden rounded-lg border border-ink-line">
          <table className="w-full text-left text-[12.5px]">
            <thead className="bg-ink-2 text-[11px] uppercase tracking-[0.12em] text-inv-muted">
              <tr>
                <th className="px-4 py-2 font-medium">Cluster</th>
                <th className="px-4 py-2 font-medium">Docker State</th>
                <th className="px-4 py-2 font-medium">Session Link</th>
                <th className="px-4 py-2 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ink-line">
              {pagedClusters.map((c) => (
                <tr key={c.name} className="bg-ink-2/40">
                  <td className="px-4 py-2 font-mono text-inv">{c.name}</td>
                  <td className="px-4 py-2">
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10.5px] font-semibold uppercase ${
                        c.dockerState === 'running'
                          ? 'bg-green/15 text-green'
                          : c.dockerState === 'stopped'
                            ? 'bg-warn/15 text-warn'
                            : 'bg-slate-700/70 text-slate-300'
                      }`}
                    >
                      {c.dockerState ?? 'unknown'}
                    </span>
                  </td>
                  <td className="px-4 py-2 text-inv-muted">{c.status}</td>
                  <td className="px-4 py-2">
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleClusterAction(c.name, 'attach')}
                        disabled={adminBusy !== null}
                        className="h-7 rounded border border-green/40 bg-green/10 px-2 text-[11.5px] font-medium text-green hover:bg-green/20 disabled:opacity-45"
                      >
                        {adminBusy === `attach:${c.name}` ? 'Attaching…' : 'Attach'}
                      </button>
                      {c.dockerState === 'running' ? (
                        <button
                          type="button"
                          onClick={() => void handleClusterAction(c.name, 'stop')}
                          disabled={adminBusy !== null}
                          className="h-7 rounded border border-ink-3 px-2 text-[11.5px] font-medium text-inv hover:bg-white/5 disabled:opacity-45"
                        >
                          {adminBusy === `stop:${c.name}` ? 'Stopping…' : 'Stop'}
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void handleClusterAction(c.name, 'start')}
                          disabled={adminBusy !== null}
                          className="h-7 rounded border border-ink-3 px-2 text-[11.5px] font-medium text-inv hover:bg-white/5 disabled:opacity-45"
                        >
                          {adminBusy === `start:${c.name}` ? 'Starting…' : 'Start'}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleClusterAction(c.name, 'delete')}
                        disabled={adminBusy !== null}
                        className="h-7 rounded border border-critical/40 px-2 text-[11.5px] font-medium text-critical hover:bg-critical/12 disabled:opacity-45"
                      >
                        {adminBusy === `delete:${c.name}` ? 'Deleting…' : 'Delete'}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Pagination page={dockerPage} totalItems={clusters.length} pageSize={PAGE_SIZE} onPageChange={setDockerPage} />
        </>
      )}
    </div>
  );

  if (error && active.length === 0) {
    return (
      <div className="space-y-3">
        {resourceBar}
        {clearModalEl}
        {blankModalEl}
        {capacityBanner}
        <p className="rounded-lg border border-critical/40 bg-critical/12 px-4 py-3 text-[13px] text-critical">{error}</p>
        {dockerContainersEl}
      </div>
    );
  }

  if (active.length === 0) {
    return (
      <div className="space-y-3">
        {resourceBar}
        {clearModalEl}
        {blankModalEl}
        {capacityBanner}
        {notice ? <p className="rounded-lg border border-green/40 bg-green/10 px-4 py-2.5 text-[12.5px] text-green">{notice}</p> : null}
        <p className="rounded-lg border border-ink-line bg-ink-2 px-4 py-3 text-[13px] text-inv-muted">
          No active practice sessions. Start a lab to open one.
        </p>
        {dockerContainersEl}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {resourceBar}
      {clearModalEl}
      {blankModalEl}
      {notice ? <p className="rounded-lg border border-green/40 bg-green/10 px-4 py-2.5 text-[12.5px] text-green">{notice}</p> : null}
      {error ? <p className="text-[12.5px] text-critical">{error}</p> : null}
      <div className="flex flex-wrap items-center gap-3">
        <input
          type="search"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter by lab, status or cluster (A–Z)…"
          aria-label="Filter practice sessions"
          className="h-9 w-full rounded-md border border-ink-line bg-ink px-3 font-mono text-base sm:text-[12.5px] text-inv placeholder:text-inv-muted/60 focus:border-green focus:outline-none sm:max-w-xs"
        />
        <span className="font-mono text-[11.5px] text-inv-muted">
          {visible.length} of {active.length} · Latest activity (newest first)
        </span>
      </div>

        <div className="overflow-hidden rounded-lg border border-ink-line">
        <table className="w-full text-left text-[12.5px]">
          <thead className="bg-ink-2 text-[11px] uppercase tracking-[0.12em] text-inv-muted">
            <tr>
              <th className="px-4 py-2 font-medium">Lab</th>
              <th className="px-4 py-2 font-medium">Cluster / session</th>
              <th className="px-4 py-2 font-medium">Status</th>
              <th className="px-4 py-2 font-medium">Started · Latest activity</th>
              <th className="px-4 py-2 font-medium text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-ink-line">
            {pagedSessions.map((row) => {
              const title = row.exerciseNumber != null ? labTitles.get(row.exerciseNumber) : undefined;
              const retention = retentionById[row.id];
              const retentionState = retention ? retentionMessage(retention) : null;
              return (
                <Fragment key={row.id}>
                <tr key={row.id} className="bg-ink-2/40">
                  <td className="px-4 py-2.5 text-inv">
                    {row.exerciseNumber != null ? (
                      <span className="inline-flex items-center gap-2">
                        <span>
                          Lab {row.exerciseNumber}
                          {title ? <span className="text-inv-muted"> · {title}</span> : null}
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
                            row.planPath && row.planPath.length > 0
                              ? 'bg-sky-500/20 text-sky-300'
                              : 'bg-slate-700/70 text-slate-300'
                          }`}
                        >
                          {row.planPath && row.planPath.length > 0 ? 'Path' : 'Standalone'}
                        </span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-2">
                        <span>{row.title || 'Blank Cluster'}</span>
                        <span className="rounded bg-slate-700/70 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-300">
                          Blank
                        </span>
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 font-mono text-inv-muted">{row.clusterName ?? row.id}</td>
                  <td className="px-4 py-2.5">
                    <StatusPill status={row.status} />
                  </td>
                  <td className="px-4 py-2.5 text-inv-muted">{formatDateTime(row.updatedAt ?? row.startedAt ?? row.createdAt)}</td>
                  <td className="px-4 py-2.5">
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => void act(row.id, 'resume', row.status)}
                        disabled={!canResume(row.status) || busy !== null}
                        className="h-7 rounded-md border border-ink-3 px-2.5 text-[12px] font-medium text-inv transition-colors hover:bg-white/5 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {busy?.id === row.id && busy.action === 'resume'
                          ? row.status === 'running'
                            ? 'Opening…'
                            : 'Resuming…'
                          : row.status === 'running'
                            ? 'Open'
                            : 'Resume'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void act(row.id, 'destroy')}
                        disabled={!canDestroy(row.status) || busy !== null}
                        className="h-7 rounded-md border border-critical/40 px-2.5 text-[12px] font-medium text-critical transition-colors hover:bg-critical/12 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {busy?.id === row.id && busy.action === 'destroy' ? 'Destroying…' : 'Destroy'}
                      </button>
                    </div>
                  </td>
                </tr>
                {retentionState ? (
                  <tr key={`${row.id}-retention`} className="bg-ink-2/20">
                    <td colSpan={5} className="px-3 pb-2 pt-0 sm:px-4">
                      <aside
                        role={retentionState.tone === 'neutral' ? 'status' : 'alert'}
                        aria-label={`Resource retention for ${row.id}`}
                        data-testid={`session-retention-${row.id}`}
                        className={`rounded border px-2.5 py-1.5 text-[11.5px] leading-5 ${
                          retentionState.tone === 'warning'
                            ? 'border-time/40 bg-time/10 text-caution'
                            : retentionState.tone === 'danger'
                              ? 'border-critical/40 bg-critical/10 text-critical'
                              : 'border-ink-line bg-ink text-inv-muted'
                        }`}
                      >
                        <span className="font-semibold">Resource retention:</span>{' '}
                        {retentionState.text}{' '}
                        {retentionState.deadline ? (
                          <strong>{retentionState.deadline} (WIB)</strong>
                        ) : null}
                      </aside>
                    </td>
                  </tr>
                ) : null}
                </Fragment>
              );
            })}
            {visible.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-4 py-4 text-center text-inv-muted">
                  No sessions match “{filter}”.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      <Pagination page={sessionPage} totalItems={visible.length} pageSize={PAGE_SIZE} onPageChange={setSessionPage} />
      {dockerContainersEl}
    </div>
  );
}

function StatusPill({ status }: { status: SessionSummaryWire['status'] }) {
  const tone: StatusTone = statusTone(status);
  const cls =
    tone === 'live'
      ? 'border-green/50 bg-green/12 text-green'
      : tone === 'paused'
        ? 'border-caution/50 bg-caution/12 text-caution'
        : tone === 'done'
          ? 'border-ink-3 text-inv'
          : 'border-ink-line text-inv-muted';
  return (
    <span className={`inline-block rounded border px-2 py-0.5 font-mono text-[11px] ${cls}`}>
      {SESSION_STATUS_LABEL[status]}
    </span>
  );
}
