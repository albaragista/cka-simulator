#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const RENDER_SCRIPT = path.join(ROOT_DIR, 'infra/ec2-ssm/render-ssm-env.sh');
const IMDS_SCRIPT = path.join(ROOT_DIR, 'infra/ec2-ssm/cka-imds-isolation.sh');

const REQUIRED_CKA_KEYS = [
  'CKA_ALLOWED_ORIGINS',
  'CKA_AUTH_ALLOWED_EMAILS',
  'CKA_CALLBACK_SIGNING_SECRET',
  'CKA_DB_PATH',
  'CKA_ENVIRONMENT',
  'CKA_KUBECTL',
  'CKA_PRODUCTION_BOUNDARY',
  'CKA_PUBLIC_MODE',
  'CKA_RUNNER_SIGNING_SECRET',
  'CKA_STORAGE_ADAPTER',
  'CKA_TOKEN_ENCRYPTION_KEY',
  'CKA_WORK_DIR',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'GOOGLE_REDIRECT_URI',
  'HOST',
  'NEON_DATABASE_URL_PRODUCTION',
  'NODE_ENV',
  'PORT',
];

const REQUIRED_ALLOY_KEYS = [
  'GRAFANA_LOKI_URL',
  'GRAFANA_LOKI_USER',
  'GRAFANA_PROMETHEUS_URL',
  'GRAFANA_PROMETHEUS_USER',
  'GRAFANA_API_KEY',
  'CKA_METRICS_BEARER_TOKEN',
];

// Synthetic canary values constructed dynamically (never real secrets or Gitleaks-matching tokens).
const CANARY_SECRETS = {
  CKA_CALLBACK_SIGNING_SECRET: ['cb', 'canary', 'val', '981234'].join('-'),
  CKA_RUNNER_SIGNING_SECRET: ['rn', 'canary', 'val', '774321'].join('-'),
  CKA_TOKEN_ENCRYPTION_KEY: ['ek', 'canary', 'val', '665432'].join('-'),
  GOOGLE_CLIENT_SECRET: ['gcs', 'canary', 'val', '554321'].join('-'),
  NEON_DATABASE_URL_PRODUCTION: [
    'postgresql://',
    'app',
    ':',
    'canary_pw_44321',
    '@db.example.invalid/neondb?sslmode=require&app=cka',
  ].join(''),
  GRAFANA_API_KEY: ['graf', 'canary', 'val', '332109'].join('-'),
  CKA_METRICS_BEARER_TOKEN: ['mtok', 'canary', 'val', '221098'].join('-'),
};

function makeFullParameterList(overrides = {}) {
  const baseValues = {
    CKA_ALLOWED_ORIGINS: 'https://cka.example.invalid',
    CKA_AUTH_ALLOWED_EMAILS: 'ops@example.invalid',
    CKA_CALLBACK_SIGNING_SECRET: CANARY_SECRETS.CKA_CALLBACK_SIGNING_SECRET,
    CKA_DB_PATH: '/var/lib/cka-simulator/cka.sqlite',
    CKA_ENVIRONMENT: 'production',
    CKA_KUBECTL: '/usr/local/bin/kubectl',
    CKA_PRODUCTION_BOUNDARY: 'strict',
    CKA_PUBLIC_MODE: 'true',
    CKA_RUNNER_SIGNING_SECRET: CANARY_SECRETS.CKA_RUNNER_SIGNING_SECRET,
    CKA_STORAGE_ADAPTER: 'neon',
    CKA_TOKEN_ENCRYPTION_KEY: CANARY_SECRETS.CKA_TOKEN_ENCRYPTION_KEY,
    CKA_WORK_DIR: '/opt/cka-simulator/lab-workspace',
    GOOGLE_CLIENT_ID: 'client-id.apps.example.invalid',
    GOOGLE_CLIENT_SECRET: CANARY_SECRETS.GOOGLE_CLIENT_SECRET,
    GOOGLE_REDIRECT_URI: 'https://cka.example.invalid/api/auth/google/callback',
    HOST: '127.0.0.1',
    NEON_DATABASE_URL_PRODUCTION: CANARY_SECRETS.NEON_DATABASE_URL_PRODUCTION,
    NODE_ENV: 'production',
    PORT: '5174',
    GRAFANA_LOKI_URL: 'https://logs.example.invalid/loki/api/v1/push',
    GRAFANA_LOKI_USER: '100001',
    GRAFANA_PROMETHEUS_URL: 'https://prom.example.invalid/api/prom/push',
    GRAFANA_PROMETHEUS_USER: '100002',
    GRAFANA_API_KEY: CANARY_SECRETS.GRAFANA_API_KEY,
    CKA_METRICS_BEARER_TOKEN: CANARY_SECRETS.CKA_METRICS_BEARER_TOKEN,
    ...overrides,
  };

  return Object.entries(baseValues).map(([key, value]) => ({
    Name: `/cka-simulator/production/${key}`,
    Type: 'SecureString',
    Value: value,
  }));
}

