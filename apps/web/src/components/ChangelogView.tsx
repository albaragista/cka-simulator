import { useEffect, useState, type ReactNode } from 'react';
import { getChangelog } from '../lib/api.ts';

function renderInline(text: string): ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g);
  return parts.map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**')) {
      return (
        <strong key={i} className="font-semibold text-slate-100">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith('`') && part.endsWith('`')) {
      return (
        <code key={i} className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-xs text-sky-300">
          {part.slice(1, -1)}
        </code>
      );
    }
    const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
    if (linkMatch) {
      return (
        <a
          key={i}
          href={linkMatch[2]}
          target="_blank"
          rel="noreferrer"
          className="text-sky-400 underline decoration-sky-400/40 hover:text-sky-300"
        >
          {linkMatch[1]}
        </a>
      );
    }
    return part;
  });
}

function badgeClass(label: string): string {
  const key = label.trim().toLowerCase();
  if (key === 'added') return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30';
  if (key === 'changed') return 'bg-sky-500/15 text-sky-300 border-sky-500/30';
  if (key === 'fixed') return 'bg-amber-500/15 text-amber-300 border-amber-500/30';
  if (key === 'removed') return 'bg-rose-500/15 text-rose-300 border-rose-500/30';
  return 'bg-slate-800 text-slate-300 border-slate-700';
}

function renderChangelog(markdown: string): ReactNode[] {
  const lines = markdown.split(/\r?\n/);
  const nodes: ReactNode[] = [];
  let bullets: string[] = [];

  const flushBullets = (keyPrefix: string) => {
    if (bullets.length === 0) return;
    nodes.push(
      <ul key={`${keyPrefix}-ul`} className="ml-4 list-disc space-y-1.5 text-sm text-slate-300">
        {bullets.map((b, idx) => (
          <li key={idx} className="leading-relaxed">
            {renderInline(b)}
          </li>
        ))}
      </ul>,
    );
    bullets = [];
  };

  lines.forEach((raw, idx) => {
    const line = raw.trim();
    if (!line) {
      flushBullets(`line-${idx}`);
      return;
    }
    if (line.startsWith('- ')) {
      bullets.push(line.slice(2));
      return;
    }
    flushBullets(`line-${idx}`);

    if (line.startsWith('# ')) {
      nodes.push(
        <h2 key={idx} className="text-lg font-semibold text-slate-100">
          {line.slice(2)}
        </h2>,
      );
    } else if (line.startsWith('## ')) {
      nodes.push(
        <h3 key={idx} className="mt-5 border-b border-slate-800 pb-2 text-base font-semibold text-slate-100">
          {line.slice(3)}
        </h3>,
      );
    } else if (line.startsWith('### ')) {
      const label = line.slice(4);
      nodes.push(
        <div key={idx} className="mt-4 mb-2">
          <span className={`inline-block rounded border px-2 py-0.5 text-xs font-medium ${badgeClass(label)}`}>
            {label}
          </span>
        </div>,
      );
    } else {
      nodes.push(
        <p key={idx} className="text-sm leading-relaxed text-slate-400">
          {renderInline(line)}
        </p>,
      );
    }
  });

  flushBullets('end');
  return nodes;
}

export function ChangelogView() {
  const [content, setContent] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    getChangelog()
      .then((res) => {
        if (!cancelled) {
          setContent(res.content);
          setError(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load changelog');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (loading) {
    return (
      <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-6 text-sm text-slate-400">
        Loading changelog...
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-lg border border-rose-800/60 bg-rose-950/30 p-6 text-sm text-rose-200">
        {error}
      </div>
    );
  }

  return (
    <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-900/60 p-6">
      {renderChangelog(content)}
    </div>
  );
}
