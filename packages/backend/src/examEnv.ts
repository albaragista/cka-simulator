/**
 * The shell bootstrap every terminal and every scripted setup/grader command
 * runs under: the exam aliases and variables from the repository's
 * `scripts/exam-setup.sh`, plus a node-access wrapper so the labs' `ssh <node>`
 * steps reach the kind node containers.
 *
 * Security invariants (Item 47 / Item 49):
 * - `d` (`docker`) and `de` (`docker exec`) aliases are permanently removed.
 * - Interactive learner terminals attach a zero-Docker-socket `cka_ssh` broker
 *   client over the session's `0600` Unix domain socket and enable
 *   `shopt -s extdebug` + an out-of-band `DEBUG` policy trap (NEVER parsing
 *   stdout magic strings — `TSB-EDGE-03` / `TSB-EDGE-04`).
 */

export const EXAM_ALIASES: Record<string, string> = {
  k: 'kubectl',
  kg: 'kubectl get',
  kn: 'kubectl config set-context --current --namespace',
  kgp: 'kubectl get pods',
  kgs: 'kubectl get svc',
  kgn: 'kubectl get nodes',
  kd: 'kubectl describe',
  kaf: 'kubectl apply -f',
  kdel: 'kubectl delete',
  ll: 'ls -lah',
};

export const EXAM_VARS: Record<string, string> = {
  do: '--dry-run=client -o yaml',
  now: '--force --grace-period=0',
};

export interface SandboxBrokerShellOptions {
  /** Path to the session's `0600` Unix domain broker socket inside the shell's namespace. */
  socketPath: string;
  /** Per-session random 256-bit hex authentication token for the host broker. */
  token: string;
  /** Read-only `0555` deny-shim directory prepended and locked on PATH. */
  denyShimDir?: string;
  /** Policy context for this shell (`workstation` or `node`). */
  context?: 'workstation' | 'node';
}

export interface ShellBootstrapOptions {
  /** kind cluster name, used by the `ssh` node-access wrapper. */
  clusterName?: string;
  /** Path to the session kubeconfig; exported as KUBECONFIG. */
  kubeconfig?: string;
  /** kubectl to bind `k`/`kg`/… to; defaults to `kubectl` from PATH. */
  kubectlBinary?: string;
  /** Present for interactive learner shells: wires zero-Docker-socket broker & `DEBUG` trap. */
  sandboxBroker?: SandboxBrokerShellOptions;
}

function func(name: string, body: string): string {
  return `${name}() { ${body}; }`;
}

/**
 * Build the bash preamble.
 * - For interactive learner shells (`opts.sandboxBroker` set): uses the host
 *   Unix domain socket broker for `ssh <node>` (zero Docker socket in container),
 *   locks `PATH` with the `0555` deny-shim dir first, and installs an out-of-band
 *   `shopt -s extdebug` `DEBUG` trap that blocks restricted history-recalled or
 *   scripted commands before `execve`.
 * - For host-side setup/grader scripts (`opts.sandboxBroker` unset): binds
 *   legitimate CKA aliases (`k`, `kg`, …) and cluster-pinned `cka_ssh`.
 */
