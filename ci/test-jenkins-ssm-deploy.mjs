#!/usr/bin/env node
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const INSTALL_TOOLS_SCRIPT = path.join(ROOT_DIR, 'ci/install-jenkins-ssm-tools.sh');
const STAGE_ARTIFACT_SCRIPT = path.join(ROOT_DIR, 'ci/stage-release-artifact.sh');
const BUILD_BUNDLE_SCRIPT = path.join(ROOT_DIR, 'ci/build-release-bundle.sh');
const POST_DEPLOY_SMOKE_SCRIPT = path.join(ROOT_DIR, 'ci/post-deploy-smoke.sh');
const JENKINSFILE_PATH = path.join(ROOT_DIR, 'Jenkinsfile');

const TEST_SHA = '31ecdba482ffaeddc4168caa0977bb3986b0345b';
const TEST_INSTANCE = 'i-0123456789abcdef0';
const TEST_ACCOUNT = '123456789012';
const TEST_HEX64 = 'a'.repeat(64);

function runAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += String(c); });
    child.stderr.on('data', (c) => { stderr += String(c); });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function makeTempDir(prefix = 'cka-jenkins-ssm-deploy-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeBin(dir, name, content) {
  const full = path.join(dir, name);
  fs.writeFileSync(full, content, { mode: 0o755 });
  return full;
}