function makeTempWorkspace(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const binDir = path.join(dir, 'bin');
  const runRoot = path.join(dir, 'run');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(runRoot, { recursive: true });
  return { dir, binDir, runRoot };
}

function writeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

function installMockFindmnt(binDir, fstype) {
  writeExecutable(
    path.join(binDir, 'findmnt'),
    `#!/usr/bin/env bash\necho "${fstype}"\n`,
  );
  // Also shadow GNU stat fallback when testing non-tmpfs so Linux CI doesn't fall back to real /tmp tmpfs.
  writeExecutable(
    path.join(binDir, 'stat'),
    `#!/usr/bin/env bash\nif [[ "$1" == "-f" ]]; then echo "${fstype}"; exit 0; fi\nexec /usr/bin/stat "$@"\n`,
  );
}

function installMockAws(binDir, pages, { failWith = null, logFile = null } = {}) {
  const fixturePath = path.join(binDir, 'ssm-pages.json');
  fs.writeFileSync(fixturePath, JSON.stringify({ pages, failWith }), 'utf8');
  const logLine = logFile
    ? `with open(${JSON.stringify(logFile)}, "a", encoding="utf-8") as lf:\n    lf.write(json.dumps(sys.argv[1:]) + "\\n")\n`
    : '';
  writeExecutable(
    path.join(binDir, 'aws'),
    `#!/usr/bin/env python3
import json, sys

${logLine}
with open(${JSON.stringify(fixturePath)}, "r", encoding="utf-8") as fh:
    cfg = json.load(fh)

if cfg.get("failWith"):
    sys.stderr.write(cfg["failWith"] + "\\n")
    sys.exit(254)

args = sys.argv[1:]
token = None
if "--next-token" in args:
    token = args[args.index("--next-token") + 1]

pages = cfg["pages"]
page = pages.get(token or "__first__")
if page is None:
    sys.stderr.write("An error occurred (ValidationException) when calling GetParametersByPath: unknown token\\n")
    sys.exit(254)

sys.stdout.write(json.dumps(page))
`,
  );
}

function runRenderer(binDir, runRoot, extraArgs = [], extraEnv = {}) {
  return spawnSync(
    'bash',
    [RENDER_SCRIPT, '--run-root', runRoot, ...extraArgs],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        CKA_SSM_ALLOW_NON_ROOT_TEST: '1',
        ...extraEnv,
      },
    },
  );
}

function assertNoCanaryLeak(result, extraNeedles = []) {
  const combined = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  for (const needle of [...Object.values(CANARY_SECRETS), ...extraNeedles]) {
    assert.ok(
      !combined.includes(needle),
      `Secret value leaked in stdout/stderr! Matched forbidden canary: ${needle}`,
    );
  }
}

