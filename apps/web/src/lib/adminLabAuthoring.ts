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

export interface CanonicalLabForm {
  title: string;
  description: string;
  domain: DomainId | '';
  materials: string[];
  taskSteps: string[];
  hints: unknown[];
  solution: unknown;
  verificationCommands: Array<{ command: string; expectedOutput?: string; pattern?: string; gradeable?: boolean }>;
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
    verificationCommands: asArray<unknown>(content.commandValidations ?? []).filter((item): item is Record<string, unknown> => !!item && typeof item === 'object').map((item) => ({ command: typeof item.command === 'string' ? item.command : '', ...(typeof item.expectedOutput === 'string' ? { expectedOutput: item.expectedOutput } : {}), ...(typeof item.pattern === 'string' ? { pattern: item.pattern } : {}), ...(item.gradeable === false ? { gradeable: false } : {}) })),
    verifyBlocks: asArray(content.verifyBlocks ?? source.verifyBlocks),
    actionableChecks: asArray(content.actionableChecks ?? content.taskChecks),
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
      commandValidations: form.verificationCommands.map((row) => ({ command: row.command.trim(), gradeable: row.gradeable !== false, ...(row.expectedOutput ? { expectedOutput: row.expectedOutput.trim() } : {}), ...(row.pattern ? { pattern: row.pattern.trim() } : {}) })),
      verifyBlocks: form.verifyBlocks,
      actionableChecks: form.actionableChecks, references: form.references.map((row) => ({ label: row.label.trim(), url: row.url.trim() })),
      setupProse: form.setupProse.map((x) => x.trim()), setupBlocks: form.setupBlocks, cleanupBlocks: form.cleanupBlocks,
    },
  };
}

export function validateCanonicalLab(form: CanonicalLabForm): string[] {
  const errors: string[] = [];
  if (!form.title.trim()) errors.push('A canonical lab title is required.');
  if (!form.domain || !ADMIN_LAB_DOMAINS.includes(form.domain)) errors.push('Choose a canonical CKA domain.');
  if (form.taskSteps.some((step) => !step.trim())) errors.push('Every task instruction needs text.');
  if (form.verificationCommands.some((row) => !row.command.trim() || (!row.expectedOutput?.trim() && !row.pattern?.trim()))) errors.push('Each verification command needs expected output or a pattern.');
  if (form.references.some((row) => !row.label.trim() || !row.url.trim())) errors.push('Each reference needs a label and URL.');
  for (const row of form.references) { try { const url = new URL(row.url.trim()); if (!['http:', 'https:'].includes(url.protocol)) errors.push('Reference URLs must use http or https.'); } catch { if (row.url.trim()) errors.push('Reference URLs must be valid http or https URLs.'); } }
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
  for (const row of form.references) {
    try {
      const url = new URL(row.url.trim());
      if (!['http:', 'https:'].includes(url.protocol)) errors.push('Reference URLs must use http or https.');
    } catch { if (row.url.trim()) errors.push('Reference URLs must be valid http or https URLs.'); }
  }
  return [...new Set(errors)];
}
