/**
 * Terminal plumbing.
 *
 * `prepareTerminalShell` writes the exam bootstrap (aliases, `$do`, `$now`, the
 * `ssh` node-access wrapper) to a temp rc file with a strictly scrubbed `env`
 * allowlist (zero `process.env` inheritance!) and an isolated per-session temp
 * `$HOME`.
 *
 * `attachTerminal` wires a PTY to a WebSocket-like sink with:
 * - Unconditional `ServerTerminalFrame` JSON output envelopes
 *   (`{ "type": "output", "data": chunk }`) so PTY output can NEVER spoof
 *   `policy_notice` or `admin_override` control frames (`TSB-EDGE-03`/`04`).
 * - Pre-execution Layer 2 command policy filtering on submitted input lines
 *   (typing & multi-line paste), blocking restricted commands BEFORE `\r`/`\n`
 *   reaches the PTY.
 */

import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { examShellBootstrap, type SandboxBrokerShellOptions } from './examEnv.ts';
import {
  TerminalInputLineTracker,
  classifyTerminalCommand,
  isExactLab17ChrootHostCommand,
  makeTerminalOutputFrame,
  type TerminalPolicyContext,
  type TerminalPolicyDecision,
} from './terminalPolicy.ts';
import { buildSanitizedTerminalEnv } from './terminalSandbox.ts';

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
  close(code?: number, reason?: string): void;
  onMessage(handler: (data: string) => void): void;
  onClose(handler: () => void): void;
}

export type TerminalMessage =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'heartbeat' };

export const TERMINAL_MIN_COLS = 1;
export const TERMINAL_MAX_COLS = 500;
export const TERMINAL_MIN_ROWS = 1;
export const TERMINAL_MAX_ROWS = 200;

export interface TerminalDimensions {
  cols: number;
  rows: number;
}

/**
 * Strictly validate terminal resize dimensions (`WSRATE-03`):
 * - `cols` must be an integer in `[1, 500]`
 * - `rows` must be an integer in `[1, 200]`
 * Returns `{ cols, rows }` when valid, or `null` to silently drop invalid payloads.
 */
export function validateTerminalDimensions(
  cols: unknown,
  rows: unknown,
): TerminalDimensions | null {
  if (
    typeof cols !== 'number' ||
    typeof rows !== 'number' ||
    !Number.isInteger(cols) ||
    !Number.isInteger(rows) ||
    cols < TERMINAL_MIN_COLS ||
    cols > TERMINAL_MAX_COLS ||
    rows < TERMINAL_MIN_ROWS ||
    rows > TERMINAL_MAX_ROWS
  ) {
    return null;
  }
  return { cols, rows };
}

export interface TerminalShellOptions {
  clusterName: string;
  kubeconfig: string;
  /** kubectl to bind aliases + typed `kubectl` to; defaults to PATH lookup. */
  kubectlBinary?: string;
  /** Where to write the generated rc file; defaults to the OS temp dir. */
  workDir?: string;
  /** Initial working directory for the PTY; defaults to isolated per-session HOME. */
  cwd?: string;
  /** Optional sandbox broker wiring for interactive learner shells. */
  sandboxBroker?: SandboxBrokerShellOptions;
}

export interface AttachTerminalOptions {
  /** Return the current command policy context (`workstation` or `node`). */
  getContext?: () => TerminalPolicyContext;
  /** Return whether Break-Glass Admin Override is currently active for this session. */
  isAdminOverrideActive?: () => boolean;
  /** Server-owned provenance check; client-supplied context is never sufficient. */
  isLab17ChrootAllowed?: () => boolean;
  /** Called only after a complete line passed policy and is about to execute. */
  onAllowedCommand?: (line: string, context: TerminalPolicyContext) => void;
  /** Called for raw input bytes that passed through to the active PTY. */
  onInputData?: (data: string) => void;
  /**
   * Called whenever the pre-execution line filter flags a `warning` or `blocked`
   * command. Returning `false` from a `blocked` callback cancels further handling
   * (e.g., socket already closed on `5/5` strikes).
   */
  onPolicyDecision?: (
    line: string,
    decision: Extract<TerminalPolicyDecision, { action: 'warning' | 'blocked' }>,
    context: TerminalPolicyContext,
  ) => void;
  /** Called on each user input frame to refresh idle sandbox TTL. */
  onActivity?: () => void;
  /**
   * Optional host-mediated `ssh <node>` interceptor (used when Unix socket
   * forwarding is unavailable, e.g. macOS Docker Desktop or direct host PTY).
   * Return `true` if handled out-of-band by the host broker.
   */
  onDirectSshLine?: (line: string) => boolean;
}

