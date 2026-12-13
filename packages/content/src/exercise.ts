/**
 * Exercise parser: turns `exercises/<NN-slug>/README.md` into a structured
 * Exercise record.
 *
 * Every exercise in the source repository follows the same skeleton, with a
 * handful of documented deviations (see `warnings` on each record and the
 * import report):
 *
 *   # Exercise NN — Title
 *   > Related: ...            (front matter, may be several blockquotes)
 *   lead paragraph
 *   ## Tasks | Lab Requirements | Setup | Context | Conventions
 *   ## Hints                  (<details><summary>Stuck? …</summary>)
 *   ## What tripped me up     (blockquotes)
 *   ## Key Learning
 *   ## Verify
 *   ## Cleanup
 *   <details><summary>Solution</summary> …
 */

import { parseMarkdown, type Block, type ListItem } from './blocks.ts';
import { links, stripInline } from './inline.ts';
import type {
  CodeBlock,
  Exercise,
  Gotcha,
  Hint,
  Requirement,
  Runnable,
  SectionKey,
  SectionRef,
} from './types.ts';

export interface ExerciseParseContext {
  id: string;
  sourcePath: string;
  relPath: string;
  /** Content repository root, used only for reporting. */
  bytes: number;
  /** Domain resolution callback (uses DOMAINS.md first, then front matter). */
  resolveDomain: (input: {
    number: number;
    frontMatterText: string;
    relatedAnchors: string[];
    haystack: string;
  }) => { domain: Exercise['domain']; source: Exercise['domainSource'] };
  /** Lab numbers the repo lists as supplemental. */
  supplementalLabs: Set<number>;
}

const SECTION_KEYS: [RegExp, SectionKey][] = [
  [/^tasks?\b/, 'tasks'],
  [/^hints?\b/, 'hints'],
  [/^verify/, 'verify'],
  [/^cleanup/, 'cleanup'],
  [/^(setup|lab-requirements)\b/, 'setup'],
  [/^what-tripped-me-up/, 'gotchas'],
  [/^key-learning/, 'key-learning'],
  [/^conventions/, 'conventions'],
  [/^context/, 'context'],
  [/^resources/, 'resources'],
  [/^diagnostic/, 'diagnostic'],
  [/^optional/, 'challenge'],
  [/^additional-real-exam-scenarios/, 'scenarios'],
  [/^(important|cni-troubleshooting|next-step|before-you-start)/, 'background'],
];

export function sectionKey(title: string): SectionKey {
  const n = title
    .toLowerCase()
    .replace(/[—–]/g, '-')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  for (const [re, key] of SECTION_KEYS) if (re.test(n)) return key;
  return 'other';
}

const REQUIREMENT_RULES: [RegExp, Requirement][] = [
  [/networkpolic(y|ies)|network policy/i, 'networkpolicy-cni'],
  [/metrics-server|kubectl top|metric-server/i, 'metrics-server'],
  [/ingress controller|ingress-nginx|nginx-ingress/i, 'ingress-controller'],
  [/gateway api|gatewayclass|httproute/i, 'gateway-api-crds'],
  [/\bhelm\b/i, 'helm'],
  [/kustomize/i, 'kustomize'],
  [/cri-dockerd|crictl|docker\.io|container runtime/i, 'container-runtime'],
  [/kubeadm/i, 'kubeadm'],
  [/audit[- ]log|audit policy/i, 'audit-logs'],
  [/ssh <node>|ssh worker|ssh control|systemctl|kubelet|\/etc\/kubernetes|\/var\/lib\/kubelet/i, 'node-access'],
  [
    /argocd|argo cd|argoproj|docs\.tigera\.io|raw\.githubusercontent|projectcalico|github\.com\/Mirantis/i,
    'internet',
  ],
  [/privileged:|hostPath|hostNetwork/i, 'privileged'],
];

/**
 * How each lab behaves on the disposable kind cluster this app provisions.
 * These are explicit, reviewable product decisions rather than guesses:
 * see the README "Known limitations" section for the reasoning.
 */
