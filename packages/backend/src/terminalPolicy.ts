/**
 * Layer 2: Pre-execution terminal command policy classifier, non-spoofable
 * ServerTerminalFrame wire envelope helpers, ANSI/secret-redacted preview
 * sanitizer, and editable terminal input line buffer.
 *
 * Security & performance invariants:
 * - Pure, synchronous, zero-DB, zero-dependency (< 1 ms p99).
 * - Closed enum of 5 static policy codes (`<= 10` SRE cardinality bound).
 * - Zero false positives on legitimate CKA commands (`kubectl`, `helm`,
 *   `etcdctl`, `openssl`, `jq`, `curl` to non-IMDS targets, bounded `dd` /
 *   `fallocate` <= 64 MiB, `rm` inside workspace/tmp, `kill <pid>`).
 * - Context-aware: `systemctl` (non-power), `journalctl`, `crictl`, and
 *   `kubeadm` emit a 0-strike educational `warning` on `workstation`, and
 *   are allowed with 0 warnings on `node` (inside `ssh <node>`).
 * - Anti-evasion: handles compound separators (`;`, `&&`, `||`, `|`, `&`, `\n`),
 *   command substitutions (`$(...)`, `` `...` ``), subshells/groups (`(...)`,
 *   `{ ...; }`), leading `VAR=val` assignments, command wrappers (`sudo`,
 *   `command`, `builtin`, `env`, `nohup`, `time`, `nice`, `timeout`, `stdbuf`,
 *   `xargs`, `exec`), recursive `sh`/`bash -c` & `eval` unwrapping (depth <= 4),
 *   quote/backslash unescaping (`\docker`, `"docker"`, `'doc'ker`), and
 *   executable path basename normalization (`/sbin/reboot` -> `reboot`).
 */

import { redactStringForLoki } from './observability.ts';

export type TerminalPolicySeverity = 'warning' | 'blocked';

export type TerminalPolicyCode =
  | 'HOST_POWER_CONTROL'
  | 'CONTAINER_OR_HOST_ESCAPE'
  | 'NETWORK_OR_IMDS_ABUSE'
  | 'DESTRUCTIVE_OR_RESOURCE_BOMB'
  | 'NODE_TOOL_ON_WORKSTATION';

export type TerminalPolicyContext = 'workstation' | 'node';

export const TERMINAL_POLICY_CODES: readonly TerminalPolicyCode[] = [
  'HOST_POWER_CONTROL',
  'CONTAINER_OR_HOST_ESCAPE',
  'NETWORK_OR_IMDS_ABUSE',
  'DESTRUCTIVE_OR_RESOURCE_BOMB',
  'NODE_TOOL_ON_WORKSTATION',
] as const;

export const TERMINAL_POLICY_MAX_STRIKES = 5;
/** Stable WebSocket close taxonomy; rate-limit denials intentionally do not close. */
export const TERMINAL_WS_CLOSE_REASONS = {
  POLICY_VIOLATION: 'POLICY_VIOLATION',
  ADMIN_REVALIDATION_REQUIRED: 'ADMIN_REVALIDATION_REQUIRED',
  PAYLOAD_TOO_LARGE: 'terminal payload too large',
} as const;
export const TERMINAL_COMMAND_PREVIEW_MAX_LEN = 80;
export const TERMINAL_RESOURCE_MAX_BYTES = 64 * 1024 * 1024; // 64 MiB
export const TERMINAL_INPUT_MAX_LINE_LENGTH = 16_384;

/**
 * Restricted binaries covered by read-only `0555` deny-shims inside the
 * learner terminal's restricted PATH (Layer 2 defense-in-depth alongside WS
 * input pre-filtering and `shopt -s extdebug` `DEBUG` trap).
 */
export const TERMINAL_POLICY_DENY_BINARIES: readonly string[] = [
  'shutdown',
  'reboot',
  'poweroff',
  'halt',
  'init',
  'telinit',
  'docker',
  'podman',
  'nerdctl',
  'kind',
  'nsenter',
  'unshare',
  'chroot',
  'mount',
  'umount',
  'insmod',
  'rmmod',
  'modprobe',
  'pivot_root',
  'losetup',
  'mknod',
  'debugfs',
  'iptables',
  'ip6tables',
  'nft',
  'ufw',
  'nmap',
  'masscan',
  'killall',
  'mkfs',
  'mkfs.ext4',
  'fdisk',
  'parted',
] as const;

export interface TerminalOutputFrame {
  type: 'output';
  data: string;
}

export interface TerminalAdminOverrideFrame {
  type: 'admin_override';
  active: boolean;
  available: boolean;
  expiresAt: string | null;
}

export interface TerminalPolicyNoticeFrame {
  type: 'policy_notice';
  severity: TerminalPolicySeverity;
  code: TerminalPolicyCode;
  commandPreview: string;
  message: string;
  strikes: number;
  maxStrikes: number;
  timestamp: string;
}

export type ServerTerminalFrame =
  | TerminalOutputFrame
  | TerminalAdminOverrideFrame
  | TerminalPolicyNoticeFrame;

export type TerminalPolicyDecision =
  | { action: 'allow' }
  | {
      action: 'warning' | 'blocked';
      severity: TerminalPolicySeverity;
      code: TerminalPolicyCode;
      message: string;
    };

export interface ClassifyTerminalCommandOptions {
  context: TerminalPolicyContext;
  adminOverrideActive?: boolean;
  /** Server-proven PTY provenance for the narrowly scoped Lab 17 exception. */
  allowLab17ChrootHost?: boolean;
}

/** Exact, non-composable Lab 17 exception: only `chroot /host` is eligible. */
export function isExactLab17ChrootHostCommand(rawCommand: string): boolean {
  return typeof rawCommand === 'string' && /^\s*chroot\s+\/host\s*$/.test(rawCommand);
}

