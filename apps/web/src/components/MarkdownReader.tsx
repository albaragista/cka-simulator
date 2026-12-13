import { useState, type ReactNode } from 'react';

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="my-3 overflow-hidden rounded-lg border border-ink-line bg-ink">
      <div className="flex items-center justify-between border-b border-ink-line px-3 py-1">
        <span className="font-mono text-[10px] uppercase tracking-wider text-ink-soft">
          {lang || 'snippet'}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          className="rounded px-1.5 py-0.5 font-mono text-[10px] text-inv-muted transition-colors hover:bg-white/5 hover:text-inv focus-visible:outline-2 focus-visible:outline-green"
        >
          {copied ? 'Copied ✓' : 'Copy'}
        </button>
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-[12px] leading-relaxed text-inv">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderInline(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const regex = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > last) {
      parts.push(text.slice(last, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(
        <strong key={key++} className="font-semibold text-inv">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(
        <code
          key={key++}
          className="rounded border border-ink-line bg-ink px-1.5 py-0.5 font-mono text-[12px] text-green"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('[')) {
      const closeBracket = token.indexOf(']');
      const label = token.slice(1, closeBracket);
      const href = token.slice(closeBracket + 2, -1);
      parts.push(
        <a
          key={key++}
          href={href}
          target="_blank"
          rel="noreferrer"
          className="text-green underline decoration-green/40 underline-offset-2 hover:decoration-green"
        >
          {label}
        </a>,
      );
    }
    last = match.index + token.length;
  }

  if (last < text.length) {
    parts.push(text.slice(last));
  }
  return parts;
}

export function MarkdownReader({ markdown }: { markdown: string }) {
  const lines = markdown.split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';

    // Fenced code block
    if (line.trim().startsWith('```')) {
      const lang = line.trim().slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
        codeLines.push(lines[i] ?? '');
        i++;
      }
      i++; // skip closing ```
      blocks.push(<CodeBlock key={key++} lang={lang} code={codeLines.join('\n')} />);
      continue;
    }

    // Image ![alt](url)
    const imgMatch = line.trim().match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
    if (imgMatch) {
      const alt = imgMatch[1] ?? '';
      const src = imgMatch[2] ?? '';
      blocks.push(
        <figure key={key++} className="my-4 overflow-hidden rounded-lg border border-ink-line bg-ink p-2">
          <img
            src={src}
            alt={alt}
            width={800}
            height={450}
            loading="lazy"
            className="mx-auto max-h-96 w-auto rounded object-contain"
          />
          {alt ? (
            <figcaption className="mt-2 text-center text-[11px] text-inv-muted">{alt}</figcaption>
          ) : null}
        </figure>,
      );
      i++;
      continue;
    }

    // Headings
    if (line.startsWith('### ')) {
      blocks.push(
        <h3 key={key++} className="mt-5 mb-2 text-[15px] font-semibold text-inv">
          {renderInline(line.slice(4))}
        </h3>,
      );
      i++;
      continue;
    }
    if (line.startsWith('## ')) {
      blocks.push(
        <h2 key={key++} className="mt-6 mb-2 border-b border-ink-line pb-1 text-[17px] font-semibold text-inv">
          {renderInline(line.slice(3))}
        </h2>,
      );
      i++;
      continue;
    }
    if (line.startsWith('# ')) {
      blocks.push(
        <h1 key={key++} className="mb-3 text-xl font-semibold text-inv">
          {renderInline(line.slice(2))}
        </h1>,
      );
      i++;
      continue;
    }

    // Blockquote
    if (line.startsWith('> ')) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? '').startsWith('> ')) {
        quoteLines.push((lines[i] ?? '').slice(2));
        i++;
      }
      blocks.push(
        <blockquote
          key={key++}
          className="my-3 rounded-r-lg border-l-2 border-green bg-ink/50 px-4 py-2.5 text-[13px] leading-relaxed text-inv-muted"
        >
          {renderInline(quoteLines.join(' '))}
        </blockquote>,
      );
      continue;
    }

    // Bullet list
    if (/^\s*[-*]\s+/.test(line)) {
      const listItems: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i] ?? '')) {
        listItems.push((lines[i] ?? '').replace(/^\s*[-*]\s+/, ''));
        i++;
      }
      blocks.push(
        <ul key={key++} className="my-2.5 list-disc space-y-1.5 pl-5 text-[13px] leading-relaxed text-inv-muted">
          {listItems.map((li, idx) => (
            <li key={idx}>{renderInline(li)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Empty line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Paragraph
    blocks.push(
      <p key={key++} className="my-2.5 text-[13.5px] leading-relaxed text-inv-muted">
        {renderInline(line)}
      </p>,
    );
    i++;
  }

  return <div>{blocks}</div>;
}

