/**
 * Mock exam parser.
 *
 * `MOCK-EXAM-0N.md` holds 15 `## Question N: Title` sections, each with prose,
 * one or more lists ("Your task:", "Requirements:") and a `**Time: N minutes**`
 * footer. The matching `MOCK-EXAM-0N-SOLUTIONS.md` holds `## Solution N: …`
 * sections. The source does not state a domain per question, so domains are
 * resolved from a curated map that follows the CKA curriculum, with a keyword
 * fallback; the report calls this out explicitly.
 */

import { parseMarkdown, type Block, type ListItem } from './blocks.ts';
import { codeSpans, stripInline } from './inline.ts';
import { inferDomain } from './domains.ts';
import type { CodeBlock, DomainId, DomainSource, MockExam, MockQuestion } from './types.ts';

/**
 * Curated question -> domain mapping. The mocks do not label domains, so this
 * follows the CKA curriculum groupings used in DOMAINS.md.
 */
const QUESTION_DOMAINS: Record<number, Record<number, DomainId>> = {
  1: {
    1: 'troubleshooting',
    2: 'services-networking',
    3: 'cluster-architecture',
    4: 'cluster-architecture',
    5: 'storage',
    6: 'services-networking',
    7: 'workloads-scheduling',
    8: 'services-networking',
    9: 'workloads-scheduling',
    10: 'workloads-scheduling',
    11: 'cluster-architecture',
    12: 'workloads-scheduling',
    13: 'troubleshooting',
    14: 'troubleshooting',
    15: 'workloads-scheduling',
  },
  2: {
    1: 'services-networking',
    2: 'workloads-scheduling',
    3: 'workloads-scheduling',
    4: 'workloads-scheduling',
    5: 'troubleshooting',
    6: 'workloads-scheduling',
    7: 'workloads-scheduling',
    8: 'services-networking',
    9: 'workloads-scheduling',
    10: 'cluster-architecture',
    11: 'workloads-scheduling',
    12: 'cluster-architecture',
    13: 'cluster-architecture',
    14: 'storage',
    15: 'workloads-scheduling',
  },
};

const COMMAND_RE = /^(kubectl|k|helm|kubeadm|etcdctl|docker|kustomize|crictl)\b/;

export function parseMockExam(questionsMd: string, number: number): MockExam {
  const warnings: string[] = [];
  const blocks = parseMarkdown(questionsMd);

  const h1 = blocks.find((b) => b.kind === 'heading' && b.level === 1) as
    | Extract<Block, { kind: 'heading' }>
    | undefined;
  const rawTitle = h1?.text ?? `Mock Exam 0${number}`;
  const title = rawTitle;
  const kubernetesVersion = /\(Kubernetes\s+([\d.]+)\)/.exec(rawTitle)?.[1];

  const intro: string[] = [];
  const questions: MockQuestion[] = [];

  let currentQuestion: { number: number; title: string; blocks: Block[]; line: number } | null = null;

  for (const block of blocks) {
    if (block.kind === 'heading' && block.level === 1) continue;

    if (block.kind === 'heading' && block.level === 2) {
      const m = /^Question\s+(\d{1,2})\s*[:\-—]\s*(.+)$/i.exec(block.text);
      if (m) {
        currentQuestion = { number: Number(m[1]), title: m[2]!.trim(), blocks: [], line: block.line };
        questions.push({
          number: currentQuestion.number,
          id: `q${currentQuestion.number}`,
          title: currentQuestion.title,
          domain: 'workloads-scheduling',
          domainSource: 'inferred' as DomainSource,
          points: 0,
          prompt: [],
          taskSteps: [],
          contextCommands: [],
          solution: null,
          sourcePath: '',
          warnings: [],
        });
        continue;
      }
      currentQuestion = null; // "End of Mock Exam NN" and other trailing sections
      continue;
    }

    if (currentQuestion) currentQuestion.blocks.push(block);
    else if (block.kind === 'para') intro.push(...block.lines);
    else if (block.kind === 'list') intro.push(...block.items.map((i) => i.text));
  }

  const questionBlocks = collectQuestions(blocks);
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!;
    const src = questionBlocks.get(q.number) ?? [];
    const prompt: string[] = [];
    const taskSteps: ListItem[] = [];
    let timeBudget: number | undefined;

    for (const block of src) {
      if (block.kind === 'para') {
        const text = block.lines.join(' ');
        const time = /\*\*Time:\s*(\d{1,3})\s*minutes?\*\*/i.exec(text);
        if (time) {
          timeBudget = Number(time[1]);
          const rest = text.replace(time[0], '').trim();
          if (rest) prompt.push(rest);
          continue;
        }
        prompt.push(...block.lines);
      } else if (block.kind === 'list') {
        taskSteps.push(...block.items);
      } else if (block.kind === 'quote') {
        prompt.push(...block.lines);
      }
    }

    const haystack = `${q.title} ${prompt.join(' ')} ${taskSteps.map((t) => t.text).join(' ')}`;
    const curated = QUESTION_DOMAINS[number]?.[q.number];
    q.domain = curated ?? inferDomain(haystack);
    q.domainSource = curated ? 'domains.md' : 'inferred';
    if (!curated) {
      q.warnings.push('Domain inferred from keywords; the source does not state one.');
    }
    q.timeBudgetMinutes = timeBudget;
    if (timeBudget === undefined) q.warnings.push('No `**Time: N minutes**` footer found.');
    q.prompt = prompt;
    q.taskSteps = taskSteps;
    q.contextCommands = [...new Set([...codeSpans(haystack)].filter((c) => COMMAND_RE.test(c.trim())))];
    if (q.taskSteps.length === 0) {
      // Some questions (e.g. mock 2 q4) are written as prose only, with no
      // numbered list. Split the prompt into sentence-level steps so the UI
      // still has a checklist, and record that the split was derived.
      q.taskSteps = synthesizeSteps(prompt);
      if (q.taskSteps.length > 0) {
        q.warnings.push('No task list found; steps derived from the prompt prose.');
      } else {
        q.warnings.push('No task list found for this question.');
      }
    }
  }

  const totalTime = questions.reduce((sum, q) => sum + (q.timeBudgetMinutes ?? 0), 0);
  for (const q of questions) {
    q.points =
      q.timeBudgetMinutes && totalTime > 0
        ? Math.round((q.timeBudgetMinutes / totalTime) * 1000) / 10
        : Math.round((100 / Math.max(questions.length, 1)) * 10) / 10;
  }

  const durationMinutes = Number(/Duration:\s*(\d{1,3})\s*minutes/i.exec(intro.join('\n'))?.[1] ?? 120);
  const questionCount = Number(/Questions:\s*(\d{1,3})/i.exec(intro.join('\n'))?.[1] ?? questions.length);
  const passingScore = Number(/Passing Score:\s*(\d{1,3})\s*%/i.exec(intro.join('\n'))?.[1] ?? 66);

  if (questions.length !== questionCount) {
    warnings.push(`Header says ${questionCount} questions; parsed ${questions.length}.`);
  }

  return {
    id: `mock-${number}`,
    number,
    title,
    kubernetesVersion,
    durationMinutes,
    questionCount,
    passingScore,
    intro,
    questions,
    warnings,
  };
}

