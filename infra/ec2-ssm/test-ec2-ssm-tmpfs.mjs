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
const INSTALLER_SCRIPT = path.join(ROOT_DIR, 'infra/ec2-ssm/install-ec2-ssm-tmpfs.sh');

const REQUIRED_CKA_KEYS = [
  'CKA_ALLOWED_ORIGINS',
  'CKA_AUTH_ALLOWED_EMAILS',
  'CKA_CALLBACK_SIGNING_SECRET',
  'CKA_DB_PATH',
  'CKA_ENVIRONMENT',
  'CKA_KUBECTL',
  'CKA_LOCKSCREEN_ENABLED',
  'CKA_LOCKSCREEN_PASSPHRASE_HASH',
  'CKA_LOCKSCREEN_SIGNING_SECRET',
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
  'NEON_AUTH_BASE_URL',
  'NEON_DATABASE_URL_PRODUCTION',
  'NEON_AUTH_JWKS_URL',
  'NODE_ENV',
  'PORT',
  'RESEND_API_KEY',
  'RESEND_FROM_EMAIL',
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
  CKA_LOCKSCREEN_PASSPHRASE_HASH: ['scrypt', 'N=16384,r=8,p=1', 'canarysalt11', 'canaryhash22'].join('$'),
  CKA_LOCKSCREEN_SIGNING_SECRET: ['ls', 'canary', 'val', '887654'].join('-'),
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
  RESEND_API_KEY: ['re', 'canary', 'key', '110987'].join('_'),
};

