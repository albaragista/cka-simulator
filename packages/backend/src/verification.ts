export interface VerificationCommand {
  command: string;
  expectedOutput?: string;
  pattern?: string;
  expectedExitCode?: number;
}

/** Normalize imported/author-authored command checks without weakening explicit exit rules. */
export function normalizeVerificationCommand(raw: unknown): VerificationCommand | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid command validation');
  const value = raw as Record<string, unknown>;
  if (typeof value.command !== 'string' || !value.command.trim()) return null;
  const command = value.command.trim();
  const expectedOutput = typeof value.expectedOutput === 'string' && value.expectedOutput.length > 0 ? value.expectedOutput : undefined;
  const pattern = typeof value.pattern === 'string' && value.pattern.length > 0 ? value.pattern : undefined;
  if (value.expectedOutput !== undefined && typeof value.expectedOutput !== 'string') throw new Error('expectedOutput must be text');
  if (value.pattern !== undefined && typeof value.pattern !== 'string') throw new Error('pattern must be text');
  if (value.expectedExitCode !== undefined && (!Number.isInteger(value.expectedExitCode) || (value.expectedExitCode as number) < 0 || (value.expectedExitCode as number) > 255)) {
    throw new Error('expectedExitCode must be an integer from 0 to 255');
  }
  // A command with no output/pattern/exit rule is a successful command check.
  // Explicit non-zero exit codes are retained exactly.
  const expectedExitCode = value.expectedExitCode === undefined ? 0 : value.expectedExitCode as number;
  return { command, ...(expectedOutput ? { expectedOutput } : {}), ...(pattern ? { pattern } : {}), expectedExitCode };
}

/** Remove empty title+command rows before they can become persisted/rendered checks. */
export function normalizeActionableRows<T extends { title?: unknown; command?: unknown }>(rows: T[]): T[] {
  return rows.filter((row) => typeof row.title === 'string' && row.title.trim() && typeof row.command === 'string' && row.command.trim());
}
