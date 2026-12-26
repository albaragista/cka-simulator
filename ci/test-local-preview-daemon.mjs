import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  backupPrimarySqliteDb,
  createPreviewDeployer,
  createPreviewServer,
  filterPreviewEnvContent,
  prepareDatabaseEnvironment,
  resolveHookToken,
  syncPreviewEnvFile,
  validateDeployPayload,
  validateHookToken,
  validateListenHost,
  validateListenPort,
  verifyBearerToken,
} from './local-preview-daemon.mjs';

const TEST_TOKEN = 'test-local-preview-hook-token-0000000000';
const SHA_PR = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_DEV = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function makeTempDir(prefix = 'cka-local-preview-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sendHttpRequest({ port, method = 'GET', pathname = '/', headers = {}, body = undefined }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: pathname,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

async function runTests() {
  // 1. Loopback-only host validation & port/token fail-closed validation
  for (const goodHost of ['127.0.0.1', '::1', 'localhost', '']) {
    assert.ok(validateListenHost(goodHost));
  }
  for (const badHost of ['0.0.0.0', '::', '192.168.1.10', '10.0.0.1', 'example.com', 'host.docker.internal']) {
    assert.throws(() => validateListenHost(badHost), /Refusing to bind non-loopback host/);
  }
  assert.throws(
    () => createPreviewServer({ host: '0.0.0.0', port: 0, allowZeroPort: true, hookToken: TEST_TOKEN }),
    /Refusing to bind non-loopback host/
  );

  assert.equal(validateListenPort('15175'), 15175);
  assert.equal(validateListenPort('0', { allowZero: true }), 0);
  assert.throws(() => validateListenPort('0'), /Invalid LOCAL_PREVIEW_PORT/);
  assert.throws(() => validateListenPort('70000'), /Invalid LOCAL_PREVIEW_PORT/);
  assert.throws(() => validateListenPort('abc'), /Invalid LOCAL_PREVIEW_PORT/);

  assert.equal(validateHookToken(TEST_TOKEN), TEST_TOKEN);
  assert.throws(() => validateHookToken(''), /LOCAL_PREVIEW_HOOK_TOKEN is required/);
  assert.throws(() => validateHookToken('short-token-under-32-chars'), /at least 32/);
  assert.throws(() => validateHookToken(`${'x'.repeat(20)} ${'y'.repeat(20)}`), /at least 32/);

  // resolveHookToken supports LOCAL_PREVIEW_HOOK_TOKEN_FILE as fallback
  {
    const tmp = makeTempDir();
    try {
      const tokenPath = path.join(tmp, 'hook.token');
      fs.writeFileSync(tokenPath, `${TEST_TOKEN}\n`, { mode: 0o600 });
      assert.equal(resolveHookToken({ LOCAL_PREVIEW_HOOK_TOKEN_FILE: tokenPath }), TEST_TOKEN);
      assert.throws(() => resolveHookToken({ LOCAL_PREVIEW_HOOK_TOKEN_FILE: path.join(tmp, 'missing.token') }));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 2. Constant-time Bearer token check
  assert.equal(verifyBearerToken(`Bearer ${TEST_TOKEN}`, TEST_TOKEN), true);
  assert.equal(verifyBearerToken(`Bearer ${TEST_TOKEN}extra`, TEST_TOKEN), false);
  assert.equal(verifyBearerToken('Bearer short', TEST_TOKEN), false);
  assert.equal(verifyBearerToken(`Basic ${TEST_TOKEN}`, TEST_TOKEN), false);
  assert.equal(verifyBearerToken('', TEST_TOKEN), false);
  assert.equal(verifyBearerToken(undefined, TEST_TOKEN), false);

  // 3. Input validation (CWE-78 / strict schema)
  assert.deepEqual(validateDeployPayload({ mode: 'pr-preview', sha: SHA_PR }), { mode: 'pr-preview', sha: SHA_PR });
  assert.deepEqual(validateDeployPayload({ mode: 'post-merge' }), { mode: 'post-merge', sha: '' });
  assert.deepEqual(validateDeployPayload({ mode: 'rollback-development', sha: SHA_DEV }), { mode: 'rollback-development', sha: SHA_DEV });

  for (const badPayload of [
    null,
    [],
    {},
    { mode: 'pr-preview' },
    { mode: 'pr-preview', sha: 'not-a-sha' },
    { mode: 'pr-preview', sha: SHA_PR.toUpperCase() },
    { mode: 'pr-preview', sha: `${SHA_PR}; rm -rf /` },
    { mode: 'pr-preview', sha: `${SHA_PR}$(id)` },
    { mode: 'unknown-mode', sha: SHA_PR },
    { mode: 'post-merge; id' },
    { mode: 'post-merge', sha: 'short' },
    { mode: 'post-merge', extra: 'disallowed' },
  ]) {
    assert.throws(() => validateDeployPayload(badPayload), `Expected payload ${JSON.stringify(badPayload)} to fail`);
  }

  // 4. Live loopback HTTP server: auth, methods, content-type, payload limit, 404, healthz, queue serialization
  {
    const order = [];
    let releaseFirstDeploy;
    const firstDeployStarted = new Promise((resolve) => {
      releaseFirstDeploy = resolve;
    });
    let unblockFirstDeploy;
    const firstDeployGate = new Promise((resolve) => {
      unblockFirstDeploy = resolve;
    });

    const state = { activeMode: null, activeSha: null, busy: false };
    const stubDeployer = {
      getState: () => ({ ...state }),
      setBusy: (b) => { state.busy = Boolean(b); },
      deploy: async ({ mode, sha }) => {
        order.push(`start:${mode}`);
        if (mode === 'pr-preview') {
          releaseFirstDeploy();
          await firstDeployGate;
          state.activeMode = mode;
          state.activeSha = sha;
          order.push(`end:${mode}`);
          return {
            ok: true,
            mode,
            sha,
            localWebUrl: 'http://localhost:5173',
            localApiHealthUrl: 'http://localhost:5174/api/health',
          };
        }
        state.activeMode = mode;
        state.activeSha = SHA_DEV;
        order.push(`end:${mode}`);
        return {
          ok: true,
          mode,
          sha: SHA_DEV,
          localWebUrl: 'http://localhost:5173',
          localApiHealthUrl: 'http://localhost:5174/api/health',
        };
      },
    };

    const serverInstance = createPreviewServer({
      host: '127.0.0.1',
      port: 0,
      allowZeroPort: true,
      hookToken: TEST_TOKEN,
      deployer: stubDeployer,
    });
    const addr = await serverInstance.listen();
    const port = addr.port;

    try {
      // GET /healthz before deploy
      const health0 = await sendHttpRequest({ port, method: 'GET', pathname: '/healthz' });
      assert.equal(health0.status, 200);
      assert.deepEqual(health0.json, {
        ok: true,
        activeMode: null,
        activeSha: null,
        busy: false,
        tunnelStatus: 'inactive',
        tunnelUrl: null,
      });
      assert.equal(health0.text.includes(TEST_TOKEN), false);

      // 404 on unknown route
      const notFound = await sendHttpRequest({ port, method: 'GET', pathname: '/unknown' });
      assert.equal(notFound.status, 404);

      // 405 on wrong method
      const badMethodHealth = await sendHttpRequest({ port, method: 'POST', pathname: '/healthz' });
      assert.equal(badMethodHealth.status, 405);
      const badMethodDeploy = await sendHttpRequest({ port, method: 'GET', pathname: '/v1/preview-deploy' });
      assert.equal(badMethodDeploy.status, 405);

      // 401 on missing, wrong, and different-length token
      for (const authHeader of [undefined, 'Bearer wrong', `Bearer ${TEST_TOKEN}x`, 'Basic abc']) {
        const res = await sendHttpRequest({
          port,
          method: 'POST',
          pathname: '/v1/preview-deploy',
          headers: {
            'Content-Type': 'application/json',
            ...(authHeader ? { Authorization: authHeader } : {}),
          },
          body: JSON.stringify({ mode: 'post-merge' }),
        });
        assert.equal(res.status, 401);
        assert.equal(res.json.error, 'UNAUTHORIZED');
      }

      // 415 on wrong Content-Type
      const wrongCt = await sendHttpRequest({
        port,
        method: 'POST',
        pathname: '/v1/preview-deploy',
        headers: {
          Authorization: `Bearer ${TEST_TOKEN}`,
          'Content-Type': 'text/plain',
        },
        body: JSON.stringify({ mode: 'post-merge' }),
      });
      assert.equal(wrongCt.status, 415);

      // 413 on oversized payload (> 4096 bytes)
      const oversized = await sendHttpRequest({
        port,
        method: 'POST',
        pathname: '/v1/preview-deploy',
        headers: {
          Authorization: `Bearer ${TEST_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mode: 'post-merge', pad: 'a'.repeat(5000) }),
      });
      assert.equal(oversized.status, 413);

      // 400 on malformed JSON and invalid payload
      const malformed = await sendHttpRequest({
        port,
        method: 'POST',
        pathname: '/v1/preview-deploy',
        headers: {
          Authorization: `Bearer ${TEST_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: '{not-json',
      });
      assert.equal(malformed.status, 400);

      const badInput = await sendHttpRequest({
        port,
        method: 'POST',
        pathname: '/v1/preview-deploy',
        headers: {
          Authorization: `Bearer ${TEST_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mode: 'pr-preview', sha: 'bad;id' }),
      });
      assert.equal(badInput.status, 400);

      // Serialized queue test: pr-preview + rollback-development run sequentially
      const req1 = sendHttpRequest({
        port,
        method: 'POST',
        pathname: '/v1/preview-deploy',
        headers: {
          Authorization: `Bearer ${TEST_TOKEN}`,
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify({ mode: 'pr-preview', sha: SHA_PR }),
      });
      await firstDeployStarted;

      const healthBusy = await sendHttpRequest({ port, method: 'GET', pathname: '/healthz' });
      assert.equal(healthBusy.status, 200);
      assert.equal(healthBusy.json.busy, true);

      const req2 = sendHttpRequest({
        port,
        method: 'POST',
        pathname: '/v1/preview-deploy',
        headers: {
          Authorization: `Bearer ${TEST_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mode: 'rollback-development' }),
      });

      // Give req2 a tick to enqueue; it must NOT start before req1 finishes.
      await new Promise((r) => setTimeout(r, 25));
      assert.deepEqual(order, ['start:pr-preview']);

      unblockFirstDeploy();
      const [res1, res2] = await Promise.all([req1, req2]);
      assert.equal(res1.status, 200);
      assert.equal(res1.json.mode, 'pr-preview');
      assert.equal(res1.json.sha, SHA_PR);
      assert.equal(res2.status, 200);
      assert.equal(res2.json.mode, 'rollback-development');
      assert.equal(res2.json.sha, SHA_DEV);
      assert.deepEqual(order, [
        'start:pr-preview',
        'end:pr-preview',
        'start:rollback-development',
        'end:rollback-development',
      ]);

      const healthAfter = await sendHttpRequest({ port, method: 'GET', pathname: '/healthz' });
      assert.deepEqual(healthAfter.json, {
        ok: true,
        activeMode: 'rollback-development',
        activeSha: SHA_DEV,
        busy: false,
        tunnelStatus: 'inactive',
        tunnelUrl: null,
      });
    } finally {
      await serverInstance.close();
    }
  }

  // 5. SQLite backup snapshot retention & WAL-consistent snapshot via node:sqlite (keeps newest 5, mode 0o600)
  {
    const tmp = makeTempDir();
    try {
      const primaryRepoDir = path.join(tmp, 'primary');
      const worktreeDir = path.join(tmp, 'worktree');
      const dbBackupsDir = path.join(tmp, 'backups');
      fs.mkdirSync(path.join(primaryRepoDir, '.cka'), { recursive: true });
      fs.mkdirSync(path.join(worktreeDir, '.cka'), { recursive: true });

      // Create a WAL-mode SQLite DB and insert rows without closing/checkpointing so rows reside in -wal.
      const primaryDbPath = path.join(primaryRepoDir, '.cka', 'simulator.db');
      const writer = new DatabaseSync(primaryDbPath);
      try {
        writer.exec('PRAGMA journal_mode = WAL;');
        writer.exec('CREATE TABLE study_notes (id INTEGER PRIMARY KEY, note TEXT NOT NULL);');
        writer.exec("INSERT INTO study_notes (note) VALUES ('checkpointed-seed');");
        writer.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        // Now insert rows that stay uncheckpointed inside simulator.db-wal while writer remains open.
        writer.exec("INSERT INTO study_notes (note) VALUES ('wal-only-row-1'), ('wal-only-row-2');");
        assert.equal(fs.existsSync(`${primaryDbPath}-wal`), true, 'Expected active -wal file with uncheckpointed rows');
        assert.ok(fs.statSync(`${primaryDbPath}-wal`).size > 0, 'Expected non-empty -wal file');

        // Seed stale sidecars next to the sandbox DB path to verify they are removed before atomic rename.
        const sandboxDbPath = path.join(worktreeDir, '.cka', 'simulator.db');
        fs.writeFileSync(`${sandboxDbPath}-wal`, 'stale-wal-garbage');
        fs.writeFileSync(`${sandboxDbPath}-shm`, 'stale-shm-garbage');

        let t = Date.parse('2026-01-01T00:00:00.000Z');
        const created = [];
        let latestBackupPath = '';
        for (let i = 0; i < 7; i += 1) {
          t += 1000;
          const p = backupPrimarySqliteDb({
            primaryRepoDir,
            dbBackupsDir,
            now: () => new Date(t),
          });
          latestBackupPath = p;
          created.push(path.basename(p));
          const mode = fs.statSync(p).mode & 0o777;
          assert.equal(mode, 0o600, 'SQLite backup file must have mode 0o600');
        }

        const remaining = fs.readdirSync(dbBackupsDir).sort();
        assert.equal(remaining.length, 5, 'Should retain at most 5 newest SQLite backups');
        assert.deepEqual(remaining, created.slice(2));

        // Verify the WAL-consistent backup contains the uncheckpointed WAL-resident rows.
        const backupDb = new DatabaseSync(latestBackupPath, { readOnly: true });
        try {
          const backupNotes = backupDb.prepare('SELECT note FROM study_notes ORDER BY id').all().map((r) => r.note);
          assert.deepEqual(backupNotes, ['checkpointed-seed', 'wal-only-row-1', 'wal-only-row-2']);
        } finally {
          backupDb.close();
        }

        // Verify prepareDatabaseEnvironment (pr-preview) produces a self-contained WAL-consistent sandbox DB (0600)
        // and removes stale -wal/-shm sidecars before atomic rename.
        const prep = prepareDatabaseEnvironment({
          mode: 'pr-preview',
          primaryRepoDir,
          worktreeDir,
          baseEnv: { PATH: process.env.PATH, CKA_PUBLIC_MODE: 'true', LOCAL_PREVIEW_HOOK_TOKEN: TEST_TOKEN },
        });
        assert.equal(prep.dbPath, sandboxDbPath);
        assert.equal(prep.childEnv.CKA_DB_PATH, sandboxDbPath);
        assert.equal(prep.childEnv.CKA_PUBLIC_MODE, undefined);
        assert.equal(prep.childEnv.CKA_PREVIEW_AUTH_BYPASS, 'true');
        assert.equal(prep.childEnv.CKA_ENVIRONMENT, 'preview');
        assert.equal(prep.childEnv.CKA_PREVIEW_MOCK_RUNNER, 'true');
        assert.equal(prep.childEnv.CKA_PREVIEW_RUNNER_SIGNING_SECRET.length, 64);
        assert.equal(prep.childEnv.CKA_PREVIEW_CALLBACK_SIGNING_SECRET.length, 64);
        assert.notEqual(prep.childEnv.CKA_PREVIEW_RUNNER_SIGNING_SECRET, prep.childEnv.CKA_PREVIEW_CALLBACK_SIGNING_SECRET);
        assert.equal(prep.childEnv.LOCAL_PREVIEW_HOOK_TOKEN, undefined);
        assert.equal(fs.statSync(sandboxDbPath).mode & 0o777, 0o600);
        assert.equal(fs.existsSync(`${sandboxDbPath}-wal`), false, 'Stale sandbox -wal sidecar must be removed');
        assert.equal(fs.existsSync(`${sandboxDbPath}-shm`), false, 'Stale sandbox -shm sidecar must be removed');

        // pr-preview forces CKA_PREVIEW_AUTH_BYPASS='true' even when baseEnv sets it to 'false'
        const prepOverride = prepareDatabaseEnvironment({
          mode: 'pr-preview',
          primaryRepoDir,
          worktreeDir,
          baseEnv: { PATH: process.env.PATH, CKA_PREVIEW_AUTH_BYPASS: 'false' },
        });
        assert.equal(prepOverride.childEnv.CKA_PREVIEW_AUTH_BYPASS, 'true');
        assert.equal(prepOverride.childEnv.CKA_ENVIRONMENT, 'preview');
        assert.equal(prepOverride.childEnv.CKA_PREVIEW_MOCK_RUNNER, 'true');

        // post-merge and rollback-development completely delete CKA_PREVIEW_AUTH_BYPASS even when inherited as 'true'
        const prepPostMerge = prepareDatabaseEnvironment({
          mode: 'post-merge',
          primaryRepoDir,
          worktreeDir,
          baseEnv: { PATH: process.env.PATH, CKA_PREVIEW_AUTH_BYPASS: 'true' },
        });
        assert.equal('CKA_PREVIEW_AUTH_BYPASS' in prepPostMerge.childEnv, false);

        const prepRollback = prepareDatabaseEnvironment({
          mode: 'rollback-development',
          primaryRepoDir,
          worktreeDir,
          baseEnv: { PATH: process.env.PATH, CKA_PREVIEW_AUTH_BYPASS: 'true' },
        });
        assert.equal('CKA_PREVIEW_AUTH_BYPASS' in prepRollback.childEnv, false);

        const sandboxDb = new DatabaseSync(sandboxDbPath, { readOnly: true });
        try {
          const sandboxNotes = sandboxDb.prepare('SELECT note FROM study_notes ORDER BY id').all().map((r) => r.note);
          assert.deepEqual(sandboxNotes, ['checkpointed-seed', 'wal-only-row-1', 'wal-only-row-2']);
        } finally {
          sandboxDb.close();
        }
      } finally {
        writer.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 5b. .env filtering & atomic 0600 sync strips overriding & token keys while preserving normal/OAuth config
  {
    const tmp = makeTempDir();
    try {
      const primaryEnvPath = path.join(tmp, 'primary.env');
      const worktreeEnvPath = path.join(tmp, 'worktree.env');
      const rawEnv = [
        '# Local config comment',
        'DUMMY_CONFIG=local-only',
        'CKA_AUTH_ALLOWED_EMAILS=owner@example.com',
        'CKA_DB_PATH=/Users/abay/primary/.cka/simulator.db',
        '  export   CKA_DB_PATH="/override/path.db"',
        'CKA_PUBLIC_MODE=true',
        'export CKA_PUBLIC_MODE=1',
        'CKA_PREVIEW_AUTH_BYPASS=true',
        "export CKA_PREVIEW_AUTH_BYPASS='true'",
        '  export   CKA_PREVIEW_AUTH_BYPASS="true"',
        `LOCAL_PREVIEW_HOOK_TOKEN=${TEST_TOKEN}`,
        'LOCAL_PREVIEW_HOOK_TOKEN_FILE=/tmp/hook.token',
        '  export LOCAL_PREVIEW_HOOK_TOKEN_ALT=placeholder-val',
        'CKA_ENVIRONMENT=production',
        'export CKA_PREVIEW_MOCK_RUNNER=false',
        'CKA_PREVIEW_RUNNER_SIGNING_SECRET=inherited-runner-secret',
        'CKA_PREVIEW_CALLBACK_SIGNING_SECRET=inherited-callback-secret',
        'CKA_GOOGLE_CLIENT_ID=dummy-client-id',
        '',
      ].join('\n');
      fs.writeFileSync(primaryEnvPath, rawEnv, { mode: 0o600 });

      const filtered = filterPreviewEnvContent(rawEnv);
      assert.equal(filtered.includes('CKA_DB_PATH'), false);
      assert.equal(filtered.includes('CKA_PUBLIC_MODE'), false);
      assert.equal(filtered.includes('CKA_PREVIEW_AUTH_BYPASS'), false);
      assert.equal(filtered.includes('CKA_ENVIRONMENT'), false);
      assert.equal(filtered.includes('CKA_PREVIEW_MOCK_RUNNER'), false);
      assert.equal(filtered.includes('CKA_PREVIEW_RUNNER_SIGNING_SECRET'), false);
      assert.equal(filtered.includes('CKA_PREVIEW_CALLBACK_SIGNING_SECRET'), false);
      assert.equal(filtered.includes('LOCAL_PREVIEW_HOOK_TOKEN'), false);
      assert.match(filtered, /DUMMY_CONFIG=local-only/);
      assert.match(filtered, /CKA_AUTH_ALLOWED_EMAILS=owner@example\.com/);
      assert.match(filtered, /CKA_GOOGLE_CLIENT_ID=dummy-client-id/);

      assert.equal(syncPreviewEnvFile(primaryEnvPath, worktreeEnvPath, { tunnelEnabled: false }), true);
      assert.equal(fs.statSync(worktreeEnvPath).mode & 0o777, 0o600);
      const synced = fs.readFileSync(worktreeEnvPath, 'utf8');
      assert.equal(synced, filtered);
      assert.equal(synced.includes('CKA_PREVIEW_AUTH_BYPASS'), false);

      // If primary .env is removed, syncPreviewEnvFile removes stale worktree .env
      fs.unlinkSync(primaryEnvPath);
      assert.equal(syncPreviewEnvFile(primaryEnvPath, worktreeEnvPath), false);
      assert.equal(fs.existsSync(worktreeEnvPath), false);

      // SEC-44-02: tunnelEnabled=true strips ALL CKA_LOCKSCREEN_* (incl. CKA_LOCKSCREEN_ENABLED), CKA_TERMINAL_ADMIN_*, and CKA_PREVIEW_AUTH_BYPASS
      const tunnelRawEnv = [
        'KEEP_APP=yes',
        'CKA_PREVIEW_AUTH_BYPASS=true',
        "export CKA_PREVIEW_AUTH_BYPASS='true'",
        'CKA_LOCKSCREEN_ENABLED=true',
        'CKA_LOCKSCREEN_TTL_SECONDS=3600',
        'CKA_LOCKSCREEN_PASSPHRASE_HASH=scrypt$placeholder',
        'CKA_LOCKSCREEN_SIGNING_SECRET=placeholder',
        'CKA_TERMINAL_ADMIN_PASSPHRASE_HASH=scrypt$placeholder',
        'CKA_TERMINAL_ADMIN_ENABLED=true',
        'CKA_TERMINAL_SANDBOX_MODE=host',
        'CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH=scrypt$placeholder',
        '',
      ].join('\n');
      const tunnelFiltered = filterPreviewEnvContent(tunnelRawEnv, { tunnelEnabled: true });
      assert.match(tunnelFiltered, /^KEEP_APP=yes$/m);
      assert.match(tunnelFiltered, /^CKA_TERMINAL_SANDBOX_MODE=container$/m);
      for (const forbidden of [
        'CKA_PREVIEW_AUTH_BYPASS',
        'CKA_LOCKSCREEN_ENABLED',
        'CKA_LOCKSCREEN_TTL_SECONDS',
        'CKA_LOCKSCREEN_PASSPHRASE_HASH',
        'CKA_LOCKSCREEN_SIGNING_SECRET',
        'CKA_TERMINAL_ADMIN_PASSPHRASE_HASH',
        'CKA_TERMINAL_ADMIN_ENABLED',
        'CKA_TERMINAL_SANDBOX_MODE=host',
        'CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH',
      ]) {
        assert.equal(tunnelFiltered.includes(forbidden), false, `Expected '${forbidden}' stripped when tunnelEnabled=true`);
      }
      fs.writeFileSync(primaryEnvPath, tunnelRawEnv, { mode: 0o600 });
      assert.equal(syncPreviewEnvFile(primaryEnvPath, worktreeEnvPath, { tunnelEnabled: true }), true);
      const tunnelSynced = fs.readFileSync(worktreeEnvPath, 'utf8');
      assert.equal(tunnelSynced, tunnelFiltered);
      assert.equal(tunnelSynced.includes('CKA_PREVIEW_AUTH_BYPASS'), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 6. Full deployer lifecycle: stop-before-backup, --force checkout, WAL snapshot, .env stripping, pr-preview -> post-merge -> rollback-development + 502
  {
    const tmp = makeTempDir();
    try {
      const primaryRepoDir = path.join(tmp, 'primary');
      const previewRootDir = path.join(tmp, 'preview-root');
      const worktreeDir = path.join(previewRootDir, 'worktree');
      const dbBackupsDir = path.join(previewRootDir, 'db-backups');

      fs.mkdirSync(path.join(primaryRepoDir, '.cka'), { recursive: true });
      const primaryDbPath = path.join(primaryRepoDir, '.cka', 'simulator.db');
      const seedDb = new DatabaseSync(primaryDbPath);
      seedDb.exec('PRAGMA journal_mode = WAL;');
      seedDb.exec('CREATE TABLE progress (id INTEGER PRIMARY KEY, label TEXT NOT NULL);');
      seedDb.exec("INSERT INTO progress (label) VALUES ('primary-row-1');");
      seedDb.close();

      fs.writeFileSync(
        path.join(primaryRepoDir, '.env'),
        [
          'DUMMY_CONFIG=local-only',
          'CKA_AUTH_ALLOWED_EMAILS=owner@example.com',
          'CKA_DB_PATH=/should/be/stripped.db',
          'export CKA_PUBLIC_MODE=true',
          'CKA_PREVIEW_AUTH_BYPASS=true',
          "export CKA_PREVIEW_AUTH_BYPASS='true'",
          'CKA_ENVIRONMENT=production',
          'CKA_PREVIEW_MOCK_RUNNER=false',
          'CKA_PREVIEW_RUNNER_SIGNING_SECRET=inherited-runner-secret',
          'CKA_PREVIEW_CALLBACK_SIGNING_SECRET=inherited-callback-secret',
          `LOCAL_PREVIEW_HOOK_TOKEN=${TEST_TOKEN}`,
          '',
        ].join('\n'),
        { mode: 0o600 }
      );

      const execCalls = [];
      const spawnCalls = [];
      const killCalls = [];
      let backupsExistingWhenStaleKilled = null;
      let nextPid = 42000;
      let staleLsofPids = ['51111'];
      let healthMode = 'healthy';
      let currentChildEmitter = null;

      const execFileAsync = async (cmd, args, opts = {}) => {
        execCalls.push({ cmd, args, cwd: opts.cwd, env: opts.env });
        assert.equal(opts.env?.LOCAL_PREVIEW_HOOK_TOKEN, undefined, 'Hook token must never be passed to child commands');

        if (cmd === 'git' && args.includes('worktree') && args.includes('add')) {
          fs.mkdirSync(worktreeDir, { recursive: true });
          fs.writeFileSync(path.join(worktreeDir, '.git'), 'gitdir: ../primary/.git/worktrees/worktree\n');
          fs.writeFileSync(path.join(worktreeDir, 'package-lock.json'), '{"lockfileVersion":3}\n');
          return { stdout: '', stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === 'origin/development') {
          return { stdout: `${SHA_DEV}\n`, stderr: '' };
        }
        if (cmd === 'npm' && args[0] === 'ci') {
          fs.mkdirSync(path.join(worktreeDir, 'node_modules'), { recursive: true });
          return { stdout: '', stderr: '' };
        }
        if (cmd === 'lsof') {
          if (staleLsofPids.length === 0) {
            const err = new Error('no listeners');
            err.code = 1;
            throw err;
          }
          return { stdout: `${staleLsofPids.join('\n')}\n`, stderr: '' };
        }
        return { stdout: '', stderr: '' };
      };

      const spawnImpl = (cmd, args, opts) => {
        const emitter = new EventEmitter();
        emitter.pid = nextPid++;
        emitter.unref = () => {};
        currentChildEmitter = emitter;
        spawnCalls.push({ cmd, args, opts, pid: emitter.pid });
        assert.equal(opts.shell, false, 'spawn must never invoke a shell');
        assert.equal(opts.detached, true, 'run.sh must be spawned detached');
        assert.equal(opts.env.LOCAL_PREVIEW_HOOK_TOKEN, undefined, 'Hook token must be stripped from run.sh env');
        if (healthMode === 'early-exit') {
          setImmediate(() => emitter.emit('exit', 1, null));
        }
        return emitter;
      };

      const killImpl = (pid, signal) => {
        killCalls.push({ pid, signal });
        if (pid === 51111) {
          backupsExistingWhenStaleKilled = fs.existsSync(dbBackupsDir)
            ? fs.readdirSync(dbBackupsDir).filter((n) => n.endsWith('.bak')).length
            : 0;
          staleLsofPids = [];
        }
        if (currentChildEmitter && pid === -currentChildEmitter.pid) {
          currentChildEmitter.emit('exit', 0, signal);
        }
      };

      const fetchImpl = async (url) => {
        if (healthMode === 'healthy') {
          return { status: 200 };
        }
        if (healthMode === 'early-exit') {
          throw new Error('connect ECONNREFUSED');
        }
        if (healthMode === 'web-down' && String(url).includes(':5173')) {
          return { status: 503 };
        }
        return { status: 200 };
      };

      const deployer = createPreviewDeployer({
        primaryRepoDir,
        previewRootDir,
        readyTimeoutMs: 120,
        stopGraceMs: 50,
        healthPollMs: 10,
        baseEnv: {
          PATH: process.env.PATH,
          CKA_PUBLIC_MODE: 'true',
          CKA_PREVIEW_AUTH_BYPASS: 'true',
          LOCAL_PREVIEW_HOOK_TOKEN: TEST_TOKEN,
        },
        execFileAsync,
        spawnImpl,
        killImpl,
        fetchImpl,
        sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
      });

      // 6a. pr-preview: stopExistingPreview before backup, --force checkout, WAL-consistent isolated DB, filtered .env 0600
      const prRes = await deployer.deploy({ mode: 'pr-preview', sha: SHA_PR });
      assert.deepEqual(prRes, {
        ok: true,
        mode: 'pr-preview',
        sha: SHA_PR,
        localWebUrl: 'http://localhost:5173',
        localApiHealthUrl: 'http://localhost:5174/api/health',
        tunnelStatus: 'skipped',
        tunnelUrl: null,
      });

      // stopExistingPreview MUST run before backupPrimarySqliteDb
      assert.equal(backupsExistingWhenStaleKilled, 0, 'stopExistingPreview() must run before backupPrimarySqliteDb()');
      assert.equal(fs.readdirSync(dbBackupsDir).filter((n) => n.endsWith('.bak')).length, 1);

      // Never runs git checkout inside primaryRepoDir, and uses --force in worktreeDir
      assert.equal(
        execCalls.some((c) => c.cmd === 'git' && c.args.includes('checkout') && c.cwd === primaryRepoDir),
        false,
        'Must never mutate primaryRepoDir with git checkout'
      );
      assert.equal(
        execCalls.some(
          (c) =>
            c.cmd === 'git' &&
            c.args[0] === 'checkout' &&
            c.args.includes('--force') &&
            c.args.includes('--detach') &&
            c.args.includes(SHA_PR) &&
            c.cwd === worktreeDir
        ),
        true,
        'Expected git checkout --force --detach <sha> in preview worktree'
      );
      assert.equal(execCalls.filter((c) => c.cmd === 'npm' && c.args[0] === 'ci').length, 1);

      // Isolated SQLite DB snapshotted to worktree/.cka/simulator.db (0600) with zero stale sidecars and passed via CKA_DB_PATH
      const isolatedDbPath = path.join(worktreeDir, '.cka', 'simulator.db');
      assert.equal(fs.statSync(isolatedDbPath).mode & 0o777, 0o600);
      assert.equal(fs.existsSync(`${isolatedDbPath}-wal`), false);
      assert.equal(fs.existsSync(`${isolatedDbPath}-shm`), false);
      const checkIsolatedDb = new DatabaseSync(isolatedDbPath, { readOnly: true });
      try {
        const rows = checkIsolatedDb.prepare('SELECT label FROM progress ORDER BY id').all().map((r) => r.label);
        assert.deepEqual(rows, ['primary-row-1']);
      } finally {
        checkIsolatedDb.close();
      }

      // Synced worktree/.env has mode 0600 and strips overriding / token keys while keeping OAuth/normal keys
      const worktreeEnvPath = path.join(worktreeDir, '.env');
      assert.equal(fs.statSync(worktreeEnvPath).mode & 0o777, 0o600);
      const syncedEnvContent = fs.readFileSync(worktreeEnvPath, 'utf8');
      assert.match(syncedEnvContent, /DUMMY_CONFIG=local-only/);
      assert.match(syncedEnvContent, /CKA_AUTH_ALLOWED_EMAILS=owner@example\.com/);
      assert.equal(syncedEnvContent.includes('CKA_DB_PATH'), false);
      assert.equal(syncedEnvContent.includes('CKA_PUBLIC_MODE'), false);
      assert.equal(syncedEnvContent.includes('CKA_PREVIEW_AUTH_BYPASS'), false);
      assert.equal(syncedEnvContent.includes('CKA_ENVIRONMENT'), false);
      assert.equal(syncedEnvContent.includes('CKA_PREVIEW_MOCK_RUNNER'), false);
      assert.equal(syncedEnvContent.includes('CKA_PREVIEW_RUNNER_SIGNING_SECRET'), false);
      assert.equal(syncedEnvContent.includes('CKA_PREVIEW_CALLBACK_SIGNING_SECRET'), false);
      assert.equal(syncedEnvContent.includes('LOCAL_PREVIEW_HOOK_TOKEN'), false);
      assert.equal(syncedEnvContent.includes(TEST_TOKEN), false);

      // The actual copied .env + run.sh sourcing path must not override the
      // forced child preview boundary or fresh per-process signing values.
      const runRoot = path.join(tmp, 'run-sh-path');
      const binDir = path.join(runRoot, 'bin');
      const capturePath = path.join(runRoot, 'captured-env');
      fs.mkdirSync(binDir, { recursive: true });
      fs.copyFileSync(path.resolve('run.sh'), path.join(runRoot, 'run.sh'));
      fs.chmodSync(path.join(runRoot, 'run.sh'), 0o700);
      fs.writeFileSync(path.join(binDir, 'npm'), '#!/usr/bin/env bash\nprintf "%s|%s|%s|%s\\n" "$CKA_ENVIRONMENT" "$CKA_PREVIEW_MOCK_RUNNER" "$CKA_PREVIEW_RUNNER_SIGNING_SECRET" "$CKA_PREVIEW_CALLBACK_SIGNING_SECRET" >> "$PREVIEW_ENV_CAPTURE"\n', { mode: 0o700 });
      fs.writeFileSync(path.join(binDir, 'lsof'), '#!/usr/bin/env bash\nexit 1\n', { mode: 0o700 });
      const sourceRunner = prepareDatabaseEnvironment({
        mode: 'pr-preview',
        primaryRepoDir,
        worktreeDir,
        baseEnv: {
          PATH: `${binDir}:/usr/bin:/bin`,
          CKA_ENVIRONMENT: 'production',
          CKA_PREVIEW_MOCK_RUNNER: 'false',
          CKA_PREVIEW_RUNNER_SIGNING_SECRET: 'inherited-runner-secret',
          CKA_PREVIEW_CALLBACK_SIGNING_SECRET: 'inherited-callback-secret',
        },
      });
      assert.notEqual(sourceRunner.childEnv.CKA_PREVIEW_RUNNER_SIGNING_SECRET, 'inherited-runner-secret');
      assert.notEqual(sourceRunner.childEnv.CKA_PREVIEW_CALLBACK_SIGNING_SECRET, 'inherited-callback-secret');
      const sourceRunnerAgain = prepareDatabaseEnvironment({
        mode: 'pr-preview',
        primaryRepoDir,
        worktreeDir,
        baseEnv: sourceRunner.childEnv,
      });
      assert.notEqual(sourceRunnerAgain.childEnv.CKA_PREVIEW_RUNNER_SIGNING_SECRET, sourceRunner.childEnv.CKA_PREVIEW_RUNNER_SIGNING_SECRET);
      assert.notEqual(sourceRunnerAgain.childEnv.CKA_PREVIEW_CALLBACK_SIGNING_SECRET, sourceRunner.childEnv.CKA_PREVIEW_CALLBACK_SIGNING_SECRET);
      const sourceEnvPath = path.join(runRoot, '.env');
      fs.copyFileSync(worktreeEnvPath, sourceEnvPath);
      execFileSync('/bin/bash', [path.join(runRoot, 'run.sh')], {
        cwd: runRoot,
        env: { ...sourceRunner.childEnv, PREVIEW_ENV_CAPTURE: capturePath },
        stdio: 'ignore',
      });
      const expectedPrefix = `preview|true|${sourceRunner.childEnv.CKA_PREVIEW_RUNNER_SIGNING_SECRET}|${sourceRunner.childEnv.CKA_PREVIEW_CALLBACK_SIGNING_SECRET}`;
      assert.ok(fs.readFileSync(capturePath, 'utf8').trim().split('\n').every((line) => line === expectedPrefix));

      assert.equal(spawnCalls[0].opts.env.CKA_DB_PATH, isolatedDbPath);
      assert.equal(spawnCalls[0].opts.env.CKA_PUBLIC_MODE, undefined);
      assert.equal(spawnCalls[0].opts.env.CKA_PREVIEW_AUTH_BYPASS, 'true');
      assert.equal(spawnCalls[0].opts.env.CKA_ENVIRONMENT, 'preview');
      assert.equal(spawnCalls[0].opts.env.CKA_PREVIEW_MOCK_RUNNER, 'true');
      assert.equal(killCalls.some((k) => k.pid === 51111 && k.signal === 'SIGTERM'), true);

      // 6b. post-merge: uses primaryRepoDir/.cka/simulator.db, strips CKA_PUBLIC_MODE & CKA_PREVIEW_AUTH_BYPASS, uses --force checkout, skips npm ci
      const postMergeRes = await deployer.deploy({ mode: 'post-merge', sha: '' });
      assert.equal(postMergeRes.ok, true);
      assert.equal(postMergeRes.mode, 'post-merge');
      assert.equal(postMergeRes.sha, SHA_DEV);
      assert.equal(
        execCalls.some(
          (c) =>
            c.cmd === 'git' &&
            c.args[0] === 'checkout' &&
            c.args.includes('--force') &&
            c.args.includes('--detach') &&
            c.args.includes(SHA_DEV) &&
            c.cwd === worktreeDir
        ),
        true,
        'Expected git checkout --force --detach <origin/development sha> on post-merge'
      );
      assert.equal(spawnCalls[1].opts.env.CKA_DB_PATH, path.join(primaryRepoDir, '.cka', 'simulator.db'));
      assert.equal(spawnCalls[1].opts.env.CKA_PUBLIC_MODE, undefined, 'CKA_PUBLIC_MODE must be stripped on post-merge');
      assert.equal('CKA_PREVIEW_AUTH_BYPASS' in spawnCalls[1].opts.env, false, 'CKA_PREVIEW_AUTH_BYPASS must be deleted on post-merge');
      assert.equal(execCalls.filter((c) => c.cmd === 'npm' && c.args[0] === 'ci').length, 1, 'npm ci should be skipped when lock hash is unchanged');
      assert.equal(killCalls.some((k) => k.pid === -spawnCalls[0].pid && k.signal === 'SIGTERM'), true);

      // 6c. rollback-development: also uses primaryRepoDir/.cka/simulator.db & strips CKA_PUBLIC_MODE & CKA_PREVIEW_AUTH_BYPASS
      const rollbackRes = await deployer.deploy({ mode: 'rollback-development', sha: '' });
      assert.equal(rollbackRes.ok, true);
      assert.equal(rollbackRes.mode, 'rollback-development');
      assert.equal(rollbackRes.sha, SHA_DEV);
      assert.equal(spawnCalls[2].opts.env.CKA_DB_PATH, path.join(primaryRepoDir, '.cka', 'simulator.db'));
      assert.equal(spawnCalls[2].opts.env.CKA_PUBLIC_MODE, undefined, 'CKA_PUBLIC_MODE must be stripped on rollback-development');
      assert.equal('CKA_PREVIEW_AUTH_BYPASS' in spawnCalls[2].opts.env, false, 'CKA_PREVIEW_AUTH_BYPASS must be deleted on rollback-development');

      // 6d. Health check failure (HTTP 502 via server) when web port never returns 200
      const server502 = createPreviewServer({
        host: '127.0.0.1',
        port: 0,
        allowZeroPort: true,
        hookToken: TEST_TOKEN,
        deployer,
      });
      const addr502 = await server502.listen();
      try {
        healthMode = 'web-down';
        const failRes = await sendHttpRequest({
          port: addr502.port,
          method: 'POST',
          pathname: '/v1/preview-deploy',
          headers: {
            Authorization: `Bearer ${TEST_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ mode: 'pr-preview', sha: SHA_PR }),
        });
        assert.equal(failRes.status, 502);
        assert.equal(failRes.json.ok, false);
        assert.equal(failRes.json.error, 'HEALTH_CHECK_FAILED');
        assert.equal(failRes.text.includes(TEST_TOKEN), false);

        // Early child exit also returns 502 HEALTH_CHECK_FAILED
        healthMode = 'early-exit';
        const earlyExitRes = await sendHttpRequest({
          port: addr502.port,
          method: 'POST',
          pathname: '/v1/preview-deploy',
          headers: {
            Authorization: `Bearer ${TEST_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ mode: 'pr-preview', sha: SHA_PR }),
        });
        assert.equal(earlyExitRes.status, 502);
        assert.equal(earlyExitRes.json.error, 'HEALTH_CHECK_FAILED');
        assert.match(earlyExitRes.json.message, /exited early/);
      } finally {
        await server502.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  console.log('Local preview daemon unit tests passed.');
}

await runTests();
