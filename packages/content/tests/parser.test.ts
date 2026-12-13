/**
 * Parser tests.
 *
 * Two kinds of coverage:
 *  1. Fixtures — inline Markdown that reproduces the awkward real-world shapes
 *     (em-dash titles, nested letter lists, heredocs, several `<details>`
 *     blocks, inline `<placeholders>`), so failures point at a specific rule.
 *  2. The real content submodule — asserted against the actual repository so a
 *     change in the source format is caught.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { parseMarkdown } from '../src/blocks.ts';
import { parseDomains, parseStudyGuide, expandLabNumbers, readmeDomainAnchors } from '../src/domains.ts';
import { parseExercise } from '../src/exercise.ts';
import { parseMockExam, parseMockSolutions, attachSolutions } from '../src/mockExam.ts';
import { parseGrading, parseExamEnvironment, parseSkeleton } from '../src/knowledge.ts';
import { parseRepository } from '../src/index.ts';
import { stripInline } from '../src/inline.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const CONTENT_ROOT = join(REPO_ROOT, 'vendor/CKA-Certified-Kubernetes-Administrator');
const hasContent = existsSync(join(CONTENT_ROOT, 'DOMAINS.md'));

const resolver = () => ({ domain: 'workloads-scheduling' as const, source: 'inferred' as const });
const ctx = (id: string, markdown: string) => ({
  id,
  relPath: `exercises/${id}/README.md`,
  sourcePath: `exercises/${id}/README.md`,
  bytes: Buffer.byteLength(markdown, 'utf8'),
  resolveDomain: resolver,
  supplementalLabs: new Set<number>(),
});

// ---------------------------------------------------------------------------
// Block lexer
// ---------------------------------------------------------------------------

test('lexer: headings, fences, quotes, lists and nested details', () => {
  const md = [
    '# Title',
    '',
    '> quoted line',
    '> second line',
    '',
    '```bash',
    'echo hello',
    '```',
    '',
    '- one',
    '  - nested',
    '- two',
    '',
    '<details>',
    '<summary>Solution</summary>',
    '',
    '```yaml',
    'kind: Pod',
    '```',
    '',
    '</details>',
  ].join('\n');

  const blocks = parseMarkdown(md);
  const kinds = blocks.map((b) => b.kind);
  assert.deepEqual(kinds, ['heading', 'quote', 'fence', 'list', 'details']);

  const list = blocks[3];
  assert.ok(list);
  assert.equal(list.kind, 'list');
  if (list.kind === 'list') {
    assert.equal(list.items.length, 2);
    assert.equal(list.items[0]!.children.length, 1);
    assert.equal(list.items[0]!.children[0]!.text, 'nested');
  }

  const details = blocks[4];
  assert.ok(details);
  assert.equal(details.kind, 'details');
  if (details.kind === 'details') {
    assert.equal(details.summary, 'Solution');
    assert.equal(details.blocks.length, 1);
  }
});

test('lexer: keeps angle-bracket placeholders inside fenced code', () => {
  const md = ['```bash', 'k delete pod static-web-<node-name>', '```'].join('\n');
  const blocks = parseMarkdown(md);
  const fence = blocks[0];
  assert.ok(fence);
  assert.equal(fence.kind, 'fence');
  if (fence.kind === 'fence') {
    assert.match(fence.content, /<node-name>/);
  }
});

test('lexer: terminates paragraphs at list boundaries', () => {
  const md = ['Some prose', '1. first', '2. second'].join('\n');
  const blocks = parseMarkdown(md);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ['para', 'list'],
  );
});

// ---------------------------------------------------------------------------
// Exercise parser
// ---------------------------------------------------------------------------

function fixtureExercise(): string {
  return [
    '# Exercise 07 — Static Pods',
    '',
    '> **Medium** | ~15 min | Domain: Workloads & Scheduling (15%)',
    '>',
    '> Related: [Pod skeleton](../../skeletons/pod.yaml) | [Exercise 10](../10-static-pod/)',
    '',
    'Lead paragraph explaining the lab.',
    '',
    '## Tasks',
    '',
    '1. Create a namespace called `exercise-07`',
    '2. Create a pod named `web` with:',
    '   - Image: `nginx:1.27`',
    '   - Labels: `app=web`',
    '3. Verify the pod is running',
    '',
    '## Hints',
    '',
    '<details>',
    '<summary>Stuck? Click to reveal hints</summary>',
    '',
    '- Use `k run` to generate YAML',
    '- Add resources under `spec.containers[].resources`',
    '- `k label pod` adds labels',
    '',
    '</details>',
    '',
    '## What tripped me up',
    '',
    '> **Namespace trap**',
    '>',
    '> I forgot `-n exercise-07` and got zero points.',
    '',
    '## Verify',
    '',
    '```bash',
    '# Pod should be Running',
    'k get pod web -n exercise-07',
    '```',
    '',
    '## Cleanup',
    '',
    '```bash',
    'k delete ns exercise-07',
    '```',
    '',
    '<details>',
    '<summary>Solution</summary>',
    '',
    '```bash',
    'k create ns exercise-07',
    '```',
    '',
    'Edit `pod.yaml`:',
    '',
    '```yaml',
    'apiVersion: v1',
    'kind: Pod',
    '```',
    '',
    'Remember:',
    '- drain first',
    '- uncordon after',
    '',
    '</details>',
  ].join('\n');
}

test('exercise: parses title, front matter, tasks, hints and solution', () => {
  const md = fixtureExercise();
  const ex = parseExercise(md, ctx('07-static-pods', md));

  assert.equal(ex.number, 7);
  assert.equal(ex.title, 'Static Pods');
  assert.equal(ex.slug, 'static-pods');
  assert.equal(ex.summary, 'Lead paragraph explaining the lab.');
  assert.equal(ex.frontMatter.statedDomain, 'Workloads & Scheduling (15%)');
  assert.equal(ex.frontMatter.difficulty, 'Medium');
  assert.equal(ex.frontMatter.estimatedMinutes, 15);
  assert.deepEqual(ex.frontMatter.relatedExercises, [10]);

  // Tasks include nested children.
  assert.equal(ex.tasks.length, 3);
  assert.equal(ex.tasks[1]!.children.length, 2);
  assert.equal(ex.taskText.length, 5);

  // Hint ladder: two rungs derived from three bullets, then the solution.
  assert.equal(ex.hints.length, 2);
  assert.equal(ex.hints[0]!.items.length, 2);
  assert.equal(ex.hints[1]!.items.length, 1);

  assert.equal(ex.verifyBlocks.length, 1);
  assert.equal(ex.verifyBlocks[0]!.role, 'verify');
  assert.equal(ex.cleanupBlocks.length, 1);
  assert.equal(ex.solution.blocks.length, 2);
  assert.deepEqual(
    ex.solution.blocks.map((b) => b.lang),
    ['bash', 'yaml'],
  );
  // The trailing "Remember:" list is preserved as prose, not dropped.
  assert.ok(ex.solution.prose.some((l) => l === 'drain first'));
  assert.ok(ex.solution.prose.some((l) => l === 'Remember:'));

  assert.equal(ex.gotchas.length, 1);
  assert.equal(ex.gotchas[0]!.title, 'Namespace trap');
  assert.deepEqual(ex.warnings, []);
});

test('exercise: a single hint bullet still yields two rungs', () => {
  const md = [
    '# Exercise 02 — One Hint',
    '',
    '## Tasks',
    '',
    '1. Do a thing',
    '',
    '## Hints',
    '',
    '<details>',
    '<summary>Stuck? Click to reveal hints</summary>',
    '',
    '- Only one hint here',
    '',
    '</details>',
    '',
    '<details>',
    '<summary>Solution</summary>',
    '',
    '```bash',
    'true',
    '```',
    '',
    '</details>',
  ].join('\n');

  const ex = parseExercise(md, ctx('02-one-hint', md));
  assert.equal(ex.hints.length, 2);
  assert.equal(ex.hints[1]!.items.length, 0);
  assert.match(ex.hints[1]!.prose[0]!, /no second hint/i);
});

test('exercise: reports missing sections instead of failing', () => {
  const md = ['# Exercise 03 — Bare', '', '## Tasks', '', '1. Nothing else'].join('\n');
  const ex = parseExercise(md, ctx('03-bare', md));
  assert.ok(ex.warnings.some((w) => /Solution/.test(w)));
  assert.ok(ex.warnings.some((w) => /What tripped me up/.test(w)));
  assert.equal(ex.solution.blocks.length, 0);
  assert.equal(ex.runnable, 'direct');
});

test('exercise: heredoc YAML inside a bash fence stays in one block', () => {
  const md = [
    '# Exercise 10 — Static Pod',
    '',
    '## Tasks',
    '',
    '1. Create the manifest',
    '',
    '## Hints',
    '',
    '<details>',
    '<summary>Stuck? Click to reveal hints</summary>',
    '',
    '- Path is `/etc/kubernetes/manifests/`',
    '',
    '</details>',
    '',
    '## Verify',
    '',
    '```bash',
    'k get pods -A | grep static-web',
    '```',
    '',
    '## Cleanup',
    '',
    '```bash',
    'sudo rm /etc/kubernetes/manifests/static-web.yaml',
    '```',
    '',
    '<details>',
    '<summary>Solution</summary>',
    '',
    '```bash',
    'sudo tee /etc/kubernetes/manifests/static-web.yaml <<EOF',
    'apiVersion: v1',
    'kind: Pod',
    'metadata:',
    '  name: static-web',
    'EOF',
    'k get pods | grep static-web-<node-name>',
    '```',
    '',
    '</details>',
  ].join('\n');

  const ex = parseExercise(md, ctx('10-static-pod', md));
  assert.equal(ex.solution.blocks.length, 1);
  assert.equal(ex.solution.blocks[0]!.lang, 'bash');
  assert.match(ex.solution.blocks[0]!.content, /kind: Pod/);
  assert.match(ex.solution.blocks[0]!.content, /<node-name>/);
});

// ---------------------------------------------------------------------------
// Domain mapping
// ---------------------------------------------------------------------------

test('domains: expands compact lab ranges', () => {
  assert.deepEqual(expandLabNumbers('04, 08-10, 18, 26-27, 30'), [4, 8, 9, 10, 18, 26, 27, 30]);
});

test('domains: reads the official table and the supplemental list', () => {
  const md = [
    '# Domains',
    '',
    '## Official CKA Domains',
    '',
    '| Domain | Official weight | Exercises | Notes |',
    '|---|---:|---|---|',
    '| **Storage** | 10% | 12, 25 | PV/PVC |',
    '| **Troubleshooting** | 30% | 11, 17, 29 | Debug |',
    '',
    '## Exam Readiness Checklist',
    '',
    '### ✓ Storage (10%)',
    '- [ ] Exercise 12: PV, PVC',
    '',
    '### ✓ Workloads & Scheduling (15%)',
    '- [ ] Exercise 10: Static pods',
    '',
    '### Supplemental Implementation Practice',
    '- [ ] Exercises 18 and 26: Docker and CRI-dockerd',
    '- [ ] Exercise 30: TLS configuration',
  ].join('\n');

  const result = parseDomains(md);
  assert.equal(result.table.get(12), 'storage');
  assert.equal(result.table.get(29), 'troubleshooting');
  assert.equal(result.checklist.get(10), 'workloads-scheduling');
  assert.deepEqual([...result.supplemental].sort((a, b) => a - b), [18, 26, 30]);
  assert.equal(result.domains.find((d) => d.id === 'storage')!.labs.join(','), '12,25');
  assert.equal(result.domains.find((d) => d.id === 'storage')!.weight, 0.1);
});

test('domains: records table/checklist conflicts', () => {
  const md = [
    '# Domains',
    '## Official CKA Domains',
    '| Domain | Official weight | Exercises | Notes |',
    '|---|---:|---|---|',
    '| **Workloads & Scheduling** | 15% | 10 | x |',
    '## Exam Readiness Checklist',
    '### ✓ Cluster Architecture (25%)',
    '- [ ] Exercise 10: Static pods',
  ].join('\n');
  const result = parseDomains(md);
  assert.deepEqual(result.conflicts, [
    { exerciseNumber: 10, table: 'workloads-scheduling', checklist: 'cluster-architecture' },
  ]);
});

test('domains: reads the study-guide focus list', () => {
  const md = [
    '### Domain-Specific Focus',
    '',
    '- **Cluster Architecture** → Redo exercises 04, 08-10, 18, 26-27, 30',
    '- **Storage** → Redo exercises 12, 25',
  ].join('\n');
  const guide = parseStudyGuide(md);
  assert.equal(guide.get(9), 'cluster-architecture');
  assert.equal(guide.get(30), 'cluster-architecture');
  assert.equal(guide.get(12), 'storage');
});

test('domains: README anchors resolve to domain ids', () => {
  const md = ['### Domain 5 — Services & Networking (20%)', '### Domain 1 — Storage (10%)'].join('\n');
  const anchors = readmeDomainAnchors(md);
  assert.equal(anchors.get('domain-5--services--networking-20'), 'services-networking');
  assert.equal(anchors.get('domain-1--storage-10'), 'storage');
});

// ---------------------------------------------------------------------------
// Mock exams
// ---------------------------------------------------------------------------

test('mock exam: parses questions, time budgets and points', () => {
  const md = [
    '# Mock Exam 03 — CKA Practice (Kubernetes 1.37)',
    '',
    'Duration: 2 hours (120 minutes)',
    'Questions: 2',
    'Passing Score: 66% (approximately 10 questions correct)',
    '',
    '---',
    '',
    '## Question 1: Fix a Service Selector',
    '',
    'The Service has no endpoints.',
    '',
    'Requirements:',
    '1. Inspect the Service',
    '2. Fix the selector',
    '',
    '**Time: 8 minutes**',
    '**Note:** use `kubectl get endpoints` to confirm.',
    '',
    '## Question 2: Drain a Node',
    '',
    'Drain worker-2 safely.',
    '',
    '1. Cordon the node',
    '',
    '**Time: 12 minutes**',
    '',
    '---',
    '',
    '## End of Mock Exam 03',
  ].join('\n');

  const exam = parseMockExam(md, 3);
  assert.equal(exam.questions.length, 2);
  assert.equal(exam.questions[0]!.timeBudgetMinutes, 8);
  assert.equal(exam.questions[0]!.points, 40);
  assert.equal(exam.questions[1]!.points, 60);
  assert.equal(exam.questions[0]!.taskSteps.length, 2);
  assert.ok(exam.questions[0]!.contextCommands.includes('kubectl get endpoints'));
  // Exam 03 has no curated domain map, so the only warning is the expected
  // note that the domain was inferred rather than stated by the source.
  assert.deepEqual(exam.questions[0]!.warnings, [
    'Domain inferred from keywords; the source does not state one.',
  ]);
  assert.equal(exam.durationMinutes, 120);
  assert.equal(exam.passingScore, 66);
  assert.equal(exam.kubernetesVersion, '1.37');
});

test('mock exam: flags a question with no time footer', () => {
  const md = ['# Mock Exam 04', '', '## Question 1: No Footer', '', '1. Do it'].join('\n');
  const exam = parseMockExam(md, 4);
  assert.ok(exam.questions[0]!.warnings.some((w) => /Time/.test(w)));
});

test('mock solutions: attaches solutions by question number', () => {
  const exam = parseMockExam(
    ['# Mock Exam 05', '', '## Question 1: A', '', '1. do', '', '**Time: 5 minutes**'].join('\n'),
    5,
  );
  const solutions = parseMockSolutions(
    ['# Mock Exam 05 — Solutions', '', '## Solution 1: A', '', 'Fix it:', '', '```bash', 'k get pods', '```'].join('\n'),
  );
  attachSolutions(exam, solutions);
  assert.equal(exam.questions[0]!.solution!.blocks.length, 1);
  assert.equal(exam.questions[0]!.solution!.blocks[0]!.content.trim(), 'k get pods');
});

// ---------------------------------------------------------------------------
// Knowledge documents
// ---------------------------------------------------------------------------

test('knowledge: grading bands per exercise', () => {
  const md = [
    '# Grading',
    '## Grading Scale',
    '| Score | Interpretation | Action |',
    '|---|---|---|',
    '| **9-10** | Mastered | Move on |',
    '## Exercise-by-Exercise Rubric',
    '### Exercise 01 — Pod Basics',
    '**9-10 (Mastered):**',
    '- [ ] Pod runs immediately',
    '**5-6 (Partial):**',
    '- [ ] Took multiple attempts',
    '**Below 5:** Rework the exercise.',
  ].join('\n');

  const grading = parseGrading(md);
  assert.equal(grading.scale.length, 1);
  assert.equal(grading.scale[0]!.interpretation, 'Mastered');
  assert.equal(grading.rubrics.length, 1);
  assert.equal(grading.rubrics[0]!.exerciseNumber, 1);
  assert.deepEqual(grading.rubrics[0]!.bands[0]!.items, ['Pod runs immediately']);
  assert.deepEqual(grading.rubrics[0]!.bands[1]!.items, ['Took multiple attempts']);
  assert.match(grading.rubrics[0]!.belowThreshold!, /Rework/);
});

test('knowledge: exam environment aliases and exports', () => {
  const script = ["alias k='kubectl'", "alias kn='kubectl config set-context --current --namespace'", "export do='--dry-run=client -o yaml'", 'export ETCDCTL_API=3'].join('\n');
  const env = parseExamEnvironment('scripts/exam-setup.sh', script);
  assert.equal(env.aliases.k, 'kubectl');
  assert.equal(env.exports.do, '--dry-run=client -o yaml');
  assert.equal(env.exports.ETCDCTL_API, '3');
});

test('knowledge: skeleton manifests expose their kind', () => {
  const entry = parseSkeleton('pod', 'skeletons/pod.yaml', 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: demo\n');
  assert.equal(entry.kind, 'v1 · Pod');
  assert.equal(entry.id, 'pod');
});

test('inline: strips markdown but keeps inline code text', () => {
  assert.equal(stripInline('Use `k get pods` with [docs](http://x) and **bold**'), 'Use k get pods with docs and bold');
});

// ---------------------------------------------------------------------------
// Against the real content submodule
// ---------------------------------------------------------------------------

test('real content: every lab parses with tasks, hints and a solution', { skip: !hasContent }, () => {
  const result = parseRepository(CONTENT_ROOT);
  assert.ok(result.exercises.length >= 32, `expected at least 32 labs, got ${result.exercises.length}`);

  for (const ex of result.exercises) {
    assert.ok(ex.number > 0, `${ex.id}: could not read the lab number`);
    assert.ok(ex.title.length > 0, `${ex.id}: empty title`);
    assert.ok(ex.taskText.length > 0, `${ex.id}: no tasks parsed`);
    assert.ok(ex.hints.length >= 2, `${ex.id}: expected a hint ladder`);
    assert.ok(ex.solution.blocks.length > 0, `${ex.id}: no solution code blocks`);
    assert.ok(ex.verifyBlocks.length > 0, `${ex.id}: no verify blocks`);
    assert.ok(ex.blocks.length > 0, `${ex.id}: no blocks`);
  }
});

test('real content: sample labs match their known shape', { skip: !hasContent }, () => {
  const result = parseRepository(CONTENT_ROOT);
  const byId = new Map(result.exercises.map((e) => [e.id, e]));

  const podBasics = byId.get('01-pod-basics')!;
  assert.equal(podBasics.title, 'Pod Basics');
  assert.equal(podBasics.domain, 'workloads-scheduling');
  assert.equal(podBasics.taskText.length, 10);
  assert.equal(podBasics.solution.blocks.filter((b) => b.lang === 'yaml').length, 1);

  const storage = byId.get('12-storage-pv-pvc')!;
  assert.equal(storage.domain, 'storage');
  assert.equal(storage.solution.blocks.filter((b) => b.lang === 'yaml').length, 3);
  assert.ok(storage.gotchas.length >= 1, '12 keeps its gotchas under a differently named section');

  const staticPod = byId.get('10-static-pod')!;
  assert.ok(staticPod.solution.blocks.every((b) => b.lang === 'bash'), '10 embeds YAML in a heredoc');
  assert.equal(staticPod.runnable, 'direct');

  const kubeadm = byId.get('09-kubeadm-upgrade')!;
  assert.equal(kubeadm.runnable, 'not-on-kind');
  assert.equal(kubeadm.sections.find((s) => s.key === 'setup')!.title, 'Lab Requirements');

  const endpoints = byId.get('32-service-endpoints-troubleshooting')!;
  assert.equal(endpoints.domain, 'services-networking');
  assert.equal(endpoints.setupBlocks.length, 1, '32 is the only lab with explicit setup commands');

  const criDockerd = byId.get('18-cri-dockerd-setup')!;
  assert.equal(criDockerd.runnable, 'not-on-kind');
  assert.equal(criDockerd.countsTowardWeight, false);
});

test('real content: mock exams carry 15 questions each with solutions', { skip: !hasContent }, () => {
  const result = parseRepository(CONTENT_ROOT);
  assert.equal(result.mockExams.length, 2);
  for (const exam of result.mockExams) {
    assert.equal(exam.questions.length, 15, `${exam.id} question count`);
    assert.equal(exam.durationMinutes, 120);
    assert.equal(exam.passingScore, 66);
    for (const q of exam.questions) {
      assert.ok(q.solution, `${exam.id} q${q.number} has no solution`);
      assert.ok(q.taskSteps.length > 0, `${exam.id} q${q.number} has no task steps`);
      assert.ok(q.points > 0, `${exam.id} q${q.number} has no points`);
    }
    const total = exam.questions.reduce((s, q) => s + q.points, 0);
    assert.ok(Math.abs(total - 100) < 0.5, `${exam.id} points sum to ${total}`);
  }
});

test('real content: domain weights match the exam', { skip: !hasContent }, () => {
  const result = parseRepository(CONTENT_ROOT);
  const weights = Object.fromEntries(result.meta.domains.map((d) => [d.id, d.weight]));
  assert.deepEqual(weights, {
    storage: 0.1,
    troubleshooting: 0.3,
    'workloads-scheduling': 0.15,
    'cluster-architecture': 0.25,
    'services-networking': 0.2,
  });
  for (const ex of result.exercises) {
    if (ex.countsTowardWeight) assert.ok(ex.domainWeight > 0, `${ex.id} should carry weight`);
    else assert.equal(ex.domainWeight, 0, `${ex.id} is supplemental and must not carry weight`);
  }
});

test('real content: every lab has a self-grading rubric or is reported', { skip: !hasContent }, () => {
  const result = parseRepository(CONTENT_ROOT);
  const graded = new Set(result.meta.grading.rubrics.map((r) => r.exerciseNumber));
  const ungraded = result.exercises.filter((e) => !graded.has(e.number)).map((e) => e.id);
  // The report must mention whatever is missing, so nothing is silently dropped.
  const reported = result.report.notParsed.some((n) => n.item === 'GRADING.md');
  assert.equal(ungraded.length > 0, reported, `ungraded=${ungraded.join(',')} reported=${reported}`);
});

test('real content: report is internally consistent', { skip: !hasContent }, () => {
  const result = parseRepository(CONTENT_ROOT);
  const r = result.report;
  assert.equal(r.counts.exercisesParsed, result.exercises.length);
  assert.equal(r.exercises.length, result.exercises.length);
  assert.equal(r.counts.questions, result.mockExams.reduce((s, e) => s + e.questions.length, 0));
  assert.ok(result.meta.examEnvironment.aliases.k === 'kubectl', 'alias k must be imported for the terminal');
  assert.ok(result.meta.skeletons.length > 10);
  assert.ok(result.meta.license.text.length > 100);
  assert.equal(result.meta.license.name, 'MIT');
});

test('real content: raw markdown snapshots keep unparsed material', { skip: !hasContent }, () => {
  // Guard against silently truncating: every exercise keeps all of its blocks.
  const raw = readFileSync(join(CONTENT_ROOT, 'exercises/12-storage-pv-pvc/README.md'), 'utf8');
  const ex = parseExercise(raw, ctx('12-storage-pv-pvc', raw));
  const fenceCount = (raw.match(/^```[a-z]*\s*$/gm) ?? []).length;
  const parsedFences = ex.blocks.filter((b) => b.kind === 'fence').length + ex.solution.blocks.length;
  assert.ok(parsedFences >= fenceCount / 2, `fences: parsed ${parsedFences} of ${fenceCount / 2} pairs`);
});