function makeFullParameterList(overrides = {}) {
  const baseValues = {
    CKA_ALLOWED_ORIGINS: 'https://cka.example.invalid',
    CKA_AUTH_ALLOWED_EMAILS: 'ops@example.invalid',
    CKA_CALLBACK_SIGNING_SECRET: CANARY_SECRETS.CKA_CALLBACK_SIGNING_SECRET,
    CKA_DB_PATH: '/var/lib/cka-simulator/cka.sqlite',
    CKA_ENVIRONMENT: 'production',
    CKA_KUBECTL: '/usr/local/bin/kubectl',
    CKA_LOCKSCREEN_ENABLED: 'true',
    CKA_LOCKSCREEN_PASSPHRASE_HASH: CANARY_SECRETS.CKA_LOCKSCREEN_PASSPHRASE_HASH,
    CKA_LOCKSCREEN_SIGNING_SECRET: CANARY_SECRETS.CKA_LOCKSCREEN_SIGNING_SECRET,
    CKA_PRODUCTION_BOUNDARY: 'true',
    CKA_PUBLIC_MODE: 'true',
    CKA_RUNNER_SIGNING_SECRET: CANARY_SECRETS.CKA_RUNNER_SIGNING_SECRET,
    CKA_STORAGE_ADAPTER: 'neon',
    CKA_TOKEN_ENCRYPTION_KEY: CANARY_SECRETS.CKA_TOKEN_ENCRYPTION_KEY,
    CKA_WORK_DIR: '/opt/cka-simulator/lab-workspace',
    GOOGLE_CLIENT_ID: 'client-id.apps.example.invalid',
    GOOGLE_CLIENT_SECRET: CANARY_SECRETS.GOOGLE_CLIENT_SECRET,
    GOOGLE_REDIRECT_URI: 'https://cka.example.invalid/api/auth/google/callback',
    HOST: '127.0.0.1',
    NEON_AUTH_BASE_URL: 'https://auth.example.invalid',
    NEON_DATABASE_URL_PRODUCTION: CANARY_SECRETS.NEON_DATABASE_URL_PRODUCTION,
    NEON_AUTH_JWKS_URL: 'https://auth.example.invalid/.well-known/jwks.json',
    NODE_ENV: 'production',
    PORT: '5174',
    RESEND_API_KEY: CANARY_SECRETS.RESEND_API_KEY,
    RESEND_FROM_EMAIL: 'CKA Simulator <auth@example.invalid>',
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
    Type: key === 'RESEND_FROM_EMAIL' ? 'String' : 'SecureString',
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

function installMockIptables(binDir, name, stateFile, { failOnInsert = false } = {}) {
  writeExecutable(
    path.join(binDir, name),
    `#!/usr/bin/env python3
import json, sys

state_path = ${JSON.stringify(stateFile)}
fail_on_insert = ${failOnInsert ? 'True' : 'False'}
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
elif op == "-D":
    rule = " ".join(args[2:])
    rules = state["chains"].get(chain, [])
    if rule not in rules:
        sys.exit(1)
    rules.remove(rule)
elif op == "-I":
    if fail_on_insert:
        sys.stderr.write("iptables: simulated insert failure\\n")
        sys.exit(1)
    pos = int(args[2]) - 1
    rule = " ".join(args[3:])
    state["chains"].setdefault(chain, []).insert(pos, rule)
elif op == "-S":
    if chain not in state["chains"]:
        sys.exit(1)
    sys.stdout.write(f"-N {chain}\\n")
    for r in state["chains"][chain]:
        sys.stdout.write(f"-A {chain} {r}\\n")
    sys.exit(0)
else:
    sys.exit(2)

with open(state_path, "w", encoding="utf-8") as fh:
    json.dump(state, fh)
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
// 1. Multi-page SSM --next-token pagination, 26+6 keys, permissions, secret isolation, zero eval & zero leak
// ---------------------------------------------------------------------------
{
  const { dir, binDir, runRoot } = makeTempWorkspace('cka-ssm-paginated-');
  try {
    const pwnMarker = path.join(dir, 'should-never-exist');
    const shellInjectionValue = `safe $(touch ${pwnMarker}) \`touch ${pwnMarker}\` "quoted" \\slash $literal`;
    const allParams = makeFullParameterList({
      CKA_ALLOWED_ORIGINS: shellInjectionValue,
    });
    const page1 = allParams.slice(0, 10);
    const page2 = allParams.slice(10, 20);
    const page3 = allParams.slice(20);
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

    // Verify least-privilege key isolation between cka.env and alloy.env (26 required + shared token).
    const ckaRaw = fs.readFileSync(ckaFile, 'utf8');
    const ckaKeys = new Set(ckaRaw.trim().split('\n').map((l) => l.split('=', 1)[0]));
    assert.equal(REQUIRED_CKA_KEYS.length, 26, 'Expected 26 required cka-simulator keys');
    for (const k of REQUIRED_CKA_KEYS) {
      assert.ok(ckaKeys.has(k), `cka.env missing required key ${k}`);
    }
    assert.ok(ckaKeys.has('CKA_METRICS_BEARER_TOKEN'), 'cka.env should include shared CKA_METRICS_BEARER_TOKEN when present');
    for (const excluded of ['GRAFANA_LOKI_URL', 'GRAFANA_LOKI_USER', 'GRAFANA_PROMETHEUS_URL', 'GRAFANA_PROMETHEUS_USER', 'GRAFANA_API_KEY']) {
      assert.ok(!ckaKeys.has(excluded), `cka.env must not include Alloy-only key ${excluded}`);
    }
    // Verify special-char values ($ in scrypt hash and shell metacharacters) were safely quoted.
    assert.ok(
      ckaRaw.includes('CKA_ALLOWED_ORIGINS="safe $(touch '),
      'Special-character value must be safely double-quoted for systemd EnvironmentFile',
    );
    assert.ok(ckaRaw.includes('\\"quoted\\"'), 'Double quotes in values must be escaped');
    assert.ok(ckaRaw.includes('\\\\slash'), 'Backslashes in values must be escaped');
    assert.ok(
      ckaRaw.includes(`CKA_LOCKSCREEN_PASSPHRASE_HASH="${CANARY_SECRETS.CKA_LOCKSCREEN_PASSPHRASE_HASH}"`),
      'scrypt hash containing $ must be double-quoted safely',
    );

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
// 2. Fail-closed on missing/empty required keys (including CKA_LOCKSCREEN_*) & Production safety invariants
// ---------------------------------------------------------------------------
{
  const missingKeyCases = [
    'NEON_AUTH_BASE_URL',
    'NEON_DATABASE_URL_PRODUCTION',
    'NEON_AUTH_JWKS_URL',
    'CKA_LOCKSCREEN_ENABLED',
    'CKA_LOCKSCREEN_PASSPHRASE_HASH',
    'CKA_LOCKSCREEN_SIGNING_SECRET',
  ];
  for (const missingKey of missingKeyCases) {
    const { dir, binDir, runRoot } = makeTempWorkspace('cka-ssm-missing-');
    try {
      installMockFindmnt(binDir, 'tmpfs');
      const filtered = makeFullParameterList().filter(
        (p) => p.Name !== `/cka-simulator/production/${missingKey}`,
      );
      installMockAws(binDir, { __first__: { Parameters: filtered } });

      const res = runRenderer(binDir, runRoot, ['--target', 'cka-simulator']);
      assert.notEqual(res.status, 0, `Must fail closed when ${missingKey} is missing`);
      assert.match(res.stderr, new RegExp(missingKey), `Error should name missing key ${missingKey}`);
      assertNoCanaryLeak(res);
      assert.ok(!fs.existsSync(path.join(runRoot, 'cka-simulator/cka.env')), 'Must not write cka.env on missing key');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // SEC-35-02(b): Every single Production safety invariant mismatch must fail closed.
  const invariantCases = [
    { key: 'CKA_ENVIRONMENT', badVal: 'preview', expected: 'production' },
    { key: 'CKA_PRODUCTION_BOUNDARY', badVal: 'strict', expected: 'true' },
    { key: 'CKA_PUBLIC_MODE', badVal: 'false', expected: 'true' },
    { key: 'CKA_STORAGE_ADAPTER', badVal: 'sqlite', expected: 'neon' },
    { key: 'NODE_ENV', badVal: 'development', expected: 'production' },
    { key: 'CKA_LOCKSCREEN_ENABLED', badVal: 'false', expected: 'true' },
    { key: 'HOST', badVal: '0.0.0.0', expected: '127.0.0.1' },
  ];
  for (const tc of invariantCases) {
    const { dir, binDir, runRoot } = makeTempWorkspace('cka-ssm-inv-');
    try {
      installMockFindmnt(binDir, 'tmpfs');
      installMockAws(binDir, {
        __first__: { Parameters: makeFullParameterList({ [tc.key]: tc.badVal }) },
      });

      const res = runRenderer(binDir, runRoot, ['--target', 'cka-simulator']);
      assert.notEqual(res.status, 0, `Invariant mismatch ${tc.key}=${tc.badVal} must fail closed`);
      assert.match(
        res.stderr,
        new RegExp(`production safety invariant violation.*${tc.key}.*${tc.expected.replace(/\./g, '\\.')}`),
        `Unexpected stderr for ${tc.key}=${tc.badVal}: ${res.stderr}`,
      );
      assertNoCanaryLeak(res);
      assert.ok(
        !fs.existsSync(path.join(runRoot, 'cka-simulator/cka.env')),
        `Must not write cka.env when invariant ${tc.key} fails`,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Missing Alloy key must fail cka-alloy target while cka-simulator still succeeds independently.
  const { dir, binDir, runRoot } = makeTempWorkspace('cka-ssm-alloy-missing-');
  try {
    installMockFindmnt(binDir, 'tmpfs');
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
      name: 'GOOGLE_CLIENT_SECRET stored as plaintext String instead of SecureString',
      mutate: (params) => {
        params.find((p) => p.Name.endsWith('/GOOGLE_CLIENT_SECRET')).Type = 'String';
      },
      expectErr: /must be stored as SSM SecureString/,
      leaks: [],
    },
    {
      name: 'CKA_LOCKSCREEN_PASSPHRASE_HASH stored as plaintext String instead of SecureString',
      mutate: (params) => {
        params.find((p) => p.Name.endsWith('/CKA_LOCKSCREEN_PASSPHRASE_HASH')).Type = 'String';
      },
      expectErr: /must be stored as SSM SecureString/,
      leaks: [],
    },
    {
      name: 'CKA_LOCKSCREEN_SIGNING_SECRET stored as plaintext String instead of SecureString',
      mutate: (params) => {
        params.find((p) => p.Name.endsWith('/CKA_LOCKSCREEN_SIGNING_SECRET')).Type = 'String';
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
// 5. SEC-35-01: IPv4 + IPv6 DOCKER-USER & non-root OUTPUT IMDS isolation + precedence & fail-closed
// ---------------------------------------------------------------------------
{
  const { dir, binDir } = makeTempWorkspace('cka-imds-fw-');
  try {
    const v4StateFile = path.join(dir, 'iptables-v4-state.json');
    const v6StateFile = path.join(dir, 'iptables-v6-state.json');
    // Pre-seed Docker's default `-j RETURN` and a permissive OUTPUT `-j ACCEPT` to verify top-of-chain precedence.
    fs.writeFileSync(
      v4StateFile,
      JSON.stringify({ chains: { FORWARD: [], 'DOCKER-USER': ['-j RETURN'], OUTPUT: ['-j ACCEPT'] } }),
      'utf8',
    );
    fs.writeFileSync(
      v6StateFile,
      JSON.stringify({ chains: { FORWARD: [], 'DOCKER-USER': ['-j RETURN'], OUTPUT: ['-j ACCEPT'] } }),
      'utf8',
    );

    installMockIptables(binDir, 'iptables', v4StateFile);
    installMockIptables(binDir, 'ip6tables', v6StateFile);

    const runImds = (flag, extraEnv = {}) =>
      spawnSync('bash', [IMDS_SCRIPT, flag], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          CKA_SSM_ALLOW_NON_ROOT_TEST: '1',
          CKA_SSM_SKIP_NETFILTER_SAVE: '1',
          ...extraEnv,
        },
      });

    // Verify must fail before apply
    assert.notEqual(runImds('--verify').status, 0, 'IMDS verify must fail before rules are applied');

    // Apply twice (idempotency check)
    const apply1 = runImds('--apply');
    assert.equal(apply1.status, 0, `IMDS apply failed: ${apply1.stderr}`);
    const apply2 = runImds('--apply');
    assert.equal(apply2.status, 0, `IMDS second apply failed: ${apply2.stderr}`);

    // Verify succeeds for both IPv4 & IPv6
    const after = runImds('--verify');
    assert.equal(after.status, 0, `IMDS verify failed after apply: ${after.stderr}`);
    assert.match(after.stdout, /IPv4 & IPv6/);

    const v4 = JSON.parse(fs.readFileSync(v4StateFile, 'utf8'));
    assert.deepEqual(v4.chains.FORWARD, ['-j DOCKER-USER']);
    assert.deepEqual(v4.chains['DOCKER-USER'], [
      '-d 169.254.169.254/32 -m comment --comment cka-block-container-imds -j DROP',
      '-j RETURN',
    ]);
    assert.deepEqual(v4.chains.OUTPUT, [
      '-d 169.254.169.254/32 -m owner --uid-owner 1-4294967294 -m comment --comment cka-block-nonroot-imds -j REJECT',
      '-j ACCEPT',
    ]);

    const v6 = JSON.parse(fs.readFileSync(v6StateFile, 'utf8'));
    assert.deepEqual(v6.chains.FORWARD, ['-j DOCKER-USER']);
    assert.equal(v6.chains['DOCKER-USER'].at(-1), '-j RETURN', 'IPv6 DOCKER-USER DROP rules must precede -j RETURN');
    assert.equal(v6.chains['DOCKER-USER'].length, 3, 'Expected 2 IPv6 DOCKER-USER DROP rules + trailing -j RETURN');
    assert.ok(
      v6.chains['DOCKER-USER'].includes('-d fd00:ec2::254/128 -m comment --comment cka-block-container-imds -j DROP'),
    );
    assert.ok(
      v6.chains['DOCKER-USER'].includes(
        '-d ::ffff:169.254.169.254/128 -m comment --comment cka-block-container-imds -j DROP',
      ),
    );
    assert.equal(v6.chains.OUTPUT.at(-1), '-j ACCEPT', 'IPv6 OUTPUT REJECT rules must precede -j ACCEPT');
    assert.equal(v6.chains.OUTPUT.length, 3, 'Expected 2 IPv6 OUTPUT REJECT rules + trailing -j ACCEPT');
    assert.ok(
      v6.chains.OUTPUT.includes(
        '-d fd00:ec2::254/128 -m owner --uid-owner 1-4294967294 -m comment --comment cka-block-nonroot-imds -j REJECT',
      ),
    );
    assert.ok(
      v6.chains.OUTPUT.includes(
        '-d ::ffff:169.254.169.254/128 -m owner --uid-owner 1-4294967294 -m comment --comment cka-block-nonroot-imds -j REJECT',
      ),
    );

    // Negative precedence test: move DOCKER-USER DROP rule AFTER -j RETURN -> --verify must FAIL, --apply must self-heal.
    v4.chains['DOCKER-USER'] = [
      '-j RETURN',
      '-d 169.254.169.254/32 -m comment --comment cka-block-container-imds -j DROP',
    ];
    fs.writeFileSync(v4StateFile, JSON.stringify(v4), 'utf8');
    const badOrderVerify = runImds('--verify');
    assert.notEqual(badOrderVerify.status, 0, '--verify must fail when DOCKER-USER DROP rule sits after -j RETURN');
    assert.match(badOrderVerify.stderr, /does not precede RETURN\/ACCEPT/);

    assert.equal(runImds('--apply').status, 0, '--apply must self-heal misordered DOCKER-USER rule');
    assert.equal(runImds('--verify').status, 0, '--verify must pass after self-healing');

    // Negative IPv6 fail-closed test: when ip6tables tables exist, insert failure MUST fail non-zero (no `|| true`).
    fs.writeFileSync(
      v6StateFile,
      JSON.stringify({ chains: { FORWARD: [], 'DOCKER-USER': ['-j RETURN'], OUTPUT: ['-j ACCEPT'] } }),
      'utf8',
    );
    installMockIptables(binDir, 'ip6tables', v6StateFile, { failOnInsert: true });
    const v6Fail = runImds('--apply');
    assert.notEqual(v6Fail.status, 0, 'ip6tables failure must fail closed when IPv6 filter tables exist');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 6. Static contract validation: IAM policies, systemd units, drop-in, installer, runbook
// ---------------------------------------------------------------------------
{
  // IAM SSM/KMS policy (including bare-path ARN for SEC-35-03b)
  const iamPolicy = JSON.parse(readText('infra/ec2-ssm/iam-ec2-ssm-policy.json'));
  assert.equal(iamPolicy.Version, '2012-10-17');
  assert.equal(iamPolicy.Statement.length, 2, 'IAM policy must contain exactly 2 least-privilege statements');

  const ssmStmt = iamPolicy.Statement.find((s) => s.Sid === 'ReadCkaSimulatorProductionSsmParametersOnly');
  assert.ok(ssmStmt, 'Missing SSM read statement');
  assert.equal(ssmStmt.Effect, 'Allow');
  assert.deepEqual([...ssmStmt.Action].sort(), ['ssm:GetParameters', 'ssm:GetParametersByPath']);
  assert.deepEqual(ssmStmt.Resource, [
    'arn:aws:ssm:ap-southeast-2:123456789012:parameter/cka-simulator/production',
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

  // Systemd units & drop-in ordering (SEC-35-01c + QA-35-01 bidirectional PartOf & cycle-free DAG)
  const simSecretsUnit = readText('infra/ec2-ssm/cka-ssm-secrets.service');
  for (const line of [
    'After=network-online.target',
    'Wants=network-online.target',
    'Before=cka-simulator.service cka-alloy.service',
    'PartOf=cka-simulator.service',
    'Type=oneshot',
    'RemainAfterExit=yes',
    'UMask=0077',
    'ExecStart=/usr/local/sbin/render-ssm-env.sh --target cka-simulator',
    'RequiredBy=cka-simulator.service',
  ]) {
    assert.ok(simSecretsUnit.includes(line), `cka-ssm-secrets.service missing: ${line}`);
  }
  assert.doesNotMatch(
    simSecretsUnit,
    /^After=.*cka-simulator\.service/m,
    'cka-ssm-secrets.service must not order After=cka-simulator.service (would create ordering cycle)',
  );

  const alloySecretsUnit = readText('infra/ec2-ssm/cka-alloy-ssm-secrets.service');
  for (const line of [
    'After=network-online.target',
    'Wants=network-online.target',
    'Before=cka-alloy.service',
    'PartOf=cka-alloy.service',
    'Type=oneshot',
    'RemainAfterExit=yes',
    'ExecStart=/usr/local/sbin/render-ssm-env.sh --target cka-alloy',
    'RequiredBy=cka-alloy.service',
  ]) {
    assert.ok(alloySecretsUnit.includes(line), `cka-alloy-ssm-secrets.service missing: ${line}`);
  }
  assert.doesNotMatch(
    alloySecretsUnit,
    /^After=.*cka-alloy\.service/m,
    'cka-alloy-ssm-secrets.service must not order After=cka-alloy.service (would create ordering cycle)',
  );

  const simDropIn = readText('infra/ec2-ssm/cka-simulator-ssm-tmpfs.conf');
  for (const line of [
    'Requires=cka-ssm-secrets.service cka-imds-isolation.service',
    'After=cka-ssm-secrets.service cka-imds-isolation.service',
    'PartOf=cka-ssm-secrets.service',
    'User=cka',
    'Group=cka',
    'WorkingDirectory=/opt/cka-simulator',
    'EnvironmentFile=/run/cka-simulator/cka.env',
    'NoNewPrivileges=true',
    'PrivateTmp=yes',
    'ProtectSystem=strict',
    'ProtectHome=no',
    'RuntimeDirectory=cka-sandbox',
    'RuntimeDirectoryMode=0700',
    'RuntimeDirectoryPreserve=no',
    'Environment=CKA_SANDBOX_RUNTIME_DIR=/run/cka-sandbox',
  ]) {
    assert.ok(
      new RegExp(`^${line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm').test(simDropIn),
      `cka-simulator-ssm-tmpfs.conf missing exact directive: ${line}`,
    );
  }
  assert.match(simDropIn, /^EnvironmentFile=$/m, 'Drop-in must clear inherited EnvironmentFile=');
  assert.doesNotMatch(simDropIn, /^Before=.*cka-ssm-secrets\.service/m, 'Drop-in must not create ordering cycle');
  assert.doesNotMatch(
    simDropIn,
    /^ProtectHome=(?:yes|true|read-only|tmpfs)$/im,
    'Drop-in must keep ProtectHome=no for kind.conf home access',
  );
  assert.doesNotMatch(
    simDropIn,
    /^PrivateTmp=(?:no|false)$/im,
    'Drop-in must never disable PrivateTmp=yes',
  );
  assert.doesNotMatch(
    simDropIn,
    /^ReadWritePaths=\s*$/m,
    'Drop-in must not clear inherited kind.conf ReadWritePaths',
  );

  const readWriteLines = simDropIn
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^ReadWritePaths=/.test(l));
  assert.ok(readWriteLines.length >= 1, 'cka-simulator-ssm-tmpfs.conf must define ReadWritePaths=');
  const readWriteTokens = new Set(
    readWriteLines.flatMap((l) => l.slice('ReadWritePaths='.length).trim().split(/\s+/).filter(Boolean)),
  );
  for (const requiredPath of [
    '/var/lib/cka-simulator',
    '/home/cka/.cka-simulator',
    '/opt/cka-simulator/lab-workspace',
    '/run/cka-sandbox',
  ]) {
    assert.ok(
      readWriteTokens.has(requiredPath),
      `cka-simulator-ssm-tmpfs.conf ReadWritePaths= missing required path: ${requiredPath}`,
    );
  }

  // SBXSTAGE-01: /run/cka-simulator (0700 root:root) MUST NEVER be added to RuntimeDirectory=
  const runtimeDirLines = simDropIn
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^RuntimeDirectory=/.test(l));
  assert.deepEqual(
    runtimeDirLines,
    ['RuntimeDirectory=cka-sandbox'],
    'Drop-in must set strictly RuntimeDirectory=cka-sandbox',
  );
  for (const line of runtimeDirLines) {
    assert.doesNotMatch(
      line,
      /(?:^|[=\s/])cka-simulator(?:$|\s|\/)/i,
      `RuntimeDirectory= must NEVER include cka-simulator or /run/cka-simulator: ${line}`,
    );
  }
  assert.doesNotMatch(
    simDropIn,
    /^RuntimeDirectory=.*(?:\/run\/)?cka-simulator/im,
    'Drop-in must NEVER reference cka-simulator in RuntimeDirectory=',
  );

  const alloyUnit = readText('infra/grafana/ec2/cka-alloy.service');
  assert.doesNotMatch(alloyUnit, /^Before=.*cka-alloy-ssm-secrets\.service/m, 'cka-alloy.service must not create ordering cycle');

  const alloyInstaller = readText('infra/grafana/ec2/install-alloy-systemd.sh');
  assert.ok(
    alloyInstaller.includes('rm -f -- /etc/systemd/system/cka-alloy-ssm-secrets.service.d/override-ssm.conf'),
    'install-alloy-systemd.sh must remove stale override-ssm.conf drop-in (QA-35-04)',
  );

  const imdsUnit = readText('infra/ec2-ssm/cka-imds-isolation.service');
  for (const line of [
    'After=network-online.target docker.service',
    'PartOf=docker.service',
    'ExecStart=/usr/local/sbin/cka-imds-isolation.sh --apply',
    'WantedBy=multi-user.target docker.service',
  ]) {
    assert.ok(imdsUnit.includes(line), `cka-imds-isolation.service missing: ${line}`);
  }

  // Installer & cutover script invariants (SEC-35-01b + SEC-35-03b)
  const installerRaw = readText('infra/ec2-ssm/install-ec2-ssm-tmpfs.sh');
  for (const needle of [
    'aws accessanalyzer validate-policy',
    '--policy-type IDENTITY_POLICY',
    'AWS::IAM::AssumeRolePolicyDocument',
    'arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore',
    '--http-tokens required',
    '--http-put-response-hop-limit 1',
    '--http-protocol-ipv6 disabled',
    'HttpProtocolIpv6',
    'cka-imds-isolation.service',
    'cka-ssm-secrets.service',
    'http://127.0.0.1:5174/api/health',
    '--purge-ebs-secrets',
    'shred -u -z',
    'ETC_CKA_DIR="${CKA_SSM_ETC_CKA_DIR:-/etc/cka-simulator}"',
    'ETC_ALLOY_DIR="${CKA_SSM_ETC_ALLOY_DIR:-/etc/cka-alloy}"',
    'BACKUPS_DIR="${CKA_SSM_BACKUPS_DIR:-/var/backups/cka-simulator}"',
    'secure_purge_file "${ETC_CKA_DIR%/}/cka.env"',
    'secure_purge_file "${ETC_CKA_DIR%/}/api.env"',
    'secure_purge_file "${ETC_ALLOY_DIR%/}/alloy.env"',
    '"${BACKUPS_DIR%/}"/*.env.bak.*',
    '--mode rollback',
    'verify_sandbox_runtime_dir',
    'systemctl show -p RuntimeDirectory --value cka-simulator.service',
    'systemctl show -p PrivateTmp --value cka-simulator.service',
    'CKA_SANDBOX_RUNTIME_DIR=/run/cka-sandbox',
    'cka-sandbox',
  ]) {
    assert.ok(installerRaw.includes(needle), `install-ec2-ssm-tmpfs.sh missing required control: ${needle}`);
  }

  // Runbook doc checks (SEC-35-01c + SEC-35-02c + SEC-35-03a)
  const docRaw = readText('docs/ec2-ssm-parameter-store.md');
  for (const needle of [
    'AmazonSSMManagedInstanceCore',
    'HttpPutResponseHopLimit=1',
    'HttpProtocolIpv6=disabled',
    'DOCKER-USER',
    '169.254.169.254',
    'sudo -u cka',
    '/run/cka-simulator/cka.env',
    '/run/cka-alloy/alloy.env',
    '--purge-ebs-secrets',
    'CKA_LOCKSCREEN_ENABLED',
    'CKA_LOCKSCREEN_PASSPHRASE_HASH',
    'CKA_LOCKSCREEN_SIGNING_SECRET',
    'CKA_TRUST_PROXY=true',
    'UPSTASH_REDIS_REST_URL_PRODUCTION',
    'UPSTASH_REDIS_REST_TOKEN_PRODUCTION',
    '--cli-input-json',
    'file:///dev/stdin',
  ]) {
    assert.ok(docRaw.includes(needle), `docs/ec2-ssm-parameter-store.md missing section: ${needle}`);
  }
  assert.doesNotMatch(
    docRaw,
    /CKA_ADMIN_PASSPHRASE_HASH/,
    'docs/ec2-ssm-parameter-store.md must not reference misnamed CKA_ADMIN_PASSPHRASE_HASH',
  );
  assert.doesNotMatch(
    docRaw,
    /"--value",\s*val/,
    'docs/ec2-ssm-parameter-store.md must not pass secrets via --value argv',
  );
  assert.ok(docRaw.includes('--mode rollback'), 'docs/ec2-ssm-parameter-store.md must document --mode rollback');
}

// ---------------------------------------------------------------------------
// 7. QA-35-03 & QA-35-04: Executable installer tests (cutover ordering, auto-revert, rollback, zero /tmp leak)
// ---------------------------------------------------------------------------
{
  // 7a. QA-35-04: --mode aws-control-plane leaves ZERO leaked temp policy files in TMPDIR (success & error paths)
  for (const analyzerFail of [false, true]) {
    const { dir, binDir } = makeTempWorkspace('cka-installer-cp-');
    try {
      const isolatedTmp = path.join(dir, 'tmp');
      fs.mkdirSync(isolatedTmp, { recursive: true });
      writeExecutable(
        path.join(binDir, 'aws'),
        `#!/usr/bin/env python3
import json, sys

args = sys.argv[1:]
svc = args[0]
op = args[1] if len(args) > 1 else ""
if svc == "sts" and op == "get-caller-identity":
    print("999988887777")
elif svc == "accessanalyzer" and op == "validate-policy":
    findings = [{"findingType": "SECURITY_WARNING", "issueCode": "TEST_WARN"}] if ${analyzerFail ? 'True' : 'False'} else []
    print(json.dumps({"findings": findings}))
elif svc == "iam" and op in ("get-role", "get-policy", "get-instance-profile"):
    if op == "get-instance-profile" and "--query" in args:
        print("cka-simulator-ec2-ssm-role")
    sys.exit(0)
elif svc == "iam" and op == "list-policy-versions":
    print(json.dumps({"Versions": [{"VersionId": "v1", "IsDefaultVersion": True}]}))
elif svc == "iam":
    sys.exit(0)
elif svc == "ec2" and op == "describe-iam-instance-profile-associations":
    print(json.dumps({"IamInstanceProfileAssociations": []}))
elif svc == "ec2" and op == "describe-instances":
    q = args[args.index("--query") + 1]
    if "HttpTokens" in q:
        print("required")
    elif "HttpPutResponseHopLimit" in q:
        print("1")
    elif "HttpProtocolIpv6" in q:
        print("disabled")
elif svc == "ec2":
    sys.exit(0)
`,
      );

      const res = spawnSync(
        'bash',
        [INSTALLER_SCRIPT, '--mode', 'aws-control-plane', '--instance-id', 'i-0123456789abcdef0'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH}`,
            TMPDIR: isolatedTmp,
            CKA_SSM_IAM_PROPAGATION_SLEEP: '0',
          },
        },
      );
      if (analyzerFail) {
        assert.notEqual(res.status, 0, 'Access Analyzer SECURITY_WARNING must fail closed');
        assert.match(res.stderr, /IAM Access Analyzer blocked/);
      } else {
        assert.equal(res.status, 0, `aws-control-plane failed: ${res.stderr}`);
      }
      assert.deepEqual(
        fs.readdirSync(isolatedTmp),
        [],
        `Leaked temp IAM policy file(s) in TMPDIR (analyzerFail=${analyzerFail})!`,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 7b. QA-35-03 & SBXSTAGE-01: --mode host-install safe cutover ordering, sandbox RuntimeDirectory verification, auto-revert on failure, and --mode rollback
  const runHostHarness = ({
    ssmRestartFail = false,
    healthCode = '200',
    mode = 'host-install',
    hasLegacyEnv = true,
    preinstallDropin = false,
    runtimeDirValue = 'cka-sandbox',
    privateTmpValue = 'yes',
    environmentValue = 'CKA_SANDBOX_RUNTIME_DIR=/run/cka-sandbox',
    createSandboxDir = true,
    sandboxDirMode = 0o700,
  }) => {
    const { dir, binDir, runRoot } = makeTempWorkspace('cka-installer-host-');
    const sbinDir = path.join(dir, 'sbin');
    const systemdDir = path.join(dir, 'systemd');
    const etcCkaDir = path.join(dir, 'etc-cka');
    const etcAlloyDir = path.join(dir, 'etc-alloy');
    const backupsDir = path.join(dir, 'backups');
    const sysLog = path.join(dir, 'systemctl.log');
    fs.mkdirSync(sbinDir, { recursive: true });
    fs.mkdirSync(path.join(systemdDir, 'cka-simulator.service.d'), { recursive: true });
    fs.mkdirSync(etcCkaDir, { recursive: true });
    fs.mkdirSync(etcAlloyDir, { recursive: true });
    fs.mkdirSync(backupsDir, { recursive: true });
    if (hasLegacyEnv) {
      fs.writeFileSync(path.join(etcCkaDir, 'cka.env'), 'HOST=127.0.0.1\n', { mode: 0o600 });
    }
    if (preinstallDropin) {
      fs.writeFileSync(path.join(systemdDir, 'cka-simulator.service.d/ssm-tmpfs.conf'), '[Service]\nEnvironmentFile=/run/cka-simulator/cka.env\n');
    }

    installMockFindmnt(binDir, 'tmpfs');
    const v4State = path.join(dir, 'v4.json');
    const v6State = path.join(dir, 'v6.json');
    fs.writeFileSync(v4State, JSON.stringify({ chains: { FORWARD: [], 'DOCKER-USER': ['-j RETURN'], OUTPUT: ['-j ACCEPT'] } }));
    fs.writeFileSync(v6State, JSON.stringify({ chains: { FORWARD: [], 'DOCKER-USER': ['-j RETURN'], OUTPUT: ['-j ACCEPT'] } }));
    installMockIptables(binDir, 'iptables', v4State);
    installMockIptables(binDir, 'ip6tables', v6State);
    writeExecutable(path.join(binDir, 'aws'), '#!/usr/bin/env bash\nexit 0\n');
    writeExecutable(
      path.join(binDir, 'curl'),
      `#!/usr/bin/env bash\nprintf '%s' "${healthCode}"\n`,
    );
    writeExecutable(
      path.join(binDir, 'systemctl'),
      `#!/usr/bin/env python3
import os, subprocess, sys

log_path = ${JSON.stringify(sysLog)}
systemd_dir = ${JSON.stringify(systemdDir)}
run_root = ${JSON.stringify(runRoot)}
etc_cka_dir = ${JSON.stringify(etcCkaDir)}
sbin_dir = ${JSON.stringify(sbinDir)}
ssm_fail = ${ssmRestartFail ? 'True' : 'False'}
runtime_dir_val = ${JSON.stringify(runtimeDirValue)}
private_tmp_val = ${JSON.stringify(privateTmpValue)}
environment_val = ${JSON.stringify(environmentValue)}
create_sandbox_dir = ${createSandboxDir ? 'True' : 'False'}
sandbox_dir_mode = ${sandboxDirMode}

args = sys.argv[1:]
with open(log_path, "a", encoding="utf-8") as fh:
    fh.write(" ".join(args) + "\\n")

if args[:2] == ["enable", "--now"] and "cka-imds-isolation.service" in args:
    r = subprocess.run(["bash", os.path.join(sbin_dir, "cka-imds-isolation.sh"), "--apply"], check=False)
    sys.exit(r.returncode)
elif args == ["restart", "cka-ssm-secrets.service"]:
    if ssm_fail:
        sys.exit(1)
    cka_dir = os.path.join(run_root, "cka-simulator")
    os.makedirs(cka_dir, mode=0o700, exist_ok=True)
    os.chmod(cka_dir, 0o700)
    env_file = os.path.join(cka_dir, "cka.env")
    with open(env_file, "w", encoding="utf-8") as ef:
        ef.write("HOST=127.0.0.1\\n")
    os.chmod(env_file, 0o400)
    sys.exit(0)
elif args == ["restart", "cka-simulator.service"]:
    dropin = os.path.join(systemd_dir, "cka-simulator.service.d", "ssm-tmpfs.conf")
    if os.path.exists(dropin) and create_sandbox_dir:
        sbx_dir = os.path.join(run_root, "cka-sandbox")
        os.makedirs(sbx_dir, mode=sandbox_dir_mode, exist_ok=True)
        os.chmod(sbx_dir, sandbox_dir_mode)
    sys.exit(0)
elif args[:3] == ["show", "-p", "EnvironmentFiles"]:
    dropin = os.path.join(systemd_dir, "cka-simulator.service.d", "ssm-tmpfs.conf")
    if os.path.exists(dropin):
        print(os.path.join(run_root, "cka-simulator", "cka.env"))
    else:
        print(os.path.join(etc_cka_dir, "cka.env"))
    sys.exit(0)
elif args[:3] == ["show", "-p", "RuntimeDirectory"]:
    print(runtime_dir_val)
    sys.exit(0)
elif args[:3] == ["show", "-p", "PrivateTmp"]:
    print(private_tmp_val)
    sys.exit(0)
elif args[:3] == ["show", "-p", "Environment"]:
    print(environment_val)
    sys.exit(0)
sys.exit(0)
`,
    );

    const res = spawnSync(
      'bash',
      [INSTALLER_SCRIPT, '--mode', mode, '--health-timeout', '1'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          CKA_SSM_ALLOW_NON_ROOT_TEST: '1',
          CKA_SSM_SKIP_NETFILTER_SAVE: '1',
          CKA_SSM_SBIN_DIR: sbinDir,
          CKA_SSM_SYSTEMD_DIR: systemdDir,
          CKA_SSM_RUN_ROOT: runRoot,
          CKA_SSM_ETC_CKA_DIR: etcCkaDir,
          CKA_SSM_ETC_ALLOY_DIR: etcAlloyDir,
          CKA_SSM_BACKUPS_DIR: backupsDir,
        },
      },
    );
    return {
      dir,
      runRoot,
      res,
      dropinExists: fs.existsSync(path.join(systemdDir, 'cka-simulator.service.d/ssm-tmpfs.conf')),
      sysCalls: fs.existsSync(sysLog) ? fs.readFileSync(sysLog, 'utf8').trim().split('\n') : [],
    };
  };

  // Case 0: Happy-path --mode host-install verifies RuntimeDirectory=cka-sandbox (0700), PrivateTmp=yes, CKA_SANDBOX_RUNTIME_DIR, and untouched /run/cka-simulator
  {
    const out = runHostHarness({ healthCode: '200' });
    try {
      assert.equal(out.res.status, 0, `Happy-path host-install failed: ${out.res.stderr}`);
      assert.equal(out.dropinExists, true, 'ssm-tmpfs.conf must remain installed on successful host-install');
      assert.equal(
        fs.lstatSync(path.join(out.runRoot, 'cka-sandbox')).mode & 0o777,
        0o700,
        '/run/cka-sandbox must be 0700',
      );
      assert.equal(
        fs.lstatSync(path.join(out.runRoot, 'cka-simulator')).mode & 0o777,
        0o700,
        '/run/cka-simulator must remain 0700',
      );
      assert.equal(
        fs.lstatSync(path.join(out.runRoot, 'cka-simulator/cka.env')).mode & 0o777,
        0o400,
        '/run/cka-simulator/cka.env must remain 0400',
      );
    } finally {
      fs.rmSync(out.dir, { recursive: true, force: true });
    }
  }

  // Case A: SSM render fails -> ssm-tmpfs.conf MUST NOT be written
  {
    const out = runHostHarness({ ssmRestartFail: true });
    try {
      assert.notEqual(out.res.status, 0, 'host-install must fail when cka-ssm-secrets.service fails');
      assert.equal(out.dropinExists, false, 'ssm-tmpfs.conf must NOT be written before SSM render succeeds');
    } finally {
      fs.rmSync(out.dir, { recursive: true, force: true });
    }
  }

  // Case B: Cutover health check fails (HTTP 503) -> auto-reverts ssm-tmpfs.conf and restarts cka-simulator
  {
    const out = runHostHarness({ healthCode: '503' });
    try {
      assert.notEqual(out.res.status, 0, 'host-install must exit non-zero when health check fails');
      assert.equal(out.dropinExists, false, 'Auto-revert must remove ssm-tmpfs.conf after failed cutover health check');
      assert.match(out.res.stderr, /Auto-reverted cka-simulator\.service/);
      assert.ok(
        out.sysCalls.filter((c) => c === 'restart cka-simulator.service').length >= 2,
        'Auto-revert must restart cka-simulator.service back onto legacy env file',
      );
    } finally {
      fs.rmSync(out.dir, { recursive: true, force: true });
    }
  }

  // Case B2: Sandbox RuntimeDirectory / PrivateTmp / Environment / permissions verification fails closed + auto-reverts
  for (const tc of [
    {
      name: 'RuntimeDirectory includes forbidden cka-simulator',
      opts: { runtimeDirValue: 'cka-sandbox cka-simulator' },
      errPattern: /RuntimeDirectory mismatch/,
    },
    {
      name: 'RuntimeDirectory missing cka-sandbox',
      opts: { runtimeDirValue: '' },
      errPattern: /RuntimeDirectory mismatch/,
    },
    {
      name: 'PrivateTmp disabled',
      opts: { privateTmpValue: 'no' },
      errPattern: /PrivateTmp must remain 'yes'/,
    },
    {
      name: 'Environment missing CKA_SANDBOX_RUNTIME_DIR=/run/cka-sandbox',
      opts: { environmentValue: 'OTHER=1' },
      errPattern: /missing CKA_SANDBOX_RUNTIME_DIR=\/run\/cka-sandbox/,
    },
    {
      name: '/run/cka-sandbox directory missing',
      opts: { createSandboxDir: false },
      errPattern: /cka-sandbox must be a non-symlink tmpfs directory/,
    },
    {
      name: '/run/cka-sandbox loose permissions (0755)',
      opts: { sandboxDirMode: 0o755 },
      errPattern: /cka-sandbox must be mode 0700/,
    },
  ]) {
    const out = runHostHarness(tc.opts);
    try {
      assert.notEqual(out.res.status, 0, `Case '${tc.name}' must fail closed`);
      assert.match(out.res.stderr, tc.errPattern, `Case '${tc.name}' unexpected stderr: ${out.res.stderr}`);
      assert.equal(out.dropinExists, false, `Case '${tc.name}' must auto-revert ssm-tmpfs.conf`);
    } finally {
      fs.rmSync(out.dir, { recursive: true, force: true });
    }
  }

  // Case C: Explicit --mode rollback succeeds when legacy cka.env exists, fails closed when purged
  {
    const ok = runHostHarness({ mode: 'rollback', preinstallDropin: true, healthCode: '200' });
    try {
      assert.equal(ok.res.status, 0, `--mode rollback failed: ${ok.res.stderr}`);
      assert.equal(ok.dropinExists, false, '--mode rollback must remove ssm-tmpfs.conf');
      assert.match(ok.res.stdout, /Rollback complete/);
    } finally {
      fs.rmSync(ok.dir, { recursive: true, force: true });
    }

    const purged = runHostHarness({ mode: 'rollback', preinstallDropin: true, hasLegacyEnv: false });
    try {
      assert.notEqual(purged.res.status, 0, '--mode rollback must fail closed if legacy cka.env is missing');
      assert.equal(purged.dropinExists, true, '--mode rollback must not remove ssm-tmpfs.conf when legacy cka.env is missing');
    } finally {
      fs.rmSync(purged.dir, { recursive: true, force: true });
    }
  }
}

console.log(
  'All EC2 SSM Parameter Store -> tmpfs, lockscreen/invariant, pagination, fail-closed, IAM, systemd, rollback, and IPv4/IPv6 IMDS isolation tests passed.',
);