function readText(relPath) {
  const fullPath = path.join(ROOT_DIR, relPath);
  assert.ok(fs.existsSync(fullPath), `Missing expected file: ${relPath}`);
  return fs.readFileSync(fullPath, 'utf8');
}

// ---------------------------------------------------------------------------
// 1. Multi-page SSM --next-token pagination, permissions, secret isolation, zero eval & zero leak
// ---------------------------------------------------------------------------
{
  const { dir, binDir, runRoot } = makeTempWorkspace('cka-ssm-paginated-');
  try {
    const pwnMarker = path.join(dir, 'should-never-exist');
    const shellInjectionValue = `safe $(touch ${pwnMarker}) \`touch ${pwnMarker}\` "quoted" \\slash $literal`;
    const allParams = makeFullParameterList({
      CKA_ALLOWED_ORIGINS: shellInjectionValue,
    });
    const page1 = allParams.slice(0, 9);
    const page2 = allParams.slice(9, 18);
    const page3 = allParams.slice(18);
    const awsLog = path.join(dir, 'aws-calls.log');

    installMockFindmnt(binDir, 'tmpfs');
    installMockAws(
      binDir,
      {
        __first__: { Parameters: page1, NextToken: 'tok-page-2' },
        'tok-page-2': { Parameters: page2, NextToken: 'tok-page-3' },
        'tok-page-3': { Parameters: page3 },
      },
      { logFile: awsLog },
    );

    const res = runRenderer(binDir, runRoot, ['--target', 'all', '--region', 'ap-southeast-2']);
    assert.equal(res.status, 0, `Expected exit 0, got ${res.status}: ${res.stderr}`);
    assertNoCanaryLeak(res, [shellInjectionValue]);

    // Verify exact 3-page pagination calls & arguments.
    const calls = fs
      .readFileSync(awsLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(calls.length, 3, `Expected 3 paginated AWS SSM calls, got ${calls.length}`);
    for (const argv of calls) {
      assert.ok(argv.includes('--with-decryption'), 'AWS SSM call must include --with-decryption');
      assert.equal(argv[argv.indexOf('--region') + 1], 'ap-southeast-2');
      assert.equal(argv[argv.indexOf('--path') + 1], '/cka-simulator/production/');
    }
    assert.equal(calls[1][calls[1].indexOf('--next-token') + 1], 'tok-page-2');
    assert.equal(calls[2][calls[2].indexOf('--next-token') + 1], 'tok-page-3');

    // Verify shell metacharacters were never evaluated.
    assert.ok(!fs.existsSync(pwnMarker), 'Shell command substitution was evaluated!');

    // Verify directory (0700) and file (0400) permissions.
    const ckaDir = path.join(runRoot, 'cka-simulator');
    const ckaFile = path.join(ckaDir, 'cka.env');
    const alloyDir = path.join(runRoot, 'cka-alloy');
    const alloyFile = path.join(alloyDir, 'alloy.env');

    assert.equal(fs.lstatSync(ckaDir).mode & 0o777, 0o700, 'cka-simulator dir must be 0700');
    assert.equal(fs.lstatSync(ckaFile).mode & 0o777, 0o400, 'cka.env must be 0400');
    assert.equal(fs.lstatSync(alloyDir).mode & 0o777, 0o700, 'cka-alloy dir must be 0700');
    assert.equal(fs.lstatSync(alloyFile).mode & 0o777, 0o400, 'alloy.env must be 0400');

    // Verify least-privilege key isolation between cka.env and alloy.env.
    const ckaRaw = fs.readFileSync(ckaFile, 'utf8');
    const ckaKeys = new Set(ckaRaw.trim().split('\n').map((l) => l.split('=', 1)[0]));
    for (const k of REQUIRED_CKA_KEYS) {
      assert.ok(ckaKeys.has(k), `cka.env missing required key ${k}`);
    }
    assert.ok(ckaKeys.has('CKA_METRICS_BEARER_TOKEN'), 'cka.env should include shared CKA_METRICS_BEARER_TOKEN when present');
    for (const excluded of ['GRAFANA_LOKI_URL', 'GRAFANA_LOKI_USER', 'GRAFANA_PROMETHEUS_URL', 'GRAFANA_PROMETHEUS_USER', 'GRAFANA_API_KEY']) {
      assert.ok(!ckaKeys.has(excluded), `cka.env must not include Alloy-only key ${excluded}`);
    }
    // Verify special-char value was safely double-quoted and escaped without eval.
    assert.ok(
      ckaRaw.includes('CKA_ALLOWED_ORIGINS="safe $(touch '),
      'Special-character value must be safely double-quoted for systemd EnvironmentFile',
    );
    assert.ok(ckaRaw.includes('\\"quoted\\"'), 'Double quotes in values must be escaped');
    assert.ok(ckaRaw.includes('\\\\slash'), 'Backslashes in values must be escaped');

    const alloyRaw = fs.readFileSync(alloyFile, 'utf8');
    const alloyKeys = alloyRaw.trim().split('\n').map((l) => l.split('=', 1)[0]).sort();
    assert.deepEqual(
      alloyKeys,
      [...REQUIRED_ALLOY_KEYS].sort(),
      'alloy.env must contain strictly the 6 allowlisted Grafana/metrics keys',
    );

    // Re-running over existing 0400 files must succeed atomically (idempotent rotation).
    const res2 = runRenderer(binDir, runRoot, ['--target', 'all']);
    assert.equal(res2.status, 0, `Idempotent re-render failed: ${res2.stderr}`);
    assert.equal(fs.lstatSync(ckaFile).mode & 0o777, 0o400, 'cka.env must remain 0400 after atomic replace');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 2. Fail-closed on missing or empty required keys (both cka-simulator & cka-alloy)
// ---------------------------------------------------------------------------
{
  const { dir, binDir, runRoot } = makeTempWorkspace('cka-ssm-missing-');
  try {
    installMockFindmnt(binDir, 'tmpfs');
    const missingNeon = makeFullParameterList().filter(
      (p) => p.Name !== '/cka-simulator/production/NEON_DATABASE_URL_PRODUCTION',
    );
    installMockAws(binDir, { __first__: { Parameters: missingNeon } });

    const res = runRenderer(binDir, runRoot, ['--target', 'cka-simulator']);
    assert.notEqual(res.status, 0, 'Must fail closed when a required cka-simulator key is missing');
    assert.match(res.stderr, /NEON_DATABASE_URL_PRODUCTION/, 'Error should name the missing key');
    assertNoCanaryLeak(res);
    assert.ok(!fs.existsSync(path.join(runRoot, 'cka-simulator/cka.env')), 'Must not write cka.env on missing key');

    // Missing Alloy key must fail cka-alloy target, while cka-simulator target still succeeds independently.
    const missingGrafana = makeFullParameterList().filter(
      (p) => p.Name !== '/cka-simulator/production/GRAFANA_API_KEY',
    );
    installMockAws(binDir, { __first__: { Parameters: missingGrafana } });

    const resAlloy = runRenderer(binDir, runRoot, ['--target', 'cka-alloy']);
    assert.notEqual(resAlloy.status, 0, 'Must fail closed when GRAFANA_API_KEY is missing for cka-alloy');
    assert.match(resAlloy.stderr, /GRAFANA_API_KEY/);
    assertNoCanaryLeak(resAlloy);
    assert.ok(!fs.existsSync(path.join(runRoot, 'cka-alloy/alloy.env')), 'Must not write alloy.env on missing key');

    const resSim = runRenderer(binDir, runRoot, ['--target', 'cka-simulator']);
    assert.equal(resSim.status, 0, 'cka-simulator target must succeed even if Alloy Grafana keys are not seeded yet');
    assertNoCanaryLeak(resSim);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 3. Reject CR / LF / NUL values, invalid keys, plaintext String secrets, AWS errors, token loops
// ---------------------------------------------------------------------------
{
  const badCases = [
    {
      name: 'LF newline injection in value',
      mutate: (params) => {
        params.find((p) => p.Name.endsWith('/GOOGLE_CLIENT_SECRET')).Value =
          'canary-lf-secret-999\nEVIL_VAR=1';
      },
      expectErr: /forbidden control character/,
      leaks: ['canary-lf-secret-999', 'EVIL_VAR=1'],
    },
    {
      name: 'CR carriage return injection in value',
      mutate: (params) => {
        params.find((p) => p.Name.endsWith('/CKA_RUNNER_SIGNING_SECRET')).Value =
          'canary-cr-secret-888\rINJECTED';
      },
      expectErr: /forbidden control character/,
      leaks: ['canary-cr-secret-888', 'INJECTED'],
    },
    {
      name: 'NUL byte injection in value',
      mutate: (params) => {
        params.find((p) => p.Name.endsWith('/CKA_TOKEN_ENCRYPTION_KEY')).Value =
          'canary-nul-secret-777\x00tail';
      },
      expectErr: /forbidden control character/,
      leaks: ['canary-nul-secret-777'],
    },
    {
      name: 'Invalid lowercase/punctuation key name',
      mutate: (params) => {
        params.push({
          Name: '/cka-simulator/production/bad-key;id',
          Type: 'SecureString',
          Value: 'canary-badkey-666',
        });
      },
      expectErr: /invalid SSM parameter key name/,
      leaks: ['canary-badkey-666'],
    },
    {
      name: 'Sensitive key stored as plaintext String instead of SecureString',
      mutate: (params) => {
        params.find((p) => p.Name.endsWith('/GOOGLE_CLIENT_SECRET')).Type = 'String';
      },
      expectErr: /must be stored as SSM SecureString/,
      leaks: [],
    },
  ];

  for (const tc of badCases) {
    const { dir, binDir, runRoot } = makeTempWorkspace('cka-ssm-bad-');
    try {
      installMockFindmnt(binDir, 'tmpfs');
      const params = makeFullParameterList();
      tc.mutate(params);
      installMockAws(binDir, { __first__: { Parameters: params } });

      const res = runRenderer(binDir, runRoot, ['--target', 'cka-simulator']);
      assert.notEqual(res.status, 0, `Case '${tc.name}' must fail closed`);
      assert.match(res.stderr, tc.expectErr, `Case '${tc.name}' unexpected stderr: ${res.stderr}`);
      assertNoCanaryLeak(res, tc.leaks);
      assert.ok(
        !fs.existsSync(path.join(runRoot, 'cka-simulator/cka.env')),
        `Case '${tc.name}' must not create cka.env`,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // AWS CLI failure + duplicate NextToken loop
  const { dir, binDir, runRoot } = makeTempWorkspace('cka-ssm-awserr-');
  try {
    installMockFindmnt(binDir, 'tmpfs');
    installMockAws(binDir, {}, {
      failWith: `An error occurred (AccessDeniedException) when calling GetParametersByPath: secret=${CANARY_SECRETS.GRAFANA_API_KEY}`,
    });
    const resErr = runRenderer(binDir, runRoot, ['--target', 'cka-simulator']);
    assert.notEqual(resErr.status, 0);
    assert.match(resErr.stderr, /AccessDeniedException/);
    assertNoCanaryLeak(resErr);

    installMockAws(binDir, {
      __first__: { Parameters: [], NextToken: 'loop-tok' },
      'loop-tok': { Parameters: [], NextToken: 'loop-tok' },
    });
    const resLoop = runRenderer(binDir, runRoot, ['--target', 'cka-simulator']);
    assert.notEqual(resLoop.status, 0);
    assert.match(resLoop.stderr, /duplicate NextToken loop/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 4. Non-tmpfs refusal, symlink refusal, and default root-only guard
// ---------------------------------------------------------------------------
{
  const { dir, binDir, runRoot } = makeTempWorkspace('cka-ssm-nontmpfs-');
  try {
    installMockFindmnt(binDir, 'ext4');
    installMockAws(binDir, { __first__: { Parameters: makeFullParameterList() } });

    const res = runRenderer(binDir, runRoot, ['--target', 'cka-simulator']);
    assert.notEqual(res.status, 0, 'Must refuse non-tmpfs directory');
    assert.match(res.stderr, /non-tmpfs directory.*ext4/);
    assertNoCanaryLeak(res);
    assert.ok(!fs.existsSync(path.join(runRoot, 'cka-simulator/cka.env')));

    // Symlink target directory refusal
    installMockFindmnt(binDir, 'tmpfs');
    const decoyDir = path.join(dir, 'decoy');
    fs.mkdirSync(decoyDir);
    fs.rmSync(path.join(runRoot, 'cka-simulator'), { recursive: true, force: true });
    fs.symlinkSync(decoyDir, path.join(runRoot, 'cka-simulator'));
    const resSym = runRenderer(binDir, runRoot, ['--target', 'cka-simulator']);
    assert.notEqual(resSym.status, 0, 'Must refuse symlink target directory');
    assert.match(resSym.stderr, /symlink/);

    // Root-only enforcement when running as non-root without test override
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const resNonRoot = runRenderer(binDir, runRoot, ['--target', 'cka-simulator'], {
        CKA_SSM_ALLOW_NON_ROOT_TEST: '0',
      });
      assert.notEqual(resNonRoot.status, 0, 'Must refuse non-root execution by default');
      assert.match(resNonRoot.stderr, /must run as root/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 5. DOCKER-USER IMDS isolation script functional test (stateful mock iptables)
// ---------------------------------------------------------------------------
{
  const { dir, binDir } = makeTempWorkspace('cka-imds-fw-');
  try {
    const stateFile = path.join(dir, 'iptables-state.json');
    fs.writeFileSync(stateFile, JSON.stringify({ chains: { FORWARD: [] } }), 'utf8');

    writeExecutable(
      path.join(binDir, 'iptables'),
      `#!/usr/bin/env python3
import json, sys

state_path = ${JSON.stringify(stateFile)}
with open(state_path, "r", encoding="utf-8") as fh:
    state = json.load(fh)

args = [a for a in sys.argv[1:] if a != "-w"]
op = args[0]
chain = args[1]

if op == "-L":
    sys.exit(0 if chain in state["chains"] else 1)
elif op == "-N":
    if chain in state["chains"]:
        sys.exit(1)
    state["chains"][chain] = []
elif op == "-C":
    rule = " ".join(args[2:])
    sys.exit(0 if rule in state["chains"].get(chain, []) else 1)
elif op == "-I":
    pos = int(args[2]) - 1
    rule = " ".join(args[3:])
    state["chains"].setdefault(chain, []).insert(pos, rule)
else:
    sys.exit(2)

with open(state_path, "w", encoding="utf-8") as fh:
    json.dump(state, fh)
`,
    );

    const runImds = (flag) =>
      spawnSync('bash', [IMDS_SCRIPT, flag], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          IP6TABLES_BIN: '/nonexistent-ip6tables',
          CKA_SSM_ALLOW_NON_ROOT_TEST: '1',
          CKA_SSM_SKIP_NETFILTER_SAVE: '1',
        },
      });

    // Verify must fail before apply
    const before = runImds('--verify');
    assert.notEqual(before.status, 0, 'IMDS verify must fail before rule is applied');

    // Apply once
    const apply1 = runImds('--apply');
    assert.equal(apply1.status, 0, `IMDS apply failed: ${apply1.stderr}`);

    // Apply twice (idempotency check)
    const apply2 = runImds('--apply');
    assert.equal(apply2.status, 0, `IMDS second apply failed: ${apply2.stderr}`);

    // Verify succeeds
    const after = runImds('--verify');
    assert.equal(after.status, 0, `IMDS verify failed after apply: ${after.stderr}`);

    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.deepEqual(state.chains.FORWARD, ['-j DOCKER-USER']);
    assert.equal(state.chains['DOCKER-USER'].length, 1, 'DOCKER-USER IMDS DROP rule must be idempotent (no duplicates)');
    assert.equal(
      state.chains['DOCKER-USER'][0],
      '-d 169.254.169.254/32 -m comment --comment cka-block-container-imds -j DROP',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 6. Static contract validation: IAM policies, systemd units, drop-in, installer, runbook
// ---------------------------------------------------------------------------
{
  // IAM SSM/KMS policy
  const iamPolicy = JSON.parse(readText('infra/ec2-ssm/iam-ec2-ssm-policy.json'));
  assert.equal(iamPolicy.Version, '2012-10-17');
  assert.equal(iamPolicy.Statement.length, 2, 'IAM policy must contain exactly 2 least-privilege statements');

  const ssmStmt = iamPolicy.Statement.find((s) => s.Sid === 'ReadCkaSimulatorProductionSsmParametersOnly');
  assert.ok(ssmStmt, 'Missing SSM read statement');
  assert.equal(ssmStmt.Effect, 'Allow');
  assert.deepEqual([...ssmStmt.Action].sort(), ['ssm:GetParameters', 'ssm:GetParametersByPath']);
  assert.deepEqual(ssmStmt.Resource, [
    'arn:aws:ssm:ap-southeast-2:123456789012:parameter/cka-simulator/production/*',
  ]);
  assert.equal(ssmStmt.Condition?.StringEquals?.['aws:RequestedRegion'], 'ap-southeast-2');

  const kmsStmt = iamPolicy.Statement.find((s) => s.Sid === 'DecryptCkaSimulatorProductionSsmParametersViaSsmOnly');
  assert.ok(kmsStmt, 'Missing KMS decrypt statement');
  assert.equal(kmsStmt.Effect, 'Allow');
  assert.deepEqual(kmsStmt.Action, ['kms:Decrypt']);
  assert.deepEqual(kmsStmt.Resource, ['arn:aws:kms:ap-southeast-2:123456789012:key/*']);
  assert.equal(kmsStmt.Condition?.StringEquals?.['kms:ViaService'], 'ssm.ap-southeast-2.amazonaws.com');
  assert.equal(
    kmsStmt.Condition?.StringLike?.['kms:EncryptionContext:PARAMETER_ARN'],
    'arn:aws:ssm:ap-southeast-2:123456789012:parameter/cka-simulator/production/*',
  );

  // Zero wildcard admin/passrole/resource:* permissions
  const iamRaw = readText('infra/ec2-ssm/iam-ec2-ssm-policy.json');
  assert.doesNotMatch(iamRaw, /"Resource"\s*:\s*"\*"|\*:\*|iam:\*|ssm:\*/);

  // EC2 trust policy
  const trustPolicy = JSON.parse(readText('infra/ec2-ssm/iam-ec2-trust-policy.json'));
  assert.equal(trustPolicy.Version, '2012-10-17');
  assert.equal(trustPolicy.Statement.length, 1);
  assert.equal(trustPolicy.Statement[0].Principal?.Service, 'ec2.amazonaws.com');
  assert.equal(trustPolicy.Statement[0].Action, 'sts:AssumeRole');

  // Systemd units & drop-in ordering
  const simSecretsUnit = readText('infra/ec2-ssm/cka-ssm-secrets.service');
  for (const line of [
    'After=network-online.target',
    'Wants=network-online.target',
    'Before=cka-simulator.service cka-alloy.service',
    'Type=oneshot',
    'RemainAfterExit=yes',
    'UMask=0077',
    'ExecStart=/usr/local/sbin/render-ssm-env.sh --target cka-simulator',
    'RequiredBy=cka-simulator.service',
  ]) {
    assert.ok(simSecretsUnit.includes(line), `cka-ssm-secrets.service missing: ${line}`);
  }

  const alloySecretsUnit = readText('infra/ec2-ssm/cka-alloy-ssm-secrets.service');
  for (const line of [
    'After=network-online.target',
    'Wants=network-online.target',
    'Before=cka-alloy.service',
    'Type=oneshot',
    'RemainAfterExit=yes',
    'ExecStart=/usr/local/sbin/render-ssm-env.sh --target cka-alloy',
    'RequiredBy=cka-alloy.service',
  ]) {
    assert.ok(alloySecretsUnit.includes(line), `cka-alloy-ssm-secrets.service missing: ${line}`);
  }

  const simDropIn = readText('infra/ec2-ssm/cka-simulator-ssm-tmpfs.conf');
  for (const line of [
    'Requires=cka-ssm-secrets.service',
    'After=cka-ssm-secrets.service',
    'PartOf=cka-ssm-secrets.service',
    'EnvironmentFile=/run/cka-simulator/cka.env',
  ]) {
    assert.ok(simDropIn.includes(line), `cka-simulator-ssm-tmpfs.conf missing: ${line}`);
  }
  assert.match(simDropIn, /^EnvironmentFile=$/m, 'Drop-in must clear inherited EnvironmentFile=');
  assert.doesNotMatch(simDropIn, /^ProtectHome=/m, 'Drop-in must preserve kind.conf ProtectHome setting');
  assert.doesNotMatch(simDropIn, /^ReadWritePaths=/m, 'Drop-in must preserve kind.conf ReadWritePaths');

  const imdsUnit = readText('infra/ec2-ssm/cka-imds-isolation.service');
  for (const line of [
    'After=network-online.target docker.service',
    'PartOf=docker.service',
    'ExecStart=/usr/local/sbin/cka-imds-isolation.sh --apply',
    'WantedBy=multi-user.target docker.service',
  ]) {
    assert.ok(imdsUnit.includes(line), `cka-imds-isolation.service missing: ${line}`);
  }

  // Installer & cutover script invariants
  const installerRaw = readText('infra/ec2-ssm/install-ec2-ssm-tmpfs.sh');
  for (const needle of [
    'arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore',
    '--http-tokens required',
    '--http-put-response-hop-limit 1',
    'cka-imds-isolation.service',
    'cka-ssm-secrets.service',
    'http://127.0.0.1:5174/api/health',
    '--purge-ebs-secrets',
    'shred -u -z',
    '/etc/cka-simulator/cka.env',
    '/etc/cka-simulator/api.env',
    '/etc/cka-alloy/alloy.env',
    '/var/backups/cka-simulator/*.env.bak.*',
  ]) {
    assert.ok(installerRaw.includes(needle), `install-ec2-ssm-tmpfs.sh missing required control: ${needle}`);
  }

  // Runbook doc checks
  const docRaw = readText('docs/ec2-ssm-parameter-store.md');
  for (const needle of [
    'AmazonSSMManagedInstanceCore',
    'HttpPutResponseHopLimit=1',
    'DOCKER-USER',
    '169.254.169.254',
    '/run/cka-simulator/cka.env',
    '/run/cka-alloy/alloy.env',
    '--purge-ebs-secrets',
  ]) {
    assert.ok(docRaw.includes(needle), `docs/ec2-ssm-parameter-store.md missing section: ${needle}`);
  }
}

console.log(
  'All EC2 SSM Parameter Store -> tmpfs, pagination, fail-closed, IAM, systemd, and DOCKER-USER IMDS isolation tests passed.',
);
