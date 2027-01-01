import type { DomainId } from './types.ts';

export const ADMIN_LAB_DOMAINS: readonly DomainId[] = [
  'storage',
  'troubleshooting',
  'workloads-scheduling',
  'cluster-architecture',
  'services-networking',
] as const;

export interface LabTaskStep { text: string }
export interface LabCommandCheck { command: string; expected: string }
export interface LabReference { label: string; url: string }

export interface CanonicalVerificationCommand {
  id?: string;
  title?: string;
  command: string;
  expectedOutput?: string;
  pattern?: string;
  exitStatus?: number;
  gradeable?: boolean;
  expect?: unknown;
  /** Lossless grading schema fields; legacy expectedOutput/pattern remain supported. */
  expectationKind?: 'exit-zero' | 'contains' | 'equals' | 'matches' | 'exit-nonzero' | string;
  expectedValue?: string;
  flags?: string;
  executionMode?: 'argv' | 'script' | string;
}

function isBlankActionableCheck(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return true;
  const row = value as Record<string, unknown>;
  return !['title', 'command', 'expectedOutput', 'pattern', 'expected'].some((key) => typeof row[key] === 'string' && row[key].trim());
}

export interface CanonicalLabForm {
  title: string;
  description: string;
  domain: DomainId | '';
  materials: string[];
  taskSteps: string[];
  hints: unknown[];
  solution: unknown;
  verificationCommands: CanonicalVerificationCommand[];
  verifyBlocks: unknown[];
  actionableChecks: unknown[];
  references: LabReference[];
  setupProse: string[];
  setupBlocks: unknown[];
  cleanupBlocks: unknown[];
}

export const emptyCanonicalLabForm: CanonicalLabForm = {
  title: '', description: '', domain: '', materials: [], taskSteps: [], hints: [], solution: { summary: '', prose: [], blocks: [] },
  verificationCommands: [], verifyBlocks: [], actionableChecks: [], references: [], setupProse: [], setupBlocks: [], cleanupBlocks: [],
};

function asArray<T>(value: unknown): T[] { return Array.isArray(value) ? value as T[] : []; }
function asTextArray(value: unknown): string[] { return asArray<unknown>(value).filter((item): item is string => typeof item === 'string'); }

function expectationFields(item: Record<string, unknown>): Pick<CanonicalVerificationCommand, 'expectedOutput' | 'pattern' | 'exitStatus' | 'expectationKind' | 'expectedValue' | 'flags' | 'executionMode'> {
  const expect = item.expect && typeof item.expect === 'object' && !Array.isArray(item.expect) ? item.expect as Record<string, unknown> : null;
  const kind = expect?.kind;
  return {
    ...(typeof item.expectedOutput === 'string' ? { expectedOutput: item.expectedOutput } : typeof expect?.value === 'string' && (kind === 'equals' || kind === 'contains') ? { expectedOutput: expect.value } : {}),
    ...(typeof item.pattern === 'string' ? { pattern: item.pattern } : typeof expect?.pattern === 'string' && kind === 'matches' ? { pattern: expect.pattern } : {}),
    ...(typeof item.expectationKind === 'string' ? { expectationKind: item.expectationKind } : {}),
    ...(typeof item.expectedValue === 'string' ? { expectedValue: item.expectedValue } : {}),
    ...(typeof item.flags === 'string' ? { flags: item.flags } : typeof expect?.flags === 'string' ? { flags: expect.flags } : {}),
    ...(item.executionMode === 'argv' || item.executionMode === 'script' ? { executionMode: item.executionMode } : {}),
    exitStatus: typeof item.exitStatus === 'number' && Number.isInteger(item.exitStatus) ? item.exitStatus : kind === 'exit-nonzero' ? 1 : 0,
  };
}