const RUNNABLE_OVERRIDES: Record<number, { runnable: Runnable; reason: string }> = {
  5: { runnable: 'requires-setup', reason: 'kind ships kindnet, which does not enforce NetworkPolicy; the backend must install a policy-capable CNI first.' },
  9: { runnable: 'not-on-kind', reason: 'kubeadm upgrade is a destructive, one-way operation and the lab explicitly says not to run it on kind.' },
  11: { runnable: 'requires-setup', reason: 'Needs the ability to stop kubelet and read audit logs on a node; drives through the `ssh <node>` wrapper.' },
  13: { runnable: 'requires-setup', reason: 'Needs Helm and an outbound connection to a chart repository.' },
  15: { runnable: 'requires-setup', reason: 'Needs Gateway API CRDs and a Gateway implementation installed in the cluster.' },
  16: { runnable: 'requires-setup', reason: 'Needs metrics-server for `kubectl top`/HPA metrics.' },
  18: { runnable: 'not-on-kind', reason: 'Installs a container runtime on the host; the kind node image already has one.' },
  19: { runnable: 'requires-setup', reason: 'Needs an Ingress controller deployed in the cluster.' },
  26: { runnable: 'not-on-kind', reason: 'Installs a container runtime on the host; the kind node image already has one.' },
  27: { runnable: 'not-on-kind', reason: 'Replacing the CNI of a running kind cluster breaks networking; kind already ships a CNI.' },
  28: { runnable: 'requires-setup', reason: 'kind ships kindnet, which does not enforce NetworkPolicy; the backend must install a policy-capable CNI first.' },
  29: { runnable: 'requires-setup', reason: 'Breaks the API server by pointing it at a wrong etcd endpoint; reproducible only through the node access wrapper.' },
  30: { runnable: 'not-on-kind', reason: 'Supplemental lab with no provided workload; the repository does not ship the service it modifies.' },
  31: { runnable: 'not-on-kind', reason: 'Supplemental lab requiring outbound internet and Argo CD CRDs.' },
};

function flattenList(items: ListItem[], prefix = ''): string[] {
  const out: string[] = [];
  for (const item of items) {
    out.push(`${prefix}${item.text}`);
    out.push(...item.continuation.map((l) => `${prefix}  ${l}`));
    if (item.children.length) out.push(...flattenList(item.children, `${prefix}  `));
  }
  return out;
}

function toCodeBlock(block: Extract<Block, { kind: 'fence' }>, role: CodeBlock['role'], section: string): CodeBlock {
  return {
    lang: block.lang || 'text',
    content: block.content,
    role,
    section,
  };
}

function proseFrom(blocks: Block[]): string[] {
  const out: string[] = [];
  for (const block of blocks) {
    if (block.kind === 'para' || block.kind === 'quote') out.push(...block.lines.map((l) => l.trim()));
    else if (block.kind === 'list') out.push(...flattenList(block.items).map((l) => l.trim()));
    else if (block.kind === 'table') out.push(...block.lines.map((l) => l.trim()));
  }
  return out.filter(Boolean);
}

function gotchasFrom(blocks: Block[]): Gotcha[] {
  const out: Gotcha[] = [];
  for (const block of blocks) {
    if (block.kind !== 'quote') continue;
    // A single quote block can hold several paragraphs separated by `>` lines.
    const paragraphs: string[][] = [];
    let current: string[] = [];
    for (const line of block.lines) {
      if (line.trim() === '') {
        if (current.length) paragraphs.push(current);
        current = [];
      } else {
        current.push(line.trim());
      }
    }
    if (current.length) paragraphs.push(current);

    for (let p = 0; p < paragraphs.length; p++) {
      const para = paragraphs[p]!;
      const head = para[0] ?? '';
      const m = /^\*\*(.+?)\*\*:?\s*(.*)$/.exec(head);
      if (m) {
        let body = [m[2]!, ...para.slice(1)].filter((s) => s !== '');
        // A paragraph that is only a bold title owns the next paragraph as its
        // body — the source often separates them with a bare `>` line.
        if (body.length === 0 && p + 1 < paragraphs.length) {
          const next = paragraphs[p + 1]!;
          if (!/^\*\*(.+?)\*\*/.test(next[0] ?? '')) {
            body = next.slice();
            p++; // consume the body paragraph
          }
        }
        out.push({ title: stripInline(m[1]!), body });
      } else {
        out.push({ body: para });
      }
    }
  }
  return out;
}

