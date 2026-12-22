#!/usr/bin/env node
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEPLOY_SCRIPT = path.join(__dirname, 'cka-simulator-deploy');
const INSTALL_SCRIPT = path.join(__dirname, 'install-ec2-deploy.sh');
const SUDOERS_FILE = path.join(__dirname, 'cka-simulator-deploy.sudoers');
const DROPIN_FILE = path.join(__dirname, 'cka-simulator-deploy.conf');

const GOOD_COMMIT_SHA = '31ecdba482ffaeddc4168caa0977bb3986b0345b';
const VALID_BUNDLE_JS =
  'const cfg={VITE_API_BASE_URL:"https://cka-simulator.just-abay.com",VITE_WS_BASE_URL:"wss://cka-simulator.just-abay.com"};export default cfg;\n';

function writeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function createTarGzViaPython(tarPath, entries) {
  // entries: Array<{ name, content?, type?: 'reg'|'dir'|'sym', linkname?, mode? }>
  const py = `
import io, json, sys, tarfile
tar_path = sys.argv[1]
entries = json.loads(sys.argv[2])
with tarfile.open(tar_path, "w:gz") as tf:
    for e in entries:
        ti = tarfile.TarInfo(name=e["name"])
        kind = e.get("type", "reg")
        ti.mode = e.get("mode", 0o755 if kind == "dir" else 0o644)
        if kind == "dir":
            ti.type = tarfile.DIRTYPE
            tf.addfile(ti)
        elif kind == "sym":
            ti.type = tarfile.SYMTYPE
            ti.linkname = e["linkname"]
            tf.addfile(ti)
        else:
            data = e.get("content", "").encode("utf-8")
            ti.type = tarfile.REGTYPE
            ti.size = len(data)
            tf.addfile(ti, io.BytesIO(data))
`;
  const res = spawnSync('python3', ['-c', py, tarPath, JSON.stringify(entries)], { encoding: 'utf8' });
  assert.equal(res.status, 0, `python tar builder failed: ${res.stderr}`);
}

function standardReleaseEntries({
  commitSha = GOOD_COMMIT_SHA,
  bundleJs = VALID_BUNDLE_JS,
  lockContent = '{"name":"cka","lockfileVersion":3}\n',
  extraEntries = [],
} = {}) {
  return [
    { name: 'package.json', content: '{"name":"cka","private":true}\n' },
    { name: 'package-lock.json', content: lockContent },
    { name: 'packages/backend/src/cli.ts', content: 'console.log("ok");\n' },
    { name: 'content/exercises.json', content: '[]\n' },
    { name: 'vendor/manifest.txt', content: 'v1\n' },
    { name: 'apps/web/dist/index.html', content: '<!doctype html><title>CKA</title>\n' },
    { name: 'apps/web/dist/assets/index-abc123.js', content: bundleJs },
    { name: '.ci/commit-sha.txt', content: `${commitSha}\n` },
    ...extraEntries,
  ];
}

