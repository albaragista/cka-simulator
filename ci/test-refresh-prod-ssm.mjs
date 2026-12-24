#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildJobConfigXml,
  escapeXml,
  parseCliArgs,
  provisionJenkinsSsmRefreshJob,
  validateJobName,
  validateLoopbackJenkinsUrl,
} from './setup-jenkins-ssm-refresh-job.mjs';
import { notifyTelegramBridge } from './jenkins-github-flow.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const REFRESH_SCRIPT = path.join(ROOT_DIR, 'ci/refresh-prod-ssm.sh');
const DEPLOY_SCRIPT = path.join(ROOT_DIR, 'ci/deploy-ssm.sh');
const SETUP_SCRIPT = path.join(ROOT_DIR, 'ci/setup-jenkins-ssm-refresh-job.mjs');
const JENKINSFILE_PATH = path.join(ROOT_DIR, 'ci/Jenkinsfile.ssm-refresh');

const TEST_INSTANCE_ID = 'i-0123456789abcdef0';
const TEST_ACCOUNT_ID = '123456789012';
const TEST_COMMAND_ID = '11111111-2222-3333-4444-555555555555';

// Synthetic canary strings assembled dynamically (never real secrets).
const CANARIES = [
  ['gcs', 'canary', '991122'].join('-'),
  ['scrypt', 'N=16384,r=8,p=1', 'saltcanary1', 'hashcanary2'].join('$'),
  ['postgresql://', 'app', ':', 'canarypw777', '@db.example.invalid/neondb'].join(''),
  ['jtok', 'canary', 'admin', '884422'].join('-'),
  ['glc', 'eyJrIjoiY2FuYXJ5OTk5IiwibSI6InRlc3QifQ'].join('_'),
  ['glsa', 'canaryServiceAccountToken12345'].join('_'),
  ['GOCSPX', 'CanaryOAuthClientSecret9876'].join('-'),
  ['eyJhbGciOiJIUzI1NiJ9', 'canaryBearerPayload', 'sig999'].join('.'),
];

