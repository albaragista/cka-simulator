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

type User = { id: string; email: string; name?: string | null; role: string | null; emailVerified?: boolean; accessStatus?: 'pending' | 'approved' | 'banned'; banned: boolean; createdAt?: string };
type Lab = { id: string; title: string; description: string | null; domain: string | null; metadata?: unknown; published: boolean; updatedAt?: string };
type CanonicalLab = { sourceLabId: string; number: number; source: { title: string; domain: string }; effective: Record<string, unknown> | null; override: { id: string; title: string; description?: string | null; domain?: string | null; published: boolean; archived?: boolean; metadata?: unknown } | null };

const ADMIN_TABS = [
  ['people', 'People & access'],
  ['canonical', 'Canonical learner labs'],
  ['clusters', 'Clusters'],
  ['terminal', 'Controlled terminal override'],
] as const;
type AdminTab = (typeof ADMIN_TABS)[number][0];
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

type CanonicalEditorProps = {
  form: CanonicalLabForm;
  setField: <K extends keyof CanonicalLabForm>(key: K, value: CanonicalLabForm[K]) => void;
  onSubmit: (event: FormEvent) => void;
  onCancel: () => void;
  saving: boolean;
};

const asRecord = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {};
const textValue = (value: unknown): string => typeof value === 'string' ? value : '';

