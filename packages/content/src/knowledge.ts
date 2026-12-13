/**
 * Parsers for the supporting knowledge documents: GRADING.md, EXAM_STRATEGY.md,
 * the cheatsheet, the troubleshooting playbook, DIAGNOSTICS.md, TEMPLATES.md,
 * skeletons/ and scripts/exam-setup.sh.
 *
 * These feed the tips engine, the in-app cheatsheet, and the terminal bootstrap.
 */

import { parseMarkdown, type Block } from './blocks.ts';
import { normalizeHeading, stripInline } from './inline.ts';
import { sectionKey } from './exercise.ts';
import type {
  ExamEnvironment,
  GradingRubric,
  KnowledgeDoc,
  Meta,
  TemplateEntry,
} from './types.ts';

export function parseKnowledgeDoc(id: string, path: string, markdown: string): KnowledgeDoc {
  const blocks = parseMarkdown(markdown);
  const h1 = blocks.find((b) => b.kind === 'heading' && b.level === 1) as
    | Extract<Block, { kind: 'heading' }>
    | undefined;
  const title = h1?.text ?? id;

  const intro: string[] = [];
  const sections: KnowledgeDoc['sections'] = [];
  let current: KnowledgeDoc['sections'][number] | null = null;

  for (const block of blocks) {
    if (block.kind === 'heading' && block.level === 1) continue;
    if (block.kind === 'heading' && block.level === 2) {
      current = {
        id: `${id}:${normalizeHeading(block.text)}`,
        title: block.text,
        key: sectionKey(block.text),
        blocks: [],
      };
      sections.push(current);
      continue;
    }
    if (current) current.blocks.push(block);
    else if (block.kind === 'para') intro.push(...block.lines);
    else if (block.kind === 'list') intro.push(...block.items.map((i) => i.text));
  }

  return { id, title, path, intro, sections };
}

/** Parse the per-exercise bands in GRADING.md. */
export function parseGrading(markdown: string): Meta['grading'] {
  const blocks = parseMarkdown(markdown);
  const scale: Meta['grading']['scale'] = [];
  const rubrics: GradingRubric[] = [];

  let current: GradingRubric | null = null;
  let currentBand: { label: string; items: string[] } | null = null;
  let inScale = false;

  for (const block of blocks) {
    if (block.kind === 'heading') {
      if (block.level === 2) {
        inScale = normalizeHeading(block.text).includes('grading-scale');
        current = null;
        currentBand = null;
      }
      if (block.level === 3) {
        const m = /^Exercise\s+(\d{1,2})\s*[—–-]\s*(.+)$/i.exec(block.text);
        if (m) {
          current = { exerciseNumber: Number(m[1]), title: m[2]!.trim(), bands: [] };
          rubrics.push(current);
          currentBand = null;
        } else {
          current = null;
        }
      }
      continue;
    }

    if (inScale && block.kind === 'table') {
      for (const row of block.lines) {
        const cells = row
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => stripInline(c.trim()));
        if (cells.length < 3 || /^-+$/.test(cells[0]!.replace(/\s/g, ''))) continue;
        if (/^score$/i.test(cells[0]!)) continue;
        scale.push({ score: cells[0]!, interpretation: cells[1]!, action: cells[2]! });
      }
      continue;
    }

    if (!current) continue;

    if (block.kind === 'para') {
      const rawText = block.lines.join(' ');
      const text = stripInline(rawText);
      // Check the failure threshold first: `**Below 5:** …` also looks like a
      // bold band label, but it is the "did not pass" note, not a band.
      if (/^below\s*\d/i.test(text)) {
        current.belowThreshold = text;
        currentBand = null;
        continue;
      }
      const band = /^\*\*(.+?)\*\*:?(.*)$/.exec(rawText);
      if (band) {
        const inline = stripCheckbox(stripInline(band[2]!.trim()));
        currentBand = { label: stripInline(band[1]!), items: inline ? [inline] : [] };
        current.bands.push(currentBand);
        continue;
      }
    }

    if (block.kind === 'list' && currentBand) {
      for (const item of block.items) {
        currentBand.items.push(stripCheckbox(item.text));
      }
    }
  }

  return { path: 'GRADING.md', scale, rubrics };
}

/** GRADING.md checklist items are written as `- [ ] …` / `- [x] …`. */
function stripCheckbox(text: string): string {
  return text.replace(/^\[[ xX]\]\s*/, '').trim();
}

/** Extract aliases and exported variables from scripts/exam-setup.sh. */
export function parseExamEnvironment(scriptPath: string, script: string): ExamEnvironment {
  const aliases: Record<string, string> = {};
  const exports: Record<string, string> = {};

  for (const rawLine of script.split('\n')) {
    const line = rawLine.trim();
    const alias = /^alias\s+([A-Za-z0-9_-]+)=(.*)$/.exec(line);
    if (alias) {
      aliases[alias[1]!] = alias[2]!.replace(/^['"]|['"]$/g, '');
      continue;
    }
    const exp = /^export\s+([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (exp) {
      exports[exp[1]!] = exp[2]!.replace(/^['"]|['"]$/g, '');
    }
  }

  return { scriptPath, aliases, exports, raw: script };
}

/** A skeleton manifest plus its `kind`/`apiVersion` for the templates browser. */
export function parseSkeleton(id: string, path: string, raw: string): TemplateEntry {
  const kind = /^kind:\s*([A-Za-z]+)\s*$/m.exec(raw)?.[1];
  const apiVersion = /^apiVersion:\s*(\S+)\s*$/m.exec(raw)?.[1];
  const heading = raw.match(/^#\s*(.+)$/m)?.[1]?.trim();
  return {
    id,
    title: heading ?? kind ?? id,
    path,
    kind: apiVersion && kind ? `${apiVersion} · ${kind}` : kind,
    raw,
  };
}

/**
 * Tips surfaced by the app, taken from the strategy guide, cheatsheet and
 * troubleshooting playbook so the wording stays faithful to the source repo.
 */
export function extractExamTips(strategy: KnowledgeDoc, troubleshooting: KnowledgeDoc): Meta['examTips'] {
  const beforeExam: string[] = [];
  const duringExam: string[] = [];
  const afterExam: string[] = [];

  const bucket = (title: string) => {
    const n = normalizeHeading(title);
    if (/before|prep|checklist|setup-first|first-60-seconds/.test(n)) return beforeExam;
    if (/during|time-management|workflow|approach|sequence|exam-workflow/.test(n)) return duringExam;
    if (/after|review|next|recommend/.test(n)) return afterExam;
    return null;
  };

  for (const doc of [strategy, troubleshooting]) {
    for (const section of doc.sections) {
      const target = bucket(section.title);
      if (!target) continue;
      for (const block of section.blocks) {
        if (block.kind === 'list') {
          for (const item of block.items) {
            const text = stripInline(item.text);
            if (text && !text.startsWith('[')) target.push(text);
          }
        } else if (block.kind === 'para') {
          const text = stripInline(block.lines.join(' '));
          if (text.length > 20) target.push(text);
        }
      }
    }
  }

  return { beforeExam, duringExam, afterExam };
}
