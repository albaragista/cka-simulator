/**
 * Process execution for the backend.
 *
 * Everything that shells out — kind, kubectl, docker — goes through a
 * `CommandRunner`. Tests inject a recorded runner, so the cluster layer, task
 * setup and the grader are exercised without touching a live cluster.
 */

import { spawn } from 'node:child_process';

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutMs?: number;
}

export interface CommandRunner {
  run(command: string, args: string[], opts?: RunOptions): Promise<CommandResult>;
}

export class CommandFailed extends Error {
  readonly result: CommandResult;

  constructor(message: string, result: CommandResult) {
    super(message);
    this.name = 'CommandFailed';
    this.result = result;
  }
}

/** Spawn-based runner used in production. Never rejects on non-zero exit. */
export function createProcessRunner(): CommandRunner {
  return {
    run(command, args, opts = {}) {
      return new Promise<CommandResult>((resolve, reject) => {
        const child = spawn(command, args, { cwd: opts.cwd, env: opts.env ?? process.env });
        let stdout = '';
        let stderr = '';
        // Without a reader, a child that outruns the pipe buffer stalls forever.
        if (opts.stdin !== undefined) child.stdout!.resume();
        let timer: NodeJS.Timeout | undefined;
        if (opts.timeoutMs && opts.timeoutMs > 0) {
          timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs);
          timer.unref?.();
        }
        if (opts.stdin !== undefined) {
          child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
        } else {
          child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
          child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
        }
        child.on('error', (error) => {
          if (timer) clearTimeout(timer);
          reject(error);
        });
        child.on('close', (code) => {
          if (timer) clearTimeout(timer);
          resolve({ code: code ?? -1, stdout, stderr });
        });
        if (opts.stdin !== undefined) {
          child.stdin.write(opts.stdin);
          child.stdin.end();
        }
      });
    },
  };
}

/** A runner built from a lookup table, for tests. Keys are `command arg arg`. */
export function createRecordedRunner(
  table: Record<string, CommandResult | string>,
  fallback: CommandResult = { code: 127, stdout: '', stderr: 'command not found' },
): CommandRunner {
  return {
    async run(command, args) {
      const key = [command, ...args].join(' ');
      const hit = table[key];
      if (hit === undefined) return fallback;
      return typeof hit === 'string' ? { code: 0, stdout: hit, stderr: '' } : hit;
    },
  };
}
