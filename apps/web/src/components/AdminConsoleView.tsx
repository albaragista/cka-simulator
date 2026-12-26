import { useEffect, useState } from 'react';

type AdminData = { users?: Array<{ email: string; role: string | null; banned: boolean }>; labs?: Array<{ title: string; published: boolean }>; activity?: unknown[] };

export function AdminConsoleView() {
  const [data, setData] = useState<AdminData>({});
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    Promise.all(['/api/admin/users', '/api/admin/labs', '/api/admin/activity'].map((url) => fetch(url, { credentials: 'include' }).then((r) => { if (!r.ok) throw new Error(`Admin request failed (${r.status})`); return r.json(); })))
      .then(([users, labs, activity]) => { if (!cancelled) setData({ users: users.users, labs: labs.labs, activity: activity.activity }); })
      .catch((cause: unknown) => { if (!cancelled) setError(cause instanceof Error ? cause.message : 'Admin request failed'); });
    return () => { cancelled = true; };
  }, []);
  return <div className="space-y-5" data-testid="admin-console">
    {error ? <div role="alert" className="rounded-lg border border-red-400/40 bg-red-500/10 p-4 text-sm text-red-200">{error}</div> : null}
    <div className="grid gap-4 sm:grid-cols-3">
      <div className="rounded-lg border border-ink-line bg-ink-2 p-4"><div className="text-xs uppercase text-inv-muted">Users</div><div className="mt-2 text-2xl">{data.users?.length ?? '—'}</div></div>
      <div className="rounded-lg border border-ink-line bg-ink-2 p-4"><div className="text-xs uppercase text-inv-muted">Labs</div><div className="mt-2 text-2xl">{data.labs?.length ?? '—'}</div></div>
      <div className="rounded-lg border border-ink-line bg-ink-2 p-4"><div className="text-xs uppercase text-inv-muted">Activity rows</div><div className="mt-2 text-2xl">{data.activity?.length ?? '—'}</div></div>
    </div>
    <div className="rounded-lg border border-ink-line bg-ink-2 p-4"><h3 className="mb-3 text-sm font-semibold">User approval and management</h3>{data.users?.map((u) => <div key={u.email} className="flex justify-between border-t border-ink-line py-2 text-sm"><span>{u.email}</span><span className="text-inv-muted">{u.banned ? 'banned' : u.role ?? 'pending'}</span></div>)}</div>
  </div>;
}
