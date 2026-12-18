#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ALLOWED_INSTALL_SCRIPT_PACKAGES,
  checkLockfileHygiene,
  checkLockfileHygieneFromDisk,
  evaluateLicensePolicy,
  extractPackageName,
  validateIntegrity,
  validateResolvedUrl,
} from './check-lockfile-hygiene.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'check-lockfile-hygiene.mjs');
const VALID_SHA512 = `sha512-${'A'.repeat(86)}==`;

function createValidFixture() {
  const rootManifest = {
    name: 'fixture-root',
    version: '1.0.0',
    private: true,
    workspaces: ['packages/*'],
    dependencies: {
      'node-pty': '^1.1.0',
      'dual-lib': '^1.0.0',
    },
    devDependencies: {
      'gpl-dev-tool': '^2.0.0',
    },
  };

  const workspaceManifests = [
    {
      key: 'packages/api',
      manifest: {
        name: '@fixture/api',
        version: '1.0.0',
        dependencies: {
          fastify: '^5.2.1',
        },
      },
    },
  ];

  const lockfile = {
    name: 'fixture-root',
    version: '1.0.0',
    lockfileVersion: 3,
    packages: {
      '': {
        name: 'fixture-root',
        version: '1.0.0',
        dependencies: {
          'node-pty': '^1.1.0',
          'dual-lib': '^1.0.0',
        },
        devDependencies: {
          'gpl-dev-tool': '^2.0.0',
        },
      },
      'packages/api': {
        name: '@fixture/api',
        version: '1.0.0',
        dependencies: {
          fastify: '^5.2.1',
        },
      },
      'node_modules/@fixture/api': {
        resolved: 'packages/api',
        link: true,
      },
      'node_modules/node-pty': {
        version: '1.1.0',
        resolved: 'https://registry.npmjs.org/node-pty/-/node-pty-1.1.0.tgz',
        integrity: VALID_SHA512,
        hasInstallScript: true,
        license: 'MIT',
      },
      'node_modules/dual-lib': {
        version: '1.0.0',
        resolved: 'https://registry.npmjs.org/dual-lib/-/dual-lib-1.0.0.tgz',
        integrity: VALID_SHA512,
        license: 'MIT OR GPL-3.0-only',
      },
      'node_modules/fastify': {
        version: '5.2.1',
        resolved: 'https://registry.npmjs.org/fastify/-/fastify-5.2.1.tgz',
        integrity: VALID_SHA512,
        license: 'MIT',
      },
      'node_modules/gpl-dev-tool': {
        version: '2.0.0',
        resolved: 'https://registry.npmjs.org/gpl-dev-tool/-/gpl-dev-tool-2.0.0.tgz',
        integrity: VALID_SHA512,
        dev: true,
        license: 'GPL-3.0-only',
      },
      'node_modules/wasm-parent': {
        version: '1.0.0',
        resolved: 'https://registry.npmjs.org/wasm-parent/-/wasm-parent-1.0.0.tgz',
        integrity: VALID_SHA512,
        dev: true,
        bundleDependencies: ['bundled-helper'],
        license: 'MIT',
      },
      'node_modules/wasm-parent/node_modules/bundled-helper': {
        version: '1.0.0',
        dev: true,
        inBundle: true,
        license: 'MIT',
      },
    },
  };

  return { rootManifest, workspaceManifests, lockfile };
}

test('valid lockfile passes all hygiene, provenance, install-script, and license checks', () => {
  const fixture = createValidFixture();
  const result = checkLockfileHygiene(fixture);
  assert.equal(result.ok, true, `Expected pass, got errors: ${result.errors.join('; ')}`);
  assert.equal(result.errors.length, 0);
  assert.equal(result.stats.checkedWorkspaces, 2);
  assert.equal(result.stats.checkedPackages, 6);
  assert.deepEqual(result.stats.installScriptPackages, [
    { key: 'node_modules/node-pty', name: 'node-pty' },
  ]);
});