function verificationRows(value: unknown): CanonicalVerificationCommand[] {
  return asArray<unknown>(value)
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item))
    .map((item) => ({
      ...(typeof item.id === 'string' ? { id: item.id } : {}),
      ...(typeof item.title === 'string' ? { title: item.title } : {}),
      command: typeof item.command === 'string' ? item.command : '',
      ...expectationFields(item),
      ...(item.gradeable === false ? { gradeable: false } : {}),
      ...(item.expect && typeof item.expect === 'object' ? { expect: item.expect } : {}),
    }));
}

function projectedVerificationRows(value: unknown): CanonicalVerificationCommand[] {
  return asArray<unknown>(value).filter((item): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item)).map((item) => ({
    ...(typeof item.id === 'string' ? { id: item.id } : {}),
    ...(typeof item.title === 'string' ? { title: item.title } : {}),
    command: typeof item.command === 'string' ? item.command : '',
    ...(typeof item.condition === 'string' && item.condition ? { expectedOutput: item.condition } : {}),
    exitStatus: typeof item.expectedExitCode === 'number' ? item.expectedExitCode : 0,
    ...(item.evidenceOnly === true ? { gradeable: false } : {}),
  }));
}

function projectedActionableRows(value: unknown): unknown[] {
  return asArray<unknown>(value)
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item))
    .filter((item) => item.evidenceOnly !== true && item.actionable !== false && typeof item.command === 'string' && item.command.trim())
    .map((item) => ({
      ...(typeof item.id === 'string' ? { id: item.id } : {}),
      title: typeof item.title === 'string' && item.title.trim() ? item.title : 'Verify command',
      command: item.command,
      ...(typeof item.condition === 'string' && item.condition.trim() ? { expectedOutput: item.condition } : {}),
      exitStatus: typeof item.expectedExitCode === 'number' && Number.isInteger(item.expectedExitCode) ? item.expectedExitCode : 0,
    }));
}