function assertNoCanaryLeak(outputText, extraCanaries = []) {
  const combined = String(outputText ?? '');
  for (const needle of [...CANARIES, ...extraCanaries]) {
    assert.ok(
      !combined.includes(needle),
      `Sensitive canary value leaked in output: ${needle}`,
    );
  }
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

function runRefresh(extraEnv = {}, extraArgs = []) {
  const env = {
    ...process.env,
    REFRESH_TARGET: 'all',
    AWS_REGION: 'ap-southeast-2',
    SSM_PATH: '/cka-simulator/production',
    EC2_INSTANCE_ID: TEST_INSTANCE_ID,
    REFRESH_REASON: 'Unit test SSM refresh',
    SSM_POLL_SECONDS: '1',
    SSM_POLL_TIMEOUT_SECONDS: '10',
    ...extraEnv,
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }
  return spawnSync('bash', [REFRESH_SCRIPT, ...extraArgs], {
    encoding: 'utf8',
    env,
  });
}

function installMockAwsCli(binDir, config) {
  const statePath = path.join(binDir, 'mock-aws-state.json');
  const logPath = path.join(binDir, 'mock-aws-calls.jsonl');
  fs.writeFileSync(statePath, JSON.stringify({ pollCount: 0, ...config }), 'utf8');
  const awsPath = path.join(binDir, 'aws');
  writeExecutable(
    awsPath,
    `#!/usr/bin/env python3
import json, sys

state_path = ${JSON.stringify(statePath)}
log_path = ${JSON.stringify(logPath)}

with open(state_path, "r", encoding="utf-8") as fh:
    state = json.load(fh)

args = sys.argv[1:]
with open(log_path, "a", encoding="utf-8") as lf:
    lf.write(json.dumps(args) + "\\n")

if len(args) >= 2 and args[0] == "sts" and args[1] == "get-caller-identity":
    if state.get("stsFail"):
        sys.stderr.write(state["stsFail"] + "\\n")
        sys.exit(254)
    sys.stdout.write(state.get("accountId", ${JSON.stringify(TEST_ACCOUNT_ID)}) + "\\n")
    sys.exit(0)

if len(args) >= 2 and args[0] == "ssm" and args[1] == "send-command":
    if state.get("sendFail"):
        sys.stderr.write(state["sendFail"] + "\\n")
        sys.exit(254)
    sys.stdout.write(state.get("commandId", ${JSON.stringify(TEST_COMMAND_ID)}) + "\\n")
    sys.exit(0)

if len(args) >= 2 and args[0] == "ssm" and args[1] == "get-command-invocation":
    idx = state.get("pollCount", 0)
    state["pollCount"] = idx + 1
    with open(state_path, "w", encoding="utf-8") as fh:
        json.dump(state, fh)
    responses = state.get("polls", [{"Status": "Success", "ResponseCode": 0, "StandardOutputContent": "ok"}])
    item = responses[idx] if idx < len(responses) else responses[-1]
    if item.get("notReady"):
        sys.stderr.write("An error occurred (InvocationDoesNotExist)\\n")
        sys.exit(254)
    sys.stdout.write(json.dumps(item))
    sys.exit(0)

sys.stderr.write(f"Unexpected aws args: {args}\\n")
sys.exit(2)
`,
  );
  return { awsPath, logPath };
}

function readAwsCalls(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function createMockSshFixtures(dir, opts = {}) {
  const keyPath = path.join(dir, 'test-ec2-key.pem');
  const knownHostsPath = path.join(dir, 'test-known-hosts');
  fs.writeFileSync(
    keyPath,
    opts.keyContent ?? 'MOCK-ED25519-TEST-IDENTITY-MATERIAL\n',
    { mode: opts.keyMode ?? 0o600 },
  );
  fs.chmodSync(keyPath, opts.keyMode ?? 0o600);
  fs.writeFileSync(
    knownHostsPath,
    opts.knownHostsContent ?? `${TEST_INSTANCE_ID} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockTestHostKeyMaterialOnly0000000000000000\n`,
    { mode: 0o600 },
  );
  return { keyPath, knownHostsPath };
}

function installMockSshTooling(binDir, config = {}) {
  const logPath = path.join(binDir, 'mock-ssh-calls.jsonl');
  const sshPath = path.join(binDir, 'ssh');
  const pluginPath = path.join(binDir, 'session-manager-plugin');

  if (config.installPlugin !== false) {
    writeExecutable(pluginPath, '#!/usr/bin/env bash\necho "1.2.936.0"\n');
  }

  writeExecutable(
    sshPath,
    `#!/usr/bin/env python3
import json, os, stat, sys, time

log_path = ${JSON.stringify(logPath)}
args = sys.argv[1:]
stdin_text = sys.stdin.read()

key_file = None
known_hosts = None
for i, arg in enumerate(args):
    if arg == "-i" and i + 1 < len(args):
        key_file = args[i + 1]
    if arg == "-o" and i + 1 < len(args) and args[i + 1].startswith("UserKnownHostsFile="):
        known_hosts = args[i + 1].split("=", 1)[1]

key_mode = None
if key_file and os.path.exists(key_file):
    key_mode = oct(stat.S_IMODE(os.lstat(key_file).st_mode))[2:]

entry = {
    "argv": args,
    "stdin": stdin_text,
    "keyFile": key_file,
    "keyMode": key_mode,
    "knownHostsFile": known_hosts,
    "keyExistsDuringRun": bool(key_file and os.path.exists(key_file)),
    "knownHostsExistsDuringRun": bool(known_hosts and os.path.exists(known_hosts)),
}
with open(log_path, "a", encoding="utf-8") as lf:
    lf.write(json.dumps(entry) + "\\n")

sleep_sec = ${Number(config.sleepSeconds ?? 0)}
if sleep_sec > 0:
    time.sleep(sleep_sec)

stdout_text = ${JSON.stringify(config.stdout ?? 'OK ssh-session remote script completed\n')}
stderr_text = ${JSON.stringify(config.stderr ?? '')}
if stdout_text:
    sys.stdout.write(stdout_text)
if stderr_text:
    sys.stderr.write(stderr_text)
sys.exit(${Number(config.exitCode ?? 0)})
`,
  );

  return { sshPath, pluginPath, logPath };
}

function readSshCalls(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function assertHardenedSshArgv(
  argv,
  expectedAwsPath,
  expectedRegion,
  expectedUser,
  expectedInstanceId,
  { expectRemoteSubstring = 'sudo -n /bin/bash -s --' } = {},
) {
  const joined = argv.join(' ');
  assert.ok(!joined.includes('StrictHostKeyChecking=no'), 'Must NEVER pass StrictHostKeyChecking=no');
  assert.ok(!joined.includes('StrictHostKeyChecking=accept-new'), 'Must NEVER pass StrictHostKeyChecking=accept-new');
  assert.ok(!joined.includes('UserKnownHostsFile=/dev/null'), 'Must NEVER pass UserKnownHostsFile=/dev/null');

  const fIdx = argv.indexOf('-F');
  assert.notEqual(fIdx, -1, 'Expected -F /dev/null');
  assert.equal(argv[fIdx + 1], '/dev/null');
  assert.ok(argv.includes('-T'), 'Expected -T to disable PTY allocation');

  const opts = [];
  for (let i = 0; i < argv.length - 1; i += 1) {
    if (argv[i] === '-o') opts.push(argv[i + 1]);
  }
  for (const requiredOpt of [
    'BatchMode=yes',
    'IdentitiesOnly=yes',
    'StrictHostKeyChecking=yes',
    'GlobalKnownHostsFile=/dev/null',
    'HostKeyAlgorithms=ssh-ed25519',
    'ForwardAgent=no',
    'ForwardX11=no',
    'ClearAllForwardings=yes',
    'PermitLocalCommand=no',
    'PasswordAuthentication=no',
    'KbdInteractiveAuthentication=no',
    'ConnectTimeout=15',
    'ServerAliveInterval=10',
    'ServerAliveCountMax=3',
  ]) {
    assert.ok(opts.includes(requiredOpt), `Missing required hardened SSH option: -o ${requiredOpt}`);
  }

  const khOpt = opts.find((o) => o.startsWith('UserKnownHostsFile='));
  assert.ok(khOpt && khOpt !== 'UserKnownHostsFile=/dev/null', 'Expected pinned UserKnownHostsFile');

  const proxyOpt = opts.find((o) => o.startsWith('ProxyCommand='));
  assert.ok(proxyOpt, 'Expected ProxyCommand option');
  assert.equal(
    proxyOpt,
    `ProxyCommand=${expectedAwsPath} ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p --region ${expectedRegion}`,
  );

  const ddIdx = argv.indexOf('--');
  assert.notEqual(ddIdx, -1, 'Expected -- separator before user@instance');
  assert.equal(argv[ddIdx + 1], `${expectedUser}@${expectedInstanceId}`);
  const remoteCmd = argv[ddIdx + 2];
  assert.ok(remoteCmd && remoteCmd.includes(expectRemoteSubstring), `Expected ${expectRemoteSubstring} remote command`);
}

function extractRemoteCommandsFromSendCall(calls) {
  const sendCall = calls.find((argv) => argv[0] === 'ssm' && argv[1] === 'send-command');
  assert.ok(sendCall, 'Expected aws ssm send-command call');
  const paramsIdx = sendCall.indexOf('--parameters');
  assert.notEqual(paramsIdx, -1, 'Expected --parameters in send-command');
  const parsed = JSON.parse(sendCall[paramsIdx + 1]);
  assert.ok(Array.isArray(parsed.commands), 'Expected commands array in --parameters');
  return { sendCall, commands: parsed.commands };
}

/**
 * Execute the exact generated remote AWS-RunShellScript commands in an isolated temp harness
 * via chmod +x and /bin/sh -c "$scriptPath" (never prepending an artificial shebang)
 * with mocked /run (tmpfs), render-ssm-env.sh, systemctl, stat, findmnt, install, curl, sleep, shred.
 */
function runGeneratedRemoteScriptHarness(commands, harnessOpts = {}) {
  assert.equal(
    commands[0],
    '#!/usr/bin/env bash',
    'REMOTE_COMMANDS[0] must be #!/usr/bin/env bash so AWS-RunShellScript invokes bash, not dash',
  );

  const workDir = makeTempDir('cka-remote-harness-');
  const runDir = path.join(workDir, 'run');
  const mockBin = path.join(workDir, 'bin');
  const ckaDir = path.join(runDir, 'cka-simulator');
  const alloyDir = path.join(runDir, 'cka-alloy');
  fs.mkdirSync(mockBin, { recursive: true });
  fs.mkdirSync(ckaDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(alloyDir, { recursive: true, mode: 0o700 });

  const ckaFile = path.join(ckaDir, 'cka.env');
  const alloyFile = path.join(alloyDir, 'alloy.env');
  const initialCkaContent = harnessOpts.initialCkaContent ?? 'CKA_ENVIRONMENT=production\nOLD_STATE=good_cka\n';
  const initialAlloyContent = harnessOpts.initialAlloyContent ?? 'GRAFANA_LOKI_USER=100001\nOLD_STATE=good_alloy\n';
  fs.writeFileSync(ckaFile, initialCkaContent, { mode: 0o400 });
  fs.writeFileSync(alloyFile, initialAlloyContent, { mode: 0o400 });

  const eventsLog = path.join(workDir, 'events.log');
  const healthStateFile = path.join(workDir, 'health-state.json');
  const defaultCkaResponses = (harnessOpts.ckaHealthCodes ?? ['200']).map((code) => ({
    code,
    body: code === '200' ? '{"ok":true,"status":"healthy"}' : '{"ok":false}',
  }));
  const defaultAlloyResponses = (harnessOpts.alloyHealthCodes ?? ['200']).map((code) => ({
    code,
    body: code === '200' ? 'Alloy is ready.' : 'not ready',
  }));
  fs.writeFileSync(
    healthStateFile,
    JSON.stringify({
      ckaResponses: harnessOpts.ckaHealthResponses ?? defaultCkaResponses,
      alloyResponses: harnessOpts.alloyHealthResponses ?? defaultAlloyResponses,
      ckaIdx: 0,
      alloyIdx: 0,
    }),
    'utf8',
  );

  // Mock sleep (instant by default, or real sleep when testing wall-clock deadline)
  if (harnessOpts.realSleepSeconds != null) {
    writeExecutable(
      path.join(mockBin, 'sleep'),
      `#!/usr/bin/env bash\n/bin/sleep ${Number(harnessOpts.realSleepSeconds)}\n`,
    );
  } else {
    writeExecutable(path.join(mockBin, 'sleep'), '#!/usr/bin/env bash\nexit 0\n');
  }

  // Mock findmnt
  const fsType = harnessOpts.fsType ?? 'tmpfs';
  writeExecutable(path.join(mockBin, 'findmnt'), `#!/usr/bin/env bash\necho "${fsType}"\n`);

  // Mock stat (supports both `stat -f -c '%T'` and `stat -c '%a %U:%G'`)
  writeExecutable(
    path.join(mockBin, 'stat'),
    `#!/usr/bin/env python3
import os, stat, sys
args = sys.argv[1:]
dir_mode_override = ${JSON.stringify(harnessOpts.dirModeOverride ?? '')}
file_mode_override = ${JSON.stringify(harnessOpts.fileModeOverride ?? '')}
if len(args) >= 3 and args[0] == "-f" and args[1] == "-c":
    sys.stdout.write(${JSON.stringify(fsType)} + "\\n")
    sys.exit(0)
if len(args) >= 3 and args[0] == "-c" and args[1] == "%a %U:%G":
    target = args[2]
    st = os.lstat(target)
    mode = oct(stat.S_IMODE(st.st_mode))[2:]
    if stat.S_ISDIR(st.st_mode) and dir_mode_override:
        sys.stdout.write(dir_mode_override + "\\n")
        sys.exit(0)
    if stat.S_ISREG(st.st_mode) and file_mode_override:
        sys.stdout.write(file_mode_override + "\\n")
        sys.exit(0)
    sys.stdout.write(f"{mode} root:root\\n")
    sys.exit(0)
sys.exit(1)
`,
  );

  // Mock install (copies file with 0400 without needing root chown)
  writeExecutable(
    path.join(mockBin, 'install'),
    `#!/usr/bin/env python3
import os, shutil, sys
args = sys.argv[1:]
src, dst = args[-2], args[-1]
shutil.copyfile(src, dst)
os.chmod(dst, 0o400)
`,
  );

  // Mock shred (records shredded file & removes it)
  writeExecutable(
    path.join(mockBin, 'shred'),
    `#!/usr/bin/env bash
target="\${@: -1}"
echo "shred $target" >> ${JSON.stringify(eventsLog)}
rm -f "$target"
`,
  );

  // Mock render-ssm-env.sh
  writeExecutable(
    path.join(mockBin, 'render-ssm-env.sh'),
    `#!/usr/bin/env python3
import os, sys

with open(${JSON.stringify(eventsLog)}, "a", encoding="utf-8") as lf:
    lf.write("render " + " ".join(sys.argv[1:]) + "\\n")

mode = ${JSON.stringify(harnessOpts.renderMode ?? 'success')}
if mode == "fail-before-write":
    sys.stderr.write("ERROR: simulated SSM pre-validation failure\\n")
    sys.exit(1)

if mode == "partial-fail-on-alloy":
    tmp = ${JSON.stringify(ckaFile)} + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write("CKA_ENVIRONMENT=production\\nNEW_STATE=partial_bad\\n")
    os.chmod(tmp, 0o400)
    os.replace(tmp, ${JSON.stringify(ckaFile)})
    sys.stderr.write("ERROR: missing GRAFANA_API_KEY\\n")
    sys.exit(1)

if mode == "empty-cka-env":
    tmp = ${JSON.stringify(ckaFile)} + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write("")
    os.chmod(tmp, 0o400)
    os.replace(tmp, ${JSON.stringify(ckaFile)})
    sys.exit(0)

args = sys.argv[1:]
target = args[args.index("--target") + 1] if "--target" in args else "all"
if target in ("cka-simulator", "all"):
    tmp = ${JSON.stringify(ckaFile)} + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write("CKA_ENVIRONMENT=production\\nNEW_STATE=fresh_cka\\n")
    os.chmod(tmp, 0o400)
    os.replace(tmp, ${JSON.stringify(ckaFile)})

if target in ("cka-alloy", "all"):
    tmp = ${JSON.stringify(alloyFile)} + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write("GRAFANA_LOKI_USER=100001\\nNEW_STATE=fresh_alloy\\n")
    os.chmod(tmp, 0o400)
    os.replace(tmp, ${JSON.stringify(alloyFile)})

sys.stdout.write("Rendered mock SSM parameters to tmpfs.\\n")
`,
  );

  // Mock systemctl (records calls; handles reset-failed, restart --job-mode=ignore-dependencies, is-active, cka-imds-isolation)
  writeExecutable(
    path.join(mockBin, 'systemctl'),
    `#!/usr/bin/env python3
import json, os, sys

args = sys.argv[1:]
with open(${JSON.stringify(eventsLog)}, "a", encoding="utf-8") as lf:
    lf.write("systemctl " + " ".join(args) + "\\n")

fail_active_svc = ${JSON.stringify(harnessOpts.failFirstIsActiveService ?? '')}
fail_imds_phase_a = ${harnessOpts.failImdsPhaseA ? 'True' : 'False'}
fail_imds_post_restart = ${harnessOpts.failImdsPostRestart ? 'True' : 'False'}
fail_restart_svc = ${JSON.stringify(harnessOpts.failRestartService ?? '')}
state_file = ${JSON.stringify(path.join(workDir, 'systemctl-state.json'))}
st = {}
if os.path.exists(state_file):
    with open(state_file, "r", encoding="utf-8") as fh:
        st = json.load(fh)

if args[0] == "reset-failed":
    sys.exit(0)

if args[0] == "restart":
    svc = args[-1]
    counts = st.get("restart_counts", {})
    counts[svc] = counts.get(svc, 0) + 1
    st["restart_counts"] = counts
    with open(state_file, "w", encoding="utf-8") as fh:
        json.dump(st, fh)
    if fail_restart_svc == svc:
        sys.exit(1)
    sys.exit(0)

if args[0] == "is-active":
    svc = args[-1]
    counts = st.get("restart_counts", {})
    if svc == "cka-imds-isolation.service":
        if fail_imds_phase_a and counts.get("cka-simulator.service", 0) == 0:
            sys.exit(3)
        if fail_imds_post_restart and counts.get("cka-simulator.service", 0) == 1:
            sys.exit(3)
        sys.exit(0)
    if fail_active_svc == svc and counts.get(svc, 0) <= 1:
        sys.exit(3)
    sys.exit(0)

sys.exit(0)
`,
  );

  // Mock curl (outputs body + "\\n" + HTTP status code matching curl -w '\\n%{http_code}')
  writeExecutable(
    path.join(mockBin, 'curl'),
    `#!/usr/bin/env python3
import json, sys

url = sys.argv[-1]
with open(${JSON.stringify(healthStateFile)}, "r", encoding="utf-8") as fh:
    st = json.load(fh)

if "127.0.0.1:5174/api/health" in url:
    responses = st["ckaResponses"]
    idx = st["ckaIdx"]
    item = responses[idx] if idx < len(responses) else responses[-1]
    st["ckaIdx"] = idx + 1
elif "127.0.0.1:12345/-/ready" in url:
    responses = st["alloyResponses"]
    idx = st["alloyIdx"]
    item = responses[idx] if idx < len(responses) else responses[-1]
    st["alloyIdx"] = idx + 1
else:
    item = {"code": "000", "body": ""}

with open(${JSON.stringify(healthStateFile)}, "w", encoding="utf-8") as fh:
    json.dump(st, fh)

with open(${JSON.stringify(eventsLog)}, "a", encoding="utf-8") as lf:
    lf.write(f"curl {url} -> {item['code']}\\n")

sys.stdout.write(f"{item['body']}\\n{item['code']}")
sys.exit(0)
`,
  );

  // Rewrite only root paths in the generated script to point to our temp harness (NEVER prepend an artificial shebang!)
  const rewritten = commands
    .join('\n')
    .replaceAll('/usr/local/sbin/render-ssm-env.sh', path.join(mockBin, 'render-ssm-env.sh'))
    .replaceAll('/run/cka-simulator', ckaDir)
    .replaceAll('/run/cka-alloy', alloyDir);

  const scriptPath = path.join(workDir, 'remote-exec.sh');
  fs.writeFileSync(scriptPath, `${rewritten}\n`, { mode: 0o700 });

  // Execute via /bin/sh -c "$1" so the OS honors the script's own shebang line just like amazon-ssm-agent
  const res = spawnSync('/bin/sh', ['-c', '"$1"', '_', scriptPath], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${mockBin}:${process.env.PATH}`,
      ...(harnessOpts.extraEnv ?? {}),
    },
  });

  const events = fs.existsSync(eventsLog)
    ? fs.readFileSync(eventsLog, 'utf8').trim().split('\n').filter(Boolean)
    : [];

  const finalCka = fs.existsSync(ckaFile) ? fs.readFileSync(ckaFile, 'utf8') : null;
  const finalAlloy = fs.existsSync(alloyFile) ? fs.readFileSync(alloyFile, 'utf8') : null;
  const leftoverBackups = [
    ...fs.readdirSync(ckaDir).filter((f) => f.includes('.prev.')),
    ...fs.readdirSync(alloyDir).filter((f) => f.includes('.prev.')),
  ];

  fs.rmSync(workDir, { recursive: true, force: true });
  return { res, events, finalCka, finalAlloy, leftoverBackups };
}

// ===========================================================================
// 1. Strict Input Allowlist Validation (Fail Closed Exit 2)
// ===========================================================================
{
  const invalidCases = [
    { name: 'missing REFRESH_TARGET', env: { REFRESH_TARGET: '' } },
    { name: 'unknown target', env: { REFRESH_TARGET: 'nginx' } },
    { name: 'uppercase target', env: { REFRESH_TARGET: 'ALL' } },
    { name: 'shell injection in TARGET', env: { REFRESH_TARGET: 'all; id' } },
    { name: 'subshell injection in TARGET', env: { REFRESH_TARGET: 'cka-simulator$(whoami)' } },
    { name: 'invalid AWS_REGION format', env: { AWS_REGION: 'ap_southeast_2' } },
    { name: 'shell injection in AWS_REGION', env: { AWS_REGION: 'ap-southeast-2; id' } },
    { name: 'SSM_PATH missing leading slash', env: { SSM_PATH: 'cka-simulator/production' } },
    { name: 'SSM_PATH traversal', env: { SSM_PATH: '/cka-simulator/../etc' } },
    { name: 'SSM_PATH double slash', env: { SSM_PATH: '/cka-simulator//production' } },
    { name: 'SSM_PATH trailing slash', env: { SSM_PATH: '/cka-simulator/production/' } },
    { name: 'shell injection in SSM_PATH', env: { SSM_PATH: '/cka-simulator/production;id' } },
    { name: 'missing EC2_INSTANCE_ID', env: { EC2_INSTANCE_ID: '', SSM_INSTANCE_ID: '' } },
    { name: 'short EC2_INSTANCE_ID', env: { EC2_INSTANCE_ID: 'i-1234' } },
    { name: 'non-hex EC2_INSTANCE_ID', env: { EC2_INSTANCE_ID: 'i-zzzzzzzz' } },
    { name: 'injection in EC2_INSTANCE_ID', env: { EC2_INSTANCE_ID: `${TEST_INSTANCE_ID};id` } },
    { name: 'invalid EXPECTED_AWS_ACCOUNT_ID', env: { EXPECTED_AWS_ACCOUNT_ID: '12345' } },
    { name: 'injection in EXPECTED_AWS_ACCOUNT_ID', env: { EXPECTED_AWS_ACCOUNT_ID: '123456789012;id' } },
    { name: 'semicolon injection in REASON', env: { REFRESH_REASON: 'rotate; rm -rf /' } },
    { name: 'subshell injection in REASON', env: { REFRESH_REASON: 'rotate $(id)' } },
    { name: 'backtick injection in REASON', env: { REFRESH_REASON: 'rotate `id`' } },
    { name: 'newline injection in REASON', env: { REFRESH_REASON: 'line1\nline2' } },
    { name: 'overlong REASON (>120 chars)', env: { REFRESH_REASON: 'a'.repeat(121) } },
    { name: 'zero SSM_POLL_SECONDS', env: { SSM_POLL_SECONDS: '0' } },
    { name: 'invalid SSM_POLL_TIMEOUT_SECONDS', env: { SSM_POLL_TIMEOUT_SECONDS: '10;id' } },
    { name: 'empty SSM_TRANSPORT', env: { SSM_TRANSPORT: '' } },
    { name: 'unknown SSM_TRANSPORT', env: { SSM_TRANSPORT: 'ssh' } },
    { name: 'uppercase SSM_TRANSPORT', env: { SSM_TRANSPORT: 'AUTO' } },
    { name: 'injection SSM_TRANSPORT', env: { SSM_TRANSPORT: 'auto;id' } },
    { name: 'invalid SSM_SSH_USER uppercase', env: { SSM_SSH_USER: 'Ubuntu' } },
    { name: 'invalid SSM_SSH_USER injection', env: { SSM_SSH_USER: 'ubuntu;id' } },
    { name: 'invalid SSM_SSH_USER leading dash', env: { SSM_SSH_USER: '-ubuntu' } },
    { name: 'invalid SSH_USER alias injection', env: { SSH_USER: 'ubuntu$(id)' } },
    { name: 'invalid AWS_CLI_BIN injection', env: { AWS_CLI_BIN: 'aws;id' } },
    { name: 'invalid SSH_CLI_BIN space', env: { SSH_CLI_BIN: 'ssh -v' } },
    { name: 'invalid SESSION_MANAGER_PLUGIN_BIN injection', env: { SESSION_MANAGER_PLUGIN_BIN: 'plugin$(id)' } },
    { name: 'invalid SSM_SSH_PORT zero', env: { SSM_SSH_PORT: '0' } },
    { name: 'invalid SSM_SSH_PORT >65535', env: { SSM_SSH_PORT: '70000' } },
    { name: 'invalid SSM_SSH_CONNECT_TIMEOUT zero', env: { SSM_SSH_CONNECT_TIMEOUT: '0' } },
    { name: 'invalid SSM_SSH_SERVER_ALIVE_INTERVAL zero', env: { SSM_SSH_SERVER_ALIVE_INTERVAL: '0' } },
    { name: 'invalid SSM_SSH_SERVER_ALIVE_COUNT_MAX zero', env: { SSM_SSH_SERVER_ALIVE_COUNT_MAX: '0' } },
    { name: 'ssh-session missing key & known_hosts', env: { SSM_TRANSPORT: 'ssh-session', SSM_SSH_KEY_FILE: '', SSM_SSH_KNOWN_HOSTS_FILE: '' } },
  ];

  for (const tc of invalidCases) {
    const res = runRefresh(tc.env, ['--dry-run']);
    assert.equal(
      res.status,
      2,
      `Expected exit 2 for invalid case '${tc.name}', got ${res.status} (stderr: ${res.stderr})`,
    );
  }
}

// ===========================================================================
// 2. Dry-run Mode & SSM_INSTANCE_ID Alias Support
// ===========================================================================
{
  for (const target of ['all', 'cka-simulator', 'cka-alloy']) {
    const res = runRefresh(
      {
        REFRESH_TARGET: target,
        EC2_INSTANCE_ID: '',
        SSM_INSTANCE_ID: TEST_INSTANCE_ID,
        EXPECTED_AWS_ACCOUNT_ID: TEST_ACCOUNT_ID,
        REFRESH_REASON: 'Dry-run check @ 2026-12-19',
      },
      ['--dry-run'],
    );
    assert.equal(res.status, 0, `Dry-run failed for target=${target}: ${res.stderr}`);
    assert.match(res.stdout, /DRY_RUN=true: Validation succeeded/);
    assert.match(res.stdout, new RegExp(`Target\\s+:\\s+${target}`));
  }
}

// ===========================================================================
// 3. Mocked AWS CLI: Account Verification, Send/Poll Success, Target Scoping, Zero Secret Leak
// ===========================================================================
{
  const tmpDir = makeTempDir('cka-refresh-mock-');
  try {
    const { awsPath, logPath } = installMockAwsCli(tmpDir, {
      accountId: TEST_ACCOUNT_ID,
      polls: [
        { notReady: true },
        { Status: 'InProgress', ResponseCode: -1, StandardOutputContent: '' },
        {
          Status: 'Success',
          ResponseCode: 0,
          StandardOutputContent: [
            '[Phase A] Pre-validation and atomic tmpfs render succeeded.',
            'OK tmpfs env verified: path=/run/cka-simulator/cka.env fstype=tmpfs dir_mode=0700 mode=0400 owner=root:root keys=23',
            `GOOGLE_CLIENT_SECRET=${CANARIES[0]}`,
            `NEON_DATABASE_URL_PRODUCTION=${CANARIES[2]}`,
            `bare scrypt hash ${CANARIES[1]}`,
            `bare dollar scrypt $${CANARIES[1]}`,
            `Authorization header Bearer ${CANARIES[7]}`,
            `bare grafana token ${CANARIES[4]}`,
            `bare grafana sa ${CANARIES[5]}`,
            `bare google oauth ${CANARIES[6]}`,
          ].join('\n'),
        },
      ],
    });

    const uniqueReason = 'Rotate OAuth secret ticket-42';
    const res = runRefresh({
      AWS_CLI_BIN: awsPath,
      REFRESH_TARGET: 'all',
      EXPECTED_AWS_ACCOUNT_ID: TEST_ACCOUNT_ID,
      REFRESH_REASON: uniqueReason,
    });
    assert.equal(res.status, 0, `Mocked success path failed: ${res.stderr}`);
    assert.match(res.stdout, /Verified AWS caller account matches allowlisted account/);
    assert.match(res.stdout, /AWS SSM refresh succeeded/);
    assert.match(res.stdout, /\[REDACTED_SENSITIVE_LINE\]/);
    assertNoCanaryLeak(`${res.stdout}\n${res.stderr}`);

    const calls = readAwsCalls(logPath);
    assert.equal(calls[0][0], 'sts', 'First AWS call must be sts get-caller-identity when EXPECTED_AWS_ACCOUNT_ID is set');
    const { sendCall, commands } = extractRemoteCommandsFromSendCall(calls);
    assert.equal(sendCall[sendCall.indexOf('--document-name') + 1], 'AWS-RunShellScript');
    assert.equal(sendCall[sendCall.indexOf('--instance-ids') + 1], TEST_INSTANCE_ID);
    assert.equal(sendCall[sendCall.indexOf('--region') + 1], 'ap-southeast-2');
    assert.equal(
      sendCall[sendCall.indexOf('--timeout-seconds') + 1],
      '300',
      'Default SSM_COMMAND_TIMEOUT_SECONDS must be 300',
    );
    assert.equal(commands[0], '#!/usr/bin/env bash', 'REMOTE_COMMANDS[0] must be #!/usr/bin/env bash');

    const joined = commands.join('\n');
    assert.ok(joined.includes('set +x'), 'Remote script must disable xtrace with set +x');
    assert.ok(joined.includes('trap cleanup_prev_backups EXIT INT TERM'), 'Remote script must trap EXIT INT TERM');
    assert.ok(!joined.includes(uniqueReason), 'REFRESH_REASON must NEVER be interpolated into remote shell code');
    assert.ok(joined.includes("stat -f -c '%T'"), 'Remote script must verify tmpfs via stat -f -c %T');
    assert.ok(joined.includes('.cka.env.prev.$$'), 'Remote script must stage tmpfs .cka.env.prev.$$ backup');
    assert.ok(joined.includes('.alloy.env.prev.$$'), 'Remote script must stage tmpfs .alloy.env.prev.$$ backup');
    assert.ok(joined.includes('shred -u'), 'Remote script must shred backups on EXIT trap');
    assert.ok(joined.includes('cka-imds-isolation.service'), 'Remote script must verify cka-imds-isolation.service');
    assert.ok(joined.includes('systemctl reset-failed'), 'Remote script must reset-failed before restart');
    assert.ok(
      joined.includes('systemctl restart --job-mode=ignore-dependencies cka-simulator.service'),
      'Phase B must restart cka-simulator.service with --job-mode=ignore-dependencies',
    );
    assert.ok(
      joined.includes('systemctl restart --job-mode=ignore-dependencies cka-alloy.service'),
      'Phase B must restart cka-alloy.service with --job-mode=ignore-dependencies',
    );
    const phaseAIdx = joined.indexOf('/usr/local/sbin/render-ssm-env.sh');
    const phaseBIdx = joined.indexOf('systemctl restart --job-mode=ignore-dependencies cka-simulator.service');
    const phaseCIdx = joined.indexOf('http://127.0.0.1:5174/api/health');
    assert.ok(phaseAIdx > 0 && phaseBIdx > phaseAIdx && phaseCIdx > phaseBIdx, 'Phases must be strictly ordered A -> B -> C');

    // Target scoping: cka-simulator only vs cka-alloy only
    const simDir = makeTempDir('cka-refresh-sim-');
    const alloyDir = makeTempDir('cka-refresh-alloy-');
    try {
      const simMock = installMockAwsCli(simDir, { polls: [{ Status: 'Success', ResponseCode: 0, StandardOutputContent: 'ok' }] });
      const simRes = runRefresh({ AWS_CLI_BIN: simMock.awsPath, REFRESH_TARGET: 'cka-simulator' });
      assert.equal(simRes.status, 0);
      const simJoined = extractRemoteCommandsFromSendCall(readAwsCalls(simMock.logPath)).commands.join('\n');
      assert.ok(simJoined.includes('systemctl restart --job-mode=ignore-dependencies cka-simulator.service'));
      assert.ok(simJoined.includes('cka-imds-isolation.service'));
      assert.ok(simJoined.includes('http://127.0.0.1:5174/api/health'));
      assert.ok(!simJoined.includes('systemctl restart --job-mode=ignore-dependencies cka-alloy.service'));
      assert.ok(!simJoined.includes('127.0.0.1:12345/-/ready'));

      const alloyMock = installMockAwsCli(alloyDir, { polls: [{ Status: 'Success', ResponseCode: 0, StandardOutputContent: 'ok' }] });
      const alloyRes = runRefresh({ AWS_CLI_BIN: alloyMock.awsPath, REFRESH_TARGET: 'cka-alloy' });
      assert.equal(alloyRes.status, 0);
      const alloyJoined = extractRemoteCommandsFromSendCall(readAwsCalls(alloyMock.logPath)).commands.join('\n');
      assert.ok(alloyJoined.includes('systemctl restart --job-mode=ignore-dependencies cka-alloy.service'));
      assert.ok(alloyJoined.includes('http://127.0.0.1:12345/-/ready'));
      assert.ok(!alloyJoined.includes('systemctl restart --job-mode=ignore-dependencies cka-simulator.service'));
      assert.ok(!alloyJoined.includes('127.0.0.1:5174/api/health'));
    } finally {
      fs.rmSync(simDir, { recursive: true, force: true });
      fs.rmSync(alloyDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ===========================================================================
// 4. Mocked AWS CLI Failure Paths: Account Mismatch, Remote Failed + Redaction, Timeout, Send Failure
// ===========================================================================
{
  const tmpDir = makeTempDir('cka-refresh-fail-');
  try {
    // 4a. AWS Account mismatch must fail closed BEFORE send-command
    const mismatchMock = installMockAwsCli(tmpDir, { accountId: '999999999999' });
    const mismatchRes = runRefresh({
      AWS_CLI_BIN: mismatchMock.awsPath,
      EXPECTED_AWS_ACCOUNT_ID: TEST_ACCOUNT_ID,
    });
    assert.equal(mismatchRes.status, 1);
    assert.match(mismatchRes.stderr, /AWS caller account mismatch/);
    const mismatchCalls = readAwsCalls(mismatchMock.logPath);
    assert.equal(mismatchCalls.length, 1, 'Must NOT call send-command when AWS account mismatches');

    // 4b. Remote Failed status must exit non-zero and redact canary secrets/hashes/DSNs
    const failDir = makeTempDir('cka-refresh-remotefail-');
    try {
      const failMock = installMockAwsCli(failDir, {
        polls: [
          {
            Status: 'Failed',
            ResponseCode: 1,
            StandardOutputContent: [
              `CKA_LOCKSCREEN_PASSPHRASE_HASH=${CANARIES[1]}`,
              `bare ${CANARIES[1]}`,
              `bare $${CANARIES[1]}`,
              `Authorization: Bearer ${CANARIES[7]}`,
            ].join('\n'),
            StandardErrorContent: [
              `ERROR: health check failed; DSN=${CANARIES[2]}; token=${CANARIES[0]}`,
              `grafana ${CANARIES[4]} and ${CANARIES[5]}`,
              `oauth ${CANARIES[6]}`,
            ].join('\n'),
          },
        ],
      });
      const failRes = runRefresh({ AWS_CLI_BIN: failMock.awsPath, REFRESH_TARGET: 'cka-simulator' });
      assert.equal(failRes.status, 1);
      assert.match(failRes.stderr, /AWS SSM refresh failed.*Status=Failed/);
      assert.match(failRes.stderr, /\[REDACTED_SENSITIVE_LINE\]/);
      assertNoCanaryLeak(`${failRes.stdout}\n${failRes.stderr}`);
    } finally {
      fs.rmSync(failDir, { recursive: true, force: true });
    }

    // 4c. Polling timeout must exit non-zero
    const timeoutDir = makeTempDir('cka-refresh-timeout-');
    try {
      const timeoutMock = installMockAwsCli(timeoutDir, {
        polls: [{ Status: 'InProgress', ResponseCode: -1, StandardOutputContent: '' }],
      });
      const timeoutRes = runRefresh({
        AWS_CLI_BIN: timeoutMock.awsPath,
        REFRESH_TARGET: 'cka-simulator',
        SSM_POLL_SECONDS: '1',
        SSM_POLL_TIMEOUT_SECONDS: '1',
      });
      assert.equal(timeoutRes.status, 1);
      assert.match(timeoutRes.stderr, /Timed out/);
    } finally {
      fs.rmSync(timeoutDir, { recursive: true, force: true });
    }

    // 4d. send-command error must fail closed without leaking stderr secret values
    const sendErrDir = makeTempDir('cka-refresh-senderr-');
    try {
      const sendErrMock = installMockAwsCli(sendErrDir, {
        sendFail: `An error occurred (AccessDeniedException) when calling SendCommand: secret=${CANARIES[0]}`,
      });
      const sendErrRes = runRefresh({ AWS_CLI_BIN: sendErrMock.awsPath, REFRESH_TARGET: 'cka-simulator' });
      assert.equal(sendErrRes.status, 1);
      assert.match(sendErrRes.stderr, /AccessDeniedException/);
      assertNoCanaryLeak(`${sendErrRes.stdout}\n${sendErrRes.stderr}`);
    } finally {
      fs.rmSync(sendErrDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ===========================================================================
// 5. Generated Remote Script Execution Harness: Happy Path, Phase A Abort, & Automatic Rollback!
// ===========================================================================
{
  const captureDir = makeTempDir('cka-capture-cmds-');
  try {
    const captureMock = installMockAwsCli(captureDir, {
      polls: [{ Status: 'Success', ResponseCode: 0, StandardOutputContent: 'ok' }],
    });
    const capRes = runRefresh({ AWS_CLI_BIN: captureMock.awsPath, REFRESH_TARGET: 'all' });
    assert.equal(capRes.status, 0);
    const allCommands = extractRemoteCommandsFromSendCall(readAwsCalls(captureMock.logPath)).commands;

    // 5a. Happy path: renders fresh env, verifies IMDS isolation, resets-failed + restarts both services with --job-mode=ignore-dependencies, verifies health, shreds .prev.$$ on EXIT
    const happy = runGeneratedRemoteScriptHarness(allCommands);
    assert.equal(happy.res.status, 0, `Happy remote harness failed: ${happy.res.stderr}`);
    assert.match(happy.finalCka, /NEW_STATE=fresh_cka/);
    assert.match(happy.finalAlloy, /NEW_STATE=fresh_alloy/);
    assert.deepEqual(happy.leftoverBackups, [], 'All .prev.$$ backups must be shredded on EXIT');
    assert.ok(happy.events.some((e) => e.startsWith('shred ') && e.includes('.cka.env.prev.')));
    assert.ok(happy.events.some((e) => e.startsWith('shred ') && e.includes('.alloy.env.prev.')));
    const resetIdx = happy.events.indexOf('systemctl reset-failed cka-simulator.service');
    const restartIdx = happy.events.indexOf('systemctl restart --job-mode=ignore-dependencies cka-simulator.service');
    assert.ok(resetIdx >= 0 && restartIdx > resetIdx, 'systemctl reset-failed must precede restart');
    assert.ok(
      happy.events.filter((e) => e === 'systemctl is-active --quiet cka-imds-isolation.service').length >= 2,
      'cka-imds-isolation.service must be verified in Phase A and after Phase B',
    );

    // 5b. Phase A pre-validation failure (zero downtime): NEVER restarts any service, restores partial write, shreds .prev.$$
    const phaseAFail = runGeneratedRemoteScriptHarness(allCommands, {
      renderMode: 'partial-fail-on-alloy',
    });
    assert.notEqual(phaseAFail.res.status, 0, 'Phase A failure must exit non-zero');
    assert.ok(
      !phaseAFail.events.some((e) => e.startsWith('systemctl restart')),
      `Phase A failure must NEVER restart any service, got events: ${phaseAFail.events.join(', ')}`,
    );
    assert.match(phaseAFail.finalCka, /OLD_STATE=good_cka/, 'Original cka.env must be preserved after partial Phase A failure');
    assert.match(phaseAFail.finalAlloy, /OLD_STATE=good_alloy/, 'Original alloy.env must be preserved after Phase A failure');
    assert.deepEqual(phaseAFail.leftoverBackups, [], 'All .prev.$$ backups must be cleaned up on Phase A failure');

    // 5b2. Phase A cka-imds-isolation.service inactive -> aborts immediately without rendering or restarting
    const imdsPhaseAFail = runGeneratedRemoteScriptHarness(allCommands, { failImdsPhaseA: true });
    assert.notEqual(imdsPhaseAFail.res.status, 0, 'Inactive cka-imds-isolation.service in Phase A must fail closed');
    assert.match(imdsPhaseAFail.res.stderr, /cka-imds-isolation\.service is not active/);
    assert.ok(!imdsPhaseAFail.events.some((e) => e.startsWith('render ')), 'Must not call render-ssm-env.sh when IMDS isolation is down');
    assert.ok(!imdsPhaseAFail.events.some((e) => e.startsWith('systemctl restart')), 'Must not restart services when IMDS isolation is down');

    // 5c. Phase C cka-simulator health failure -> automatic tmpfs rollback + --job-mode=ignore-dependencies + rollback health pass + exit non-zero!
    const ckaHealthCodes = [...Array(30).fill('500'), '200'];
    const ckaRollback = runGeneratedRemoteScriptHarness(allCommands, {
      ckaHealthCodes,
    });
    assert.notEqual(ckaRollback.res.status, 0, 'Automatic rollback must still exit non-zero so Jenkins marks failure');
    assert.match(ckaRollback.finalCka, /OLD_STATE=good_cka/, 'cka.env must be atomically restored from .cka.env.prev.$$');
    assert.match(ckaRollback.finalAlloy, /OLD_STATE=good_alloy/, 'alloy.env must also be restored without restarting alloy');
    assert.equal(
      ckaRollback.events.filter((e) => e === 'systemctl restart --job-mode=ignore-dependencies cka-simulator.service').length,
      2,
      `Expected Phase B + rollback --job-mode=ignore-dependencies restarts, got: ${ckaRollback.events.join(' | ')}`,
    );
    assert.ok(
      !ckaRollback.events.some((e) => e.includes('cka-alloy.service') && e.startsWith('systemctl restart')),
      'cka-alloy.service must not be restarted when cka-simulator fails and rolls back',
    );
    assert.match(ckaRollback.res.stderr, /ROLLBACK SUCCEEDED: cka-simulator\.service restored/);
    assert.deepEqual(ckaRollback.leftoverBackups, [], 'All .prev.$$ backups must be cleaned up after rollback');

    // 5c2. /api/health returns HTTP 200 with {"ok":false} -> must reject and roll back (SRE P2-4)!
    const okFalseResponses = [
      ...Array(30).fill({ code: '200', body: '{"ok":false,"error":"db_down"}' }),
      { code: '200', body: '{"ok":true}' },
    ];
    const okFalseRollback = runGeneratedRemoteScriptHarness(allCommands, {
      ckaHealthResponses: okFalseResponses,
    });
    assert.notEqual(okFalseRollback.res.status, 0, 'HTTP 200 with ok:false must fail health check and roll back');
    assert.match(okFalseRollback.res.stderr, /without ok=true/);
    assert.match(okFalseRollback.res.stderr, /ROLLBACK SUCCEEDED: cka-simulator\.service restored/);
    assert.match(okFalseRollback.finalCka, /OLD_STATE=good_cka/);

    // 5c3. Wall-clock deadline bounds poll_local_health (SRE P1-1)
    const deadlineFail = runGeneratedRemoteScriptHarness(allCommands, {
      ckaHealthResponses: [
        { code: '503', body: '{"ok":false}' },
        { code: '503', body: '{"ok":false}' },
        { code: '200', body: '{"ok":true}' },
      ],
      realSleepSeconds: 1,
      extraEnv: { HEALTH_POLL_DEADLINE_SECONDS: '1' },
    });
    assert.notEqual(deadlineFail.res.status, 0, 'Deadline exceeded must fail health check and trigger rollback');
    assert.match(deadlineFail.res.stderr, /exceeded 1s deadline/);
    assert.ok(
      deadlineFail.events.filter((e) => e.startsWith('curl http://127.0.0.1:5174/api/health')).length < 10,
      'Wall-clock deadline must stop polling well before 30 attempts',
    );

    // 5d. Phase C cka-alloy systemctl is-active failure -> automatic tmpfs rollback for cka-alloy + --job-mode=ignore-dependencies!
    const alloyRollback = runGeneratedRemoteScriptHarness(allCommands, {
      failFirstIsActiveService: 'cka-alloy.service',
    });
    assert.notEqual(alloyRollback.res.status, 0, 'Alloy rollback must still exit non-zero');
    assert.match(alloyRollback.finalCka, /NEW_STATE=fresh_cka/, 'Healthy cka-simulator stays updated');
    assert.match(alloyRollback.finalAlloy, /OLD_STATE=good_alloy/, 'alloy.env must be restored from .alloy.env.prev.$$');
    assert.equal(
      alloyRollback.events.filter((e) => e === 'systemctl restart --job-mode=ignore-dependencies cka-alloy.service').length,
      2,
      `Expected Phase B + rollback --job-mode=ignore-dependencies restarts for alloy, got: ${alloyRollback.events.join(' | ')}`,
    );
    assert.match(alloyRollback.res.stderr, /ROLLBACK SUCCEEDED: cka-alloy\.service restored/);
    assert.deepEqual(alloyRollback.leftoverBackups, [], 'All .prev.$$ backups must be cleaned up after Alloy rollback');

    // 5e. Non-tmpfs refusal in remote script
    const nonTmpfs = runGeneratedRemoteScriptHarness(allCommands, { fsType: 'ext4' });
    assert.notEqual(nonTmpfs.res.status, 0, 'Remote script must refuse non-tmpfs directory');
    assert.match(nonTmpfs.res.stderr, /is not tmpfs via stat -f -c %T/);
    assert.ok(!nonTmpfs.events.some((e) => e.startsWith('systemctl restart')), 'Must not restart services on non-tmpfs error');

    // 5f. SRE P0-3 & P2-4: Explicit errexit-disabled (`if ! fn; then ... fi`) failure-injection tests
    const emptyEnvRollback = runGeneratedRemoteScriptHarness(allCommands, {
      renderMode: 'empty-cka-env',
    });
    assert.notEqual(emptyEnvRollback.res.status, 0, 'Empty rendered cka.env must fail verify_tmpfs_env_file inside if ! (...) and roll back');
    assert.match(emptyEnvRollback.res.stderr, /env file .* is empty/);
    assert.match(emptyEnvRollback.res.stderr, /ROLLBACK SUCCEEDED: cka-simulator\.service restored/);
    assert.match(emptyEnvRollback.finalCka, /OLD_STATE=good_cka/);

    {
      const fnWorkDir = makeTempDir('cka-fn-inject-');
      try {
        const fnDefsOnly = allCommands
          .slice(0, allCommands.findIndex((line) => line.startsWith('CKA_BACKUP=')))
          .join('\n');
        const testDir = path.join(fnWorkDir, 'tmpfs-dir');
        fs.mkdirSync(testDir, { mode: 0o700 });
        const envFile = path.join(testDir, 'cka.env');
        const backupFile = path.join(testDir, '.cka.env.prev.1');
        fs.writeFileSync(envFile, 'KEY=val\n', { mode: 0o400 });
        fs.writeFileSync(backupFile, 'KEY=old\n', { mode: 0o400 });

        const fnBin = path.join(fnWorkDir, 'bin');
        fs.mkdirSync(fnBin, { recursive: true });
        writeExecutable(
          path.join(fnBin, 'stat'),
          `#!/usr/bin/env python3
import os, sys
args = sys.argv[1:]
if len(args) >= 3 and args[0] == "-f":
    sys.stdout.write(os.environ.get("MOCK_FSTYPE", "tmpfs") + "\\n")
    sys.exit(0)
if len(args) >= 3 and args[0] == "-c":
    p = args[2]
    if os.path.isdir(p):
        sys.stdout.write(os.environ.get("MOCK_DIR_META", "700 root:root") + "\\n")
    else:
        sys.stdout.write(os.environ.get("MOCK_FILE_META", "400 root:root") + "\\n")
    sys.exit(0)
sys.exit(1)
`,
        );
        writeExecutable(path.join(fnBin, 'findmnt'), '#!/usr/bin/env bash\necho "${MOCK_FSTYPE:-tmpfs}"\n');
        writeExecutable(
          path.join(fnBin, 'systemctl'),
          `#!/usr/bin/env bash
if [[ "$1" == "restart" && "\${MOCK_FAIL_RESTART:-0}" == "1" ]]; then exit 1; fi
if [[ "$1" == "is-active" && "$3" == "cka-imds-isolation.service" && "\${MOCK_FAIL_IMDS:-0}" == "1" ]]; then exit 3; fi
exit 0
`,
        );
        writeExecutable(path.join(fnBin, 'curl'), '#!/usr/bin/env bash\nprintf \'{"ok":true}\\n200\'\n');
        writeExecutable(path.join(fnBin, 'sleep'), '#!/usr/bin/env bash\nexit 0\n');

        const probeScript = path.join(fnWorkDir, 'probe.sh');
        fs.writeFileSync(
          probeScript,
          `${fnDefsOnly}
if MOCK_DIR_META="755 root:root" verify_tmpfs_env_file "${testDir}" "${envFile}"; then
  echo "UNEXPECTED_PASS_DIR_MODE" >&2; exit 91
fi
if MOCK_FILE_META="644 root:root" verify_tmpfs_env_file "${testDir}" "${envFile}"; then
  echo "UNEXPECTED_PASS_FILE_MODE" >&2; exit 92
fi
if MOCK_FSTYPE="ext4" verify_tmpfs_env_file "${testDir}" "${envFile}"; then
  echo "UNEXPECTED_PASS_FSTYPE" >&2; exit 93
fi
if MOCK_FSTYPE="ext4" restore_tmpfs_env_only "${testDir}" "${envFile}" "${backupFile}"; then
  echo "UNEXPECTED_PASS_RESTORE" >&2; exit 94
fi
cp -p "${backupFile}" "${backupFile}.c5"
if MOCK_FAIL_RESTART="1" rollback_service cka-simulator cka-simulator.service "${testDir}" "${envFile}" "${backupFile}.c5" http://127.0.0.1:5174/api/health true; then
  echo "UNEXPECTED_PASS_ROLLBACK_RESTART" >&2; exit 95
fi
cp -p "${backupFile}" "${backupFile}.c6"
if MOCK_FAIL_IMDS="1" rollback_service cka-simulator cka-simulator.service "${testDir}" "${envFile}" "${backupFile}.c6" http://127.0.0.1:5174/api/health true; then
  echo "UNEXPECTED_PASS_ROLLBACK_IMDS" >&2; exit 96
fi
echo "ALL_ERREXIT_DISABLED_INJECTIONS_FAILED_CLOSED"
`,
          { mode: 0o700 },
        );

        const probeRes = spawnSync('/bin/sh', ['-c', '"$1"', '_', probeScript], {
          encoding: 'utf8',
          env: { ...process.env, PATH: `${fnBin}:${process.env.PATH}` },
        });
        assert.equal(probeRes.status, 0, `Errexit-disabled failure-injection probe failed: ${probeRes.stderr}`);
        assert.match(probeRes.stdout, /ALL_ERREXIT_DISABLED_INJECTIONS_FAILED_CLOSED/);
      } finally {
        fs.rmSync(fnWorkDir, { recursive: true, force: true });
      }
    }
  } finally {
    fs.rmSync(captureDir, { recursive: true, force: true });
  }
}

// ===========================================================================
// 6. Jenkinsfile.ssm-refresh Static Contract Verification
// ===========================================================================
{
  const jf = fs.readFileSync(JENKINSFILE_PATH, 'utf8');
  for (const required of [
    'disableConcurrentBuilds()',
    "timeout(time: 20, unit: 'MINUTES')",
    "timeout(time: 8, unit: 'MINUTES')",
    'timestamps()',
    '/var/jenkins_home/tools/aws-cli/bin',
    "name: 'TARGET'",
    "choices: ['all', 'cka-simulator', 'cka-alloy']",
    "name: 'SSM_TRANSPORT'",
    "choices: ['auto', 'send-command', 'ssh-session']",
    "name: 'CONFIRM_PROD_RESTART'",
    "name: 'REASON'",
    "stage('Validate Target & Parameters')",
    "stage('Owner Production Refresh Confirmation')",
    'askInteractive(',
    "submitterFilter: 'cka-simulator-owners'",
    "stage('Pre-Validate SSM & Restart EC2 Service(s)')",
    "stage('External HTTPS Smoke Check')",
    "AmazonWebServicesCredentialsBinding",
    'sshUserPrivateKey(',
    'session-manager-plugin',
    'prod-ec2-ssm-ssh-key',
    'prod-ec2-ssm-known-hosts',
    './ci/refresh-prod-ssm.sh --dry-run',
    './ci/refresh-prod-ssm.sh',
    'set +x',
    "notifyTelegram('build_started'",
    "notifyTelegram('approval_requested'",
    "notifyTelegram('build_verdict'",
    'telegram-notify',
  ]) {
    assert.ok(jf.includes(required), `ci/Jenkinsfile.ssm-refresh missing required contract token: ${required}`);
  }
  assert.doesNotMatch(jf, /i-[0-9a-f]{8,17}/, 'Jenkinsfile.ssm-refresh must not hardcode a real EC2 instance ID');
  assert.doesNotMatch(jf, /BEGIN [A-Z0-9 ]*PRIVATE KEY/, 'Jenkinsfile.ssm-refresh must never embed private key material');

  // SSMSSH-05: Production AWS & SSH withCredentials must be scoped strictly AFTER Owner Production Refresh Confirmation
  const gateStageIdx = jf.indexOf("stage('Owner Production Refresh Confirmation')");
  const execStageIdx = jf.indexOf("stage('Pre-Validate SSM & Restart EC2 Service(s)')");
  const awsCredBindIdx = jf.indexOf('AmazonWebServicesCredentialsBinding');
  const sshCredBindIdx = jf.indexOf('sshUserPrivateKey(');
  assert.ok(gateStageIdx > 0 && execStageIdx > gateStageIdx, 'Confirmation gate must precede execution stage');
  assert.ok(awsCredBindIdx > execStageIdx, 'AmazonWebServicesCredentialsBinding withCredentials must appear strictly AFTER 2-tap gate');
  assert.equal(jf.includes('amazonWebServices('), false, 'Must not use unsupported amazonWebServices() DSL step');
  assert.ok(sshCredBindIdx > execStageIdx, 'sshUserPrivateKey withCredentials must appear strictly AFTER 2-tap gate');
  const preGateSlice = jf.slice(0, gateStageIdx);
  assert.ok(!preGateSlice.includes('withCredentials('), 'Stage 1 must not bind production credentials before 2-tap gate');

  // SRE P0-1: Every sh ''' block must start immediately at line 1, col 1 with #!/usr/bin/env bash
  const shMatches = [...jf.matchAll(/sh '''([^\n]*)/g)];
  assert.ok(shMatches.length >= 4, `Expected at least 4 sh ''' blocks, found ${shMatches.length}`);
  for (const match of shMatches) {
    assert.equal(
      match[1],
      '#!/usr/bin/env bash',
      `Every sh ''' block must start at line 1 col 1 with #!/usr/bin/env bash (found: ${JSON.stringify(match[1])})`,
    );
  }

  // Groovy slashy-regex parse regression guard (ci/Jenkinsfile.ssm-refresh:69)
  assert.ok(
    jf.includes("!(reasonText ==~ '^[A-Za-z0-9 ._:/@-]{0,120}$')"),
    'ci/Jenkinsfile.ssm-refresh must validate REASON with single-quoted regex string (not slashy literal)',
  );
  assert.equal(
    jf.includes('==~ /^[A-Za-z0-9 ._:/@-]{0,120}$/'),
    false,
    'ci/Jenkinsfile.ssm-refresh must not contain unescaped slash inside Groovy slashy regex literal',
  );

  function assertNoBrokenGroovySlashyRegex(sourceText, fileLabel) {
    const lines = sourceText.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      const opMatch = /(?:==~|=~)\s*\//.exec(line);
      if (!opMatch) continue;
      const openSlashIdx = opMatch.index + opMatch[0].length - 1;
      let closeSlashIdx = -1;
      let escaped = false;
      for (let i = openSlashIdx + 1; i < line.length; i += 1) {
        const ch = line[i];
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === '\\') {
          escaped = true;
          continue;
        }
        if (ch === '/') {
          closeSlashIdx = i;
          break;
        }
      }
      assert.notEqual(
        closeSlashIdx,
        -1,
        `${fileLabel}:${idx + 1}: unterminated Groovy slashy regex literal`,
      );
      const body = line.slice(openSlashIdx + 1, closeSlashIdx);
      const after = line.slice(closeSlashIdx + 1);
      // Unescaped '/' inside regex body prematurely closes the slashy literal, leaving another '/' or non-delimiter tokens behind
      assert.match(
        after,
        /^\s*(?:$|\)|;|&&|\|\||\{|,|\?|:|\/\/)/,
        `${fileLabel}:${idx + 1}: Groovy slashy regex appears prematurely terminated by unescaped '/' (remainder: ${JSON.stringify(after)})`,
      );
      const afterCode = after.replace(/\/\/.*$/, '');
      assert.equal(
        /(?<!\\)\//.test(afterCode),
        false,
        `${fileLabel}:${idx + 1}: trailing unescaped '/' after Groovy slashy regex indicates unescaped '/' inside pattern`,
      );
      // Ensure no unclosed character class caused by premature '/' inside [...]
      let inClass = false;
      let classEsc = false;
      for (const ch of body) {
        if (classEsc) {
          classEsc = false;
          continue;
        }
        if (ch === '\\') {
          classEsc = true;
          continue;
        }
        if (ch === '[' && !inClass) inClass = true;
        else if (ch === ']' && inClass) inClass = false;
      }
      assert.equal(
        inClass,
        false,
        `${fileLabel}:${idx + 1}: Groovy slashy regex body has unclosed '[' character class (premature '/' termination)`,
      );
    }
  }

  assertNoBrokenGroovySlashyRegex(jf, 'ci/Jenkinsfile.ssm-refresh');
  const mainJenkinsfile = fs.readFileSync(path.join(ROOT_DIR, 'Jenkinsfile'), 'utf8');
  assertNoBrokenGroovySlashyRegex(mainJenkinsfile, 'Jenkinsfile');
  // Negative self-checks proving the guard catches unescaped '/' inside Groovy slashy regexes
  assert.throws(
    () => assertNoBrokenGroovySlashyRegex("if (!(reasonText ==~ /^[A-Za-z0-9 ._:/@-]{0,120}$/)) {", 'synthetic'),
    /prematurely terminated|unclosed/,
  );
  assert.throws(
    () => assertNoBrokenGroovySlashyRegex('if (p ==~ /^/api/health$/) {', 'synthetic'),
    /prematurely terminated|trailing unescaped/,
  );
  assertNoBrokenGroovySlashyRegex('if (p ==~ /^\\/api\\/health$/) {', 'synthetic-valid');
}

// ===========================================================================
// 7. setup-jenkins-ssm-refresh-job.mjs: XML Escaping, Loopback Guard & Mock Jenkins HTTP Server
// ===========================================================================
{
  // 7a. XML escaping & --print-xml CLI test
  assert.equal(escapeXml(`a&b<c>"d"'e'`), 'a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;');

  const xmlWithSpecial = buildJobConfigXml({
    displayName: 'Prod <SSM> & "Refresh"',
    description: "Check 'tmpfs' & <health>",
    gitCredentialsId: 'cred-123',
    branch: 'main',
  });
  assert.ok(xmlWithSpecial.includes('<displayName>Prod &lt;SSM&gt; &amp; &quot;Refresh&quot;</displayName>'));
  assert.ok(xmlWithSpecial.includes('<description>Check &apos;tmpfs&apos; &amp; &lt;health&gt;</description>'));
  assert.ok(xmlWithSpecial.includes('<scriptPath>ci/Jenkinsfile.ssm-refresh</scriptPath>'));
  assert.ok(xmlWithSpecial.includes('<credentialsId>cred-123</credentialsId>'));
  assert.ok(xmlWithSpecial.includes('<name>*/main</name>'));

  const printRes = spawnSync(process.execPath, [SETUP_SCRIPT, '--print-xml'], { encoding: 'utf8' });
  assert.equal(printRes.status, 0, `--print-xml failed: ${printRes.stderr}`);
  assert.ok(printRes.stdout.includes('CpsScmFlowDefinition'));
  assert.ok(printRes.stdout.includes('<scriptPath>ci/Jenkinsfile.ssm-refresh</scriptPath>'));
  assert.ok(printRes.stdout.includes('<name>TARGET</name>'));
  assert.ok(printRes.stdout.includes('<name>SSM_TRANSPORT</name>'));
  assert.ok(printRes.stdout.includes('<string>ssh-session</string>'));
  assert.ok(printRes.stdout.includes('<name>CONFIRM_PROD_RESTART</name>'));
  assert.ok(printRes.stdout.includes('<name>REASON</name>'));

  // 7b. Loopback-only validation rejects non-loopback or malformed URLs
  for (const badUrl of [
    '',
    'https://evil.example.com',
    'http://169.254.169.254',
    'http://10.0.0.5:8080',
    'http://admin:pass@127.0.0.1:8080',
    'http://127.0.0.1:8080?x=1',
    'http://127.0.0.1:8080#frag',
    'ftp://127.0.0.1:8080',
  ]) {
    assert.throws(
      () => validateLoopbackJenkinsUrl(badUrl),
      `Expected validateLoopbackJenkinsUrl to reject '${badUrl}'`,
    );
  }
  assert.equal(validateLoopbackJenkinsUrl('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080');
  assert.equal(validateLoopbackJenkinsUrl('http://localhost:8080'), 'http://localhost:8080');

  // 7b2. QA P1-2 & QA P3-1: validateJobName refuses 'sample' & parseCliArgs supports --dotenv-file and --
  assert.throws(() => validateJobName('sample'), /Refusing to target Jenkins job 'sample'/);
  assert.equal(validateJobName('prod-ssm-refresh'), 'prod-ssm-refresh');
  const parsedArgs = parseCliArgs(['--', '--dotenv-file', '/tmp/custom.env', '--dry-run']);
  assert.equal(parsedArgs.dotenvFile, '/tmp/custom.env');
  assert.equal(parsedArgs.dryRun, true);
  assert.throws(() => parseCliArgs(['--env-file', '/tmp/old.env']), /Unknown CLI argument/);

  // 7c. Mock ephemeral 127.0.0.1:0 Jenkins HTTP server tests (create, idempotent update, dry-run, redirect error, wrong class, plugin check)
  const state = {
    jobs: new Map(),
    posts: [],
    pluginQueries: 0,
    awsCredentialsPlugin: { shortName: 'aws-credentials', active: true, enabled: true, version: '240.v0' },
    forceRedirect: false,
    sampleXml: '<flow-definition><credentialsId>sample-git-cred-id</credentialsId></flow-definition>',
  };

  const server = http.createServer((req, res) => {
    if (state.forceRedirect) {
      res.writeHead(302, { Location: 'http://127.0.0.1:9999/steal' });
      res.end();
      return;
    }

    const expectedAuth = `Basic ${Buffer.from(`orca:${CANARIES[3]}`).toString('base64')}`;
    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401);
      res.end('Unauthorized');
      return;
    }

    const url = new URL(req.url, 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/pluginManager/api/json' && url.searchParams.get('depth') === '1') {
      state.pluginQueries += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const plugins = state.awsCredentialsPlugin ? [state.awsCredentialsPlugin] : [];
      res.end(JSON.stringify({ plugins }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/crumbIssuer/api/json') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': 'JSESSIONID=mock-session-1; Path=/; HttpOnly',
      });
      res.end(JSON.stringify({ crumbRequestField: 'Jenkins-Crumb', crumb: 'mock-crumb-value' }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/job/sample/config.xml') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(state.sampleXml);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/credentials/store/system/domain/_/api/json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ credentials: [{ id: 'github-pat-cka', typeName: 'Secret text' }] }));
      return;
    }

    const jobApiMatch = url.pathname.match(/^\/job\/([^/]+)\/api\/json$/);
    if (req.method === 'GET' && jobApiMatch) {
      const name = decodeURIComponent(jobApiMatch[1]);
      if (!state.jobs.has(name)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const entry = state.jobs.get(name);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ name, _class: entry._class }));
      return;
    }

    if (req.method === 'POST' && (url.pathname === '/createItem' || /^\/job\/[^/]+\/config\.xml$/.test(url.pathname))) {
      if (req.headers['jenkins-crumb'] !== 'mock-crumb-value') {
        res.writeHead(403);
        res.end('Missing crumb');
        return;
      }
      if (!String(req.headers.cookie || '').includes('JSESSIONID=mock-session-1')) {
        res.writeHead(403);
        res.end('Missing session cookie');
        return;
      }
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        state.posts.push({ path: `${url.pathname}${url.search}`, body });
        const name =
          url.pathname === '/createItem'
            ? url.searchParams.get('name')
            : decodeURIComponent(url.pathname.split('/')[2]);
        state.jobs.set(name, { _class: 'org.jenkinsci.plugins.workflow.job.WorkflowJob', xml: body });
        res.writeHead(200);
        res.end('OK');
      });
      return;
    }

    res.writeHead(404);
    res.end('Unhandled');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Dry-run before creation: zero POSTs
    const dryRes = await provisionJenkinsSsmRefreshJob({
      jenkinsBaseUrl: baseUrl,
      username: 'orca',
      token: CANARIES[3],
      dryRun: true,
    });
    assert.equal(dryRes.action, 'dry-run-create');
    assert.equal(dryRes.gitCredentialsId, 'sample-git-cred-id');
    assert.equal(state.posts.length, 0, '--dry-run must not issue any POST request');

    // First real run: verifies aws-credentials plugin & creates job via POST /createItem?name=prod-ssm-refresh
    const createRes = await provisionJenkinsSsmRefreshJob({
      jenkinsBaseUrl: baseUrl,
      username: 'orca',
      token: CANARIES[3],
    });
    assert.equal(createRes.action, 'created');
    assert.equal(state.pluginQueries, 1, 'Live provisioning must query /pluginManager/api/json?depth=1');
    assert.equal(createRes.pluginCheck.checked, true);
    assert.equal(state.posts.length, 1);
    assert.equal(state.posts[0].path, '/createItem?name=prod-ssm-refresh');
    assert.ok(state.posts[0].body.includes('<credentialsId>sample-git-cred-id</credentialsId>'));
    assert.ok(state.posts[0].body.includes('<scriptPath>ci/Jenkinsfile.ssm-refresh</scriptPath>'));
    assert.deepEqual(createRes.credentialsCheck.missing, ['aws-prod-ssm-refresh', 'prod-ec2-instance-id']);

    // SRE P2-2: Missing or inactive aws-credentials plugin must fail closed without POSTing
    state.awsCredentialsPlugin = { shortName: 'aws-credentials', active: false, enabled: false, version: '240.v0' };
    await assert.rejects(
      () =>
        provisionJenkinsSsmRefreshJob({
          jenkinsBaseUrl: baseUrl,
          username: 'orca',
          token: CANARIES[3],
        }),
      /aws-credentials.*not installed and active/,
    );
    assert.equal(state.posts.length, 1, 'Inactive aws-credentials plugin must not issue POST');
    state.awsCredentialsPlugin = null;
    await assert.rejects(
      () =>
        provisionJenkinsSsmRefreshJob({
          jenkinsBaseUrl: baseUrl,
          username: 'orca',
          token: CANARIES[3],
        }),
      /aws-credentials.*not installed and active/,
    );
    assert.equal(state.posts.length, 1, 'Missing aws-credentials plugin must not issue POST');
    state.awsCredentialsPlugin = { shortName: 'aws-credentials', active: true, enabled: true, version: '240.v0' };

    // QA P1-2: Refusing 'sample' even via provisionJenkinsSsmRefreshJob
    await assert.rejects(
      () =>
        provisionJenkinsSsmRefreshJob({
          jenkinsBaseUrl: baseUrl,
          username: 'orca',
          token: CANARIES[3],
          jobName: 'sample',
        }),
      /Refusing to target Jenkins job 'sample'/,
    );
    assert.equal(state.posts.length, 1);

    // Second real run: idempotently updates via POST /job/prod-ssm-refresh/config.xml
    const updateRes = await provisionJenkinsSsmRefreshJob({
      jenkinsBaseUrl: baseUrl,
      username: 'orca',
      token: CANARIES[3],
      branch: 'main',
    });
    assert.equal(updateRes.action, 'updated');
    assert.equal(state.posts.length, 2);
    assert.equal(state.posts[1].path, '/job/prod-ssm-refresh/config.xml');
    assert.ok(state.posts[1].body.includes('<name>*/main</name>'));

    // Wrong job class must fail closed without POSTing
    state.jobs.set('wrong-type-job', { _class: 'hudson.model.FreeStyleProject', xml: '' });
    await assert.rejects(
      () =>
        provisionJenkinsSsmRefreshJob({
          jenkinsBaseUrl: baseUrl,
          username: 'orca',
          token: CANARIES[3],
          jobName: 'wrong-type-job',
        }),
      /Refusing to overwrite job/,
    );
    assert.equal(state.posts.length, 2, 'Wrong job class must not issue POST');

    // Redirect (302) must fail closed via redirect: 'error'
    state.forceRedirect = true;
    await assert.rejects(
      () =>
        provisionJenkinsSsmRefreshJob({
          jenkinsBaseUrl: baseUrl,
          username: 'orca',
          token: CANARIES[3],
        }),
      /redirect|fetch failed/i,
    );
    state.forceRedirect = false;

    // CLI invocation against mock server with --dotenv-file and JENKINS_JOB_NAME=sample (must ignore JENKINS_JOB_NAME!)
    const dotenvDir = makeTempDir('cka-dotenv-');
    const customDotenv = path.join(dotenvDir, 'custom.env');
    fs.writeFileSync(
      customDotenv,
      `JENKINS_JOB_NAME=sample\nJENKINS_USERNAME=orca\nJENKINS_TOKEN=${CANARIES[3]}\n`,
      { mode: 0o600 },
    );
    try {
      const cliRes = await new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [SETUP_SCRIPT, '--', '--dotenv-file', customDotenv, '--jenkins-url', baseUrl, '--dry-run'],
          {
            env: {
              ...process.env,
              JENKINS_JOB_NAME: 'sample',
              JENKINS_SSM_REFRESH_JOB_NAME: '',
            },
          },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString('utf8');
        });
        child.on('error', reject);
        child.on('close', (status) => resolve({ status, stdout, stderr }));
      });
      assert.equal(cliRes.status, 0, `CLI dry-run with --dotenv-file failed: ${cliRes.stderr}`);
      assert.match(cliRes.stdout, /Jenkins job 'prod-ssm-refresh' dry-run-update/);
      assertNoCanaryLeak(`${cliRes.stdout}\n${cliRes.stderr}`);

      // CLI with JENKINS_SSM_REFRESH_JOB_NAME=sample must fail closed (exit 1)
      const sampleDenyRes = spawnSync(
        process.execPath,
        [SETUP_SCRIPT, '--print-xml'],
        {
          encoding: 'utf8',
          env: { ...process.env, JENKINS_SSM_REFRESH_JOB_NAME: 'sample' },
        },
      );
      assert.notEqual(sampleDenyRes.status, 0, 'JENKINS_SSM_REFRESH_JOB_NAME=sample must fail closed');
      assert.match(sampleDenyRes.stderr, /Refusing to target Jenkins job 'sample'/);
    } finally {
      fs.rmSync(dotenvDir, { recursive: true, force: true });
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// ===========================================================================
// 8. QA P1-1: notifyTelegramBridge Mock-Wire Support for prod-ssm-refresh
// ===========================================================================
{
  const hookToken = ['tg', 'ssm', 'hook', 'token', '7'.repeat(28)].join('-');
  const received = [];
  const mockFetch = async (url, init) => {
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, `Bearer ${hookToken}`);
    const body = JSON.parse(init.body);
    received.push({ url, body });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, event: body.event, messageId: 500 + received.length }),
    };
  };

  const baseEnv = {
    JOB_NAME: 'prod-ssm-refresh',
    BUILD_NUMBER: '7',
    BUILD_URL: 'http://localhost:8080/job/prod-ssm-refresh/7/',
    FLOW_MODE: 'ssm-refresh',
    REFRESH_TARGET: 'cka-simulator',
    REFRESH_REASON: 'Rotate OAuth secret',
    AWS_REGION: 'ap-southeast-2',
    SSM_PATH: '/cka-simulator/production',
    TELEGRAM_APPROVAL_SLA_MINUTES: '8',
    TELEGRAM_BRIDGE_URL: 'http://127.0.0.1:15176/v1/telegram-event',
    TELEGRAM_BRIDGE_HOOK_TOKEN: hookToken,
  };

  const startRes = await notifyTelegramBridge({ ...baseEnv, TELEGRAM_EVENT: 'build_started' }, { fetchImpl: mockFetch });
  assert.equal(startRes.ok, true);
  assert.equal(startRes.skipped, undefined);

  const reqRes = await notifyTelegramBridge({ ...baseEnv, TELEGRAM_EVENT: 'approval_requested' }, { fetchImpl: mockFetch });
  assert.equal(reqRes.ok, true);

  const verdictRes = await notifyTelegramBridge(
    { ...baseEnv, TELEGRAM_EVENT: 'build_verdict', BUILD_RESULT: 'SUCCESS', DECIDED_BY: 'admin' },
    { fetchImpl: mockFetch },
  );
  assert.equal(verdictRes.ok, true);

  assert.equal(received.length, 3);
  for (const call of received) {
    assert.equal(call.body.job, 'prod-ssm-refresh');
    assert.equal(call.body.flowMode, 'ssm-refresh');
    assert.equal(call.body.refreshTarget, 'cka-simulator');
    assert.equal(call.body.refreshReason, 'Rotate OAuth secret');
    assert.equal(call.body.awsRegion, 'ap-southeast-2');
    assert.equal(call.body.ssmPath, '/cka-simulator/production');
    assert.equal(call.body.headSha, '');
    assert.equal(call.body.prNumber, null);
  }
  assert.equal(received[1].body.slaMinutes, 8);
  assert.equal(received[2].body.result, 'SUCCESS');
}