export function LegacyCanonicalEditor({ form, setField, onSubmit, onCancel, saving }: CanonicalEditorProps) {
  const setSolution = (patch: Record<string, unknown>) => setField('solution', { ...asRecord(form.solution), ...patch });
  const solution = asRecord(form.solution);
  const solutionProse = Array.isArray(solution.prose) ? solution.prose.map(textValue) : [];
  const solutionBlocks = Array.isArray(solution.blocks) ? solution.blocks : [];
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/60 p-4 sm:p-8" role="presentation">
      <form onSubmit={onSubmit} role="dialog" aria-modal="true" aria-labelledby="canonical-editor-title" className="w-full max-w-4xl space-y-3 rounded-card border border-ink-line bg-ink-2 p-4 shadow-2xl sm:p-6">
        <header className="flex items-start justify-between gap-4 border-b border-ink-line pb-4"><div><p className="text-xs text-fg-muted">Canonical learner lab</p><h3 id="canonical-editor-title" className="text-lg font-semibold">Edit effective content</h3></div><button type="button" className="admin-action" onClick={onCancel}>Close</button></header>
        <details open className="rounded-chip border border-ink-line bg-ink p-3"><summary className="cursor-pointer font-medium">Overview <span className="text-xs font-normal text-fg-muted">title, domain, description, materials</span></summary><div className="mt-3 grid gap-3 md:grid-cols-2"><label className="text-sm">Title<input aria-label="Canonical lab title" className="admin-input" value={form.title} onChange={(e) => setField('title', e.target.value)} /></label><label className="text-sm">Domain<select aria-label="Canonical lab domain" className="admin-input" value={form.domain} onChange={(e) => setField('domain', e.target.value as CanonicalLabForm['domain'])}><option value="">Choose a CKA domain</option>{ADMIN_LAB_DOMAINS.map((d) => <option key={d} value={d}>{DOMAIN_NAME[d]}</option>)}</select></label><label className="text-sm md:col-span-2">Description<textarea aria-label="Canonical lab description" className="admin-input min-h-16" value={form.description} onChange={(e) => setField('description', e.target.value)} /></label><label className="text-sm md:col-span-2">Materials, one per line<textarea aria-label="Canonical lab materials" className="admin-input min-h-16" value={form.materials.join('\n')} onChange={(e) => setField('materials', e.target.value.split('\n'))} /></label></div></details>
        <details open className="rounded-chip border border-ink-line bg-ink p-3"><summary className="cursor-pointer font-medium">Tasks <span className="text-xs font-normal text-fg-muted">ordered learner instructions</span></summary><div className="mt-3 space-y-2"><ol className="space-y-2">{form.taskSteps.map((step, i) => <li key={i} className="flex items-center gap-2"><span className="w-6 shrink-0 text-center text-xs font-semibold text-accent">{i + 1}</span><input aria-label={`Canonical task ${i + 1}`} className="admin-input !mt-0 flex-1" value={step} onChange={(e) => setField('taskSteps', form.taskSteps.map((x, n) => n === i ? e.target.value : x))} /><button type="button" className="admin-action !px-2" aria-label={`Move task ${i + 1} up`} disabled={!i} onClick={() => { const next = [...form.taskSteps]; [next[i - 1], next[i]] = [next[i]!, next[i - 1]!]; setField('taskSteps', next); }}>↑</button><button type="button" className="admin-action !px-2" aria-label={`Move task ${i + 1} down`} disabled={i === form.taskSteps.length - 1} onClick={() => { const next = [...form.taskSteps]; [next[i], next[i + 1]] = [next[i + 1]!, next[i]!]; setField('taskSteps', next); }}>↓</button><button type="button" className="admin-action danger !px-2" aria-label={`Remove task ${i + 1}`} onClick={() => setField('taskSteps', form.taskSteps.filter((_, n) => n !== i))}>×</button></li>)}</ol><button type="button" className="admin-action" onClick={() => setField('taskSteps', [...form.taskSteps, ''])}>Add task</button></div></details>
        <details className="rounded-chip border border-ink-line bg-ink p-3"><summary className="cursor-pointer font-medium">Hints &amp; full solution <span className="text-xs font-normal text-fg-muted">solution-facing content only</span></summary><div className="mt-3 space-y-4"><div><div className="mb-2 flex items-center justify-between"><h4 className="text-sm font-medium">Progressive hints</h4><button type="button" className="admin-action" onClick={() => setField('hints', [...form.hints, { level: form.hints.length + 1, title: '', items: [], prose: [] }])}>Add hint</button></div>{form.hints.map((hint, i) => { const row = asRecord(hint); const items = Array.isArray(row.items) ? row.items.map(textValue) : []; return <div key={i} className="mb-2 grid gap-2 rounded border border-ink-line p-2 sm:grid-cols-[auto_1fr]"><span className="pt-2 text-xs text-fg-muted">{i + 1}</span><div className="space-y-2"><input aria-label={`Hint ${i + 1} title`} className="admin-input !mt-0" placeholder="Hint title" value={textValue(row.title)} onChange={(e) => setField('hints', form.hints.map((x, n) => n === i ? { ...row, level: i + 1, title: e.target.value } : x))} /><textarea aria-label={`Hint ${i + 1} content`} className="admin-input min-h-14" placeholder="One hint item per line" value={items.join('\n')} onChange={(e) => setField('hints', form.hints.map((x, n) => n === i ? { ...row, level: i + 1, items: e.target.value.split('\n') } : x))} /><button type="button" className="admin-action danger" onClick={() => setField('hints', form.hints.filter((_, n) => n !== i))}>Remove hint</button></div></div>; })}</div><label className="text-sm">Solution summary<textarea aria-label="Solution summary" className="admin-input min-h-16" value={textValue(solution.summary)} onChange={(e) => setSolution({ summary: e.target.value })} /></label><label className="text-sm">Solution prose, one paragraph per line<textarea aria-label="Solution prose" className="admin-input min-h-16" value={solutionProse.join('\n')} onChange={(e) => setSolution({ prose: e.target.value.split('\n') })} /></label><div><h4 className="mb-2 text-sm font-medium">Solution code blocks</h4>{solutionBlocks.map((block, i) => { const row = asRecord(block); return <div key={i} className="mb-2 grid gap-2 sm:grid-cols-[7rem_1fr_auto]"><input aria-label={`Solution block language ${i + 1}`} className="admin-input !mt-0" value={textValue(row.lang)} onChange={(e) => setSolution({ blocks: solutionBlocks.map((x, n) => n === i ? { ...asRecord(x), lang: e.target.value } : x) })} /><textarea aria-label={`Solution block content ${i + 1}`} className="admin-input !mt-0 min-h-16 font-mono text-xs" value={textValue(row.content)} onChange={(e) => setSolution({ blocks: solutionBlocks.map((x, n) => n === i ? { ...asRecord(x), content: e.target.value } : x) })} /><button type="button" className="admin-action danger" onClick={() => setSolution({ blocks: solutionBlocks.filter((_, n) => n !== i) })}>Remove</button></div>; })}<button type="button" className="admin-action" onClick={() => setSolution({ blocks: [...solutionBlocks, { lang: 'bash', content: '' }] })}>Add solution block</button></div></div></details>
        <details className="rounded-chip border border-ink-line bg-ink p-3"><summary className="cursor-pointer font-medium">Verification evidence / Verification commands <span className="text-xs font-normal text-fg-muted">structured command evidence; gradeable rows are explicitly included in grading</span></summary><div className="mt-3 space-y-2">{form.verificationCommands.map((row, i) => <div key={`command-${i}`} className="grid gap-2 rounded border border-ink-line p-2 sm:grid-cols-[1fr_1fr_1fr_7rem_auto]"><input aria-label={`Verification command ${i + 1}`} className="admin-input !mt-0" placeholder="kubectl command" value={row.command} onChange={(e) => setField('verificationCommands', form.verificationCommands.map((x, n) => n === i ? { ...x, command: e.target.value } : x))} /><input aria-label={`Verification expected output ${i + 1}`} className="admin-input !mt-0" placeholder="Expected output" value={row.expectedOutput ?? ''} onChange={(e) => setField('verificationCommands', form.verificationCommands.map((x, n) => n === i ? { ...x, expectedOutput: e.target.value } : x))} /><input aria-label={`Verification expected pattern ${i + 1}`} className="admin-input !mt-0" placeholder="Expected pattern" value={row.pattern ?? ''} onChange={(e) => setField('verificationCommands', form.verificationCommands.map((x, n) => n === i ? { ...x, pattern: e.target.value } : x))} /><input aria-label={`Verification command ${i + 1} exit code`} className="admin-input !mt-0" inputMode="numeric" placeholder="Exit code" value={row.exitStatus ?? 0} onChange={(e) => { const value = e.target.value.trim(); setField('verificationCommands', form.verificationCommands.map((x, n) => n === i ? { ...x, exitStatus: value === '' ? undefined : Number(value) } : x)); }} /><label className="flex items-center gap-2 text-xs text-fg-muted"><input aria-label={`Verification command ${i + 1} gradeable`} type="checkbox" checked={row.gradeable !== false} onChange={(e) => setField('verificationCommands', form.verificationCommands.map((x, n) => n === i ? { ...x, gradeable: e.target.checked } : x))} /> Gradeable</label><button type="button" className="admin-action danger" onClick={() => setField('verificationCommands', form.verificationCommands.filter((_, n) => n !== i))}>Remove</button></div>)}<button type="button" className="admin-action" onClick={() => setField('verificationCommands', [...form.verificationCommands, { command: '', expectedOutput: '', exitStatus: 0, gradeable: true }])}>Add verification command</button></div></details>
        <details className="rounded-chip border border-ink-line bg-ink p-3"><summary className="cursor-pointer font-medium">Actionable checks <span className="text-xs font-normal text-fg-muted">only these explicit rows are graded</span></summary><div className="mt-3 space-y-2">{form.actionableChecks.map((check, i) => { const row = asRecord(check); return <div key={i} className="grid gap-2 rounded border border-ink-line p-2 sm:grid-cols-[1fr_1fr_1fr_1fr_7rem_auto]"><input aria-label={`Actionable check ${i + 1} title`} className="admin-input !mt-0" placeholder="Check title" value={textValue(row.title)} onChange={(e) => setField('actionableChecks', form.actionableChecks.map((x, n) => n === i ? { ...row, title: e.target.value } : x))} /><input aria-label={`Actionable check ${i + 1} command`} className="admin-input !mt-0" placeholder="Check command" value={textValue(row.command)} onChange={(e) => setField('actionableChecks', form.actionableChecks.map((x, n) => n === i ? { ...row, command: e.target.value } : x))} /><input aria-label={`Actionable check ${i + 1} expected output`} className="admin-input !mt-0" placeholder="Expected output" value={textValue(row.expectedOutput)} onChange={(e) => setField('actionableChecks', form.actionableChecks.map((x, n) => n === i ? { ...row, expectedOutput: e.target.value } : x))} /><input aria-label={`Actionable check ${i + 1} pattern`} className="admin-input !mt-0" placeholder="Pattern" value={textValue(row.pattern)} onChange={(e) => setField('actionableChecks', form.actionableChecks.map((x, n) => n === i ? { ...row, pattern: e.target.value } : x))} /><input aria-label={`Actionable check ${i + 1} exit code`} className="admin-input !mt-0" inputMode="numeric" placeholder="Exit code" value={typeof row.exitStatus === 'number' ? row.exitStatus : 0} onChange={(e) => { const value = e.target.value.trim(); setField('actionableChecks', form.actionableChecks.map((x, n) => n === i ? { ...row, exitStatus: value === '' ? undefined : Number(value) } : x)); }} /><button type="button" className="admin-action danger" onClick={() => setField('actionableChecks', form.actionableChecks.filter((_, n) => n !== i))}>Remove</button></div>; })}<button type="button" className="admin-action" onClick={() => setField('actionableChecks', [...form.actionableChecks, { title: '', command: '', expectedOutput: '', pattern: '', exitStatus: 0 }])}>Add actionable check</button></div></details>
        <details className="rounded-chip border border-ink-line bg-ink p-3"><summary className="cursor-pointer font-medium">Setup &amp; cleanup <span className="text-xs font-normal text-fg-muted">optional learner environment text and blocks</span></summary><div className="mt-3 grid gap-3 md:grid-cols-2"><label className="text-sm">Setup prose, one line per paragraph<textarea aria-label="Setup prose" className="admin-input min-h-16" value={form.setupProse.join('\n')} onChange={(e) => setField('setupProse', e.target.value.split('\n'))} /></label><CodeBlockEditor label="Setup blocks" blocks={form.setupBlocks} setBlocks={(blocks) => setField('setupBlocks', blocks)} /><CodeBlockEditor label="Cleanup blocks" blocks={form.cleanupBlocks} setBlocks={(blocks) => setField('cleanupBlocks', blocks)} /></div></details>
        <details className="rounded-chip border border-ink-line bg-ink p-3"><summary className="cursor-pointer font-medium">References</summary><div className="mt-3 space-y-2">{form.references.map((row, i) => <div key={i} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]"><input aria-label={`Reference label ${i + 1}`} className="admin-input !mt-0" placeholder="Label" value={row.label} onChange={(e) => setField('references', form.references.map((x, n) => n === i ? { ...x, label: e.target.value } : x))} /><input aria-label={`Reference text ${i + 1}`} className="admin-input !mt-0" placeholder="Reference text" value={row.url} onChange={(e) => setField('references', form.references.map((x, n) => n === i ? { ...x, url: e.target.value } : x))} /><button type="button" className="admin-action danger" onClick={() => setField('references', form.references.filter((_, n) => n !== i))}>Remove</button></div>)}<button type="button" className="admin-action" onClick={() => setField('references', [...form.references, { label: '', url: '' }])}>Add reference</button></div></details>
        <footer className="flex justify-end gap-2 border-t border-ink-line pt-4"><button type="button" className="admin-action" onClick={onCancel}>Cancel</button><button className="admin-action primary" disabled={saving}>{saving ? 'Saving…' : 'Save changes'}</button></footer>
      </form>
    </div>
  );
}