/**
 * Turn prose paragraphs into checklist steps by splitting on sentence
 * boundaries. Used only when a question ships no numbered list.
 */
function synthesizeSteps(prompt: string[]): ListItem[] {
  const steps: ListItem[] = [];
  for (const paragraph of prompt) {
    for (const sentence of paragraph.split(/(?<=[.!?])\s+(?=[A-Z`])/)) {
      const text = sentence.trim();
      if (text) steps.push({ marker: '-', indent: 0, text, continuation: [], children: [] });
    }
  }
  return steps;
}

function collectQuestions(blocks: Block[]): Map<number, Block[]> {
  const out = new Map<number, Block[]>();
  let currentNumber: number | null = null;
  for (const block of blocks) {
    if (block.kind === 'heading' && block.level === 2) {
      const m = /^Question\s+(\d{1,2})\s*[:\-—]/i.exec(block.text);
      currentNumber = m ? Number(m[1]) : null;
      if (currentNumber !== null) out.set(currentNumber, out.get(currentNumber) ?? []);
      continue;
    }
    if (block.kind === 'heading') continue;
    if (currentNumber !== null) out.get(currentNumber)!.push(block);
  }
  return out;
}

export interface SolutionSection {
  number: number;
  title: string;
  prose: string[];
  blocks: CodeBlock[];
}

export function parseMockSolutions(markdown: string): Map<number, SolutionSection> {
  const blocks = parseMarkdown(markdown);
  const out = new Map<number, SolutionSection>();
  let current: SolutionSection | null = null;

  for (const block of blocks) {
    if (block.kind === 'heading' && block.level === 2) {
      const m = /^Solution\s+(\d{1,2})\s*[:\-—]\s*(.+)$/i.exec(block.text);
      if (m) {
        current = { number: Number(m[1]), title: m[2]!.trim(), prose: [], blocks: [] };
        out.set(current.number, current);
      } else {
        current = null;
      }
      continue;
    }
    if (!current) continue;
    if (block.kind === 'para' || block.kind === 'quote') {
      current.prose.push(...block.lines.map((l) => stripInline(l)).filter(Boolean));
    } else if (block.kind === 'fence') {
      current.blocks.push({ lang: block.lang || 'text', content: block.content, role: 'solution', section: `Solution ${current.number}` });
    } else if (block.kind === 'list') {
      current.prose.push(...block.items.map((i) => `- ${i.text}`));
    }
  }

  return out;
}

export function attachSolutions(exam: MockExam, solutions: Map<number, SolutionSection>): void {
  for (const q of exam.questions) {
    const sol = solutions.get(q.number);
    if (!sol) {
      q.warnings.push('No matching solution section found.');
      continue;
    }
    q.solution = { prose: sol.prose, blocks: sol.blocks };
  }
}
