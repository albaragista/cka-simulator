/**
 * The shell bootstrap every terminal and every scripted setup/grader command
 * runs under: the exam aliases and variables from the repository's
 * `scripts/exam-setup.sh`, plus a node-access wrapper so the labs' `ssh <node>`
 * steps reach the kind node containers.
 *
 * Aliases are emitted as shell functions: unlike `alias`, they work in
 * non-interactive `bash -c` scripts, which is how setup and grading commands
 * run.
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
  d: 'docker',
  de: 'docker exec',
};

export const EXAM_VARS: Record<string, string> = {
  do: '--dry-run=client -o yaml',
  now: '--force --grace-period=0',
};

export interface ShellBootstrapOptions {
  /** kind cluster name, used by the `ssh` node-access wrapper. */
  clusterName?: string;
  /** Path to the session kubeconfig; exported as KUBECONFIG. */
  kubeconfig?: string;
  /** kubectl to bind `k`/`kg`/… to; defaults to `kubectl` from PATH. */
  kubectlBinary?: string;
}

function func(name: string, body: string): string {
  return `${name}() { ${body}; }`;
}

/**
 * Build the bash preamble. `ssh <node> "cmd"` runs `cmd` inside the matching
 * kind node container; `ssh <node>` with no command opens an interactive shell.
 */
export function examShellBootstrap(opts: ShellBootstrapOptions = {}): string {
  const lines: string[] = [];
  lines.push('# --- CKA exam environment (generated) ---');
  if (opts.kubeconfig) lines.push(`export KUBECONFIG=${shellQuote(opts.kubeconfig)}`);
  // Bind bare `kubectl` to the same binary the aliases use. Scripts and users
  // type plain `kubectl`, which would otherwise resolve to whatever is first on
  // PATH (a wrong-arch copy is a common trap on macOS).
  if (opts.kubectlBinary) {
    const dir = kubectlDir(opts.kubectlBinary);
    if (dir) lines.push(`export PATH="${dir}:$PATH"`);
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
  lines.push(
    'cka_ssh() {',
    '  local node="$1"; shift;',
    '  local container;',
    '  case "$node" in',
    '    *worker*) container="${CKA_CLUSTER}-worker" ;;',
    '    *) container="${CKA_CLUSTER}-control-plane" ;;',
    '  esac;',
    '  if [ "$#" -eq 0 ]; then docker exec -i "$container" bash;',
    '  else docker exec -i "$container" bash -c "$*"; fi;',
    '}',
  );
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