test('live repository package.json and package-lock.json pass hygiene check', () => {
  const result = checkLockfileHygieneFromDisk(REPO_ROOT);
  assert.equal(result.ok, true, `Live repo failed hygiene check: ${result.errors.join('; ')}`);
  assert.ok(result.stats.checkedWorkspaces >= 4);
  assert.ok(result.stats.checkedPackages > 0);
});

test('rejects lockfileVersion < 3 and missing packages map', () => {
  const fixture = createValidFixture();
  fixture.lockfile.lockfileVersion = 2;
  const resV2 = checkLockfileHygiene(fixture);
  assert.equal(resV2.ok, false);
  assert.match(resV2.errors[0], /lockfileVersion/);

  const resNoPkgs = checkLockfileHygiene({
    ...fixture,
    lockfile: { lockfileVersion: 3 },
  });
  assert.equal(resNoPkgs.ok, false);
  assert.ok(resNoPkgs.errors.some((e) => /"packages" object/.test(e)));
});

test('rejects package.json vs package-lock.json dependency spec drift', () => {
  // Root version specifier drift
  const rootDrift = createValidFixture();
  rootDrift.rootManifest.dependencies['node-pty'] = '^1.2.0';
  const resRoot = checkLockfileHygiene(rootDrift);
  assert.equal(resRoot.ok, false);
  assert.ok(resRoot.errors.some((e) => /Workspace sync drift in root package\.json/.test(e)));

  // Workspace missing dependency in lockfile
  const wsMissing = createValidFixture();
  wsMissing.workspaceManifests[0].manifest.optionalDependencies = { 'extra-opt': '^1.0.0' };
  const resWs = checkLockfileHygiene(wsMissing);
  assert.equal(resWs.ok, false);
  assert.ok(resWs.errors.some((e) => /packages\/api\/package\.json \(optionalDependencies\)/.test(e)));

  // Stale dependency remaining in lockfile after removal from package.json
  const stale = createValidFixture();
  stale.lockfile.packages['packages/api'].dependencies.removed = '^1.0.0';
  const resStale = checkLockfileHygiene(stale);
  assert.equal(resStale.ok, false);
  assert.ok(resStale.errors.some((e) => /stale "removed"/.test(e)));
});

test('rejects non-npmjs registry URLs, git URLs, file URLs, and forged inBundle entries', () => {
  const badUrls = [
    'http://registry.npmjs.org/fastify/-/fastify-5.2.1.tgz',
    'https://evil.example.com/fastify/-/fastify-5.2.1.tgz',
    'git+https://github.com/evil/fastify.git#deadbeef',
    'github:evil/fastify',
    'file:../vendor/fastify',
    'https://registry.npmjs.org@evil.example.com/fastify-5.2.1.tgz',
    '',
  ];

  for (const resolved of badUrls) {
    const fixture = createValidFixture();
    fixture.lockfile.packages['node_modules/fastify'].resolved = resolved;
    const res = checkLockfileHygiene(fixture);
    assert.equal(res.ok, false, `Expected failure for resolved="${resolved}"`);
    assert.ok(res.errors.some((e) => /Provenance check failed/.test(e)));
  }

  // Disallowed symlink outside declared workspaces
  const badLink = createValidFixture();
  badLink.lockfile.packages['node_modules/sneaky-link'] = {
    resolved: '../outside-workspace',
    link: true,
  };
  const resLink = checkLockfileHygiene(badLink);
  assert.equal(resLink.ok, false);
  assert.ok(resLink.errors.some((e) => /Disallowed symlink package/.test(e)));

  // Forged top-level inBundle: true without verified enclosing parent
  const forgedBundle = createValidFixture();
  forgedBundle.lockfile.packages['node_modules/forged-bundle'] = {
    version: '1.0.0',
    inBundle: true,
    license: 'MIT',
  };
  const resForged = checkLockfileHygiene(forgedBundle);
  assert.equal(resForged.ok, false);
  assert.ok(resForged.errors.some((e) => /inBundle: true/.test(e)));
});