export function examShellBootstrap(opts: ShellBootstrapOptions = {}): string {
  const lines: string[] = [];
  lines.push('# --- CKA exam environment (generated) ---');
  if (opts.kubeconfig) lines.push(`export KUBECONFIG=${shellQuote(opts.kubeconfig)}`);
  if (opts.kubectlBinary) {
    const dir = kubectlDir(opts.kubectlBinary);
    if (dir) lines.push(`export PATH=${shellQuote(dir)}:"$PATH"`);
  }
  lines.push('export ETCDCTL_API=3');
  if (opts.clusterName) lines.push(`export CKA_CLUSTER=${shellQuote(opts.clusterName)}`);

  for (const [name, value] of Object.entries(EXAM_ALIASES)) {
    const target = opts.kubectlBinary ? value.replace(/^kubectl\b/, shellQuote(opts.kubectlBinary)) : value;
    lines.push(func(name, `${target} "$@"`));
  }
  for (const [name, value] of Object.entries(EXAM_VARS)) {
    lines.push(`export ${name}=${shellQuote(value)}`);
  }

  lines.push(func('ssh', 'cka_ssh "$@"'));

  if (opts.sandboxBroker) {
    const sock = shellQuote(opts.sandboxBroker.socketPath);
    const tok = shellQuote(opts.sandboxBroker.token);
    const ctx = shellQuote(opts.sandboxBroker.context ?? 'workstation');

    if (opts.sandboxBroker.denyShimDir) {
      lines.push(`export PATH=${shellQuote(opts.sandboxBroker.denyShimDir)}:"$PATH"`);
    }
    lines.push('readonly PATH');
    lines.push(`export CKA_POLICY_CONTEXT=${ctx}`);

    // Host-mediated zero-Docker-socket `cka_ssh` over the session's 0600 Unix socket.
    lines.push(
      `__CKA_BROKER_SOCK=${sock}`,
      `__CKA_BROKER_TOK=${tok}`,
      'readonly __CKA_BROKER_SOCK __CKA_BROKER_TOK',
      '__cka_json_escape() {',
      '  local s="$1"',
      '  s=${s//\\\\/\\\\\\\\}',
      '  s=${s//\\"/\\\\\\"}',
      "  s=${s//$'\\n'/\\\\n}",
      "  s=${s//$'\\r'/\\\\r}",
      "  s=${s//$'\\t'/\\\\t}",
      '  printf \'"%s"\' "$s"',
      '}',
      'cka_ssh() {',
      '  if [ "$#" -eq 0 ]; then',
      '    printf "usage: ssh <control-plane|worker> [command...]\\n" >&2',
      '    return 255',
      '  fi',
      '  case "$1" in',
      '    -*) printf "ssh: option flags are disabled in the CKA lab broker; use ssh control-plane or ssh worker\\n" >&2; return 255 ;;',
      '  esac',
      '  if ! command -v curl >/dev/null 2>&1 || [ ! -S "$__CKA_BROKER_SOCK" ]; then',
      '    printf "ssh: lab node broker unavailable\\n" >&2',
      '    return 255',
      '  fi',
      '  local json="{\\"args\\":[" sep="" arg',
      '  for arg in "$@"; do',
      '    json="${json}${sep}$(__cka_json_escape "$arg")"',
      '    sep=","',
      '  done',
      '  json="${json}]}"',
      '  if [ "$#" -eq 1 ]; then',
      '    curl -sS --max-time 5 --unix-socket "$__CKA_BROKER_SOCK" \\',
      '      -H "X-CKA-Broker-Token: $__CKA_BROKER_TOK" \\',
      '      -H "Content-Type: application/json" \\',
      '      --data-binary "$json" \\',
      '      http://localhost/ssh/interactive >/dev/null 2>&1',
      '    return $?',
      '  fi',
      '  local resp',
      '  resp=$(curl -sS --max-time 60 --unix-socket "$__CKA_BROKER_SOCK" \\',
      '    -H "X-CKA-Broker-Token: $__CKA_BROKER_TOK" \\',
      '    -H "Content-Type: application/json" \\',
      '    --data-binary "$json" \\',
      '    http://localhost/ssh/exec 2>/dev/null) || { printf "ssh: broker request failed\\n" >&2; return 255; }',
      '  if command -v python3 >/dev/null 2>&1; then',
      '    printf "%s" "$resp" | python3 -c "import json,sys; d=json.load(sys.stdin); sys.stdout.write(d.get(\'stdout\',\'\')); sys.stderr.write(d.get(\'stderr\',\'\')); sys.exit(int(d.get(\'exitCode\',255)))"',
      '    return $?',
      '  fi',
      '  printf "%s\\n" "$resp"',
      '  return 0',
      '}',
    );

    // Out-of-band `shopt -s extdebug` DEBUG trap for history recall / scripted
    // command defense-in-depth (never emits/parses stdout magic strings).
    lines.push(
      '__CKA_IN_POLICY_TRAP=0',
      '__cka_policy_debug() {',
      '  [ "$__CKA_IN_POLICY_TRAP" = "1" ] && return 0',
      '  local cmd="$1"',
      '  case "$cmd" in',
      '    ""|__cka_*|cka_ssh*|local\\ *|return\\ *|readonly\\ *|export\\ CKA_*) return 0 ;;',
      '  esac',
      '  [ ! -S "$__CKA_BROKER_SOCK" ] && return 0',
      '  command -v curl >/dev/null 2>&1 || return 0',
      '  __CKA_IN_POLICY_TRAP=1',
      '  local verdict',
      '  verdict=$(curl -sS --max-time 2 --unix-socket "$__CKA_BROKER_SOCK" \\',
      '    -H "X-CKA-Broker-Token: $__CKA_BROKER_TOK" \\',
      '    -H "X-CKA-Policy-Source: debug_trap" \\',
      '    -H "X-CKA-Policy-Context: ${CKA_POLICY_CONTEXT:-workstation}" \\',
      '    -H "Content-Type: text/plain" \\',
      '    --data-binary "$cmd" \\',
      '    http://localhost/policy-check 2>/dev/null || echo "ALLOW")',
      '  __CKA_IN_POLICY_TRAP=0',
      '  case "$verdict" in',
      '    BLOCK:*)',
      '      printf "cka-policy: command blocked (%s).\\n" "${verdict#BLOCK:}" >&2',
      '      return 1',
      '      ;;',
      '  esac',
      '  return 0',
      '}',
      'shopt -s extdebug',
      "trap '__cka_policy_debug \"$BASH_COMMAND\"' DEBUG",
    );
  } else {
    // Host-side non-interactive setup/grader scripts: strictly pin target to `${CKA_CLUSTER}-(control-plane|worker[0-9]*)`
    lines.push(
      'cka_ssh() {',
      '  local node="$1"; shift;',
      '  case "$node" in',
      '    ""|-*) printf "ssh: invalid node target\\n" >&2; return 255 ;;',
      '  esac;',
      '  local container;',
      '  case "$node" in',
      '    *worker*) container="${CKA_CLUSTER}-worker" ;;',
      '    *) container="${CKA_CLUSTER}-control-plane" ;;',
      '  esac;',
      '  if [ "$#" -eq 0 ]; then docker exec -i "$container" bash;',
      '  else docker exec -i "$container" bash -c "$*"; fi;',
      '}',
    );
  }

  return lines.join('\n');
}

/** Directory holding `kubectl`; empty for a bare name resolved from PATH. */
function kubectlDir(binary: string): string {
  if (!binary.includes('/')) return '';
  const idx = binary.lastIndexOf('/');
  return idx > 0 ? binary.slice(0, idx) : '';
}

/** POSIX single-quote a value so it survives being embedded in a shell string. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
