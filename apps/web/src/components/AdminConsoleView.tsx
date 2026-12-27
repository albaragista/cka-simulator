import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { request } from '../lib/api.ts';
import { DOMAIN_NAME } from '../lib/domains.ts';
import {
  ADMIN_LAB_DOMAINS,
  buildAdminLabPayload,
  validateAdminLab,
  type LabAuthoringForm,
} from '../lib/adminLabAuthoring.ts';

type User = { id: string; email: string; name?: string | null; role: string | null; banned: boolean; createdAt?: string };
type Lab = { id: string; title: string; taskSteps: string[]; commandValidations: Array<{ command: string; expectedOutput?: string; pattern?: string }>; references: Array<{ label: string; url: string }>; domainId: string; notes: string; published: boolean; updatedAt?: string; description?: string | null; domain?: string | null };
type Session = { id: string; accountId?: string | null; status: string; clusterName?: string | null; kind?: string; updatedAt?: string };
type Cluster = { name: string; status?: string; sessionId?: string | null; context?: string };
type Activity = { id?: string; action: string; targetType?: string; targetId?: string | null; createdAt?: string };
type LockscreenStatus = { enabled: boolean; configured: boolean; unlocked: boolean; expiresAt?: string | null };
type AdminData = {
  users: User[];
  labs: Lab[];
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
  activity: [],
  sessions: [],
  clusters: [],
  resources: [],
  awsResources: {},
  lockscreen: null,
};

const emptyLabForm: LabAuthoringForm = {
  title: '',
  domain: '',
  notes: '',
  taskSteps: [],
  commandValidations: [],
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
  const [overrideForm, setOverrideForm] = useState({ sessionId: '', command: '', blockReason: '', adminReason: '' });
  const [overrideResult, setOverrideResult] = useState<{ token?: string; expiresAt?: string } | null>(null);

  const load = useCallback(async (quiet = false) => {
    if (quiet) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const [users, labs, activity, sessions, clusters, resources, awsResources, lockscreen] = await Promise.all([
        request<{ users: User[] }>('/api/admin/users'),
        request<{ labs: Lab[] }>('/api/admin/labs'),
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
    setEditingLab(lab.id);
    setLabForm({
      title: lab.title,
      domain: ADMIN_LAB_DOMAINS.includes(lab.domainId as never) ? (lab.domainId as LabAuthoringForm['domain']) : '',
      notes: lab.notes ?? '',
      taskSteps: (lab.taskSteps ?? []).map((text) => ({ text })),
      commandValidations: (lab.commandValidations ?? []).map((row) => ({ command: row.command ?? '', expectedOutput: row.expectedOutput ?? '', pattern: row.pattern ?? '' })),
      references: lab.references ?? [],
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
                onClick={() => setLabField('commandValidations', [...labForm.commandValidations, { command: '', expectedOutput: '', pattern: '' }])}
              >
                Add command validation
              </button>
            </div>
            {labForm.commandValidations.map((row, i) => (
              <div key={i} className="grid gap-2 sm:grid-cols-[1fr_1fr_1fr_auto]">
                <input
                  aria-label={`Validation command ${i + 1}`}
                  className="admin-input !mt-0"
                  placeholder="Command"
                  value={row.command}
                  onChange={(e) =>
                    setLabField(
                      'commandValidations',
                      labForm.commandValidations.map((x, n) => (n === i ? { ...x, command: e.target.value } : x)),
                    )
                  }
                />
                <input
                  aria-label={`Expected output ${i + 1}`}
                  className="admin-input !mt-0"
                  placeholder="Expected output (optional)"
                  value={row.expectedOutput}
                  onChange={(e) =>
                    setLabField(
                      'commandValidations',
                      labForm.commandValidations.map((x, n) => (n === i ? { ...x, expectedOutput: e.target.value } : x)),
                    )
                  }
                />
                <input
                  aria-label={`Validation pattern ${i + 1}`}
                  className="admin-input !mt-0"
                  placeholder="Pattern (optional)"
                  value={row.pattern}
                  onChange={(e) =>
                    setLabField(
                      'commandValidations',
                      labForm.commandValidations.map((x, n) => (n === i ? { ...x, pattern: e.target.value } : x)),
                    )
                  }
                />
                <button
                  type="button"
                  className="admin-action danger"
                  onClick={() =>
                    setLabField(
                      'commandValidations',
                      labForm.commandValidations.filter((_, n) => n !== i),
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
                    {lab.domainId || 'No domain'} · updated {formatDate(lab.updatedAt)}
                  </p>
                </div>
                <span className={lab.published ? 'status-green' : 'status-muted'}>
                  {lab.published ? 'Published' : 'Draft'}
                </span>
              </div>
              <p className="mt-3 text-sm text-fg-muted">{lab.notes || 'No notes.'}</p>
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
