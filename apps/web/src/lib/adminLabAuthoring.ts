import type { DomainId } from './types.ts';

export const ADMIN_LAB_DOMAINS: readonly DomainId[] = [
  'storage',
  'troubleshooting',
  'workloads-scheduling',
  'cluster-architecture',
  'services-networking',
] as const;

export interface LabTaskStep { text: string }
export interface LabCommandValidation { command: string; expectedOutput: string; pattern: string }
export interface LabReference { label: string; url: string }

export interface LabAuthoringForm {
  title: string;
  domain: DomainId | '';
  notes: string;
  taskSteps: LabTaskStep[];
  commandValidations: LabCommandValidation[];
  references: LabReference[];
}

export interface AdminLabMetadata {
  notes: string;
  taskSteps: string[];
  commandValidations: LabCommandValidation[];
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
    commandValidations: rows(value.commandValidations, ['command', 'expectedOutput', 'pattern']).map((row) => ({ command: row.command ?? '', expectedOutput: row.expectedOutput ?? '', pattern: row.pattern ?? '' })),
    references: rows(value.references, ['label', 'url']).map((row) => ({ label: row.label ?? '', url: row.url ?? '' })),
  };
}

export function buildAdminLabPayload(form: LabAuthoringForm): { title: string; taskSteps: string[]; commandValidations: Array<{ command: string; expectedOutput?: string; pattern?: string }>; references: LabReference[]; domainId: string; notes: string } {
  return {
    title: form.title.trim(),
    taskSteps: form.taskSteps.map((step) => step.text.trim()),
    commandValidations: form.commandValidations.map((row) => ({ command: row.command.trim(), ...(row.expectedOutput.trim() ? { expectedOutput: row.expectedOutput.trim() } : {}), ...(row.pattern.trim() ? { pattern: row.pattern.trim() } : {}) })),
    references: form.references.map((row) => ({ label: row.label.trim(), url: row.url.trim() })),
    domainId: form.domain,
    notes: form.notes.trim(),
  };
}

export function validateAdminLab(form: LabAuthoringForm): string[] {
  const errors: string[] = [];
  if (!form.title.trim()) errors.push('A lab title is required.');
  if (!form.domain || !ADMIN_LAB_DOMAINS.includes(form.domain)) errors.push('Choose a canonical CKA domain.');
  if (form.taskSteps.some((step) => !step.text.trim())) errors.push('Every task step needs text.');
  if (form.commandValidations.some((row) => !row.command.trim() || (!row.expectedOutput.trim() && !row.pattern.trim()))) errors.push('Each command validation needs a command and expected output or pattern.');
  if (form.references.some((row) => !row.label.trim() || !row.url.trim())) errors.push('Each reference needs a label and URL.');
  for (const row of form.references) {
    try {
      const url = new URL(row.url.trim());
      if (!['http:', 'https:'].includes(url.protocol)) errors.push('Reference URLs must use http or https.');
    } catch { if (row.url.trim()) errors.push('Reference URLs must be valid http or https URLs.'); }
  }
  return [...new Set(errors)];
}