function verifyBlockRows(value: unknown): CanonicalVerificationCommand[] {
  return asArray<unknown>(value).flatMap((block, blockIndex) => {
    if (!block || typeof block !== 'object' || Array.isArray(block)) return [];
    const content = (block as Record<string, unknown>).content;
    if (typeof content !== 'string') return [];
    return content.split('\n').map((line) => line.trim()).filter((line) => /^(?:kubectl|k)\s/.test(line) && !/[;|&<>`$]/.test(line)).map((command, lineIndex) => ({ id: `verify-block-${blockIndex + 1}-${lineIndex + 1}`, title: 'Verify command', command, exitStatus: 0 }));
  });
}

function actionableRows(value: unknown): unknown[] {
  return asArray<unknown>(value).filter((item) => !isBlankActionableCheck(item)).map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const check = item as Record<string, unknown>;
    const expect = check.expectation && typeof check.expectation === 'object' && !Array.isArray(check.expectation) ? check.expectation as Record<string, unknown> : {};
    const kind = expect.kind;
    const expected = typeof check.expected === 'string' ? check.expected : '';
    const parsedMatch = expected.match(/^output matches \/(.+)\/([a-z]*)$/i);
    const parsedValue = expected.match(/^output (?:equals|contains) "(.*)"$/i)?.[1];
    return {
      ...check,
      title: typeof check.title === 'string' ? check.title : '',
      command: typeof check.command === 'string' ? check.command : '',
      expectedOutput: typeof check.expectedOutput === 'string' ? check.expectedOutput : typeof expect.value === 'string' && (kind === 'equals' || kind === 'contains') ? expect.value : parsedValue ?? '',
      pattern: typeof check.pattern === 'string' ? check.pattern : typeof expect.pattern === 'string' ? expect.pattern : parsedMatch?.[1] ?? '',
      ...(parsedMatch?.[2] ? { flags: parsedMatch[2] } : {}),
      exitStatus: typeof check.exitStatus === 'number' ? check.exitStatus : typeof check.expectedExitCode === 'number' ? check.expectedExitCode : kind === 'exit-nonzero' ? 1 : 0,
    };
  });
}

export function canonicalFormFromLab(input: unknown): CanonicalLabForm {
  const row = input && typeof input === 'object' ? input as Record<string, unknown> : {};
  const source = row.effective && typeof row.effective === 'object' ? row.effective as Record<string, unknown> : row;
  const override = row.override && typeof row.override === 'object' ? row.override as Record<string, unknown> : row;
  const metadata = override.metadata && typeof override.metadata === 'object' ? override.metadata as Record<string, unknown> : {};
  const content = metadata.content && typeof metadata.content === 'object' ? metadata.content as Record<string, unknown> : metadata;
  const frontMatter = source.frontMatter && typeof source.frontMatter === 'object' ? source.frontMatter as Record<string, unknown> : {};
  const refs = asArray<unknown>(content.references ?? frontMatter.links ?? []).filter((item): item is Record<string, unknown> => !!item && typeof item === 'object');
  return {
    title: typeof override.title === 'string' ? override.title : typeof source.title === 'string' ? source.title : '',
    description: typeof override.description === 'string' ? override.description : typeof source.summary === 'string' ? source.summary : '',
    domain: (typeof override.domain === 'string' ? override.domain : typeof source.domain === 'string' ? source.domain : '') as DomainId | '',
    materials: asTextArray(content.materials ?? source.resources),
    taskSteps: asTextArray(content.taskText ?? source.taskText ?? content.tasks),
    hints: asArray(content.hints ?? source.hints),
    solution: content.solution ?? source.solution ?? { summary: '', prose: [], blocks: [] },
    verificationCommands: content.commandValidations !== undefined || source.commandValidations !== undefined
      ? verificationRows(content.commandValidations ?? source.commandValidations)
      : (asArray(source.verificationRows).length ? projectedVerificationRows(source.verificationRows) : verifyBlockRows(content.verifyBlocks ?? source.verifyBlocks)),
    verifyBlocks: asArray(content.verifyBlocks ?? source.verifyBlocks),
    actionableChecks: content.actionableChecks !== undefined
      ? actionableRows(content.actionableChecks)
      : source.actionableChecks !== undefined
        ? actionableRows(source.actionableChecks)
        : projectedActionableRows(source.verificationRows),
    references: refs.map((item) => ({ label: typeof item.label === 'string' ? item.label : '', url: typeof item.url === 'string' ? item.url : typeof item.href === 'string' ? item.href : '' })),
    setupProse: asTextArray(content.setupProse ?? source.setupProse),
    setupBlocks: asArray(content.setupBlocks ?? source.setupBlocks),
    cleanupBlocks: asArray(content.cleanupBlocks ?? source.cleanupBlocks),
  };
}

export function buildCanonicalLabPayload(form: CanonicalLabForm): Record<string, unknown> {
  return {
    title: form.title.trim(), description: form.description.trim(), domain: form.domain,
    content: {
      title: form.title.trim(), summary: form.description.trim(), materials: form.materials.map((x) => x.trim()).filter(Boolean),
      taskText: form.taskSteps.map((x) => x.trim()), hints: form.hints, solution: form.solution,
      commandValidations: form.verificationCommands.map((row) => ({
        ...(row.id ? { id: row.id } : {}),
        ...(row.title ? { title: row.title } : {}),
        command: row.command.trim(),
        gradeable: row.gradeable !== false,
        ...(row.expectedOutput ? { expectedOutput: row.expectedOutput.trim() } : {}),
        ...(row.pattern ? { pattern: row.pattern.trim() } : {}),
        ...(row.flags ? { flags: row.flags } : {}),
        ...(row.expectedValue ? { expectedValue: row.expectedValue } : {}),
        ...(row.expectationKind ? { expectationKind: row.expectationKind } : {}),
        ...(row.executionMode ? { executionMode: row.executionMode } : {}),
        ...(typeof row.exitStatus === 'number' ? { exitStatus: row.exitStatus } : {}),
        ...(row.expect ? { expect: row.expect } : {}),
      })),
      verifyBlocks: form.verifyBlocks,
      actionableChecks: form.actionableChecks.filter((item) => !isBlankActionableCheck(item)), references: form.references.map((row) => ({ label: row.label, url: row.url })),
      setupProse: form.setupProse.map((x) => x.trim()), setupBlocks: form.setupBlocks, cleanupBlocks: form.cleanupBlocks,
    },
  };
}

export function validateCanonicalLab(form: CanonicalLabForm): string[] {
  const errors: string[] = [];
  if (!form.title.trim()) errors.push('A canonical lab title is required.');
  if (!form.domain || !ADMIN_LAB_DOMAINS.includes(form.domain)) errors.push('Choose a canonical CKA domain.');
  if (form.taskSteps.some((step) => !step.trim())) errors.push('Every task instruction needs text.');
  if (form.verificationCommands.some((row) => !row.command.trim() || (!row.expectedOutput?.trim() && !row.pattern?.trim() && row.exitStatus !== 0 && row.exitStatus !== 1 && !row.expect))) errors.push('Each verification command needs expected output, a pattern, or an exit status.');
  if (form.references.some((row) => !row.label.trim() || !row.url.trim())) errors.push('Each reference needs a label and URL.');
  return [...new Set(errors)];
}

export interface LabAuthoringForm {
  title: string;
  description: string;
  domain: DomainId | '';
  notes: string;
  taskSteps: LabTaskStep[];
  commandChecks: LabCommandCheck[];
  references: LabReference[];
}

export interface AdminLabMetadata {
  notes: string;
  taskSteps: string[];
  commandChecks: LabCommandCheck[];
  references: LabReference[];
}

export function metadataFromLab(metadata: unknown): AdminLabMetadata {
  const value = metadata && typeof metadata === 'object' ? metadata as Record<string, unknown> : {};
  const strings = (input: unknown): string[] => Array.isArray(input) ? input.filter((item): item is string => typeof item === 'string') : [];
  const rows = (input: unknown, fields: string[]): Array<Record<string, string>> => Array.isArray(input)
    ? input.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object').map((item) => Object.fromEntries(fields.map((field) => [field, typeof item[field] === 'string' ? item[field] : '']))) as Array<Record<string, string>>
    : [];
  return {
    notes: typeof value.notes === 'string' ? value.notes : '',
    taskSteps: strings(value.taskSteps).map((text) => text.trim()).filter(Boolean),
    commandChecks: rows(value.commandChecks, ['command', 'expected']).map((row) => ({ command: row.command ?? '', expected: row.expected ?? '' })),
    references: rows(value.references, ['label', 'url']).map((row) => ({ label: row.label ?? '', url: row.url ?? '' })),
  };
}

export function buildAdminLabPayload(form: LabAuthoringForm): { title: string; description: string; domain: string; metadata: AdminLabMetadata } {
  return {
    title: form.title.trim(),
    description: form.description.trim(),
    domain: form.domain,
    metadata: {
      notes: form.notes.trim(),
      taskSteps: form.taskSteps.map((step) => step.text.trim()),
      commandChecks: form.commandChecks.map((row) => ({ command: row.command.trim(), expected: row.expected.trim() })),
      references: form.references.map((row) => ({ label: row.label.trim(), url: row.url.trim() })),
    },
  };
}

export function validateAdminLab(form: LabAuthoringForm): string[] {
  const errors: string[] = [];
  if (!form.title.trim()) errors.push('A lab title is required.');
  if (!form.domain || !ADMIN_LAB_DOMAINS.includes(form.domain)) errors.push('Choose a canonical CKA domain.');
  if (form.taskSteps.some((step) => !step.text.trim())) errors.push('Every task step needs text.');
  if (form.commandChecks.some((row) => !row.command.trim() || !row.expected.trim())) errors.push('Each command validation needs a command and expected output or pattern.');
  if (form.references.some((row) => !row.label.trim() || !row.url.trim())) errors.push('Each reference needs a label and URL.');
  return [...new Set(errors)];
}
