// End-to-end coverage for the PTY path: real spawn through the production
// adapter (`createPty`) with the shell bootstrap written by
// `prepareTerminalShell`, then assert the terminal is actually interactive.

import { createPty } from '../src/pty.ts';
import { prepareTerminalShell } from '../src/terminal.ts';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

test('a real PTY session echoes commands (end-to-end)', { timeout: 120_000 }, async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'cka-pty-'));
  const shell = prepareTerminalShell({ clusterName: 'cka-pty', kubeconfig: '/tmp/pty-k', workDir });
  const pty = await createPty(shell);

  const output: string[] = [];
  pty.onData((data) => output.push(data));
  pty.onExit(() => {});

  pty.write('echo READY_MARKER\n');
  // shell echo of the init line
  pty.write('exit\n');

  const deadline = Date.now() + 15_000;
  while (!output.join('').includes('READY_MARKER') && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  pty.kill();

  assert.match(output.join(''), /READY_MARKER/);
  assert.ok(readFileSync(shell.args[1]!, 'utf8').length > 0);
  rmSync(workDir, { recursive: true, force: true });
});