test('1. ci/install-jenkins-ssm-tools.sh: dry-run, pinned versions, SHA-256 & GPG key validation', () => {
  const tmp = makeTempDir();
  try {
    const pubkey = path.join(tmp, 'aws-cli.asc');
    fs.writeFileSync(pubkey, '-----BEGIN PGP PUBLIC KEY BLOCK-----\ntest\n-----END PGP PUBLIC KEY BLOCK-----\n', { mode: 0o600 });

    // Valid aarch64 dry-run
    const okRes = spawnSync('bash', [INSTALL_TOOLS_SCRIPT, '--dry-run'], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        TOOLS_ROOT: path.join(tmp, 'tools'),
        TARGET_ARCH: 'aarch64',
        AWS_CLI_VERSION: '2.27.50',
        AWS_CLI_SHA256: TEST_HEX64,
        AWS_CLI_GPG_PUBKEY_FILE: pubkey,
        SSM_PLUGIN_VERSION: '1.2.936.0',
        SSM_PLUGIN_SHA256: 'b'.repeat(64),
      },
    });
    assert.equal(okRes.status, 0, `Expected dry-run 0, got ${okRes.status}: ${okRes.stderr}`);
    assert.match(okRes.stdout, /AWS_CLI_URL=https:\/\/awscli\.amazonaws\.com\/awscli-exe-linux-aarch64-2\.27\.50\.zip/);
    assert.match(okRes.stdout, /SSM_PLUGIN_URL=https:\/\/s3\.amazonaws\.com\/session-manager-downloads\/plugin\/1\.2\.936\.0\/ubuntu_arm64\/session-manager-plugin\.deb/);
    assert.match(okRes.stdout, /AWS_CLI_GPG_FINGERPRINT=FB5DB77FD5C118B80511ADA8A6310ACC4672475C/);

    // Rejects floating 'latest' AWS CLI version
    const badVer = spawnSync('bash', [INSTALL_TOOLS_SCRIPT, '--dry-run'], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        TOOLS_ROOT: path.join(tmp, 'tools'),
        TARGET_ARCH: 'aarch64',
        AWS_CLI_VERSION: 'latest',
        AWS_CLI_SHA256: TEST_HEX64,
        AWS_CLI_GPG_PUBKEY_FILE: pubkey,
        SSM_PLUGIN_VERSION: '1.2.936.0',
        SSM_PLUGIN_SHA256: 'b'.repeat(64),
      },
    });
    assert.equal(badVer.status, 2);

    // Rejects missing / non-64-hex SHA-256
    const badSha = spawnSync('bash', [INSTALL_TOOLS_SCRIPT, '--dry-run'], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        TOOLS_ROOT: path.join(tmp, 'tools'),
        TARGET_ARCH: 'aarch64',
        AWS_CLI_VERSION: '2.27.50',
        AWS_CLI_SHA256: 'not-a-sha',
        AWS_CLI_GPG_PUBKEY_FILE: pubkey,
        SSM_PLUGIN_VERSION: '1.2.936.0',
        SSM_PLUGIN_SHA256: 'b'.repeat(64),
      },
    });
    assert.equal(badSha.status, 2);

    // Rejects symlinked GPG pubkey file
    const symKey = path.join(tmp, 'sym.asc');
    fs.symlinkSync(pubkey, symKey);
    const badKey = spawnSync('bash', [INSTALL_TOOLS_SCRIPT, '--dry-run'], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        TOOLS_ROOT: path.join(tmp, 'tools'),
        TARGET_ARCH: 'aarch64',
        AWS_CLI_VERSION: '2.27.50',
        AWS_CLI_SHA256: TEST_HEX64,
        AWS_CLI_GPG_PUBKEY_FILE: symKey,
        SSM_PLUGIN_VERSION: '1.2.936.0',
        SSM_PLUGIN_SHA256: 'b'.repeat(64),
      },
    });
    assert.equal(badKey.status, 2);

    // Rejects path traversal in TOOLS_ROOT
    const badRoot = spawnSync('bash', [INSTALL_TOOLS_SCRIPT, '--dry-run'], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        TOOLS_ROOT: '/var/jenkins_home/../tmp/tools',
        TARGET_ARCH: 'aarch64',
        AWS_CLI_VERSION: '2.27.50',
        AWS_CLI_SHA256: TEST_HEX64,
        AWS_CLI_GPG_PUBKEY_FILE: pubkey,
        SSM_PLUGIN_VERSION: '1.2.936.0',
        SSM_PLUGIN_SHA256: 'b'.repeat(64),
      },
    });
    assert.equal(badRoot.status, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('2. ci/build-release-bundle.sh: deterministic platform-independent tarball, exact 2-key provenance, rejects .env', () => {
  const tmp = makeTempDir();
  try {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, 'packages/backend/src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'apps/web/dist/assets'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'node_modules/fake'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"cka-simulator"}\n');
    fs.writeFileSync(path.join(repo, 'package-lock.json'), '{"lockfileVersion":3}\n');
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}\n');
    fs.writeFileSync(path.join(repo, 'packages/backend/src/cli.ts'), 'console.log("ok");\n');
    fs.writeFileSync(path.join(repo, 'apps/web/package.json'), '{"name":"@cka/web"}\n');
    fs.writeFileSync(
      path.join(repo, 'apps/web/dist/assets/index-abc.js'),
      'const c={VITE_API_BASE_URL:"https://cka-simulator.just-abay.com",VITE_WS_BASE_URL:"wss://cka-simulator.just-abay.com"};\n'
    );
    fs.writeFileSync(path.join(repo, 'packages/backend/.env.example'), 'EXAMPLE=1\n');
    fs.writeFileSync(path.join(repo, 'node_modules/fake/index.js'), 'should-not-pack');
    fs.writeFileSync(path.join(repo, '.git/HEAD'), 'ref: refs/heads/main\n');

    const bundle1 = path.join(tmp, 'b1.tar.gz');
    const prov1 = path.join(tmp, 'p1.json');
    const r1 = spawnSync('bash', [BUILD_BUNDLE_SCRIPT], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        GIT_COMMIT: TEST_SHA,
        RELEASE_REPO_ROOT: repo,
        RELEASE_BUNDLE_FILE: bundle1,
        ARTIFACT_PROVENANCE_FILE: prov1,
        COMMIT_SHA_FILE: path.join(tmp, 'commit1.txt'),
      },
    });
    assert.equal(r1.status, 0, `build-release-bundle failed: ${r1.stderr}`);

    // Re-running produces byte-identical digest (determinism)
    const bundle2 = path.join(tmp, 'b2.tar.gz');
    const prov2 = path.join(tmp, 'p2.json');
    const r2 = spawnSync('bash', [BUILD_BUNDLE_SCRIPT], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        GIT_COMMIT: TEST_SHA,
        RELEASE_REPO_ROOT: repo,
        RELEASE_BUNDLE_FILE: bundle2,
        ARTIFACT_PROVENANCE_FILE: prov2,
        COMMIT_SHA_FILE: path.join(tmp, 'commit2.txt'),
      },
    });
    assert.equal(r2.status, 0, `second build-release-bundle failed: ${r2.stderr}`);

    const p1 = JSON.parse(fs.readFileSync(prov1, 'utf8'));
    const p2 = JSON.parse(fs.readFileSync(prov2, 'utf8'));
    assert.deepEqual(Object.keys(p1).sort(), ['artifactDigest', 'commitSha']);
    assert.equal(p1.commitSha, TEST_SHA);
    assert.match(p1.artifactDigest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(p1.artifactDigest, p2.artifactDigest, 'Deterministic release bundle must yield identical sha256 digest');

    // Verify tarball excludes .git and node_modules and includes .ci/commit-sha.txt
    const tarList = spawnSync('tar', ['-tzf', bundle1], { encoding: 'utf8' });
    assert.equal(tarList.status, 0);
    assert.equal(tarList.stdout.includes('node_modules/'), false, 'Tarball must never include host node_modules');
    assert.equal(tarList.stdout.includes('.git/'), false, 'Tarball must never include .git');
    assert.equal(tarList.stdout.includes('.env'), false, 'Tarball must exclude all .env* files including nested .env.example');
    assert.equal(tarList.stdout.includes('.ci/commit-sha.txt'), true, 'Tarball must include .ci/commit-sha.txt');

    // Rejects workspace containing .env file
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=nope\n');
    const badEnvRes = spawnSync('bash', [BUILD_BUNDLE_SCRIPT], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        GIT_COMMIT: TEST_SHA,
        RELEASE_REPO_ROOT: repo,
        RELEASE_BUNDLE_FILE: path.join(tmp, 'b3.tar.gz'),
        ARTIFACT_PROVENANCE_FILE: path.join(tmp, 'p3.json'),
        COMMIT_SHA_FILE: path.join(tmp, 'commit3.txt'),
      },
    });
    assert.notEqual(badEnvRes.status, 0, 'Must refuse to package workspace with .env');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. ci/stage-release-artifact.sh: ED25519-pinned AWS-StartSSHSession flags, SHA-256 check, key shredding, fail-closed guards', () => {
  const tmp = makeTempDir();
  try {
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const sshLog = path.join(tmp, 'ssh-calls.json');
    const receivedBytes = path.join(tmp, 'received.bin');

    makeFakeBin(binDir, 'aws', '#!/usr/bin/env bash\nexit 0\n');
    makeFakeBin(binDir, 'session-manager-plugin', '#!/usr/bin/env bash\nexit 0\n');
    makeFakeBin(
      binDir,
      'ssh',
      `#!/usr/bin/env python3
import json, os, sys
data = sys.stdin.buffer.read()
with open(${JSON.stringify(receivedBytes)}, "wb") as fh:
    fh.write(data)
entry = {"argv": sys.argv[1:], "stdinLen": len(data)}
with open(${JSON.stringify(sshLog)}, "w", encoding="utf-8") as fh:
    json.dump(entry, fh)
sys.exit(0)
`
    );

    const bundle = path.join(tmp, 'release.tar.gz');
    const bundleContent = Buffer.from('immutable-tar-gz-payload-bytes');
    fs.writeFileSync(bundle, bundleContent, { mode: 0o600 });
    const digestHex = crypto.createHash('sha256').update(bundleContent).digest('hex');
    const digest = `sha256:${digestHex}`;

    const keyFile = path.join(tmp, 'id_ed25519');
    fs.writeFileSync(keyFile, 'FAKE-ED25519-KEY\n', { mode: 0o600 });
    const khFile = path.join(tmp, 'known_hosts');
    fs.writeFileSync(khFile, `${TEST_INSTANCE} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyMaterial\n`, { mode: 0o600 });

    const baseEnv = {
      PATH: `${binDir}:${process.env.PATH}`,
      RELEASE_BUNDLE_FILE: bundle,
      APPROVED_ARTIFACT_DIGEST: digest,
      AWS_REGION: 'ap-southeast-2',
      ALLOWED_AWS_REGION: 'ap-southeast-2',
      AWS_ACCOUNT_ID: TEST_ACCOUNT,
      ALLOWED_AWS_ACCOUNT_ID: TEST_ACCOUNT,
      SSM_INSTANCE_IDS: TEST_INSTANCE,
      ALLOWED_SSM_TARGETS: TEST_INSTANCE,
      SSM_SSH_KEY_FILE: keyFile,
      SSM_SSH_KNOWN_HOSTS_FILE: khFile,
      SSM_SSH_USER: 'ubuntu',
    };

    // Happy path: streams exact bytes with all hardened ED25519 AWS-StartSSHSession flags and shreds staged key
    const okRes = spawnSync('bash', [STAGE_ARTIFACT_SCRIPT], { encoding: 'utf8', env: baseEnv });
    assert.equal(okRes.status, 0, `stage-release-artifact failed: ${okRes.stderr}`);
    assert.deepEqual(fs.readFileSync(receivedBytes), bundleContent);

    const call = JSON.parse(fs.readFileSync(sshLog, 'utf8'));
    const argv = call.argv;
    assert.equal(argv.includes('StrictHostKeyChecking=yes'), true);
    assert.equal(argv.includes('HostKeyAlgorithms=ssh-ed25519'), true);
    assert.equal(argv.includes('GlobalKnownHostsFile=/dev/null'), true);
    assert.equal(argv.includes('BatchMode=yes'), true);
    assert.equal(argv.includes('IdentitiesOnly=yes'), true);
    assert.equal(argv.includes('ForwardAgent=no'), true);
    assert.equal(argv.includes('ForwardX11=no'), true);
    assert.equal(argv.includes('ClearAllForwardings=yes'), true);
    assert.equal(argv.includes('PermitLocalCommand=no'), true);
    assert.equal(argv.includes('PasswordAuthentication=no'), true);
    assert.equal(argv.includes('KbdInteractiveAuthentication=no'), true);
    assert.ok(argv.some((a) => a.includes('AWS-StartSSHSession') && a.includes('--region ap-southeast-2')));
    const keyIdx = argv.indexOf('-i');
    assert.ok(keyIdx >= 0);
    assert.equal(fs.existsSync(argv[keyIdx + 1]), false, 'Staged SSH key must be shredded/unlinked on EXIT');

    // Digest mismatch fails closed BEFORE invoking ssh
    const badDigest = spawnSync('bash', [STAGE_ARTIFACT_SCRIPT], {
      encoding: 'utf8',
      env: { ...baseEnv, APPROVED_ARTIFACT_DIGEST: `sha256:${'0'.repeat(64)}` },
    });
    assert.equal(badDigest.status, 1);

    // World-readable SSH key fails closed with exit 2
    const looseKey = path.join(tmp, 'loose_key');
    fs.writeFileSync(looseKey, 'FAKE\n', { mode: 0o644 });
    const badMode = spawnSync('bash', [STAGE_ARTIFACT_SCRIPT], {
      encoding: 'utf8',
      env: { ...baseEnv, SSM_SSH_KEY_FILE: looseKey },
    });
    assert.equal(badMode.status, 2);

    // Symlinked release bundle fails closed with exit 2
    const symBundle = path.join(tmp, 'sym.tar.gz');
    fs.symlinkSync(bundle, symBundle);
    const badSym = spawnSync('bash', [STAGE_ARTIFACT_SCRIPT], {
      encoding: 'utf8',
      env: { ...baseEnv, RELEASE_BUNDLE_FILE: symBundle },
    });
    assert.equal(badSym.status, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. ci/post-deploy-smoke.sh: EXPECT_LOCKSCREEN_423 mode verifies /api/health, Bearer /api/release-identity, and 423 fail-closed gate', async () => {
  const tmp = makeTempDir();
  const seenAuthHeaders = [];
  let lockscreenSessionsStatus = 423;
  const server = http.createServer((req, res) => {
    if (req.url === '/api/release-identity') {
      seenAuthHeaders.push(req.headers.authorization || '');
      if (req.headers.authorization === 'Bearer test-release-token-32bytes-000001') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ artifactDigest: `sha256:${TEST_HEX64}`, commitSha: TEST_SHA }));
        return;
      }
      res.writeHead(401);
      res.end();
      return;
    }
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, exercises: 34 }));
      return;
    }
    if (req.url === '/api/lockscreen/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ enabled: true, unlocked: false }));
      return;
    }
    if (req.url === '/api/sessions') {
      res.writeHead(lockscreenSessionsStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'LOCKSCREEN_REQUIRED' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const addr = await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address()));
  });

  try {
    // Wrap curl in a tiny local bin that rewrites https://cka-smoke.example -> http://127.0.0.1:<port>
    // so ci/runtime-policy.mjs strictly enforces https:// while the test stays 100% loopback.
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const realCurl = spawnSync('which', ['curl'], { encoding: 'utf8' }).stdout.trim();
    makeFakeBin(
      binDir,
      'curl',
      `#!/usr/bin/env python3
import os, subprocess, sys
port = ${addr.port}
args = [a.replace("https://cka-smoke.example", f"http://127.0.0.1:{port}") for a in sys.argv[1:]]
stdin_data = None
if "--config" in args:
    idx = args.index("--config")
    if idx + 1 < len(args) and args[idx + 1] == "-":
        stdin_data = sys.stdin.read().replace("https://cka-smoke.example", f"http://127.0.0.1:{port}")
p = subprocess.run([${JSON.stringify(realCurl)}] + args, input=stdin_data, text=True if stdin_data is not None else False)
sys.exit(p.returncode)
`
    );

    const attestation = path.join(tmp, 'deployed-release.json');
    fs.writeFileSync(
      attestation,
      JSON.stringify({
        commandId: 'ssh-session-1234',
        transport: 'ssh-session',
        instanceIds: [TEST_INSTANCE],
        commitSha: TEST_SHA,
        artifactDigest: `sha256:${TEST_HEX64}`,
      })
    );

    const smokeEnv = {
      PATH: `${binDir}:${process.env.PATH}`,
      APP_BASE_URL: 'https://cka-smoke.example',
      RELEASE_IDENTITY_URL: 'https://cka-smoke.example/api/release-identity',
      RELEASE_IDENTITY_TOKEN: 'test-release-token-32bytes-000001',
      AUTH_SMOKE_URL: 'https://cka-smoke.example/api/lockscreen/status',
      JOB_SMOKE_URL: 'https://cka-smoke.example/api/health',
      WSS_TICKET_URL: 'https://cka-smoke.example/api/sessions/smoke/terminal-ticket',
      WSS_SMOKE_URL: 'wss://cka-smoke.example/ws/terminal',
      WSS_ORIGIN: 'https://cka-smoke.example',
      WSS_REFERER: 'https://cka-smoke.example/',
      DEPLOY_ENV: 'production',
      POST_DEPLOY_SMOKE: 'true',
      EXPECT_LOCKSCREEN_423: 'true',
      GIT_COMMIT: TEST_SHA,
      APPROVED_ARTIFACT_DIGEST: `sha256:${TEST_HEX64}`,
      DEPLOY_ATTESTATION_FILE: attestation,
    };

    const okSmoke = await runAsync('bash', [POST_DEPLOY_SMOKE_SCRIPT], { cwd: ROOT_DIR, env: smokeEnv });
    assert.equal(okSmoke.status, 0, `Expected lockscreen smoke pass, got ${okSmoke.status}: ${okSmoke.stderr}\n${okSmoke.stdout}`);
    assert.match(okSmoke.stdout, /Lock Screen 423 gates passed/);
    assert.deepEqual(seenAuthHeaders, ['Bearer test-release-token-32bytes-000001']);

    // Fails closed if /api/sessions returns 200 instead of 423 (lockscreen regression!)
    lockscreenSessionsStatus = 200;
    const badLock = await runAsync('bash', [POST_DEPLOY_SMOKE_SCRIPT], { cwd: ROOT_DIR, env: smokeEnv });
    assert.notEqual(badLock.status, 0, 'Smoke must fail closed if Lock Screen stops returning 423');
    assert.match(badLock.stderr, /expected HTTP 423/);

    // Fails closed if RELEASE_IDENTITY_TOKEN is wrong (401)
    lockscreenSessionsStatus = 423;
    const badToken = await runAsync('bash', [POST_DEPLOY_SMOKE_SCRIPT], {
      cwd: ROOT_DIR,
      env: { ...smokeEnv, RELEASE_IDENTITY_TOKEN: 'wrong-token' },
    });
    assert.notEqual(badToken.status, 0, 'Smoke must fail closed on 401 from /api/release-identity');
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. Jenkinsfile SSM-DEPLOY-02..06 invariants: branch=main 2-tap gate, post-gate credentials, unmodified deploy-ssm.sh', () => {
  const jf = fs.readFileSync(JENKINSFILE_PATH, 'utf8');

  // Stage 5 gates BOTH PRs AND branch == main with ENABLE_SSM_DEPLOY=true
  const stage5Idx = jf.indexOf("stage('Owner Preview Approval Gate')");
  const artifactIdx = jf.indexOf("stage('Build immutable release artifact (deploy or migration)')");
  const migrationIdx = jf.indexOf("stage('Validate and trigger Neon migration (explicit target)')");
  const stage7Idx = jf.indexOf("stage('AWS SSM deploy from main (explicit opt-in)')");
  const stage8Idx = jf.indexOf("stage('Post-deploy smoke gates (prod SSM / opt-in)')");
  assert.ok(stage5Idx > 0 && artifactIdx > stage5Idx && migrationIdx > artifactIdx && stage7Idx > migrationIdx && stage8Idx > stage7Idx);

  const stage5Block = jf.slice(stage5Idx, stage7Idx);
  assert.match(stage5Block, /env\.FLOW_MODE == 'branch'[\s\S]*?env\.HEAD_BRANCH == 'main'[\s\S]*?env\.EFFECTIVE_ENABLE_SSM_DEPLOY == 'true'/);
  assert.match(stage5Block, /env\.OWNER_DEPLOY_APPROVED = 'true'/);

  // Stage 7 requires OWNER_DEPLOY_APPROVED == 'true'
  const stage7Block = jf.slice(stage7Idx, stage8Idx);
  assert.match(stage7Block, /env\.OWNER_DEPLOY_APPROVED == 'true'/);

  // ALL Production AWS/SSH/smoke credential IDs appear strictly AFTER Stage 5 (SSMSSH-05 / SSM-DEPLOY-02)
  const beforeStage7 = jf.slice(0, stage7Idx);
  for (const credId of [
    'aws-prod-ssm-refresh',
    'prod-ec2-instance-id',
    'prod-aws-account-id',
    'prod-ec2-ssm-ssh-key',
    'prod-ec2-ssm-known-hosts',
    'release-identity-token',
    'wss-session-cookie',
  ]) {
    assert.equal(beforeStage7.includes(credId), false, `Credential '${credId}' must NEVER be bound before Stage 7`);
    assert.equal(jf.slice(stage7Idx).includes(credId), true, `Credential '${credId}' must be bound in Stage 7/8`);
  }

  // Zero hardcoded EC2 instance IDs or Groovy secret interpolations in Jenkinsfile
  assert.doesNotMatch(jf, /i-[0-9a-f]{8,17}/, 'Jenkinsfile must not hardcode a real EC2 instance ID');
  assert.doesNotMatch(jf, /\$\{env\.PROD_EC2_INSTANCE_ID\}|\$\{env\.PROD_AWS_ACCOUNT_ID\}/, 'Must not Groovy-interpolate secret credential vars into withEnv');
  const artifactBlock = jf.slice(artifactIdx, migrationIdx);
  assert.match(artifactBlock, /\.\/ci\/build-release-bundle\.sh/);
  assert.match(stage7Block, /\.\/ci\/stage-release-artifact\.sh/);
  assert.match(stage7Block, /\.\/ci\/deploy-ssm\.sh/);

  // Security hardening checks (#67): --proto-redir '=https' on curl & zero sudo /bin/bash in ci/deploy-ssm.sh
  const installScript = fs.readFileSync(INSTALL_TOOLS_SCRIPT, 'utf8');
  const curlLines = installScript.split('\n').filter((l) => l.trim().startsWith('curl '));
  assert.ok(curlLines.length >= 3, 'Expected >= 3 curl downloads in install-jenkins-ssm-tools.sh');
  for (const line of curlLines) {
    assert.ok(line.includes("--proto '=https'"), `curl line missing --proto '=https': ${line}`);
    assert.ok(line.includes("--proto-redir '=https'"), `curl line missing --proto-redir '=https': ${line}`);
  }
  const deployScript = fs.readFileSync(path.join(ROOT_DIR, 'ci/deploy-ssm.sh'), 'utf8');
  assert.equal(deployScript.includes('sudo -n /bin/bash'), false, 'ci/deploy-ssm.sh must not invoke sudo -n /bin/bash');
  assert.ok(deployScript.includes('exec sudo -n /usr/local/sbin/cka-simulator-deploy --artifact-digest'), 'ci/deploy-ssm.sh must invoke cka-simulator-deploy directly');
});

test('6. Track D Neon Auth wiring is optional, HTTPS-only, and secret-free', () => {
  const jf = fs.readFileSync(JENKINSFILE_PATH, 'utf8');
  const deployScript = fs.readFileSync(path.join(ROOT_DIR, 'ci/deploy-ssm.sh'), 'utf8');

  assert.match(jf, /PROD_NEON_AUTH_URL/);
  assert.match(jf, /VITE_NEON_AUTH_URL=\$\{neonAuthUrl\}/);
  assert.match(deployScript, /VITE_NEON_AUTH_URL/);
  assert.match(deployScript, /parsed\.scheme != "https"/);
  assert.doesNotMatch(deployScript, /NEON_AUTH_(?:SECRET|TOKEN|PASSWORD)|VITE_NEON_AUTH_(?:SECRET|TOKEN|PASSWORD)/i);
  assert.doesNotMatch(jf, /neonAuthUrl.*(?:secret|token|password)/i);

  // Existing API/WS production requirements remain mandatory and unchanged.
  assert.match(deployScript, /VITE_API_BASE_URL:\?production requires compile-time/);
  assert.match(deployScript, /VITE_WS_BASE_URL:\?production requires compile-time/);
});
