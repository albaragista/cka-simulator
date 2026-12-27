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

export function metadataFromLab(metadata: unknown): Pick<LabAuthoringForm, 'notes' | 'taskSteps' | 'commandChecks' | 'references'> {
  const value = metadata && typeof metadata === 'object' ? metadata as Record<string, unknown> : {};
  const strings = (input: unknown): string[] => Array.isArray(input) ? input.filter((item): item is string => typeof item === 'string') : [];
  const rows = (input: unknown, fields: string[]): Array<Record<string, string>> => Array.isArray(input)
    ? input.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object').map((item) => Object.fromEntries(fields.map((field) => [field, typeof item[field] === 'string' ? item[field] : '']))) as Array<Record<string, string>>
    : [];
  return {
    notes: typeof value.notes === 'string' ? value.notes : '',
    taskSteps: strings(value.taskSteps).map((text) => text.trim()).filter(Boolean),
    commandChecks: rows(value.commandChecks, ['command', 'expected']).map((row) => ({ command: row.command, expected: row.expected })),
    references: rows(value.references, ['label', 'url']).map((row) => ({ label: row.label, url: row.url })),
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
