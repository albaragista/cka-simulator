import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { request } from '../lib/api.ts';
import { DOMAIN_NAME } from '../lib/domains.ts';
import {
  ADMIN_LAB_DOMAINS,
  buildAdminLabPayload,
  metadataFromLab,
  validateAdminLab,
  buildCanonicalLabPayload,
  canonicalFormFromLab,
  emptyCanonicalLabForm,
  validateCanonicalLab,
  type CanonicalLabForm,
  type LabAuthoringForm,
} from '../lib/adminLabAuthoring.ts';

type User = { id: string; email: string; name?: string | null; role: string | null; banned: boolean; createdAt?: string };
type Lab = { id: string; title: string; description: string | null; domain: string | null; metadata?: unknown; published: boolean; updatedAt?: string };
type CanonicalLab = { sourceLabId: string; number: number; source: { title: string; domain: string }; effective: Record<string, unknown> | null; override: { id: string; title: string; description?: string | null; domain?: string | null; published: boolean; archived?: boolean; metadata?: unknown } | null };
type Session = { id: string; accountId?: string | null; status: string; clusterName?: string | null; kind?: string; updatedAt?: string };
type Cluster = { name: string; status?: string; sessionId?: string | null; context?: string };
type Activity = { id?: string; action: string; targetType?: string; targetId?: string | null; createdAt?: string };
type LockscreenStatus = { enabled: boolean; configured: boolean; unlocked: boolean; expiresAt?: string | null };
type AdminData = {
  users: User[];
  labs: Lab[];
  canonicalLabs: CanonicalLab[];
  activity: Activity[];
  sessions: Session[];
  clusters: Cluster[];
  resources: Array<{ key: string; updatedAt: string }>;
  awsResources: { available?: boolean; reason?: string };
  lockscreen: LockscreenStatus | null;
};

const emptyData: AdminData = {
  users: [],
  labs: [],
  canonicalLabs: [],
  activity: [],
  sessions: [],
  clusters: [],
  resources: [],
  awsResources: {},
  lockscreen: null,
};

const emptyLabForm: LabAuthoringForm = {
  title: '',
  description: '',
  domain: '',
  notes: '',
  taskSteps: [],
  commandChecks: [],
  references: [],
};

function messageFor(error: unknown): string {
  return error instanceof Error ? error.message : 'The admin request failed.';
}

function confirmAction(message: string): boolean {
  return typeof window === 'undefined' || window.confirm(message);
}