test('rejects missing, sha1, md5, sha256, and truncated integrity hashes', () => {
  const badIntegrities = [
    undefined,
    '',
    'sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk=',
    'md5-1B2M2Y8AsgTpgAmY7PhCfg==',
    `sha256-${'A'.repeat(43)}=`,
    'sha512-tooShort==',
    `${VALID_SHA512} sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk=`,
  ];

  for (const integrity of badIntegrities) {
    const fixture = createValidFixture();
    if (integrity === undefined) {
      delete fixture.lockfile.packages['node_modules/fastify'].integrity;
    } else {
      fixture.lockfile.packages['node_modules/fastify'].integrity = integrity;
    }
    const res = checkLockfileHygiene(fixture);
    assert.equal(res.ok, false, `Expected failure for integrity="${String(integrity)}"`);
    assert.ok(res.errors.some((e) => /Integrity check failed/.test(e)));
  }
});

test('rejects unauthorized hasInstallScript packages while allowing audited native addons', () => {
  for (const allowedPkg of ALLOWED_INSTALL_SCRIPT_PACKAGES) {
    const fixture = createValidFixture();
    fixture.lockfile.packages[`node_modules/${allowedPkg}`] = {
      version: '1.0.0',
      resolved: `https://registry.npmjs.org/${allowedPkg}/-/${allowedPkg}-1.0.0.tgz`,
      integrity: VALID_SHA512,
      hasInstallScript: true,
      license: 'MIT',
    };
    const res = checkLockfileHygiene(fixture);
    assert.equal(res.ok, true, `Expected allowlisted "${allowedPkg}" to pass`);
  }

  // Unauthorized unscoped package
  const badUnscoped = createValidFixture();
  badUnscoped.lockfile.packages['node_modules/sneaky-postinstall'] = {
    version: '1.0.0',
    resolved: 'https://registry.npmjs.org/sneaky-postinstall/-/sneaky-postinstall-1.0.0.tgz',
    integrity: VALID_SHA512,
    hasInstallScript: true,
    license: 'MIT',
  };
  const resUnscoped = checkLockfileHygiene(badUnscoped);
  assert.equal(resUnscoped.ok, false);
  assert.ok(resUnscoped.errors.some((e) => /Unauthorized install script.*sneaky-postinstall/.test(e)));

  // Unauthorized nested scoped package
  const badScoped = createValidFixture();
  badScoped.lockfile.packages['node_modules/fastify/node_modules/@evil/hook'] = {
    version: '1.0.0',
    resolved: 'https://registry.npmjs.org/@evil/hook/-/hook-1.0.0.tgz',
    integrity: VALID_SHA512,
    hasInstallScript: true,
    license: 'MIT',
  };
  const resScoped = checkLockfileHygiene(badScoped);
  assert.equal(resScoped.ok, false);
  assert.ok(resScoped.errors.some((e) => /Unauthorized install script.*@evil\/hook/.test(e)));
});