/**
 * Write the bootstrap rc file and build the `bash --rcfile …` invocation with
 * a strictly scrubbed `env` allowlist (ZERO `process.env` secret leakage) and
 * an isolated per-session temp `HOME` (never host `$HOME`).
 */
export function prepareTerminalShell(options: TerminalShellOptions): TerminalShell {
  const dir = mkdtempSync(join(options.workDir ?? tmpdir(), 'cka-shell-'));
  chmodSync(dir, 0o700);
  const isolatedHome = join(dir, 'home');
  mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });
  const rcFile = join(dir, 'rc');
  writeFileSync(
    rcFile,
    `${examShellBootstrap({ ...options, interactivePrompt: true, rcFilePath: rcFile })}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );

  const extraBinDirs: string[] = [];
  if (options.kubectlBinary && options.kubectlBinary.includes('/')) {
    extraBinDirs.push(dirname(options.kubectlBinary));
  }

  const env = buildSanitizedTerminalEnv({
    clusterName: options.clusterName,
    kubeconfig: options.kubeconfig,
    home: isolatedHome,
    denyShimDir: options.sandboxBroker?.denyShimDir,
    extraBinDirs,
  });

  return {
    shell: '/bin/bash',
    args: ['--rcfile', rcFile],
    env,
    cwd: options.cwd ?? isolatedHome,
  };
}

/**
 * Bridge a PTY and a socket.
 *
 * - Every PTY output chunk is unconditionally wrapped in
 *   `{ "type": "output", "data": chunk }` so stdout can never spoof control frames.
 * - Client `input` messages are pre-filtered line-by-line against Layer 2
 *   command policy BEFORE `\r`/`\n` is forwarded to the PTY.
 */
export function attachTerminal(
  socket: TerminalSocket,
  pty: PtyProcessLike,
  options: AttachTerminalOptions = {},
): void {
  const tracker = new TerminalInputLineTracker();
  let socketClosed = false;

  const getContext = options.getContext ?? (() => 'workstation');
  const isAdminOverrideActive = options.isAdminOverrideActive ?? (() => false);

  pty.onData((data) => {
    if (socketClosed) return;
    socket.send(makeTerminalOutputFrame(data));
  });
  pty.onExit(() => {
    if (socketClosed) return;
    socketClosed = true;
    socket.close();
  });

  const handleInputChunk = (chunk: string) => {
    if (socketClosed) return;
    options.onActivity?.();
    tracker.processChunk(chunk, {
      onPassthrough: (data) => {
        options.onInputData?.(data);
        if (!socketClosed) pty.write(data);
      },
      onSubmitLine: (line) => {
        if (socketClosed) return 'block';
        const context = getContext();
        const decision = classifyTerminalCommand(line, {
          context,
          adminOverrideActive: isAdminOverrideActive(),
          allowLab17ChrootHost: isExactLab17ChrootHostCommand(line) && Boolean(options.isLab17ChrootAllowed?.()),
        });
        if (decision.action === 'blocked') {
          // Cancel any partially echoed command line in the PTY before execution.
          pty.write('\x03');
          options.onPolicyDecision?.(line, decision, context);
          return 'block';
        }
        if (decision.action === 'warning') {
          options.onPolicyDecision?.(line, decision, context);
          return 'forward';
        }
        options.onAllowedCommand?.(line, context);
        if (options.onDirectSshLine && options.onDirectSshLine(line)) {
          pty.write('\x03');
          return 'block';
        }
        return 'forward';
      },
    });
  };

  socket.onMessage((raw) => {
    if (socketClosed) return;
    let message: TerminalMessage;
    try {
      message = JSON.parse(raw) as TerminalMessage;
    } catch {
      handleInputChunk(raw);
      return;
    }
    if (message && typeof message === 'object' && message.type === 'input' && typeof message.data === 'string') {
      handleInputChunk(message.data);
    } else if (message && typeof message === 'object' && message.type === 'heartbeat') {
      // Keep an open, otherwise-quiet terminal session alive.  Heartbeats are
      // deliberately side-effect free apart from refreshing the sandbox idle
      // lease; they are not forwarded to the PTY.
      options.onActivity?.();
    } else if (message && typeof message === 'object' && message.type === 'resize') {
      const dims = validateTerminalDimensions(
        (message as { cols?: unknown }).cols,
        (message as { rows?: unknown }).rows,
      );
      if (dims) {
        pty.resize(dims.cols, dims.rows);
      }
    }
  });

  socket.onClose(() => {
    socketClosed = true;
    pty.kill();
  });
}