function formatDate(value?: string): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export function AdminConsoleView() {
  const [data, setData] = useState<AdminData>(emptyData);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [labForm, setLabForm] = useState<LabAuthoringForm>(emptyLabForm);
  const [editingLab, setEditingLab] = useState<string | null>(null);
  const [canonicalForm, setCanonicalForm] = useState<CanonicalLabForm>(emptyCanonicalLabForm);
  const [editingCanonical, setEditingCanonical] = useState<number | null>(null);
  const [canonicalJson, setCanonicalJson] = useState({ hints: '[]', solution: '{}', actionableChecks: '[]', setupBlocks: '[]', cleanupBlocks: '[]' });
  const [overrideForm, setOverrideForm] = useState({ sessionId: '', command: '', blockReason: '', adminReason: '' });
  const [overrideResult, setOverrideResult] = useState<{ token?: string; expiresAt?: string } | null>(null);

  const load = useCallback(async (quiet = false) => {
    if (quiet) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const [users, labs, canonicalLabs, activity, sessions, clusters, resources, awsResources, lockscreen] = await Promise.all([
        request<{ users: User[] }>('/api/admin/users'),
        request<{ labs: Lab[] }>('/api/admin/labs'),
        request<{ labs: CanonicalLab[] }>('/api/admin/canonical-labs').catch(() => ({ labs: [] })),
        request<{ activity: Activity[] }>('/api/admin/activity'),
        request<{ sessions: Session[] }>('/api/admin/sessions'),
        request<{ clusters: Cluster[] }>('/api/admin/clusters'),
        request<{ resources: AdminData['resources'] }>('/api/admin/resources'),
        request<AdminData['awsResources']>('/api/admin/aws-resources'),
        request<LockscreenStatus>('/api/lockscreen/status').catch(() => null),
      ]);
      setData({
        users: users.users ?? [],
        labs: labs.labs ?? [],
        canonicalLabs: canonicalLabs.labs ?? [],
        activity: activity.activity ?? [],
        sessions: sessions.sessions ?? [],
        clusters: clusters.clusters ?? [],
        resources: resources.resources ?? [],
        awsResources: awsResources ?? {},
        lockscreen,
      });
    } catch (cause) {
      setError(messageFor(cause));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const mutate = useCallback(
    async (key: string, action: () => Promise<unknown>, success: string) => {
      setBusy(key);
      setError(null);
      setNotice(null);
      try {
        await action();
        setNotice(success);
        await load(true);
      } catch (cause) {
        setError(messageFor(cause));
      } finally {
        setBusy(null);
      }
    },
    [load],
  );

  const pendingUsers = useMemo(
    () => data.users.filter((user) => !user.role && !user.banned),
    [data.users],
  );

  const setLabField = <K extends keyof LabAuthoringForm>(key: K, value: LabAuthoringForm[K]) => {
    setLabForm((old) => ({ ...old, [key]: value }));
  };

  const moveStep = (index: number, delta: number) => {
    const next = [...labForm.taskSteps];
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target]!, next[index]!];
    setLabField('taskSteps', next);
  };

  const moderate = (user: User, patch: { role?: string | null; banned?: boolean }, success: string) => {
    const change =
      patch.banned === true
        ? 'ban'
        : patch.banned === false
          ? 'unban'
          : patch.role
            ? `set role to ${patch.role}`
            : 'revoke lab approval';
    if (!confirmAction(`Confirm ${change} for ${user.email}?`)) return;
    void mutate(
      `user-${user.id}`,
      () => request(`/api/admin/users/${encodeURIComponent(user.id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
      success,
    );
  };

  const revokeSessions = (user: User) => {
    if (!confirmAction(`Revoke every active session for ${user.email}? They will need to sign in again.`)) return;
    void mutate(
      `sessions-${user.id}`,
      () => request(`/api/admin/users/${encodeURIComponent(user.id)}/revoke-sessions`, { method: 'POST' }),
      'Sessions revoked.',
    );
  };

  const submitLab = async (event: FormEvent) => {
    event.preventDefault();
    const errors = validateAdminLab(labForm);
    if (errors.length) {
      setError(errors.join(' '));
      return;
    }
    const id = editingLab;
    const payload = buildAdminLabPayload(labForm);
    await mutate(
      id ? `lab-${id}` : 'lab-create',
      () =>
        request(id ? `/api/admin/labs/${encodeURIComponent(id)}` : '/api/admin/labs', {
          method: id ? 'PATCH' : 'POST',
          body: JSON.stringify(payload),
        }),
      id ? 'Lab draft updated.' : 'Lab draft created.',
    );
    setLabForm(emptyLabForm);
    setEditingLab(null);
  };

  const editLab = (lab: Lab) => {
    const m = metadataFromLab(lab.metadata);
    setEditingLab(lab.id);
    setLabForm({
      title: lab.title,
      description: lab.description ?? '',
      domain: ADMIN_LAB_DOMAINS.includes(lab.domain as never) ? (lab.domain as LabAuthoringForm['domain']) : '',
      ...m,
      taskSteps: m.taskSteps.map((text) => ({ text })),
    });
  };

  const publishLab = (lab: Lab) => {
    if (!confirmAction(`Publish “${lab.title}”? Published labs are visible to learners.`)) return;
    void mutate(
      `publish-${lab.id}`,
      () => request(`/api/admin/labs/${encodeURIComponent(lab.id)}/publish`, { method: 'POST' }),
      'Lab published.',
    );
  };

  const editCanonicalLab = (lab: CanonicalLab) => {
    const form = canonicalFormFromLab(lab);
    setEditingCanonical(lab.number);
    setCanonicalForm(form);
    setCanonicalJson({
      hints: JSON.stringify(form.hints, null, 2),
      solution: JSON.stringify(form.solution, null, 2),
      actionableChecks: JSON.stringify(form.actionableChecks, null, 2),
      setupBlocks: JSON.stringify(form.setupBlocks, null, 2),
      cleanupBlocks: JSON.stringify(form.cleanupBlocks, null, 2),
    });
  };

  const setCanonicalField = <K extends keyof CanonicalLabForm>(key: K, value: CanonicalLabForm[K]) => {
    setCanonicalForm((old) => ({ ...old, [key]: value }));
  };

  const submitCanonical = async (event: FormEvent) => {
    event.preventDefault();
    let parsed: Partial<CanonicalLabForm> = {};
    try {
      parsed = {
        hints: JSON.parse(canonicalJson.hints), solution: JSON.parse(canonicalJson.solution), actionableChecks: JSON.parse(canonicalJson.actionableChecks), setupBlocks: JSON.parse(canonicalJson.setupBlocks), cleanupBlocks: JSON.parse(canonicalJson.cleanupBlocks),
      };
    } catch {
      setError('Hints, solution, checks, setup, and cleanup fields must contain valid JSON.');
      return;
    }
    const form = { ...canonicalForm, ...parsed };
    const errors = validateCanonicalLab(form);
    if (errors.length) { setError(errors.join(' ')); return; }
    if (editingCanonical === null) return;
    await mutate(
      `canonical-${editingCanonical}`,
      () => request(`/api/admin/canonical-labs/${editingCanonical}/override`, { method: 'POST', body: JSON.stringify(buildCanonicalLabPayload(form)) }),
      'Canonical lab override saved and audited.',
    );
  };

  const archiveCanonical = (lab: CanonicalLab, archived: boolean) => {
    if (!confirmAction(`${archived ? 'Archive' : 'Unarchive'} “${lab.effective && typeof lab.effective.title === 'string' ? lab.effective.title : lab.source.title}”?`)) return;
    void mutate(
      `canonical-archive-${lab.number}`,
      () => request(`/api/admin/canonical-labs/${lab.number}`, { method: 'PATCH', body: JSON.stringify({ archived, published: !archived }) }),
      archived ? 'Canonical lab archived; source content was preserved.' : 'Canonical lab unarchived.',
    );
  };

  const clusterAction = (cluster: Cluster, action: 'start' | 'stop' | 'delete') => {
    if (action === 'delete' && !confirmAction(`Delete cluster ${cluster.name}? This cannot be undone.`)) return;
    if (action === 'stop' && !confirmAction(`Stop cluster ${cluster.name}? Active terminals will be closed.`)) return;
    const past = action === 'start' ? 'started' : action === 'stop' ? 'stopped' : 'deleted';
    void mutate(
      `cluster-${action}-${cluster.name}`,
      () => request(`/api/admin/clusters/${encodeURIComponent(cluster.name)}/${action}`, { method: 'POST' }),
      `Cluster ${past}.`,
    );
  };

  const submitOverride = async (event: FormEvent) => {
    event.preventDefault();
    if (!confirmAction('Request and confirm a terminal override for this session? The command and reasons will be audited.')) {
      return;
    }
    const payload = { ...overrideForm };
    await mutate(
      'override',
      async () => {
        const pending = await request<{ id: string }>('/api/admin/terminal-overrides', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        const confirmed = await request<{ token: string; expiresAt: string }>(
          `/api/admin/terminal-overrides/${encodeURIComponent(pending.id)}/confirm`,
          { method: 'POST', body: JSON.stringify({ command: payload.command }) },
        );
        setOverrideResult(confirmed);
        return confirmed;
      },
      'Terminal override confirmed and audited.',
    );
  };

  if (loading) {
    return (
      <div className="rounded-card border border-ink-line bg-ink-2 p-6" role="status">
        Loading Admin Console…
      </div>
    );
  }

  const lockscreen = data.lockscreen;
  const labBusy = busy === 'lab-create' || (editingLab !== null && busy === `lab-${editingLab}`);

  return (
    <div className="space-y-6" data-testid="admin-console">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold">Admin Console</h2>
          <p className="mt-1 max-w-2xl text-sm text-fg-muted">
            Moderate access, maintain learner labs, and inspect live resources. Every write is authenticated, CSRF-protected, and recorded.
          </p>
        </div>
        <button type="button" className="admin-action" onClick={() => void load(true)} disabled={refreshing}>
          {refreshing ? 'Refreshing…' : 'Refresh data'}
        </button>
      </div>

      {error ? (
        <div role="alert" className="rounded-card border border-critical/50 bg-critical/10 p-4 text-sm">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div role="status" className="rounded-card border border-green/50 bg-green/10 p-4 text-sm">
          {notice}
        </div>
      ) : null}

      <section
        aria-labelledby="lockscreen-heading"
        data-testid="lockscreen-protection-status"
        className="rounded-card border border-ink-line bg-ink-2 p-4"
      >
        <h3 id="lockscreen-heading" className="text-base font-semibold">
          CKA Lockscreen Protection
        </h3>
        <p
          role="status"
          aria-label={
            lockscreen
              ? `Lockscreen ${lockscreen.enabled ? 'protected' : 'unprotected'}, ${lockscreen.configured ? 'configured' : 'not configured'}`
              : 'Lockscreen status unavailable.'
          }
          className="mt-1 text-sm"
        >
          {lockscreen
            ? `${lockscreen.enabled ? 'Protected' : 'Unprotected'} · ${lockscreen.configured ? 'Configuration present' : 'Configuration missing'}${lockscreen.enabled && lockscreen.unlocked ? ' · Currently unlocked' : ''}${lockscreen.expiresAt ? ` · Expires ${new Date(lockscreen.expiresAt).toLocaleString()}` : ''}`
            : 'Lockscreen status unavailable.'}
        </p>
        <small className="text-fg-muted">Read-only startup configuration; enablement cannot be changed here.</small>
      </section>

      <section aria-labelledby="admin-summary" className="grid gap-3 sm:grid-cols-4">
        <h3 id="admin-summary" className="sr-only">
          Admin summary
        </h3>
        {[
          [pendingUsers.length, 'Pending approvals'],
          [data.users.length, 'Accounts'],
          [data.labs.length, 'Labs'],
          [data.activity.length, 'Activity events'],
        ].map(([value, label]) => (
          <div key={String(label)} className="rounded-card border border-ink-line bg-ink-2 p-4">
            <div className="text-2xl font-semibold">{value}</div>
            <div className="mt-1 text-sm text-fg-muted">{label}</div>
          </div>
        ))}
      </section>

      <section aria-labelledby="users-heading" className="rounded-card border border-ink-line bg-ink-2 p-4 sm:p-5">
        <div className="mb-4">
          <h3 id="users-heading" className="text-base font-semibold">
            People and access
          </h3>
          <p className="text-sm text-fg-muted">
            Approve pending lab access, change roles, ban accounts, or revoke sessions.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-left text-sm">
            <caption className="sr-only">User moderation list</caption>
            <thead className="text-fg-muted">
              <tr>
                <th className="pb-2 pr-3 font-medium">Account</th>
                <th className="pb-2 pr-3 font-medium">Access</th>
                <th className="pb-2 pr-3 font-medium">State</th>
                <th className="pb-2 font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {data.users.map((user) => (
                <tr key={user.id} className="border-t border-ink-line align-top">
                  <td className="py-3 pr-3">
                    <div>{user.email}</div>
                    <div className="text-xs text-fg-muted">{user.name || 'No display name'}</div>
                  </td>
                  <td className="py-3 pr-3">
                    <label className="sr-only" htmlFor={`role-${user.id}`}>
                      Role for {user.email}
                    </label>
                    <select
                      id={`role-${user.id}`}
                      value={user.role ?? ''}
                      disabled={busy === `user-${user.id}`}
                      className="admin-input !mt-0"
                      onChange={(event) => moderate(user, { role: event.target.value || null }, 'Access updated.')}
                    >
                      <option value="">No lab access</option>
                      <option value="lab_approved">Lab approved</option>
                      <option value="admin">Admin</option>
                    </select>
                  </td>
                  <td className="py-3 pr-3">
                    {user.banned ? (
                      <span className="text-critical">Banned</span>
                    ) : user.role === 'lab_approved' ? (
                      <span className="text-green-2">Approved</span>
                    ) : user.role === 'admin' ? (
                      <span className="text-accent">Admin</span>
                    ) : (
                      <span className="text-time">Pending</span>
                    )}
                  </td>
                  <td className="py-3">
                    <div className="flex flex-wrap gap-2">
                      {user.banned ? (
                        <button type="button" className="admin-action" onClick={() => moderate(user, { banned: false }, 'Account unbanned.')}>
                          Unban
                        </button>
                      ) : (
                        <button type="button" className="admin-action danger" onClick={() => moderate(user, { banned: true }, 'Account banned.')}>
                          Ban
                        </button>
                      )}
                      <button type="button" className="admin-action" onClick={() => revokeSessions(user)}>
                        Revoke sessions
                      </button>
                      {!user.banned && !user.role ? (
                        <button type="button" className="admin-action primary" onClick={() => moderate(user, { role: 'lab_approved' }, 'Lab access approved.')}>
                          Approve lab
                        </button>
                      ) : null}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {data.users.length === 0 ? <p className="py-5 text-sm text-fg-muted">No accounts found.</p> : null}
        </div>
      </section>

      <section aria-labelledby="canonical-labs-heading" className="rounded-card border border-ink-line bg-ink-2 p-4 sm:p-5">
        <div className="mb-4">
          <h3 id="canonical-labs-heading" className="text-base font-semibold">Canonical learner labs</h3>
          <p className="text-sm text-fg-muted">Effective learner-facing labs. Overrides are database-backed, audited, and never modify repository Markdown.</p>
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          {data.canonicalLabs.map((lab) => {
            const archived = Boolean(lab.override?.archived) || !lab.override?.published;
            return <article key={lab.sourceLabId} className="rounded-chip border border-ink-line p-4" data-testid={`canonical-lab-${lab.number}`}>
              <div className="flex items-start justify-between gap-3"><div><h4 className="font-medium">Lab {lab.number}: {lab.effective && typeof lab.effective.title === 'string' ? lab.effective.title : lab.source.title}</h4><p className="mt-1 text-sm text-fg-muted">{lab.sourceLabId} · {lab.effective && typeof lab.effective.domain === 'string' ? lab.effective.domain : lab.source.domain}</p></div><span className={archived ? 'status-muted' : 'status-green'}>{archived ? 'Archived / unpublished' : 'Effective'}</span></div>
              <p className="mt-3 text-sm text-fg-muted">{lab.effective && typeof lab.effective.summary === 'string' ? lab.effective.summary : 'Repository baseline; no override yet.'}</p>
              <div className="mt-4 flex flex-wrap gap-2"><button type="button" className="admin-action primary" onClick={() => editCanonicalLab(lab)}>{lab.override ? 'Edit override' : 'Create override'}</button>{lab.override ? <button type="button" className="admin-action" onClick={() => archiveCanonical(lab, !archived)}>{archived ? 'Unarchive' : 'Archive / unpublish'}</button> : null}</div>
            </article>;
          })}
        </div>
        {editingCanonical !== null ? <form onSubmit={(event) => void submitCanonical(event)} aria-label="Edit canonical lab" className="mt-5 space-y-4 rounded-chip border border-ink-line bg-ink p-4">
          <div className="grid gap-3 md:grid-cols-2"><label className="text-sm">Title<input aria-label="Canonical lab title" className="admin-input" value={canonicalForm.title} onChange={(e) => setCanonicalField('title', e.target.value)} /></label><label className="text-sm">Domain<select aria-label="Canonical lab domain" className="admin-input" value={canonicalForm.domain} onChange={(e) => setCanonicalField('domain', e.target.value as CanonicalLabForm['domain'])}><option value="">Choose a CKA domain</option>{ADMIN_LAB_DOMAINS.map((d) => <option key={d} value={d}>{DOMAIN_NAME[d]}</option>)}</select></label><label className="text-sm md:col-span-2">Description<textarea aria-label="Canonical lab description" className="admin-input min-h-20" value={canonicalForm.description} onChange={(e) => setCanonicalField('description', e.target.value)} /></label></div>
          <label className="text-sm">Materials (one per line)<textarea aria-label="Canonical lab materials" className="admin-input min-h-20" value={canonicalForm.materials.join('\n')} onChange={(e) => setCanonicalField('materials', e.target.value.split('\n'))} /></label>
          <div><div className="mb-2 flex items-center justify-between"><h4 className="text-sm font-medium">Ordered task instructions</h4><button type="button" className="admin-action" onClick={() => setCanonicalField('taskSteps', [...canonicalForm.taskSteps, ''])}>Add instruction</button></div><ol className="space-y-2">{canonicalForm.taskSteps.map((step, i) => <li key={i} className="flex gap-2"><input aria-label={`Canonical task ${i + 1}`} className="admin-input !mt-0 flex-1" value={step} onChange={(e) => setCanonicalField('taskSteps', canonicalForm.taskSteps.map((x, n) => n === i ? e.target.value : x))} /><button type="button" className="admin-action danger" onClick={() => setCanonicalField('taskSteps', canonicalForm.taskSteps.filter((_, n) => n !== i))}>Remove</button></li>)}</ol></div>
          <div><h4 className="mb-2 text-sm font-medium">Verification / evidence commands</h4>{canonicalForm.verificationCommands.map((row, i) => <div key={i} className="mb-2 grid gap-2 sm:grid-cols-[1fr_1fr_1fr_auto]"><input aria-label={`Canonical verification command ${i + 1}`} className="admin-input !mt-0" placeholder="Command" value={row.command} onChange={(e) => setCanonicalField('verificationCommands', canonicalForm.verificationCommands.map((x, n) => n === i ? { ...x, command: e.target.value } : x))} /><input aria-label={`Canonical expected output ${i + 1}`} className="admin-input !mt-0" placeholder="Expected output" value={row.expectedOutput ?? ''} onChange={(e) => setCanonicalField('verificationCommands', canonicalForm.verificationCommands.map((x, n) => n === i ? { ...x, expectedOutput: e.target.value } : x))} /><input aria-label={`Canonical expected pattern ${i + 1}`} className="admin-input !mt-0" placeholder="Pattern" value={row.pattern ?? ''} onChange={(e) => setCanonicalField('verificationCommands', canonicalForm.verificationCommands.map((x, n) => n === i ? { ...x, pattern: e.target.value } : x))} /><button type="button" className="admin-action danger" onClick={() => setCanonicalField('verificationCommands', canonicalForm.verificationCommands.filter((_, n) => n !== i))}>Remove</button></div>)}<button type="button" className="admin-action" onClick={() => setCanonicalField('verificationCommands', [...canonicalForm.verificationCommands, { command: '', expectedOutput: '' }])}>Add verification command</button></div>
          <div className="grid gap-3 md:grid-cols-2">{(['hints', 'solution', 'actionableChecks', 'setupBlocks', 'cleanupBlocks'] as const).map((key) => <label key={key} className="text-sm">{key === 'actionableChecks' ? 'Actionable item checks' : key === 'solution' ? 'Solution-facing content' : key}<textarea aria-label={`Canonical ${key}`} className="admin-input min-h-28 font-mono text-xs" value={canonicalJson[key]} onChange={(e) => setCanonicalJson((old) => ({ ...old, [key]: e.target.value }))} /></label>)}</div>
          <div><h4 className="mb-2 text-sm font-medium">References</h4>{canonicalForm.references.map((row, i) => <div key={i} className="mb-2 grid gap-2 sm:grid-cols-[1fr_1fr_auto]"><input aria-label={`Canonical reference label ${i + 1}`} className="admin-input !mt-0" placeholder="Label" value={row.label} onChange={(e) => setCanonicalField('references', canonicalForm.references.map((x, n) => n === i ? { ...x, label: e.target.value } : x))} /><input aria-label={`Canonical reference URL ${i + 1}`} className="admin-input !mt-0" placeholder="https://..." value={row.url} onChange={(e) => setCanonicalField('references', canonicalForm.references.map((x, n) => n === i ? { ...x, url: e.target.value } : x))} /><button type="button" className="admin-action danger" onClick={() => setCanonicalField('references', canonicalForm.references.filter((_, n) => n !== i))}>Remove</button></div>)}<button type="button" className="admin-action" onClick={() => setCanonicalField('references', [...canonicalForm.references, { label: '', url: '' }])}>Add reference</button></div>
          <div className="flex gap-2"><button className="admin-action primary" disabled={busy?.startsWith('canonical-')}>Save canonical override</button><button type="button" className="admin-action" onClick={() => { setEditingCanonical(null); setCanonicalForm(emptyCanonicalLabForm); }}>Cancel</button></div>
        </form> : null}
      </section>

      <section aria-labelledby="labs-heading" className="rounded-card border border-ink-line bg-ink-2 p-4 sm:p-5">
        <div className="mb-4">
          <h3 id="labs-heading" className="text-base font-semibold">
            Lab authoring
          </h3>
          <p className="text-sm text-fg-muted">
            Create or edit a draft. New labs stay unpublished until explicit publish. Lab deletion is unavailable in the backend contract.
          </p>
        </div>

        <form
          onSubmit={(e) => void submitLab(e)}
          aria-label={editingLab ? 'Edit lab' : 'Create lab'}
          className="mb-5 space-y-4 rounded-chip border border-ink-line bg-ink p-4"
        >
          <div className="grid gap-3 md:grid-cols-2">
            <label className="text-sm">
              Title
              <input
                aria-label="Lab title"
                className="admin-input"
                maxLength={200}
                value={labForm.title}
                onChange={(e) => setLabField('title', e.target.value)}
              />
            </label>
            <label className="text-sm">
              Domain
              <select
                aria-label="Lab domain"
                className="admin-input"
                value={labForm.domain}
                onChange={(e) => setLabField('domain', e.target.value as LabAuthoringForm['domain'])}
              >
                <option value="">Choose a CKA domain</option>
                {ADMIN_LAB_DOMAINS.map((d) => (
                  <option key={d} value={d}>
                    {DOMAIN_NAME[d]}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              Description
              <textarea
                aria-label="Lab description"
                className="admin-input min-h-20"
                maxLength={2000}
                value={labForm.description}
                onChange={(e) => setLabField('description', e.target.value)}
              />
            </label>
            <label className="text-sm">
              Notes
              <textarea
                aria-label="Lab notes"
                className="admin-input min-h-20"
                value={labForm.notes}
                onChange={(e) => setLabField('notes', e.target.value)}
              />
            </label>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-sm font-medium">Ordered task steps</h4>
              <button
                type="button"
                className="admin-action"
                onClick={() => setLabField('taskSteps', [...labForm.taskSteps, { text: '' }])}
              >
                Add task step
              </button>
            </div>
            <ol className="space-y-2">
              {labForm.taskSteps.map((row, i) => (
                <li key={i} className="flex flex-wrap items-center gap-2">
                  <label className="sr-only" htmlFor={`step-${i}`}>
                    Task step {i + 1}
                  </label>
                  <input
                    id={`step-${i}`}
                    className="admin-input !mt-0 flex-1"
                    value={row.text}
                    onChange={(e) =>
                      setLabField(
                        'taskSteps',
                        labForm.taskSteps.map((x, n) => (n === i ? { text: e.target.value } : x)),
                      )
                    }
                  />
                  <button
                    type="button"
                    className="admin-action"
                    aria-label={`Move task step ${i + 1} up`}
                    disabled={!i}
                    onClick={() => moveStep(i, -1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="admin-action"
                    aria-label={`Move task step ${i + 1} down`}
                    disabled={i === labForm.taskSteps.length - 1}
                    onClick={() => moveStep(i, 1)}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    className="admin-action danger"
                    onClick={() =>
                      setLabField(
                        'taskSteps',
                        labForm.taskSteps.filter((_, n) => n !== i),
                      )
                    }
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ol>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-sm font-medium">Command validations</h4>
              <button
                type="button"
                className="admin-action"
                onClick={() => setLabField('commandChecks', [...labForm.commandChecks, { command: '', expected: '' }])}
              >
                Add command validation
              </button>
            </div>
            {labForm.commandChecks.map((row, i) => (
              <div key={i} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
                <input
                  aria-label={`Validation command ${i + 1}`}
                  className="admin-input !mt-0"
                  placeholder="Command"
                  value={row.command}
                  onChange={(e) =>
                    setLabField(
                      'commandChecks',
                      labForm.commandChecks.map((x, n) => (n === i ? { ...x, command: e.target.value } : x)),
                    )
                  }
                />
                <input
                  aria-label={`Expected output or pattern ${i + 1}`}
                  className="admin-input !mt-0"
                  placeholder="Expected output or pattern"
                  value={row.expected}
                  onChange={(e) =>
                    setLabField(
                      'commandChecks',
                      labForm.commandChecks.map((x, n) => (n === i ? { ...x, expected: e.target.value } : x)),
                    )
                  }
                />
                <button
                  type="button"
                  className="admin-action danger"
                  onClick={() =>
                    setLabField(
                      'commandChecks',
                      labForm.commandChecks.filter((_, n) => n !== i),
                    )
                  }
                >
                  Remove
                </button>
              </div>
            ))}
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-sm font-medium">References</h4>
              <button
                type="button"
                className="admin-action"
                onClick={() => setLabField('references', [...labForm.references, { label: '', url: '' }])}
              >
                Add reference
              </button>
            </div>
            {labForm.references.map((row, i) => (
              <div key={i} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
                <input
                  aria-label={`Reference label ${i + 1}`}
                  className="admin-input !mt-0"
                  placeholder="Label"
                  value={row.label}
                  onChange={(e) =>
                    setLabField(
                      'references',
                      labForm.references.map((x, n) => (n === i ? { ...x, label: e.target.value } : x)),
                    )
                  }
                />
                <input
                  aria-label={`Reference URL ${i + 1}`}
                  type="url"
                  className="admin-input !mt-0"
                  placeholder="https://kubernetes.io/docs/..."
                  value={row.url}
                  onChange={(e) =>
                    setLabField(
                      'references',
                      labForm.references.map((x, n) => (n === i ? { ...x, url: e.target.value } : x)),
                    )
                  }
                />
                <button
                  type="button"
                  className="admin-action danger"
                  onClick={() =>
                    setLabField(
                      'references',
                      labForm.references.filter((_, n) => n !== i),
                    )
                  }
                >
                  Remove
                </button>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap gap-2">
            <button className="admin-action primary" disabled={labBusy}>
              {labBusy ? 'Saving draft…' : editingLab ? 'Save draft' : 'Create draft'}
            </button>
            {editingLab ? (
              <button
                type="button"
                className="admin-action"
                onClick={() => {
                  setEditingLab(null);
                  setLabForm(emptyLabForm);
                }}
              >
                Cancel edit
              </button>
            ) : null}
          </div>
        </form>

        <div className="grid gap-3 md:grid-cols-2">
          {data.labs.map((lab) => (
            <article key={lab.id} className="rounded-chip border border-ink-line p-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h4 className="font-medium">{lab.title}</h4>
                  <p className="mt-1 text-sm text-fg-muted">
                    {lab.domain || 'No domain'} · updated {formatDate(lab.updatedAt)}
                  </p>
                </div>
                <span className={lab.published ? 'status-green' : 'status-muted'}>
                  {lab.published ? 'Published' : 'Draft'}
                </span>
              </div>
              <p className="mt-3 text-sm text-fg-muted">{lab.description || 'No description.'}</p>
              <div className="mt-4 flex flex-wrap gap-2">
                {!lab.published ? (
                  <button type="button" className="admin-action primary" onClick={() => publishLab(lab)}>
                    Publish
                  </button>
                ) : null}
                <button type="button" className="admin-action" onClick={() => editLab(lab)}>
                  Edit
                </button>
              </div>
            </article>
          ))}
        </div>
        {data.labs.length === 0 ? <p className="text-sm text-fg-muted">No labs created yet.</p> : null}
      </section>

      <section aria-labelledby="clusters-heading" className="rounded-card border border-ink-line bg-ink-2 p-4 sm:p-5">
        <div className="mb-4">
          <h3 id="clusters-heading" className="text-base font-semibold">
            Clusters
          </h3>
          <p className="text-sm text-fg-muted">
            Lifecycle controls operate on matching kind clusters and close attached terminals before destructive actions.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[620px] text-left text-sm">
            <caption className="sr-only">Cluster lifecycle list</caption>
            <thead className="text-fg-muted">
              <tr>
                <th className="pb-2 pr-3 font-medium">Name</th>
                <th className="pb-2 pr-3 font-medium">Status</th>
                <th className="pb-2 font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {data.clusters.map((cluster) => (
                <tr key={cluster.name} className="border-t border-ink-line">
                  <td className="py-3 pr-3 font-mono text-xs">{cluster.name}</td>
                  <td className="py-3 pr-3">{cluster.status || 'unknown'}</td>
                  <td className="py-3">
                    <div className="flex flex-wrap gap-2">
                      <button type="button" className="admin-action" onClick={() => clusterAction(cluster, 'start')}>
                        Start
                      </button>
                      <button type="button" className="admin-action" onClick={() => clusterAction(cluster, 'stop')}>
                        Stop
                      </button>
                      <button type="button" className="admin-action danger" onClick={() => clusterAction(cluster, 'delete')}>
                        Delete
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {data.clusters.length === 0 ? <p className="py-4 text-sm text-fg-muted">No managed clusters found.</p> : null}
        </div>
      </section>

      <section aria-labelledby="override-heading" className="rounded-card border border-ink-line bg-ink-2 p-4 sm:p-5">
        <div className="mb-4">
          <h3 id="override-heading" className="text-base font-semibold">
            Controlled terminal override
          </h3>
          <p className="text-sm text-fg-muted">
            Only use for a supported blocked command in a managed session. Requests are hashed, audited, time-limited, and require confirmation.
          </p>
        </div>
        <form onSubmit={submitOverride} className="grid gap-3 md:grid-cols-2">
          <label className="text-sm">
            Session
            <select
              required
              value={overrideForm.sessionId}
              onChange={(e) => setOverrideForm({ ...overrideForm, sessionId: e.target.value })}
              className="admin-input"
            >
              <option value="">Select a session</option>
              {data.sessions.map((session) => (
                <option key={session.id} value={session.id}>
                  {session.id.slice(0, 12)} · {session.status}
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm">
            Blocked command
            <input
              required
              maxLength={1000}
              value={overrideForm.command}
              onChange={(e) => setOverrideForm({ ...overrideForm, command: e.target.value })}
              className="admin-input"
            />
          </label>
          <label className="text-sm">
            Why it was blocked
            <textarea
              required
              maxLength={500}
              value={overrideForm.blockReason}
              onChange={(e) => setOverrideForm({ ...overrideForm, blockReason: e.target.value })}
              className="admin-input min-h-20"
            />
          </label>
          <label className="text-sm">
            Admin reason
            <textarea
              required
              maxLength={1000}
              value={overrideForm.adminReason}
              onChange={(e) => setOverrideForm({ ...overrideForm, adminReason: e.target.value })}
              className="admin-input min-h-20"
            />
          </label>
          <button className="admin-action primary md:col-span-2 md:justify-self-start" disabled={busy === 'override'}>
            {busy === 'override' ? 'Confirming…' : 'Request override'}
          </button>
        </form>
        {overrideResult ? (
          <div role="status" className="mt-4 rounded-chip border border-green/50 bg-green/10 p-3 text-sm">
            Confirmed until {formatDate(overrideResult.expiresAt)}. Token:{' '}
            <code className="break-all">{overrideResult.token}</code>
          </div>
        ) : null}
      </section>

      <div className="grid gap-6 xl:grid-cols-2">
        <section aria-labelledby="activity-heading" className="rounded-card border border-ink-line bg-ink-2 p-4 sm:p-5">
          <h3 id="activity-heading" className="mb-3 text-base font-semibold">
            Recent activity
          </h3>
          <ul className="divide-y divide-ink-line">
            {data.activity.slice(0, 20).map((item) => (
              <li key={item.id || `${item.action}-${item.createdAt}`} className="py-3 text-sm">
                <div>{item.action.replaceAll('_', ' ')}</div>
                <div className="text-xs text-fg-muted">
                  {item.targetType || 'system'} {item.targetId || ''} · {formatDate(item.createdAt)}
                </div>
              </li>
            ))}
          </ul>
          {data.activity.length === 0 ? <p className="text-sm text-fg-muted">No activity yet.</p> : null}
        </section>

        <section aria-labelledby="infra-heading" className="rounded-card border border-ink-line bg-ink-2 p-4 sm:p-5">
          <h3 id="infra-heading" className="mb-1 text-base font-semibold">
            Infrastructure · read only
          </h3>
          <p className="mb-3 text-sm text-fg-muted">
            No write controls are available for cloud resources or learner state here.
          </p>
          <div className="space-y-2 text-sm">
            <div className="flex justify-between gap-3">
              <span>Tracked data keys</span>
              <span>{data.resources.length}</span>
            </div>
            <div className="flex justify-between gap-3">
              <span>AWS integration</span>
              <span>{data.awsResources.available ? 'Available (read only)' : 'Unavailable'}</span>
            </div>
            {data.awsResources.reason ? <p className="text-xs text-fg-muted">{data.awsResources.reason}</p> : null}
          </div>
        </section>
      </div>
    </div>
  );
}
