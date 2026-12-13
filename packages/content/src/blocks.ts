/**
 * Markdown block lexer for the CKA content repository.
 *
 * The repository's Markdown is regular but not plain: exercise files mix ATX
 * headings, blockquote front matter, `<details>/<summary>` disclosure blocks,
 * fenced code blocks and nested ordered lists. This module turns a document into
 * a block tree that the exercise/mock-exam parsers can walk without re-scanning
 * raw lines.
 */

export interface ListItem {
  /** Raw marker, e.g. "1.", "a.", "-". */
  marker: string;
  /** Leading whitespace width, used for nesting. */
  indent: number;
  /** Inline Markdown text of the item. */
  text: string;
  /** Indented continuation lines folded into the item. */
  continuation: string[];
  children: ListItem[];
}

export type Block =
  | { kind: 'heading'; level: number; text: string; line: number }
  | { kind: 'fence'; lang: string; content: string; line: number }
  | { kind: 'quote'; lines: string[]; line: number }
  | { kind: 'details'; summary: string; blocks: Block[]; line: number }
  | { kind: 'list'; ordered: boolean; items: ListItem[]; line: number }
  | { kind: 'para'; lines: string[]; line: number }
  | { kind: 'table'; lines: string[]; line: number }
  | { kind: 'hr'; line: number };

const HEADING_RE = /^(#{1,6})\s+(.*?)\s*$/;
const FENCE_RE = /^\s*```+\s*([A-Za-z0-9_+#-]*)\s*$/;
const QUOTE_RE = /^\s*>/;
const DETAILS_OPEN_RE = /^\s*<details\b[^>]*>\s*$/i;
const DETAILS_CLOSE_RE = /^\s*<\/details\s*>\s*$/i;
const SUMMARY_RE = /^\s*<summary>(.*?)<\/summary>\s*$/i;
const LIST_RE = /^(\s*)(\d+[.)]|[a-z][.)]|[-*+])\s+(.*)$/;
const HR_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const TABLE_RE = /^\s*\|.*\|\s*$/;

/** True when a line would start a new block, used to terminate paragraphs. */
function startsBlock(line: string): boolean {
  return (
    HEADING_RE.test(line) ||
    FENCE_RE.test(line) ||
    QUOTE_RE.test(line) ||
    DETAILS_OPEN_RE.test(line) ||
    HR_RE.test(line) ||
    TABLE_RE.test(line) ||
    LIST_RE.test(line)
  );
}

class Cursor {
  lines: string[];
  i = 0;

  constructor(lines: string[]) {
    this.lines = lines;
  }

  peek(): string | undefined {
    return this.lines[this.i];
  }

  next(): string | undefined {
    return this.lines[this.i++];
  }

  done(): boolean {
    return this.i >= this.lines.length;
  }
}

/** Parse a Markdown document into a flat list of blocks. */
export function parseMarkdown(source: string): Block[] {
  return parseBlocks(new Cursor(source.replace(/\r\n/g, '\n').split('\n')));
}

function parseBlocks(cur: Cursor, stop?: (line: string) => boolean): Block[] {
  const blocks: Block[] = [];

  while (!cur.done()) {
    const line = cur.peek()!;
    if (line.trim() === '') {
      cur.i++;
      continue;
    }
    if (stop && stop(line)) break;

    if (DETAILS_OPEN_RE.test(line)) {
      blocks.push(parseDetails(cur));
      continue;
    }

    const fence = FENCE_RE.exec(line);
    if (fence) {
      blocks.push(parseFence(cur, fence[1] ?? ''));
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      blocks.push({
        kind: 'heading',
        level: heading[1]!.length,
        text: heading[2]!,
        line: cur.i + 1,
      });
      cur.i++;
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push({ kind: 'hr', line: cur.i + 1 });
      cur.i++;
      continue;
    }

    if (QUOTE_RE.test(line)) {
      blocks.push(parseQuote(cur));
      continue;
    }

    if (TABLE_RE.test(line)) {
      blocks.push(parseTable(cur));
      continue;
    }

    if (LIST_RE.test(line)) {
      blocks.push(parseList(cur));
      continue;
    }

    blocks.push(parseParagraph(cur, stop));
  }

  return blocks;
}

function parseFence(cur: Cursor, lang: string): Extract<Block, { kind: 'fence' }> {
  const line = cur.i + 1;
  cur.i++; // consume opening fence
  const body: string[] = [];
  while (!cur.done()) {
    const l = cur.peek()!;
    if (/^\s*```+\s*$/.test(l)) {
      cur.i++;
      break;
    }
    body.push(l);
    cur.i++;
  }
  return { kind: 'fence', lang: lang.toLowerCase(), content: body.join('\n'), line };
}