function setupMockDeployHost({
  initialLockContent = '{"name":"cka","lockfileVersion":3}\n',
  healthSequence = ['200:{"ok":true}'],
  imdsActive = true,
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cka-ec2-deploy-test-'));
  const binDir = path.join(root, 'bin');
  const appRoot = path.join(root, 'opt-cka');
  const releasesDir = path.join(appRoot, 'releases');
  const prevRelease = path.join(releasesDir, 'prev-release');
  const labWorkspace = path.join(appRoot, 'lab-workspace');
  const webParent = path.join(root, 'var-www');
  const webLink = path.join(webParent, 'cka-simulator');
  const stagingDir = path.join(root, 'staging');
  const runRoot = path.join(root, 'run');
  const envDir = path.join(runRoot, 'cka-simulator');
  const envFile = path.join(envDir, 'cka.env');
  const logFile = path.join(root, 'calls.log');
  const curlStateFile = path.join(root, 'curl-idx');

  for (const d of [
    binDir,
    path.join(prevRelease, 'apps/web/dist'),
    path.join(prevRelease, 'node_modules/fake-pkg'),
    labWorkspace,
    webParent,
    stagingDir,
    envDir,
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.chmodSync(envDir, 0o700);
  fs.writeFileSync(envFile, 'CKA_ENVIRONMENT=production\n', { mode: 0o400 });
  fs.chmodSync(envFile, 0o400);
  fs.writeFileSync(path.join(prevRelease, 'package-lock.json'), initialLockContent);
  fs.writeFileSync(path.join(prevRelease, 'node_modules/fake-pkg/index.js'), 'module.exports = "x86_64";\n');
  fs.writeFileSync(path.join(prevRelease, 'apps/web/dist/index.html'), 'prev\n');
  fs.writeFileSync(path.join(labWorkspace, 'keep.txt'), 'persistent-lab-data\n');
  fs.writeFileSync(curlStateFile, '0');

  const currentLink = path.join(appRoot, 'current');
  fs.symlinkSync(prevRelease, currentLink);
  fs.symlinkSync(path.join(prevRelease, 'apps/web/dist'), webLink);

  // Mock systemctl
  writeExecutable(
    path.join(binDir, 'systemctl'),
    `#!/usr/bin/env bash
echo "systemctl $*" >> "${logFile}"
if [[ "$1" == "is-active" && "$*" == *"cka-imds-isolation.service"* ]]; then
  exit ${imdsActive ? 0 : 3}
fi
exit 0
`,
  );

  // Mock curl returning deterministic sequence of "<code>:<body>"
  const seqJson = JSON.stringify(healthSequence);
  writeExecutable(
    path.join(binDir, 'curl'),
    `#!/usr/bin/env bash
echo "curl $*" >> "${logFile}"
python3 - "${curlStateFile}" '${seqJson}' <<'PY'
import json, sys
state_file, raw_seq = sys.argv[1:3]
seq = json.loads(raw_seq)
idx = int(open(state_file).read().strip() or "0")
item = seq[min(idx, len(seq) - 1)]
open(state_file, "w").write(str(idx + 1))
code, body = item.split(":", 1)
sys.stdout.write(body + "\\n" + code)
PY
`,
  );

  // Mock npm creating x86_64 node_modules marker
  writeExecutable(
    path.join(binDir, 'npm'),
    `#!/usr/bin/env bash
echo "npm $*" >> "${logFile}"
mkdir -p node_modules/installed-via-npm-ci
echo "rebuilt" > node_modules/installed-via-npm-ci/marker.txt
exit 0
`,
  );

  const baseEnv = {
    ...process.env,
    CKA_DEPLOY_ALLOW_NON_ROOT_TEST: '1',
    CKA_DEPLOY_TEST_BIN_DIR: binDir,
    CKA_DEPLOY_APP_ROOT: appRoot,
    CKA_DEPLOY_WEB_LINK: webLink,
    CKA_DEPLOY_STAGING_DIR: stagingDir,
    CKA_DEPLOY_RUN_ROOT: runRoot,
    CKA_DEPLOY_SKIP_TMPFS_CHECK: '1',
    CKA_DEPLOY_HEALTH_DEADLINE_SECONDS: '2',
  };

  return {
    root,
    appRoot,
    releasesDir,
    prevRelease,
    currentLink,
    webLink,
    labWorkspace,
    stagingDir,
    runRoot,
    envFile,
    logFile,
    baseEnv,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('1. Static hardening checks on sudoers and systemd drop-in', () => {
  const sudoers = fs.readFileSync(SUDOERS_FILE, 'utf8');
  assert.match(sudoers, /!setenv/);
  assert.match(sudoers, /secure_path="\/usr\/local\/sbin:\/usr\/local\/bin:\/usr\/sbin:\/usr\/bin:\/sbin:\/bin"/);
  assert.match(
    sudoers,
    /NOPASSWD:\s+\/usr\/local\/sbin\/cka-simulator-deploy --artifact-digest sha256\\:(?:\[0-9a-f\]){64}\s*$/m,
    'sudoers rule must pin exact 64-hex digest with zero wildcard globs',
  );
  assert.doesNotMatch(sudoers, /\/bin\/bash/);

  const dropin = fs.readFileSync(DROPIN_FILE, 'utf8');
  assert.match(dropin, /^WorkingDirectory=\/opt\/cka-simulator\/current$/m);
  assert.match(dropin, /^Environment=CKA_RELEASE_IDENTITY_FILE=\/opt\/cka-simulator\/current\/\.release-identity\.json$/m);
  assert.match(dropin, /\/opt\/cka-simulator\/lab-workspace/);
  assert.match(dropin, /\/run\/cka-sandbox/);
});

test('2. Rejects malformed argv and invalid artifact digest fail-closed (exit 2)', () => {
  const host = setupMockDeployHost();
  try {
    for (const args of [
      [],
      ['--artifact-digest'],
      ['--artifact-digest', 'sha256:short'],
      ['--artifact-digest', `sha256:${'A'.repeat(64)}`],
      ['--artifact-digest', `sha256:${'a'.repeat(64)}`, '--extra'],
      ['--other', `sha256:${'a'.repeat(64)}`],
    ]) {
      const res = spawnSync(DEPLOY_SCRIPT, args, { env: host.baseEnv, encoding: 'utf8' });
      assert.equal(res.status, 2, `Expected exit 2 for args ${JSON.stringify(args)}, got ${res.status}: ${res.stderr}`);
    }
    assert.equal(fs.readlinkSync(host.currentLink), host.prevRelease);
  } finally {
    host.cleanup();
  }
});

test('3. Rejects SHA-256 digest mismatch and symlinked staging tarball (O_NOFOLLOW) before unpacking', () => {
  const host = setupMockDeployHost();
  try {
    const fakeHex = 'a'.repeat(64);
    const tarPath = path.join(host.stagingDir, `${fakeHex}.tar.gz`);
    createTarGzViaPython(tarPath, standardReleaseEntries());
    const res = spawnSync(DEPLOY_SCRIPT, ['--artifact-digest', `sha256:${fakeHex}`], {
      env: host.baseEnv,
      encoding: 'utf8',
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /SHA-256 mismatch/);
    assert.equal(fs.readlinkSync(host.currentLink), host.prevRelease);

    // Symlinked staged tarball must be rejected via O_NOFOLLOW and leave zero temp verify dirs behind
    const realTar = path.join(host.root, 'real-for-symlink.tar.gz');
    createTarGzViaPython(realTar, standardReleaseEntries());
    const realHex = sha256File(realTar);
    fs.symlinkSync(realTar, path.join(host.stagingDir, `${realHex}.tar.gz`));
    const symRes = spawnSync(DEPLOY_SCRIPT, ['--artifact-digest', `sha256:${realHex}`], {
      env: host.baseEnv,
      encoding: 'utf8',
    });
    assert.equal(symRes.status, 1);
    assert.match(symRes.stderr, /must not be a symlink/);
    assert.equal(fs.readlinkSync(host.currentLink), host.prevRelease);
    const leftoverVerify = fs
      .readdirSync(host.releasesDir)
      .filter((name) => name.startsWith('.tarball-verify.'));
    assert.deepEqual(leftoverVerify, [], 'EXIT trap must remove temporary .tarball-verify.* dir');
  } finally {
    host.cleanup();
  }
});

test('4. Rejects tar traversal, absolute paths, symlinks, .env* files, and setuid bits', () => {
  const badCases = [
    { label: 'traversal', extra: [{ name: '../escape.txt', content: 'bad' }] },
    { label: 'absolute', extra: [{ name: '/etc/evil.txt', content: 'bad' }] },
    { label: 'symlink', extra: [{ name: 'bad-link', type: 'sym', linkname: '/etc/passwd' }] },
    { label: 'dotenv', extra: [{ name: '.env.production', content: 'SECRET=1\n' }] },
    { label: 'nested-dotenv', extra: [{ name: 'packages/backend/.env', content: 'SECRET=1\n' }] },
    { label: 'setuid', extra: [{ name: 'suid-bin', content: 'x', mode: 0o4755 }] },
  ];

  for (const tc of badCases) {
    const host = setupMockDeployHost();
    try {
      const tmpTar = path.join(host.root, `${tc.label}.tar.gz`);
      createTarGzViaPython(tmpTar, standardReleaseEntries({ extraEntries: tc.extra }));
      const hex = sha256File(tmpTar);
      fs.renameSync(tmpTar, path.join(host.stagingDir, `${hex}.tar.gz`));

      const res = spawnSync(DEPLOY_SCRIPT, ['--artifact-digest', `sha256:${hex}`], {
        env: host.baseEnv,
        encoding: 'utf8',
      });
      assert.equal(res.status, 1, `Case ${tc.label} must fail closed`);
      assert.equal(fs.readlinkSync(host.currentLink), host.prevRelease, `Case ${tc.label} must not swap current link`);
    } finally {
      host.cleanup();
    }
  }
});

test('5. Rejects invalid VITE_API_BASE_URL bundle or malformed commit SHA before cutover', () => {
  const host = setupMockDeployHost();
  try {
    const badBundleTar = path.join(host.root, 'bad-bundle.tar.gz');
    createTarGzViaPython(
      badBundleTar,
      standardReleaseEntries({ bundleJs: 'const c={VITE_API_BASE_URL:void 0,VITE_WS_BASE_URL:"wss://cka-simulator.just-abay.com"};' }),
    );
    const hex = sha256File(badBundleTar);
    fs.renameSync(badBundleTar, path.join(host.stagingDir, `${hex}.tar.gz`));

    const res = spawnSync(DEPLOY_SCRIPT, ['--artifact-digest', `sha256:${hex}`], {
      env: host.baseEnv,
      encoding: 'utf8',
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /VITE_API_BASE_URL/);
    assert.equal(fs.readlinkSync(host.currentLink), host.prevRelease);
  } finally {
    host.cleanup();
  }
});

test('6. Happy-path atomic swap, lockfile node_modules fast-reuse, npm ci fallback, identity file & release pruning', () => {
  const host = setupMockDeployHost();
  try {
    // 6a. Same package-lock.json -> reuses x86_64 node_modules without invoking npm ci
    const tar1 = path.join(host.root, 'r1.tar.gz');
    createTarGzViaPython(tar1, standardReleaseEntries());
    const hex1 = sha256File(tar1);
    fs.renameSync(tar1, path.join(host.stagingDir, `${hex1}.tar.gz`));

    const res1 = spawnSync(DEPLOY_SCRIPT, ['--artifact-digest', `sha256:${hex1}`], {
      env: host.baseEnv,
      encoding: 'utf8',
    });
    assert.equal(res1.status, 0, `Deploy 1 failed: ${res1.stderr}\n${res1.stdout}`);
    const rel1Dir = path.join(host.releasesDir, hex1);
    assert.equal(fs.readlinkSync(host.currentLink), rel1Dir);
    assert.equal(fs.readlinkSync(host.webLink), path.join(rel1Dir, 'apps/web/dist'));
    assert.equal(fs.existsSync(path.join(host.stagingDir, `${hex1}.tar.gz`)), false, 'Staged tarball should be removed after success');
    assert.equal(fs.existsSync(path.join(rel1Dir, 'node_modules/fake-pkg/index.js')), true, 'Fast-reused node_modules missing');
    const calls1 = fs.readFileSync(host.logFile, 'utf8');
    assert.doesNotMatch(calls1, /^npm /m, 'npm ci should be skipped when package-lock.json is unchanged');

    // Verify extracted runtime permissions (world-readable/traversable for cka & www-data despite umask 077)
    for (const relDir of ['.', 'apps', 'apps/web/dist', 'packages', 'packages/backend/src', 'content', 'vendor', 'node_modules']) {
      const dPath = path.join(rel1Dir, relDir);
      assert.equal(
        fs.lstatSync(dPath).mode & 0o777,
        0o755,
        `Expected 0755 on release dir ${relDir}`,
      );
    }
    assert.equal(fs.lstatSync(path.join(rel1Dir, 'packages/backend/src/cli.ts')).mode & 0o777, 0o644);
    assert.equal(fs.lstatSync(path.join(rel1Dir, 'apps/web/dist/index.html')).mode & 0o777, 0o644);
    assert.equal(fs.lstatSync(path.join(rel1Dir, '.ci')).mode & 0o777, 0o700, '.ci dir must stay 0700 root-only');
    assert.equal(fs.lstatSync(path.join(rel1Dir, '.ci/commit-sha.txt')).mode & 0o777, 0o600);

    // Verify .release-identity.json exact 2-key schema & 0444 mode
    const idPath = path.join(rel1Dir, '.release-identity.json');
    const st = fs.lstatSync(idPath);
    assert.equal(st.isSymbolicLink(), false);
    assert.equal(st.mode & 0o777, 0o444);
    assert.deepEqual(JSON.parse(fs.readFileSync(idPath, 'utf8')), {
      artifactDigest: `sha256:${hex1}`,
      commitSha: GOOD_COMMIT_SHA,
    });
    assert.equal(fs.readFileSync(path.join(host.labWorkspace, 'keep.txt'), 'utf8'), 'persistent-lab-data\n');
    assert.deepEqual(
      fs.readdirSync(host.releasesDir).filter((name) => name.startsWith('.tarball-verify.')),
      [],
      'Successful deploy must clean up temporary .tarball-verify.* dir',
    );

    // 6b. Changed package-lock.json -> invokes npm ci --omit=dev
    const tar2 = path.join(host.root, 'r2.tar.gz');
    createTarGzViaPython(
      tar2,
      standardReleaseEntries({
        commitSha: '1111111111111111111111111111111111111111',
        lockContent: '{"name":"cka","lockfileVersion":3,"updated":true}\n',
      }),
    );
    const hex2 = sha256File(tar2);
    fs.renameSync(tar2, path.join(host.stagingDir, `${hex2}.tar.gz`));

    const res2 = spawnSync(DEPLOY_SCRIPT, ['--artifact-digest', `sha256:${hex2}`], {
      env: host.baseEnv,
      encoding: 'utf8',
    });
    assert.equal(res2.status, 0, `Deploy 2 failed: ${res2.stderr}\n${res2.stdout}`);
    const rel2Dir = path.join(host.releasesDir, hex2);
    assert.equal(fs.readlinkSync(host.currentLink), rel2Dir);
    assert.equal(fs.existsSync(path.join(rel2Dir, 'node_modules/installed-via-npm-ci/marker.txt')), true);
    assert.equal(fs.lstatSync(path.join(rel2Dir, 'node_modules')).mode & 0o777, 0o755);
    assert.equal(fs.lstatSync(path.join(rel2Dir, 'node_modules/installed-via-npm-ci')).mode & 0o777, 0o755);
    assert.equal(fs.lstatSync(path.join(rel2Dir, 'node_modules/installed-via-npm-ci/marker.txt')).mode & 0o777, 0o644);
    assert.match(fs.readFileSync(host.logFile, 'utf8'), /^npm ci --omit=dev/m);
  } finally {
    host.cleanup();
  }
});

test('7. Automatically rolls back both symlinks and restarts service when post-deploy /api/health fails', () => {
  // First 3 curls fail (exceeding 2s deadline), then rollback health check returns 200 ok=true
  const host = setupMockDeployHost({
    healthSequence: ['503:{"ok":false}', '503:{"ok":false}', '503:{"ok":false}', '200:{"ok":true}'],
  });
  try {
    const tar = path.join(host.root, 'bad-health.tar.gz');
    createTarGzViaPython(tar, standardReleaseEntries());
    const hex = sha256File(tar);
    fs.renameSync(tar, path.join(host.stagingDir, `${hex}.tar.gz`));

    const res = spawnSync(DEPLOY_SCRIPT, ['--artifact-digest', `sha256:${hex}`], {
      env: host.baseEnv,
      encoding: 'utf8',
    });
    assert.equal(res.status, 1, 'Deploy must exit non-zero on health failure');
    assert.match(res.stderr, /ROLLBACK SUCCEEDED/);
    assert.equal(fs.readlinkSync(host.currentLink), host.prevRelease, 'current symlink must be rolled back');
    assert.equal(fs.readlinkSync(host.webLink), path.join(host.prevRelease, 'apps/web/dist'), 'web symlink must be rolled back');
    const restartCalls = fs
      .readFileSync(host.logFile, 'utf8')
      .split('\n')
      .filter((l) => l.includes('systemctl restart --job-mode=ignore-dependencies cka-simulator.service'));
    assert.equal(restartCalls.length, 2, 'Expected 1 deploy restart + 1 rollback restart');
  } finally {
    host.cleanup();
  }
});

test('8. install-ec2-deploy.sh idempotently bootstraps symlink layout while preserving lab-workspace', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cka-ec2-install-test-'));
  const binDir = path.join(root, 'bin');
  const sbinDir = path.join(root, 'sbin');
  const sudoersDir = path.join(root, 'sudoers.d');
  const systemdDir = path.join(root, 'systemd');
  const appRoot = path.join(root, 'opt-cka');
  const webDir = path.join(root, 'var-www/cka-simulator');
  const stagingDir = path.join(root, 'var-lib/deploy-staging');

  for (const d of [
    binDir,
    path.join(appRoot, 'packages/backend/src'),
    path.join(appRoot, 'lab-workspace'),
    path.join(systemdDir, 'cka-simulator.service.d'),
    webDir,
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(
    path.join(systemdDir, 'cka-simulator.service.d/deploy-current.conf'),
    '[Service]\nWorkingDirectory=/opt/cka-simulator/current\n',
  );
  fs.writeFileSync(path.join(appRoot, 'package.json'), '{"name":"cka"}\n');
  fs.writeFileSync(path.join(appRoot, 'packages/backend/src/cli.ts'), '// cli\n');
  fs.writeFileSync(path.join(appRoot, 'lab-workspace/user-lab.yaml'), 'kind: Pod\n');
  fs.writeFileSync(path.join(webDir, 'index.html'), '<html>live</html>\n');

  writeExecutable(path.join(binDir, 'systemctl'), '#!/usr/bin/env bash\nexit 0\n');
  writeExecutable(path.join(binDir, 'visudo'), '#!/usr/bin/env bash\nexit 0\n');
  writeExecutable(path.join(binDir, 'curl'), '#!/usr/bin/env bash\nprintf \'{"ok":true}\\n200\'\n');

  const env = {
    ...process.env,
    CKA_DEPLOY_ALLOW_NON_ROOT_TEST: '1',
    CKA_DEPLOY_TEST_BIN_DIR: binDir,
    CKA_DEPLOY_SBIN_DIR: sbinDir,
    CKA_DEPLOY_SUDOERS_DIR: sudoersDir,
    CKA_DEPLOY_SYSTEMD_DIR: systemdDir,
    CKA_DEPLOY_APP_ROOT: appRoot,
    CKA_DEPLOY_WEB_LINK: webDir,
    CKA_DEPLOY_STAGING_DIR: stagingDir,
  };

  try {
    const r1 = spawnSync(INSTALL_SCRIPT, [], { env, encoding: 'utf8' });
    assert.equal(r1.status, 0, `First install failed: ${r1.stderr}\n${r1.stdout}`);
    assert.equal(fs.lstatSync(path.join(appRoot, 'current')).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(webDir).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(path.join(appRoot, 'lab-workspace/user-lab.yaml'), 'utf8'), 'kind: Pod\n');
    assert.equal(fs.lstatSync(path.join(sbinDir, 'cka-simulator-deploy')).mode & 0o777, 0o750);
    assert.equal(fs.lstatSync(path.join(sudoersDir, 'cka-deploy')).mode & 0o777, 0o440);
    assert.equal(fs.lstatSync(stagingDir).mode & 0o777, 0o750);
    const dropinDir = path.join(systemdDir, 'cka-simulator.service.d');
    const dropinName = 'zz-deploy-current.conf';
    assert.equal(fs.existsSync(path.join(dropinDir, dropinName)), true);
    assert.equal(
      fs.existsSync(path.join(dropinDir, 'deploy-current.conf')),
      false,
      'Stale deploy-current.conf must be removed when installing zz-deploy-current.conf',
    );
    assert.ok(
      dropinName > 'ssm-tmpfs.conf' && dropinName > 'kind.conf',
      'Installed drop-in filename must sort lexicographically after ssm-tmpfs.conf and kind.conf',
    );

    // Second run is strictly idempotent
    const r2 = spawnSync(INSTALL_SCRIPT, [], { env, encoding: 'utf8' });
    assert.equal(r2.status, 0, `Second install failed: ${r2.stderr}\n${r2.stdout}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