// ===========================================================================
// 9. Track 4C / SSMSSH-01..05: SSM_TRANSPORT, Key/KnownHosts Validation,
//    Hardened AWS-StartSSHSession, Pre-Execution-Only Auto Fallback & Redaction
// ===========================================================================
{
  const workDir = makeTempDir('cka-ssm-ssh-tests-');
  try {
    // 9a. Key & known_hosts fail-closed edge cases (SSMSSH-02, SSMSSH-03)
    const { keyPath, knownHostsPath } = createMockSshFixtures(workDir);

    const permKey = path.join(workDir, 'perm-0644.pem');
    fs.writeFileSync(permKey, 'MOCK-KEY\n', { mode: 0o644 });
    fs.chmodSync(permKey, 0o644);
    const permRes = runRefresh(
      { SSM_TRANSPORT: 'ssh-session', SSM_SSH_KEY_FILE: permKey, SSM_SSH_KNOWN_HOSTS_FILE: knownHostsPath },
      ['--dry-run'],
    );
    assert.equal(permRes.status, 2, 'Overly permissive 0644 SSH key must fail closed with exit 2');
    assert.match(permRes.stderr, /overly permissive mode/);

    const groupKey = path.join(workDir, 'perm-0640.pem');
    fs.writeFileSync(groupKey, 'MOCK-KEY\n', { mode: 0o640 });
    fs.chmodSync(groupKey, 0o640);
    const groupRes = runRefresh(
      { SSM_TRANSPORT: 'ssh-session', SSM_SSH_KEY_FILE: groupKey, SSM_SSH_KNOWN_HOSTS_FILE: knownHostsPath },
      ['--dry-run'],
    );
    assert.equal(groupRes.status, 2, 'Group-readable 0640 SSH key must fail closed with exit 2');

    const symlinkKey = path.join(workDir, 'symlink-key.pem');
    fs.symlinkSync(keyPath, symlinkKey);
    const symKeyRes = runRefresh(
      { SSM_TRANSPORT: 'ssh-session', SSM_SSH_KEY_FILE: symlinkKey, SSM_SSH_KNOWN_HOSTS_FILE: knownHostsPath },
      ['--dry-run'],
    );
    assert.equal(symKeyRes.status, 2, 'Symlink SSH key must fail closed with exit 2');
    assert.match(symKeyRes.stderr, /must not be a symlink/);

    const emptyKey = path.join(workDir, 'empty.pem');
    fs.writeFileSync(emptyKey, '', { mode: 0o600 });
    const emptyKeyRes = runRefresh(
      { SSM_TRANSPORT: 'ssh-session', SSM_SSH_KEY_FILE: emptyKey, SSM_SSH_KNOWN_HOSTS_FILE: knownHostsPath },
      ['--dry-run'],
    );
    assert.equal(emptyKeyRes.status, 2, 'Empty SSH key must fail closed with exit 2');

    const devNullKhRes = runRefresh(
      { SSM_TRANSPORT: 'ssh-session', SSM_SSH_KEY_FILE: keyPath, SSM_SSH_KNOWN_HOSTS_FILE: '/dev/null' },
      ['--dry-run'],
    );
    assert.equal(devNullKhRes.status, 2, 'UserKnownHostsFile=/dev/null must fail closed with exit 2');
    assert.match(devNullKhRes.stderr, /\/dev\/null/);

    const symlinkKh = path.join(workDir, 'symlink-kh');
    fs.symlinkSync(knownHostsPath, symlinkKh);
    const symKhRes = runRefresh(
      { SSM_TRANSPORT: 'ssh-session', SSM_SSH_KEY_FILE: keyPath, SSM_SSH_KNOWN_HOSTS_FILE: symlinkKh },
      ['--dry-run'],
    );
    assert.equal(symKhRes.status, 2, 'Symlink known_hosts must fail closed with exit 2');

    const commentOnlyKh = path.join(workDir, 'comment-only-kh');
    fs.writeFileSync(commentOnlyKh, '# only a comment\n\n', { mode: 0o600 });
    const commentKhRes = runRefresh(
      { SSM_TRANSPORT: 'ssh-session', SSM_SSH_KEY_FILE: keyPath, SSM_SSH_KNOWN_HOSTS_FILE: commentOnlyKh },
      ['--dry-run'],
    );
    assert.equal(commentKhRes.status, 2, 'Comment-only known_hosts must fail closed with exit 2');

    // Valid 0400 key + pinned ED25519 known_hosts passes dry-run
    const roKey = path.join(workDir, 'ro-0400.pem');
    fs.writeFileSync(roKey, 'MOCK-RO-KEY\n', { mode: 0o400 });
    fs.chmodSync(roKey, 0o400);
    const dryOkRes = runRefresh(
      { SSM_TRANSPORT: 'ssh-session', SSM_SSH_KEY_FILE: roKey, SSM_SSH_KNOWN_HOSTS_FILE: knownHostsPath },
      ['--dry-run'],
    );
    assert.equal(dryOkRes.status, 0, `Valid 0400 ssh-session dry-run failed: ${dryOkRes.stderr}`);
    assert.match(dryOkRes.stdout, /Transport\s+:\s+ssh-session/);

    // 9b. Missing session-manager-plugin fail-fast (SRE Guardrail 1)
    const missingPluginDir = makeTempDir('cka-no-plugin-');
    try {
      const { awsPath, logPath: awsLog } = installMockAwsCli(missingPluginDir, { accountId: TEST_ACCOUNT_ID });
      const { sshPath, logPath: sshLog } = installMockSshTooling(missingPluginDir, { installPlugin: false });
      const noPluginRes = runRefresh({
        SSM_TRANSPORT: 'ssh-session',
        AWS_CLI_BIN: awsPath,
        SSH_CLI_BIN: sshPath,
        SESSION_MANAGER_PLUGIN_BIN: 'nonexistent-session-manager-plugin-binary',
        SSM_SSH_KEY_FILE: keyPath,
        SSM_SSH_KNOWN_HOSTS_FILE: knownHostsPath,
        EXPECTED_AWS_ACCOUNT_ID: TEST_ACCOUNT_ID,
      });
      assert.equal(noPluginRes.status, 1, 'Missing session-manager-plugin must fail fast with exit 1');
      assert.match(noPluginRes.stderr, /session-manager-plugin/);
      assert.equal(readAwsCalls(awsLog).length, 0, 'Must fail fast BEFORE calling STS/AWS');
      assert.equal(readSshCalls(sshLog).length, 0, 'Must fail fast BEFORE calling ssh');
    } finally {
      fs.rmSync(missingPluginDir, { recursive: true, force: true });
    }

    // 9c. Direct ssh-session execution: strict SSH flags, stdin script, redaction & temp key cleanup
    const directDir = makeTempDir('cka-direct-ssh-');
    try {
      const { awsPath, logPath: awsLog } = installMockAwsCli(directDir, { accountId: TEST_ACCOUNT_ID });
      const fakePemHeader = ['-----', 'BEGIN OPENSSH', ' PRIVATE KEY', '-----'].join('');
      const { sshPath, pluginPath, logPath: sshLog } = installMockSshTooling(directDir, {
        stdout: [
          '[Phase A] Pre-validation and atomic tmpfs render succeeded.',
          `GOOGLE_CLIENT_SECRET=${CANARIES[0]}`,
          `NEON_DATABASE_URL_PRODUCTION=${CANARIES[2]}`,
          `bare scrypt ${CANARIES[1]}`,
          `Authorization: Bearer ${CANARIES[7]}`,
          fakePemHeader,
          '[Phase C] All post-restart tmpfs and health verifications passed.',
        ].join('\n') + '\n',
      });

      const uniqueReason = 'Direct ssh-session audit note 99';
      const directRes = runRefresh({
        SSM_TRANSPORT: 'ssh-session',
        AWS_CLI_BIN: awsPath,
        SSH_CLI_BIN: sshPath,
        SESSION_MANAGER_PLUGIN_BIN: pluginPath,
        SSM_SSH_KEY_FILE: keyPath,
        SSM_SSH_KNOWN_HOSTS_FILE: knownHostsPath,
        EXPECTED_AWS_ACCOUNT_ID: TEST_ACCOUNT_ID,
        REFRESH_REASON: uniqueReason,
      });
      assert.equal(directRes.status, 0, `Direct ssh-session failed: ${directRes.stderr}`);
      assert.match(directRes.stdout, /AWS SSM refresh succeeded via ssh-session/);
      assert.match(directRes.stdout, /\[REDACTED_SENSITIVE_LINE\]/);
      assert.ok(!directRes.stdout.includes('BEGIN OPENSSH PRIVATE KEY'), 'Private key markers must be redacted');
      assertNoCanaryLeak(`${directRes.stdout}\n${directRes.stderr}`);

      const awsCalls = readAwsCalls(awsLog);
      assert.equal(awsCalls.length, 1, 'Direct ssh-session must only call sts get-caller-identity, never send-command');
      assert.equal(awsCalls[0][0], 'sts');

      const sshCalls = readSshCalls(sshLog);
      assert.equal(sshCalls.length, 1, 'Expected exactly 1 ssh invocation');
      const call = sshCalls[0];
      assertHardenedSshArgv(call.argv, awsPath, 'ap-southeast-2', 'ubuntu', TEST_INSTANCE_ID);
      assert.ok(!call.argv.join(' ').includes(uniqueReason), 'REFRESH_REASON must never appear in SSH argv');
      assert.equal(call.keyMode, '600', 'Staged temp key must have mode 0600');
      assert.notEqual(call.keyFile, keyPath, 'Must stage isolated temp key copy');
      assert.equal(call.keyExistsDuringRun, true);
      assert.equal(call.knownHostsExistsDuringRun, true);
      assert.equal(fs.existsSync(call.keyFile), false, 'Staged temp key must be shredded/unlinked on EXIT');
      assert.equal(fs.existsSync(call.knownHostsFile), false, 'Staged temp known_hosts must be shredded/unlinked on EXIT');

      // Verify full 3-phase script delivered via stdin
      assert.ok(call.stdin.startsWith('#!/usr/bin/env bash\nset +x\nset -euo pipefail\numask 077\n'));
      assert.ok(call.stdin.includes('/usr/local/sbin/render-ssm-env.sh'));
      assert.ok(call.stdin.includes('systemctl restart --job-mode=ignore-dependencies cka-simulator.service'));
      assert.ok(call.stdin.includes('cka-imds-isolation.service'));
      assert.ok(call.stdin.includes('trap cleanup_prev_backups EXIT INT TERM'));
      assert.ok(!call.stdin.includes(uniqueReason), 'REFRESH_REASON must never be interpolated into remote stdin script');
    } finally {
      fs.rmSync(directDir, { recursive: true, force: true });
    }

    // 9d. ssh-session failure redaction + temp file cleanup + timeout enforcement
    const failSshDir = makeTempDir('cka-fail-ssh-');
    try {
      const { awsPath } = installMockAwsCli(failSshDir, {});
      const { sshPath, pluginPath, logPath: sshLog } = installMockSshTooling(failSshDir, {
        exitCode: 1,
        stdout: `SECRET_TOKEN=${CANARIES[0]}\n`,
        stderr: `ERROR: failed DSN=${CANARIES[2]} grafana=${CANARIES[4]} oauth=${CANARIES[6]}\n`,
      });
      const failSshRes = runRefresh({
        SSM_TRANSPORT: 'ssh-session',
        AWS_CLI_BIN: awsPath,
        SSH_CLI_BIN: sshPath,
        SESSION_MANAGER_PLUGIN_BIN: pluginPath,
        SSM_SSH_KEY_FILE: keyPath,
        SSM_SSH_KNOWN_HOSTS_FILE: knownHostsPath,
      });
      assert.equal(failSshRes.status, 1);
      assert.match(failSshRes.stderr, /AWS SSM refresh failed via ssh-session/);
      assert.match(failSshRes.stderr, /\[REDACTED_SENSITIVE_LINE\]/);
      assertNoCanaryLeak(`${failSshRes.stdout}\n${failSshRes.stderr}`);
      const failCall = readSshCalls(sshLog)[0];
      assert.equal(fs.existsSync(failCall.keyFile), false, 'Staged temp key must be cleaned up on SSH failure');
      assert.equal(fs.existsSync(failCall.knownHostsFile), false, 'Staged temp known_hosts must be cleaned up on SSH failure');
    } finally {
      fs.rmSync(failSshDir, { recursive: true, force: true });
    }

    const timeoutSshDir = makeTempDir('cka-timeout-ssh-');
    try {
      const { awsPath } = installMockAwsCli(timeoutSshDir, {});
      const { sshPath, pluginPath, logPath: sshLog } = installMockSshTooling(timeoutSshDir, {
        sleepSeconds: 5,
      });
      const toRes = runRefresh({
        SSM_TRANSPORT: 'ssh-session',
        AWS_CLI_BIN: awsPath,
        SSH_CLI_BIN: sshPath,
        SESSION_MANAGER_PLUGIN_BIN: pluginPath,
        SSM_SSH_KEY_FILE: keyPath,
        SSM_SSH_KNOWN_HOSTS_FILE: knownHostsPath,
        SSM_COMMAND_TIMEOUT_SECONDS: '1',
      });
      assert.equal(toRes.status, 1, 'Timed-out ssh-session must fail closed');
      assert.match(toRes.stderr, /ssh-session timed out after 1s/);
      const toCall = readSshCalls(sshLog)[0];
      assert.equal(fs.existsSync(toCall.keyFile), false, 'Staged temp key must be cleaned up on timeout');
    } finally {
      fs.rmSync(timeoutSshDir, { recursive: true, force: true });
    }

    // 9e. Reconciled SSMSSH-05 + SRE Auto-Fallback Boundary:
    //     Case (a): synchronous SendCommand AccessDeniedException -> falls back & succeeds
    const autoApiDir = makeTempDir('cka-auto-api-');
    try {
      const { awsPath, logPath: awsLog } = installMockAwsCli(autoApiDir, {
        sendFail: `An error occurred (AccessDeniedException) when calling the SendCommand operation: secret=${CANARIES[0]}`,
      });
      const { sshPath, pluginPath, logPath: sshLog } = installMockSshTooling(autoApiDir, {
        stdout: 'OK fallback after API AccessDeniedException\n',
      });
      const res = runRefresh({
        SSM_TRANSPORT: 'auto',
        AWS_CLI_BIN: awsPath,
        SSH_CLI_BIN: sshPath,
        SESSION_MANAGER_PLUGIN_BIN: pluginPath,
        SSM_SSH_KEY_FILE: keyPath,
        SSM_SSH_KNOWN_HOSTS_FILE: knownHostsPath,
      });
      assert.equal(res.status, 0, `Auto fallback on API AccessDeniedException failed: ${res.stderr}`);
      assert.match(res.stderr, /falling back to ssh-session/);
      assert.match(res.stdout, /AWS SSM refresh succeeded via ssh-session/);
      assertNoCanaryLeak(`${res.stdout}\n${res.stderr}`);
      assert.equal(readAwsCalls(awsLog).length, 1);
      assert.equal(readSshCalls(sshLog).length, 1);
    } finally {
      fs.rmSync(autoApiDir, { recursive: true, force: true });
    }

    //     Case (b): get-command-invocation Status=Failed + StatusDetails=AccessDenied + ResponseCode=-1 + empty/absent ExecutionStartDateTime -> falls back!
    for (const execStartVariant of [undefined, '']) {
      const autoPollDir = makeTempDir('cka-auto-poll-');
      try {
        const pollItem = {
          Status: 'Failed',
          StatusDetails: 'AccessDenied',
          ResponseCode: -1,
          StandardOutputContent: '',
          StandardErrorContent: '',
        };
        if (execStartVariant !== undefined) {
          pollItem.ExecutionStartDateTime = execStartVariant;
        }
        const { awsPath } = installMockAwsCli(autoPollDir, { polls: [pollItem] });
        const { sshPath, pluginPath, logPath: sshLog } = installMockSshTooling(autoPollDir, {
          stdout: 'OK fallback after invocation AccessDenied\n',
        });
        const res = runRefresh({
          SSM_TRANSPORT: 'auto',
          AWS_CLI_BIN: awsPath,
          SSH_CLI_BIN: sshPath,
          SESSION_MANAGER_PLUGIN_BIN: pluginPath,
          SSM_SSH_KEY_FILE: keyPath,
          SSM_SSH_KNOWN_HOSTS_FILE: knownHostsPath,
        });
        assert.equal(res.status, 0, `Auto fallback on pre-exec AccessDenied (execStart=${JSON.stringify(execStartVariant)}) failed: ${res.stderr}`);
        assert.match(res.stderr, /falling back to ssh-session/);
        assert.equal(readSshCalls(sshLog).length, 1);
      } finally {
        fs.rmSync(autoPollDir, { recursive: true, force: true });
      }
    }

    //     Negative boundary cases: MUST NEVER fall back to ssh-session!
    const nonFallbackCases = [
      {
        name: 'ExecutionStartDateTime present (execution may have started)',
        transport: 'auto',
        awsConfig: {
          polls: [{
            Status: 'Failed',
            StatusDetails: 'AccessDenied',
            ResponseCode: -1,
            ExecutionStartDateTime: '2026-12-19T12:30:00Z',
          }],
        },
      },
      {
        name: 'ResponseCode != -1 (script ran and returned exit 1)',
        transport: 'auto',
        awsConfig: {
          polls: [{
            Status: 'Failed',
            StatusDetails: 'AccessDenied',
            ResponseCode: 1,
            ExecutionStartDateTime: '',
          }],
        },
      },
      {
        name: 'Non-AccessDenied StatusDetails=Failed',
        transport: 'auto',
        awsConfig: {
          polls: [{
            Status: 'Failed',
            StatusDetails: 'Failed',
            ResponseCode: -1,
            ExecutionStartDateTime: '',
          }],
        },
      },
      {
        name: 'TimedOut status (never retry)',
        transport: 'auto',
        awsConfig: {
          polls: [{
            Status: 'TimedOut',
            StatusDetails: 'DeliveryTimedOut',
            ResponseCode: -1,
            ExecutionStartDateTime: '',
          }],
        },
      },
      {
        name: 'SendCommand non-AccessDenied API error (ThrottlingException)',
        transport: 'auto',
        awsConfig: {
          sendFail: 'An error occurred (ThrottlingException) when calling SendCommand',
        },
      },
      {
        name: 'Explicit SSM_TRANSPORT=send-command with pre-exec AccessDenied',
        transport: 'send-command',
        awsConfig: {
          polls: [{
            Status: 'Failed',
            StatusDetails: 'AccessDenied',
            ResponseCode: -1,
            ExecutionStartDateTime: '',
          }],
        },
      },
      {
        name: 'Explicit SSM_TRANSPORT=send-command with API AccessDeniedException',
        transport: 'send-command',
        awsConfig: {
          sendFail: 'An error occurred (AccessDeniedException) when calling SendCommand',
        },
      },
    ];

    for (const tc of nonFallbackCases) {
      const nfDir = makeTempDir('cka-nofallback-');
      try {
        const { awsPath } = installMockAwsCli(nfDir, tc.awsConfig);
        const { sshPath, pluginPath, logPath: sshLog } = installMockSshTooling(nfDir, {});
        const res = runRefresh({
          SSM_TRANSPORT: tc.transport,
          AWS_CLI_BIN: awsPath,
          SSH_CLI_BIN: sshPath,
          SESSION_MANAGER_PLUGIN_BIN: pluginPath,
          SSM_SSH_KEY_FILE: keyPath,
          SSM_SSH_KNOWN_HOSTS_FILE: knownHostsPath,
        });
        assert.equal(res.status, 1, `Expected exit 1 for non-fallback case '${tc.name}', got ${res.status}`);
        assert.equal(
          readSshCalls(sshLog).length,
          0,
          `MUST NOT fall back to ssh-session for '${tc.name}'`,
        );
      } finally {
        fs.rmSync(nfDir, { recursive: true, force: true });
      }
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

// ===========================================================================
// 10. ci/deploy-ssm.sh: Transport Allowlist, Pre-Exec Fallback, Attestation,
//     & Mandatory Production VITE_API_BASE_URL / VITE_WS_BASE_URL Bundle Guard
// ===========================================================================
{
  const deployDir = makeTempDir('cka-deploy-ssm-tests-');
  try {
    const commitSha = 'a'.repeat(40);
    const artifactDigest = `sha256:${'b'.repeat(64)}`;
    const provPath = path.join(deployDir, 'provenance.json');
    fs.writeFileSync(provPath, JSON.stringify({ artifactDigest, commitSha }), 'utf8');

    function makeDistFixture(name, jsContent) {
      const d = path.join(deployDir, name);
      fs.mkdirSync(path.join(d, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(d, 'assets', 'index-test123.js'), jsContent, 'utf8');
      return d;
    }

    const hardcodedProdConstants =
      'const PRODUCTION_ORIGIN="https://cka-simulator.just-abay.com",PRODUCTION_WS_ORIGIN="wss://cka-simulator.just-abay.com";';

    const webDistGood = makeDistFixture(
      'web-dist-good',
      `${hardcodedProdConstants}const cfg={VITE_API_BASE_URL:"https://cka-simulator.just-abay.com",VITE_WS_BASE_URL:"wss://cka-simulator.just-abay.com"};`,
    );
    const webDistSingleQuoteSlash = makeDistFixture(
      'web-dist-single-slash',
      `const cfg={VITE_API_BASE_URL:'https://cka-simulator.just-abay.com/',VITE_WS_BASE_URL:'wss://cka-simulator.just-abay.com/'};`,
    );
    const webDistBacktick = makeDistFixture(
      'web-dist-backtick',
      'const cfg={VITE_API_BASE_URL:`https://cka-simulator.just-abay.com`,VITE_WS_BASE_URL:`wss://cka-simulator.just-abay.com`};',
    );
    const webDistVoid0 = makeDistFixture(
      'web-dist-void0',
      `${hardcodedProdConstants}const cfg={VITE_API_BASE_URL:void 0,VITE_WS_BASE_URL:void 0};`,
    );
    const webDistNull = makeDistFixture(
      'web-dist-null',
      `${hardcodedProdConstants}const cfg={VITE_API_BASE_URL:null,VITE_WS_BASE_URL:null};`,
    );
    const webDistInsecure = makeDistFixture(
      'web-dist-insecure',
      `${hardcodedProdConstants}const cfg={VITE_API_BASE_URL:"http://cka-simulator.just-abay.com",VITE_WS_BASE_URL:"ws://cka-simulator.just-abay.com"};`,
    );
    const webDistLoopback = makeDistFixture(
      'web-dist-loopback',
      `${hardcodedProdConstants}const cfg={VITE_API_BASE_URL:"https://localhost:5174",VITE_WS_BASE_URL:"wss://127.0.0.1:5174"};`,
    );
    const webDistLoopbackIpv6 = makeDistFixture(
      'web-dist-loopback-v6',
      `${hardcodedProdConstants}const cfg={VITE_API_BASE_URL:"https://0.0.0.0:5174",VITE_WS_BASE_URL:"wss://[::1]:5174"};`,
    );
    const webDistWrongOrigin = makeDistFixture(
      'web-dist-wrong-origin',
      `${hardcodedProdConstants}const cfg={VITE_API_BASE_URL:"https://wrong.example.com",VITE_WS_BASE_URL:"wss://wrong.example.com"};`,
    );
    const webDistSuffixSpoof = makeDistFixture(
      'web-dist-suffix-spoof',
      `${hardcodedProdConstants}const cfg={VITE_API_BASE_URL:"https://cka-simulator.just-abay.com.evil.com",VITE_WS_BASE_URL:"wss://cka-simulator.just-abay.com.evil.com"};`,
    );
    const webDistMissingOrigins = makeDistFixture(
      'web-dist-missing',
      `${hardcodedProdConstants}console.log("no VITE_API_BASE_URL or VITE_WS_BASE_URL property binding");`,
    );

    const { keyPath, knownHostsPath } = createMockSshFixtures(deployDir);
    const { awsPath } = installMockAwsCli(deployDir, {
      polls: [{
        Status: 'Failed',
        StatusDetails: 'AccessDenied',
        ResponseCode: -1,
        ExecutionStartDateTime: '',
      }],
    });
    const { sshPath, pluginPath, logPath: sshLog } = installMockSshTooling(deployDir, {
      stdout: `Deployed release ok\nSECRET_LEAK=${CANARIES[0]}\n`,
    });

    const baseDeployEnv = {
      ...process.env,
      ALLOWED_SSM_DOCUMENT: 'cka-simulator-production-deploy',
      ALLOWED_SSM_TARGETS: TEST_INSTANCE_ID,
      ALLOWED_AWS_ACCOUNT_ID: TEST_ACCOUNT_ID,
      ALLOWED_AWS_REGION: 'ap-southeast-2',
      ARTIFACT_PROVENANCE_FILE: provPath,
      SSM_DOCUMENT_NAME: 'cka-simulator-production-deploy',
      SSM_INSTANCE_IDS: TEST_INSTANCE_ID,
      AWS_ACCOUNT_ID: TEST_ACCOUNT_ID,
      AWS_REGION: 'ap-southeast-2',
      SSM_COMMANDS: `cka-simulator-deploy --artifact-digest ${artifactDigest}`,
      GIT_COMMIT: commitSha,
      APPROVED_ARTIFACT_DIGEST: artifactDigest,
      DEPLOY_ENV: 'production',
      VITE_API_BASE_URL: 'https://cka-simulator.just-abay.com',
      VITE_WS_BASE_URL: 'wss://cka-simulator.just-abay.com',
      WEB_DIST_DIR: webDistGood,
      DEPLOY_ATTESTATION_FILE: path.join(deployDir, 'attestation.json'),
      SSM_POLL_SECONDS: '1',
      SSM_POLL_TIMEOUT_SECONDS: '10',
      AWS_CLI_BIN: awsPath,
      SSH_CLI_BIN: sshPath,
      SESSION_MANAGER_PLUGIN_BIN: pluginPath,
      SSM_SSH_KEY_FILE: keyPath,
      SSM_SSH_KNOWN_HOSTS_FILE: knownHostsPath,
    };

    // 10a. Invalid SSM_TRANSPORT -> exit 2
    const badTransportRes = spawnSync('bash', [DEPLOY_SCRIPT], {
      encoding: 'utf8',
      env: { ...baseDeployEnv, SSM_TRANSPORT: 'invalid-mode' },
    });
    assert.equal(badTransportRes.status, 2, 'deploy-ssm.sh must reject unknown SSM_TRANSPORT with exit 2');

    // 10b. SRE P1: Bound property regression fixtures (all contain hardcoded PRODUCTION_ORIGIN/PRODUCTION_WS_ORIGIN!)
    for (const badFixture of [
      { name: 'void 0 with PRODUCTION_ORIGIN', dir: webDistVoid0, errRe: /VITE_API_BASE_URL/ },
      { name: 'null with PRODUCTION_ORIGIN', dir: webDistNull, errRe: /VITE_API_BASE_URL/ },
      { name: 'http:// and ws:// with PRODUCTION_ORIGIN', dir: webDistInsecure, errRe: /VITE_API_BASE_URL/ },
      { name: 'localhost / 127.0.0.1 with PRODUCTION_ORIGIN', dir: webDistLoopback, errRe: /VITE_API_BASE_URL/ },
      { name: '0.0.0.0 / [::1] with PRODUCTION_ORIGIN', dir: webDistLoopbackIpv6, errRe: /VITE_API_BASE_URL/ },
      { name: 'wrong origin binding with PRODUCTION_ORIGIN', dir: webDistWrongOrigin, errRe: /does not bind both configured/ },
      { name: 'suffix-spoofed origin binding with PRODUCTION_ORIGIN', dir: webDistSuffixSpoof, errRe: /does not bind both configured/ },
      { name: 'missing property binding with PRODUCTION_ORIGIN', dir: webDistMissingOrigins, errRe: /does not bind both configured/ },
    ]) {
      const badRes = spawnSync('bash', [DEPLOY_SCRIPT], {
        encoding: 'utf8',
        env: { ...baseDeployEnv, WEB_DIST_DIR: badFixture.dir },
      });
      assert.equal(
        badRes.status,
        1,
        `deploy-ssm.sh must fail closed on '${badFixture.name}', got status=${badRes.status} stderr=${badRes.stderr}`,
      );
      assert.match(badRes.stderr, badFixture.errRe);
    }

    // 10c. QA P1-2: Strict validate_origin() negative assertions
    for (const badOrigin of [
      { name: 'leading whitespace', env: { VITE_API_BASE_URL: ' https://cka-simulator.just-abay.com' } },
      { name: 'trailing whitespace', env: { VITE_API_BASE_URL: 'https://cka-simulator.just-abay.com ' } },
      { name: 'embedded whitespace', env: { VITE_API_BASE_URL: 'https://cka-simulator.just-abay.com extra' } },
      { name: 'userinfo in API URL', env: { VITE_API_BASE_URL: 'https://user:pass@cka-simulator.just-abay.com' } },
      { name: 'query string in API URL', env: { VITE_API_BASE_URL: 'https://cka-simulator.just-abay.com?a=1' } },
      { name: 'fragment in API URL', env: { VITE_API_BASE_URL: 'https://cka-simulator.just-abay.com#frag' } },
      { name: 'non-empty path in API URL', env: { VITE_API_BASE_URL: 'https://cka-simulator.just-abay.com/api' } },
      { name: 'trailing slash path in API URL', env: { VITE_API_BASE_URL: 'https://cka-simulator.just-abay.com/' } },
      { name: 'semicolon injection in hostname', env: { VITE_API_BASE_URL: 'https://cka-simulator.just-abay.com;id' } },
      { name: 'port 0', env: { VITE_API_BASE_URL: 'https://cka-simulator.just-abay.com:0' } },
      { name: 'port > 65535', env: { VITE_API_BASE_URL: 'https://cka-simulator.just-abay.com:65536' } },
      { name: 'http scheme for API URL', env: { VITE_API_BASE_URL: 'http://cka-simulator.just-abay.com' } },
      { name: 'ws scheme for WS URL', env: { VITE_WS_BASE_URL: 'ws://cka-simulator.just-abay.com' } },
      { name: 'localhost API URL', env: { VITE_API_BASE_URL: 'https://localhost:5174' } },
      { name: '127.0.0.1 WS URL', env: { VITE_WS_BASE_URL: 'wss://127.0.0.1:5174' } },
      { name: '0.0.0.0 API URL', env: { VITE_API_BASE_URL: 'https://0.0.0.0' } },
      { name: '[::1] WS URL', env: { VITE_WS_BASE_URL: 'wss://[::1]:5174' } },
    ]) {
      const originRes = spawnSync('bash', [DEPLOY_SCRIPT], {
        encoding: 'utf8',
        env: { ...baseDeployEnv, ...badOrigin.env },
      });
      assert.equal(
        originRes.status,
        1,
        `deploy-ssm.sh validate_origin must reject '${badOrigin.name}', got ${originRes.status}`,
      );
    }

    // 10d. SRE P1 positive quote styles (single quote + trailing slash, Vite backtick) + QA P1-1 stripped PATH without jq!
    for (const goodDist of [webDistSingleQuoteSlash, webDistBacktick]) {
      const attFile = path.join(deployDir, `att-${path.basename(goodDist)}.json`);
      const noJqRes = spawnSync('/bin/bash', [DEPLOY_SCRIPT], {
        encoding: 'utf8',
        env: {
          ...baseDeployEnv,
          PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
          SSM_TRANSPORT: 'ssh-session',
          WEB_DIST_DIR: goodDist,
          DEPLOY_ATTESTATION_FILE: attFile,
        },
      });
      assert.equal(
        noJqRes.status,
        0,
        `deploy-ssm.sh must succeed without jq for ${path.basename(goodDist)}: ${noJqRes.stderr}`,
      );
      const parsedAtt = JSON.parse(fs.readFileSync(attFile, 'utf8'));
      assert.equal(parsedAtt.transport, 'ssh-session');
      assert.equal(parsedAtt.commitSha, commitSha);
      assert.equal(parsedAtt.artifactDigest, artifactDigest);
    }

    // 10d2. Track D: optional Neon Auth URL accepts HTTPS only and does not
    // change the existing API/WS guard when omitted.
    const neonAuthAttestation = path.join(deployDir, 'att-neon-auth.json');
    const neonAuthRes = spawnSync('/bin/bash', [DEPLOY_SCRIPT], {
      encoding: 'utf8',
      env: {
        ...baseDeployEnv,
        VITE_NEON_AUTH_URL: 'https://auth.example.test/neon',
        SSM_TRANSPORT: 'ssh-session',
        DEPLOY_ATTESTATION_FILE: neonAuthAttestation,
      },
    });
    assert.equal(neonAuthRes.status, 0, `HTTPS VITE_NEON_AUTH_URL should be accepted: ${neonAuthRes.stderr}`);
    assertNoCanaryLeak(`${neonAuthRes.stdout}\n${neonAuthRes.stderr}`);

    for (const neonAuthUrl of [
      'http://auth.example.test/neon',
      ' https://auth.example.test/neon',
      'https://auth.example.test/neon?token=not-allowed',
      'https://localhost/neon',
    ]) {
      const rejected = spawnSync('/bin/bash', [DEPLOY_SCRIPT], {
        encoding: 'utf8',
        env: { ...baseDeployEnv, VITE_NEON_AUTH_URL: neonAuthUrl },
      });
      assert.equal(rejected.status, 1, `VITE_NEON_AUTH_URL must reject '${neonAuthUrl}'`);
      assert.match(rejected.stderr, /VITE_NEON_AUTH_URL/);
      assertNoCanaryLeak(`${rejected.stdout}\n${rejected.stderr}`);
    }

    // 10e. auto fallback on pre-exec AccessDenied succeeds, redacts secrets, writes bounded attestation
    const sshCallsBeforeAuto = readSshCalls(sshLog).length;
    const deployOkRes = spawnSync('bash', [DEPLOY_SCRIPT], {
      encoding: 'utf8',
      env: { ...baseDeployEnv, SSM_TRANSPORT: 'auto' },
    });
    assert.equal(deployOkRes.status, 0, `deploy-ssm.sh auto fallback failed: ${deployOkRes.stderr}`);
    assertNoCanaryLeak(`${deployOkRes.stdout}\n${deployOkRes.stderr}`);
    const sshDeployCalls = readSshCalls(sshLog).slice(sshCallsBeforeAuto);
    assert.equal(sshDeployCalls.length, 1);
    assertHardenedSshArgv(sshDeployCalls[0].argv, awsPath, 'ap-southeast-2', 'ubuntu', TEST_INSTANCE_ID, {
      expectRemoteSubstring: `exec sudo -n /usr/local/sbin/cka-simulator-deploy --artifact-digest '${artifactDigest}'`,
    });
    const remoteExecCmd = sshDeployCalls[0].argv.at(-1) || '';
    assert.ok(remoteExecCmd.includes(`exec sudo -n /usr/local/sbin/cka-simulator-deploy --artifact-digest '${artifactDigest}'`));
    assert.equal(remoteExecCmd.includes('/bin/bash'), false, 'deploy-ssm.sh must invoke cka-simulator-deploy directly without sudo /bin/bash');
    assert.equal(sshDeployCalls[0].stdin, '', 'deploy-ssm.sh ssh-session must not pipe a remote shell script on stdin');
    assert.equal(fs.existsSync(sshDeployCalls[0].keyFile), false, 'deploy-ssm.sh must shred/unlink staged key on EXIT');

    const attestation = JSON.parse(fs.readFileSync(baseDeployEnv.DEPLOY_ATTESTATION_FILE, 'utf8'));
    assert.equal(attestation.transport, 'ssh-session');
    assert.equal(attestation.commitSha, commitSha);
    assert.equal(attestation.artifactDigest, artifactDigest);
    assert.deepEqual(attestation.instanceIds, [TEST_INSTANCE_ID]);
    assert.ok(typeof attestation.commandId === 'string' && attestation.commandId.length > 0);

    // 10e2. SRE P2: Multi-instance --instance-ids array quoting passes separate argv tokens to aws ssm send-command
    const multiDir = makeTempDir('cka-deploy-multi-');
    try {
      const secondInstance = 'i-0fedcba9876543210';
      const multiTargets = `${TEST_INSTANCE_ID},${secondInstance}`;
      const multiAws = installMockAwsCli(multiDir, {
        polls: [
          { Status: 'Success', ResponseCode: 0, StandardOutputContent: 'ok' },
          { Status: 'Success', ResponseCode: 0, StandardOutputContent: 'ok' },
        ],
      });
      const multiAtt = path.join(multiDir, 'multi-att.json');
      const multiRes = spawnSync('/bin/bash', [DEPLOY_SCRIPT], {
        encoding: 'utf8',
        env: {
          ...baseDeployEnv,
          PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
          SSM_TRANSPORT: 'send-command',
          ALLOWED_SSM_TARGETS: multiTargets,
          SSM_INSTANCE_IDS: multiTargets,
          AWS_CLI_BIN: multiAws.awsPath,
          DEPLOY_ATTESTATION_FILE: multiAtt,
        },
      });
      assert.equal(multiRes.status, 0, `Multi-instance send-command failed: ${multiRes.stderr}`);
      const multiCalls = readAwsCalls(multiAws.logPath);
      const sendCall = multiCalls.find((argv) => argv[0] === 'ssm' && argv[1] === 'send-command');
      assert.ok(sendCall, 'Expected send-command call for multi-instance deploy');
      const idIdx = sendCall.indexOf('--instance-ids');
      assert.notEqual(idIdx, -1);
      assert.equal(sendCall[idIdx + 1], TEST_INSTANCE_ID);
      assert.equal(sendCall[idIdx + 2], secondInstance);
      const multiAttParsed = JSON.parse(fs.readFileSync(multiAtt, 'utf8'));
      assert.deepEqual(multiAttParsed.instanceIds, [TEST_INSTANCE_ID, secondInstance]);
    } finally {
      fs.rmSync(multiDir, { recursive: true, force: true });
    }

    // 10f. deploy-ssm.sh MUST NOT fall back when ExecutionStartDateTime is non-empty
    const startedDir = makeTempDir('cka-deploy-started-');
    try {
      const startedAws = installMockAwsCli(startedDir, {
        polls: [{
          Status: 'Failed',
          StatusDetails: 'AccessDenied',
          ResponseCode: -1,
          ExecutionStartDateTime: '2026-12-19T12:45:00Z',
        }],
      });
      const startedSsh = installMockSshTooling(startedDir, {});
      const startedRes = spawnSync('bash', [DEPLOY_SCRIPT], {
        encoding: 'utf8',
        env: {
          ...baseDeployEnv,
          SSM_TRANSPORT: 'auto',
          AWS_CLI_BIN: startedAws.awsPath,
          SSH_CLI_BIN: startedSsh.sshPath,
          SESSION_MANAGER_PLUGIN_BIN: startedSsh.pluginPath,
          DEPLOY_ATTESTATION_FILE: path.join(startedDir, 'att.json'),
        },
      });
      assert.equal(startedRes.status, 1);
      assert.equal(readSshCalls(startedSsh.logPath).length, 0, 'deploy-ssm.sh must NOT fall back once execution started');
      assert.equal(fs.existsSync(path.join(startedDir, 'att.json')), false, 'Failed deploy must not write attestation');
    } finally {
      fs.rmSync(startedDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(deployDir, { recursive: true, force: true });
  }
}

console.log('All Production AWS SSM refresh pipeline, rollback, and Jenkins job provisioner tests passed.');
