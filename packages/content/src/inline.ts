/** Inline Markdown helpers shared by the exercise and mock-exam parsers. */

const LINK_RE = /\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const CODE_SPAN_RE = /`([^`]+)`/g;
const BOLD_RE = /\*\*([^*]+)\*\*/g;
const PLACEHOLDER_RE = /<([A-Za-z][A-Za-z0-9_.<>-]*)>/g;

export interface Link {
  label: string;
  href: string;
}

export function links(md: string): Link[] {
  const out: Link[] = [];
  for (const m of md.matchAll(LINK_RE)) out.push({ label: m[1]!, href: m[2]! });
  return out;
}

export function codeSpans(md: string): string[] {
  return [...md.matchAll(CODE_SPAN_RE)].map((m) => m[1]!);
}

/**
 * Angle-bracket tokens such as `<node>` or `<payments-api-pod>`.
 * Fenced bash blocks legitimately contain these, so they must never be treated
 * as HTML and stripped.
 */
export function placeholders(md: string): string[] {
  return [...md.matchAll(PLACEHOLDER_RE)]
    .map((m) => m[0]!)
    .filter((token) => !/^<\/?(?:details|summary|br|code|b|i|em|strong|p|div|span)\b/i.test(token));
}

/** Strip inline Markdown for plain-text consumers (search, analytics, tips). */
export function stripInline(md: string): string {
  return md
    .replace(LINK_RE, '$1')
    .replace(CODE_SPAN_RE, '$1')
    .replace(BOLD_RE, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Tabs for comparisons of headings and list text. */
export function normalizeHeading(text: string): string {
  return stripInline(text)
    .toLowerCase()
    .replace(/[—–]/g, '-')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** GitHub-style anchor slug, used to resolve `README.md#domain-...` links. */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s/g, '-');
}

/** Extract `NN` from ids like "01-pod-basics" or titles like "Exercise 12 — …". */
export function exerciseNumberFromId(id: string): number | null {
  const m = /^(\d{1,2})\b/.exec(id);
  return m ? Number(m[1]) : null;
}
