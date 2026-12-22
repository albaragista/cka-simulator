import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import vm from 'node:vm';

import {
  TUNNEL_COOKIE_NAME,
  TUNNEL_SECURITY_HEADERS,
  UNLOCK_PAGE_CSP,
  buildCloudflaredArgs,
  buildScrubbedCloudflaredEnv,
  canonicalizeTunnelRequestTarget,
  createPreviewDeployer,
  createPreviewServer,
  createPreviewTunnelController,
  createPreviewTunnelProxy,
  extractTryCloudflareUrlFromOutput,
  filterPreviewEnvContent,
  isAllowedWorktreeNodeModulesFsPath,
  isBlockedTunnelPath,
  parseScryptPassphraseHash,
  prepareDatabaseEnvironment,
  resolveCloudflaredBinary,
  resolveTunnelPassphraseHash,
  stripTunnelGateCookie,
  validateTryCloudflareUrl,
} from './local-preview-daemon.mjs';
import {
  TUNNEL_UNLOCK_CSRF_TTL_MS,
  buildUnlockPageCsp,
  extractCloudflaredMetricsPort,
  extractCloudflaredRegisteredFromOutput,
  mergeProxyResponseHeaders,
  probeCloudflaredReady,
} from './preview-tunnel-proxy.mjs';
import {
  formatChecksReport,
  formatInteractiveContextMarkdown,
  triggerLocalPreview,
} from './jenkins-github-flow.mjs';
import {
  createTelegramJenkinsBridge,
  fetchActivePreviewTunnelUrl,
  formatApprovalCardMessage,
} from './telegram-jenkins-bridge.mjs';

const SHA_PR = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_DEV = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const TEST_HOOK_TOKEN = 'test-preview-tunnel-hook-token-000000000';
const TEST_PASSPHRASE = 'correct-horse-battery-staple-99';
const TEST_TUNNEL_ORIGIN = 'https://stage4-preview-check.trycloudflare.com';

function makeTempDir(prefix = 'cka-tunnel-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function generateTestScryptHash(passphrase, { N = 16384, r = 8, p = 1 } = {}) {
  const salt = crypto.randomBytes(16);
  const derived = await new Promise((resolve, reject) => {
    crypto.scrypt(passphrase, salt, 32, { N, r, p, maxmem: 64 * 1024 * 1024 }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  return `scrypt$N=${N},r=${r},p=${p}$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

function sendHttp({ port, method = 'GET', path: reqPath = '/', headers = {}, body = undefined }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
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
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function sendRawHttpUpgrade({ port, reqPath = '/ws/terminal', headers = {} }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const wsNonce = crypto.randomBytes(16).toString('base64');
    const lines = [
      `GET ${reqPath} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${wsNonce}`,
      'Sec-WebSocket-Version: 13',
    ];
    for (const [k, v] of Object.entries(headers)) {
      lines.push(`${k}: ${v}`);
    }
    const chunks = [];
    let settled = false;

    socket.once('connect', () => {
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    socket.on('data', (chunk) => {
      chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.includes('\r\n\r\n') && !settled) {
        settled = true;
        const headerBlock = raw.slice(0, raw.indexOf('\r\n\r\n'));
        const statusLine = headerBlock.split('\r\n')[0] || '';
        const statusMatch = /^HTTP\/1\.1\s+(\d{3})/.exec(statusLine);
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
        resolve({ statusCode, raw, headerBlock, socket });
      }
    });
    socket.once('close', () => {
      if (!settled) {
        settled = true;
        const raw = Buffer.concat(chunks).toString('utf8');
        const statusMatch = /^HTTP\/1\.1\s+(\d{3})/.exec(raw);
        resolve({ statusCode: statusMatch ? Number(statusMatch[1]) : 0, raw, headerBlock: raw, socket });
      }
    });
    socket.once('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function createMockCloudflaredSpawner({
  emitUrl = TEST_TUNNEL_ORIGIN,
  emitRegistered = true,
  metricsPort = null,
  emitDelayMs = 10,
  exitImmediatelyCode = null,
  neverEmit = false,
  onSpawn = null,
} = {}) {
  const spawned = [];
  let nextPid = 61000;
  const spawnImpl = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.pid = nextPid++;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = (sig) => {
      child.emit('exit', 0, sig);
    };
    const record = { cmd, args, opts, pid: child.pid, child, killedSignals: [] };
    spawned.push(record);
    if (onSpawn) onSpawn(record);

    if (exitImmediatelyCode !== null) {
      setTimeout(() => child.emit('exit', exitImmediatelyCode, null), emitDelayMs);
    } else if (!neverEmit && emitUrl) {
      setTimeout(() => {
        if (Number.isInteger(metricsPort)) {
          child.stderr.write(`INF Starting metrics server on 127.0.0.1:${metricsPort}/metrics\n`);
        }
        child.stderr.write(`INF Your quick Tunnel has been created!\nINF |  ${emitUrl}  |\n`);
        if (emitRegistered) {
          child.stderr.write('INF Registered tunnel connection connIndex=0 connection=mock event=0 ip=127.0.0.1 location=syd01\n');
        }
      }, emitDelayMs);
    }
    return child;
  };
  const killImpl = (pid, sig) => {
    const rec = spawned.find((s) => s.pid === pid);
    if (rec) {
      rec.killedSignals.push(sig);
      rec.child.emit('exit', 0, sig);
    }
  };
  return { spawnImpl, killImpl, spawned };
}

async function startMockUpstreamServers() {
  const webRequests = [];
  const apiRequests = [];
  const wsConnections = [];

  const webServer = http.createServer((req, res) => {
    webRequests.push({ method: req.method, url: req.url, headers: { ...req.headers } });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><body>Mock Vite Web App</body></html>');
  });

  const apiServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      apiRequests.push({
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, upstream: 'api', path: req.url }));
    });
  });

  apiServer.on('upgrade', (req, socket) => {
    wsConnections.push({ url: req.url, headers: { ...req.headers }, socket });
    const wsKey = String(req.headers['sec-websocket-key'] || '');
    const wsAccept = crypto
      .createHash('sha1')
      .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${wsAccept}\r\n\r\n`
    );
    socket.on('data', (chunk) => {
      if (!socket.destroyed) {
        socket.write(Buffer.concat([Buffer.from('ECHO:'), chunk]));
      }
    });
  });

  const webAddr = await new Promise((resolve, reject) => {
    webServer.once('error', reject);
    webServer.listen(0, '127.0.0.1', () => resolve(webServer.address()));
  });
  const apiAddr = await new Promise((resolve, reject) => {
    apiServer.once('error', reject);
    apiServer.listen(0, '127.0.0.1', () => resolve(apiServer.address()));
  });

  return {
    webPort: webAddr.port,
    apiPort: apiAddr.port,
    webRequests,
    apiRequests,
    wsConnections,
    close: async () => {
      for (const conn of wsConnections) {
        if (!conn.socket.destroyed) conn.socket.destroy();
      }
      await Promise.all([
        new Promise((r) => webServer.close(r)),
        new Promise((r) => apiServer.close(r)),
      ]);
    },
  };
}

function assertMandatorySecurityHeaders(headers, { expectedCsp = TUNNEL_SECURITY_HEADERS['content-security-policy'] } = {}) {
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['x-frame-options'], 'DENY');
  assert.equal(headers['referrer-policy'], 'same-origin');
  assert.equal(headers['x-robots-tag'], 'noindex, nofollow');
  assert.equal(headers['content-security-policy'], expectedCsp);
}

function assertUnlockPageCspAndExtractNonce(res) {
  const csp = String(res.headers['content-security-policy'] || '');
  const nonceMatch = /script-src 'nonce-([^']+)'/.exec(csp);
  assert.ok(nonceMatch, `Expected nonced script-src in unlock CSP, got: ${csp}`);
  const nonce = nonceMatch[1];
  const decoded = Buffer.from(nonce, 'base64');
  assert.ok(decoded.length >= 16, `Expected >=128-bit CSP nonce, got ${decoded.length * 8} bits`);
  assert.equal(decoded.toString('base64'), nonce, 'Expected canonical base64 CSP nonce');
  assertMandatorySecurityHeaders(res.headers, { expectedCsp: buildUnlockPageCsp(nonce) });
  if (res.text) {
    const scriptTags = [...res.text.matchAll(/<script\b([^>]*)>/gi)];
    assert.equal(scriptTags.length, 1, 'Unlock HTML must contain exactly one nonced inline <script> tag');
    assert.equal(scriptTags[0][1].trim(), `nonce="${nonce}"`, 'Inline <script> nonce must match CSP header nonce');
  }
  return nonce;
}

async function unlockProxy(port, passphrase = TEST_PASSPHRASE, extraHeaders = {}) {
  const res = await sendHttp({
    port,
    method: 'POST',
    path: '/__cka_tunnel_unlock',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: TEST_TUNNEL_ORIGIN,
      'Sec-Fetch-Site': 'same-origin',
      'CF-Connecting-IP': '203.0.113.50',
      ...extraHeaders,
    },
    body: `passphrase=${encodeURIComponent(passphrase)}`,
  });
  const rawSetCookie = Array.isArray(res.headers['set-cookie'])
    ? res.headers['set-cookie'][0]
    : res.headers['set-cookie'];
  const cookiePair = rawSetCookie ? rawSetCookie.split(';')[0] : '';
  return { res, rawSetCookie, cookiePair };
}