test('enforces runtime strong copyleft license gate while allowing dev tools and permissive dual licenses', () => {
  const deniedRuntimeLicenses = [
    'GPL',
    'GPL-2.0',
    'GPL-2.0-only',
    'GPL-3.0-only',
    'GPL-3.0-or-later',
    'AGPL-3.0-only',
    'AGPL-3.0-or-later',
    'MIT AND GPL-3.0-only',
    'GPL-2.0-only OR GPL-3.0-only',
    '(MIT OR GPL-3.0-only) AND AGPL-3.0-only',
    '(GPL-3.0-only OR Proprietary)',
    ['MIT', 'GPL-3.0-only'],
    { type: 'AGPL-3.0-or-later' },
  ];

  for (const license of deniedRuntimeLicenses) {
    const fixture = createValidFixture();
    fixture.lockfile.packages['node_modules/fastify'].license = license;
    const res = checkLockfileHygiene(fixture);
    assert.equal(res.ok, false, `Expected runtime license denial for ${JSON.stringify(license)}`);
    assert.ok(res.errors.some((e) => /Runtime license gate failed/.test(e)));
  }

  const allowedRuntimeLicenses = [
    'MIT',
    'Apache-2.0',
    'ISC',
    'BSD-3-Clause',
    'MIT OR GPL-3.0-only',
    '(MIT OR GPL-2.0-or-later)',
    'Apache-2.0 OR AGPL-3.0-only',
    'BSD-3-Clause OR GPL-3.0-or-later',
    'ISC OR GPL-2.0',
    'LGPL-3.0-only',
    'MPL-2.0',
    undefined,
  ];

  for (const license of allowedRuntimeLicenses) {
    const fixture = createValidFixture();
    if (license === undefined) {
      delete fixture.lockfile.packages['node_modules/fastify'].license;
    } else {
      fixture.lockfile.packages['node_modules/fastify'].license = license;
    }
    const res = checkLockfileHygiene(fixture);
    assert.equal(res.ok, true, `Expected runtime license pass for ${JSON.stringify(license)}, got: ${res.errors.join('; ')}`);
  }

  // dev: true and devOptional: true GPL/AGPL packages are permitted
  const devFixture = createValidFixture();
  devFixture.lockfile.packages['node_modules/agpl-dev-optional'] = {
    version: '1.0.0',
    resolved: 'https://registry.npmjs.org/agpl-dev-optional/-/agpl-dev-optional-1.0.0.tgz',
    integrity: VALID_SHA512,
    devOptional: true,
    license: 'AGPL-3.0-or-later',
  };
  assert.equal(checkLockfileHygiene(devFixture).ok, true);
});

test('helper utilities extract scoped/unscoped names and validate URLs/hashes/SPDX accurately', () => {
  assert.equal(extractPackageName('node_modules/fastify'), 'fastify');
  assert.equal(extractPackageName('node_modules/@xterm/xterm'), '@xterm/xterm');
  assert.equal(extractPackageName('node_modules/a/node_modules/@scope/pkg'), '@scope/pkg');
  assert.equal(extractPackageName('apps/web'), null);

  assert.equal(validateResolvedUrl('https://registry.npmjs.org/ws/-/ws-8.18.0.tgz').ok, true);
  assert.equal(validateResolvedUrl('http://registry.npmjs.org/ws/-/ws-8.18.0.tgz').ok, false);

  assert.equal(validateIntegrity(VALID_SHA512).ok, true);
  assert.equal(validateIntegrity('sha1-abc').ok, false);

  assert.equal(evaluateLicensePolicy('MIT OR GPL-3.0-only').allowed, true);
  assert.equal(evaluateLicensePolicy('GPL-3.0-only').allowed, false);
});

test('CLI exits 0 on valid repo and exits 1 on failing lockfile fixture', () => {
  const stdout = execFileSync(process.execPath, [CLI_PATH], { encoding: 'utf8' });
  assert.match(stdout, /Lockfile hygiene check PASSED/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cka-lockfile-hygiene-test-'));
  try {
    const fixture = createValidFixture();
    fixture.lockfile.packages['node_modules/fastify'].license = 'AGPL-3.0-only';
    fs.mkdirSync(path.join(tmpDir, 'packages', 'api'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify(fixture.rootManifest, null, 2));
    fs.writeFileSync(
      path.join(tmpDir, 'packages', 'api', 'package.json'),
      JSON.stringify(fixture.workspaceManifests[0].manifest, null, 2)
    );
    fs.writeFileSync(path.join(tmpDir, 'package-lock.json'), JSON.stringify(fixture.lockfile, null, 2));

    let failedWithCode = 0;
    let stderr = '';
    try {
      execFileSync(process.execPath, [CLI_PATH, '--root', tmpDir], { encoding: 'utf8', stdio: 'pipe' });
    } catch (error) {
      failedWithCode = error.status;
      stderr = String(error.stderr || '');
    }
    assert.equal(failedWithCode, 1);
    assert.match(stderr, /Runtime license gate failed/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