function CanonicalEditor({ form, setField, onSubmit, onCancel, saving }: CanonicalEditorProps) {
  type Tab = 'overview' | 'tasks' | 'grading' | 'references' | 'setup';
  const [tab, setTab] = useState<Tab>('overview');
  const [verificationJson, setVerificationJson] = useState(() => JSON.stringify(form.verificationCommands.map((row) => ({ ...row, expectedExitCode: row.exitStatus ?? 0 })), null, 2));
  const [actionableJson, setActionableJson] = useState(() => JSON.stringify(form.actionableChecks, null, 2));
  const [jsonErrors, setJsonErrors] = useState<Record<string, string>>({});
  const tabs: Array<[Tab, string]> = [['overview', 'Overview'], ['tasks', `Tasks ${form.taskSteps.length}`], ['grading', `Verification & grading (${form.verificationCommands.length}/${form.actionableChecks.length})`], ['references', `References ${form.references.length}`], ['setup', 'Setup & cleanup']];
  const parseRows = (text: string, field: 'verification' | 'actionable') => {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!Array.isArray(parsed)) throw new Error(`${field} must be a JSON array.`);
      if (field === 'verification') {
        setField('verificationCommands', parsed.map((item) => {
          const row = asRecord(item);
          const expectedExitCode = typeof row.expectedExitCode === 'number' ? row.expectedExitCode : typeof row.exitStatus === 'number' ? row.exitStatus : 0;
          return { ...row, command: textValue(row.command), exitStatus: expectedExitCode } as CanonicalLabForm['verificationCommands'][number];
        }));
      } else {
        setField('actionableChecks', parsed);
      }
      setJsonErrors((old) => { const next = { ...old }; delete next[field]; return next; });
    } catch (error) {
      setJsonErrors((old) => ({ ...old, [field]: error instanceof Error ? error.message : 'Invalid JSON.' }));
    }
  };
  const updateJson = (field: 'verification' | 'actionable', value: string) => { field === 'verification' ? setVerificationJson(value) : setActionableJson(value); parseRows(value, field); };
  const formatJson = (field: 'verification' | 'actionable') => {
    const value = field === 'verification' ? verificationJson : actionableJson;
    try { const formatted = JSON.stringify(JSON.parse(value), null, 2); updateJson(field, formatted); } catch { /* parseRows already reports the readable error */ }
  };
  const resetJson = () => { const v = JSON.stringify(form.verificationCommands.map((row) => ({ ...row, expectedExitCode: row.exitStatus ?? 0 })), null, 2); const a = JSON.stringify(form.actionableChecks, null, 2); setVerificationJson(v); setActionableJson(a); setJsonErrors({}); };
  const append = (field: 'verification' | 'actionable') => {
    const current = field === 'verification' ? form.verificationCommands : form.actionableChecks;
    const next = [...current, field === 'verification' ? { id: `client-verification-${Date.now()}`, title: 'Verification check', command: '', expectedOutput: '', pattern: '', flags: '', expectedExitCode: 0, exitStatus: 0, gradeable: true, provenance: 'admin' } : { checkId: `client-actionable-${Date.now()}`, title: 'Actionable check', command: '', expectedOutput: '', pattern: '', flags: '', expectedExitCode: 0, gradeable: true, provenance: 'admin' }];
    const text = JSON.stringify(next, null, 2); field === 'verification' ? setVerificationJson(text) : setActionableJson(text); parseRows(text, field);
  };
  const removeLast = (field: 'verification' | 'actionable') => {
    const current = field === 'verification' ? form.verificationCommands : form.actionableChecks;
    const text = JSON.stringify(current.slice(0, -1).map((row) => field === 'verification' ? { ...asRecord(row), expectedExitCode: typeof asRecord(row).exitStatus === 'number' ? asRecord(row).exitStatus : 0 } : row), null, 2); field === 'verification' ? setVerificationJson(text) : setActionableJson(text); parseRows(text, field);
  };
  const jsonEditor = (field: 'verification' | 'actionable', label: string, value: string) => <div className="space-y-2">
    <div className="flex flex-wrap items-center justify-between gap-2"><label className="text-sm font-medium" htmlFor={`${field}-json`}>{label}</label><div className="flex gap-2"><button type="button" className="admin-action" aria-label={`Add ${field} item`} onClick={() => append(field)}>+</button><button type="button" className="admin-action" aria-label={`Remove last ${field} item`} disabled={(field === 'verification' ? form.verificationCommands.length : form.actionableChecks.length) === 0} onClick={() => removeLast(field)}>−</button><button type="button" className="admin-action" aria-label={`Format ${field} JSON`} onClick={() => formatJson(field)}>Format JSON</button></div></div>
    <textarea id={`${field}-json`} aria-label={label} className="admin-input min-h-72 w-full font-mono text-xs" spellCheck={false} value={value} onChange={(event) => updateJson(field, event.target.value)} />
    <p className="text-xs text-fg-muted">JSON array; add/remove controls use schema defaults and preserve stable IDs, provenance, grading fields, and evidence-only state.</p>
    {jsonErrors[field] ? <p role="alert" className="text-sm text-critical">{jsonErrors[field]}</p> : null}
  </div>;
  return <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/60 p-2 sm:p-8" role="presentation">
    <form onSubmit={(event) => { event.preventDefault(); if (!Object.keys(jsonErrors).length) onSubmit(event); }} role="dialog" aria-modal="true" aria-labelledby="canonical-editor-title" className="w-full max-w-5xl space-y-4 rounded-card border border-ink-line bg-ink-2 p-3 shadow-2xl sm:p-6">
      <header className="flex items-start justify-between gap-4 border-b border-ink-line pb-4"><div><p className="text-xs text-fg-muted">Canonical learner lab</p><h3 id="canonical-editor-title" className="text-lg font-semibold">Edit effective content</h3></div><button type="button" className="admin-action" onClick={onCancel}>Close</button></header>
      <div role="tablist" aria-label="Canonical lab editor sections" className="flex gap-1 overflow-x-auto border-b border-ink-line pb-2">{tabs.map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={tab === id} aria-controls={`canonical-panel-${id}`} className={`admin-action whitespace-nowrap ${tab === id ? 'primary' : ''}`} onClick={() => setTab(id)}>{label}</button>)}</div>
      <section id={`canonical-panel-${tab}`} role="tabpanel" tabIndex={0} aria-label={tabs.find(([id]) => id === tab)?.[1]} className="min-h-72">
        {tab === 'overview' ? <div className="grid gap-3 md:grid-cols-2"><label className="text-sm">Title<input aria-label="Canonical lab title" className="admin-input" value={form.title} onChange={(e) => setField('title', e.target.value)} /></label><label className="text-sm">Domain<select aria-label="Canonical lab domain" className="admin-input" value={form.domain} onChange={(e) => setField('domain', e.target.value as CanonicalLabForm['domain'])}><option value="">Choose a CKA domain</option>{ADMIN_LAB_DOMAINS.map((d) => <option key={d} value={d}>{DOMAIN_NAME[d]}</option>)}</select></label><label className="text-sm md:col-span-2">Description<textarea aria-label="Canonical lab description" className="admin-input min-h-20" value={form.description} onChange={(e) => setField('description', e.target.value)} /></label><label className="text-sm md:col-span-2">Materials<textarea aria-label="Canonical lab materials" className="admin-input min-h-20" value={form.materials.join('\n')} onChange={(e) => setField('materials', e.target.value.split('\n'))} /></label></div> : null}
        {tab === 'tasks' ? <div><ol className="space-y-2">{form.taskSteps.map((step, i) => <li key={i} className="flex items-center gap-2"><span className="w-6 text-center text-xs text-accent">{i + 1}</span><input aria-label={`Canonical task ${i + 1}`} className="admin-input !mt-0 flex-1" value={step} onChange={(e) => setField('taskSteps', form.taskSteps.map((x, n) => n === i ? e.target.value : x))} /><button type="button" className="admin-action" aria-label={`Move task ${i + 1} up`} disabled={!i} onClick={() => { const next = [...form.taskSteps]; [next[i - 1], next[i]] = [next[i]!, next[i - 1]!]; setField('taskSteps', next); }}>↑</button><button type="button" className="admin-action" aria-label={`Move task ${i + 1} down`} disabled={i === form.taskSteps.length - 1} onClick={() => { const next = [...form.taskSteps]; [next[i], next[i + 1]] = [next[i + 1]!, next[i]!]; setField('taskSteps', next); }}>↓</button><button type="button" className="admin-action danger" aria-label={`Remove task ${i + 1}`} onClick={() => setField('taskSteps', form.taskSteps.filter((_, n) => n !== i))}>Remove</button></li>)}</ol><button type="button" className="admin-action mt-3" onClick={() => setField('taskSteps', [...form.taskSteps, ''])}>Add task</button></div> : null}
        {tab === 'grading' ? <div className="space-y-8">{jsonEditor('verification', 'Verification JSON', verificationJson)}{jsonEditor('actionable', 'Actionable checks JSON', actionableJson)}<button type="button" className="admin-action" onClick={resetJson}>Reset JSON to server content</button></div> : null}
        {tab === 'references' ? <div className="space-y-2">{form.references.map((row, i) => <div key={i} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]"><input aria-label={`Reference label ${i + 1}`} className="admin-input !mt-0" placeholder="Label" value={row.label} onChange={(e) => setField('references', form.references.map((x, n) => n === i ? { ...x, label: e.target.value } : x))} /><input aria-label={`Reference text ${i + 1}`} className="admin-input !mt-0" placeholder="Reference text" value={row.url} onChange={(e) => setField('references', form.references.map((x, n) => n === i ? { ...x, url: e.target.value } : x))} /><button type="button" className="admin-action danger" onClick={() => setField('references', form.references.filter((_, n) => n !== i))}>Remove</button></div>)}<button type="button" className="admin-action" onClick={() => setField('references', [...form.references, { label: '', url: '' }])}>Add reference</button></div> : null}
        {tab === 'setup' ? <div className="grid gap-3 md:grid-cols-2"><label className="text-sm">Setup prose<textarea aria-label="Setup prose" className="admin-input min-h-32" value={form.setupProse.join('\n')} onChange={(e) => setField('setupProse', e.target.value.split('\n'))} /></label><label className="text-sm">Cleanup blocks JSON<textarea aria-label="Cleanup blocks JSON" className="admin-input min-h-32 font-mono text-xs" value={JSON.stringify(form.cleanupBlocks, null, 2)} onChange={(e) => { try { const parsed = JSON.parse(e.target.value); if (Array.isArray(parsed)) setField('cleanupBlocks', parsed); } catch { /* preserve text only through valid JSON */ } }} /></label></div> : null}
      </section>
      <footer className="flex flex-wrap justify-end gap-2 border-t border-ink-line pt-4"><button type="button" className="admin-action" onClick={onCancel}>Cancel</button><button className="admin-action primary" disabled={saving || Object.keys(jsonErrors).length > 0}>{saving ? 'Saving…' : 'Save changes'}</button></footer>
    </form>
  </div>;
}

function CodeBlockEditor({ label, blocks, setBlocks }: { label: string; blocks: unknown[]; setBlocks: (blocks: unknown[]) => void }) {
  return <div className="text-sm"><h4 className="mb-2 font-medium">{label}</h4>{blocks.map((block, i) => { const row = asRecord(block); return <div key={i} className="mb-2 grid gap-2 sm:grid-cols-[6rem_1fr_auto]"><input aria-label={`${label} ${i + 1} language`} className="admin-input !mt-0" value={textValue(row.lang)} onChange={(e) => setBlocks(blocks.map((x, n) => n === i ? { ...asRecord(x), lang: e.target.value } : x))} /><textarea aria-label={`${label} ${i + 1} content`} className="admin-input !mt-0 min-h-16 font-mono text-xs" value={textValue(row.content)} onChange={(e) => setBlocks(blocks.map((x, n) => n === i ? { ...asRecord(x), content: e.target.value } : x))} /><button type="button" className="admin-action danger" onClick={() => setBlocks(blocks.filter((_, n) => n !== i))}>Remove</button></div>; })}<button type="button" className="admin-action" onClick={() => setBlocks([...blocks, { lang: 'bash', content: '' }])}>Add block</button></div>;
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
  const [overrideForm, setOverrideForm] = useState({ sessionId: '', command: '', blockReason: '', adminReason: '' });
  const [overrideResult, setOverrideResult] = useState<{ token?: string; expiresAt?: string } | null>(null);
  const [activeAdminTab, setActiveAdminTab] = useState<AdminTab>('people');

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
  };

  const setCanonicalField = <K extends keyof CanonicalLabForm>(key: K, value: CanonicalLabForm[K]) => {
    setCanonicalForm((old) => ({ ...old, [key]: value }));
  };

  const submitCanonical = async (event: FormEvent) => {
    event.preventDefault();
    const errors = validateCanonicalLab(canonicalForm);
    if (errors.length) { setError(errors.join(' ')); return; }
    if (editingCanonical === null) return;
    await mutate(
      `canonical-${editingCanonical}`,
      () => request(`/api/admin/canonical-labs/${editingCanonical}/override`, { method: 'POST', body: JSON.stringify(buildCanonicalLabPayload(canonicalForm)) }),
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

      <div className="rounded-card border border-ink-line bg-ink-2 p-2 sm:p-3" data-testid="admin-top-level-navigation">
        <div role="tablist" aria-label="Admin Console sections" className="flex min-w-0 gap-1 overflow-x-auto border-b border-ink-line pb-2">
          {ADMIN_TABS.map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              id={`admin-tab-${id}`}
              aria-selected={activeAdminTab === id}
              aria-controls={`admin-panel-${id}`}
              tabIndex={activeAdminTab === id ? 0 : -1}
              className={`admin-action shrink-0 whitespace-nowrap ${activeAdminTab === id ? 'primary' : ''}`}
              onClick={() => setActiveAdminTab(id)}
              onKeyDown={(event) => {
                const index = ADMIN_TABS.findIndex(([tabId]) => tabId === id);
                const nextIndex = event.key === 'ArrowRight' ? (index + 1) % ADMIN_TABS.length : event.key === 'ArrowLeft' ? (index - 1 + ADMIN_TABS.length) % ADMIN_TABS.length : event.key === 'Home' ? 0 : event.key === 'End' ? ADMIN_TABS.length - 1 : -1;
                if (nextIndex < 0) return;
                event.preventDefault();
                const nextId = ADMIN_TABS[nextIndex]![0];
                setActiveAdminTab(nextId);
                requestAnimationFrame(() => document.getElementById(`admin-tab-${nextId}`)?.focus());
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div id={`admin-panel-${activeAdminTab}`} role="tabpanel" aria-labelledby={`admin-tab-${activeAdminTab}`} tabIndex={0} className="min-w-0 space-y-6">
      {activeAdminTab === 'people' ? <>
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
                      {!user.banned && user.role === 'lab_approved' ? (
                        <button
                          type="button"
                          className="admin-action"
                          onClick={() => void mutate(
                            `approval-email-${user.id}`,
                            async () => {
                              const result = await request<{ notificationStatus?: string; notificationError?: string }>(`/api/admin/users/${encodeURIComponent(user.id)}/approval-notification`, { method: 'POST', body: JSON.stringify({}) });
                              if (result.notificationStatus !== 'sent') throw new Error(result.notificationError || 'Approval email could not be sent.');
                              return result;
                            },
                            'Approval email sent.',
                          )}
                        >
                          Resend approval email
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

      <div className="grid gap-6 xl:grid-cols-2">
        <section aria-labelledby="activity-heading" className="rounded-card border border-ink-line bg-ink-2 p-4 sm:p-5">
          <h3 id="activity-heading" className="mb-3 text-base font-semibold">Recent activity</h3>
          <ul className="divide-y divide-ink-line">
            {data.activity.slice(0, 20).map((item) => (
              <li key={item.id || `${item.action}-${item.createdAt}`} className="py-3 text-sm">
                <div>{item.action.replaceAll('_', ' ')}</div>
                <div className="text-xs text-fg-muted">{item.targetType || 'system'} {item.targetId || ''} · {formatDate(item.createdAt)}</div>
              </li>
            ))}
          </ul>
          {data.activity.length === 0 ? <p className="text-sm text-fg-muted">No activity yet.</p> : null}
        </section>
      </div>
      </> : null}

      {activeAdminTab === 'canonical' ? <>
      <section aria-labelledby="canonical-labs-heading" className="rounded-card border border-ink-line bg-ink-2 p-4 sm:p-5">
        <div className="mb-4">
          <h3 id="canonical-labs-heading" className="text-base font-semibold">Canonical learner labs</h3>
          <p className="text-sm text-fg-muted">Effective learner-facing labs. Overrides are database-backed, audited, and never modify repository Markdown.</p>
        </div>
        <div className="divide-y divide-ink-line rounded-chip border border-ink-line bg-ink">
          {data.canonicalLabs.map((lab) => {
            const archived = Boolean(lab.override?.archived) || !lab.override?.published;
            return <article key={lab.sourceLabId} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3" data-testid={`canonical-lab-${lab.number}`}>
              <div className="min-w-0"><div className="flex flex-wrap items-center gap-2"><span className="text-xs font-semibold text-accent">Lab {lab.number}</span><h4 className="truncate font-medium">{lab.effective && typeof lab.effective.title === 'string' ? lab.effective.title : lab.source.title}</h4><span className="status-muted">Source {lab.sourceLabId}</span><span className={lab.override ? 'status-green' : 'status-muted'}>{lab.override ? 'Override' : 'Baseline'}</span><span className={lab.override?.published && !lab.override?.archived ? 'status-green' : 'status-muted'}>{lab.override?.published && !lab.override?.archived ? 'Published' : 'Archived'}</span></div><p className="mt-1 truncate text-xs text-fg-muted">{lab.effective && typeof lab.effective.summary === 'string' ? lab.effective.summary : 'Repository baseline; no override yet.'}</p></div>
              <div className="flex shrink-0 gap-2"><button type="button" className="admin-action primary" onClick={() => editCanonicalLab(lab)}>{lab.override ? 'Edit' : 'Create override'}</button>{lab.override ? <button type="button" className="admin-action" onClick={() => archiveCanonical(lab, !archived)}>{archived ? 'Unarchive' : 'Archive'}</button> : null}</div>
            </article>;
          })}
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
      </> : null}

      {activeAdminTab === 'clusters' ? <>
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

      <section aria-labelledby="infra-heading" className="rounded-card border border-ink-line bg-ink-2 p-4 sm:p-5">
        <h3 id="infra-heading" className="mb-1 text-base font-semibold">Infrastructure · read only</h3>
        <p className="mb-3 text-sm text-fg-muted">No write controls are available for cloud resources or learner state here.</p>
        <div className="space-y-2 text-sm">
          <div className="flex justify-between gap-3"><span>Tracked data keys</span><span>{data.resources.length}</span></div>
          <div className="flex justify-between gap-3"><span>AWS integration</span><span>{data.awsResources.available ? 'Available (read only)' : 'Unavailable'}</span></div>
          {data.awsResources.reason ? <p className="text-xs text-fg-muted">{data.awsResources.reason}</p> : null}
        </div>
      </section>
      </> : null}

      {activeAdminTab === 'terminal' ? <section aria-labelledby="override-heading" className="rounded-card border border-ink-line bg-ink-2 p-4 sm:p-5">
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
      </section> : null}
      </div>

      {editingCanonical !== null ? <CanonicalEditor form={canonicalForm} setField={setCanonicalField} onSubmit={(event) => void submitCanonical(event)} onCancel={() => { setEditingCanonical(null); setCanonicalForm(emptyCanonicalLabForm); }} saving={busy?.startsWith('canonical-') ?? false} /> : null}
    </div>
  );
}