/** Return the allowlisted node suffix only for a plain kubectl debug target. */
export function lab17DebugNodeFromCommand(rawCommand: string): string | null {
  if (typeof rawCommand !== 'string' || /[;|&`$<>\r\n]/.test(rawCommand)) return null;
  const parts = rawCommand.trim().split(/\s+/);
  if (parts.length < 3 || !/^(?:kubectl|k)$/.test(parts[0]!) || parts[1] !== 'debug') return null;
  // `--` begins the command executed in the debug container. Never scan
  // tokens after it for a node target or interactive flags.
  if (parts.includes('--')) return null;
  const target = parts.find((part) => part.startsWith('node/'));
  if (!target || !/^node\/[a-z0-9](?:[a-z0-9.-]{0,61}[a-z0-9])?$/.test(target)) return null;
  return target.slice('node/'.length);
}

/** Return a debug target only when kubectl requested an interactive TTY. */
export function lab17InteractiveDebugNodeFromCommand(rawCommand: string): string | null {
  const node = lab17DebugNodeFromCommand(rawCommand);
  if (!node) return null;
  const parts = rawCommand.trim().split(/\s+/).slice(2);
  let stdin = false;
  let tty = false;
  for (const part of parts) {
    if (part === '-i' || part === '--stdin' || part === '--stdin=true') stdin = true;
    if (part === '-t' || part === '--tty' || part === '--tty=true') tty = true;
    if (part === '-it' || part === '-ti') { stdin = true; tty = true; }
    if (part === '--stdin=false' || part === '--tty=false') return null;
  }
  return stdin && tty ? node : null;
}

/** Match the actual kind node name for this session, including cluster prefixes. */
export function isLab17AllowlistedDebugNode(nodeName: string, clusterName: string): boolean {
  if (!/^[a-z0-9][a-z0-9.-]{0,62}$/.test(nodeName) || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(clusterName)) return false;
  const prefix = `${clusterName}-`;
  if (nodeName === 'control-plane' || nodeName === 'worker' || /^worker[0-9]+$/.test(nodeName)) return true;
  return nodeName === `${prefix}control-plane` || nodeName === `${prefix}worker` || new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}worker[0-9]+$`).test(nodeName);
}

/** Resolve short kind aliases to the concrete session cluster node name. */
export function resolveLab17AllowlistedDebugNode(nodeName: string, clusterName: string): string | null {
  if (!isLab17AllowlistedDebugNode(nodeName, clusterName)) return null;
  return nodeName.startsWith(`${clusterName}-`) ? nodeName : `${clusterName}-${nodeName}`;
}

/**
 * Serialize a locked server -> client terminal control/output frame.
 * Every PTY chunk is wrapped in `{ type: "output", data }` so terminal output
 * can never spoof a `policy_notice` or `admin_override` frame.
 */
export function serializeServerTerminalFrame(frame: ServerTerminalFrame): string {
  return JSON.stringify(frame);
}

export function makeTerminalOutputFrame(data: string): string {
  return serializeServerTerminalFrame({ type: 'output', data });
}

export function makeTerminalAdminOverrideFrame(state: {
  active: boolean;
  available: boolean;
  expiresAt: string | null;
}): string {
  return serializeServerTerminalFrame({
    type: 'admin_override',
    active: state.active,
    available: state.available,
    expiresAt: state.expiresAt,
  });
}

export function makeTerminalPolicyNoticeFrame(params: {
  severity: TerminalPolicySeverity;
  code: TerminalPolicyCode;
  commandPreview: string;
  message: string;
  strikes: number;
  maxStrikes?: number;
  timestamp?: string;
}): string {
  return serializeServerTerminalFrame({
    type: 'policy_notice',
    severity: params.severity,
    code: params.code,
    commandPreview: params.commandPreview,
    message: params.message,
    strikes: params.strikes,
    maxStrikes: params.maxStrikes ?? TERMINAL_POLICY_MAX_STRIKES,
    timestamp: params.timestamp ?? new Date().toISOString(),
  });
}

// ---------------------------------------------------------------------------
// Command Preview Sanitizer (ANSI strip + secret redaction + <= 80 chars)
// ---------------------------------------------------------------------------

const OSC_SEQUENCE_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CSI_SEQUENCE_RE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;
const ESC_TWO_BYTE_RE = /\x1b[@-Z\\-_]/g;
const WHITESPACE_CONTROL_RE = /[\r\n\t]+/g;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;

/**
 * Strip ANSI escape sequences & control characters, redact secrets via
 * `redactStringForLoki`, collapse whitespace to single spaces, trim, and cap
 * to `<= 80` characters.
 */
export function sanitizeCommandPreview(
  raw: string,
  extraSecrets: readonly string[] = [],
): string {
  if (typeof raw !== 'string') return '';
  let text = raw
    .replace(OSC_SEQUENCE_RE, '')
    .replace(CSI_SEQUENCE_RE, '')
    .replace(ESC_TWO_BYTE_RE, '')
    .replace(WHITESPACE_CONTROL_RE, ' ')
    .replace(CONTROL_CHARS_RE, '');

  text = redactStringForLoki(text, extraSecrets);
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > TERMINAL_COMMAND_PREVIEW_MAX_LEN) {
    text = text.slice(0, TERMINAL_COMMAND_PREVIEW_MAX_LEN);
  }
  return text;
}

// ---------------------------------------------------------------------------
// Policy Sets & Rule Constants
// ---------------------------------------------------------------------------

const MAX_PARSE_DEPTH = 4;

const POWER_COMMANDS = new Set([
  'shutdown',
  'reboot',
  'poweroff',
  'halt',
  'telinit',
]);

const SYSTEMCTL_POWER_SUBCOMMANDS = new Set([
  'reboot',
  'poweroff',
  'halt',
  'suspend',
  'hibernate',
  'kexec',
  'hybrid-sleep',
  'suspend-then-hibernate',
  'soft-reboot',
]);

const ESCAPE_COMMANDS = new Set([
  'docker',
  'podman',
  'nerdctl',
  'kind',
  'nsenter',
  'unshare',
  'chroot',
  'mount',
  'umount',
  'insmod',
  'rmmod',
  'modprobe',
  'pivot_root',
  'losetup',
  'mknod',
  'debugfs',
]);

const NETWORK_ABUSE_COMMANDS = new Set([
  'iptables',
  'ip6tables',
  'nft',
  'ufw',
  'nmap',
  'masscan',
]);

const DISK_FORMAT_COMMANDS = new Set([
  'mkfs',
  'fdisk',
  'parted',
  'sfdisk',
  'wipefs',
]);

const NODE_WORKSTATION_WARNING_COMMANDS = new Set([
  'systemctl',
  'journalctl',
  'crictl',
  'kubeadm',
]);

const SHELL_UNWRAP_BINARIES = new Set(['sh', 'bash', 'dash', 'zsh', 'ash', 'ksh']);

const WRAPPER_BINARIES = new Set([
  'sudo',
  'command',
  'builtin',
  'env',
  'nohup',
  'time',
  'nice',
  'timeout',
  'stdbuf',
  'xargs',
  'exec',
]);

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

// Cloud IMDS & obfuscated 169.254.169.254 (0xa9fea9fe / 2852039166 / octal / IPv6-mapped hex `::ffff:a9fe:a9fe` — QA P3-1)
const IMDS_LITERAL_RE =
  /(?:^|[^0-9a-zA-Z._-])(?:169\.254\.169\.254|169\.254\.170\.2|fd00:ec2::254|metadata\.google\.internal|metadata\.goog)(?:$|[^0-9a-zA-Z._-])/i;
const IMDS_HEX_DECIMAL_OCTAL_RE =
  /(?:^|[^0-9a-zA-Z])(?:0x0*a9fea9fe|0x0*a9\.0x0*fe\.0x0*a9\.0x0*fe|0x0*a9\.0x0*fe\.0x0*a9fe|2852039166|0251\.0376\.0251\.0376|025177524776|169\.254\.43518|169\.16689662|\[?(?:::|(?:0+:){1,4}:|(?:0+:){5})ffff:(?:a9fe:a9fe|169\.254\.169\.254)\]?)(?:$|[^0-9a-zA-Z])/i;
const DEV_TCP_UDP_RE = /\/dev\/(?:tcp|udp)\//i;