export function parseExercise(markdown: string, ctx: ExerciseParseContext): Exercise {
  const warnings: string[] = [];
  const blocks = parseMarkdown(markdown);

  // ---- H1 -----------------------------------------------------------------
  const h1 = blocks.find((b) => b.kind === 'heading' && b.level === 1) as
    | Extract<Block, { kind: 'heading' }>
    | undefined;
  if (!h1) warnings.push('No H1 heading found.');
  const rawTitle = h1?.text ?? ctx.id;
  const titleMatch = /^Exercise\s+(\d{1,2})\s*[—–-]\s*(.+)$/.exec(rawTitle);
  const number = titleMatch ? Number(titleMatch[1]) : Number(/^(\d{1,2})/.exec(ctx.id)?.[1] ?? 0);
  const title = titleMatch ? titleMatch[2]!.trim() : rawTitle.replace(/^Exercise\s+\d+\s*[—–-]?\s*/i, '').trim();
  if (!titleMatch) warnings.push(`H1 does not match "Exercise NN — Title": "${rawTitle}"`);
  const slug = ctx.id.replace(/^\d{1,2}-/, '');

  // ---- Sections -----------------------------------------------------------
  const sections: SectionRef[] = [];
  const preamble: Block[] = [];
  let current: { ref: SectionRef; blocks: Block[] } | null = null;
  const sectionBlocks: { ref: SectionRef; blocks: Block[] }[] = [];

  for (const block of blocks) {
    if (block.kind === 'heading' && block.level === 2) {
      const ref: SectionRef = { title: block.text, key: sectionKey(block.text), level: 2, line: block.line };
      sections.push(ref);
      current = { ref, blocks: [] };
      sectionBlocks.push(current);
      continue;
    }
    if (current) current.blocks.push(block);
    else preamble.push(block);
  }

  const byKey = (key: SectionKey) => sectionBlocks.filter((s) => s.ref.key === key);
  const blocksFor = (key: SectionKey) => byKey(key).flatMap((s) => s.blocks);

  // ---- Front matter -------------------------------------------------------
  const frontMatterBlocks = preamble.filter((b) => b.kind === 'quote') as Extract<Block, { kind: 'quote' }>[];
  const raw = frontMatterBlocks.flatMap((b) => b.lines);
  const frontMatterText = raw.join('\n');
  const fmLinks = links(frontMatterText);
  const difficulty = /\*\*(Easy|Medium|Hard)\*\*/i.exec(frontMatterText)?.[1] as
    | 'Easy'
    | 'Medium'
    | 'Hard'
    | undefined;
  const minutesMatch = /~?\s*(\d{1,3})\s*min\b/i.exec(frontMatterText);
  const statedDomain =
    /Domain:\s*([^|>\n]+)/i.exec(frontMatterText)?.[1]?.trim() ?? undefined;

  const relatedAnchors = fmLinks.map((l) => l.href);
  const { domain, source: domainSource } = ctx.resolveDomain({
    number,
    frontMatterText,
    relatedAnchors,
    haystack: `${ctx.id} ${rawTitle} ${frontMatterText} ${markdown.slice(0, 4000)}`,
  });

  const supplemental =
    /supplemental/i.test(frontMatterText) || ctx.supplementalLabs.has(number);
  if (supplemental && /supplemental/i.test(frontMatterText) && !ctx.supplementalLabs.has(number)) {
    warnings.push('Front matter marks this lab supplemental but DOMAINS.md does not list it.');
  }

  const summary =
    preamble
      .filter((b) => b.kind === 'para')
      .map((b) => (b as Extract<Block, { kind: 'para' }>).lines.join(' '))
      .join(' ')
      .trim() || '';

  // ---- Tasks --------------------------------------------------------------
  const taskSection = byKey('tasks');
  const tasks = taskSection.flatMap((s) =>
    s.blocks.filter((b): b is Extract<Block, { kind: 'list' }> => b.kind === 'list').flatMap((b) => b.items),
  );
  const taskText = flattenList(tasks);
  if (tasks.length === 0) warnings.push('No `## Tasks` list found.');

  // ---- Hints --------------------------------------------------------------
  const details = collectDetails(blocks);
  const hintDetails = details.filter((d) => /hint/i.test(d.summary));
  const solutionDetails = details.filter((d) => /solution/i.test(d.summary));
  if (solutionDetails.length === 0) warnings.push('No `<details><summary>Solution</summary>` block found.');
  if (solutionDetails.length > 1) warnings.push(`Found ${solutionDetails.length} solution blocks; using the first.`);

  const hintBullets: string[] = [];
  const hintProse: string[] = [];
  for (const d of hintDetails) {
    for (const block of d.blocks) {
      if (block.kind === 'list') hintBullets.push(...flattenList(block.items));
      else if (block.kind === 'para') hintProse.push(...block.lines);
    }
  }

  const hints: Hint[] = buildHintLadder(hintBullets, hintProse);

  const solutionSource = solutionDetails[0];
  const solutionProse = solutionSource ? proseFrom(solutionSource.blocks) : [];
  const solutionBlocks: CodeBlock[] = solutionSource
    ? solutionSource.blocks
        .filter((b): b is Extract<Block, { kind: 'fence' }> => b.kind === 'fence')
        .map((b) => toCodeBlock(b, 'solution', 'Solution'))
    : [];
  if (solutionSource) {
    // Lists become prose lines so nothing in the solution is dropped; tables
    // are reported because they need explicit handling in the review screen.
    const tables = solutionSource.blocks.filter((b) => b.kind === 'table');
    if (tables.length) warnings.push(`Solution contains ${tables.length} table block(s), rendered as prose.`);
  }

  // ---- Other sections -----------------------------------------------------
  const verifySections = byKey('verify');
  const combinedVerifyCleanup = verifySections.filter((s) => /cleanup/i.test(s.ref.title));

  const verifyBlocks = verifySections
    .flatMap((s) =>
      s.blocks
        .filter((b): b is Extract<Block, { kind: 'fence' }> => b.kind === 'fence')
        .map((b) => toCodeBlock(b, 'verify', s.ref.title)),
    );

  const cleanupBlocks = [
    ...byKey('cleanup').flatMap((s) =>
      s.blocks
        .filter((b): b is Extract<Block, { kind: 'fence' }> => b.kind === 'fence')
        .map((b) => toCodeBlock(b, 'cleanup', s.ref.title)),
    ),
    ...combinedVerifyCleanup.flatMap((s) =>
      s.blocks
        .filter((b): b is Extract<Block, { kind: 'fence' }> => b.kind === 'fence')
        .map((b) => toCodeBlock(b, 'cleanup', s.ref.title)),
    ),
  ];

  const setupSections = byKey('setup');
  const setupBlocks = setupSections.flatMap((s) =>
    s.blocks
      .filter((b): b is Extract<Block, { kind: 'fence' }> => b.kind === 'fence')
      .map((b) => toCodeBlock(b, 'setup', s.ref.title)),
  );
  const setupLines = setupSections.flatMap((s) =>
    s.blocks.flatMap((b) => (b.kind === 'list' ? flattenList(b.items) : b.kind === 'para' ? b.lines : [])),
  );

  // Gotchas live under `## What tripped me up` in most labs, but a few (e.g.
  // lab 12) put them as bold-titled callouts inside a `## Diagnostic` section,
  // so blockquotes from every section are collected, not just the named one.
  const gotchas = gotchasFrom(sectionBlocks.flatMap((s) => s.blocks));
  const keyLearning = blocksFor('key-learning').flatMap((b) => (b.kind === 'list' ? flattenList(b.items) : []));
  const conventions = blocksFor('conventions').flatMap((b) => (b.kind === 'list' ? flattenList(b.items) : []));
  const context = proseFrom(blocksFor('context'));
  const resources = blocksFor('resources').flatMap((b) => (b.kind === 'list' ? flattenList(b.items) : b.kind === 'para' ? b.lines : []));

  if (!byKey('verify').length) warnings.push('No `## Verify` section found.');
  if (cleanupBlocks.length === 0) warnings.push('No cleanup commands found (`## Cleanup` or combined section).');
  if (!byKey('gotchas').length) {
    warnings.push('No `## What tripped me up` section; gotchas may be under a differently named section.');
  }
  if (verifyBlocks.length === 0) warnings.push('`## Verify` contains no fenced code block.');

  // ---- Node / kind feasibility -------------------------------------------
  const requirements = detectRequirements(markdown);
  const override = RUNNABLE_OVERRIDES[number];
  let runnable: Runnable = override?.runnable ?? 'direct';
  let runnableReason = override?.reason;
  if (!override && /do not run this exercise on kind|not run on kind/i.test(markdown)) {
    runnable = 'not-on-kind';
    runnableReason = 'The lab itself warns against running on kind.';
  }
  if (number === 9 || number === 18 || number === 26 || number === 27) {
    runnable = 'not-on-kind';
  }

  return {
    id: ctx.id,
    number,
    slug,
    title,
    rawTitle,
    domain,
    domainName: '',
    domainWeight: 0,
    domainSource,
    countsTowardWeight: !supplemental,
    difficulty,
    estimatedMinutes: minutesMatch ? Number(minutesMatch[1]) : undefined,
    summary,
    frontMatter: {
      raw,
      links: fmLinks,
      relatedExercises: [...new Set(fmLinks.map((l) => Number(/(\d{1,2})/.exec(l.href.split('/').filter(Boolean).pop() ?? '')?.[1] ?? NaN)).filter((n) => Number.isFinite(n)))].sort((a, b) => a - b),
      difficulty,
      estimatedMinutes: minutesMatch ? Number(minutesMatch[1]) : undefined,
      statedDomain,
      supplemental,
    },
    sections,
    tasks,
    taskText,
    hints,
    solution: { summary: solutionSource?.summary ?? '', prose: solutionProse, blocks: solutionBlocks },
    gotchas,
    keyLearning,
    conventions,
    context,
    setupProse: setupLines,
    setupBlocks,
    verifyBlocks,
    cleanupBlocks,
    resources,
    runnable,
    runnableReason,
    requirements,
    sourcePath: ctx.relPath,
    sourceBytes: ctx.bytes,
    warnings,
    blocks,
  };
}