test('1. Fail-closed startup validation: scrypt$ bounds, disabled flag, missing/failing cloudflared keep localhost healthy', async () => {
  const validHash = await generateTestScryptHash(TEST_PASSPHRASE);
  const parsed = parseScryptPassphraseHash(validHash);
  assert.equal(parsed.N, 16384);
  assert.equal(parsed.r, 8);
  assert.equal(parsed.p, 1);

  // Reject weak/excessive/malformed scrypt hashes without echoing the raw hash
  const salt16 = crypto.randomBytes(16).toString('base64url');
  const hash32 = crypto.randomBytes(32).toString('base64url');
  const badHashes = [
    '',
    'plain-password',
    `scrypt$N=8192,r=8,p=1$${salt16}$${hash32}`, // N < 16384
    `scrypt$N=131072,r=8,p=1$${salt16}$${hash32}`, // N > 65536
    `scrypt$N=20000,r=8,p=1$${salt16}$${hash32}`, // non-power-of-two N
    `scrypt$N=16384,r=4,p=1$${salt16}$${hash32}`, // r < 8
    `scrypt$N=16384,r=8,p=0$${salt16}$${hash32}`, // p < 1
    `scrypt$N=65536,r=16,p=1$${salt16}$${hash32}`, // > 64 MiB
    `scrypt$N=16384,r=8,p=1$short$${hash32}`, // short salt
  ];
  for (const bad of badHashes) {
    assert.throws(
      () => parseScryptPassphraseHash(bad),
      (err) => {
        if (bad.startsWith('scrypt$')) {
          assert.equal(err.message.includes(hash32), false, 'Error must never echo scrypt digest');
        }
        return true;
      }
    );
  }

  // Dedicated CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH invalid must fail closed (do NOT silently fall back)
  const invalidDedicated = resolveTunnelPassphraseHash({
    env: {
      CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH: `scrypt$N=8192,r=8,p=1$${salt16}$${hash32}`,
      CKA_LOCKSCREEN_PASSPHRASE_HASH: validHash,
    },
  });
  assert.equal(invalidDedicated.valid, false);
  assert.equal(invalidDedicated.source, 'CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH');

  // Strict RFC 1123 trycloudflare.com URL validator (QA P2-1)
  assert.equal(validateTryCloudflareUrl(TEST_TUNNEL_ORIGIN), TEST_TUNNEL_ORIGIN);
  assert.equal(validateTryCloudflareUrl('https://a.trycloudflare.com'), 'https://a.trycloudflare.com');
  assert.equal(validateTryCloudflareUrl('https://a0.trycloudflare.com'), 'https://a0.trycloudflare.com');
  assert.equal(extractTryCloudflareUrlFromOutput('ERR Post "https://api.trycloudflare.com/tunnel" failed'), null);
  for (const badUrl of [
    'http://stage4.trycloudflare.com',
    'https://stage4.trycloudflare.com/',
    'https://stage4.trycloudflare.com/path',
    'https://stage4.trycloudflare.com:8443',
    'https://a.b.trycloudflare.com',
    'https://evil.example.com',
    'https://STAGE4.trycloudflare.com',
    'https://-bad.trycloudflare.com',
    'https://bad-.trycloudflare.com',
    'https://-.trycloudflare.com',
    `https://${'a'.repeat(64)}.trycloudflare.com`,
  ]) {
    assert.equal(validateTryCloudflareUrl(badUrl), null, `Expected invalid tunnel URL: ${badUrl}`);
  }

  // Controller fail-closed scenarios: missing hash, disabled, missing binary, early exit, timeout
  const tmp = makeTempDir();
  const fakeBin = path.join(tmp, 'cloudflared');
  fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const logs = [];
  const logger = { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) };

  try {
    // 1a. Missing hash -> skipped
    const c1 = createPreviewTunnelController({ allowZeroProxyPort: true, proxyPort: 0, logger, cloudflaredBin: fakeBin });
    const r1 = await c1.start({ baseEnv: {}, primaryRepoDir: tmp, worktreeDir: tmp });
    assert.deepEqual(r1, { status: 'skipped', url: null });
    assert.match(logs.at(-1), /\[WARN: CLOUDFLARE_TUNNEL_SKIPPED\]/);

    // 1b. Disabled flag -> disabled
    const c2 = createPreviewTunnelController({ allowZeroProxyPort: true, proxyPort: 0, logger, cloudflaredBin: fakeBin });
    const r2 = await c2.start({
      baseEnv: { CLOUDFLARE_PREVIEW_TUNNEL_ENABLED: 'false', CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH: validHash },
      primaryRepoDir: tmp,
      worktreeDir: tmp,
    });
    assert.deepEqual(r2, { status: 'disabled', url: null });

    // 1c. Missing cloudflared binary -> unavailable
    const c3 = createPreviewTunnelController({
      allowZeroProxyPort: true,
      proxyPort: 0,
      logger,
      cloudflaredBin: path.join(tmp, 'nonexistent-cloudflared'),
    });
    const r3 = await c3.start({
      baseEnv: { CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH: validHash },
      primaryRepoDir: tmp,
      worktreeDir: tmp,
    });
    assert.deepEqual(r3, { status: 'unavailable', url: null });
    assert.match(logs.at(-1), /\[WARN: CLOUDFLARE_TUNNEL_UNAVAILABLE\]/);

    // 1d. cloudflared exits early -> unavailable + proxy closed
    const earlyMock = createMockCloudflaredSpawner({ exitImmediatelyCode: 1, emitDelayMs: 5 });
    const c4 = createPreviewTunnelController({
      allowZeroProxyPort: true,
      proxyPort: 0,
      logger,
      cloudflaredBin: fakeBin,
      spawnImpl: earlyMock.spawnImpl,
      killImpl: earlyMock.killImpl,
    });
    const r4 = await c4.start({
      baseEnv: { CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH: validHash },
      primaryRepoDir: tmp,
      worktreeDir: tmp,
    });
    assert.deepEqual(r4, { status: 'unavailable', url: null });
    assert.equal(c4.getActiveProxy(), null);

    // 1e. cloudflared times out -> unavailable + killed + proxy closed
    const timeoutMock = createMockCloudflaredSpawner({ neverEmit: true });
    const c5 = createPreviewTunnelController({
      allowZeroProxyPort: true,
      proxyPort: 0,
      startupTimeoutMs: 40,
      stopGraceMs: 20,
      logger,
      cloudflaredBin: fakeBin,
      spawnImpl: timeoutMock.spawnImpl,
      killImpl: timeoutMock.killImpl,
    });
    const r5 = await c5.start({
      baseEnv: { CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH: validHash },
      primaryRepoDir: tmp,
      worktreeDir: tmp,
    });
    assert.deepEqual(r5, { status: 'unavailable', url: null });
    assert.equal(timeoutMock.spawned[0].killedSignals.includes('SIGTERM'), true);
    assert.equal(c5.getActiveProxy(), null);

    // Zero secret leakage in logs
    for (const line of logs) {
      assert.equal(line.includes(validHash), false);
      assert.equal(line.includes(hash32), false);
    }

    // Minimal PATH lookup resolves cloudflared via explicit override or PATH
    assert.equal(resolveCloudflaredBinary({ env: { PATH: tmp } }), fakeBin);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('2. CTG-EDGE-01: URL canonicalization (400), Vite/dotfile hard-blocks (404), /robots.txt (200), and Vite HMR WS block', async () => {
  const validHash = await generateTestScryptHash(TEST_PASSPHRASE);
  const parsedHash = parseScryptPassphraseHash(validHash);
  const upstreams = await startMockUpstreamServers();
  const proxy = createPreviewTunnelProxy({
    parsedHash,
    proxyPort: 0,
    allowZeroPort: true,
    webUpstreamPort: upstreams.webPort,
    apiUpstreamPort: upstreams.apiPort,
    hasTerminalSandboxOnDisk: true,
    initialTunnelOrigin: TEST_TUNNEL_ORIGIN,
  });

  const { port } = await proxy.listen();
  try {
    // /robots.txt without auth -> 200 Disallow: / + mandatory security headers
    const robots = await sendHttp({ port, method: 'GET', path: '/robots.txt' });
    assert.equal(robots.status, 200);
    assert.equal(robots.headers['content-type'], 'text/plain; charset=utf-8');
    assert.equal(robots.text, 'User-agent: *\nDisallow: /\n');
    assertMandatorySecurityHeaders(robots.headers);

    // Unlock to prove hard-blocks and traversal rejections apply EVEN WHEN authenticated
    const { cookiePair } = await unlockProxy(port);
    assert.ok(cookiePair.startsWith(`${TUNNEL_COOKIE_NAME}=`));

    // Malformed / traversal / double-percent-encoded / unsafe-query URLs -> 400 Bad Request
    for (const badPath of [
      '/%00',
      '/foo%00bar',
      '/foo%5cbar',
      '/foo%2fbar',
      '/../.env',
      '/foo/../bar',
      '/foo/./bar',
      '/%2e%2e/.env',
      '/%2e/foo',
      '/foo%ZZbar',
      '/foo%2',
      '//evil.example/foo',
      // SEC-44-01(a): Double-percent-encoding bypasses must fail with 400
      '/%2540fs/etc/passwd',
      '/%2540vite/env',
      '/%252eenv',
      '/%252egit/config',
      '/%252ecka/simulator.db',
      '/%252e%252e/%252eenv',
    ]) {
      assert.equal(canonicalizeTunnelRequestTarget(badPath), null, `Expected canonicalizer rejection for ${badPath}`);
      const res = await sendHttp({ port, path: badPath, headers: { Cookie: cookiePair } });
      assert.equal(res.status, 400, `Expected 400 for ${badPath}`);
      assertMandatorySecurityHeaders(res.headers);
    }

    // SEC-44-01(c): rawSearch containing #, whitespace, or control chars must be rejected with 400
    for (const badQuery of ['/api/health?a=1#frag', '/api/health?a=1 2', '/api/health?a=1\t2', '/api/health?a=1\x00']) {
      assert.equal(canonicalizeTunnelRequestTarget(badQuery), null, `Expected canonicalizer rejection for ${badQuery}`);
    }
    const hashQueryRes = await sendHttp({ port, path: '/api/health?a=1#frag', headers: { Cookie: cookiePair } });
    assert.equal(hashQueryRes.status, 400);

    // Raw backslash check via unit helper (Node http client rejects raw \ in request path)
    assert.equal(canonicalizeTunnelRequestTarget('/foo\\bar'), null);
    assert.equal(canonicalizeTunnelRequestTarget('/foo\0bar'), null);

    // Hard-blocked Vite dev-fs, /@id/*@fs, & hidden dotfile paths -> 404 Not Found
    for (const blockedPath of [
      '/@fs/etc/passwd',
      '/@fs',
      '/@vite/env',
      '/@vite/env/extra',
      '/@id/__x00__@fs/etc/passwd',
      '/@id/@fs/etc/passwd',
      '/.env',
      '/.env.local',
      '/.git/config',
      '/.cka/simulator.db',
      '/foo/.env.local',
      '/a/b/.env',
      '/%2eenv',
      '/%40fs/etc/passwd',
    ]) {
      const canon = canonicalizeTunnelRequestTarget(blockedPath);
      assert.ok(canon, `Expected ${blockedPath} to canonicalize before 404 hard-block`);
      assert.equal(isBlockedTunnelPath(canon.pathname), true, `Expected hard-block for ${blockedPath}`);
      const res = await sendHttp({ port, path: blockedPath, headers: { Cookie: cookiePair } });
      assert.equal(res.status, 404, `Expected 404 for ${blockedPath}`);
      assertMandatorySecurityHeaders(res.headers);
    }

    // WebSocket Vite HMR & non-/ws/terminal upgrades must be rejected before reaching upstream
    const wsRoot = await sendRawHttpUpgrade({
      port,
      reqPath: '/',
      headers: {
        Origin: TEST_TUNNEL_ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        Cookie: cookiePair,
        'Sec-WebSocket-Protocol': 'vite-hmr',
      },
    });
    assert.equal(wsRoot.statusCode, 403);
    wsRoot.socket.destroy();

    const wsViteProtoOnTerminal = await sendRawHttpUpgrade({
      port,
      reqPath: '/ws/terminal',
      headers: {
        Origin: TEST_TUNNEL_ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        Cookie: cookiePair,
        'Sec-WebSocket-Protocol': 'vite-hmr',
      },
    });
    assert.equal(wsViteProtoOnTerminal.statusCode, 403);
    wsViteProtoOnTerminal.socket.destroy();

    const wsOther = await sendRawHttpUpgrade({
      port,
      reqPath: '/ws/other',
      headers: {
        Origin: TEST_TUNNEL_ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        Cookie: cookiePair,
      },
    });
    assert.equal(wsOther.statusCode, 403);
    wsOther.socket.destroy();

    const wsTraversal = await sendRawHttpUpgrade({
      port,
      reqPath: '/%2e%2e/ws/terminal',
      headers: {
        Origin: TEST_TUNNEL_ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        Cookie: cookiePair,
      },
    });
    assert.equal(wsTraversal.statusCode, 400);
    wsTraversal.socket.destroy();

    assert.equal(upstreams.webRequests.length, 0, 'Blocked requests must never reach Vite :5173');
    assert.equal(upstreams.wsConnections.length, 0, 'Blocked WS upgrades must never reach backend :5174');
  } finally {
    await proxy.close();
    await upstreams.close();
  }
});

test('3. CTG-EDGE-02: CF-Connecting-IP HMAC 5-failure lockout, XFF immunity, concurrency <= 2, dummy KDF parity, & 25-failure circuit breaker', async () => {
  const validHash = await generateTestScryptHash(TEST_PASSPHRASE);
  const parsedHash = parseScryptPassphraseHash(validHash);
  const upstreams = await startMockUpstreamServers();
  const logs = [];
  let kdfInvocations = 0;
  let circuitBreakerReason = null;

  // Test concurrency semaphore <= 2 with controlled deferred scrypt derive
  {
    const releases = [];
    const slowDerive = () =>
      new Promise((resolve) => {
        kdfInvocations += 1;
        releases.push(() => resolve(Buffer.alloc(32, 0)));
      });
    const semProxy = createPreviewTunnelProxy({
      parsedHash,
      proxyPort: 0,
      allowZeroPort: true,
      webUpstreamPort: upstreams.webPort,
      apiUpstreamPort: upstreams.apiPort,
      initialTunnelOrigin: TEST_TUNNEL_ORIGIN,
      scryptDeriveFn: slowDerive,
    });
    const { port } = await semProxy.listen();
    try {
      const p1 = unlockProxy(port, 'wrong-1', { 'CF-Connecting-IP': '198.51.100.1' });
      const p2 = unlockProxy(port, 'wrong-2', { 'CF-Connecting-IP': '198.51.100.2' });
      // Wait until both are inside slowDerive
      while (releases.length < 2) {
        await new Promise((r) => setTimeout(r, 5));
      }
      // 3rd concurrent request MUST immediately get 429 UNLOCK_BUSY
      const { res: r3 } = await unlockProxy(port, 'wrong-3', { 'CF-Connecting-IP': '198.51.100.3' });
      assert.equal(r3.status, 429);
      assert.equal(r3.json.error, 'UNLOCK_BUSY');
      assert.equal(kdfInvocations, 2, '3rd concurrent unlock must not enter scrypt');

      // Release in-flight KDF calls
      releases.forEach((fn) => fn());
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.res.status, 401);
      assert.equal(r2.res.status, 401);
    } finally {
      await semProxy.close();
    }
  }

  // Test per-IP CF-Connecting-IP lockout, XFF spoofing immunity, dummy KDF parity, & 25-failure circuit breaker
  let fastKdfCalls = 0;
  const fastScryptDerive = async (passphrase, salt, keylen) => {
    fastKdfCalls += 1;
    // Fast deterministic derivation matching real scrypt ONLY for TEST_PASSPHRASE via real scrypt cached once,
    // or real async crypto.scrypt for authentic verification on first check:
    if (passphrase === TEST_PASSPHRASE) {
      return new Promise((resolve, reject) => {
        crypto.scrypt(passphrase, salt, keylen, { N: parsedHash.N, r: parsedHash.r, p: parsedHash.p, maxmem: 64 * 1024 * 1024 }, (e, k) =>
          e ? reject(e) : resolve(k)
        );
      });
    }
    return Buffer.alloc(keylen, 0xff);
  };

  const proxy = createPreviewTunnelProxy({
    parsedHash,
    proxyPort: 0,
    allowZeroPort: true,
    webUpstreamPort: upstreams.webPort,
    apiUpstreamPort: upstreams.apiPort,
    initialTunnelOrigin: TEST_TUNNEL_ORIGIN,
    scryptDeriveFn: fastScryptDerive,
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    onCircuitBreaker: (reason) => {
      circuitBreakerReason = reason;
      void proxy.close(reason);
    },
  });

  const { port } = await proxy.listen();
  try {
    // Unauthenticated API -> 401 JSON; unauthenticated browser GET -> 401 HTML form with strict CSP
    const unauthApi = await sendHttp({ port, path: '/api/health' });
    assert.equal(unauthApi.status, 401);
    assert.deepEqual(unauthApi.json, { error: 'TUNNEL_AUTH_REQUIRED' });
    assertMandatorySecurityHeaders(unauthApi.headers);

    const unauthPage = await sendHttp({ port, path: '/' });
    assert.equal(unauthPage.status, 401);
    assert.match(unauthPage.text, /action="\/__cka_tunnel_unlock"/);
    assertUnlockPageCspAndExtractNonce(unauthPage);

    // Oversized unlock body (> 4096 bytes) -> 413
    const bigBodyRes = await sendHttp({
      port,
      method: 'POST',
      path: '/__cka_tunnel_unlock',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: TEST_TUNNEL_ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: `passphrase=${'a'.repeat(5000)}`,
    });
    assert.equal(bigBodyRes.status, 413);

    // Out-of-range passphrase (> 256 bytes) still runs dummy async scrypt for timing parity!
    const beforeOversize = fastKdfCalls;
    const { res: longPassRes } = await unlockProxy(port, 'x'.repeat(300), { 'CF-Connecting-IP': '203.0.113.10' });
    assert.equal(longPassRes.status, 401);
    assert.equal(fastKdfCalls, beforeOversize + 1, 'Out-of-range passphrase must still run dummy async scrypt');

    // 4 more failures for 203.0.113.10 (total 5) -> 5th returns 429 with Retry-After
    for (let i = 2; i <= 5; i += 1) {
      const { res } = await unlockProxy(port, `bad-${i}`, {
        'CF-Connecting-IP': '203.0.113.10',
        'X-Forwarded-For': `10.0.0.${i}`, // Must be ignored
      });
      if (i < 5) {
        assert.equal(res.status, 401);
      } else {
        assert.equal(res.status, 429);
        assert.ok(Number(res.headers['retry-after']) >= 1);
      }
    }

    // Spoofing a fresh X-Forwarded-For with same CF-Connecting-IP STILL returns 429 without invoking scrypt!
    const kdfBeforeSpoof = fastKdfCalls;
    const { res: spoofRes } = await unlockProxy(port, TEST_PASSPHRASE, {
      'CF-Connecting-IP': '203.0.113.10',
      'X-Forwarded-For': '198.51.100.99',
    });
    assert.equal(spoofRes.status, 429);
    assert.equal(fastKdfCalls, kdfBeforeSpoof, 'Locked-out IP must be rejected before scrypt');

    // A SECOND distinct CF-Connecting-IP (203.0.113.20) is NOT locked out and unlocks cleanly!
    const { res: okRes, cookiePair } = await unlockProxy(port, TEST_PASSPHRASE, {
      'CF-Connecting-IP': '203.0.113.20',
    });
    assert.equal(okRes.status, 303);
    assert.equal(okRes.headers.location, '/');
    assert.ok(cookiePair.startsWith(`${TUNNEL_COOKIE_NAME}=`));

    // Now drive total failures across 4 more IPs (20 more failures -> total 25) to trip global circuit breaker!
    let lastStatus = 0;
    for (let ipIdx = 1; ipIdx <= 4; ipIdx += 1) {
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const { res } = await unlockProxy(port, `brute-${ipIdx}-${attempt}`, {
          'CF-Connecting-IP': `203.0.113.${100 + ipIdx}`,
        });
        lastStatus = res.status;
      }
    }
    assert.equal(lastStatus, 429);
    // Allow close callback tick to settle
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(circuitBreakerReason, 'circuit_breaker_25_failures');
    assert.equal(proxy.isSecretWiped(), true, 'Ephemeral secret must be wiped on circuit breaker');
    assert.equal(proxy.getStats().closed, true);

    // CTG-EDGE-06: Ensure zero raw IP addresses, passphrases, or hashes appear in logs
    for (const line of logs) {
      assert.equal(line.includes('203.0.113.'), false, 'Raw CF-Connecting-IP must never appear in logs');
      assert.equal(line.includes(TEST_PASSPHRASE), false);
      assert.equal(line.includes(validHash), false);
    }
  } finally {
    await proxy.close();
    await upstreams.close();
  }
});