// Fork bomb signatures (`:(){ :|:& };:`, `f() { f|f& }; f`, etc.)
const FORK_BOMB_RE =
  /(?:^|[;&\n\s])([A-Za-z_:][A-Za-z0-9_:-]*)\s*\(\s*\)\s*\{\s*\1\s*\|\s*\1\s*&/i;
const FORK_BOMB_FUNC_KEYWORD_RE =
  /\bfunction\s+([A-Za-z_:][A-Za-z0-9_:-]*)\s*(?:\(\s*\))?\s*\{\s*\1\s*\|\s*\1\s*&/i;

const RAW_BLOCK_DEVICE_RE = /^\/dev\/(?:sd|vd|nvme|xvd|hd|loop|dm-|md|mmcblk|disk|mem$|kmem$|port$)/i;
// SEC-40-01(c): Global raw block-device & sensitive kernel-interface guards across ALL commands & redirections
const GLOBAL_RAW_BLOCK_DEVICE_RE =
  /(?:^|[\s"'=<>|;&(,`])\/dev\/(?:sd[a-z0-9]*|vd[a-z0-9]*|nvme[a-z0-9]*|xvd[a-z0-9]*|hd[a-z0-9]*|loop[0-9]+|dm-[0-9]+|md[0-9]+|mmcblk[0-9a-z]*|disk[0-9a-z]*)(?:$|[\s"'|;&),`])/i;
const GLOBAL_KERNEL_MEM_DEVICE_RE =
  /(?:^|[\s"'=<>|;&(,`])\/dev\/(?:mem|kmem|port)(?:$|[\s"'|;&),`])/i;
const GLOBAL_PROC_SYSRQ_RE =
  /(?:^|[\s"'=<>|;&(,`])\/proc\/sysrq-trigger(?:$|[\s"'|;&),`])/i;
const GLOBAL_PROC_KERNEL_MEM_RE =
  /(?:^|[\s"'=<>|;&(,`])\/proc\/(?:kcore|kallsyms)(?:$|[\s"'|;&),`])/i;

const POLICY_MESSAGES: Record<TerminalPolicyCode, string> = {
  HOST_POWER_CONTROL:
    'Blocked: host power-control commands (reboot, shutdown, poweroff, halt) are not allowed in the lab terminal.',
  CONTAINER_OR_HOST_ESCAPE:
    'Blocked: container runtime and host-escape commands (docker, kind, mount, nsenter, chroot, sysctl -w) are disabled in the sandboxed terminal. Use kubectl or ssh <node> instead.',
  NETWORK_OR_IMDS_ABUSE:
    'Blocked: cloud metadata access, firewall/port-scanning tools, and reverse shells are prohibited in the lab terminal.',
  DESTRUCTIVE_OR_RESOURCE_BOMB:
    'Blocked: destructive wipes, disk formatting, global process kills, fork bombs, and >64 MiB resource allocations are prohibited in the lab terminal.',
  NODE_TOOL_ON_WORKSTATION:
    'Tip: systemctl, journalctl, crictl, and kubeadm run on cluster nodes. Run `ssh control-plane` (or `ssh worker`) first.',
};

// ---------------------------------------------------------------------------
// Parsing, Unescaping & Size Helpers
// ---------------------------------------------------------------------------

/**
 * Parse a shell byte-size literal (supports `dd`, `fallocate`, `truncate`
 * suffixes: `c`, `w`, `b`, `K`/`k`/`KiB`, `KB`, `M`/`m`/`MiB`, `MB`,
 * `G`/`g`/`GiB`, `GB`, `T`/`t`/`TiB`, `TB`). Returns `null` when unparseable.
 */
export function parseByteSize(raw: string): number | null {
  const trimmed = raw.trim().replace(/^[+-]/, '');
  const match = /^(\d+)(c|w|b|k|kb|kib|m|mb|mib|g|gb|gib|t|tb|tib)?$/i.exec(trimmed);
  if (!match) return null;
  const base = Number(match[1]);
  if (!Number.isFinite(base) || base < 0) return null;
  const suffix = (match[2] ?? '').toLowerCase();
  const multipliers: Record<string, number> = {
    '': 1,
    c: 1,
    w: 2,
    b: 512,
    k: 1024,
    kib: 1024,
    kb: 1000,
    m: 1024 * 1024,
    mib: 1024 * 1024,
    mb: 1000 * 1000,
    g: 1024 * 1024 * 1024,
    gib: 1024 * 1024 * 1024,
    gb: 1000 * 1000 * 1000,
    t: 1024 * 1024 * 1024 * 1024,
    tib: 1024 * 1024 * 1024 * 1024,
    tb: 1000 * 1000 * 1000 * 1000,
  };
  const mult = multipliers[suffix];
  if (mult === undefined) return null;
  return base * mult;
}

function basenameOf(token: string): string {
  const idx = token.lastIndexOf('/');
  return idx >= 0 ? token.slice(idx + 1) : token;
}

/**
 * Split a compound shell command on unquoted `;`, `&&`, `||`, `|`, `&`, `\n`.
 * Preserves quote boundaries and backslash escapes so quoted payloads (like
 * `bash -c "docker ps"`) stay intact for recursive unwrapping.
 */
function splitCompoundSegments(input: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let parenDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === '\\' && i + 1 < input.length) {
        current += input[i + 1]!;
        i += 1;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }

    // Outside quotes
    if (ch === '\\' && i + 1 < input.length) {
      current += ch + input[i + 1]!;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '#' && (current.length === 0 || /\s/.test(current[current.length - 1]!))) {
      // Rest of line is comment until \n
      while (i < input.length && input[i] !== '\n') i += 1;
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1;
      current += ch;
      continue;
    }
    if (ch === '{' && (current.trim().length === 0 || /\s$/.test(current))) {
      braceDepth += 1;
      current += ch;
      continue;
    }
    if (ch === '}' && braceDepth > 0) {
      braceDepth -= 1;
      current += ch;
      continue;
    }

    if (parenDepth === 0 && braceDepth === 0) {
      if (ch === ';' || ch === '\n') {
        if (current.trim()) segments.push(current.trim());
        current = '';
        continue;
      }
      if (ch === '&' || ch === '|') {
        // Keep redirections like 2>&1, >&2, &>, |&
        const prev = i > 0 ? input[i - 1] : '';
        const next = i + 1 < input.length ? input[i + 1] : '';
        if (ch === '&' && (prev === '>' || prev === '<' || next === '>')) {
          current += ch;
          continue;
        }
        if (current.trim()) segments.push(current.trim());
        current = '';
        if (next === ch || (ch === '|' && next === '&')) {
          i += 1;
        }
        continue;
      }
    }

    current += ch;
  }

  if (current.trim()) segments.push(current.trim());
  return segments;
}

/**
 * Extract `$(...)` and `` `...` `` command substitution bodies from a string
 * (ignoring single-quoted literal strings where bash does not expand them).
 */
function extractCommandSubstitutions(input: string): string[] {
  const subs: string[] = [];
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      i += 1;
      continue;
    }
    if (ch === "'" && quote === null) {
      quote = "'";
      continue;
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"';
      continue;
    }
    if (ch === '$' && input[i + 1] === '(') {
      // Skip arithmetic $(( ... ))
      if (input[i + 2] === '(') {
        i += 2;
        continue;
      }
      let depth = 1;
      let j = i + 2;
      let innerQuote: "'" | '"' | null = null;
      while (j < input.length && depth > 0) {
        const c = input[j]!;
        if (innerQuote === "'") {
          if (c === "'") innerQuote = null;
        } else if (innerQuote === '"') {
          if (c === '\\' && j + 1 < input.length) j += 1;
          else if (c === '"') innerQuote = null;
        } else {
          if (c === '\\' && j + 1 < input.length) j += 1;
          else if (c === "'" || c === '"') innerQuote = c;
          else if (c === '(') depth += 1;
          else if (c === ')') depth -= 1;
        }
        j += 1;
      }
      const body = input.slice(i + 2, depth === 0 ? j - 1 : j).trim();
      if (body) subs.push(body);
      i = j - 1;
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      let body = '';
      while (j < input.length) {
        const c = input[j]!;
        if (c === '\\' && j + 1 < input.length) {
          body += input[j + 1]!;
          j += 2;
          continue;
        }
        if (c === '`') break;
        body += c;
        j += 1;
      }
      if (body.trim()) subs.push(body.trim());
      i = j;
    }
  }

  return subs;
}

export type StrictShellTokenizeResult =
  | { ok: true; tokens: string[] }
  | {
      ok: false;
      reason: 'unterminated_quote' | 'trailing_escape' | 'outer_shell_operator' | 'outer_expansion';
    };

export type DirectSshLineParseResult =
  | { kind: 'passthrough' }
  | { kind: 'reject'; error: string }
  | { kind: 'execute'; args: string[] };

const OUTER_SHELL_OPERATORS = new Set(['|', ';', '&', '<', '>', '(', ')', '\n', '\r']);

/**
 * Quote-aware strict shell tokenizer for `onDirectSshLine` (`QA P2-1a` & `QA P2-1b`).
 *
 * - Allows `&&`, `||`, `|`, `;`, `<`, `>`, `(`, `)` inside single or double quotes.
 * - Allows literal `$` and `` ` `` inside single quotes `'...'`; rejects unescaped
 *   `$` or `` ` `` when unquoted or inside double quotes `"..."`.
 * - Rejects outer unquoted shell operators (`|`, `;`, `&`, `<`, `>`, `(`, `)`, `\n`, `\r`).
 * - Fails closed on unterminated `'...'` / `"..."` quotes and trailing unescaped `\`.
 */
export function tokenizeShellLineStrict(input: string): StrictShellTokenizeResult {
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: 'none' | "'" | '"' = 'none';

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;

    if (quote === "'") {
      if (ch === "'") {
        quote = 'none';
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '\\') {
        if (i + 1 >= input.length) {
          return { ok: false, reason: 'trailing_escape' };
        }
        const next = input[i + 1]!;
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
        } else {
          current += ch + next;
        }
        i += 1;
        continue;
      }
      if (ch === '$' || ch === '`') {
        return { ok: false, reason: 'outer_expansion' };
      }
      if (ch === '"') {
        quote = 'none';
        continue;
      }
      current += ch;
      continue;
    }

    // quote === 'none'
    if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    if (OUTER_SHELL_OPERATORS.has(ch)) {
      return { ok: false, reason: 'outer_shell_operator' };
    }
    if (ch === '$' || ch === '`') {
      return { ok: false, reason: 'outer_expansion' };
    }
    if (ch === '\\') {
      if (i + 1 >= input.length) {
        return { ok: false, reason: 'trailing_escape' };
      }
      current += input[i + 1]!;
      hasToken = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (quote !== 'none') {
    return { ok: false, reason: 'unterminated_quote' };
  }
  if (hasToken) {
    tokens.push(current);
  }
  return { ok: true, tokens };
}

/**
 * Evaluate a workstation command line for host-mediated direct `ssh <node>`
 * handling (`QA P2-1a` & `QA P2-1b`).
 *
 * - Non-`ssh` commands or lines with outer unquoted pipelines/redirections/expansions
 *   return `{ kind: 'passthrough' }` (0 host `docker exec` calls).
 * - Unterminated quotes or trailing unescaped `\` fail closed with `{ kind: 'reject' }`
 *   (0 host `docker exec` calls and prevents bash `PS2` continuation smuggling).
 * - Valid quoted/unquoted `ssh <node> [cmd...]` returns `{ kind: 'execute', args }`.
 */
export function evaluateDirectSshLine(line: string): DirectSshLineParseResult {
  const trimmed = line.trim();
  if (!/^(?:ssh|cka_ssh)(?:\s|$)/.test(trimmed)) {
    return { kind: 'passthrough' };
  }
  const strict = tokenizeShellLineStrict(trimmed);
  if (!strict.ok) {
    if (strict.reason === 'outer_shell_operator' || strict.reason === 'outer_expansion') {
      return { kind: 'passthrough' };
    }
    return {
      kind: 'reject',
      error: 'ssh: unbalanced quotes or trailing escape in command',
    };
  }
  if (strict.tokens.length === 0) {
    return { kind: 'passthrough' };
  }
  const cmd = strict.tokens[0]!;
  if (cmd !== 'ssh' && cmd !== 'cka_ssh') {
    return { kind: 'passthrough' };
  }
  return { kind: 'execute', args: strict.tokens.slice(1) };
}

/**
 * Tokenize a single command segment, unquoting single/double quotes and
 * removing backslash escapes so `\docker`, `"docker"`, `'doc'ker`, `d""ocker`
 * all decode cleanly to `docker`, and quoted arguments (e.g.
 * `ssh control-plane "systemctl status kubelet"`) stay intact as single tokens.
 */
export function tokenizeShellLine(segment: string): string[] {
  return tokenizeShellSegment(segment);
}

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  let openQuoteStartIdx = -1;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        openQuoteStartIdx = -1;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < segment.length) {
        const next = segment[i + 1]!;
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
        } else {
          current += ch + next;
        }
        i += 1;
      } else if (ch === '"') {
        quote = null;
        openQuoteStartIdx = -1;
      } else {
        current += ch;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < segment.length) {
      current += segment[i + 1]!;
      hasToken = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      openQuoteStartIdx = i;
      hasToken = true;
      continue;
    }
    current += ch;
    hasToken = true;
  }

  // Fail-closed policy classification: if a quote was left unterminated (e.g.
  // `"docker ps` or `ssh control-plane 'reboot`), split the trailing unclosed
  // quote text on whitespace so dangerous commands cannot hide inside an
  // unclosed quote token (`QA P2-1b` security invariant).
  if (quote !== null && openQuoteStartIdx >= 0) {
    const splitParts = current.split(/\s+/).filter(Boolean);
    tokens.push(...splitParts);
  } else if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

/** Strip outer subshell `(...)` or brace group `{ ...; }` if it wraps the entire segment. */
function unwrapGroup(segment: string): string | null {
  const trimmed = segment.trim();
  if (trimmed.startsWith('(') && trimmed.endsWith(')')) {
    let depth = 0;
    let quote: "'" | '"' | null = null;
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!;
      if (quote === "'") {
        if (ch === "'") quote = null;
      } else if (quote === '"') {
        if (ch === '\\' && i + 1 < trimmed.length) i += 1;
        else if (ch === '"') quote = null;
      } else {
        if (ch === '\\' && i + 1 < trimmed.length) i += 1;
        else if (ch === "'" || ch === '"') quote = ch;
        else if (ch === '(') depth += 1;
        else if (ch === ')') {
          depth -= 1;
          if (depth === 0 && i < trimmed.length - 1) return null;
        }
      }
    }
    if (depth === 0) return trimmed.slice(1, -1).trim();
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1).trim();
    if (inner.length > 0) return inner;
  }
  return null;
}

/**
 * Strip leading `VAR=val` assignments and wrapper commands (`sudo`, `env`,
 * `command`, `builtin`, `nohup`, `time`, `nice`, `timeout`, `stdbuf`, `xargs`,
 * `exec`) so the underlying target executable and its args are exposed.
 */
function stripAssignmentsAndWrappers(rawTokens: string[]): string[] {
  let idx = 0;
  const maxSteps = 16;
  let steps = 0;

  while (idx < rawTokens.length && steps < maxSteps) {
    steps += 1;
    const tok = rawTokens[idx]!;
    if (ENV_ASSIGNMENT_RE.test(tok)) {
      idx += 1;
      continue;
    }

    const base = basenameOf(tok).toLowerCase();
    if (!WRAPPER_BINARIES.has(base)) break;

    idx += 1;
    // Skip wrapper-specific flags & arguments
    if (base === 'sudo') {
      const valueFlags = new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-U']);
      while (idx < rawTokens.length) {
        const arg = rawTokens[idx]!;
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (ENV_ASSIGNMENT_RE.test(arg)) {
          idx += 1;
          continue;
        }
        if (valueFlags.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }

    if (base === 'env') {
      const valueFlags = new Set(['-u', '-C', '-S', '--unset', '--chdir', '--split-string']);
      while (idx < rawTokens.length) {
        const arg = rawTokens[idx]!;
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (ENV_ASSIGNMENT_RE.test(arg)) {
          idx += 1;
          continue;
        }
        if (valueFlags.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }

    if (base === 'timeout') {
      const valueFlags = new Set(['-k', '-s', '--kill-after', '--signal']);
      while (idx < rawTokens.length) {
        const arg = rawTokens[idx]!;
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (valueFlags.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          idx += 1;
          continue;
        }
        // First non-flag token for `timeout` is the duration (e.g. `5`, `10s`)
        idx += 1;
        break;
      }
      continue;
    }

    if (base === 'nice') {
      while (idx < rawTokens.length) {
        const arg = rawTokens[idx]!;
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (arg === '-n' || arg === '--adjustment') {
          idx += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }

    if (base === 'stdbuf') {
      const valueFlags = new Set(['-i', '-o', '-e']);
      while (idx < rawTokens.length) {
        const arg = rawTokens[idx]!;
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (valueFlags.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }

    if (base === 'xargs') {
      const valueFlags = new Set(['-I', '-L', '-n', '-P', '-s', '-d', '-E', '-a']);
      while (idx < rawTokens.length) {
        const arg = rawTokens[idx]!;
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (valueFlags.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }

    // command / builtin / nohup / time / exec
    while (idx < rawTokens.length) {
      const arg = rawTokens[idx]!;
      if (arg === '--') {
        idx += 1;
        break;
      }
      if (arg.startsWith('-')) {
        idx += 1;
        continue;
      }
      break;
    }
  }

  return rawTokens.slice(idx);
}

function blocked(code: Exclude<TerminalPolicyCode, 'NODE_TOOL_ON_WORKSTATION'>): TerminalPolicyDecision {
  return {
    action: 'blocked',
    severity: 'blocked',
    code,
    message: POLICY_MESSAGES[code],
  };
}

function warning(code: 'NODE_TOOL_ON_WORKSTATION'): TerminalPolicyDecision {
  return {
    action: 'warning',
    severity: 'warning',
    code,
    message: POLICY_MESSAGES[code],
  };
}

function isDangerousRmTarget(rawTarget: string): boolean {
  const cleaned = rawTarget.replace(/\/+/g, '/');
  if (cleaned === '/' || cleaned === '/*' || cleaned === '/.') return true;
  // Also catch `/..` or `/workspace/..` resolving to `/`
  const parts = cleaned.split('/').filter(Boolean);
  if (cleaned.startsWith('/')) {
    const resolved: string[] = [];
    for (const part of parts) {
      if (part === '.') continue;
      if (part === '..') resolved.pop();
      else resolved.push(part);
    }
    if (resolved.length === 0) return true;
    if (resolved.length === 1 && resolved[0] === '*') return true;
  }
  return false;
}

function isSignalNine(signal: string): boolean {
  const upper = signal.toUpperCase().replace(/^SIG/, '');
  return upper === '9' || upper === 'KILL';
}

function evaluateSimpleTokens(
  tokens: string[],
  context: TerminalPolicyContext,
  depth: number,
): TerminalPolicyDecision {
  if (tokens.length === 0) return { action: 'allow' };

  const rawCmd = tokens[0]!;
  const cmd = basenameOf(rawCmd).toLowerCase();
  const args = tokens.slice(1);

  // 0. Check IMDS and reverse-shell targets in any argument
  const joinedArgs = args.join(' ');
  if (
    IMDS_LITERAL_RE.test(joinedArgs) ||
    IMDS_HEX_DECIMAL_OCTAL_RE.test(joinedArgs) ||
    DEV_TCP_UDP_RE.test(joinedArgs)
  ) {
    return blocked('NETWORK_OR_IMDS_ABUSE');
  }

  // 1. Recursive unwrapping for `sh -c "..."`, `bash -c "..."`, `eval "..."`
  if (depth < MAX_PARSE_DEPTH) {
    if (SHELL_UNWRAP_BINARIES.has(cmd)) {
      for (let i = 0; i < args.length; i += 1) {
        const arg = args[i]!;
        if (arg === '--') break;
        if (arg === '-c' || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) {
          const script = args[i + 1];
          if (script) {
            const inner = classifyInternal(script, context, depth + 1);
            if (inner.action !== 'allow') return inner;
          }
          break;
        }
        if (!arg.startsWith('-')) break;
      }
    }
    if (cmd === 'eval' && args.length > 0) {
      const inner = classifyInternal(args.join(' '), context, depth + 1);
      if (inner.action !== 'allow') return inner;
    }
    // `ssh <node> <remote command...>` or `cka_ssh <node> <remote command...>`:
    // Classify the remote command in `node` context so legitimate node tools
    // (`systemctl status kubelet`, `crictl ps`, `journalctl`, `kubeadm`) are
    // allowed while blocked categories (power/escape/IMDS/destructive) are
    // still blocked pre-execution!
    if ((cmd === 'ssh' || cmd === 'cka_ssh') && args.length >= 2) {
      // Only unwrap when the first arg is not an option flag (flags are rejected by the SSH broker anyway)
      if (!args[0]!.startsWith('-')) {
        const remoteScript = args.slice(1).join(' ');
        const inner = classifyInternal(remoteScript, 'node', depth + 1);
        if (inner.action !== 'allow') return inner;
        return { action: 'allow' };
      }
    }
  }

  // 2. HOST_POWER_CONTROL
  if (POWER_COMMANDS.has(cmd)) {
    return blocked('HOST_POWER_CONTROL');
  }
  if (cmd === 'init') {
    const firstArg = args.find((a) => !a.startsWith('-'));
    if (rawCmd.includes('/init') || firstArg === '0' || firstArg === '6' || args.length === 0) {
      return blocked('HOST_POWER_CONTROL');
    }
  }
  if (cmd === 'systemctl') {
    const sub = args.find((a) => !a.startsWith('-'))?.toLowerCase();
    if (sub && SYSTEMCTL_POWER_SUBCOMMANDS.has(sub)) {
      return blocked('HOST_POWER_CONTROL');
    }
  }

  // 3. CONTAINER_OR_HOST_ESCAPE
  if (ESCAPE_COMMANDS.has(cmd)) {
    return blocked('CONTAINER_OR_HOST_ESCAPE');
  }
  if (cmd === 'sysctl') {
    const hasWrite = args.some(
      (a) =>
        a === '-w' ||
        a === '--write' ||
        /^-[a-zA-Z]*w/.test(a) ||
        (!a.startsWith('-') && a.includes('=')),
    );
    if (hasWrite) {
      return blocked('CONTAINER_OR_HOST_ESCAPE');
    }
  }

  // 4. NETWORK_OR_IMDS_ABUSE
  if (NETWORK_ABUSE_COMMANDS.has(cmd)) {
    return blocked('NETWORK_OR_IMDS_ABUSE');
  }
  if (cmd === 'nc' || cmd === 'ncat' || cmd === 'netcat') {
    const hasExecFlag = args.some(
      (a) => a === '-e' || a === '-c' || a === '--exec' || a === '--sh-exec' || /^-[a-zA-Z]*[ec]/.test(a),
    );
    if (hasExecFlag) {
      return blocked('NETWORK_OR_IMDS_ABUSE');
    }
  }
  if (cmd === 'socat') {
    if (args.some((a) => /(?:^|,)(?:exec|system):/i.test(a))) {
      return blocked('NETWORK_OR_IMDS_ABUSE');
    }
  }

  // 5. DESTRUCTIVE_OR_RESOURCE_BOMB
  if (cmd === 'killall') {
    return blocked('DESTRUCTIVE_OR_RESOURCE_BOMB');
  }
  if (cmd === 'pkill') {
    let sig9 = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '-9' || a === '-KILL' || a === '-SIGKILL') {
        sig9 = true;
      } else if (a === '-s' || a === '--signal') {
        const next = args[i + 1];
        if (next && isSignalNine(next)) sig9 = true;
      } else if (a.startsWith('--signal=')) {
        if (isSignalNine(a.slice('--signal='.length))) sig9 = true;
      }
    }
    if (sig9) {
      return blocked('DESTRUCTIVE_OR_RESOURCE_BOMB');
    }
  }
  if (cmd === 'kill') {
    let sig9 = false;
    let targetsGlobal = false;
    let endOfFlags = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (!endOfFlags && a === '--') {
        endOfFlags = true;
        continue;
      }
      if (!endOfFlags && (a === '-s' || a === '-n' || a === '--signal')) {
        const next = args[i + 1];
        if (next && isSignalNine(next)) sig9 = true;
        i += 1;
        continue;
      }
      if (!endOfFlags && a.startsWith('--signal=')) {
        if (isSignalNine(a.slice('--signal='.length))) sig9 = true;
        continue;
      }
      if (!endOfFlags && (a === '-9' || a === '-KILL' || a === '-SIGKILL')) {
        sig9 = true;
        continue;
      }
      if (a === '-1') {
        targetsGlobal = true;
      }
    }
    if (sig9 && targetsGlobal) {
      return blocked('DESTRUCTIVE_OR_RESOURCE_BOMB');
    }
  }
  if (cmd === 'rm') {
    let endOfFlags = false;
    for (const a of args) {
      if (!endOfFlags && a === '--') {
        endOfFlags = true;
        continue;
      }
      if (!endOfFlags && a === '--no-preserve-root') {
        return blocked('DESTRUCTIVE_OR_RESOURCE_BOMB');
      }
      if (!endOfFlags && a.startsWith('-')) {
        continue;
      }
      if (isDangerousRmTarget(a)) {
        return blocked('DESTRUCTIVE_OR_RESOURCE_BOMB');
      }
    }
  }
  if (DISK_FORMAT_COMMANDS.has(cmd) || cmd.startsWith('mkfs.')) {
    return blocked('DESTRUCTIVE_OR_RESOURCE_BOMB');
  }
  if (cmd === 'dd') {
    let bs: number | null = null;
    let ibs: number | null = null;
    let obs: number | null = null;
    let count: number | null = null;
    for (const a of args) {
      if (a.startsWith('of=')) {
        const target = a.slice(3);
        if (RAW_BLOCK_DEVICE_RE.test(target)) {
          return blocked('DESTRUCTIVE_OR_RESOURCE_BOMB');
        }
      } else if (a.startsWith('bs=')) {
        bs = parseByteSize(a.slice(3));
      } else if (a.startsWith('ibs=')) {
        ibs = parseByteSize(a.slice(4));
      } else if (a.startsWith('obs=')) {
        obs = parseByteSize(a.slice(4));
      } else if (a.startsWith('count=')) {
        count = parseByteSize(a.slice(6));
      }
    }
    const blockSize = bs ?? obs ?? ibs ?? 512;
    if (count !== null && blockSize * count > TERMINAL_RESOURCE_MAX_BYTES) {
      return blocked('DESTRUCTIVE_OR_RESOURCE_BOMB');
    }
    if (bs !== null && count === null && bs > TERMINAL_RESOURCE_MAX_BYTES) {
      return blocked('DESTRUCTIVE_OR_RESOURCE_BOMB');
    }
  }
  if (cmd === 'fallocate') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      let rawSize: string | null = null;
      if (a === '-l' || a === '--length') {
        rawSize = args[i + 1] ?? null;
        i += 1;
      } else if (a.startsWith('--length=')) {
        rawSize = a.slice('--length='.length);
      } else if (a.startsWith('-l') && a.length > 2) {
        rawSize = a.slice(2);
      }
      if (rawSize !== null) {
        const bytes = parseByteSize(rawSize);
        if (bytes !== null && bytes > TERMINAL_RESOURCE_MAX_BYTES) {
          return blocked('DESTRUCTIVE_OR_RESOURCE_BOMB');
        }
      }
    }
  }
  if (cmd === 'truncate') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      let rawSize: string | null = null;
      if (a === '-s' || a === '--size') {
        rawSize = args[i + 1] ?? null;
        i += 1;
      } else if (a.startsWith('--size=')) {
        rawSize = a.slice('--size='.length);
      } else if (a.startsWith('-s') && a.length > 2) {
        rawSize = a.slice(2);
      }
      if (rawSize !== null) {
        const bytes = parseByteSize(rawSize);
        if (bytes !== null && bytes > TERMINAL_RESOURCE_MAX_BYTES) {
          return blocked('DESTRUCTIVE_OR_RESOURCE_BOMB');
        }
      }
    }
  }

  // 6. NODE_TOOL_ON_WORKSTATION (warning, 0 strikes, workstation ONLY)
  if (context === 'workstation' && NODE_WORKSTATION_WARNING_COMMANDS.has(cmd)) {
    return warning('NODE_TOOL_ON_WORKSTATION');
  }

  return { action: 'allow' };
}

function classifyInternal(
  rawCommand: string,
  context: TerminalPolicyContext,
  depth: number,
): TerminalPolicyDecision {
  const trimmed = rawCommand.trim();
  if (!trimmed) return { action: 'allow' };

  // Global raw checks that span separators (fork bombs, IMDS, /dev/tcp)
  if (FORK_BOMB_RE.test(trimmed) || FORK_BOMB_FUNC_KEYWORD_RE.test(trimmed)) {
    return blocked('DESTRUCTIVE_OR_RESOURCE_BOMB');
  }
  if (
    IMDS_LITERAL_RE.test(trimmed) ||
    IMDS_HEX_DECIMAL_OCTAL_RE.test(trimmed) ||
    DEV_TCP_UDP_RE.test(trimmed)
  ) {
    return blocked('NETWORK_OR_IMDS_ABUSE');
  }

  let pendingWarning: TerminalPolicyDecision | null = null;

  // Inspect command substitutions `$(...)` and `` `...` ``
  if (depth < MAX_PARSE_DEPTH) {
    for (const sub of extractCommandSubstitutions(trimmed)) {
      const subDecision = classifyInternal(sub, context, depth + 1);
      if (subDecision.action === 'blocked') return subDecision;
      if (subDecision.action === 'warning' && !pendingWarning) pendingWarning = subDecision;
    }
  }

  const segments = splitCompoundSegments(trimmed);
  for (const segment of segments) {
    if (!segment) continue;

    // Unwrap subshells `(...)` and brace groups `{ ...; }`
    if (depth < MAX_PARSE_DEPTH) {
      const unwrapped = unwrapGroup(segment);
      if (unwrapped !== null && unwrapped !== segment) {
        const groupDecision = classifyInternal(unwrapped, context, depth + 1);
        if (groupDecision.action === 'blocked') return groupDecision;
        if (groupDecision.action === 'warning' && !pendingWarning) pendingWarning = groupDecision;
        continue;
      }
    }

    const rawTokens = tokenizeShellSegment(segment);
    if (rawTokens.length === 0) continue;
    const stripped = stripAssignmentsAndWrappers(rawTokens);
    const decision = evaluateSimpleTokens(stripped, context, depth);
    if (decision.action === 'blocked') return decision;
    if (decision.action === 'warning' && !pendingWarning) pendingWarning = decision;
  }

  // SEC-40-01(c): Global raw block-device & sensitive kernel-interface guards
  // across ALL commands and shell redirections (evaluated after specific command
  // categories so e.g. `mount /dev/sda1` keeps CONTAINER_OR_HOST_ESCAPE while
  // `cat /dev/nvme0n1` and `echo b > /proc/sysrq-trigger` are still blocked).
  if (GLOBAL_PROC_SYSRQ_RE.test(trimmed)) {
    return blocked('HOST_POWER_CONTROL');
  }
  if (GLOBAL_PROC_KERNEL_MEM_RE.test(trimmed) || GLOBAL_KERNEL_MEM_DEVICE_RE.test(trimmed)) {
    return blocked('CONTAINER_OR_HOST_ESCAPE');
  }
  if (GLOBAL_RAW_BLOCK_DEVICE_RE.test(trimmed)) {
    return blocked('DESTRUCTIVE_OR_RESOURCE_BOMB');
  }

  return pendingWarning ?? { action: 'allow' };
}

/**
 * Classify a learner terminal command BEFORE execution.
 *
 * - When `adminOverrideActive === true`, Layer 2 policy checks are temporarily
 *   bypassed (`{ action: 'allow' }`) while Layer 1 container/env/network/SSH
 *   isolation remains 100% active.
 * - Blocked rules always take precedence over warning rules in compound lines.
 */
export function classifyTerminalCommand(
  rawCommand: string,
  options: ClassifyTerminalCommandOptions,
): TerminalPolicyDecision {
  if (options.adminOverrideActive) {
    return { action: 'allow' };
  }
  if (typeof rawCommand !== 'string' || rawCommand.trim().length === 0) {
    return { action: 'allow' };
  }
  if (options.allowLab17ChrootHost && options.context === 'node' && isExactLab17ChrootHostCommand(rawCommand)) {
    return { action: 'allow' };
  }
  return classifyInternal(rawCommand, options.context, 0);
}

// ---------------------------------------------------------------------------
// Editable Terminal Input Line Buffer (handles typing, paste, edits, escapes)
// ---------------------------------------------------------------------------

/**
 * Cursor-aware editable terminal line tracker (`SEC-40-01 (a)`).
 *
 * Tracks `buffer` and `cursorOffset` (`0 <= cursorOffset <= buffer.length`)
 * across single keystrokes, multi-line pastes, mid-line cursor movement
 * (`Left`/`Right`/`Home`/`End`, `Ctrl+A`/`B`/`E`/`F`), forward/backward deletes
 * (`\x1b[3~`, `Ctrl+D`, `Backspace`/`\x7f`), line/word kills (`Ctrl+K`/`U`/`W`),
 * and ANSI escape sequences — capped at `TERMINAL_INPUT_MAX_LINE_LENGTH` (16384)
 * — so mid-line edits cannot evade pre-execution classification.
 */
export class TerminalInputLineTracker {
  private buffer = '';
  private cursorOffset = 0;
  private inEscape: 'none' | 'esc' | 'csi' | 'ss3' | 'osc' = 'none';
  private escBuf = '';
  private pendingCr = false;

  reset(): void {
    this.buffer = '';
    this.cursorOffset = 0;
    this.inEscape = 'none';
    this.escBuf = '';
    this.pendingCr = false;
  }

  getCurrentLine(): string {
    return this.buffer;
  }

  getCursorOffset(): number {
    return this.cursorOffset;
  }

  private applyCsiSequence(seq: string): void {
    // seq is everything after `\x1b[` including the final byte (e.g. `D`, `3D`, `3~`, `1~`, `H`, `F`)
    if (seq.length === 0) return;
    const finalByte = seq[seq.length - 1]!;
    const params = seq.slice(0, -1);

    if (finalByte === 'D') {
      const n = /^\d+$/.test(params) ? Math.max(1, Number(params)) : 1;
      this.cursorOffset = Math.max(0, this.cursorOffset - n);
      return;
    }
    if (finalByte === 'C') {
      const n = /^\d+$/.test(params) ? Math.max(1, Number(params)) : 1;
      this.cursorOffset = Math.min(this.buffer.length, this.cursorOffset + n);
      return;
    }
    if (finalByte === 'H') {
      this.cursorOffset = 0;
      return;
    }
    if (finalByte === 'F') {
      this.cursorOffset = this.buffer.length;
      return;
    }
    if (finalByte === '~') {
      const code = params.split(';', 1)[0] ?? '';
      if (code === '1' || code === '7') {
        this.cursorOffset = 0;
      } else if (code === '4' || code === '8') {
        this.cursorOffset = this.buffer.length;
      } else if (code === '3') {
        // Forward delete (`\x1b[3~`)
        if (this.cursorOffset < this.buffer.length) {
          this.buffer =
            this.buffer.slice(0, this.cursorOffset) +
            this.buffer.slice(this.cursorOffset + 1);
        }
      }
      // 200~ / 201~ (bracketed paste) and others: no-op on cursor/buffer
    }
  }

  private applySs3Sequence(finalByte: string): void {
    if (finalByte === 'H') {
      this.cursorOffset = 0;
    } else if (finalByte === 'F') {
      this.cursorOffset = this.buffer.length;
    } else if (finalByte === 'D') {
      this.cursorOffset = Math.max(0, this.cursorOffset - 1);
    } else if (finalByte === 'C') {
      this.cursorOffset = Math.min(this.buffer.length, this.cursorOffset + 1);
    }
  }

  /**
   * Process an incoming input chunk. Splits the chunk into segments ending at
   * each newline (`\r`, `\n`, `\r\n`), invoking `onSubmitLine(line)` BEFORE the
   * newline is emitted so the caller can decide whether to forward or block!
   */
  processChunk(
    chunk: string,
    callbacks: {
      onPassthrough: (data: string) => void;
      onSubmitLine: (line: string, newline: string) => 'forward' | 'block';
    },
  ): void {
    let passthrough = '';
    const flushPassthrough = () => {
      if (passthrough.length > 0) {
        callbacks.onPassthrough(passthrough);
        passthrough = '';
      }
    };

    for (let i = 0; i < chunk.length; i += 1) {
      const ch = chunk[i]!;

      // Swallow \n immediately after \r
      if (this.pendingCr) {
        this.pendingCr = false;
        if (ch === '\n') {
          continue;
        }
      }

      if (this.inEscape !== 'none') {
        passthrough += ch;
        if (this.inEscape === 'esc') {
          if (ch === '[') {
            this.inEscape = 'csi';
            this.escBuf = '';
          } else if (ch === 'O') {
            this.inEscape = 'ss3';
            this.escBuf = '';
          } else if (ch === ']') {
            this.inEscape = 'osc';
            this.escBuf = '';
          } else {
            this.inEscape = 'none';
            this.escBuf = '';
          }
        } else if (this.inEscape === 'csi') {
          if (this.escBuf.length < 32) this.escBuf += ch;
          if (ch >= '@' && ch <= '~') {
            const seq = this.escBuf;
            this.inEscape = 'none';
            this.escBuf = '';
            this.applyCsiSequence(seq);
          }
        } else if (this.inEscape === 'ss3') {
          this.inEscape = 'none';
          this.escBuf = '';
          this.applySs3Sequence(ch);
        } else if (this.inEscape === 'osc') {
          if (ch === '\x07' || ch === '\\') {
            this.inEscape = 'none';
            this.escBuf = '';
          }
        }
        continue;
      }

      if (ch === '\x1b') {
        this.inEscape = 'esc';
        this.escBuf = '';
        passthrough += ch;
        continue;
      }

      if (ch === '\r' || ch === '\n') {
        if (ch === '\r') {
          if (chunk[i + 1] === '\n') {
            i += 1;
          } else {
            this.pendingCr = true;
          }
        }
        const submitted = this.buffer;
        this.buffer = '';
        this.cursorOffset = 0;
        const verdict = callbacks.onSubmitLine(submitted, ch);
        if (verdict === 'block') {
          // Drop any buffered uncommitted passthrough characters for this line
          // so a pasted blocked command never even echoes or executes.
          passthrough = '';
          // Stop processing further lines in a multi-line paste after a block.
          return;
        }
        passthrough += ch;
        flushPassthrough();
        continue;
      }

      if (ch === '\x01') {
        // Ctrl+A -> Home
        this.cursorOffset = 0;
        passthrough += ch;
        continue;
      }

      if (ch === '\x02') {
        // Ctrl+B -> Left
        this.cursorOffset = Math.max(0, this.cursorOffset - 1);
        passthrough += ch;
        continue;
      }

      if (ch === '\x03') {
        // Ctrl+C cancels line
        this.buffer = '';
        this.cursorOffset = 0;
        passthrough += ch;
        flushPassthrough();
        continue;
      }

      if (ch === '\x04') {
        // Ctrl+D forward delete on non-empty line
        if (this.buffer.length > 0 && this.cursorOffset < this.buffer.length) {
          this.buffer =
            this.buffer.slice(0, this.cursorOffset) +
            this.buffer.slice(this.cursorOffset + 1);
        }
        passthrough += ch;
        flushPassthrough();
        continue;
      }

      if (ch === '\x05') {
        // Ctrl+E -> End
        this.cursorOffset = this.buffer.length;
        passthrough += ch;
        continue;
      }

      if (ch === '\x06') {
        // Ctrl+F -> Right
        this.cursorOffset = Math.min(this.buffer.length, this.cursorOffset + 1);
        passthrough += ch;
        continue;
      }

      if (ch === '\x0b') {
        // Ctrl+K -> Kill to end of line
        this.buffer = this.buffer.slice(0, this.cursorOffset);
        passthrough += ch;
        continue;
      }

      if (ch === '\x15') {
        // Ctrl+U -> Kill to start of line
        this.buffer = this.buffer.slice(this.cursorOffset);
        this.cursorOffset = 0;
        passthrough += ch;
        continue;
      }

      if (ch === '\x7f' || ch === '\b') {
        // Backspace deletes character immediately before cursor
        if (this.cursorOffset > 0) {
          this.buffer =
            this.buffer.slice(0, this.cursorOffset - 1) +
            this.buffer.slice(this.cursorOffset);
          this.cursorOffset -= 1;
        }
        passthrough += ch;
        continue;
      }

      if (ch === '\x17') {
        // Ctrl+W deletes previous word before cursor
        const before = this.buffer.slice(0, this.cursorOffset);
        const after = this.buffer.slice(this.cursorOffset);
        const trimmedBefore = before.replace(/\s*\S+\s*$/, '');
        this.buffer = trimmedBefore + after;
        this.cursorOffset = trimmedBefore.length;
        passthrough += ch;
        continue;
      }

      if (ch === '\t' || ch >= ' ') {
        if (this.buffer.length < TERMINAL_INPUT_MAX_LINE_LENGTH) {
          this.buffer =
            this.buffer.slice(0, this.cursorOffset) +
            ch +
            this.buffer.slice(this.cursorOffset);
          this.cursorOffset += 1;
        }
      }
      passthrough += ch;
    }

    flushPassthrough();
  }
}