/**
 * The source repo gives one disclosure block of hints and one solution block.
 * The app needs a ladder, so the hint bullets are split into two rungs and the
 * solution is the final rung. All original bullets are preserved verbatim.
 */
function buildHintLadder(bullets: string[], prose: string[]): Hint[] {
  const rungs: Hint[] = [];
  if (bullets.length === 0 && prose.length === 0) return rungs;

  const split = bullets.length <= 1 ? bullets.length : Math.ceil(bullets.length / 2);
  const first = bullets.slice(0, split);
  const second = bullets.slice(split);

  rungs.push({
    level: 1,
    title: 'Hint 1 — Getting started',
    items: first.length ? first : prose,
    prose: first.length ? prose : [],
  });

  if (second.length) {
    rungs.push({ level: 2, title: 'Hint 2 — The details that matter', items: second, prose: [] });
  } else if (first.length || prose.length) {
    // Every lab must expose a two-rung ladder; some (e.g. lab 08) only ship a
    // single prose hint, so the second rung explains there is nothing more.
    rungs.push({
      level: 2,
      title: 'Hint 2 — No further hint',
      items: [],
      prose: ['There is no second hint for this lab — go straight to the full solution.'],
    });
  }

  return rungs;
}

function collectDetails(blocks: Block[]): Extract<Block, { kind: 'details' }>[] {
  const out: Extract<Block, { kind: 'details' }>[] = [];
  for (const block of blocks) {
    if (block.kind === 'details') {
      out.push(block);
      out.push(...collectDetails(block.blocks));
    }
  }
  return out;
}

export function detectRequirements(markdown: string): Requirement[] {
  const found = new Set<Requirement>();
  for (const [re, req] of REQUIREMENT_RULES) if (re.test(markdown)) found.add(req);
  return [...found];
}