test('4. CTG-EDGE-03: __Host-cka_tunnel_gate attributes, Origin/Sec-Fetch-Site, cookie stripping, Host/Origin/Referer rewrite & security headers', async () => {
  const validHash = await generateTestScryptHash(TEST_PASSPHRASE);
  const parsedHash = parseScryptPassphraseHash(validHash);
  const upstreams = await startMockUpstreamServers();
  const proxy = createPreviewTunnelProxy({
    parsedHash,
    proxyPort: 0,
    allowZeroPort: true,
    webUpstreamPort: upstreams.webPort,
    apiUpstreamPort: upstreams.apiPort,
    hasTerminalSandboxOnDisk: true,
    initialTunnelOrigin: TEST_TUNNEL_ORIGIN,
  });

  const { port } = await proxy.listen();
  try {
    // Unlock with wrong Origin or cross-site Sec-Fetch-Site -> 403
    const { res: badOriginUnlock } = await unlockProxy(port, TEST_PASSPHRASE, { Origin: 'https://evil.example' });
    assert.equal(badOriginUnlock.status, 403);
    const { res: crossSiteUnlock } = await unlockProxy(port, TEST_PASSPHRASE, { 'Sec-Fetch-Site': 'cross-site' });
    assert.equal(crossSiteUnlock.status, 403);

    // Valid unlock -> verify exact __Host-cka_tunnel_gate cookie attributes
    const { res: unlockRes, rawSetCookie, cookiePair } = await unlockProxy(port, TEST_PASSPHRASE);
    assert.equal(unlockRes.status, 303);
    assert.equal(unlockRes.headers.location, '/');
    assert.ok(rawSetCookie.startsWith(`${TUNNEL_COOKIE_NAME}=`));
    assert.match(rawSetCookie, /;\s*Path=\//);
    assert.match(rawSetCookie, /;\s*HttpOnly/i);
    assert.match(rawSetCookie, /;\s*Secure/i);
    assert.match(rawSetCookie, /;\s*SameSite=Lax/i);
    assert.match(rawSetCookie, /;\s*Max-Age=3900\b/i);
    assert.equal(/;\s*Domain=/i.test(rawSetCookie), false, '__Host- cookie must NEVER include Domain attribute');

    // Cross-origin GET with Origin header -> 403
    const badGet = await sendHttp({
      port,
      method: 'GET',
      path: '/',
      headers: { Cookie: cookiePair, Origin: 'https://evil.example' },
    });
    assert.equal(badGet.status, 403);

    // Cross-origin / cross-site mutating POST -> 403
    const badPostOrigin = await sendHttp({
      port,
      method: 'POST',
      path: '/api/study/test',
      headers: { Cookie: cookiePair, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'same-origin' },
      body: '{}',
    });
    assert.equal(badPostOrigin.status, 403);

    const badPostCrossSite = await sendHttp({
      port,
      method: 'POST',
      path: '/api/study/test',
      headers: { Cookie: cookiePair, Origin: TEST_TUNNEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
      body: '{}',
    });
    assert.equal(badPostCrossSite.status, 403);

    // SEC-44-02: OPTIONS is excluded from isSafeRead and MUST require matching Origin & non-cross-site Sec-Fetch-Site
    const optionsNoOrigin = await sendHttp({
      port,
      method: 'OPTIONS',
      path: '/api/study/test',
      headers: { Cookie: cookiePair },
    });
    assert.equal(optionsNoOrigin.status, 403, 'OPTIONS without Origin must be rejected (not a safe read)');

    const optionsCrossSite = await sendHttp({
      port,
      method: 'OPTIONS',
      path: '/api/study/test',
      headers: { Cookie: cookiePair, Origin: TEST_TUNNEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(optionsCrossSite.status, 403, 'OPTIONS with Sec-Fetch-Site: cross-site must be rejected');

    // Cross-origin WS upgrade -> 403
    const badWs = await sendRawHttpUpgrade({
      port,
      reqPath: '/ws/terminal',
      headers: {
        Origin: 'https://evil.example',
        'Sec-Fetch-Site': 'same-origin',
        Cookie: cookiePair,
      },
    });
    assert.equal(badWs.statusCode, 403);
    badWs.socket.destroy();

    // Authenticated GET / -> routed to web upstream with dynamic port headers (QA P2-1), __Host cookie stripped completely
    const webRes = await sendHttp({
      port,
      method: 'GET',
      path: '/practice?tab=1',
      headers: {
        Cookie: cookiePair,
        Origin: TEST_TUNNEL_ORIGIN,
        Referer: `${TEST_TUNNEL_ORIGIN}/practice`,
      },
    });
    assert.equal(webRes.status, 200);
    assertMandatorySecurityHeaders(webRes.headers);
    assert.equal(upstreams.webRequests.length, 1);
    assert.equal(upstreams.webRequests[0].url, '/practice?tab=1');
    assert.equal(upstreams.webRequests[0].headers.host, `127.0.0.1:${upstreams.webPort}`);
    assert.equal(upstreams.webRequests[0].headers.origin, `http://127.0.0.1:${upstreams.webPort}`);
    assert.equal(upstreams.webRequests[0].headers.referer, `http://127.0.0.1:${upstreams.webPort}/`);
    assert.equal(upstreams.webRequests[0].headers.cookie, undefined, 'Sole tunnel cookie must be removed completely');

    // QA P1-1: Valid single-encoded space/UTF-8 path re-encoded cleanly via encodeURI upstream with zero ERR_INVALID_CHAR
    const spaceRes = await sendHttp({
      port,
      method: 'GET',
      path: '/assets/hello%20world.svg',
      headers: { Cookie: cookiePair },
    });
    assert.equal(spaceRes.status, 200);
    assert.equal(upstreams.webRequests.at(-1).url, '/assets/hello%20world.svg');

    // Authenticated POST /api/study/test -> routed to API upstream with dynamic port headers, preserves app cookies
    const apiRes = await sendHttp({
      port,
      method: 'POST',
      path: '/api/study/test',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `${cookiePair}; cka_session=sess123; cka_unlock=unlock456`,
        Origin: TEST_TUNNEL_ORIGIN,
        Referer: `${TEST_TUNNEL_ORIGIN}/`,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ hello: 'world' }),
    });
    assert.equal(apiRes.status, 200);
    assert.equal(apiRes.json.upstream, 'api');
    assertMandatorySecurityHeaders(apiRes.headers);
    assert.equal(upstreams.apiRequests.length, 1);
    assert.equal(upstreams.apiRequests[0].headers.host, `127.0.0.1:${upstreams.apiPort}`);
    assert.equal(upstreams.apiRequests[0].headers.origin, `http://127.0.0.1:${upstreams.webPort}`);
    assert.equal(upstreams.apiRequests[0].headers.referer, `http://127.0.0.1:${upstreams.webPort}/`);
    assert.equal(upstreams.apiRequests[0].headers.cookie, 'cka_session=sess123; cka_unlock=unlock456');
    assert.equal(stripTunnelGateCookie(`${cookiePair}; foo=bar`), 'foo=bar');
    assert.equal(stripTunnelGateCookie(cookiePair), undefined);
  } finally {
    await proxy.close();
    await upstreams.close();
  }
});

test('5. CTG-EDGE-04: Secret env stripping, CKA_TERMINAL_SANDBOX_MODE=container injection, & /ws/terminal sandbox gating', async () => {
  const validHash = await generateTestScryptHash(TEST_PASSPHRASE);
  const parsedHash = parseScryptPassphraseHash(validHash);

  // 5a. Env filtering & prepareDatabaseEnvironment when tunnel is enabled (CTG-EDGE-04 + SEC-44-02)
  const rawEnv = [
    'KEEP_ME=ok',
    `CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH='${validHash}'`,
    'CKA_PREVIEW_TUNNEL_EXTRA=secret',
    'CKA_LOCKSCREEN_ENABLED=true',
    'CKA_LOCKSCREEN_TTL_SECONDS=28800',
    `CKA_LOCKSCREEN_PASSPHRASE_HASH='${validHash}'`,
    'CKA_LOCKSCREEN_SIGNING_SECRET=super-secret-signing-key-value',
    'CKA_TERMINAL_ADMIN_ENABLED=true',
    'CKA_TERMINAL_ADMIN_PASSPHRASE_HASH=scrypt$admin',
    'CKA_TERMINAL_SANDBOX_MODE=host',
    '',
  ].join('\n');

  const filtered = filterPreviewEnvContent(rawEnv, { tunnelEnabled: true });
  assert.match(filtered, /^KEEP_ME=ok$/m);
  assert.match(filtered, /^CKA_TERMINAL_SANDBOX_MODE=container$/m);
  for (const stripped of [
    'CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH',
    'CKA_PREVIEW_TUNNEL_EXTRA',
    'CKA_LOCKSCREEN_ENABLED',
    'CKA_LOCKSCREEN_TTL_SECONDS',
    'CKA_LOCKSCREEN_PASSPHRASE_HASH',
    'CKA_LOCKSCREEN_SIGNING_SECRET',
    'CKA_TERMINAL_ADMIN_ENABLED',
    'CKA_TERMINAL_ADMIN_PASSPHRASE_HASH',
    'CKA_TERMINAL_SANDBOX_MODE=host',
  ]) {
    assert.equal(filtered.includes(stripped), false, `Expected '${stripped}' to be stripped from worktree .env`);
  }

  const tmp = makeTempDir();
  try {
    const primaryRepoDir = path.join(tmp, 'primary');
    const worktreeDir = path.join(tmp, 'worktree');
    fs.mkdirSync(path.join(primaryRepoDir, '.cka'), { recursive: true });
    fs.mkdirSync(path.join(worktreeDir, '.cka'), { recursive: true });
    const prep = prepareDatabaseEnvironment({
      mode: 'pr-preview',
      primaryRepoDir,
      worktreeDir,
      tunnelEnabled: true,
      baseEnv: {
        PATH: process.env.PATH,
        CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH: validHash,
        CKA_PREVIEW_TUNNEL_FOO: 'secret',
        CKA_LOCKSCREEN_ENABLED: 'true',
        CKA_LOCKSCREEN_TTL_SECONDS: '28800',
        CKA_LOCKSCREEN_PASSPHRASE_HASH: validHash,
        CKA_LOCKSCREEN_SIGNING_SECRET: 'secret-signing',
        CKA_TERMINAL_ADMIN_ENABLED: 'true',
        CKA_TERMINAL_ADMIN_PASSPHRASE_HASH: 'secret-admin',
        CKA_TERMINAL_SANDBOX_MODE: 'host',
      },
    });
    assert.equal(prep.childEnv.CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH, undefined);
    assert.equal(prep.childEnv.CKA_PREVIEW_TUNNEL_FOO, undefined);
    assert.equal(prep.childEnv.CKA_LOCKSCREEN_ENABLED, undefined);
    assert.equal(prep.childEnv.CKA_LOCKSCREEN_TTL_SECONDS, undefined);
    assert.equal(prep.childEnv.CKA_LOCKSCREEN_PASSPHRASE_HASH, undefined);
    assert.equal(prep.childEnv.CKA_LOCKSCREEN_SIGNING_SECRET, undefined);
    assert.equal(prep.childEnv.CKA_TERMINAL_ADMIN_ENABLED, undefined);
    assert.equal(prep.childEnv.CKA_TERMINAL_ADMIN_PASSPHRASE_HASH, undefined);
    assert.equal(prep.childEnv.CKA_TERMINAL_SANDBOX_MODE, 'container');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 5b. /ws/terminal MUST fail closed (403) when terminalSandbox.ts is absent on disk
  const upstreams = await startMockUpstreamServers();
  const proxyNoSandbox = createPreviewTunnelProxy({
    parsedHash,
    proxyPort: 0,
    allowZeroPort: true,
    webUpstreamPort: upstreams.webPort,
    apiUpstreamPort: upstreams.apiPort,
    hasTerminalSandboxOnDisk: false,
    initialTunnelOrigin: TEST_TUNNEL_ORIGIN,
  });
  const { port: noSandboxPort } = await proxyNoSandbox.listen();
  try {
    const { cookiePair } = await unlockProxy(noSandboxPort);
    const wsBlocked = await sendRawHttpUpgrade({
      port: noSandboxPort,
      reqPath: '/ws/terminal?session=abc',
      headers: {
        Origin: TEST_TUNNEL_ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        Cookie: cookiePair,
      },
    });
    assert.equal(wsBlocked.statusCode, 403, 'Must fail closed on /ws/terminal when terminalSandbox.ts is absent');
    wsBlocked.socket.destroy();
    assert.equal(upstreams.wsConnections.length, 0, 'Unsandboxed /ws/terminal must never reach :5174');
  } finally {
    await proxyNoSandbox.close();
  }

  // 5c. /ws/terminal succeeds with full duplex relay & normalized headers when terminalSandbox.ts is present
  const proxyWithSandbox = createPreviewTunnelProxy({
    parsedHash,
    proxyPort: 0,
    allowZeroPort: true,
    webUpstreamPort: upstreams.webPort,
    apiUpstreamPort: upstreams.apiPort,
    hasTerminalSandboxOnDisk: true,
    initialTunnelOrigin: TEST_TUNNEL_ORIGIN,
  });
  const { port: sandboxPort } = await proxyWithSandbox.listen();
  try {
    // Unauthenticated WS upgrade -> 401 before reaching :5174
    const unauthWs = await sendRawHttpUpgrade({
      port: sandboxPort,
      reqPath: '/ws/terminal?session=abc',
      headers: {
        Origin: TEST_TUNNEL_ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
      },
    });
    assert.equal(unauthWs.statusCode, 401);
    unauthWs.socket.destroy();
    assert.equal(upstreams.wsConnections.length, 0);

    // Authenticated WS upgrade -> 101 Switching Protocols + full duplex echo + stripped tunnel cookie
    const { cookiePair } = await unlockProxy(sandboxPort);
    const wsOk = await sendRawHttpUpgrade({
      port: sandboxPort,
      reqPath: '/ws/terminal?session=abc',
      headers: {
        Origin: TEST_TUNNEL_ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        Cookie: `${cookiePair}; cka_session=ws-sess-1`,
      },
    });
    assert.equal(wsOk.statusCode, 101);
    assert.equal(upstreams.wsConnections.length, 1);
    assert.equal(upstreams.wsConnections[0].url, '/ws/terminal?session=abc');
    assert.equal(upstreams.wsConnections[0].headers.host, `127.0.0.1:${upstreams.apiPort}`);
    assert.equal(upstreams.wsConnections[0].headers.origin, `http://127.0.0.1:${upstreams.webPort}`);
    assert.equal(upstreams.wsConnections[0].headers.referer, `http://127.0.0.1:${upstreams.webPort}/`);
    assert.equal(upstreams.wsConnections[0].headers.cookie, 'cka_session=ws-sess-1');

    const echoed = await new Promise((resolve) => {
      wsOk.socket.once('data', (chunk) => resolve(chunk.toString('utf8')));
      wsOk.socket.write('kubectl get pods');
    });
    assert.equal(echoed, 'ECHO:kubectl get pods');
    wsOk.socket.destroy();
  } finally {
    await proxyWithSandbox.close();
    await upstreams.close();
  }
});

test('6. CTG-EDGE-05 & CTG-EDGE-06: Scrubbed cloudflared env/argv, guaranteed teardown (post-merge, rollback, TTL), Jenkins output & Telegram button lifecycle', async () => {
  const validHash = await generateTestScryptHash(TEST_PASSPHRASE);
  const tmp = makeTempDir();
  const upstreams = await startMockUpstreamServers();
  const logs = [];
  const logger = { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) };

  // Pure unit checks for scrubbed env and argv
  const scrubbedEnv = buildScrubbedCloudflaredEnv({
    PATH: '/opt/homebrew/bin:/usr/bin',
    HOME: '/Users/tester',
    TMPDIR: '/tmp',
    CKA_LOCKSCREEN_PASSPHRASE_HASH: validHash,
    LOCAL_PREVIEW_HOOK_TOKEN: TEST_HOOK_TOKEN,
    GITHUB_TOKEN: 'should-never-appear',
  });
  assert.deepEqual(Object.keys(scrubbedEnv).sort(), ['HOME', 'PATH', 'TMPDIR']);
  assert.deepEqual(buildCloudflaredArgs(15177), [
    'tunnel',
    '--no-autoupdate',
    '--protocol',
    'http2',
    '--metrics',
    '127.0.0.1:0',
    '--url',
    'http://127.0.0.1:15177',
  ]);

  try {
    const primaryRepoDir = path.join(tmp, 'primary');
    const previewRootDir = path.join(tmp, 'preview-root');
    const worktreeDir = path.join(previewRootDir, 'worktree');
    const fakeBin = path.join(tmp, 'cloudflared');
    fs.mkdirSync(path.join(primaryRepoDir, '.cka'), { recursive: true });
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(
      path.join(primaryRepoDir, '.env'),
      [
        `CKA_LOCKSCREEN_PASSPHRASE_HASH='${validHash}'`,
        'CKA_LOCKSCREEN_SIGNING_SECRET=signing-secret-must-be-stripped',
        'CKA_TERMINAL_SANDBOX_MODE=host',
        'KEEP_APP_SETTING=yes',
        '',
      ].join('\n'),
      { mode: 0o600 }
    );

    const cfMock = createMockCloudflaredSpawner({ emitUrl: TEST_TUNNEL_ORIGIN, emitDelayMs: 5 });
    const runShSpawned = [];
    let nextAppPid = 52000;

    const deployer = createPreviewDeployer({
      primaryRepoDir,
      previewRootDir,
      readyTimeoutMs: 500,
      stopGraceMs: 50,
      healthPollMs: 10,
      baseEnv: {
        PATH: `${tmp}:/usr/bin:/bin`,
        HOME: tmp,
        TMPDIR: tmp,
        LOCAL_PREVIEW_HOOK_TOKEN: TEST_HOOK_TOKEN,
      },
      execFileAsync: async (cmd, args) => {
        if (cmd === 'git' && args.includes('worktree') && args.includes('add')) {
          fs.mkdirSync(path.join(worktreeDir, 'packages', 'backend', 'src'), { recursive: true });
          fs.writeFileSync(path.join(worktreeDir, '.git'), 'gitdir: ../primary/.git/worktrees/worktree\n');
          fs.writeFileSync(path.join(worktreeDir, 'package-lock.json'), '{"lockfileVersion":3}\n');
          fs.writeFileSync(path.join(worktreeDir, 'packages', 'backend', 'src', 'terminalSandbox.ts'), '// sandbox\n');
          fs.mkdirSync(path.join(worktreeDir, 'node_modules'), { recursive: true });
          return { stdout: '', stderr: '' };
        }
        if (cmd === 'git' && args[0] === 'rev-parse') return { stdout: `${SHA_DEV}\n`, stderr: '' };
        if (cmd === 'lsof') {
          const e = new Error('none');
          e.code = 1;
          throw e;
        }
        return { stdout: '', stderr: '' };
      },
      spawnImpl: (cmd, args, opts) => {
        const em = new EventEmitter();
        em.pid = nextAppPid++;
        em.unref = () => {};
        runShSpawned.push({ cmd, args, opts, pid: em.pid, em });
        return em;
      },
      killImpl: (pid, sig) => {
        const rec = runShSpawned.find((r) => -r.pid === pid || r.pid === pid);
        if (rec) rec.em.emit('exit', 0, sig);
      },
      fetchImpl: async () => ({ status: 200 }),
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
      tunnelConfig: {
        proxyPort: 0,
        allowZeroProxyPort: true,
        cloudflaredBin: fakeBin,
        webUpstreamPort: upstreams.webPort,
        apiUpstreamPort: upstreams.apiPort,
        spawnImpl: cfMock.spawnImpl,
        killImpl: cfMock.killImpl,
        maxTtlMs: 60_000,
        stopGraceMs: 30,
        logger,
      },
    });

    const daemon = createPreviewServer({
      host: '127.0.0.1',
      port: 0,
      allowZeroPort: true,
      hookToken: TEST_HOOK_TOKEN,
      deployer,
    });
    const daemonAddr = await daemon.listen();
    const daemonPort = daemonAddr.port;

    try {
      // 6a. Deploy pr-preview -> tunnel starts with scrubbed env/argv, worktree .env stripped + container sandbox enforced
      const deployRes = await sendHttp({
        port: daemonPort,
        method: 'POST',
        path: '/v1/preview-deploy',
        headers: { Authorization: `Bearer ${TEST_HOOK_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'pr-preview', sha: SHA_PR }),
      });
      assert.equal(deployRes.status, 200);
      assert.equal(deployRes.json.tunnelStatus, 'active');
      assert.equal(deployRes.json.tunnelUrl, TEST_TUNNEL_ORIGIN);

      // Verify cloudflared spawn hygiene
      assert.equal(cfMock.spawned.length, 1);
      assert.equal(cfMock.spawned[0].opts.shell, false);
      assert.deepEqual(Object.keys(cfMock.spawned[0].opts.env).sort(), ['HOME', 'PATH', 'TMPDIR']);
      assert.equal(cfMock.spawned[0].args.includes('--token'), false);
      assert.equal(cfMock.spawned[0].args[0], 'tunnel');
      assert.equal(cfMock.spawned[0].args[1], '--no-autoupdate');
      assert.equal(cfMock.spawned[0].args[2], '--protocol');
      assert.equal(cfMock.spawned[0].args[3], 'http2');
      assert.equal(cfMock.spawned[0].args[4], '--metrics');
      assert.equal(cfMock.spawned[0].args[5], '127.0.0.1:0');

      // Verify worktree/.env and ./run.sh childEnv stripped secrets & enforced container sandbox
      const wtEnv = fs.readFileSync(path.join(worktreeDir, '.env'), 'utf8');
      assert.equal(wtEnv.includes(validHash), false);
      assert.equal(wtEnv.includes('CKA_LOCKSCREEN_SIGNING_SECRET'), false);
      assert.match(wtEnv, /^CKA_TERMINAL_SANDBOX_MODE=container$/m);
      assert.equal(runShSpawned[0].opts.env.CKA_TERMINAL_SANDBOX_MODE, 'container');
      assert.equal(runShSpawned[0].opts.env.CKA_LOCKSCREEN_PASSPHRASE_HASH, undefined);

      // Verify daemon /healthz exposes tunnelStatus & tunnelUrl
      const health1 = await sendHttp({ port: daemonPort, path: '/healthz' });
      assert.equal(health1.status, 200);
      assert.equal(health1.json.activeMode, 'pr-preview');
      assert.equal(health1.json.activeSha, SHA_PR);
      assert.equal(health1.json.tunnelStatus, 'active');
      assert.equal(health1.json.tunnelUrl, TEST_TUNNEL_ORIGIN);

      // Verify Jenkins flow reports Cloudflare HTTPS Preview in Stage 4/5 output & summary/context
      const ciStateDir = path.join(tmp, 'ci-state');
      fs.mkdirSync(ciStateDir, { recursive: true });
      fs.writeFileSync(
        path.join(ciStateDir, 'resolved-target.json'),
        JSON.stringify({ mode: 'pr', repo: 'albaragista/cka-simulator', prNumber: 143, headBranch: 'feat/test', baseBranch: 'development', headSha: SHA_PR })
      );
      fs.writeFileSync(
        path.join(ciStateDir, 'github-checks-report.json'),
        JSON.stringify({ mode: 'pr', prNumber: 143, headBranch: 'feat/test', baseBranch: 'development', headSha: SHA_PR, overallStatus: 'passed', checks: [] })
      );
      const jenkinsPreview = await triggerLocalPreview(
        {
          CI_STATE_DIR: ciStateDir,
          LOCAL_PREVIEW_MODE: 'pr-preview',
          LOCAL_PREVIEW_HOOK_TOKEN: TEST_HOOK_TOKEN,
          LOCAL_PREVIEW_HOOK_URL: `http://127.0.0.1:${daemonPort}/v1/preview-deploy`,
        },
        {
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            text: async () => JSON.stringify(deployRes.json),
          }),
        }
      );
      assert.equal(jenkinsPreview.tunnelUrl, TEST_TUNNEL_ORIGIN);
      const summaryTxt = fs.readFileSync(path.join(ciStateDir, 'github-checks-summary.txt'), 'utf8');
      assert.match(summaryTxt, new RegExp(`Cloudflare HTTPS Preview: ${TEST_TUNNEL_ORIGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
      const ctxMd = fs.readFileSync(path.join(ciStateDir, 'interactive-context.md'), 'utf8');
      assert.match(ctxMd, /\*\*Cloudflare HTTPS Preview:\*\*/);

      // Invalid tunnel URLs are ignored by Jenkins formatters
      assert.equal(
        formatChecksReport({
          target: { mode: 'pr', prNumber: 1, headBranch: 'b', baseBranch: 'development', headSha: SHA_PR },
          checks: [],
          overallStatus: 'passed',
          cloudflareTunnelUrl: 'https://evil.example.com',
        }).includes('Cloudflare HTTPS Preview'),
        false
      );
      assert.equal(
        formatInteractiveContextMarkdown({
          target: { mode: 'pr', prNumber: 1, headBranch: 'b', baseBranch: 'development', headSha: SHA_PR },
          checks: [],
          overallStatus: 'passed',
          cloudflareTunnelUrl: 'https://evil.example.com',
        }).includes('Cloudflare HTTPS Preview'),
        false
      );

      // 6b. Telegram bridge queries /healthz, adds clickable link + top 🌐 Open HTTPS Preview button, and removes it on verdict!
      const liveDiscovered = await fetchActivePreviewTunnelUrl({
        healthzUrl: `http://127.0.0.1:${daemonPort}/healthz`,
        expectedHeadSha: SHA_PR,
      });
      assert.equal(liveDiscovered, TEST_TUNNEL_ORIGIN);

      // Mismatched SHA must NOT return tunnelUrl
      const mismatchedSha = await fetchActivePreviewTunnelUrl({
        healthzUrl: `http://127.0.0.1:${daemonPort}/healthz`,
        expectedHeadSha: SHA_DEV,
      });
      assert.equal(mismatchedSha, null);

      // Unreachable healthz falls back non-fatally to null
      const unreachable = await fetchActivePreviewTunnelUrl({
        healthzUrl: 'http://127.0.0.1:1/healthz',
        expectedHeadSha: SHA_PR,
        timeoutMs: 250,
      });
      assert.equal(unreachable, null);

      // 302 redirect on healthz MUST be rejected via redirect: 'error'
      const redirectServer = http.createServer((_req, res) => {
        res.writeHead(302, { Location: `http://127.0.0.1:${daemonPort}/healthz` });
        res.end();
      });
      const redirAddr = await new Promise((resolve, reject) => {
        redirectServer.once('error', reject);
        redirectServer.listen(0, '127.0.0.1', () => resolve(redirectServer.address()));
      });
      try {
        const redirResult = await fetchActivePreviewTunnelUrl({
          healthzUrl: `http://127.0.0.1:${redirAddr.port}/healthz`,
          expectedHeadSha: SHA_PR,
        });
        assert.equal(redirResult, null, 'Redirecting healthz must be rejected via redirect: error');
      } finally {
        await new Promise((r) => redirectServer.close(r));
      }

      // End-to-end Telegram bridge approval card & post-verdict button removal
      const tgCalls = [];
      const mockTgClient = {
        sendMessage: async (args) => {
          tgCalls.push({ method: 'sendMessage', args });
          return { message_id: 777 };
        },
        editMessageText: async (args) => {
          tgCalls.push({ method: 'editMessageText', args });
          return { message_id: args.messageId };
        },
        answerCallbackQuery: async () => true,
        getUpdates: async () => [],
      };
      const mockJenkinsClient = {
        checkHealth: async () => true,
        findPendingQuestion: async () => ({ id: 'q-143', status: 'PENDING' }),
        getQuestion: async () => ({ found: true, status: 200, question: { id: 'q-143', status: 'PENDING' } }),
        answerQuestion: async () => ({ ok: true, conflict: false }),
      };
      const bridgeStateDir = path.join(tmp, 'tg-state');
      const bridge = createTelegramJenkinsBridge({
        host: '127.0.0.1',
        port: 0,
        allowZeroPort: true,
        stateDir: bridgeStateDir,
        telegramChatId: '987654321',
        telegramAllowedUserId: '987654321',
        botToken: `123456789:${['AAH', '_', 'testTokenValue123456789012345678'].join('')}`,
        callbackSigningSecret: ['cb', 'sign', 'secret', '0'.repeat(28)].join('-'),
        hookToken: ['tg', 'hook', 'token', '1'.repeat(28)].join('-'),
        jenkinsApiToken: ['jk', 'api', 'token', '2'.repeat(16)].join('-'),
        localPreviewHealthzUrl: `http://127.0.0.1:${daemonPort}/healthz`,
        pollEnabled: false,
        telegramClient: mockTgClient,
        jenkinsClient: mockJenkinsClient,
      });

      await bridge.handleEvent({
        event: 'approval_requested',
        job: 'sample',
        buildNumber: 143,
        buildUrl: 'http://localhost:8080/job/sample/143/',
        flowMode: 'pr',
        prNumber: 143,
        prTitle: 'Cloudflare Stage 4 Preview Tunnel',
        githubPrUrl: 'https://github.com/albaragista/cka-simulator/pull/143',
        headBranch: 'feat/ci-cloudflare-stage4-preview-tunnel',
        baseBranch: 'development',
        headSha: SHA_PR,
        vercelPreviewUrl: '',
        localPreviewUrl: 'http://localhost:5173',
        checksSummary: 'All checks passed',
        enableSsmDeploy: false,
        slaMinutes: 60,
        questionId: 'q-143',
      });

      const approvalMsg = tgCalls.find((c) => c.method === 'sendMessage');
      assert.ok(approvalMsg, 'Expected Telegram approval card sendMessage');
      assert.match(approvalMsg.args.text, new RegExp(`<a href="${TEST_TUNNEL_ORIGIN}">${TEST_TUNNEL_ORIGIN}</a>`));
      assert.deepEqual(
        approvalMsg.args.replyMarkup.inline_keyboard[0],
        [{ text: '🌐 Open HTTPS Preview', url: TEST_TUNNEL_ORIGIN }],
        'Top inline button row must be 🌐 Open HTTPS Preview above Approve & Merge'
      );
      assert.equal(approvalMsg.args.replyMarkup.inline_keyboard[1][0].text, '✅ Approve & Merge');

      // Resolving via build_verdict removes 🌐 Open HTTPS Preview button completely
      await bridge.handleEvent({
        event: 'build_verdict',
        job: 'sample',
        buildNumber: 143,
        buildUrl: 'http://localhost:8080/job/sample/143/',
        flowMode: 'pr',
        prNumber: 143,
        headBranch: 'feat/ci-cloudflare-stage4-preview-tunnel',
        baseBranch: 'development',
        headSha: SHA_PR,
        result: 'SUCCESS',
        merged: true,
      });

      const editLock = tgCalls.find((c) => c.method === 'editMessageText');
      assert.ok(editLock, 'Expected editMessageText locking approval card on build_verdict');
      assert.deepEqual(editLock.args.replyMarkup, { inline_keyboard: [] }, '🌐 Open HTTPS Preview button must be removed on verdict');

      // Also verify formatApprovalCardMessage strips buttons when consumed=true
      const consumedCard = formatApprovalCardMessage(
        {
          job: 'sample',
          buildNumber: 143,
          headSha: SHA_PR,
          baseBranch: 'development',
          cloudflareTunnelUrl: TEST_TUNNEL_ORIGIN,
          consumed: true,
        },
        { secret: 'x'.repeat(32), includeActionButtons: true }
      );
      assert.deepEqual(consumedCard.replyMarkup, { inline_keyboard: [] });

      // 6c. Hold an open WS socket through the tunnel, then trigger post-merge -> socket destroyed, key wiped, cloudflared killed!
      const activeProxy = deployer.tunnelController.getActiveProxy();
      const proxyPort = activeProxy.getBoundPort();
      const { cookiePair } = await unlockProxy(proxyPort);
      const wsConn = await sendRawHttpUpgrade({
        port: proxyPort,
        reqPath: '/ws/terminal?session=live',
        headers: {
          Origin: TEST_TUNNEL_ORIGIN,
          'Sec-Fetch-Site': 'same-origin',
          Cookie: cookiePair,
        },
      });
      assert.equal(wsConn.statusCode, 101);
      let wsClosed = false;
      wsConn.socket.once('close', () => {
        wsClosed = true;
      });

      const postMergeRes = await sendHttp({
        port: daemonPort,
        method: 'POST',
        path: '/v1/preview-deploy',
        headers: { Authorization: `Bearer ${TEST_HOOK_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'post-merge' }),
      });
      assert.equal(postMergeRes.status, 200);
      assert.equal(postMergeRes.json.tunnelStatus, 'inactive');
      assert.equal(postMergeRes.json.tunnelUrl, null);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(wsClosed, true, 'Active WS socket must be destroyed immediately on post-merge teardown');
      assert.equal(activeProxy.isSecretWiped(), true, 'Ephemeral tunnel secret must be wiped on teardown');
      assert.equal(cfMock.spawned[0].killedSignals.includes('SIGTERM'), true, 'cloudflared must receive SIGTERM on post-merge');

      const healthAfterPostMerge = await sendHttp({ port: daemonPort, path: '/healthz' });
      assert.equal(healthAfterPostMerge.json.tunnelUrl, null);
      assert.equal(healthAfterPostMerge.json.tunnelStatus, 'inactive');

      // 6d. Verify rollback-development also tears down an active pr-preview tunnel
      const redeployRes = await sendHttp({
        port: daemonPort,
        method: 'POST',
        path: '/v1/preview-deploy',
        headers: { Authorization: `Bearer ${TEST_HOOK_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'pr-preview', sha: SHA_PR }),
      });
      assert.equal(redeployRes.json.tunnelUrl, TEST_TUNNEL_ORIGIN);
      assert.equal(cfMock.spawned.length, 2);

      const rollbackRes = await sendHttp({
        port: daemonPort,
        method: 'POST',
        path: '/v1/preview-deploy',
        headers: { Authorization: `Bearer ${TEST_HOOK_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'rollback-development' }),
      });
      assert.equal(rollbackRes.status, 200);
      assert.equal(rollbackRes.json.tunnelUrl, null);
      assert.equal(cfMock.spawned[1].killedSignals.includes('SIGTERM'), true, 'cloudflared must be killed on rollback-development');

      // 6e. Verify maxTtlMs watchdog automatically tears down tunnel
      const ttlMock = createMockCloudflaredSpawner({ emitUrl: TEST_TUNNEL_ORIGIN, emitDelayMs: 5 });
      const ttlController = createPreviewTunnelController({
        proxyPort: 0,
        allowZeroProxyPort: true,
        cloudflaredBin: fakeBin,
        spawnImpl: ttlMock.spawnImpl,
        killImpl: ttlMock.killImpl,
        maxTtlMs: 60,
        stopGraceMs: 20,
        logger,
      });
      const ttlStart = await ttlController.start({
        baseEnv: { CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH: validHash },
        primaryRepoDir,
        worktreeDir,
      });
      assert.equal(ttlStart.status, 'active');
      assert.equal(ttlStart.url, TEST_TUNNEL_ORIGIN);
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(ttlController.getState().tunnelUrl, null);
      assert.equal(ttlController.getState().tunnelStatus, 'ttl_expired');
      assert.equal(ttlMock.spawned[0].killedSignals.includes('SIGTERM'), true);

      // 6f. Verify 25-failure circuit breaker via createPreviewTunnelController kills cloudflared and clears state
      const cbMock = createMockCloudflaredSpawner({ emitUrl: TEST_TUNNEL_ORIGIN, emitDelayMs: 5 });
      const cbController = createPreviewTunnelController({
        proxyPort: 0,
        allowZeroProxyPort: true,
        cloudflaredBin: fakeBin,
        spawnImpl: cbMock.spawnImpl,
        killImpl: cbMock.killImpl,
        maxTtlMs: 60_000,
        stopGraceMs: 20,
        scryptDeriveFn: async (_p, _s, keylen) => Buffer.alloc(keylen, 0xff),
        logger,
      });
      const cbStart = await cbController.start({
        baseEnv: { CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH: validHash },
        primaryRepoDir,
        worktreeDir,
      });
      assert.equal(cbStart.status, 'active');
      const cbPort = cbController.getActiveProxy().getBoundPort();
      for (let ipIdx = 0; ipIdx < 5; ipIdx += 1) {
        for (let attempt = 0; attempt < 5; attempt += 1) {
          await unlockProxy(cbPort, `wrong-${ipIdx}-${attempt}`, {
            'CF-Connecting-IP': `198.51.100.${50 + ipIdx}`,
          });
        }
      }
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(cbController.getState().tunnelUrl, null);
      assert.equal(cbController.getState().tunnelStatus, 'circuit_breaker');
      assert.equal(cbMock.spawned[0].killedSignals.includes('SIGTERM'), true, 'cloudflared must be killed on 25-failure circuit breaker');

      // CTG-EDGE-06: Verify zero secrets in any captured logs
      for (const line of logs) {
        assert.equal(line.includes(TEST_PASSPHRASE), false);
        assert.equal(line.includes(validHash), false);
        assert.equal(line.includes(TEST_HOOK_TOKEN), false);
        assert.equal(line.includes(`${TUNNEL_COOKIE_NAME}=`), false);
      }
    } finally {
      await daemon.close();
    }
  } finally {
    await upstreams.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('7. QA P0-1 & SEC-44-01(b): /@fs allowlists strictly realpathSync(worktreeDir/node_modules) while blocking escapes, dotfiles, and /@id/*@fs', async () => {
  const validHash = await generateTestScryptHash(TEST_PASSPHRASE);
  const parsedHash = parseScryptPassphraseHash(validHash);
  const tmp = makeTempDir();
  const upstreams = await startMockUpstreamServers();

  // Mirror real production path containing a dot-directory ancestor (~/.orca/cka-local-preview/worktree)
  const worktreeDir = path.join(tmp, '.orca', 'cka-local-preview', 'worktree');
  const nodeModulesDir = path.join(worktreeDir, 'node_modules');
  const xtermCss = path.join(nodeModulesDir, '@xterm', 'xterm', 'css', 'xterm.css');
  const viteEnvMjs = path.join(nodeModulesDir, 'vite', 'dist', 'client', 'env.mjs');
  const viteDepsReact = path.join(nodeModulesDir, '.vite', 'deps', 'react.js');
  const dotBinEvil = path.join(nodeModulesDir, '.bin', 'evil.js');
  const pkgEnvFile = path.join(nodeModulesDir, 'pkg', '.env');
  const worktreeEnv = path.join(worktreeDir, '.env');
  const backendMain = path.join(worktreeDir, 'packages', 'backend', 'src', 'main.ts');

  fs.mkdirSync(path.dirname(xtermCss), { recursive: true });
  fs.mkdirSync(path.dirname(viteEnvMjs), { recursive: true });
  fs.mkdirSync(path.dirname(viteDepsReact), { recursive: true });
  fs.mkdirSync(path.dirname(dotBinEvil), { recursive: true });
  fs.mkdirSync(path.dirname(pkgEnvFile), { recursive: true });
  fs.mkdirSync(path.dirname(backendMain), { recursive: true });

  fs.writeFileSync(xtermCss, '.xterm { color: #fff; }\n');
  fs.writeFileSync(viteEnvMjs, 'export const env = {};\n');
  fs.writeFileSync(viteDepsReact, 'export default {};\n');
  fs.writeFileSync(dotBinEvil, 'console.log("nope");\n');
  fs.writeFileSync(pkgEnvFile, 'SECRET=nope\n');
  fs.writeFileSync(worktreeEnv, 'SECRET=worktree-env\n', { mode: 0o600 });
  fs.writeFileSync(backendMain, '// backend\n');

  const symlinkToEnv = path.join(nodeModulesDir, 'escape-env');
  const symlinkToPasswd = path.join(nodeModulesDir, 'escape-passwd');
  fs.symlinkSync(worktreeEnv, symlinkToEnv);
  if (fs.existsSync('/etc/passwd')) {
    fs.symlinkSync('/etc/passwd', symlinkToPasswd);
  }

  const realWorktreeDir = fs.realpathSync(worktreeDir);
  const proxy = createPreviewTunnelProxy({
    parsedHash,
    proxyPort: 0,
    allowZeroPort: true,
    webUpstreamPort: upstreams.webPort,
    apiUpstreamPort: upstreams.apiPort,
    hasTerminalSandboxOnDisk: true,
    worktreeDir,
    initialTunnelOrigin: TEST_TUNNEL_ORIGIN,
  });

  const { port } = await proxy.listen();
  try {
    // Allowed /@fs paths MUST still require tunnel authentication when unauthenticated
    const unauthFs = await sendHttp({
      port,
      path: `/@fs${realWorktreeDir}/node_modules/@xterm/xterm/css/xterm.css`,
    });
    assert.equal(unauthFs.status, 401);

    const { cookiePair } = await unlockProxy(port);

    // Legitimate hoisted Vite node_modules imports MUST succeed with 200
    for (const allowedPath of [
      `/@fs${realWorktreeDir}/node_modules/@xterm/xterm/css/xterm.css`,
      `/@fs${worktreeDir}/node_modules/@xterm/xterm/css/xterm.css`,
      `/@fs${realWorktreeDir}/node_modules/vite/dist/client/env.mjs`,
      `/@fs${realWorktreeDir}/node_modules/.vite/deps/react.js`,
      '/node_modules/.vite/deps/react.js',
    ]) {
      if (allowedPath.startsWith('/@fs/')) {
        assert.equal(
          isAllowedWorktreeNodeModulesFsPath(allowedPath, { worktreeDir }),
          true,
          `Expected allowlist match for ${allowedPath}`
        );
      }
      const res = await sendHttp({ port, path: allowedPath, headers: { Cookie: cookiePair } });
      assert.equal(res.status, 200, `Expected 200 for allowed Vite asset ${allowedPath}`);
    }

    const allowedCount = upstreams.webRequests.length;

    // Arbitrary /@fs targets, escaping symlinks, hidden files in node_modules, and /@id/*@fs MUST return 404
    const blockedPaths = [
      `/@fs${realWorktreeDir}/.env`,
      `/@fs${realWorktreeDir}/packages/backend/src/main.ts`,
      '/@fs/etc/passwd',
      `/@fs${realWorktreeDir}/node_modules/escape-env`,
      `/@fs${realWorktreeDir}/node_modules/.bin/evil.js`,
      `/@fs${realWorktreeDir}/node_modules/pkg/.env`,
      `/@fs${realWorktreeDir}/node_modules`,
      '/@id/__x00__@fs/etc/passwd',
    ];
    if (fs.existsSync('/etc/passwd')) {
      blockedPaths.push(`/@fs${realWorktreeDir}/node_modules/escape-passwd`);
    }

    for (const blockedPath of blockedPaths) {
      const res = await sendHttp({ port, path: blockedPath, headers: { Cookie: cookiePair } });
      assert.equal(res.status, 404, `Expected 404 for blocked path ${blockedPath}`);
      assertMandatorySecurityHeaders(res.headers);
    }

    assert.equal(upstreams.webRequests.length, allowedCount, 'Blocked /@fs and /@id paths must never reach Vite upstream');
  } finally {
    await proxy.close();
    await upstreams.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('8. QA P1-1 & QA P2-1: Malformed/NUL query strings fail closed (400) and RFC 9110 + Connection-nominated hop-by-hop response headers are stripped', async () => {
  // 8a. Unit check: mergeProxyResponseHeaders strips RFC 9110 + dynamic Connection-nominated headers while preserving mandatory security headers
  const merged = mergeProxyResponseHeaders({
    Connection: 'close, x-custom-hop, cache-control',
    'Keep-Alive': 'timeout=5',
    'Transfer-Encoding': 'chunked',
    Upgrade: 'h2c',
    'Proxy-Authenticate': 'Basic realm="x"',
    'Proxy-Authorization': 'Basic abc',
    TE: 'trailers',
    Trailer: 'Expires',
    'X-Custom-Hop': 'secret-hop-val',
    'Content-Type': 'text/plain; charset=utf-8',
    'X-App-Safe': 'preserved',
  });
  for (const strippedKey of [
    'connection',
    'keep-alive',
    'transfer-encoding',
    'upgrade',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'x-custom-hop',
  ]) {
    assert.equal(strippedKey in merged, false, `Expected hop-by-hop header '${strippedKey}' to be stripped`);
  }
  assert.equal(merged['content-type'], 'text/plain; charset=utf-8');
  assert.equal(merged['x-app-safe'], 'preserved');
  assertMandatorySecurityHeaders(merged);

  // 8b. Live integration check: QA P1-1 query validation + QA P2-1 keep-alive connection reuse against hop-by-hop upstream
  const validHash = await generateTestScryptHash(TEST_PASSPHRASE);
  const parsedHash = parseScryptPassphraseHash(validHash);
  const upstreamHits = [];
  const hopUpstream = http.createServer((req, res) => {
    upstreamHits.push(req.url);
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Connection', 'close, x-custom-hop');
    res.setHeader('Keep-Alive', 'timeout=5');
    res.setHeader('Upgrade', 'h2c');
    res.setHeader('X-Custom-Hop', 'secret');
    res.setHeader('X-App-Safe', 'ok');
    res.writeHead(200);
    res.write('export const ok = ');
    res.end('true;\n');
  });
  const hopUpstreamAddr = await new Promise((resolve, reject) => {
    hopUpstream.once('error', reject);
    hopUpstream.listen(0, '127.0.0.1', () => resolve(hopUpstream.address()));
  });

  const proxy = createPreviewTunnelProxy({
    parsedHash,
    proxyPort: 0,
    allowZeroPort: true,
    webUpstreamPort: hopUpstreamAddr.port,
    apiUpstreamPort: hopUpstreamAddr.port,
    hasTerminalSandboxOnDisk: true,
    initialTunnelOrigin: TEST_TUNNEL_ORIGIN,
  });
  const { port } = await proxy.listen();
  const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });

  const sendPooled = (reqPath, headers) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: reqPath,
          method: 'GET',
          agent: keepAliveAgent,
          headers,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            resolve({
              status: res.statusCode,
              headers: res.headers,
              text: Buffer.concat(chunks).toString('utf8'),
              reusedSocket: req.reusedSocket,
            });
          });
        }
      );
      req.on('error', reject);
      req.end();
    });

  try {
    const { cookiePair } = await unlockProxy(port);

    // QA P1-1: Malformed UTF-8 / invalid % / %00 query strings MUST return 400 with zero upstream hits
    for (const badQueryPath of [
      '/?q=%E0%A4%A',
      '/?q=%ZZ',
      '/?q=%00',
      '/src/main.tsx?q=%E0%A4%A',
    ]) {
      assert.equal(canonicalizeTunnelRequestTarget(badQueryPath), null, `Expected canonicalizer rejection for ${badQueryPath}`);
      const res = await sendHttp({ port, path: badQueryPath, headers: { Cookie: cookiePair } });
      assert.equal(res.status, 400, `Expected 400 for malformed query ${badQueryPath}`);
      assertMandatorySecurityHeaders(res.headers);
    }
    assert.equal(upstreamHits.length, 0, 'Malformed query strings must never reach upstream Vite');

    // QA P1-1 + QA P2-1: Valid query strings succeed back-to-back over a single keep-alive HTTP/1.1 connection
    const first = await sendPooled('/src/main.tsx?v=12345&t=abc%20def', { Cookie: cookiePair });
    assert.equal(first.status, 200);
    assert.equal(first.text, 'export const ok = true;\n');
    assert.equal(first.headers['x-custom-hop'], undefined);
    assert.equal(first.headers.upgrade, undefined);
    assert.equal(first.headers['x-app-safe'], 'ok');
    assert.notEqual(String(first.headers.connection || '').toLowerCase(), 'close');
    assertMandatorySecurityHeaders(first.headers);

    const second = await sendPooled('/src/main.tsx?v=67890&t=xyz%20123', { Cookie: cookiePair });
    assert.equal(second.status, 200);
    assert.equal(second.reusedSocket, true, 'Keep-alive pooled client should reuse socket cleanly without HPE_CLOSED_CONNECTION');
    assert.equal(second.text, 'export const ok = true;\n');
    assert.equal(second.headers['x-custom-hop'], undefined);
    assert.equal(second.headers.upgrade, undefined);
    assert.equal(second.headers['x-app-safe'], 'ok');
    assertMandatorySecurityHeaders(second.headers);

    assert.deepEqual(upstreamHits, [
      '/src/main.tsx?v=12345&t=abc%20def',
      '/src/main.tsx?v=67890&t=xyz%20123',
    ]);
  } finally {
    keepAliveAgent.destroy();
    await proxy.close();
    hopUpstream.closeAllConnections?.();
    await new Promise((r) => hopUpstream.close(r));
  }
});

test('9. iOS Safari / WebKit unlock: Referrer-Policy same-origin & ephemeral HMAC CSRF token for Origin: null / omitted-Origin unlock submits', async () => {
  const validHash = await generateTestScryptHash(TEST_PASSPHRASE);
  const parsedHash = parseScryptPassphraseHash(validHash);
  const upstreams = await startMockUpstreamServers();
  let currentNowMs = 1_700_000_000_000;
  let scryptCalls = 0;

  const countingScryptDerive = async (passphrase, salt, keylen, opts) => {
    scryptCalls += 1;
    return new Promise((resolve, reject) => {
      crypto.scrypt(passphrase, salt, keylen, opts, (err, key) => {
        if (err) reject(err);
        else resolve(key);
      });
    });
  };

  const proxy = createPreviewTunnelProxy({
    parsedHash,
    proxyPort: 0,
    allowZeroPort: true,
    webUpstreamPort: upstreams.webPort,
    apiUpstreamPort: upstreams.apiPort,
    hasTerminalSandboxOnDisk: true,
    initialTunnelOrigin: TEST_TUNNEL_ORIGIN,
    now: () => currentNowMs,
    scryptDeriveFn: countingScryptDerive,
  });

  const { port } = await proxy.listen();
  const extractCsrfToken = (html) => {
    const match = /<input\s+type="hidden"\s+name="csrf"\s+value="([^"]+)"\s*\/>/.exec(html);
    assert.ok(match, 'Expected hidden csrf input inside unlock HTML form');
    return match[1];
  };

  try {
    // 9a. GET / unlock page returns Referrer-Policy: same-origin and embeds HMAC CSRF token <issuedAtMs>.<base64url>
    const unlockPage = await sendHttp({ port, method: 'GET', path: '/' });
    assert.equal(unlockPage.status, 401);
    assert.equal(unlockPage.headers['referrer-policy'], 'same-origin');
    assertUnlockPageCspAndExtractNonce(unlockPage);
    const csrfToken = extractCsrfToken(unlockPage.text);
    assert.match(csrfToken, /^\d+\.[A-Za-z0-9_-]+$/);
    assert.equal(scryptCalls, 0);

    // 9c. Origin: null + Sec-Fetch-Site: same-site (sibling *.trycloudflare.com attacker) -> 403 even with valid CSRF and 0 scrypt calls
    const sameSiteAttack = await sendHttp({
      port,
      method: 'POST',
      path: '/__cka_tunnel_unlock',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'null',
        'Sec-Fetch-Site': 'same-site',
        'CF-Connecting-IP': '203.0.113.71',
      },
      body: `csrf=${encodeURIComponent(csrfToken)}&passphrase=${encodeURIComponent(TEST_PASSPHRASE)}`,
    });
    assert.equal(sameSiteAttack.status, 403);
    assert.deepEqual(sameSiteAttack.json, { error: 'ORIGIN_FORBIDDEN' });
    assert.equal(scryptCalls, 0, 'Sibling same-site attack must reject before scrypt');

    // Also reject Origin: null with cross-site, none, missing Sec-Fetch-Site, or non-form Content-Type (all 0 scrypt calls)
    for (const [label, headers] of [
      ['cross-site', { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'null', 'Sec-Fetch-Site': 'cross-site' }],
      ['none', { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'null', 'Sec-Fetch-Site': 'none' }],
      ['missing-sfs', { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'null' }],
      ['non-form-ct', { 'Content-Type': 'text/plain', Origin: 'null', 'Sec-Fetch-Site': 'same-origin' }],
      ['omitted-origin-same-site', { 'Content-Type': 'application/x-www-form-urlencoded', 'Sec-Fetch-Site': 'same-site' }],
    ]) {
      const res = await sendHttp({
        port,
        method: 'POST',
        path: '/__cka_tunnel_unlock',
        headers,
        body: `csrf=${encodeURIComponent(csrfToken)}&passphrase=${encodeURIComponent(TEST_PASSPHRASE)}`,
      });
      assert.equal(res.status, 403, `Expected 403 ORIGIN_FORBIDDEN for ${label}`);
      assert.deepEqual(res.json, { error: 'ORIGIN_FORBIDDEN' });
    }
    assert.equal(scryptCalls, 0);

    // 9e. Explicit sibling/evil Origin -> 403 ORIGIN_FORBIDDEN even with valid CSRF and Sec-Fetch-Site: same-origin
    const evilSiblingOrigin = await sendHttp({
      port,
      method: 'POST',
      path: '/__cka_tunnel_unlock',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'https://evil.trycloudflare.com',
        'Sec-Fetch-Site': 'same-origin',
      },
      body: `csrf=${encodeURIComponent(csrfToken)}&passphrase=${encodeURIComponent(TEST_PASSPHRASE)}`,
    });
    assert.equal(evilSiblingOrigin.status, 403);
    assert.deepEqual(evilSiblingOrigin.json, { error: 'ORIGIN_FORBIDDEN' });
    assert.equal(scryptCalls, 0);

    // 9d. Origin: null + Sec-Fetch-Site: same-origin with missing, forged, duplicate, or expired CSRF -> 403 with 0 scrypt calls and 0 lockouts
    const forgedSig = crypto.randomBytes(32).toString('base64url');
    const forgedToken = `${currentNowMs}.${forgedSig}`;
    for (const [label, body] of [
      ['missing-csrf', `passphrase=${encodeURIComponent(TEST_PASSPHRASE)}`],
      ['empty-csrf', `csrf=&passphrase=${encodeURIComponent(TEST_PASSPHRASE)}`],
      ['forged-csrf', `csrf=${encodeURIComponent(forgedToken)}&passphrase=${encodeURIComponent(TEST_PASSPHRASE)}`],
      ['malformed-csrf', `csrf=not-a-valid-token&passphrase=${encodeURIComponent(TEST_PASSPHRASE)}`],
      ['duplicate-csrf', `csrf=${encodeURIComponent(csrfToken)}&csrf=${encodeURIComponent(csrfToken)}&passphrase=${encodeURIComponent(TEST_PASSPHRASE)}`],
    ]) {
      const res = await sendHttp({
        port,
        method: 'POST',
        path: '/__cka_tunnel_unlock',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: 'null',
          'Sec-Fetch-Site': 'same-origin',
          'CF-Connecting-IP': '203.0.113.72',
        },
        body,
      });
      assert.equal(res.status, 403, `Expected 403 ORIGIN_FORBIDDEN for ${label}`);
      assert.deepEqual(res.json, { error: 'ORIGIN_FORBIDDEN' });
    }

    // Tampered CSRF even with matching Origin === TEST_TUNNEL_ORIGIN must also fail closed before scrypt
    const tamperedWithValidOrigin = await sendHttp({
      port,
      method: 'POST',
      path: '/__cka_tunnel_unlock',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: TEST_TUNNEL_ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        'CF-Connecting-IP': '203.0.113.72',
      },
      body: `csrf=${encodeURIComponent(forgedToken)}&passphrase=${encodeURIComponent(TEST_PASSPHRASE)}`,
    });
    assert.equal(tamperedWithValidOrigin.status, 403);
    assert.deepEqual(tamperedWithValidOrigin.json, { error: 'ORIGIN_FORBIDDEN' });
    assert.equal(scryptCalls, 0, 'Invalid/missing CSRF must never invoke scrypt');
    assert.equal(proxy.getStats().lockoutCount, 0, 'Invalid/missing CSRF must not touch IP lockout table');
    assert.equal(proxy.getStats().totalTunnelFailures, 0, 'Invalid/missing CSRF must not increment circuit breaker');

    // Expired CSRF (>= 15m TTL) -> 403 ORIGIN_FORBIDDEN with 0 scrypt calls
    currentNowMs += TUNNEL_UNLOCK_CSRF_TTL_MS;
    const expiredCsrfRes = await sendHttp({
      port,
      method: 'POST',
      path: '/__cka_tunnel_unlock',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'null',
        'Sec-Fetch-Site': 'same-origin',
        'CF-Connecting-IP': '203.0.113.73',
      },
      body: `csrf=${encodeURIComponent(csrfToken)}&passphrase=${encodeURIComponent(TEST_PASSPHRASE)}`,
    });
    assert.equal(expiredCsrfRes.status, 403);
    assert.deepEqual(expiredCsrfRes.json, { error: 'ORIGIN_FORBIDDEN' });
    assert.equal(scryptCalls, 0, 'Expired CSRF must reject before scrypt');

    // 9b. WebKit / iOS WebView simulation: fresh GET / -> extract CSRF -> POST with Origin: null + Sec-Fetch-Site: same-origin -> 303 + cookie!
    const freshUnlockPage = await sendHttp({ port, method: 'GET', path: '/' });
    assert.equal(freshUnlockPage.status, 401);
    const freshCsrf = extractCsrfToken(freshUnlockPage.text);

    // Wrong passphrase with Origin: null re-renders 401 form with a valid CSRF token for immediate retry
    const wrongPassWebkit = await sendHttp({
      port,
      method: 'POST',
      path: '/__cka_tunnel_unlock',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
        Origin: 'null',
        'Sec-Fetch-Site': 'same-origin',
        'CF-Connecting-IP': '203.0.113.74',
      },
      body: `csrf=${encodeURIComponent(freshCsrf)}&passphrase=wrong-passphrase`,
    });
    assert.equal(wrongPassWebkit.status, 401);
    assert.equal(wrongPassWebkit.headers['referrer-policy'], 'same-origin');
    const retryCsrf = extractCsrfToken(wrongPassWebkit.text);
    assert.equal(scryptCalls, 1);

    // Retry with correct passphrase + Origin: null + Sec-Fetch-Site: same-origin -> 303 See Other + __Host-cka_tunnel_gate cookie!
    const webkitUnlockOk = await sendHttp({
      port,
      method: 'POST',
      path: '/__cka_tunnel_unlock',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
        Origin: 'null',
        'Sec-Fetch-Site': 'same-origin',
        'CF-Connecting-IP': '203.0.113.74',
      },
      body: `csrf=${encodeURIComponent(retryCsrf)}&passphrase=${encodeURIComponent(TEST_PASSPHRASE)}`,
    });
    assert.equal(webkitUnlockOk.status, 303);
    assert.equal(webkitUnlockOk.headers.location, '/');
    assertMandatorySecurityHeaders(webkitUnlockOk.headers);
    const rawSetCookie = Array.isArray(webkitUnlockOk.headers['set-cookie'])
      ? webkitUnlockOk.headers['set-cookie'][0]
      : webkitUnlockOk.headers['set-cookie'];
    assert.ok(rawSetCookie && rawSetCookie.startsWith(`${TUNNEL_COOKIE_NAME}=`));
    const cookiePair = rawSetCookie.split(';')[0];
    assert.equal(scryptCalls, 2);

    // Omitted Origin + Sec-Fetch-Site: same-origin + valid CSRF also unlocks cleanly
    const omittedOriginUnlock = await sendHttp({
      port,
      method: 'POST',
      path: '/__cka_tunnel_unlock',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Sec-Fetch-Site': 'same-origin',
        'CF-Connecting-IP': '203.0.113.75',
      },
      body: `csrf=${encodeURIComponent(retryCsrf)}&passphrase=${encodeURIComponent(TEST_PASSPHRASE)}`,
    });
    assert.equal(omittedOriginUnlock.status, 303);
    assert.equal(omittedOriginUnlock.headers.location, '/');

    // Post-unlock defense-in-depth: Origin: null MUST remain strictly forbidden on /ws/terminal and mutating proxied API routes
    const nullOriginApiPost = await sendHttp({
      port,
      method: 'POST',
      path: '/api/study/test',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        Origin: 'null',
        'Sec-Fetch-Site': 'same-origin',
      },
      body: '{}',
    });
    assert.equal(nullOriginApiPost.status, 403);
    assert.deepEqual(nullOriginApiPost.json, { error: 'ORIGIN_FORBIDDEN' });

    const nullOriginWs = await sendRawHttpUpgrade({
      port,
      reqPath: '/ws/terminal?session=webkit',
      headers: {
        Origin: 'null',
        'Sec-Fetch-Site': 'same-origin',
        Cookie: cookiePair,
      },
    });
    assert.equal(nullOriginWs.statusCode, 403);
    nullOriginWs.socket.destroy();
    assert.equal(upstreams.apiRequests.length, 0);
    assert.equal(upstreams.wsConnections.length, 0);
  } finally {
    await proxy.close();
    await upstreams.close();
  }
});

test('10. Passphrase visibility toggle: per-response >=128-bit CSP nonce, exact strict CSP, accessible markup, auto-remask, & upstream CSP invariance', async () => {
  // 10a. buildUnlockPageCsp enforces canonical >=128-bit base64 nonce and exact strict CSP directives
  for (const badNonce of ['', 'not-base64!', 'YWJj', Buffer.alloc(15).toString('base64'), '  ', `${Buffer.alloc(16).toString('base64')} `]) {
    assert.throws(() => buildUnlockPageCsp(badNonce), /nonce/i, `Expected buildUnlockPageCsp rejection for ${JSON.stringify(badNonce)}`);
  }
  const sampleNonce = crypto.randomBytes(16).toString('base64');
  assert.equal(
    buildUnlockPageCsp(sampleNonce),
    `default-src 'none'; script-src 'nonce-${sampleNonce}'; style-src 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`
  );
  assert.equal(
    UNLOCK_PAGE_CSP,
    "default-src 'none'; style-src 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
  );

  // 10b. Live proxy tests with custom upstream CSP to prove upstream CSP is never mutated with unlock nonces
  const validHash = await generateTestScryptHash(TEST_PASSPHRASE);
  const parsedHash = parseScryptPassphraseHash(validHash);
  const customUpstreamCsp = "default-src 'self'; script-src 'self'";
  const upstreamWeb = http.createServer((req, res) => {
    if (req.url === '/with-csp') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': customUpstreamCsp,
      });
      res.end('<html><body>With CSP</body></html>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><body>No CSP</body></html>');
  });
  const upstreamWebAddr = await new Promise((resolve, reject) => {
    upstreamWeb.once('error', reject);
    upstreamWeb.listen(0, '127.0.0.1', () => resolve(upstreamWeb.address()));
  });

  const proxy = createPreviewTunnelProxy({
    parsedHash,
    proxyPort: 0,
    allowZeroPort: true,
    webUpstreamPort: upstreamWebAddr.port,
    apiUpstreamPort: upstreamWebAddr.port,
    hasTerminalSandboxOnDisk: true,
    initialTunnelOrigin: TEST_TUNNEL_ORIGIN,
  });

  const { port } = await proxy.listen();
  try {
    // Collect consecutive unlock HTML responses: 2x GET /, 1x GET /__cka_tunnel_unlock, 2x 401 POST retries
    const get1 = await sendHttp({ port, method: 'GET', path: '/' });
    const get2 = await sendHttp({ port, method: 'GET', path: '/' });
    const getUnlock = await sendHttp({ port, method: 'GET', path: '/__cka_tunnel_unlock' });

    const csrfMatch = /<input\s+type="hidden"\s+name="csrf"\s+value="([^"]+)"\s*\/>/.exec(get1.text);
    assert.ok(csrfMatch, 'Hidden HMAC CSRF token must be preserved on unlock page');

    const retry1 = await sendHttp({
      port,
      method: 'POST',
      path: '/__cka_tunnel_unlock',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: TEST_TUNNEL_ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        'CF-Connecting-IP': '203.0.113.88',
      },
      body: `csrf=${encodeURIComponent(csrfMatch[1])}&passphrase=wrong-pass-1`,
    });
    const retry2 = await sendHttp({
      port,
      method: 'POST',
      path: '/__cka_tunnel_unlock',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: TEST_TUNNEL_ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        'CF-Connecting-IP': '203.0.113.88',
      },
      body: `csrf=${encodeURIComponent(csrfMatch[1])}&passphrase=wrong-pass-2`,
    });

    const unlockResponses = [
      ['GET / #1', get1],
      ['GET / #2', get2],
      ['GET /__cka_tunnel_unlock', getUnlock],
      ['POST 401 retry #1', retry1],
      ['POST 401 retry #2', retry2],
    ];

    const seenNonces = new Set();
    for (const [label, res] of unlockResponses) {
      assert.equal(res.status, 401, `${label} should return 401`);
      assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
      assert.equal(res.headers['referrer-policy'], 'same-origin');
      assert.equal(res.headers['cache-control'], 'no-store');

      const nonce = assertUnlockPageCspAndExtractNonce(res);
      assert.equal(seenNonces.has(nonce), false, `CSP nonce must be fresh and unique on ${label}`);
      seenNonces.add(nonce);

      // Parse script-src directive explicitly: ZERO 'unsafe-inline', ZERO 'unsafe-eval', ZERO external origins
      const csp = res.headers['content-security-policy'];
      const directives = Object.fromEntries(
        csp.split(';').map((part) => {
          const trimmed = part.trim();
          const spaceIdx = trimmed.indexOf(' ');
          return [trimmed.slice(0, spaceIdx), trimmed.slice(spaceIdx + 1)];
        })
      );
      assert.equal(directives['default-src'], "'none'");
      assert.equal(directives['script-src'], `'nonce-${nonce}'`);
      assert.equal(directives['style-src'], "'unsafe-inline'");
      assert.equal(directives['object-src'], "'none'");
      assert.equal(directives['base-uri'], "'none'");
      assert.equal(directives['form-action'], "'self'");
      assert.equal(directives['frame-ancestors'], "'none'");
      assert.equal(directives['script-src'].includes('unsafe-inline'), false, 'script-src must never allow unsafe-inline');
      assert.equal(directives['script-src'].includes('unsafe-eval'), false, 'script-src must never allow unsafe-eval');

      // Zero inline event-handler attributes (onclick=, onsubmit=, onload=, etc.) and zero external scripts
      const htmlWithoutScriptBody = res.text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
      assert.equal(/\son[a-z]+\s*=/i.test(htmlWithoutScriptBody), false, `${label} must contain zero inline event handlers`);
      assert.equal(/<script\b[^>]*\bsrc\s*=/i.test(res.text), false, `${label} must contain zero external scripts`);

      // Hidden HMAC CSRF token preserved on every unlock page & 401 retry
      assert.match(res.text, /<input\s+type="hidden"\s+name="csrf"\s+value="\d+\.[A-Za-z0-9_-]+"\s*\/>/);
    }
    assert.equal(seenNonces.size, unlockResponses.length, 'Every unlock HTML response must get a unique CSP nonce');

    // 10c. Accessible passphrase input, Show/Hide button attributes, >=44px tap target, >=16px input font
    const html = get1.text;
    assert.match(
      html,
      /<input\s+id="passphrase"\s+name="passphrase"\s+type="password"\s+required\s+minlength="1"\s+maxlength="256"\s+autocomplete="current-password"\s+autofocus\s*\/>/
    );
    assert.match(
      html,
      /<button\s+id="toggle-passphrase"\s+class="toggle-btn"\s+type="button"\s+aria-pressed="false"\s+aria-label="Show passphrase"\s+aria-controls="passphrase">Show<\/button>/
    );
    assert.match(html, /\.passphrase-row\s+input\s*\{[^}]*font-size:\s*16px;/);
    assert.match(html, /\.toggle-btn\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/);
    assert.match(html, /<button\s+class="submit-btn"\s+type="submit">Unlock Preview<\/button>/);

    // 10d. Verify nonced inline script markup & runtime toggle + form-submit / pageshow auto-remask behavior
    const scriptBodyMatch = /<script\s+nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptBodyMatch, 'Expected inline nonced script body');
    const scriptBody = scriptBodyMatch[1];
    assert.match(scriptBody, /addEventListener\(\s*'submit'/);
    assert.match(scriptBody, /addEventListener\(\s*'pageshow'/);
    assert.match(scriptBody, /Hide passphrase/);
    assert.match(scriptBody, /Show passphrase/);

    const listeners = { toggle: {}, form: {}, window: {} };
    const mockForm = {
      addEventListener: (ev, fn) => {
        listeners.form[ev] = fn;
      },
    };
    const mockInput = {
      type: 'password',
      value: 'my-secret-passphrase',
      form: mockForm,
    };
    const toggleAttrs = {
      'aria-pressed': 'false',
      'aria-label': 'Show passphrase',
    };
    const mockToggle = {
      textContent: 'Show',
      setAttribute: (k, v) => {
        toggleAttrs[k] = String(v);
      },
      addEventListener: (ev, fn) => {
        listeners.toggle[ev] = fn;
      },
    };
    const mockContext = {
      document: {
        getElementById: (id) => {
          if (id === 'passphrase') return mockInput;
          if (id === 'toggle-passphrase') return mockToggle;
          return null;
        },
      },
      window: {
        addEventListener: (ev, fn) => {
          listeners.window[ev] = fn;
        },
      },
    };
    vm.runInNewContext(scriptBody, mockContext);

    assert.equal(typeof listeners.toggle.click, 'function');
    assert.equal(typeof listeners.form.submit, 'function');
    assert.equal(typeof listeners.window.pageshow, 'function');

    // Click -> Show passphrase (type="text", aria-pressed="true", aria-label="Hide passphrase", text="Hide")
    listeners.toggle.click();
    assert.equal(mockInput.type, 'text');
    assert.equal(toggleAttrs['aria-pressed'], 'true');
    assert.equal(toggleAttrs['aria-label'], 'Hide passphrase');
    assert.equal(mockToggle.textContent, 'Hide');

    // Second click -> Hide passphrase (type="password", aria-pressed="false", aria-label="Show passphrase", text="Show")
    listeners.toggle.click();
    assert.equal(mockInput.type, 'password');
    assert.equal(toggleAttrs['aria-pressed'], 'false');
    assert.equal(toggleAttrs['aria-label'], 'Show passphrase');
    assert.equal(mockToggle.textContent, 'Show');

    // Show again, then submit form -> auto-remasks back to password & resets ARIA attributes while preserving value
    listeners.toggle.click();
    assert.equal(mockInput.type, 'text');
    listeners.form.submit();
    assert.equal(mockInput.type, 'password');
    assert.equal(mockInput.value, 'my-secret-passphrase');
    assert.equal(toggleAttrs['aria-pressed'], 'false');
    assert.equal(toggleAttrs['aria-label'], 'Show passphrase');
    assert.equal(mockToggle.textContent, 'Show');

    // Show again, then bfcache pageshow -> auto-remasks back to password & resets ARIA attributes
    listeners.toggle.click();
    assert.equal(mockInput.type, 'text');
    listeners.window.pageshow({ persisted: true });
    assert.equal(mockInput.type, 'password');
    assert.equal(toggleAttrs['aria-pressed'], 'false');
    assert.equal(toggleAttrs['aria-label'], 'Show passphrase');
    assert.equal(mockToggle.textContent, 'Show');

    // 10e. Non-unlock responses (robots.txt, JSON 401, 303 unlock, proxied upstream responses) NEVER receive unlock CSP nonces
    const robots = await sendHttp({ port, method: 'GET', path: '/robots.txt' });
    assert.equal(robots.status, 200);
    assert.equal(robots.headers['content-security-policy'], "frame-ancestors 'none'");
    assert.equal(robots.headers['content-security-policy'].includes('nonce-'), false);

    const apiUnauth = await sendHttp({ port, method: 'GET', path: '/api/health' });
    assert.equal(apiUnauth.status, 401);
    assert.equal(apiUnauth.headers['content-security-policy'], "frame-ancestors 'none'");
    assert.equal(apiUnauth.headers['content-security-policy'].includes('nonce-'), false);

    const { res: okUnlock, cookiePair } = await unlockProxy(port);
    assert.equal(okUnlock.status, 303);
    assert.equal(okUnlock.headers['content-security-policy'], "frame-ancestors 'none'");
    assert.equal(okUnlock.headers['content-security-policy'].includes('nonce-'), false);

    const proxiedWithCsp = await sendHttp({ port, method: 'GET', path: '/with-csp', headers: { Cookie: cookiePair } });
    assert.equal(proxiedWithCsp.status, 200);
    assert.equal(proxiedWithCsp.headers['content-security-policy'], `${customUpstreamCsp}; frame-ancestors 'none'`);
    assert.equal(proxiedWithCsp.headers['content-security-policy'].includes('nonce-'), false);

    const proxiedNoCsp = await sendHttp({ port, method: 'GET', path: '/no-csp', headers: { Cookie: cookiePair } });
    assert.equal(proxiedNoCsp.status, 200);
    assert.equal(proxiedNoCsp.headers['content-security-policy'], "frame-ancestors 'none'");
    assert.equal(proxiedNoCsp.headers['content-security-policy'].includes('nonce-'), false);
  } finally {
    await proxy.close();
    upstreamWeb.closeAllConnections?.();
    await new Promise((r) => upstreamWeb.close(r));
  }
});

test('11. HTTP/2 tunnel readiness gate: waits while readyConnections === 0, resolves on readyConnections >= 1, fails closed on timeout', async () => {
  const validHash = await generateTestScryptHash(TEST_PASSPHRASE);
  const tmp = makeTempDir();
  const fakeBin = path.join(tmp, 'cloudflared');
  fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const logs = [];
  const logger = { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) };

  // Pure parser & loopback validation checks
  assert.equal(extractCloudflaredMetricsPort('INF Starting metrics server on 127.0.0.1:54607/metrics'), 54607);
  assert.equal(extractCloudflaredMetricsPort('INF Starting metrics server on 0.0.0.0:54607/metrics'), null);
  assert.equal(extractCloudflaredMetricsPort('INF Starting metrics server on 127.0.0.1:99999/metrics'), null);
  assert.equal(extractCloudflaredRegisteredFromOutput('INF Registered tunnel connection connIndex=0 location=syd01'), true);
  assert.equal(extractCloudflaredRegisteredFromOutput('INF Your quick Tunnel has been created!'), false);

  let readyConnections = 0;
  let readyPollCount = 0;
  const metricsServer = http.createServer((req, res) => {
    if (req.url === '/ready') {
      readyPollCount += 1;
      if (readyConnections >= 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 200, readyConnections }));
      } else {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 503, readyConnections: 0 }));
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const metricsAddr = await new Promise((resolve, reject) => {
    metricsServer.once('error', reject);
    metricsServer.listen(0, '127.0.0.1', () => resolve(metricsServer.address()));
  });
  const metricsPort = metricsAddr.port;

  const activeControllers = [];
  try {
    // 11a. Rejects invalid ports without issuing requests & enforces redirect: 'error'
    assert.equal(await probeCloudflaredReady(0), false);
    assert.equal(await probeCloudflaredReady(70000), false);
    const seenFetchCalls = [];
    const okProbe = await probeCloudflaredReady(metricsPort, {
      fetchImpl: async (url, init) => {
        seenFetchCalls.push({ url, init });
        return { status: 200, json: async () => ({ status: 200, readyConnections: 1 }) };
      },
    });
    assert.equal(okProbe, true);
    assert.equal(seenFetchCalls.length, 1);
    assert.equal(seenFetchCalls[0].url, `http://127.0.0.1:${metricsPort}/ready`);
    assert.equal(seenFetchCalls[0].init.redirect, 'error');

    // Non-200 (503) /ready responses cancel/release the Undici response body stream
    let cancelCalls = 0;
    const notReadyProbe = await probeCloudflaredReady(metricsPort, {
      fetchImpl: async () => ({
        status: 503,
        body: {
          cancel: async () => {
            cancelCalls += 1;
          },
        },
        json: async () => ({ status: 503, readyConnections: 0 }),
      }),
    });
    assert.equal(notReadyProbe, false);
    assert.equal(cancelCalls, 1, 'Non-200 /ready response must cancel res.body to release keep-alive socket');

    // Rejecting res.body.cancel() on non-200 fails closed cleanly as false
    let rejectingCancelCalls = 0;
    const rejectingCancelProbe = await probeCloudflaredReady(metricsPort, {
      fetchImpl: async () => ({
        status: 503,
        body: {
          cancel: async () => {
            rejectingCancelCalls += 1;
            throw new Error('stream already closed');
          },
        },
      }),
    });
    assert.equal(rejectingCancelProbe, false);
    assert.equal(rejectingCancelCalls, 1);

    // 11b. Waits while readyConnections === 0, then resolves once readyConnections >= 1
    readyConnections = 0;
    readyPollCount = 0;
    const readyMock = createMockCloudflaredSpawner({
      emitUrl: TEST_TUNNEL_ORIGIN,
      emitRegistered: false,
      metricsPort,
      emitDelayMs: 5,
    });
    const controller = createPreviewTunnelController({
      allowZeroProxyPort: true,
      proxyPort: 0,
      startupTimeoutMs: 2_000,
      readinessPollMs: 15,
      stopGraceMs: 20,
      logger,
      cloudflaredBin: fakeBin,
      spawnImpl: readyMock.spawnImpl,
      killImpl: readyMock.killImpl,
    });
    activeControllers.push(controller);

    let settled = false;
    const startPromise = controller.start({
      baseEnv: { CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH: validHash },
      primaryRepoDir: tmp,
      worktreeDir: tmp,
    }).then((res) => {
      settled = true;
      return res;
    });

    // Wait for multiple /ready polls while readyConnections === 0
    for (let i = 0; i < 40 && readyPollCount < 3; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(readyPollCount >= 3, `Expected >= 3 /ready polls while readyConnections=0, got ${readyPollCount}`);
    assert.equal(settled, false, 'start() must remain pending while readyConnections === 0');
    assert.notEqual(controller.getState().tunnelStatus, 'active');

    // Flip /ready to readyConnections = 1 -> resolves active
    readyConnections = 1;
    const result = await startPromise;
    assert.equal(result.status, 'active');
    assert.equal(result.url, TEST_TUNNEL_ORIGIN);
    assert.equal(Number.isInteger(result.proxyPort) && result.proxyPort > 0, true);
    assert.equal(controller.getState().tunnelStatus, 'active');
    assert.equal(readyMock.spawned[0].args.includes('--protocol'), true);
    assert.equal(readyMock.spawned[0].args[readyMock.spawned[0].args.indexOf('--protocol') + 1], 'http2');
    await controller.stop('test_done');

    // 11c. Readiness timeout (URL emitted, readyConnections stays 0) -> kills cloudflared and fails closed
    readyConnections = 0;
    readyPollCount = 0;
    const timeoutMock = createMockCloudflaredSpawner({
      emitUrl: TEST_TUNNEL_ORIGIN,
      emitRegistered: false,
      metricsPort,
      emitDelayMs: 5,
    });
    const timeoutController = createPreviewTunnelController({
      allowZeroProxyPort: true,
      proxyPort: 0,
      startupTimeoutMs: 90,
      readinessPollMs: 15,
      stopGraceMs: 20,
      logger,
      cloudflaredBin: fakeBin,
      spawnImpl: timeoutMock.spawnImpl,
      killImpl: timeoutMock.killImpl,
    });
    activeControllers.push(timeoutController);
    const timeoutResult = await timeoutController.start({
      baseEnv: { CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH: validHash },
      primaryRepoDir: tmp,
      worktreeDir: tmp,
    });
    assert.deepEqual(timeoutResult, { status: 'unavailable', url: null });
    assert.equal(timeoutController.getState().tunnelStatus, 'unavailable');
    assert.equal(timeoutController.getState().tunnelUrl, null);
    assert.equal(timeoutController.getActiveProxy(), null);
    assert.equal(timeoutMock.spawned[0].killedSignals.includes('SIGTERM'), true, 'cloudflared must be killed on readiness timeout');
    assert.match(logs.at(-1), /edge connection readiness/);

    // 11d. Log-only registration fallback (no metricsPort) waits for Registered tunnel connection
    const logMock = createMockCloudflaredSpawner({
      emitUrl: TEST_TUNNEL_ORIGIN,
      emitRegistered: false,
      emitDelayMs: 5,
    });
    const logController = createPreviewTunnelController({
      allowZeroProxyPort: true,
      proxyPort: 0,
      startupTimeoutMs: 1_000,
      stopGraceMs: 20,
      logger,
      cloudflaredBin: fakeBin,
      spawnImpl: logMock.spawnImpl,
      killImpl: logMock.killImpl,
    });
    activeControllers.push(logController);
    let logSettled = false;
    const logPromise = logController.start({
      baseEnv: { CKA_PREVIEW_TUNNEL_PASSPHRASE_HASH: validHash },
      primaryRepoDir: tmp,
      worktreeDir: tmp,
    }).then((res) => {
      logSettled = true;
      return res;
    });
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(logSettled, false, 'start() must wait for Registered tunnel connection when metricsPort is absent');
    logMock.spawned[0].child.stderr.write('INF Registered tunnel connection connIndex=0 location=syd01\n');
    const logResult = await logPromise;
    assert.equal(logResult.status, 'active');
    assert.equal(logResult.url, TEST_TUNNEL_ORIGIN);
    assert.equal(Number.isInteger(logResult.proxyPort) && logResult.proxyPort > 0, true);
    await logController.stop('test_done');
  } finally {
    for (const c of activeControllers) {
      await c.stop('test_cleanup');
    }
    metricsServer.closeAllConnections?.();
    await new Promise((r) => metricsServer.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
