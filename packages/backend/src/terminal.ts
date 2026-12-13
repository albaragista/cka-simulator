/**
 * Terminal plumbing.
 *
 * `prepareTerminalShell` writes the exam bootstrap (aliases, `$do`, `$now`, the
 * `ssh` node-access wrapper) to a temp rc file and returns the bash invocation
 * that loads it. `attachTerminal` wires a PTY to a WebSocket-like sink; both
 * sides are injected so this is testable without a real TTY.
 */

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { examShellBootstrap } from './examEnv.ts';

export interface TerminalShell {
  shell: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
}

export interface PtyProcessLike {
  onData(handler: (data: string) => void): void;
  onExit(handler: (event: { exitCode: number }) => void): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

/** The minimal WebSocket surface the terminal needs. */
export interface TerminalSocket {
  send(data: string): void;
  close(): void;
  onMessage(handler: (data: string) => void): void;
  onClose(handler: () => void): void;
}

export type TerminalMessage =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number };

export interface TerminalShellOptions {
  clusterName: string;
  kubeconfig: string;
  /** kubectl to bind aliases + typed `kubectl` to; defaults to PATH lookup. */
  kubectlBinary?: string;
  /** Where to write the generated rc file; defaults to the OS temp dir. */
  workDir?: string;
  /** Initial working directory for the PTY; defaults to HOME. */
  cwd?: string;
}

/**
 * Write the bootstrap rc file and build the `bash --rcfile … -i` invocation.
 *
 * When a kubectl path is given, `kubectl` resolves there first on PATH so even
 * a bare `kubectl` the candidate types avoids a broken copy earlier on PATH.
 */
export function prepareTerminalShell(options: TerminalShellOptions): TerminalShell {
  const dir = mkdtempSync(join(options.workDir ?? tmpdir(), 'cka-shell-'));
  const rcFile = join(dir, 'rc');
  writeFileSync(rcFile, `${examShellBootstrap(options)}\n`, 'utf8');
  const kubeBinDir = options.kubectlBinary ? dirname(options.kubectlBinary) : undefined;
  const path = kubeBinDir
    ? [kubeBinDir, ...(process.env.PATH ?? '').split(':').filter((p) => p && p !== kubeBinDir)].join(':')
    : process.env.PATH;
  return {
    shell: '/bin/bash',
    args: ['--rcfile', rcFile],
    env: { ...process.env, PATH: path, KUBECONFIG: options.kubeconfig, CKA_CLUSTER: options.clusterName },
    cwd: options.cwd ?? process.env.HOME,
  };
}

/**
 * Bridge a PTY and a socket. Terminal output is forwarded verbatim; client
 * messages are JSON (`input` / `resize`), with a plain-text fallback for
 * clients that send raw keystrokes.
 */
export function attachTerminal(socket: TerminalSocket, pty: PtyProcessLike): void {
  pty.onData((data) => socket.send(data));
  pty.onExit(() => socket.close());

  socket.onMessage((raw) => {
    let message: TerminalMessage;
    try {
      message = JSON.parse(raw) as TerminalMessage;
    } catch {
      pty.write(raw);
      return;
    }
    if (message.type === 'input') pty.write(message.data);
    else if (message.type === 'resize') pty.resize(message.cols, message.rows);
  });

  socket.onClose(() => pty.kill());
}