function parseQuote(cur: Cursor): Extract<Block, { kind: 'quote' }> {
  const line = cur.i + 1;
  const lines: string[] = [];
  while (!cur.done()) {
    const l = cur.peek()!;
    if (!QUOTE_RE.test(l)) break;
    lines.push(l.replace(/^\s*>\s?/, ''));
    cur.i++;
  }
  return { kind: 'quote', lines, line };
}

function parseTable(cur: Cursor): Extract<Block, { kind: 'table' }> {
  const line = cur.i + 1;
  const lines: string[] = [];
  while (!cur.done() && TABLE_RE.test(cur.peek()!)) {
    lines.push(cur.peek()!.trim());
    cur.i++;
  }
  return { kind: 'table', lines, line };
}

function parseDetails(cur: Cursor): Extract<Block, { kind: 'details' }> {
  const line = cur.i + 1;
  cur.i++; // consume <details>
  const inner: string[] = [];
  while (!cur.done() && !DETAILS_CLOSE_RE.test(cur.peek()!)) {
    inner.push(cur.peek()!);
    cur.i++;
  }
  if (!cur.done()) cur.i++; // consume </details>

  let summary = '';
  const body: string[] = [];
  for (const l of inner) {
    const m = SUMMARY_RE.exec(l);
    if (m && summary === '') {
      summary = m[1]!.trim();
      continue;
    }
    body.push(l);
  }

  return {
    kind: 'details',
    summary,
    blocks: parseBlocks(new Cursor(body)),
    line,
  };
}

function parseParagraph(cur: Cursor, stop?: (line: string) => boolean): Extract<Block, { kind: 'para' }> {
  const line = cur.i + 1;
  const lines: string[] = [];
  while (!cur.done()) {
    const l = cur.peek()!;
    if (l.trim() === '') break;
    if (lines.length > 0 && startsBlock(l)) break;
    if (stop && stop(l)) break;
    lines.push(l.trim());
    cur.i++;
  }
  return { kind: 'para', lines, line };
}

function parseList(cur: Cursor): Extract<Block, { kind: 'list' }> {
  const line = cur.i + 1;
  const root: ListItem[] = [];
  const stack: { indent: number; item: ListItem | null }[] = [{ indent: -1, item: null }];
  let lastItem: ListItem | null = null;

  while (!cur.done()) {
    const raw = cur.peek()!;
    if (raw.trim() === '') {
      const after = cur.lines[cur.i + 1];
      if (after !== undefined && (LIST_RE.test(after) || /^\s{2,}\S/.test(after))) {
        cur.i++;
        continue;
      }
      break;
    }

    const m = LIST_RE.exec(raw);
    if (!m) {
      // Indented continuation of the previous item.
      if (lastItem && /^\s{2,}\S/.test(raw)) {
        lastItem.continuation.push(raw.trim());
        cur.i++;
        continue;
      }
      break;
    }

    const indent = m[1]!.length;
    const item: ListItem = {
      marker: m[2]!,
      indent,
      text: m[3]!.trim(),
      continuation: [],
      children: [],
    };

    while (stack.length > 1 && indent <= stack[stack.length - 1]!.indent) stack.pop();
    const parent = stack[stack.length - 1]!;
    if (parent.item) parent.item.children.push(item);
    else root.push(item);

    stack.push({ indent, item });
    lastItem = item;
    cur.i++;
  }

  return { kind: 'list', ordered: /^\d/.test(root[0]?.marker ?? ''), items: root, line };
}

/** Flatten a block tree, tagging each block with its depth. */
export function flatten(blocks: Block[], depth = 0): { block: Block; depth: number }[] {
  const out: { block: Block; depth: number }[] = [];
  for (const block of blocks) {
    out.push({ block, depth });
    if (block.kind === 'details') out.push(...flatten(block.blocks, depth + 1));
  }
  return out;
}
