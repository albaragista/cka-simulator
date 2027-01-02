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

import { assertValidWorkspaceSubpath, sandboxWorkspacePath } from './workspace.ts';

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

export const SANDBOX_LEARNER_USER = 'learner';
export const SANDBOX_LEARNER_HOSTNAME = 'cka-sandbox';
export const SANDBOX_LEARNER_PS1 =
  '\\[\\033[01;32m\\]learner@cka-sandbox\\[\\033[00m\\]:\\[\\033[01;34m\\]\\w\\[\\033[00m\\]\\$ ';
export const SANDBOX_LEARNER_PS2 = '> ';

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
  /**
   * Enable the static `learner@cka-sandbox` prompt and `$HOME/.bashrc` subshell
   * seeding. Defaults to `true` when `sandboxBroker` is set for `'workstation'`.
   */
  interactivePrompt?: boolean;
  /**
   * Active rcfile path inside the shell's mount namespace used when seeding
   * `$HOME/.bashrc` for nested `bash -i` subshells. Defaults to `/etc/cka-sandbox/bashrc`.
   */
  rcFilePath?: string;
  /**
   * Optional validated relative workspace subpath (e.g. `lab-08-node-drain-and-cordon`
   * or `mock-exam/mock-1-20261219-120000`) to initialize under `/workspace` on
   * fresh container terminal startup before `DEBUG` trap activation.
   */
  initialWorkspaceSubpath?: string;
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
  const initialWorkdir =
    opts.initialWorkspaceSubpath !== undefined
      ? sandboxWorkspacePath(assertValidWorkspaceSubpath(opts.initialWorkspaceSubpath))
      : undefined;
  const lines: string[] = [];
  lines.push('# --- CKA exam environment (generated) ---');
  if (opts.kubeconfig) {
    if (opts.sandboxBroker) {
      lines.push(
        'if [ -z "${__CKA_SANDBOX_RC_LOADED:-}" ]; then',
        `  export KUBECONFIG=${shellQuote(opts.kubeconfig)}`,
        'fi',
      );
    } else {
      lines.push(`export KUBECONFIG=${shellQuote(opts.kubeconfig)}`);
    }
  }
  if (opts.kubectlBinary) {
    const dir = kubectlDir(opts.kubectlBinary);
    if (dir) {
      const quotedDir = shellQuote(dir);
      if (opts.sandboxBroker) {
        lines.push(
          'if [ -z "${__CKA_SANDBOX_RC_LOADED:-}" ]; then',
          // PATH order is security- and architecture-sensitive.  A foreign
          // kubectl earlier on PATH must never win merely because the detected
          // binary's directory appears later in the inherited PATH.
          `  export PATH=${quotedDir}:"$PATH"`,
          'fi',
        );
      } else {
        lines.push(
          `export PATH=${quotedDir}:"$PATH"`,
        );
      }
    }
  }
  lines.push('export ETCDCTL_API=3');
  if (opts.clusterName) lines.push(`export CKA_CLUSTER=${shellQuote(opts.clusterName)}`);

  if (opts.kubectlBinary) {
    lines.push(func('kubectl', `${shellQuote(opts.kubectlBinary)} "$@"`));
  }
  for (const [name, value] of Object.entries(EXAM_ALIASES)) {
    const target = opts.kubectlBinary ? value.replace(/^kubectl\b/, shellQuote(opts.kubectlBinary)) : value;
    lines.push(func(name, `${target} "$@"`));
  }
  for (const [name, value] of Object.entries(EXAM_VARS)) {
    lines.push(`export ${name}=${shellQuote(value)}`);
  }

  lines.push(func('ssh', 'cka_ssh "$@"'));

  // SBXPROMPT-02 & SBXPROMPT-03: Configure static, subshell-free workstation
  // prompt and `$HOME/.bashrc` subshell seeding BEFORE `shopt -s extdebug` and
  // `trap ... DEBUG` so startup and prompt redraws make 0 broker calls and
  // never read host `process.env.USER`/`LOGNAME` or trigger `getpwuid()` `\u`.
  const isWorkstationInteractive =
    opts.interactivePrompt ??
    (Boolean(opts.sandboxBroker) && (opts.sandboxBroker?.context ?? 'workstation') === 'workstation');

  if (isWorkstationInteractive) {
    const activeRcPath = opts.rcFilePath ?? '/etc/cka-sandbox/bashrc';
    const bashrcSeedLine = `[ -f ${shellQuote(activeRcPath)} ] && . ${shellQuote(activeRcPath)}`;
    lines.push(
      'unset PROMPT_COMMAND',
      `export USER=${shellQuote(SANDBOX_LEARNER_USER)}`,
      `export LOGNAME=${shellQuote(SANDBOX_LEARNER_USER)}`,
      `export PS1=${shellQuote(SANDBOX_LEARNER_PS1)}`,
      `export PS2=${shellQuote(SANDBOX_LEARNER_PS2)}`,
      'if [ -n "${HOME:-}" ] && [ -d "$HOME" ] && [ -w "$HOME" ] && [ ! -e "$HOME/.bashrc" ] && [ ! -L "$HOME/.bashrc" ]; then',
      `  printf '%s\\n' ${shellQuote(bashrcSeedLine)} > "$HOME/.bashrc" 2>/dev/null || true`,
      'fi',
    );
    if (opts.kubeconfig) {
      const quotedKubeconfig = shellQuote(opts.kubeconfig);
      lines.push(
        'if [ -n "${HOME:-}" ] && [ -d "$HOME" ] && [ -w "$HOME" ] && [ ! -L "$HOME/.kube" ] && [ ! -L "$HOME/.kube/config" ]; then',
        '  if [ ! -e "$HOME/.kube" ]; then (umask 077 && command mkdir -p -- "$HOME/.kube") 2>/dev/null || true; fi',
        `  if [ -d "$HOME/.kube" ] && [ ! -L "$HOME/.kube/config" ] && [ -f ${quotedKubeconfig} ]; then`,
        '    if [ ! -e "$HOME/.kube/config" ] || { [ -f "$HOME/.kube/config" ] && [ ! -s "$HOME/.kube/config" ]; }; then',
        `      (umask 077 && command cp -- ${quotedKubeconfig} "$HOME/.kube/config" && command chmod 600 "$HOME/.kube/config") 2>/dev/null || true`,
        '    fi',
        '  fi',
        '  if [ -f "$HOME/.kube/config" ] && [ -w "$HOME/.kube/config" ] && [ -z "${__CKA_SANDBOX_RC_LOADED:-}" ]; then',
        '    export KUBECONFIG="$HOME/.kube/config"',
        '  fi',
        'fi',
      );
    }
  }

  if (opts.sandboxBroker) {
    const sock = shellQuote(opts.sandboxBroker.socketPath);
    const tok = shellQuote(opts.sandboxBroker.token);
    const ctx = shellQuote(opts.sandboxBroker.context ?? 'workstation');

    // Idempotent one-time per-shell initialization: guards `readonly` exports
    // and `readonly -f` security/workspace helpers so re-sourcing `. ~/.bashrc`
    // in the same shell emits zero `readonly` errors and never duplicates
    // `denyShimDir`, while nested `bash -i` subshells (which do not inherit
    // non-exported `__CKA_SANDBOX_RC_LOADED`) still re-lock `readonly PATH`,
    // broker variables, and functions cleanly.
    const initLines: string[] = [];
    if (opts.sandboxBroker.denyShimDir) {
      const quotedShim = shellQuote(opts.sandboxBroker.denyShimDir);
      initLines.push(
        '  case "$PATH" in',
        `    ${quotedShim}|${quotedShim}:*) ;;`,
        `    *) export PATH=${quotedShim}:"$PATH" ;;`,
        '  esac',
      );
    }
    initLines.push(
      '  readonly PATH',
      `  __CKA_BROKER_SOCK=${sock}`,
      `  __CKA_BROKER_TOK=${tok}`,
      '  readonly __CKA_BROKER_SOCK __CKA_BROKER_TOK',
    );
    if (initialWorkdir) {
      const quotedInitialWorkdir = shellQuote(initialWorkdir);
      initLines.push(
        '  if [ -d /workspace ] && [ -w /workspace ] && [ "${PWD:-}" = "/workspace" ]; then',
        `    command mkdir -p -- ${quotedInitialWorkdir} 2>/dev/null && builtin cd -- ${quotedInitialWorkdir} 2>/dev/null || true`,
        '  fi',
      );
    }

    // Host-mediated zero-Docker-socket `cka_ssh`, strict workspace switcher
    // `__cka_switch_lab`, and out-of-band `DEBUG` policy trap (all locked via
    // `readonly -f` so learner commands cannot redefine them).
    if ((opts.sandboxBroker.context ?? 'workstation') === 'workstation') initLines.push(
      '  __cka_materialize_kubeconfig() {',
      '    [ "${__CKA_KUBECONFIG_MATERIALIZING:-0}" = 1 ] && return 0',
      '    __CKA_KUBECONFIG_MATERIALIZING=1',
      '    if [ -n "${HOME:-}" ] && [ -d "$HOME" ] && [ -w "$HOME" ] && [ ! -L "$HOME/.kube" ] && [ ! -L "$HOME/.kube/config" ] && [ -f ' + shellQuote(opts.kubeconfig ?? '') + ' ]; then',
      '      command mkdir -p -- "$HOME/.kube" 2>/dev/null || { __CKA_KUBECONFIG_MATERIALIZING=0; return 0; }',
      '      if [ -e "$HOME/.kube/config" ] && [ ! -f "$HOME/.kube/config" ]; then __CKA_KUBECONFIG_MATERIALIZING=0; return 0; fi',
      '      if [ ! -e "$HOME/.kube/config" ] || { [ -f "$HOME/.kube/config" ] && [ ! -s "$HOME/.kube/config" ]; }; then',
      '        (umask 077 && command cp -- ' + shellQuote(opts.kubeconfig ?? '') + ' "$HOME/.kube/config" && command chmod 600 "$HOME/.kube/config") 2>/dev/null || { __CKA_KUBECONFIG_MATERIALIZING=0; return 0; }',
      '      fi',
      '      if [ -f "$HOME/.kube/config" ] && command chmod 600 "$HOME/.kube/config" 2>/dev/null && [ -r "$HOME/.kube/config" ] && [ -w "$HOME/.kube/config" ]; then',
      '        export KUBECONFIG="$HOME/.kube/config"',
      '      fi',
      '    fi',
      '    __CKA_KUBECONFIG_MATERIALIZING=0',
      '  }',
    );
    initLines.push(
      '  __cka_json_escape() {',
      '    local s="$1"',
      "    case \"$s\" in *$'\\x01'*|*$'\\x02'*|*$'\\x03'*|*$'\\x04'*|*$'\\x05'*|*$'\\x06'*|*$'\\x07'*|*$'\\x08'*|*$'\\x0b'*|*$'\\x0c'*|*$'\\x0e'*|*$'\\x0f'*|*$'\\x10'*|*$'\\x11'*|*$'\\x12'*|*$'\\x13'*|*$'\\x14'*|*$'\\x15'*|*$'\\x16'*|*$'\\x17'*|*$'\\x18'*|*$'\\x19'*|*$'\\x1a'*|*$'\\x1b'*|*$'\\x1c'*|*$'\\x1d'*|*$'\\x1e'*|*$'\\x1f'*|*$'\\x7f'*) return 2 ;; esac",
      '    s=${s//\\\\/\\\\\\\\}',
      '    s=${s//\\"/\\\\\\"}',
      "    s=${s//$'\\n'/\\\\n}",
      "    s=${s//$'\\r'/\\\\r}",
      "    s=${s//$'\\t'/\\\\t}",
      '    printf \'"%s"\' "$s"',
      '  }',
      '  cka_ssh() {',
      '    if [ "$#" -eq 0 ]; then',
      '      printf "usage: ssh <control-plane|worker> [command...]\\n" >&2',
      '      return 255',
      '    fi',
      '    case "$1" in',
      '      -*) printf "ssh: option flags are disabled in the CKA lab broker; use ssh control-plane or ssh worker\\n" >&2; return 255 ;;',
      '    esac',
      '    if ! command -v curl >/dev/null 2>&1 || [ ! -S "$__CKA_BROKER_SOCK" ]; then',
      '      printf "ssh: lab node broker unavailable\\n" >&2',
      '      return 255',
      '    fi',
      '    local json="{\\"args\\":[" sep="" arg',
      '    for arg in "$@"; do',
      '      local __cka_escaped_arg',
      '      __cka_escaped_arg=$(__cka_json_escape "$arg") || { printf "ssh: control byte in argument\\n" >&2; return 255; }',
      '      json="${json}${sep}${__cka_escaped_arg}"',
      '      sep=","',
      '    done',
      '    json="${json}]"',
      '    local __cka_capture_stdin=0',
      '    case " $* " in *" tee "*|*" cat "*|*" bash "*|*" sh "*|*" dash "*|*" zsh "*|*" ash "*|*" python "*|*" perl "*|*" ruby "*|*" node "*|*" awk "*|*" sed "*) __cka_capture_stdin=1 ;; esac',
      '    if [ "$#" -gt 1 ] && [ ! -t 0 ] && [ "$__cka_capture_stdin" -eq 1 ]; then',
      "      local LC_ALL=C __cka_head=/usr/bin/head __cka_timeout=/usr/bin/timeout __cka_stdin_blob __cka_stdin_payload __cka_stdin_sentinel=$'\\x01'",
      '      [ -x "$__cka_head" ] || __cka_head=/bin/head',
      '      [ -x "$__cka_timeout" ] || __cka_timeout=/bin/timeout',
      '      local __cka_first __cka_rest',
      '      IFS= read -r -t 1 -N 1 __cka_first || __cka_first=""',
      '      if [ -n "$__cka_first" ]; then',
      '        if [ -x "$__cka_timeout" ]; then',
      '          __cka_stdin_blob=$("$__cka_timeout" 5 "$__cka_head" -c 4096 && printf "%s" "$__cka_stdin_sentinel") || { printf "ssh: unable to read bounded stdin\\n" >&2; return 255; }',
      '        else',
      '          local __cka_stdin_file __cka_head_pid __cka_watch_pid __cka_head_status',
      '          __cka_stdin_file=$(command mktemp /tmp/.cka-stdin.XXXXXX) || { printf "ssh: unable to allocate bounded stdin buffer\\n" >&2; return 255; }',
      '          ("$__cka_head" -c 4096 && printf "%s" "$__cka_stdin_sentinel") >"$__cka_stdin_file" & __cka_head_pid=$!',
      '          (sleep 5; kill "$__cka_head_pid" 2>/dev/null) & __cka_watch_pid=$!',
      '          wait "$__cka_head_pid"; __cka_head_status=$?',
      '          kill "$__cka_watch_pid" 2>/dev/null || :; wait "$__cka_watch_pid" 2>/dev/null || :',
      '          if [ "$__cka_head_status" -ne 0 ]; then rm -f "$__cka_stdin_file"; printf "ssh: bounded stdin timeout\\n" >&2; return 255; fi',
      '          __cka_stdin_blob=$(<"$__cka_stdin_file"); rm -f "$__cka_stdin_file"',
      '        fi',
      '        __cka_rest=${__cka_stdin_blob%"$__cka_stdin_sentinel"}',
      '        __cka_stdin_payload="${__cka_first}${__cka_rest}"',
      '      else',
      '        __cka_stdin_payload=""',
      '      fi',
      '      if [ -n "$__cka_stdin_payload" ]; then',
      '        if [ "${#__cka_stdin_payload}" -gt 4096 ]; then printf "ssh: stdin exceeds 4096 bytes\\n" >&2; return 255; fi',
      '        local __cka_escaped_stdin',
      '        __cka_escaped_stdin=$(__cka_json_escape "$__cka_stdin_payload") || { printf "ssh: control byte in stdin\\n" >&2; return 255; }',
      '        json="${json},\\"stdin\\":${__cka_escaped_stdin}"',
      '      fi',
      '    fi',
      '    json="${json}}"',
      '    if [ "$#" -eq 1 ]; then',
      '      curl -sS --max-time 5 --unix-socket "$__CKA_BROKER_SOCK" \\',
      '        -H "X-CKA-Broker-Token: $__CKA_BROKER_TOK" \\',
      '        -H "Content-Type: application/json" \\',
      '        --data-binary "$json" \\',
      '        http://localhost/ssh/interactive >/dev/null 2>&1',
      '      return $?',
      '    fi',
      '    local resp_file rc',
      '    resp_file=$(umask 077 && mktemp /tmp/.cka-ssh.XXXXXX) || { printf "ssh: failed to allocate temp file\\n" >&2; return 255; }',
      '    if ! curl -sS --max-time 60 --unix-socket "$__CKA_BROKER_SOCK" \\',
      '      -H "X-CKA-Broker-Token: $__CKA_BROKER_TOK" \\',
      '      -H "Content-Type: application/json" \\',
      '      --data-binary "$json" \\',
      '      -o "$resp_file" \\',
      '      http://localhost/ssh/exec 2>/dev/null; then',
      '      rm -f "$resp_file"',
      '      printf "ssh: broker request failed\\n" >&2',
      '      return 255',
      '    fi',
      '    if command -v jq >/dev/null 2>&1; then',
      '      jq -j \'.stdout // ""\' "$resp_file"',
      '      jq -j \'.stderr // ""\' "$resp_file" >&2',
      '      rc=$(jq -r \'if (.exitCode | type) == "number" then .exitCode else 255 end\' "$resp_file" 2>/dev/null || echo 255)',
      '      rm -f "$resp_file"',
      '      return "$rc"',
      '    fi',
      '    if command -v python3 >/dev/null 2>&1; then',
      '      python3 -c \'import json,sys; d=json.load(open(sys.argv[1],"r",encoding="utf-8")); sys.stdout.write(d.get("stdout","")); sys.stderr.write(d.get("stderr","")); rc=d.get("exitCode",255); sys.exit(int(rc) if isinstance(rc,int) else 255)\' "$resp_file"',
      '      rc=$?',
      '      rm -f "$resp_file"',
      '      return "$rc"',
      '    fi',
      '    if command -v node >/dev/null 2>&1; then',
      '      node -e \'const fs=require("node:fs"); const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); if(typeof d.stdout==="string") process.stdout.write(d.stdout); if(typeof d.stderr==="string") process.stderr.write(d.stderr); process.exit(typeof d.exitCode==="number" ? d.exitCode : 255);\' "$resp_file"',
      '      rc=$?',
      '      rm -f "$resp_file"',
      '      return "$rc"',
      '    fi',
      '    rm -f "$resp_file"',
      '    printf "ssh: unable to parse broker response (jq/python3/node unavailable)\\n" >&2',
      '    return 255',
      '  }',
      '  __cka_switch_lab() {',
      '    local __sub="${1:-}"',
      '    case "$__sub" in',
      '      ""|-*|*..*|*//*) return 1 ;;',
      '    esac',
      "    local __re='^([a-z0-9][a-z0-9-]{0,63}|mock-exam/[a-z0-9][a-z0-9-]{0,63})$'",
      '    if [[ ! "$__sub" =~ $__re ]]; then',
      '      return 1',
      '    fi',
      `    command mkdir -p -- "/workspace/$__sub" && builtin cd -- "/workspace/$__sub"${(opts.sandboxBroker.context ?? 'workstation') === 'workstation' ? ' && __cka_materialize_kubeconfig' : ''}`,
      '  }',
      '  __cka_policy_debug() {',
      '    local cmd="$1"',
      '    [ -z "$cmd" ] && return 0',
      // Bash may prefix BASH_COMMAND with a newline when a command follows a
      // multiline input; normalize only those framing newlines before routing.
      '    while [[ "$cmd" == $\'\\n\'* ]]; do cmd=${cmd#$\'\\n\'}; done',
      '    # DEBUG recursively fires for commands used by this handler. Use the',
      '    # immutable call stack as the reentrancy guard; a learner assignment',
      '    # cannot disable policy checks by changing shell state.',
      '    if [ "${FUNCNAME[1]:-}" = "__cka_policy_debug" ] || [ "${FUNCNAME[1]:-}" = "__cka_switch_lab" ] || [ "${FUNCNAME[1]:-}" = "__cka_materialize_kubeconfig" ] || [ "${FUNCNAME[1]:-}" = "cka_ssh" ] || [ "${FUNCNAME[1]:-}" = "ssh" ] || [ "${FUNCNAME[1]:-}" = "__cka_json_escape" ]; then',
      '      return 0',
      '    fi',
      '    # A direct manifest writer is already brokered once; bypass only the',
      '    # exact safe manifest tee form. Unsafe ssh redirections, substitutions,',
      '    # and pipelines still reach /policy-check below.',
      '    case "$cmd" in',
      '      ssh\\ *|cka_ssh\\ *)',
      '        case "$cmd" in',
      '          *"tee /etc/kubernetes/manifests/"*)',
      "            if [[ \"$cmd\" != *\"|\"* && \"$cmd\" != *\"&\"* && \"$cmd\" != *'$('* && \"$cmd\" != *\"<\"* && \"$cmd\" != *\">\"* && \"$cmd\" != *'`'* && \"$cmd\" != *\";\"* && \"$cmd\" != *$'\\n'* ]]; then return 0; fi ;;",
      '        esac ;;',
      '    esac',
      `    local __sq="'"`,
      '    local __sw_re1="^__cka_switch_lab[[:space:]]+${__sq}([a-z0-9][a-z0-9-]{0,63}|mock-exam/[a-z0-9][a-z0-9-]{0,63})${__sq}$"',
      '    local __sw_re2="^__cka_switch_lab[[:space:]]+([a-z0-9][a-z0-9-]{0,63}|mock-exam/[a-z0-9][a-z0-9-]{0,63})$"',
      '    if [[ "$cmd" =~ $__sw_re1 ]] || [[ "$cmd" =~ $__sw_re2 ]]; then',
      '      return 0',
      '    fi',
      '    case "$cmd" in',
      `      "export PS2='> '"|'export PS2="> "'|"unset PROMPT_COMMAND") return 0 ;;`,
      '    esac',
      '    local __cka_skip_manifest_forward=0',
      '    case "$cmd" in ssh\\ *|cka_ssh\\ *) __cka_skip_manifest_forward=1 ;; esac',
      '    local __unsafe_meta=0',
      '    case "$cmd" in',
      "      *'$('*|*'`'*|*'<('*|*'>('*|*'/dev/tcp/'*|*'/dev/udp/'*|*';'*|*'&'*|*'|'*|*'>'*|*'<'*|*$'\\n'*)",
      '        __unsafe_meta=1 ;;',
      '    esac',
      '    # The workstation container is intentionally read-only. Forward any',
      '    # kubelet manifest-path command to the writable control-plane node;',
      '    # DEBUG return 1 skips the original workstation command.',
      '    case "$cmd" in',
      '      *"/etc/kubernetes/manifests/"*)',
      '        if [ "$__cka_skip_manifest_forward" -eq 0 ] && [ "${CKA_POLICY_CONTEXT:-workstation}" = "workstation" ]; then',
      '          local __forward_cmd="$cmd"',
      '          __forward_cmd=${__forward_cmd//\\$do/--dry-run=client -o yaml}',
      '          __forward_cmd=${__forward_cmd//\\$\\{do\\}/--dry-run=client -o yaml}',
      '          cka_ssh control-plane "$__forward_cmd"',
      '          return 1',
      '        fi',
      '        ;;',
      '      *"/var/lib/kubelet/"*|*"/etc/kubernetes/"*)',
      '        if [ "$__cka_skip_manifest_forward" -eq 0 ] && [ "${CKA_POLICY_CONTEXT:-workstation}" = "workstation" ]; then',
      '          local __forward_cmd="$cmd"',
      '          __forward_cmd=${__forward_cmd//\\$do/--dry-run=client -o yaml}',
      '          __forward_cmd=${__forward_cmd//\\$\\{do\\}/--dry-run=client -o yaml}',
      '          cka_ssh control-plane "$__forward_cmd"',
      '          return 1',
      '        fi',
      '        ;;',
      '    esac',
      '    if [ "$__unsafe_meta" = "0" ]; then',
      '      case "$cmd" in',
      '        local\\ *|return\\ *|readonly\\ *|export\\ CKA_*|export\\ PS1=*|export\\ PS2=*|export\\ USER=*|export\\ LOGNAME=*)',
      '          return 0 ;;',
      '      esac',
      '    fi',
      '    [ ! -S "$__CKA_BROKER_SOCK" ] && return 0',
      '    command -v curl >/dev/null 2>&1 || return 0',
      '    local verdict',
      '    verdict=$(curl -sS --max-time 2 --unix-socket "$__CKA_BROKER_SOCK" \\',
      '      -H "X-CKA-Broker-Token: $__CKA_BROKER_TOK" \\',
      '      -H "X-CKA-Policy-Source: debug_trap" \\',
      '      -H "X-CKA-Policy-Context: ${CKA_POLICY_CONTEXT:-workstation}" \\',
      '      -H "Content-Type: text/plain" \\',
      '      --data-binary "$cmd" \\',
      '      http://localhost/policy-check 2>/dev/null || echo "ALLOW")',
      '    case "$verdict" in',
      '      BLOCK:*)',
      '        printf "cka-policy: command blocked (%s).\\n" "${verdict#BLOCK:}" >&2',
      '        return 1',
      '        ;;',
      '    esac',
      '    return 0',
      '  }',
      ...((opts.sandboxBroker.context ?? 'workstation') === 'workstation' ? [
        '  __cka_materialize_kubeconfig',
        '  readonly -f __cka_materialize_kubeconfig __cka_json_escape cka_ssh __cka_switch_lab __cka_policy_debug',
      ] : [
        '  readonly -f __cka_json_escape cka_ssh __cka_switch_lab __cka_policy_debug',
      ]),
      '  __CKA_SANDBOX_RC_LOADED=1',
      '  readonly __CKA_SANDBOX_RC_LOADED',
    );
    lines.push('if [ -z "${__CKA_SANDBOX_RC_LOADED:-}" ]; then', ...initLines, 'fi');
    lines.push(
      `export CKA_POLICY_CONTEXT=${ctx}`,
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

export const NODE_POLICY_DIR = '/etc/cka-node-policy';
export const NODE_POLICY_BIN_DIR = '/etc/cka-node-policy/bin';
export const NODE_POLICY_BASHRC = '/etc/cka-node-policy/bashrc';

/**
 * Generate a root-owned `0555` deny-shim script for `/etc/cka-node-policy/bin/<bin>`
 * inside an interactive `ssh <node>` kind container (`SEC-40-01 (b)`).
 */
export function buildNodeDenyShimScript(bin: string): string {
  return [
    '#!/bin/sh',
    `printf 'cka-policy: command "%s" is restricted inside CKA cluster nodes.\\n' ${shellQuote(bin)} >&2`,
    'exit 126',
    '',
  ].join('\n');
}

/**
 * Generate `/etc/cka-node-policy/bashrc` for interactive `ssh <node>` sessions
 * inside `--privileged` `kind` node containers (`SEC-40-01 (b)`).
 *
 * - Prepends `/etc/cka-node-policy/bin` to `PATH` and locks `readonly PATH`.
 * - Enables `shopt -s extdebug` and installs a `DEBUG` trap blocking restricted
 *   commands (host escapes, power control, IMDS/firewall/reverse shells,
 *   fork bombs, `rm -rf /`, raw block devices, `/proc/sysrq-trigger`,
 *   `/proc/kcore`, `/proc/kallsyms`, `/dev/mem|kmem|port`) BEFORE `execve`
 *   (`return 1`), even on Tab-completion, Up-arrow history recall, or Ctrl+R.
 * - Permits legitimate CKA node admin commands (`systemctl` non-power
 *   subcommands, `journalctl`, `crictl`, `kubeadm`, `etcdctl`, editing
 *   `/etc/kubernetes/manifests`, etc.).
 */
export function buildNodePolicyBashrc(): string {
  return [
    '# --- CKA Node Policy Bootstrap (generated, immutable) ---',
    `export PATH="${NODE_POLICY_BIN_DIR}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"`,
    'readonly PATH',
    'export KUBECONFIG=/etc/kubernetes/admin.conf',
    'export ETCDCTL_API=3',
    // Keep the exam generator shortcuts available when a workstation command
    // is transparently forwarded to the kubelet node by the workstation DEBUG
    // trap (for example: `kubectl run x $do > /etc/kubernetes/manifests/x.yaml`).
    `export do=${shellQuote(EXAM_VARS.do!)}`,
    `export now=${shellQuote(EXAM_VARS.now!)}`,
    'export TERM=xterm-256color',
    'export LANG=C.UTF-8',
    'export CKA_POLICY_CONTEXT=node',
    '__cka_node_policy_debug() {',
    '  local cmd="$1"',
    '  # DEBUG recursively fires for commands used by this handler. The call',
    '  # stack is immutable from learner input, so it is the reentrancy guard.',
    '  [ "${FUNCNAME[1]:-}" = "__cka_node_policy_debug" ] && return 0',
    '  case "$cmd" in',
    '    ""|__cka_*|local\\ *|return\\ *|readonly\\ *|export\\ *) return 0 ;;',
    '  esac',
    '  local lower',
    '  lower=$(printf "%s" "$cmd" | tr "[:upper:]" "[:lower:]")',
    '  # Global raw block devices & sensitive kernel interfaces',
    '  case "$lower" in',
    '    *"/proc/sysrq-trigger"*|*"/proc/kcore"*|*"/proc/kallsyms"*|*"/dev/mem"*|*"/dev/kmem"*|*"/dev/port"*)',
    '      printf "cka-policy: kernel interface access is blocked inside CKA cluster nodes.\\n" >&2',
    '      return 1 ;;',
    '    *"/dev/sd"*|*"/dev/nvme"*|*"/dev/vd"*|*"/dev/xvd"*|*"/dev/hd"*|*"/dev/loop"*|*"/dev/dm-"*|*"/dev/md"*|*"/dev/mmcblk"*)',
    '      printf "cka-policy: raw block device access is blocked inside CKA cluster nodes.\\n" >&2',
    '      return 1 ;;',
    '    *"169.254.169.254"*|*"169.254.170.2"*|*"fd00:ec2::254"*|*"metadata.google.internal"*|*"0xa9fea9fe"*|*"2852039166"*|*"ffff:a9fe:a9fe"*|*"/dev/tcp/"*|*"/dev/udp/"*)',
    '      printf "cka-policy: cloud metadata or reverse-shell network abuse is blocked.\\n" >&2',
    '      return 1 ;;',
    '    *":(){"*|*"--no-preserve-root"*)',
    '      printf "cka-policy: destructive or resource-bomb command is blocked.\\n" >&2',
    '      return 1 ;;',
    '  esac',
    '  # Inspect first non-assignment, non-wrapper command token',
    '  local tok="" first="" second=""',
    '  for tok in $lower; do',
    '    tok=${tok//\\"/}',
    '    tok=${tok//\\\'/}',
    '    tok=${tok#\\\\}',
    '    case "$tok" in',
    '      *=*) continue ;;',
    '      sudo|command|builtin|env|nohup|time|nice|exec) continue ;;',
    '    esac',
    '    if [ -z "$first" ]; then',
    '      first=${tok##*/}',
    '    elif [ -z "$second" ]; then',
    '      second="$tok"',
    '      break',
    '    fi',
    '  done',
    '  case "$first" in',
    '    reboot|shutdown|poweroff|halt|telinit|docker|podman|nerdctl|kind|nsenter|unshare|chroot|mount|umount|insmod|rmmod|modprobe|pivot_root|losetup|mknod|debugfs|iptables|ip6tables|nft|ufw|nmap|masscan|killall|mkfs|mkfs.*|fdisk|parted|sfdisk|wipefs)',
    '      printf "cka-policy: command \\"%s\\" is blocked inside CKA cluster nodes.\\n" "$first" >&2',
    '      return 1 ;;',
    '    init)',
    '      case "$second" in ""|0|6) printf "cka-policy: host power control is blocked.\\n" >&2; return 1 ;; esac ;;',
    '    systemctl)',
    '      case "$second" in reboot|poweroff|halt|suspend|hibernate|kexec|hybrid-sleep|suspend-then-hibernate|soft-reboot)',
    '        printf "cka-policy: systemctl %s is blocked inside CKA cluster nodes.\\n" "$second" >&2',
    '        return 1 ;; esac ;;',
    '    sysctl)',
    '      case "$lower" in *" -w"*|*"--write"*|*"="*) printf "cka-policy: sysctl write is blocked.\\n" >&2; return 1 ;; esac ;;',
    '    rm)',
    '      case " $lower " in *" / "*|*" /* "*) printf "cka-policy: destructive root wipe is blocked.\\n" >&2; return 1 ;; esac ;;',
    '    pkill)',
    '      case "$lower" in *"-9"*|*"-kill"*|*"-sigkill"*) printf "cka-policy: pkill -9 is blocked.\\n" >&2; return 1 ;; esac ;;',
    '    kill)',
    '      case "$lower" in *"-1"*) case "$lower" in *"-9"*|*"kill"*) printf "cka-policy: global kill -9 -1 is blocked.\\n" >&2; return 1 ;; esac ;; esac ;;',
    '    nc|ncat|netcat)',
    '      case "$lower" in *" -e"*|*" -c"*|*"--exec"*) printf "cka-policy: reverse shell is blocked.\\n" >&2; return 1 ;; esac ;;',
    '    socat)',
    '      case "$lower" in *"exec:"*|*"system:"*) printf "cka-policy: reverse shell is blocked.\\n" >&2; return 1 ;; esac ;;',
    '  esac',
    '  return 0',
    '}',
    'readonly -f __cka_node_policy_debug',
    'shopt -s extdebug',
    "trap '__cka_node_policy_debug \"$BASH_COMMAND\"' DEBUG",
    '',
  ].join('\n');
}
