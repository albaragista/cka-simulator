import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  APPROVAL_GATE_STAGE_NAME,
  DEFAULT_JENKINS_REQUEST_TIMEOUT_MS,
  DEFAULT_LOCAL_PREVIEW_HEALTHZ_TIMEOUT_MS,
  DEFAULT_TELEGRAM_REQUEST_TIMEOUT_MS,
  MAX_CALLBACK_DATA_BYTES,
  MAX_PR_TLDR_LENGTH,
  MAX_TELEGRAM_MESSAGE_CHARS,
  classifyInactiveGateState,
  createJenkinsInteractiveClient,
  createTelegramApiClient,
  createTelegramJenkinsBridge,
  escapeTelegramHtml,
  escapeTelegramHtmlBounded,
  fetchActivePreviewTunnelUrl,
  findQuestionForBuild,
  formatApprovalCardMessage,
  formatBuildStartedMessage,
  formatBuildVerdictMessage,
  formatFetchErrorDetail,
  isActiveQuestionStatus,
  isBareTelegramCommand,
  isIndeterminatePostConnectError,
  isProvablyPreWriteConnectError,
  isPublicHttpsButtonUrl,
  loadBridgeConfigFromEnv,
  makeGateKey,
  parseCallbackData,
  questionMatchesTarget,
  redactBridgeSecrets,
  sanitizeCancelReason,
  sanitizeChecksSummary,
  sanitizePrTldr,
  signCallbackData,
  validateBridgeSecrets,
  validateListenHost,
  validatePrivateDmIds,
} from './telegram-jenkins-bridge.mjs';

const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const OWNER_ID = '987654321';

// Constructed dynamically so secret scanners do not false-positive on test fixtures.
function makeTestBotToken(id = '123456789', suffix = 'testTokenValue123456789012345678') {
  return `${id}:${['AAH', '_', suffix].join('')}`;
}

function makeValidSecrets() {
  return {
    botToken: makeTestBotToken(),
    callbackSigningSecret: ['cb', 'sign', 'secret', '0'.repeat(28)].join('-'),
    hookToken: ['hook', 'bearer', 'token', '1'.repeat(28)].join('-'),
    jenkinsApiToken: ['jenkins', 'api', 'token', '2'.repeat(16)].join('-'),
  };
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cka-tg-bridge-test-'));
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json', ...extraHeaders });
  res.end(JSON.stringify(payload));
}

async function startMockTelegramServer() {
  const calls = [];
  const queuedUpdates = [];
  const pollResponses = [];
  let messageSeq = 100;

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const methodMatch = /^\/bot[^/]+\/([A-Za-z0-9_]+)$/.exec(parsedUrl.pathname);
    const method = methodMatch ? methodMatch[1] : parsedUrl.pathname;
    const body = await readJsonBody(req);
    calls.push({ method, body, pathname: parsedUrl.pathname });

    if (method === 'getUpdates') {
      if (pollResponses.length > 0) {
        const next = pollResponses.shift();
        sendJson(res, next.status, next.body);
        return;
      }
      const batch = queuedUpdates.splice(0, queuedUpdates.length);
      sendJson(res, 200, { ok: true, result: batch });
      return;
    }

    if (method === 'sendMessage') {
      messageSeq += 1;
      sendJson(res, 200, { ok: true, result: { message_id: messageSeq, chat: { id: Number(body.chat_id), type: 'private' }, text: body.text } });
      return;
    }

    if (method === 'editMessageText') {
      sendJson(res, 200, { ok: true, result: { message_id: body.message_id, text: body.text } });
      return;
    }

    if (method === 'answerCallbackQuery') {
      sendJson(res, 200, { ok: true, result: true });
      return;
    }

    sendJson(res, 404, { ok: false, description: `Unknown Telegram method ${method}` });
  });

  const address = await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address()));
  });

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    calls,
    pushUpdate: (u) => queuedUpdates.push(u),
    pushPollResponse: (status, body) => pollResponses.push({ status, body }),
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function startMockJenkinsServer() {
  const calls = [];
  let healthStatus = 200;
  let crumbEnabled = true;
  let answerConflict = false;
  let answerOverrideStatus = null;
  const questions = new Map();
  const buildStatuses = new Map();
  let questionsListSequence = null;
  let forceQuestionsRedirectLocation = null;

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const body = req.method === 'POST' ? await readJsonBody(req) : null;
    calls.push({
      method: req.method,
      pathname: parsedUrl.pathname,
      search: parsedUrl.search,
      headers: req.headers,
      body,
    });

    if (req.method === 'GET' && parsedUrl.pathname === '/interactive-input/api/v1/health') {
      sendJson(res, healthStatus, healthStatus === 200 ? { status: 'ok', pending: questions.size } : { status: 'DOWN' });
      return;
    }

    if (req.method === 'GET' && parsedUrl.pathname === '/crumbIssuer/api/json') {
      if (!crumbEnabled) {
        sendJson(res, 404, { error: 'disabled' });
        return;
      }
      sendJson(
        res,
        200,
        { crumbRequestField: 'Jenkins-Crumb', crumb: 'mock-crumb-value' },
        { 'Set-Cookie': 'JSESSIONID.mock=session123; Path=/; HttpOnly' }
      );
      return;
    }

    // Mirror real Jenkins Stapler: bare collection /questions returns HTTP 302 -> /questions/
    if (req.method === 'GET' && parsedUrl.pathname === '/interactive-input/api/v1/questions') {
      res.writeHead(302, { Location: '/interactive-input/api/v1/questions/' });
      res.end();
      return;
    }

    if (req.method === 'GET' && parsedUrl.pathname === '/interactive-input/api/v1/questions/') {
      if (forceQuestionsRedirectLocation) {
        res.writeHead(302, { Location: forceQuestionsRedirectLocation });
        res.end();
        return;
      }
      if (Array.isArray(questionsListSequence) && questionsListSequence.length > 0) {
        const nextList = questionsListSequence.shift();
        sendJson(res, 200, { count: nextList.length, questions: nextList });
        return;
      }
      const list = [...questions.values()];
      sendJson(res, 200, { count: list.length, questions: list });
      return;
    }

    // Mirror real Jenkins Stapler: bare /questions/<id> returns HTTP 302 -> /questions/<id>/
    const bareGetQ = /^\/interactive-input\/api\/v1\/questions\/([^/]+)$/.exec(parsedUrl.pathname);
    if (req.method === 'GET' && bareGetQ) {
      res.writeHead(302, { Location: `/interactive-input/api/v1/questions/${bareGetQ[1]}/` });
      res.end();
      return;
    }

    const getQ = /^\/interactive-input\/api\/v1\/questions\/([^/]+)\/$/.exec(parsedUrl.pathname);
    if (req.method === 'GET' && getQ) {
      const id = decodeURIComponent(getQ[1]);
      const q = questions.get(id);
      if (!q) {
        sendJson(res, 404, { error: 'not found' });
        return;
      }
      sendJson(res, 200, q);
      return;
    }

    const answerQ = /^\/interactive-input\/api\/v1\/questions\/([^/]+)\/answer$/.exec(parsedUrl.pathname);
    if (req.method === 'POST' && answerQ) {
      const id = decodeURIComponent(answerQ[1]);
      if (answerOverrideStatus !== null) {
        sendJson(res, answerOverrideStatus, { error: `Simulated HTTP ${answerOverrideStatus}` });
        return;
      }
      const q = questions.get(id);
      if (!q) {
        sendJson(res, 404, { error: 'not found' });
        return;
      }
      if (answerConflict || !['WAITING', 'PENDING'].includes(String(q.status || '').toUpperCase())) {
        sendJson(res, 409, { error: 'Already answered' });
        return;
      }
      q.status = 'ANSWERED';
      q.answer = body;
      sendJson(res, 200, { ok: true, id, status: 'ANSWERED' });
      return;
    }

    const buildApiMatch = /^\/job\/([^/]+)\/([1-9][0-9]*)\/api\/json$/.exec(parsedUrl.pathname);
    if (req.method === 'GET' && buildApiMatch) {
      const key = `${decodeURIComponent(buildApiMatch[1])}#${buildApiMatch[2]}`;
      const info = buildStatuses.get(key);
      if (!info) {
        sendJson(res, 404, { error: 'build not found' });
        return;
      }
      sendJson(res, 200, {
        number: Number(buildApiMatch[2]),
        building: info.building,
        result: info.result ?? null,
        url: `http://localhost:8080/job/${buildApiMatch[1]}/${buildApiMatch[2]}/`,
      });
      return;
    }

    const wfApiMatch = /^\/job\/([^/]+)\/([1-9][0-9]*)\/wfapi\/describe$/.exec(parsedUrl.pathname);
    if (req.method === 'GET' && wfApiMatch) {
      const key = `${decodeURIComponent(wfApiMatch[1])}#${wfApiMatch[2]}`;
      const info = buildStatuses.get(key);
      if (!info) {
        sendJson(res, 404, { error: 'wfapi not found' });
        return;
      }
      sendJson(res, 200, {
        id: wfApiMatch[2],
        status: info.workflowStatus ?? (info.building ? 'IN_PROGRESS' : (info.result || 'SUCCESS')),
        stages: info.stages ?? [],
      });
      return;
    }

    sendJson(res, 404, { error: `Unknown Jenkins route ${req.method} ${parsedUrl.pathname}` });
  });

  const address = await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address()));
  });

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    calls,
    setHealthStatus: (s) => { healthStatus = s; },
    setCrumbEnabled: (v) => { crumbEnabled = v; },
    setAnswerConflict: (v) => { answerConflict = v; },
    setAnswerOverrideStatus: (s) => { answerOverrideStatus = s; },
    setQuestion: (q) => questions.set(q.id, q),
    deleteQuestion: (id) => questions.delete(id),
    setBuildStatus: (job, buildNumber, info) => buildStatuses.set(`${job}#${buildNumber}`, info),
    setQuestionsListSequence: (seq) => { questionsListSequence = [...seq]; },
    setForceQuestionsRedirectLocation: (loc) => { forceQuestionsRedirectLocation = loc; },
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function postEvent(port, hookToken, payload, { contentType = 'application/json', rawBody } = {}) {
  const headers = {};
  if (hookToken !== null) headers.Authorization = `Bearer ${hookToken}`;
  if (contentType !== null) headers['Content-Type'] = contentType;
  const res = await fetch(`http://127.0.0.1:${port}/v1/telegram-event`, {
    method: 'POST',
    headers,
    body: rawBody !== undefined ? rawBody : JSON.stringify(payload),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

test('1. Startup fail-closed validation (loopback host, 1:1 DM lock, secrets, non-sample job, HTTP guardrails)', async () => {
  const secrets = makeValidSecrets();

  // Non-loopback bind hosts must fail closed
  for (const badHost of ['0.0.0.0', '::', '192.168.1.10', 'example.com']) {
    assert.throws(() => validateListenHost(badHost), /Refusing to bind non-loopback host/);
  }
  assert.equal(validateListenHost('127.0.0.1'), '127.0.0.1');

  // Negative group/channel IDs, 0, handles, and mismatched IDs must fail closed
  for (const badId of ['-100123456789', '-42', '0', '@mychannel', '123 abc', '']) {
    assert.throws(() => validatePrivateDmIds(badId, OWNER_ID), /Invalid TELEGRAM_CHAT_ID/);
  }
  assert.throws(() => validatePrivateDmIds(OWNER_ID, '111222333'), /Private 1:1 DM invariant violated/);
  assert.deepEqual(validatePrivateDmIds(OWNER_ID, OWNER_ID), {
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
  });

  // Weak or duplicate secrets must fail closed
  assert.throws(() => validateBridgeSecrets({ ...secrets, botToken: 'bad-token' }), /Invalid TELEGRAM_BOT_TOKEN/);
  assert.throws(() => validateBridgeSecrets({ ...secrets, callbackSigningSecret: 'short' }), /Invalid TELEGRAM_CALLBACK_SIGNING_SECRET/);
  assert.throws(() => validateBridgeSecrets({ ...secrets, hookToken: 'short' }), /Invalid TELEGRAM_BRIDGE_HOOK_TOKEN/);
  assert.throws(() => validateBridgeSecrets({ ...secrets, jenkinsApiToken: 'short' }), /Invalid JENKINS_APPROVAL_API_TOKEN/);
  assert.throws(
    () => validateBridgeSecrets({ ...secrets, hookToken: secrets.callbackSigningSecret }),
    /pairwise distinct/
  );

  // Startup via createTelegramJenkinsBridge rejects 0.0.0.0 and non-sample jobs
  const stateDir = makeTempDir();
  const tg = await startMockTelegramServer();
  const jk = await startMockJenkinsServer();
  let bridge;
  try {
    assert.throws(
      () => createTelegramJenkinsBridge({
        host: '0.0.0.0',
        port: 0,
        allowZeroPort: true,
        stateDir,
        telegramChatId: OWNER_ID,
        telegramAllowedUserId: OWNER_ID,
        ...secrets,
        jenkinsBaseUrl: jk.baseUrl,
        telegramApiBase: tg.baseUrl,
        pollEnabled: false,
      }),
      /non-loopback/
    );

    bridge = createTelegramJenkinsBridge({
      host: '127.0.0.1',
      port: 0,
      allowZeroPort: true,
      stateDir,
      telegramChatId: OWNER_ID,
      telegramAllowedUserId: OWNER_ID,
      ...secrets,
      jenkinsBaseUrl: jk.baseUrl,
      telegramApiBase: tg.baseUrl,
      pollEnabled: false,
    });
    const addr = await bridge.start();

    // Non-sample job rejected with 403 and zero Telegram calls
    const badJobRes = await postEvent(addr.port, secrets.hookToken, {
      event: 'build_started',
      job: 'other-job',
      buildNumber: 1,
      headSha: SHA_A,
    });
    assert.equal(badJobRes.status, 403);
    assert.equal(badJobRes.json.error, 'FORBIDDEN_JOB');
    assert.equal(tg.calls.length, 0);

    // 401 unauthorized, 405 method not allowed, 415 wrong content type, 413 payload > 32 KiB
    const unauth = await postEvent(addr.port, 'wrong-token-' + 'x'.repeat(32), { event: 'build_started', job: 'sample', buildNumber: 1 });
    assert.equal(unauth.status, 401);

    const wrongMethod = await fetch(`http://127.0.0.1:${addr.port}/v1/telegram-event`, { method: 'GET' });
    assert.equal(wrongMethod.status, 405);

    const wrongCt = await postEvent(addr.port, secrets.hookToken, { event: 'build_started', job: 'sample', buildNumber: 1 }, { contentType: 'text/plain' });
    assert.equal(wrongCt.status, 415);

    const tooLarge = await postEvent(addr.port, secrets.hookToken, null, { rawBody: JSON.stringify({ pad: 'x'.repeat(34_000) }) });
    assert.equal(tooLarge.status, 413);
  } finally {
    if (bridge) await bridge.stop();
    await tg.close();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('2. Unauthorized Telegram user / non-private chat rejected with zero Jenkins REST calls', async () => {
  const secrets = makeValidSecrets();
  const stateDir = makeTempDir();
  const tg = await startMockTelegramServer();
  const jk = await startMockJenkinsServer();
  jk.setQuestion({ id: 'q-10', jobFullName: 'sample', runNumber: 10, status: 'PENDING' });

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: tg.baseUrl,
    pollEnabled: false,
  });

  try {
    const addr = await bridge.start();
    const ev = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 10,
      prNumber: 40,
      headBranch: 'feat/test',
      baseBranch: 'development',
      headSha: SHA_A,
    });
    assert.equal(ev.status, 200);
    const sendCall = tg.calls.find((c) => c.method === 'sendMessage');
    const approveCb = sendCall.body.reply_markup.inline_keyboard[0][0].callback_data;

    // Foreign user ID in private chat
    await bridge.processUpdate({
      update_id: 1,
      callback_query: {
        id: 'cb-foreign',
        from: { id: 555555, is_bot: false },
        message: { message_id: sendCall.body.message_id || 101, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: approveCb,
      },
    });

    // Owner ID in a group chat (non-private)
    await bridge.processUpdate({
      update_id: 2,
      callback_query: {
        id: 'cb-group',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: 101, chat: { id: -100999999, type: 'supergroup' } },
        data: approveCb,
      },
    });

    const answers = tg.calls.filter((c) => c.method === 'answerCallbackQuery');
    assert.equal(answers.length, 2);
    assert.equal(answers[0].body.text, 'Unauthorized');
    assert.equal(answers[1].body.text, 'Unauthorized');
    assert.equal(jk.calls.filter((c) => c.pathname.endsWith('/answer')).length, 0);
    assert.equal(bridge.getState().gates['sample:10'].consumed, false);
  } finally {
    await bridge.stop();
    await tg.close();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('3. callback_data <= 64 bytes, valid HMAC approval, tampered/expired/replay rejection, and HTTP 409 dual-UI race', async () => {
  const secrets = makeValidSecrets();
  const stateDir = makeTempDir();
  const tg = await startMockTelegramServer();
  const jk = await startMockJenkinsServer();
  let fakeNow = 1_700_000_000_000;

  jk.setQuestion({ id: 'q-11', jobFullName: 'sample', runNumber: 11, status: 'PENDING' });
  jk.setQuestion({ id: 'q-12', jobFullName: 'sample', runNumber: 12, status: 'PENDING' });
  jk.setQuestion({ id: 'q-13', jobFullName: 'sample', runNumber: 13, status: 'PENDING' });

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: tg.baseUrl,
    pollEnabled: false,
    now: () => fakeNow,
  });

  try {
    const addr = await bridge.start();
    const ev = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 11,
      prNumber: 41,
      headBranch: 'feat/approve',
      baseBranch: 'development',
      headSha: SHA_A,
      localPreviewUrl: 'http://localhost:5173',
      githubPrUrl: 'https://github.com/albaragista/cka-simulator/pull/41',
      vercelPreviewUrl: 'https://cka-pr41.vercel.app',
    });
    assert.equal(ev.status, 200);
    assert.equal(ev.json.queued, false);
    assert.equal(ev.json.questionId, 'q-11');

    const cardMsg = tg.calls.find((c) => c.method === 'sendMessage');
    const allButtons = cardMsg.body.reply_markup.inline_keyboard.flat();
    for (const btn of allButtons) {
      if (btn.callback_data) {
        assert.ok(Buffer.byteLength(btn.callback_data, 'utf8') <= 64, `callback_data too long: ${btn.callback_data}`);
      }
      if (btn.url) {
        assert.ok(btn.url.startsWith('https://'), `button URL must be public https: ${btn.url}`);
        assert.equal(btn.url.includes('localhost'), false);
      }
    }
    const approveCb = cardMsg.body.reply_markup.inline_keyboard[0][0].callback_data;

    // 3a. Tampered MAC rejected with 0 Jenkins /answer calls
    const tamperedCb = approveCb.slice(0, -1) + (approveCb.endsWith('0') ? '1' : '0');
    await bridge.processUpdate({
      update_id: 10,
      callback_query: {
        id: 'cb-tampered',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: tamperedCb,
      },
    });
    assert.equal(jk.calls.filter((c) => c.pathname.endsWith('/answer')).length, 0);

    // 3b. Callback signed against wrong SHA rejected
    const gate11 = bridge.getState().gates['sample:11'];
    const wrongShaCb = signCallbackData({
      secret: secrets.callbackSigningSecret,
      job: 'sample',
      buildNumber: 11,
      actionCode: 'a',
      headSha: SHA_B,
      baseBranch: 'development',
      expiresAtMs: gate11.expiresAtMs,
      nonce: gate11.nonce,
    });
    await bridge.processUpdate({
      update_id: 11,
      callback_query: {
        id: 'cb-wrong-sha',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: wrongShaCb,
      },
    });
    assert.equal(jk.calls.filter((c) => c.pathname.endsWith('/answer')).length, 0);

    // 3b-ii (SEC-34-03a). Valid HMAC callback submitted from a mismatched message_id is rejected
    await bridge.processUpdate({
      update_id: 110,
      callback_query: {
        id: 'cb-stale-msg',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev.json.messageId + 999, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: approveCb,
      },
    });
    const staleAnswer = tg.calls.find((c) => c.method === 'answerCallbackQuery' && c.body.callback_query_id === 'cb-stale-msg');
    assert.ok(staleAnswer);
    assert.equal(staleAnswer.body.text, 'Invalid or stale approval card');
    assert.equal(jk.calls.filter((c) => c.pathname.endsWith('/answer')).length, 0);
    assert.equal(bridge.getState().gates['sample:11'].consumed, false);
    assert.equal(bridge.getState().gates['sample:11'].mainConfirmArmed, false);

    // 3c. Valid approval submits to Jenkins /answer + CSRF crumb + locks Telegram card + records latency
    await bridge.processUpdate({
      update_id: 12,
      callback_query: {
        id: 'cb-approve-ok',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: approveCb,
      },
    });
    const answerCalls = jk.calls.filter((c) => c.pathname === '/interactive-input/api/v1/questions/q-11/answer');
    assert.equal(answerCalls.length, 1);
    assert.deepEqual(answerCalls[0].body, {
      parameters: { DECISION: 'Approve & Merge', CANCEL_REASON: '' },
    });
    assert.equal(answerCalls[0].headers['jenkins-crumb'], 'mock-crumb-value');
    assert.match(String(answerCalls[0].headers.cookie || ''), /JSESSIONID\.mock=session123/);

    const editCalls = tg.calls.filter((c) => c.method === 'editMessageText' && c.body.message_id === ev.json.messageId);
    assert.equal(editCalls.length, 1);
    assert.deepEqual(editCalls[0].body.reply_markup, { inline_keyboard: [] });

    const health = await bridge.getHealthSnapshot();
    assert.equal(typeof health.body.dispatchLatencyMs.last, 'number');
    assert.equal(typeof health.body.dispatchLatencyMs.p95, 'number');

    // 3d. Single-use nonce replay rejected with 0 additional Jenkins calls
    await bridge.processUpdate({
      update_id: 13,
      callback_query: {
        id: 'cb-replay',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: approveCb,
      },
    });
    assert.equal(jk.calls.filter((c) => c.pathname === '/interactive-input/api/v1/questions/q-11/answer').length, 1);

    // 3e. Expired TTL rejected with 0 Jenkins calls
    const ev12 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 12,
      prNumber: 42,
      headBranch: 'feat/expire',
      baseBranch: 'development',
      headSha: SHA_A,
      slaMinutes: 10,
    });
    const send12 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    const approve12Cb = send12.body.reply_markup.inline_keyboard[0][0].callback_data;
    fakeNow += 11 * 60_000;
    await bridge.processUpdate({
      update_id: 14,
      callback_query: {
        id: 'cb-expired',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev12.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: approve12Cb,
      },
    });
    assert.equal(jk.calls.filter((c) => c.pathname === '/interactive-input/api/v1/questions/q-12/answer').length, 0);

    // 3f. Jenkins HTTP 409 Conflict (already answered in Jenkins Web UI) locks Telegram buttons cleanly
    const ev13 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 13,
      prNumber: 43,
      headBranch: 'feat/race',
      baseBranch: 'development',
      headSha: SHA_A,
    });
    const send13 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    const approve13Cb = send13.body.reply_markup.inline_keyboard[0][0].callback_data;
    jk.setAnswerConflict(true);
    await bridge.processUpdate({
      update_id: 15,
      callback_query: {
        id: 'cb-409',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev13.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: approve13Cb,
      },
    });
    const cb409Answer = tg.calls.find((c) => c.method === 'answerCallbackQuery' && c.body.callback_query_id === 'cb-409');
    assert.equal(cb409Answer.body.text, 'Already resolved in Jenkins Web UI');
    const edit13 = tg.calls.find((c) => c.method === 'editMessageText' && c.body.message_id === ev13.json.messageId);
    assert.deepEqual(edit13.body.reply_markup, { inline_keyboard: [] });
    assert.equal(bridge.getState().gates['sample:13'].consumed, true);
  } finally {
    await bridge.stop();
    await tg.close();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('4. 2-tap confirmation guard on main and ENABLE_SSM_DEPLOY=true (p before m fails closed)', async () => {
  const secrets = makeValidSecrets();
  const stateDir = makeTempDir();
  const tg = await startMockTelegramServer();
  const jk = await startMockJenkinsServer();
  jk.setCrumbEnabled(false); // Also verifies 404 crumbIssuer graceful fallback
  jk.setQuestion({ id: 'q-20', jobFullName: 'sample', runNumber: 20, status: 'PENDING' });
  jk.setQuestion({ id: 'q-21', jobFullName: 'sample', runNumber: 21, status: 'PENDING' });

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: tg.baseUrl,
    pollEnabled: false,
  });

  try {
    const addr = await bridge.start();
    const ev = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 20,
      prNumber: 50,
      headBranch: 'development',
      baseBranch: 'main',
      headSha: SHA_A,
    });
    assert.equal(ev.status, 200);

    const cardMsg = tg.calls.find((c) => c.method === 'sendMessage');
    const step1Cb = cardMsg.body.reply_markup.inline_keyboard[0][0].callback_data;
    assert.ok(step1Cb.startsWith('cka:m:20:'));

    // Forged/premature 'p' BEFORE tapping 'm' must fail closed!
    const gate20 = bridge.getState().gates['sample:20'];
    const directPCb = signCallbackData({
      secret: secrets.callbackSigningSecret,
      job: 'sample',
      buildNumber: 20,
      actionCode: 'p',
      headSha: SHA_A,
      baseBranch: 'main',
      expiresAtMs: gate20.expiresAtMs,
      nonce: gate20.nonce,
    });
    const directACb = signCallbackData({
      secret: secrets.callbackSigningSecret,
      job: 'sample',
      buildNumber: 20,
      actionCode: 'a',
      headSha: SHA_A,
      baseBranch: 'main',
      expiresAtMs: gate20.expiresAtMs,
      nonce: gate20.nonce,
    });

    await bridge.processUpdate({
      update_id: 20,
      callback_query: {
        id: 'cb-premature-p',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: directPCb,
      },
    });
    await bridge.processUpdate({
      update_id: 21,
      callback_query: {
        id: 'cb-forged-a',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: directACb,
      },
    });
    assert.equal(jk.calls.filter((c) => c.pathname.endsWith('/answer')).length, 0);

    // Step 1: tap 'm' -> arms step 2, edits keyboard to 'p' + 'b', 0 Jenkins calls
    await bridge.processUpdate({
      update_id: 22,
      callback_query: {
        id: 'cb-step1',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: step1Cb,
      },
    });
    assert.equal(jk.calls.filter((c) => c.pathname.endsWith('/answer')).length, 0);
    assert.equal(bridge.getState().gates['sample:20'].mainConfirmArmed, true);
    const armedEdit = tg.calls.filter((c) => c.method === 'editMessageText').at(-1);
    const confirmBtn = armedEdit.body.reply_markup.inline_keyboard[0][0];
    const confirmCb = confirmBtn.callback_data;
    const backCb = armedEdit.body.reply_markup.inline_keyboard[0][1].callback_data;
    assert.equal(confirmBtn.text, `✅ Confirm main @ ${SHA_A.slice(0, 8)}`);
    assert.ok(confirmCb.startsWith('cka:p:20:'));
    assert.ok(backCb.startsWith('cka:b:20:'));

    // Tap 'b' -> disarms
    await bridge.processUpdate({
      update_id: 23,
      callback_query: {
        id: 'cb-back',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: backCb,
      },
    });
    assert.equal(bridge.getState().gates['sample:20'].mainConfirmArmed, false);

    // Re-arm 'm' then confirm 'p' -> submits Approve & Merge to Jenkins!
    await bridge.processUpdate({
      update_id: 24,
      callback_query: {
        id: 'cb-step1-again',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: step1Cb,
      },
    });
    await bridge.processUpdate({
      update_id: 25,
      callback_query: {
        id: 'cb-step2-confirm',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: confirmCb,
      },
    });
    const prodAnswers = jk.calls.filter((c) => c.pathname === '/interactive-input/api/v1/questions/q-20/answer');
    assert.equal(prodAnswers.length, 1);
    assert.deepEqual(prodAnswers[0].body, {
      parameters: { DECISION: 'Approve & Merge', CANCEL_REASON: '' },
    });

    // Also verify enableSsmDeploy=true on development enforces 2-tap guard
    const ev21 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 21,
      prNumber: 51,
      headBranch: 'feat/ssm-flag',
      baseBranch: 'development',
      headSha: SHA_A,
      enableSsmDeploy: true,
    });
    assert.equal(ev21.status, 200);
    const card21 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    assert.ok(card21.body.reply_markup.inline_keyboard[0][0].callback_data.startsWith('cka:m:21:'));
  } finally {
    await bridge.stop();
    await tg.close();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('5. ForceReply cancel reason sanitization (<=500 chars, HTML escaping, control-char strip) & immediate cancel (x)', async () => {
  const secrets = makeValidSecrets();
  const stateDir = makeTempDir();
  const tg = await startMockTelegramServer();
  const jk = await startMockJenkinsServer();
  jk.setQuestion({ id: 'q-30', jobFullName: 'sample', runNumber: 30, status: 'PENDING' });
  jk.setQuestion({ id: 'q-31', jobFullName: 'sample', runNumber: 31, status: 'PENDING' });

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: tg.baseUrl,
    pollEnabled: false,
  });

  try {
    const addr = await bridge.start();
    const ev30 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 30,
      prNumber: 60,
      headBranch: 'feat/cancel-reason',
      baseBranch: 'development',
      headSha: SHA_A,
    });
    const send30 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    const reasonCb = send30.body.reply_markup.inline_keyboard[1][0].callback_data;
    assert.ok(reasonCb.startsWith('cka:r:30:'));

    // Tap 'r' -> ForceReply prompt sent
    await bridge.processUpdate({
      update_id: 30,
      callback_query: {
        id: 'cb-reason',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev30.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: reasonCb,
      },
    });
    const forceReplyMsg = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    assert.equal(forceReplyMsg.body.reply_markup.force_reply, true);
    assert.equal(forceReplyMsg.body.reply_markup.selective, true);
    const forceReplyMsgId = bridge.getState().gates['sample:30'].pendingForceReplyMessageId;
    assert.ok(Number.isInteger(forceReplyMsgId));

    // Foreign reply to ForceReply must be ignored
    await bridge.processUpdate({
      update_id: 31,
      message: {
        message_id: 500,
        from: { id: 11111, is_bot: false },
        chat: { id: Number(OWNER_ID), type: 'private' },
        reply_to_message: { message_id: forceReplyMsgId },
        text: 'Unauthorized cancel attempt',
      },
    });
    assert.equal(jk.calls.filter((c) => c.pathname.endsWith('/answer')).length, 0);

    // Owner replies with > 500 chars + HTML special chars + control chars
    const rawReason = `Broken <script> & "quote" > tag\u0000\u0007\nline2 ` + 'z'.repeat(600);
    await bridge.processUpdate({
      update_id: 32,
      message: {
        message_id: 501,
        from: { id: Number(OWNER_ID), is_bot: false },
        chat: { id: Number(OWNER_ID), type: 'private' },
        reply_to_message: { message_id: forceReplyMsgId },
        text: rawReason,
      },
    });

    const cancelAnswer = jk.calls.find((c) => c.pathname === '/interactive-input/api/v1/questions/q-30/answer');
    assert.ok(cancelAnswer);
    assert.equal(cancelAnswer.body.parameters.DECISION, 'Cancel Merge');
    const submittedReason = cancelAnswer.body.parameters.CANCEL_REASON;
    assert.ok(submittedReason.length <= 500);
    assert.equal(/[\u0000-\u001f\u007f]/.test(submittedReason), false);
    assert.ok(submittedReason.startsWith('Broken <script> & "quote" > tag line2 '));

    // Telegram card edit must HTML-escape & < > "
    const editedCard = tg.calls.filter((c) => c.method === 'editMessageText' && c.body.message_id === ev30.json.messageId).at(-1);
    assert.ok(editedCard.body.text.includes('Broken &lt;script&gt; &amp; &quot;quote&quot; &gt; tag line2'));
    assert.deepEqual(editedCard.body.reply_markup, { inline_keyboard: [] });

    // Immediate cancel 'x' on build 31
    const ev31 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 31,
      prNumber: 61,
      headBranch: 'feat/cancel-now',
      baseBranch: 'development',
      headSha: SHA_A,
    });
    const send31 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    const immediateCancelCb = send31.body.reply_markup.inline_keyboard[1][1].callback_data;
    assert.ok(immediateCancelCb.startsWith('cka:x:31:'));
    await bridge.processUpdate({
      update_id: 33,
      callback_query: {
        id: 'cb-x',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev31.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: immediateCancelCb,
      },
    });
    const immediateAnswer = jk.calls.find((c) => c.pathname === '/interactive-input/api/v1/questions/q-31/answer');
    assert.deepEqual(immediateAnswer.body, {
      parameters: {
        DECISION: 'Cancel Merge',
        CANCEL_REASON: 'Cancelled via Telegram inline button',
      },
    });
  } finally {
    await bridge.stop();
    await tg.close();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('6. HTML cards (build_started, queued approval_requested, build_verdict), localhost URL safety & Telegram token redaction', async () => {
  // Pre-egress Telegram token redaction regex verification (dynamic token construction)
  const testToken = makeTestBotToken('123456789', 'testTokenValue123456789012345678');
  const leakUrl = `https://api.telegram.org/bot${testToken}/getUpdates`;
  const redactedUrl = redactBridgeSecrets(leakUrl);
  assert.equal(redactedUrl.includes(testToken), false);
  assert.equal(redactedUrl.includes('123456789'), false);
  assert.equal(redactedUrl, 'https://api.telegram.org/[REDACTED_TELEGRAM_TOKEN]/getUpdates');

  // SRE P1-2: Trailing-hyphen Telegram tokens in URL paths and standalone strings must also be scrubbed
  const hyphenToken = makeTestBotToken('123456789', 'testSecretTokenValue_0123456789abcde-');
  const redactedHyphenUrl = redactBridgeSecrets(`https://api.telegram.org/bot${hyphenToken}/sendMessage`);
  assert.equal(redactedHyphenUrl.includes(hyphenToken), false);
  assert.equal(redactedHyphenUrl, 'https://api.telegram.org/[REDACTED_TELEGRAM_TOKEN]/sendMessage');
  const redactedHyphenStandalone = redactBridgeSecrets(`failed token=${hyphenToken} end`);
  assert.equal(redactedHyphenStandalone.includes(hyphenToken), false);
  assert.equal(redactedHyphenStandalone, 'failed token=[REDACTED_TELEGRAM_TOKEN] end');

  assert.equal(escapeTelegramHtml('<a & "b">'), '&lt;a &amp; &quot;b&quot;&gt;');
  assert.equal(sanitizeCancelReason(' a\x00\nb '), 'a b');
  assert.equal(isPublicHttpsButtonUrl('http://localhost:5173'), null);
  assert.equal(isPublicHttpsButtonUrl('http://127.0.0.1:8080/job/sample/1/'), null);
  assert.equal(isPublicHttpsButtonUrl('http://host.docker.internal:15176'), null);
  assert.equal(isPublicHttpsButtonUrl('https://github.com/albaragista/cka-simulator/pull/1'), 'https://github.com/albaragista/cka-simulator/pull/1');

  const secrets = makeValidSecrets();
  const stateDir = makeTempDir();
  const tg = await startMockTelegramServer();
  const jk = await startMockJenkinsServer();
  // First list returns empty (before askInteractive registers), second returns PENDING question
  jk.setQuestionsListSequence([
    [],
    [{ id: 'q-42', jobFullName: 'sample', runNumber: 42, status: 'PENDING' }],
  ]);

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: tg.baseUrl,
    pollEnabled: false,
    questionPollIntervalsMs: [15, 15],
    questionPollTimeoutMs: 2000,
  });

  try {
    const addr = await bridge.start();

    // 6a. build_started with localhost buildUrl and HTML-sensitive title
    const started = await postEvent(addr.port, secrets.hookToken, {
      event: 'build_started',
      job: 'sample',
      buildNumber: 42,
      prNumber: 70,
      prTitle: 'Fix <Modal> & "Header"',
      headBranch: 'feat/ui',
      baseBranch: 'development',
      headSha: SHA_A,
      buildUrl: 'http://localhost:8080/job/sample/42/',
      githubPrUrl: 'https://github.com/albaragista/cka-simulator/pull/70',
    });
    assert.equal(started.status, 200);

    // 6b. approval_requested queued -> background watcher polls and delivers card
    const queuedRes = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 42,
      prNumber: 70,
      headBranch: 'feat/ui',
      baseBranch: 'development',
      headSha: SHA_A,
      localPreviewUrl: 'http://localhost:5173',
      buildUrl: 'http://localhost:8080/job/sample/42/',
      vercelPreviewUrl: 'http://127.0.0.1:3000/bad-local-url',
      githubPrUrl: 'https://github.com/albaragista/cka-simulator/pull/70',
    });
    assert.equal(queuedRes.status, 200);
    assert.equal(queuedRes.json.queued, true);

    // Wait briefly for background question watcher to bind q-42 and send the card
    for (let i = 0; i < 40; i += 1) {
      if (bridge.getState().gates['sample:42']?.messageId) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const gate42 = bridge.getState().gates['sample:42'];
    assert.equal(gate42.questionId, 'q-42');
    assert.ok(Number.isInteger(gate42.messageId));

    // 6c. build_verdict (SUCCESS + merged) locks the open approval card AND sends final verdict
    const verdictOk = await postEvent(addr.port, secrets.hookToken, {
      event: 'build_verdict',
      job: 'sample',
      buildNumber: 42,
      prNumber: 70,
      headBranch: 'feat/ui',
      baseBranch: 'development',
      headSha: SHA_A,
      result: 'SUCCESS',
      flowMode: 'pr',
      merged: true,
      mergeCommitSha: SHA_B,
      decidedBy: 'admin',
      localPreviewStatus: 'synced_post_merge',
      githubPrUrl: 'https://github.com/albaragista/cka-simulator/pull/70',
      vercelPreviewUrl: 'https://cka-pr70.vercel.app',
    });
    assert.equal(verdictOk.status, 200);
    assert.equal(verdictOk.json.lockedApprovalMessageId, gate42.messageId);

    // 6d. build_verdict for FAILURE and ABORTED
    const verdictFail = await postEvent(addr.port, secrets.hookToken, {
      event: 'build_verdict',
      job: 'sample',
      buildNumber: 43,
      result: 'FAILURE',
      failedStage: 'Verify GitHub CI & Vercel Preview Checks',
    });
    assert.equal(verdictFail.status, 200);

    const verdictAbort = await postEvent(addr.port, secrets.hookToken, {
      event: 'build_verdict',
      job: 'sample',
      buildNumber: 44,
      result: 'ABORTED',
      cancelReason: 'Needs <CSS> tweak',
    });
    assert.equal(verdictAbort.status, 200);

    // Assert invariants across ALL sendMessage & editMessageText calls
    const renderCalls = tg.calls.filter((c) => c.method === 'sendMessage' || c.method === 'editMessageText');
    assert.ok(renderCalls.length >= 6);
    for (const c of renderCalls) {
      assert.equal(c.body.parse_mode, 'HTML');
      assert.deepEqual(c.body.link_preview_options, { is_disabled: true });
      const buttons = (c.body.reply_markup?.inline_keyboard || []).flat();
      for (const btn of buttons) {
        if (btn.url) {
          assert.equal(btn.url.includes('localhost'), false, `localhost URL forbidden in button: ${btn.url}`);
          assert.equal(btn.url.includes('127.0.0.1'), false, `127.0.0.1 URL forbidden in button: ${btn.url}`);
          assert.ok(btn.url.startsWith('https://'));
        }
      }
    }

    const sendTexts = tg.calls.filter((c) => c.method === 'sendMessage').map((c) => c.body.text);
    assert.ok(sendTexts[0].includes('Fix &lt;Modal&gt; &amp; &quot;Header&quot;'));
    assert.ok(sendTexts[0].includes('<code>http://localhost:8080/job/sample/42/</code>'));
    assert.ok(sendTexts[1].includes('<code>http://localhost:5173</code>'));
    assert.ok(sendTexts[2].includes('BUILD SUCCESS &amp; MERGED'));
    assert.ok(sendTexts[3].includes('BUILD FAILED'));
    assert.ok(sendTexts[4].includes('MERGE CANCELLED (ABORTED)'));
    assert.ok(sendTexts[4].includes('Needs &lt;CSS&gt; tweak'));
  } finally {
    await bridge.stop();
    await tg.close();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('7. Atomic 0600 update_id + 1 persistence across restart, /healthz nominal vs 503 degraded, and 429 retry_after backoff', async () => {
  const secrets = makeValidSecrets();
  const stateDir = makeTempDir();
  const tg = await startMockTelegramServer();
  const jk = await startMockJenkinsServer();

  // Push update_id 777 so first bridge persists offset 778
  tg.pushUpdate({
    update_id: 777,
    message: {
      message_id: 1,
      from: { id: Number(OWNER_ID), is_bot: false },
      chat: { id: Number(OWNER_ID), type: 'private' },
      text: 'hello',
    },
  });

  const bridge1 = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: tg.baseUrl,
    pollEnabled: true,
    pollTimeoutSeconds: 1,
    pollHttpTimeoutMs: 5000,
    jenkinsHealthCacheMs: 0,
  });

  try {
    const addr1 = await bridge1.start();
    for (let i = 0; i < 40; i += 1) {
      if (bridge1.getState().lastUpdateOffset === 778) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(bridge1.getState().lastUpdateOffset, 778);

    // Verify state.json mode 0600 on POSIX
    const stat = fs.statSync(bridge1.stateFilePath);
    assert.equal(stat.mode & 0o777, 0o600);

    // /healthz returns 200 nominal
    const h1 = await fetch(`http://127.0.0.1:${addr1.port}/healthz`);
    assert.equal(h1.status, 200);
    const h1Json = await h1.json();
    assert.equal(h1Json.ok, true);
    assert.equal(h1Json.status, 'nominal');
    assert.equal(h1Json.pollLiveness.lastUpdateOffset, 778);
    assert.equal(h1Json.jenkinsReachable, true);
  } finally {
    await bridge1.stop();
    await tg.close();
  }

  // Restart bridge2 from same stateDir against a fresh mock Telegram server so no
  // aborted in-flight socket from bridge1 can consume bridge2's queued poll responses.
  const tg2 = await startMockTelegramServer();
  const recordedSleeps = [];
  let reached4thFailure;
  const waitFor4thFailure = new Promise((r) => { reached4thFailure = r; });
  let release4thFailure;
  const holdAt4thFailure = new Promise((r) => { release4thFailure = r; });

  tg2.pushPollResponse(500, { ok: false, description: 'Internal error 1' });
  tg2.pushPollResponse(502, { ok: false, description: 'Bad gateway 2' });
  tg2.pushPollResponse(503, { ok: false, description: 'Unavailable 3' });
  tg2.pushPollResponse(429, { ok: false, description: 'Too Many Requests', parameters: { retry_after: 2 } });

  const bridge2 = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: tg2.baseUrl,
    pollEnabled: true,
    pollTimeoutSeconds: 1,
    pollHttpTimeoutMs: 5000,
    pollBaseBackoffMs: 10,
    pollMaxBackoffMs: 100,
    pollJitterMaxMs: 0,
    jenkinsHealthCacheMs: 0,
    random: () => 0,
    sleep: async (ms, signal) => {
      recordedSleeps.push(ms);
      if (recordedSleeps.length === 4) {
        reached4thFailure();
        await Promise.race([
          holdAt4thFailure,
          new Promise((r) => signal?.addEventListener('abort', r, { once: true })),
        ]);
      }
    },
  });

  try {
    const addr2 = await bridge2.start();

    // Wait deterministically until 4th failure (429 with retry_after: 2) is reached
    await waitFor4thFailure;
    assert.equal(recordedSleeps.length, 4);
    // 4th failure was HTTP 429 with retry_after: 2 -> waitMs must be >= 2000ms
    assert.ok(recordedSleeps[3] >= 2000, `Expected 429 retry_after >= 2000ms, got ${recordedSleeps[3]}`);

    // First getUpdates after restart must have sent persisted offset 778!
    const firstPollAfterRestart = tg2.calls.find((c) => c.method === 'getUpdates');
    assert.equal(firstPollAfterRestart.body.offset, 778);

    // /healthz must return 503 degraded while consecutiveFailures > 3
    const degradedRes = await fetch(`http://127.0.0.1:${addr2.port}/healthz`);
    assert.equal(degradedRes.status, 503);
    const degradedJson = await degradedRes.json();
    assert.equal(degradedJson.ok, false);
    assert.equal(degradedJson.status, 'degraded');
    assert.equal(degradedJson.pollLiveness.consecutiveFailures, 4);

    // Release 429 backoff -> next 200 OK resets consecutiveFailures to 0 -> 200 nominal!
    release4thFailure();
    for (let i = 0; i < 60; i += 1) {
      const snap = await bridge2.getHealthSnapshot();
      if (snap.statusCode === 200) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const recoveredRes = await fetch(`http://127.0.0.1:${addr2.port}/healthz`);
    assert.equal(recoveredRes.status, 200);
    const recoveredJson = await recoveredRes.json();
    assert.equal(recoveredJson.pollLiveness.consecutiveFailures, 0);

    // Jenkins unreachable -> /healthz returns 503 degraded
    jk.setHealthStatus(500);
    const jkDownRes = await fetch(`http://127.0.0.1:${addr2.port}/healthz`);
    assert.equal(jkDownRes.status, 503);
    const jkDownJson = await jkDownRes.json();
    assert.equal(jkDownJson.jenkinsReachable, false);
  } finally {
    release4thFailure();
    await bridge2.stop();
    await tg2.close();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('8. SEC-34-02(a): All outbound Telegram and Jenkins fetch calls enforce redirect: error', async () => {
  const secrets = makeValidSecrets();
  const stateDir = makeTempDir();
  const tg = await startMockTelegramServer();
  const jk = await startMockJenkinsServer();
  jk.setQuestion({ id: 'q-88', jobFullName: 'sample', runNumber: 88, status: 'PENDING' });

  const observedFetches = [];
  const spyFetch = async (url, init = {}) => {
    observedFetches.push({ url: String(url), redirect: init.redirect });
    return fetch(url, init);
  };

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: tg.baseUrl,
    pollEnabled: false,
    jenkinsHealthCacheMs: 0,
    fetchImpl: spyFetch,
  });

  try {
    const addr = await bridge.start();
    const health = await bridge.getHealthSnapshot();
    assert.equal(health.statusCode, 200);

    const ev = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 88,
      prNumber: 88,
      headBranch: 'feat/redirect-guard',
      baseBranch: 'development',
      headSha: SHA_A,
    });
    assert.equal(ev.status, 200);

    const cardMsg = tg.calls.find((c) => c.method === 'sendMessage');
    const approveCb = cardMsg.body.reply_markup.inline_keyboard[0][0].callback_data;
    await bridge.processUpdate({
      update_id: 880,
      callback_query: {
        id: 'cb-88',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: approveCb,
      },
    });

    assert.ok(observedFetches.length >= 6, `Expected >= 6 outbound fetches, got ${observedFetches.length}`);
    assert.ok(observedFetches.some((f) => f.url.startsWith(tg.baseUrl)), 'Expected outbound Telegram fetches');
    assert.ok(observedFetches.some((f) => f.url.startsWith(jk.baseUrl)), 'Expected outbound Jenkins fetches');
    for (const call of observedFetches) {
      assert.equal(call.redirect, 'error', `Expected redirect: 'error' on outbound fetch to ${call.url}`);
    }
  } finally {
    await bridge.stop();
    await tg.close();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('9. SRE P1-1, P2-1, P2-3, P3-1: clean-env setup URL check, <=5s timeouts, transient Jenkins 503 retry, and 0600 secret mode enforcement', async () => {
  // SRE P2-1: Loopback Jenkins timeout stays <= 5000ms; Telegram API timeout is 30000ms to
  // give 4-8s TCP+TLS handshakes ample headroom so non-idempotent sendMessage receives 200 OK on attempt 1.
  assert.ok(DEFAULT_JENKINS_REQUEST_TIMEOUT_MS <= 5000, `Expected Jenkins timeout <= 5000ms, got ${DEFAULT_JENKINS_REQUEST_TIMEOUT_MS}`);
  assert.equal(DEFAULT_TELEGRAM_REQUEST_TIMEOUT_MS, 30_000, `Expected Telegram timeout === 30000ms, got ${DEFAULT_TELEGRAM_REQUEST_TIMEOUT_MS}`);

  // SRE P1-1: setup-telegram-jenkins.sh URL validation succeeds in clean `env -i` shell
  const setupScriptPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), 'setup-telegram-jenkins.sh');
  const setupSrc = fs.readFileSync(setupScriptPath, 'utf8');
  assert.ok(setupSrc.includes('export JENKINS_BASE_URL'), 'setup-telegram-jenkins.sh must export JENKINS_BASE_URL');
  assert.doesNotMatch(setupSrc, /'\s+JENKINS_BASE_URL=/, 'JENKINS_BASE_URL must be set before node -e, never as trailing argv');
  const urlCheckMatch = setupSrc.match(
    /(# Validate JENKINS_BASE_URL is strictly loopback\.[\s\S]*?process\.exit\(1\);\s*\}\s*')/
  );
  assert.ok(urlCheckMatch, 'Could not locate JENKINS_BASE_URL validation block in setup-telegram-jenkins.sh');
  const cleanSnippet = [
    'set -euo pipefail',
    `NODE_BIN="${process.execPath}"`,
    'JENKINS_BASE_URL="${JENKINS_BASE_URL:-http://127.0.0.1:8080}"',
    'JENKINS_BASE_URL="${JENKINS_BASE_URL%/}"',
    urlCheckMatch[1],
  ].join('\n');
  execFileSync('env', ['-i', `PATH=${process.env.PATH || '/usr/bin:/bin'}`, `HOME=${os.homedir()}`, 'bash', '-c', cleanSnippet], {
    stdio: 'pipe',
  });
  assert.throws(() => {
    execFileSync(
      'env',
      ['-i', `PATH=${process.env.PATH || '/usr/bin:/bin'}`, `HOME=${os.homedir()}`, 'JENKINS_BASE_URL=https://evil.example.com', 'bash', '-c', cleanSnippet],
      { stdio: 'pipe' }
    );
  }, 'Non-loopback JENKINS_BASE_URL must fail closed in setup-telegram-jenkins.sh');

  // SRE P3-1: Secret files with group/world permissions (0644/0640) fail closed; 0600 succeeds
  const secrets = makeValidSecrets();
  const permDir = makeTempDir();
  try {
    fs.writeFileSync(path.join(permDir, 'config.env'), `TELEGRAM_CHAT_ID=${OWNER_ID}\nTELEGRAM_ALLOWED_USER_ID=${OWNER_ID}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(permDir, 'bot.token'), `${secrets.botToken}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(permDir, 'callback.secret'), `${secrets.callbackSigningSecret}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(permDir, 'jenkins.token'), `${secrets.jenkinsApiToken}\n`, { mode: 0o600 });
    const hookFile = path.join(permDir, 'hook.token');
    fs.writeFileSync(hookFile, `${secrets.hookToken}\n`, { mode: 0o600 });

    if (process.platform !== 'win32') {
      fs.chmodSync(hookFile, 0o644);
      assert.throws(
        () => loadBridgeConfigFromEnv({ TELEGRAM_BRIDGE_HOME: permDir }),
        /insecure permissions 0644/i
      );
      fs.chmodSync(hookFile, 0o640);
      assert.throws(
        () => loadBridgeConfigFromEnv({ TELEGRAM_BRIDGE_HOME: permDir }),
        /insecure permissions 0640/i
      );
      fs.chmodSync(hookFile, 0o600);
    }
    const loaded = loadBridgeConfigFromEnv({ TELEGRAM_BRIDGE_HOME: permDir });
    assert.equal(loaded.hookToken, secrets.hookToken);
    assert.equal(loaded.botToken, secrets.botToken);
  } finally {
    fs.rmSync(permDir, { recursive: true, force: true });
  }

  // SRE P2-3: Transient Jenkins 503 answers callback query (no spinner hang), preserves gate, and allows retry
  const stateDir = makeTempDir();
  const tg = await startMockTelegramServer();
  const jk = await startMockJenkinsServer();
  jk.setQuestion({ id: 'q-99', jobFullName: 'sample', runNumber: 99, status: 'PENDING' });

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: tg.baseUrl,
    pollEnabled: false,
  });

  try {
    const addr = await bridge.start();
    const ev = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 99,
      prNumber: 99,
      headBranch: 'feat/retry-503',
      baseBranch: 'development',
      headSha: SHA_A,
    });
    assert.equal(ev.status, 200);
    const cardMsg = tg.calls.find((c) => c.method === 'sendMessage');
    const approveCb = cardMsg.body.reply_markup.inline_keyboard[0][0].callback_data;

    // 1st tap: Jenkins returns 503 -> callback answered with retry hint, gate remains unconsumed & unlocked
    jk.setAnswerOverrideStatus(503);
    await bridge.processUpdate({
      update_id: 990,
      callback_query: {
        id: 'cb-503-first',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: approveCb,
      },
    });
    const retryToast = tg.calls.find((c) => c.method === 'answerCallbackQuery' && c.body.callback_query_id === 'cb-503-first');
    assert.ok(retryToast, 'Expected answerCallbackQuery on transient Jenkins 503 so Telegram spinner does not hang');
    assert.match(retryToast.body.text, /temporarily unreachable.*retry/i);
    assert.equal(bridge.getState().gates['sample:99'].consumed, false);
    assert.equal(bridge.getState().gates['sample:99'].buttonsLocked, false);

    // 2nd tap after Jenkins recovers -> succeeds, consumes gate, locks buttons
    jk.setAnswerOverrideStatus(null);
    await bridge.processUpdate({
      update_id: 991,
      callback_query: {
        id: 'cb-503-retry-ok',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: approveCb,
      },
    });
    const okToast = tg.calls.find((c) => c.method === 'answerCallbackQuery' && c.body.callback_query_id === 'cb-503-retry-ok');
    assert.ok(okToast);
    assert.match(okToast.body.text, /Approved/i);
    assert.equal(bridge.getState().gates['sample:99'].consumed, true);
    assert.equal(bridge.getState().gates['sample:99'].buttonsLocked, true);
  } finally {
    await bridge.stop();
    await tg.close();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('10. QA P2-2 & QA P3: Pre-escape HTML truncation (balanced tags, zero broken entities) and distinct 5m ForceReply timeout vs 60m gate', async () => {
  // QA P2-2: > 4500-char inputs packed with ", <, >, & across all 3 card formatters
  const secrets = makeValidSecrets();
  const hostileChunk = '"<>&"'.repeat(1000); // 5000 chars of HTML-expanding characters
  assert.ok(hostileChunk.length > 4500);

  const startedCard = formatBuildStartedMessage({
    job: 'sample',
    buildNumber: 501,
    prNumber: 77,
    prTitle: hostileChunk,
    headBranch: `feat/${hostileChunk}`,
    baseBranch: 'development',
    headSha: SHA_A,
    buildUrl: `http://localhost:8080/job/sample/501/?q=${hostileChunk}`,
  });

  const approvalCard = formatApprovalCardMessage(
    {
      job: 'sample',
      buildNumber: 502,
      prNumber: 78,
      prTitle: hostileChunk,
      headBranch: `feat/${hostileChunk}`,
      baseBranch: 'development',
      headSha: SHA_A,
      localPreviewUrl: `http://localhost:5173/${hostileChunk}`,
      buildUrl: `http://localhost:8080/job/sample/502/`,
      checksSummary: hostileChunk,
      enableSsmDeploy: false,
      nonce: '0123456789abcdef',
      expiresAtMs: Date.now() + 60_000,
      consumed: false,
      mainConfirmArmed: false,
    },
    { secret: secrets.callbackSigningSecret }
  );

  const verdictCard = formatBuildVerdictMessage({
    job: 'sample',
    buildNumber: 503,
    prNumber: 79,
    prTitle: hostileChunk,
    headBranch: `feat/${hostileChunk}`,
    baseBranch: 'development',
    headSha: SHA_A,
    result: 'ABORTED',
    flowMode: 'pr',
    merged: false,
    decidedBy: hostileChunk,
    cancelReason: hostileChunk,
    failedStage: hostileChunk,
    localPreviewStatus: hostileChunk,
    localPreviewUrl: `http://localhost:5173/${hostileChunk}`,
    buildUrl: `http://localhost:8080/job/sample/503/`,
  });

  for (const [label, html] of [
    ['build_started', startedCard.text],
    ['approval_requested', approvalCard.text],
    ['build_verdict', verdictCard.text],
  ]) {
    assert.ok(html.length <= 4000, `${label} exceeded 4000 chars (${html.length})`);
    for (const tag of ['b', 'code', 'pre']) {
      const opens = (html.match(new RegExp(`<${tag}>`, 'g')) || []).length;
      const closes = (html.match(new RegExp(`</${tag}>`, 'g')) || []).length;
      assert.equal(opens, closes, `${label} has unbalanced <${tag}> tags (open=${opens}, close=${closes})`);
    }
    assert.doesNotMatch(html, /&(?!(?:amp|lt|gt|quot);)/, `${label} contains broken/unescaped HTML entity`);
    assert.doesNotMatch(html, /&[a-z]*$/, `${label} ends with truncated HTML entity`);
  }

  // Boundary check on escapeTelegramHtmlBounded
  const bounded = escapeTelegramHtmlBounded('""""""', 10);
  assert.ok(bounded.length <= 10);
  assert.doesNotMatch(bounded, /&(?!(?:amp|lt|gt|quot);)/);

  // QA P3: Expired 5m ForceReply prompt while 60m gate is still open emits distinct timeout notice
  const stateDir = makeTempDir();
  const tg = await startMockTelegramServer();
  const jk = await startMockJenkinsServer();
  let fakeNow = 1_700_000_000_000;
  jk.setQuestion({ id: 'q-105', jobFullName: 'sample', runNumber: 105, status: 'PENDING' });

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: tg.baseUrl,
    pollEnabled: false,
    now: () => fakeNow,
  });

  try {
    const addr = await bridge.start();
    const ev = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 105,
      prNumber: 105,
      headBranch: 'feat/forcereply-timeout',
      baseBranch: 'development',
      headSha: SHA_A,
      slaMinutes: 60,
    });
    const send105 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    const reasonCb = send105.body.reply_markup.inline_keyboard[1][0].callback_data;

    await bridge.processUpdate({
      update_id: 1050,
      callback_query: {
        id: 'cb-r-105',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: reasonCb,
      },
    });
    const forceReplyMsgId = bridge.getState().gates['sample:105'].pendingForceReplyMessageId;
    assert.ok(Number.isInteger(forceReplyMsgId));

    // Advance 6 minutes (> 5m ForceReply window, < 60m gate SLA)
    fakeNow += 6 * 60_000;
    await bridge.processUpdate({
      update_id: 1051,
      message: {
        message_id: 9001,
        from: { id: Number(OWNER_ID), is_bot: false },
        chat: { id: Number(OWNER_ID), type: 'private' },
        reply_to_message: { message_id: forceReplyMsgId },
        text: 'Too late for 5m prompt',
      },
    });

    const timeoutNotice = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    assert.match(timeoutNotice.body.text, /Cancel-reason prompt timed out/i);
    assert.match(timeoutNotice.body.text, /still awaiting approval/i);
    assert.equal(bridge.getState().gates['sample:105'].consumed, false);
    assert.equal(bridge.getState().gates['sample:105'].pendingForceReplyMessageId, null);
    assert.equal(jk.calls.filter((c) => c.pathname.endsWith('/answer')).length, 0);
  } finally {
    await bridge.stop();
    await tg.close();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('11. Stapler canonical trailing-slash paths, strict redirect: error SSRF guard, late-question button fallback, clean <pre> checks summary & redacted error causes', async () => {
  const secrets = makeValidSecrets();
  const stateDir = makeTempDir();
  const tg = await startMockTelegramServer();
  const jk = await startMockJenkinsServer();
  jk.setQuestion({ id: 'q-111', jobFullName: 'sample', runNumber: 111, status: 'PENDING' });

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: tg.baseUrl,
    pollEnabled: false,
    questionPollIntervalsMs: [15, 15],
    questionPollTimeoutMs: 60,
  });

  try {
    // 11a. Verify mock Jenkins mirrors real Stapler 302 on bare /questions and /questions/<id>
    const bareListRes = await fetch(`${jk.baseUrl}/interactive-input/api/v1/questions`, { redirect: 'manual' });
    assert.equal(bareListRes.status, 302);
    assert.equal(bareListRes.headers.get('location'), '/interactive-input/api/v1/questions/');
    const bareItemRes = await fetch(`${jk.baseUrl}/interactive-input/api/v1/questions/q-111`, { redirect: 'manual' });
    assert.equal(bareItemRes.status, 302);
    assert.equal(bareItemRes.headers.get('location'), '/interactive-input/api/v1/questions/q-111/');

    // Direct client rejects unexpected/cross-origin 302 fail-closed under redirect: 'error' and surfaces cause
    const directClient = createJenkinsInteractiveClient({
      jenkinsBaseUrl: jk.baseUrl,
      jenkinsUser: 'admin',
      jenkinsApiToken: secrets.jenkinsApiToken,
      secretsToRedact: [secrets.botToken, secrets.jenkinsApiToken],
    });
    jk.setForceQuestionsRedirectLocation('http://169.254.169.254/latest/meta-data/');
    await assert.rejects(
      () => directClient.findPendingQuestion('sample', 111),
      (err) => {
        assert.match(err.message, /unexpected redirect/i);
        assert.equal(err.message.includes(secrets.jenkinsApiToken), false);
        return true;
      }
    );
    jk.setForceQuestionsRedirectLocation(null);

    // Redacted fetch error cause helper preserves cause detail while scrubbing secrets
    const causeErr = new TypeError('fetch failed', {
      cause: new Error(`unexpected redirect to https://api.telegram.org/bot${secrets.botToken}/getUpdates`),
    });
    const safeDetail = formatFetchErrorDetail(causeErr, [secrets.botToken, secrets.jenkinsApiToken]);
    assert.match(safeDetail, /fetch failed \(cause: unexpected redirect/i);
    assert.equal(safeDetail.includes(secrets.botToken), false);
    assert.ok(safeDetail.includes('[REDACTED_TELEGRAM_TOKEN]'));

    // 11b. Queued approval_requested -> background watcher hits canonical /questions/ -> sends inline buttons -> tap approves via /questions/<id>/ + /answer
    const addr = await bridge.start();
    jk.setQuestionsListSequence([
      [],
      [{ id: 'q-112', jobFullName: 'sample', runNumber: 112, status: 'PENDING' }],
    ]);
    jk.setQuestion({ id: 'q-112', jobFullName: 'sample', runNumber: 112, status: 'PENDING' });

    const realChecksSummary = [
      '=== GitHub CI & Vercel Checks Report (\u001b[32mPASSED\u001b[0m) ===',
      'Target: PR #37 (development -> main) @ ' + SHA_A,
      'PR URL: https://github.com/albaragista/cka-simulator/pull/37',
      'Preview URL: https://cka-sigma.vercel.app',
      'Jenkins Preflight: PASSED',
      'Checks:',
      '  - [PASS] Typecheck, Test & Build - https://github.com/albaragista/cka-simulator/actions/runs/1/job/2',
    ].join('\n');

    const ev112 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 112,
      prNumber: 112,
      headBranch: 'feat/stapler-fix',
      baseBranch: 'development',
      headSha: SHA_A,
      checksSummary: realChecksSummary,
      githubPrUrl: 'https://github.com/albaragista/cka-simulator/pull/112',
      vercelPreviewUrl: 'https://cka-pr112.vercel.app',
    });
    assert.equal(ev112.status, 200);
    assert.equal(ev112.json.queued, true);

    for (let i = 0; i < 40; i += 1) {
      if (bridge.getState().gates['sample:112']?.messageId) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const gate112 = bridge.getState().gates['sample:112'];
    assert.equal(gate112.questionId, 'q-112');
    assert.ok(Number.isInteger(gate112.messageId));

    const send112 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    const rows112 = send112.body.reply_markup.inline_keyboard;
    assert.equal(rows112[0][0].text, '✅ Approve & Merge');
    assert.equal(rows112[1][0].text, '❌ Cancel (Add Reason)');
    assert.equal(rows112[1][1].text, '🚫 Cancel Immediately');

    // 11d. Clean <pre> checks summary: ANSI stripped, HTML escaped, zero stray </>
    assert.equal(
      sanitizeChecksSummary('=== GitHub CI & Vercel Checks Report (\u001b[32mPASSED\u001b[0m) ==='),
      '=== GitHub CI & Vercel Checks Report (PASSED) ==='
    );
    assert.ok(send112.body.text.includes('<pre>=== GitHub CI &amp; Vercel Checks Report (PASSED) ===\n'));
    assert.equal(send112.body.text.includes('</>'), false, 'Rendered Telegram card must not contain stray </>');
    assert.equal(send112.body.text.includes('\u001b['), false, 'Rendered Telegram card must not contain ANSI escapes');

    // Tap Approve -> verifies canonical GET /questions/q-112/ and POST /questions/q-112/answer
    await bridge.processUpdate({
      update_id: 1120,
      callback_query: {
        id: 'cb-112-approve',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: gate112.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: rows112[0][0].callback_data,
      },
    });
    assert.ok(jk.calls.some((c) => c.method === 'GET' && c.pathname === '/interactive-input/api/v1/questions/'));
    assert.ok(jk.calls.some((c) => c.method === 'GET' && c.pathname === '/interactive-input/api/v1/questions/q-112/'));
    assert.ok(jk.calls.some((c) => c.method === 'POST' && c.pathname === '/interactive-input/api/v1/questions/q-112/answer'));
    assert.equal(bridge.getState().gates['sample:112'].consumed, true);
    assert.equal(bridge.getState().gates['sample:112'].buttonsLocked, true);

    // 11c. Defense-in-depth fallback: if questionPollTimeoutMs expires before Jenkins registers question,
    // card STILL renders inline buttons and tapping resolves questionId on-demand once Jenkins is ready!
    const ev113 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 113,
      prNumber: 113,
      headBranch: 'development',
      baseBranch: 'main',
      headSha: SHA_B,
      githubPrUrl: 'https://github.com/albaragista/cka-simulator/pull/113',
    });
    assert.equal(ev113.status, 200);
    assert.equal(ev113.json.queued, true);

    for (let i = 0; i < 40; i += 1) {
      if (bridge.getState().gates['sample:113']?.messageId) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const gate113 = bridge.getState().gates['sample:113'];
    assert.equal(gate113.questionId, '');
    assert.ok(Number.isInteger(gate113.messageId));

    const send113 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    assert.ok(send113.body.reply_markup.inline_keyboard.length >= 2, 'Fallback card must still include signed action buttons');
    const step1Cb113 = send113.body.reply_markup.inline_keyboard[0][0].callback_data;
    assert.ok(step1Cb113.startsWith('cka:m:113:'));

    // Now Jenkins registers q-113 late -> 2-step prod tap resolves q-113 on-demand and answers cleanly!
    jk.setQuestion({ id: 'q-113', jobFullName: 'sample', runNumber: 113, status: 'PENDING' });
    await bridge.processUpdate({
      update_id: 1130,
      callback_query: {
        id: 'cb-113-m',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: gate113.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: step1Cb113,
      },
    });
    const armedEdit113 = tg.calls.filter((c) => c.method === 'editMessageText' && c.body.message_id === gate113.messageId).at(-1);
    const confirmCb113 = armedEdit113.body.reply_markup.inline_keyboard[0][0].callback_data;
    assert.ok(confirmCb113.startsWith('cka:p:113:'));

    await bridge.processUpdate({
      update_id: 1131,
      callback_query: {
        id: 'cb-113-p',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: gate113.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: confirmCb113,
      },
    });
    assert.equal(bridge.getState().gates['sample:113'].questionId, 'q-113');
    assert.equal(bridge.getState().gates['sample:113'].consumed, true);
    assert.equal(bridge.getState().gates['sample:113'].buttonsLocked, true);
    assert.ok(jk.calls.some((c) => c.method === 'POST' && c.pathname === '/interactive-input/api/v1/questions/q-113/answer'));
  } finally {
    await bridge.stop();
    await tg.close();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('12. Build #28 regression: real interactive-ci WAITING schema matching, zero cross-build/job false positives & 100ms delayed askInteractive registration', async () => {
  // 12a. Direct unit checks against exact interactive-ci@11 Question.toJson() schema (status: WAITING, jobFullName, buildNumber)
  assert.equal(isActiveQuestionStatus('WAITING'), true);
  assert.equal(isActiveQuestionStatus('waiting'), true);
  assert.equal(isActiveQuestionStatus('PENDING'), true);
  assert.equal(isActiveQuestionStatus('ANSWERED'), false);
  assert.equal(isActiveQuestionStatus('ABORTED'), false);
  assert.equal(isActiveQuestionStatus('EXPIRED'), false);

  const realBuild28Question = {
    id: '80fc58b1-c7a6-49c0-af05-3033853fed9d',
    prompt: 'Approve & Merge PR #44 (feat/ci-cloudflare-stage4-preview-tunnel -> development)?',
    choices: [],
    allowFreeText: false,
    contextMd: '### Owner Preview Approval Summary',
    jobFullName: 'sample',
    buildNumber: 28,
    startedBy: 'orca',
    createdTs: 1797631248236,
    status: 'WAITING',
    slaMs: 3600000,
    expiresAt: 1797634848236,
    remainingMs: 3599000,
    bridged: false,
    canAnswer: true,
    canAbort: true,
    parameters: [
      { name: 'DECISION', choices: ['Approve & Merge', 'Cancel Merge'], type: 'choice', default: 'Approve & Merge' },
      { name: 'CANCEL_REASON', type: 'string', default: '' },
    ],
  };

  const decoyWrongBuild = { ...realBuild28Question, id: 'decoy-build-27', buildNumber: 27 };
  const decoyWrongJob = { ...realBuild28Question, id: 'decoy-other-job', jobFullName: 'other-job' };
  const decoyNestedJob = { ...realBuild28Question, id: 'decoy-nested-job', jobFullName: 'folder/sample' };
  const answeredSameBuild = { ...realBuild28Question, id: 'old-answered-28', createdTs: 1797631240000, status: 'ANSWERED' };

  assert.equal(questionMatchesTarget(realBuild28Question, 'sample', 28), true);
  assert.equal(questionMatchesTarget(decoyWrongBuild, 'sample', 28), false);
  assert.equal(questionMatchesTarget(decoyWrongJob, 'sample', 28), false);
  assert.equal(questionMatchesTarget(decoyNestedJob, 'sample', 28), false);

  const matched = findQuestionForBuild(
    { count: 5, questions: [decoyWrongBuild, decoyWrongJob, decoyNestedJob, answeredSameBuild, realBuild28Question] },
    'sample',
    28
  );
  assert.equal(matched?.id, '80fc58b1-c7a6-49c0-af05-3033853fed9d');
  assert.equal(findQuestionForBuild({ count: 3, questions: [decoyWrongBuild, decoyWrongJob, answeredSameBuild] }, 'sample', 28), null);
  assert.equal(
    findQuestionForBuild({ count: 3, questions: [decoyWrongBuild, decoyWrongJob, answeredSameBuild] }, 'sample', 28, { activeOnly: false })?.id,
    'old-answered-28'
  );

  // 12b. End-to-end: approval_requested arrives 100ms BEFORE askInteractive registers real WAITING question
  const secrets = makeValidSecrets();
  const stateDir = makeTempDir();
  const tg = await startMockTelegramServer();
  const jk = await startMockJenkinsServer();
  // Seed decoys that must NEVER match sample#28
  jk.setQuestion(decoyWrongBuild);
  jk.setQuestion(decoyWrongJob);

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: tg.baseUrl,
    localPreviewHealthzUrl: null,
    pollEnabled: false,
    questionPollIntervalsMs: [40, 40, 60],
    questionPollTimeoutMs: 2000,
  });

  try {
    const addr = await bridge.start();
    const ev = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 28,
      prNumber: 44,
      headBranch: 'feat/ci-cloudflare-stage4-preview-tunnel',
      baseBranch: 'development',
      headSha: SHA_A,
    });
    assert.equal(ev.status, 200);
    assert.equal(ev.json.queued, true);

    // Simulate Jenkins Stage 5 entering askInteractive ~100ms after approval_requested
    setTimeout(() => {
      jk.setQuestion({ ...realBuild28Question });
    }, 100);

    for (let i = 0; i < 60; i += 1) {
      if (bridge.getState().gates['sample:28']?.messageId && bridge.getState().gates['sample:28']?.questionId) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const gate28 = bridge.getState().gates['sample:28'];
    assert.equal(gate28.questionId, '80fc58b1-c7a6-49c0-af05-3033853fed9d');
    assert.ok(Number.isInteger(gate28.messageId));

    // Card must NOT display the "still initializing" warning because watcher bound the WAITING question
    const cardMsg = tg.calls.find((c) => c.method === 'sendMessage');
    assert.ok(cardMsg);
    assert.equal(cardMsg.body.text.includes('still initializing'), false);
    const approveCb = cardMsg.body.reply_markup.inline_keyboard[0][0].callback_data;

    // Query string must scope to ?job=sample&build=28 on canonical trailing-slash /questions/
    assert.ok(
      jk.calls.some((c) => c.method === 'GET' && c.pathname === '/interactive-input/api/v1/questions/' && c.search === '?job=sample&build=28')
    );

    // Owner taps Approve & Merge -> GET /questions/<id>/ accepts WAITING -> POST /answer succeeds!
    await bridge.processUpdate({
      update_id: 1201,
      callback_query: {
        id: 'cb-28-approve',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: gate28.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: approveCb,
      },
    });

    const answerCalls = jk.calls.filter((c) => c.pathname === '/interactive-input/api/v1/questions/80fc58b1-c7a6-49c0-af05-3033853fed9d/answer');
    assert.equal(answerCalls.length, 1);
    assert.deepEqual(answerCalls[0].body, {
      parameters: { DECISION: 'Approve & Merge', CANCEL_REASON: '' },
    });
    const cbAck = tg.calls.find((c) => c.method === 'answerCallbackQuery' && c.body.callback_query_id === 'cb-28-approve');
    assert.equal(cbAck.body.text, 'Approved! Merging PR...');
    assert.equal(bridge.getState().gates['sample:28'].consumed, true);
    assert.equal(bridge.getState().gates['sample:28'].buttonsLocked, true);
  } finally {
    await bridge.stop();
    await tg.close();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('13. Early callback tap during Stage 4 -> Stage 5 polls until askInteractive registers within 4s and slow sendMessage clears initializing banner', async () => {
  const secrets = makeValidSecrets();
  const stateDir = makeTempDir();
  const tg = await startMockTelegramServer();
  const jk = await startMockJenkinsServer();
  const observedFetches = [];
  const spyFetch = async (url, init = {}) => {
    observedFetches.push({ url: String(url), redirect: init.redirect });
    return fetch(url, init);
  };

  // Build 120 is actively building, Stage 5 has NOT finished yet (still initializing askInteractive)
  jk.setBuildStatus('sample', 120, {
    building: true,
    result: null,
    workflowStatus: 'IN_PROGRESS',
    stages: [
      { id: '90', name: 'Deploy Localhost Preview & Health Check', status: 'SUCCESS' },
      { id: '111', name: 'Owner Preview Approval Gate', status: 'IN_PROGRESS' },
    ],
  });

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: tg.baseUrl,
    localPreviewHealthzUrl: null,
    pollEnabled: false,
    questionPollIntervalsMs: [15],
    questionPollTimeoutMs: 35,
    callbackQuestionWaitMs: 1500,
    callbackQuestionPollIntervalMs: 40,
    fetchImpl: spyFetch,
  });

  try {
    const addr = await bridge.start();
    const ev = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 120,
      prNumber: 120,
      headBranch: 'feat/early-tap',
      baseBranch: 'development',
      headSha: SHA_A,
    });
    assert.equal(ev.status, 200);
    assert.equal(ev.json.queued, true);

    // Wait until fallback card ("still initializing") is sent with questionId === ''
    for (let i = 0; i < 40; i += 1) {
      if (bridge.getState().gates['sample:120']?.messageId) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const gate120 = bridge.getState().gates['sample:120'];
    assert.equal(gate120.questionId, '');
    assert.ok(Number.isInteger(gate120.messageId));
    const initCard = tg.calls.find((c) => c.method === 'sendMessage');
    assert.ok(initCard.body.text.includes('still initializing'));
    const approveCb = initCard.body.reply_markup.inline_keyboard[0][0].callback_data;

    // Register askInteractive WAITING question 120ms AFTER owner taps Approve & Merge!
    setTimeout(() => {
      jk.setQuestion({
        id: 'q-120-late',
        jobFullName: 'sample',
        buildNumber: 120,
        status: 'WAITING',
      });
    }, 120);

    await bridge.processUpdate({
      update_id: 1301,
      callback_query: {
        id: 'cb-120-early-tap',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: gate120.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: approveCb,
      },
    });

    const cbAck = tg.calls.find((c) => c.method === 'answerCallbackQuery' && c.body.callback_query_id === 'cb-120-early-tap');
    assert.equal(cbAck.body.text, 'Approved! Merging PR...');
    assert.equal(bridge.getState().gates['sample:120'].questionId, 'q-120-late');
    assert.equal(bridge.getState().gates['sample:120'].consumed, true);
    assert.equal(bridge.getState().gates['sample:120'].buttonsLocked, true);

    // Verify build/wfapi inspection calls happened AND all outbound fetches enforced redirect: 'error'
    assert.ok(jk.calls.some((c) => c.pathname === '/job/sample/120/api/json'));
    assert.ok(jk.calls.some((c) => c.pathname === '/job/sample/120/wfapi/describe'));
    assert.ok(jk.calls.some((c) => c.method === 'POST' && c.pathname === '/interactive-input/api/v1/questions/q-120-late/answer'));
    for (const f of observedFetches) {
      assert.equal(f.redirect, 'error', `Expected redirect: error on ${f.url}`);
    }

    // 13b. Slow sendMessage race: fallback card sendMessage is in flight while syncPendingGates discovers questionId ->
    // once sendMessage resolves, bridge immediately edits out "still initializing" and persists questionId!
    let releaseSlowSend;
    const slowSendGate = new Promise((r) => { releaseSlowSend = r; });
    const slowTgCalls = [];
    const slowTgClient = {
      sendMessage: async (args) => {
        slowTgCalls.push({ method: 'sendMessage', args });
        await slowSendGate;
        return { message_id: 921 };
      },
      editMessageText: async (args) => {
        slowTgCalls.push({ method: 'editMessageText', args });
        return { message_id: args.messageId };
      },
      answerCallbackQuery: async () => true,
      getUpdates: async () => [],
    };
    const stateDir2 = makeTempDir();
    const bridgeSlow = createTelegramJenkinsBridge({
      host: '127.0.0.1',
      port: 0,
      allowZeroPort: true,
      stateDir: stateDir2,
      telegramChatId: OWNER_ID,
      telegramAllowedUserId: OWNER_ID,
      ...secrets,
      jenkinsBaseUrl: jk.baseUrl,
      telegramApiBase: tg.baseUrl,
      localPreviewHealthzUrl: null,
      pollEnabled: false,
      questionPollIntervalsMs: [10],
      questionPollTimeoutMs: 25,
      telegramClient: slowTgClient,
    });
    try {
      await bridgeSlow.handleEvent({
        event: 'approval_requested',
        job: 'sample',
        buildNumber: 121,
        prNumber: 121,
        headBranch: 'feat/slow-send',
        baseBranch: 'development',
        headSha: SHA_B,
        slaMinutes: 60,
      });

      // Wait until slow sendMessage has been invoked with the initializing banner
      for (let i = 0; i < 40; i += 1) {
        if (slowTgCalls.some((c) => c.method === 'sendMessage')) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(slowTgCalls.length, 1);
      assert.ok(slowTgCalls[0].args.text.includes('still initializing'));

      // Now Jenkins registers q-121 BEFORE sendMessage finishes, and syncPendingGates discovers it!
      jk.setQuestion({ id: 'q-121-ready', jobFullName: 'sample', buildNumber: 121, status: 'WAITING' });
      await bridgeSlow.syncPendingGates();
      assert.equal(bridgeSlow.getState().gates['sample:121'].questionId, 'q-121-ready');

      // Release slow sendMessage -> bridge saves messageId=921, preserves questionId, and edits out "still initializing"!
      releaseSlowSend();
      for (let i = 0; i < 40; i += 1) {
        if (slowTgCalls.some((c) => c.method === 'editMessageText')) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(bridgeSlow.getState().gates['sample:121'].messageId, 921);
      assert.equal(bridgeSlow.getState().gates['sample:121'].questionId, 'q-121-ready');
      const editCall = slowTgCalls.find((c) => c.method === 'editMessageText');
      assert.ok(editCall, 'Expected editMessageText to clear initializing banner after slow sendMessage');
      assert.equal(editCall.args.text.includes('still initializing'), false);
      assert.ok(editCall.args.replyMarkup.inline_keyboard.length >= 2);
    } finally {
      releaseSlowSend();
      await bridgeSlow.stop();
      fs.rmSync(stateDir2, { recursive: true, force: true });
    }
  } finally {
    await bridge.stop();
    await tg.close();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('14. Stage 6 tap (building: true, Stage 5 SUCCESS), already-finished build tap, and automatic syncPendingGates lock before build_verdict', async () => {
  const secrets = makeValidSecrets();
  const stateDir = makeTempDir();
  const tg = await startMockTelegramServer();
  const jk = await startMockJenkinsServer();

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: tg.baseUrl,
    localPreviewHealthzUrl: null,
    pollEnabled: false,
    questionPollIntervalsMs: [15],
    questionPollTimeoutMs: 35,
    callbackQuestionWaitMs: 4000,
    callbackQuestionPollIntervalMs: 450,
  });

  try {
    const addr = await bridge.start();

    // 14a. User taps during Stage 6 (building: true, Stage 5 SUCCESS, question already ANSWERED in Web UI):
    // must NOT wait 4s and must NOT say "Approval gate not active in Jenkins"!
    const ev128 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 128,
      prNumber: 44,
      headBranch: 'feat/stage6-tap',
      baseBranch: 'development',
      headSha: SHA_A,
    });
    assert.equal(ev128.status, 200);
    for (let i = 0; i < 40; i += 1) {
      if (bridge.getState().gates['sample:128']?.messageId) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const gate128 = bridge.getState().gates['sample:128'];
    assert.equal(gate128.questionId, '');
    const send128 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    const approve128Cb = send128.body.reply_markup.inline_keyboard[0][0].callback_data;

    // Owner approved in Jenkins Web UI -> Stage 5 SUCCESS, Stage 6 SHA-Locked PR Merge IN_PROGRESS
    jk.setQuestion({
      id: 'q-128-answered',
      jobFullName: 'sample',
      buildNumber: 128,
      status: 'ANSWERED',
      answer: { parameters: { DECISION: 'Approve & Merge', CANCEL_REASON: '' }, answeredBy: 'admin' },
    });
    jk.setBuildStatus('sample', 128, {
      building: true,
      result: null,
      workflowStatus: 'IN_PROGRESS',
      stages: [
        { id: '111', name: 'Owner Preview Approval Gate', status: 'SUCCESS' },
        { id: '140', name: 'SHA-Locked PR Merge', status: 'IN_PROGRESS' },
      ],
    });

    const tapStartMs = Date.now();
    await bridge.processUpdate({
      update_id: 1401,
      callback_query: {
        id: 'cb-128-stage6',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: gate128.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: approve128Cb,
      },
    });
    const tapElapsedMs = Date.now() - tapStartMs;
    assert.ok(tapElapsedMs < 1500, `Stage 6 tap must resolve immediately without 4s wait (took ${tapElapsedMs}ms)`);

    const cb128Ack = tg.calls.find((c) => c.method === 'answerCallbackQuery' && c.body.callback_query_id === 'cb-128-stage6');
    assert.equal(cb128Ack.body.text, 'Build #128 (PR #44) is already approved — merge in progress');
    assert.equal(bridge.getState().gates['sample:128'].consumed, true);
    assert.equal(bridge.getState().gates['sample:128'].buttonsLocked, true);
    const edit128 = tg.calls.filter((c) => c.method === 'editMessageText' && c.body.message_id === gate128.messageId).at(-1);
    assert.deepEqual(edit128.body.reply_markup, { inline_keyboard: [] });
    assert.match(edit128.body.text, /already approved/i);

    // Also verify classifyInactiveGateState works purely from Stage 5 SUCCESS even when question is absent
    const stageOnly = classifyInactiveGateState({
      gate: { buildNumber: 28, prNumber: 44 },
      latestQuestion: null,
      buildStatus: {
        available: true,
        building: true,
        result: null,
        approvalStage: { name: 'Owner Preview Approval Gate', status: 'SUCCESS' },
      },
    });
    assert.equal(stageOnly.state, 'already_approved');
    assert.equal(stageOnly.callbackText, 'Build #28 (PR #44) is already approved — merge in progress');

    // 14b. User taps when build already finished (building: false, result: SUCCESS, no question stored)
    const ev129 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 129,
      prNumber: 45,
      headBranch: 'feat/finished-tap',
      baseBranch: 'development',
      headSha: SHA_B,
    });
    assert.equal(ev129.status, 200);
    for (let i = 0; i < 40; i += 1) {
      if (bridge.getState().gates['sample:129']?.messageId) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const gate129 = bridge.getState().gates['sample:129'];
    const send129 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    const approve129Cb = send129.body.reply_markup.inline_keyboard[0][0].callback_data;

    jk.setBuildStatus('sample', 129, {
      building: false,
      result: 'SUCCESS',
      workflowStatus: 'SUCCESS',
      stages: [{ id: '111', name: 'Owner Preview Approval Gate', status: 'SUCCESS' }],
    });

    await bridge.processUpdate({
      update_id: 1402,
      callback_query: {
        id: 'cb-129-finished',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: gate129.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: approve129Cb,
      },
    });
    const cb129Ack = tg.calls.find((c) => c.method === 'answerCallbackQuery' && c.body.callback_query_id === 'cb-129-finished');
    assert.equal(cb129Ack.body.text, 'Build #129 (PR #45) already finished (SUCCESS)');
    assert.equal(bridge.getState().gates['sample:129'].consumed, true);
    assert.equal(bridge.getState().gates['sample:129'].buttonsLocked, true);

    // 14c. Automatic syncPendingGates locks an open card BEFORE build_verdict arrives when approved in Jenkins Web UI
    jk.setQuestion({
      id: 'q-130',
      jobFullName: 'sample',
      buildNumber: 130,
      status: 'WAITING',
    });
    jk.setBuildStatus('sample', 130, {
      building: true,
      result: null,
      workflowStatus: 'PAUSED_PENDING_INPUT',
      stages: [{ id: '111', name: 'Owner Preview Approval Gate', status: 'PAUSED_PENDING_INPUT' }],
    });
    const ev130 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 130,
      prNumber: 46,
      headBranch: 'feat/auto-sync',
      baseBranch: 'development',
      headSha: SHA_A,
    });
    assert.equal(ev130.status, 200);
    assert.equal(ev130.json.questionId, 'q-130');
    assert.equal(bridge.getState().gates['sample:130'].consumed, false);
    assert.equal(bridge.getState().gates['sample:130'].buttonsLocked, false);

    // Approve in Jenkins Web UI while Stage 6 runs (before build_verdict)
    jk.setQuestion({
      id: 'q-130',
      jobFullName: 'sample',
      buildNumber: 130,
      status: 'ANSWERED',
      answer: { parameters: { DECISION: 'Approve & Merge', CANCEL_REASON: '' }, answeredBy: 'admin' },
    });
    jk.setBuildStatus('sample', 130, {
      building: true,
      result: null,
      workflowStatus: 'IN_PROGRESS',
      stages: [
        { id: '111', name: 'Owner Preview Approval Gate', status: 'SUCCESS' },
        { id: '140', name: 'SHA-Locked PR Merge', status: 'IN_PROGRESS' },
      ],
    });

    const syncRes = await bridge.syncPendingGates();
    assert.equal(syncRes.locked, 1);
    assert.equal(bridge.getState().gates['sample:130'].consumed, true);
    assert.equal(bridge.getState().gates['sample:130'].buttonsLocked, true);
    const edit130 = tg.calls.filter((c) => c.method === 'editMessageText' && c.body.message_id === ev130.json.messageId).at(-1);
    assert.deepEqual(edit130.body.reply_markup, { inline_keyboard: [] });
    assert.match(edit130.body.text, /already approved/i);
  } finally {
    await bridge.stop();
    await tg.close();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('15. Pre-PR-44 approval_requested fallback discovers cloudflareTunnelUrl from 127.0.0.1:15175/healthz (1500ms, redirect: error, tunnelStatus === active)', async () => {
  assert.ok(
    DEFAULT_LOCAL_PREVIEW_HEALTHZ_TIMEOUT_MS <= 1500,
    `Expected healthz timeout <= 1500ms, got ${DEFAULT_LOCAL_PREVIEW_HEALTHZ_TIMEOUT_MS}`
  );

  const secrets = makeValidSecrets();
  const stateDir = makeTempDir();
  const tg = await startMockTelegramServer();
  const jk = await startMockJenkinsServer();
  jk.setQuestion({ id: 'q-29', jobFullName: 'sample', buildNumber: 29, status: 'WAITING' });
  jk.setQuestion({ id: 'q-30', jobFullName: 'sample', buildNumber: 30, status: 'WAITING' });

  let healthzPayload = {
    ok: true,
    activeMode: 'pr-preview',
    activeSha: SHA_A,
    busy: false,
    tunnelStatus: 'active',
    tunnelUrl: 'https://pre-pr44-branch-preview.trycloudflare.com',
  };
  const healthzCalls = [];
  const healthzServer = http.createServer((req, res) => {
    healthzCalls.push({ method: req.method, url: req.url });
    sendJson(res, 200, healthzPayload);
  });
  const healthzAddr = await new Promise((resolve, reject) => {
    healthzServer.once('error', reject);
    healthzServer.listen(0, '127.0.0.1', () => resolve(healthzServer.address()));
  });
  const healthzUrl = `http://127.0.0.1:${healthzAddr.port}/healthz`;

  const observedHealthzFetches = [];
  const spyFetch = async (url, init = {}) => {
    if (String(url) === healthzUrl) {
      observedHealthzFetches.push({ url: String(url), redirect: init.redirect });
    }
    return fetch(url, init);
  };

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: tg.baseUrl,
    localPreviewHealthzUrl: healthzUrl,
    pollEnabled: false,
    fetchImpl: spyFetch,
  });

  try {
    const addr = await bridge.start();

    // 15a. Pre-PR-44 payload omits cloudflareTunnelUrl -> falls back to /healthz and renders Open HTTPS Preview button
    const ev29 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 29,
      prNumber: 46,
      headBranch: 'feat/unrebased-pre-pr44',
      baseBranch: 'development',
      headSha: SHA_A,
      localPreviewUrl: 'http://localhost:5173',
    });
    assert.equal(ev29.status, 200);
    assert.equal(bridge.getState().gates['sample:29'].cloudflareTunnelUrl, 'https://pre-pr44-branch-preview.trycloudflare.com');
    assert.equal(observedHealthzFetches.length, 1);
    assert.equal(observedHealthzFetches[0].redirect, 'error');

    const card29 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    assert.ok(card29.body.text.includes('https://pre-pr44-branch-preview.trycloudflare.com'));
    const topBtn = card29.body.reply_markup.inline_keyboard[0][0];
    assert.equal(topBtn.text, '🌐 Open HTTPS Preview');
    assert.equal(topBtn.url, 'https://pre-pr44-branch-preview.trycloudflare.com');

    // 15b. Fail-closed checks: tunnelStatus !== 'active', ok !== true, or non-trycloudflare URL must NOT populate button
    healthzPayload = {
      ok: true,
      activeMode: 'pr-preview',
      activeSha: SHA_B,
      busy: false,
      tunnelStatus: 'inactive',
      tunnelUrl: 'https://stale-inactive-preview.trycloudflare.com',
    };
    assert.equal(
      await fetchActivePreviewTunnelUrl({ healthzUrl, expectedHeadSha: SHA_B }),
      null,
      'tunnelStatus !== active must fail closed'
    );

    healthzPayload = {
      ok: false,
      activeMode: 'pr-preview',
      activeSha: SHA_B,
      busy: false,
      tunnelStatus: 'active',
      tunnelUrl: 'https://not-ok-preview.trycloudflare.com',
    };
    assert.equal(
      await fetchActivePreviewTunnelUrl({ healthzUrl, expectedHeadSha: SHA_B }),
      null,
      'ok !== true must fail closed'
    );

    const ev30 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 30,
      prNumber: 47,
      headBranch: 'feat/inactive-tunnel',
      baseBranch: 'development',
      headSha: SHA_B,
    });
    assert.equal(ev30.status, 200);
    assert.equal(bridge.getState().gates['sample:30'].cloudflareTunnelUrl, '');
    const card30 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    const buttons30 = card30.body.reply_markup.inline_keyboard.flat();
    assert.equal(buttons30.some((b) => b.text === '🌐 Open HTTPS Preview'), false);
  } finally {
    await bridge.stop();
    await new Promise((r) => healthzServer.close(r));
    await tg.close();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('15b. Fix #1 (Build #31 crash): enqueueGateCardUpdate never leaks UnhandledPromiseRejection when fn rejects and keeps queue usable', async () => {
  const secrets = makeValidSecrets();
  const stateDir = makeTempDir();
  const jk = await startMockJenkinsServer();
  jk.setQuestion({ id: 'q-310', jobFullName: 'sample', buildNumber: 310, status: 'WAITING' });
  jk.setQuestion({ id: 'q-311', jobFullName: 'sample', buildNumber: 311, status: 'WAITING' });

  const unhandledRejections = [];
  const onUnhandled = (reason) => unhandledRejections.push(reason);
  process.on('unhandledRejection', onUnhandled);

  let nextMessageId = 7000;
  let failNextEdit = false;
  let failNextSend = false;
  const tgCalls = [];
  const flakyTgClient = {
    sendMessage: async (args) => {
      tgCalls.push({ method: 'sendMessage', args });
      if (failNextSend) {
        failNextSend = false;
        const err = new Error('Telegram sendMessage network error: Connect Timeout Error');
        err.isAbort = true;
        throw err;
      }
      nextMessageId += 1;
      return { message_id: nextMessageId };
    },
    editMessageText: async (args) => {
      tgCalls.push({ method: 'editMessageText', args });
      if (failNextEdit) {
        failNextEdit = false;
        const err = new Error('Telegram editMessageText network error: Connect Timeout Error');
        err.isAbort = true;
        throw err;
      }
      return { message_id: args.messageId };
    },
    answerCallbackQuery: async (args) => {
      tgCalls.push({ method: 'answerCallbackQuery', args });
      return true;
    },
    getUpdates: async () => [],
  };

  const logs = [];
  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: 'https://api.telegram.org',
    localPreviewHealthzUrl: null,
    pollEnabled: false,
    telegramClient: flakyTgClient,
    logger: {
      info: (m) => logs.push({ level: 'info', m }),
      warn: (m) => logs.push({ level: 'warn', m }),
      error: (m) => logs.push({ level: 'error', m }),
    },
  });

  const getGateByBuild = (buildNumber) => {
    const gates = bridge.getState().gates;
    return gates[`sample:${buildNumber}`] ?? gates[String(buildNumber)];
  };

  try {
    // Create a PROD gate (2-step) so 'm' exercises enqueueGateCardUpdate + editMessageText rejection
    const ev310 = await bridge.handleEvent({
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 310,
      prNumber: 310,
      headBranch: 'development',
      baseBranch: 'main',
      headSha: SHA_A,
      slaMinutes: 60,
    });
    const card310 = tgCalls.filter((c) => c.method === 'sendMessage').at(-1);
    const step1Cb310 = card310.args.replyMarkup.inline_keyboard[0][0].callback_data;

    // Force editMessageText inside enqueueGateCardUpdate to reject
    failNextEdit = true;
    await bridge.processUpdate({
      update_id: 780096494,
      callback_query: {
        id: 'cb-310-m-fail',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev310.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: step1Cb310,
      },
    });
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(unhandledRejections.length, 0, 'enqueueGateCardUpdate must never emit UnhandledPromiseRejection on fn rejection');
    assert.equal(bridge.getState().lastUpdateOffset, 780096495);

    // Subsequent update on the same gate must still run cleanly (queue not wedged)
    await bridge.processUpdate({
      update_id: 780096495,
      callback_query: {
        id: 'cb-310-m-retry',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev310.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: step1Cb310,
      },
    });
    assert.equal(getGateByBuild(310).mainConfirmArmed, true);

    // Also verify direct sendApprovalCardForGate rejection via handleEvent does not leak UnhandledPromiseRejection
    failNextSend = true;
    await assert.rejects(
      () =>
        bridge.handleEvent({
          event: 'approval_requested',
          job: 'sample',
          buildNumber: 311,
          questionId: 'q-311',
          prNumber: 311,
          headBranch: 'feat/send-reject',
          baseBranch: 'development',
          headSha: SHA_B,
          slaMinutes: 60,
        }),
      /Connect Timeout Error/
    );
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(unhandledRejections.length, 0, 'sendApprovalCardForGate rejection must never emit UnhandledPromiseRejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await bridge.stop();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('15c. Fix #2 (IPv4-first DNS, transient callMethod retries & ForceReply fallback): ipv4first order, bounded retries on timeout/502/503/504, and 1-tap Cancel Immediately (Default Reason)', async () => {
  // 2a. Startup configures ipv4first DNS result order to avoid dual-stack IPv6 stalls to api.telegram.org
  if (typeof dns.getDefaultResultOrder === 'function') {
    assert.equal(dns.getDefaultResultOrder(), 'ipv4first');
  }

  const secrets = makeValidSecrets();

  // 2b. Unit-test bounded retries (up to 2 retries = 3 total attempts) on sendMessage, editMessageText, answerCallbackQuery
  const retryDelays = [];
  let fetchAttempts = 0;
  let fetchScript = [];
  const scriptedFetch = async (url, init) => {
    fetchAttempts += 1;
    assert.equal(init.redirect, 'error');
    const step = fetchScript.shift();
    if (!step) {
      throw new Error('Unexpected fetch call');
    }
    if (step.throwError) {
      throw step.throwError;
    }
    return {
      ok: step.status >= 200 && step.status < 300,
      status: step.status,
      text: async () => JSON.stringify(step.body),
    };
  };

  const apiClient = createTelegramApiClient({
    botToken: secrets.botToken,
    telegramApiBase: 'https://api.telegram.org',
    fetchImpl: scriptedFetch,
    secretsToRedact: [secrets.botToken],
    retryBaseDelayMs: 50,
    retryDelay: async (ms) => {
      retryDelays.push(ms);
    },
  });

  // sendMessage: 2 provably pre-write connect/DNS/TLS failures, then 3rd attempt succeeds
  const connectTimeoutErr = Object.assign(new TypeError(`fetch failed for bot${secrets.botToken}`), {
    cause: { code: 'UND_ERR_CONNECT_TIMEOUT', message: 'Connect Timeout Error' },
  });
  const connRefusedErr = Object.assign(new TypeError('fetch failed'), {
    cause: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 149.154.166.110:443' },
  });
  fetchAttempts = 0;
  retryDelays.length = 0;
  fetchScript = [
    { throwError: connectTimeoutErr },
    { throwError: connRefusedErr },
    { status: 200, body: { ok: true, result: { message_id: 4001 } } },
  ];
  const sentOk = await apiClient.sendMessage({ chatId: OWNER_ID, text: 'hello' });
  assert.equal(sentOk.message_id, 4001);
  assert.equal(fetchAttempts, 3);
  assert.deepEqual(retryDelays, [50, 100]);

  // editMessageText: HTTP 502 then HTTP 503 then HTTP 200
  fetchAttempts = 0;
  retryDelays.length = 0;
  fetchScript = [
    { status: 502, body: { ok: false, description: 'Bad Gateway' } },
    { status: 503, body: { ok: false, description: 'Service Unavailable' } },
    { status: 200, body: { ok: true, result: { message_id: 4001 } } },
  ];
  const editedOk = await apiClient.editMessageText({ chatId: OWNER_ID, messageId: 4001, text: 'updated' });
  assert.equal(editedOk.message_id, 4001);
  assert.equal(fetchAttempts, 3);
  assert.deepEqual(retryDelays, [50, 100]);

  // answerCallbackQuery: HTTP 504 then HTTP 200
  fetchAttempts = 0;
  retryDelays.length = 0;
  fetchScript = [
    { status: 504, body: { ok: false, description: 'Gateway Timeout' } },
    { status: 200, body: { ok: true, result: true } },
  ];
  const answeredOk = await apiClient.answerCallbackQuery({ callbackQueryId: 'cb-504', text: 'ok' });
  assert.equal(answeredOk, true);
  assert.equal(fetchAttempts, 2);
  assert.deepEqual(retryDelays, [50]);

  // Exhausted retries (3 failures) throws redacted error without leaking botToken
  fetchAttempts = 0;
  retryDelays.length = 0;
  fetchScript = [
    { throwError: connectTimeoutErr },
    { throwError: connectTimeoutErr },
    { throwError: connectTimeoutErr },
  ];
  await assert.rejects(
    () => apiClient.sendMessage({ chatId: OWNER_ID, text: 'fail' }),
    (err) => {
      assert.match(err.message, /Telegram sendMessage network error/);
      assert.equal(err.message.includes(secrets.botToken), false, 'botToken must be redacted');
      return true;
    }
  );
  assert.equal(fetchAttempts, 3);
  assert.deepEqual(retryDelays, [50, 100]);

  // Non-retryable HTTP 400 and getUpdates HTTP 502 must NOT retry in callMethod
  fetchAttempts = 0;
  retryDelays.length = 0;
  fetchScript = [{ status: 400, body: { ok: false, description: 'Bad Request: chat not found' } }];
  await assert.rejects(() => apiClient.sendMessage({ chatId: OWNER_ID, text: 'bad' }), /HTTP 400/);
  assert.equal(fetchAttempts, 1);
  assert.equal(retryDelays.length, 0);

  fetchAttempts = 0;
  retryDelays.length = 0;
  fetchScript = [{ status: 502, body: { ok: false, description: 'Bad Gateway' } }];
  await assert.rejects(() => apiClient.getUpdates({ offset: 1 }), /HTTP 502/);
  assert.equal(fetchAttempts, 1);
  assert.equal(retryDelays.length, 0);

  // 2c. End-to-end callback branch 'r' when ForceReply sendMessage fails across all retries:
  // keeps gate usable, edits card with 1-tap "Cancel Immediately (Default Reason)", answers callback cleanly, and 0 unhandled rejections!
  const stateDir = makeTempDir();
  const tg = await startMockTelegramServer();
  const jk = await startMockJenkinsServer();
  jk.setQuestion({
    id: 'q-320',
    jobFullName: 'sample',
    buildNumber: 320,
    status: 'WAITING',
    parameters: [
      { name: 'DECISION', choices: ['Approve & Merge', 'Cancel Merge'] },
      { name: 'CANCEL_REASON', defaultValue: '' },
    ],
  });

  const unhandledRejections = [];
  const onUnhandled = (reason) => unhandledRejections.push(reason);
  process.on('unhandledRejection', onUnhandled);

  let forceReplySendFailsRemaining = 0;
  let forceReplySendAttempts = 0;
  const wrappedFetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr.endsWith('/sendMessage') && typeof init.body === 'string' && init.body.includes('"force_reply":true')) {
      forceReplySendAttempts += 1;
      if (forceReplySendFailsRemaining > 0) {
        forceReplySendFailsRemaining -= 1;
        throw Object.assign(new TypeError('fetch failed'), {
          cause: { code: 'UND_ERR_CONNECT_TIMEOUT', message: 'Connect Timeout Error' },
        });
      }
    }
    return fetch(url, init);
  };

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: tg.baseUrl,
    localPreviewHealthzUrl: null,
    pollEnabled: false,
    fetchImpl: wrappedFetch,
    telegramRetryBaseDelayMs: 0,
    telegramRetryDelay: async () => {},
  });

  const getGateByBuild = (buildNumber) => {
    const gates = bridge.getState().gates;
    return gates[`sample:${buildNumber}`] ?? gates[String(buildNumber)];
  };

  try {
    const addr = await bridge.start();
    const ev320 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 320,
      prNumber: 320,
      headBranch: 'feat/r-timeout-fallback',
      baseBranch: 'development',
      headSha: SHA_A,
    });
    assert.equal(ev320.status, 200);
    const card320 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    const reasonCb320 = card320.body.reply_markup.inline_keyboard[1][0].callback_data;

    // Fail all 3 attempts (initial + 2 retries) on ForceReply sendMessage
    forceReplySendAttempts = 0;
    forceReplySendFailsRemaining = 3;
    await bridge.processUpdate({
      update_id: 780096494,
      callback_query: {
        id: 'cb-320-r-timeout',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev320.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: reasonCb320,
      },
    });
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(unhandledRejections.length, 0, 'ForceReply timeout fallback must never emit UnhandledPromiseRejection');
    assert.equal(forceReplySendAttempts, 3, 'Expected 1 initial + 2 retry attempts on ForceReply sendMessage');
    assert.equal(getGateByBuild(320).consumed, false);
    assert.equal(getGateByBuild(320).buttonsLocked, false);
    assert.equal(getGateByBuild(320).pendingForceReplyMessageId, null);

    // Card edited to expose 1-tap "Cancel Immediately (Default Reason)" fallback button
    const fallbackEdit = tg.calls
      .filter((c) => c.method === 'editMessageText' && c.body.message_id === ev320.json.messageId)
      .at(-1);
    assert.ok(fallbackEdit, 'Expected fallback editMessageText on approval card');
    assert.match(fallbackEdit.body.text, /Could not open cancel-reason reply prompt/i);
    const fallbackButtons = fallbackEdit.body.reply_markup.inline_keyboard.flat();
    const defaultReasonCancelBtn = fallbackButtons.find((b) => b.text === '🚫 Cancel Immediately (Default Reason)');
    assert.ok(defaultReasonCancelBtn, 'Expected inline 1-tap Cancel Immediately (Default Reason) fallback button');
    assert.ok(defaultReasonCancelBtn.callback_data.includes(':x:320:'));
    assert.ok(Buffer.byteLength(defaultReasonCancelBtn.callback_data, 'utf8') <= 64);

    // Callback query answered cleanly with alert
    const fallbackAck = tg.calls.find(
      (c) => c.method === 'answerCallbackQuery' && c.body.callback_query_id === 'cb-320-r-timeout'
    );
    assert.ok(fallbackAck);
    assert.equal(fallbackAck.body.show_alert, true);
    assert.match(fallbackAck.body.text, /Cancel Immediately \(Default Reason\)/i);

    // Owner taps the 1-tap fallback button -> Jenkins receives Cancel Merge & default reason and card locks!
    await bridge.processUpdate({
      update_id: 780096495,
      callback_query: {
        id: 'cb-320-x-fallback',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev320.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: defaultReasonCancelBtn.callback_data,
      },
    });
    const ans320 = jk.calls.find((c) => c.pathname === '/interactive-input/api/v1/questions/q-320/answer');
    assert.ok(ans320);
    assert.deepEqual(ans320.body, {
      parameters: {
        DECISION: 'Cancel Merge',
        CANCEL_REASON: 'Cancelled via Telegram inline button',
      },
    });
    assert.equal(getGateByBuild(320).consumed, true);
    assert.equal(getGateByBuild(320).buttonsLocked, true);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await bridge.stop();
    await tg.close();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('15d. Fix #3 (1:1 DM cancel reason reply flow & dynamic DECISION verification): card reply, single-gate omitted reply_to_message, multi-gate fail-closed, and exact Jenkinsfile DECISION/CANCEL_REASON', async () => {
  const secrets = makeValidSecrets();
  const stateDir = makeTempDir();
  const tg = await startMockTelegramServer();
  const jk = await startMockJenkinsServer();
  let fakeNow = 1_700_100_000_000;

  for (const num of [330, 331, 332, 333, 334]) {
    jk.setQuestion({
      id: `q-${num}`,
      jobFullName: 'sample',
      buildNumber: num,
      status: 'WAITING',
      parameters: [
        { name: 'DECISION', choices: ['Approve & Merge', 'Cancel Merge'] },
        { name: 'CANCEL_REASON', defaultValue: '' },
      ],
    });
  }

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: tg.baseUrl,
    localPreviewHealthzUrl: null,
    pollEnabled: false,
    now: () => fakeNow,
  });

  const getGateByBuild = (buildNumber) => {
    const gates = bridge.getState().gates;
    return gates[`sample:${buildNumber}`] ?? gates[String(buildNumber)];
  };

  try {
    const addr = await bridge.start();

    // 3a. Reply to gate.messageId (approval card) is IGNORED before ForceReply is armed, then ACCEPTED while ForceReply is active/unexpired
    const ev330 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 330,
      prNumber: 330,
      headBranch: 'feat/reply-to-card',
      baseBranch: 'development',
      headSha: SHA_A,
    });
    const card330 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    const reasonCb330 = card330.body.reply_markup.inline_keyboard[1][0].callback_data;

    // Reply to approval card BEFORE tapping Cancel (Add Reason) -> must be ignored
    await bridge.processUpdate({
      update_id: 3300,
      message: {
        message_id: 8001,
        from: { id: Number(OWNER_ID), is_bot: false },
        chat: { id: Number(OWNER_ID), type: 'private' },
        reply_to_message: { message_id: ev330.json.messageId },
        text: 'Should NOT cancel before ForceReply is armed',
      },
    });
    assert.equal(jk.calls.filter((c) => c.pathname.endsWith('/answer')).length, 0);
    assert.equal(getGateByBuild(330).consumed, false);

    // Arm ForceReply on #330
    await bridge.processUpdate({
      update_id: 3301,
      callback_query: {
        id: 'cb-330-r',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev330.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: reasonCb330,
      },
    });
    assert.ok(Number.isInteger(getGateByBuild(330).pendingForceReplyMessageId));

    // Foreign user replying to gate.messageId must still be ignored
    await bridge.processUpdate({
      update_id: 3302,
      message: {
        message_id: 8002,
        from: { id: 999999, is_bot: false },
        chat: { id: Number(OWNER_ID), type: 'private' },
        reply_to_message: { message_id: ev330.json.messageId },
        text: 'Unauthorized card reply',
      },
    });
    assert.equal(jk.calls.filter((c) => c.pathname.endsWith('/answer')).length, 0);

    // Authorized owner replies to gate.messageId while ForceReply is active -> accepted!
    await bridge.processUpdate({
      update_id: 3303,
      message: {
        message_id: 8003,
        from: { id: Number(OWNER_ID), is_bot: false },
        chat: { id: Number(OWNER_ID), type: 'private' },
        reply_to_message: { message_id: ev330.json.messageId },
        text: 'Hold merge for CSS fix',
      },
    });
    const ans330 = jk.calls.find((c) => c.pathname === '/interactive-input/api/v1/questions/q-330/answer');
    assert.ok(ans330);
    assert.deepEqual(ans330.body, {
      parameters: { DECISION: 'Cancel Merge', CANCEL_REASON: 'Hold merge for CSS fix' },
    });
    assert.equal(getGateByBuild(330).consumed, true);

    // 3b. Reply to gate.messageId AFTER 5m ForceReply expiry is NOT accepted
    const ev331 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 331,
      prNumber: 331,
      headBranch: 'feat/card-reply-expired',
      baseBranch: 'development',
      headSha: SHA_A,
      slaMinutes: 60,
    });
    const card331 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    const reasonCb331 = card331.body.reply_markup.inline_keyboard[1][0].callback_data;
    await bridge.processUpdate({
      update_id: 3310,
      callback_query: {
        id: 'cb-331-r',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev331.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: reasonCb331,
      },
    });
    fakeNow += 6 * 60_000;
    await bridge.processUpdate({
      update_id: 3311,
      message: {
        message_id: 8010,
        from: { id: Number(OWNER_ID), is_bot: false },
        chat: { id: Number(OWNER_ID), type: 'private' },
        reply_to_message: { message_id: ev331.json.messageId },
        text: 'Expired card reply should not cancel',
      },
    });
    // Plain omitted reply_to_message after expiry must also NOT cancel
    await bridge.processUpdate({
      update_id: 3312,
      message: {
        message_id: 8011,
        from: { id: Number(OWNER_ID), is_bot: false },
        chat: { id: Number(OWNER_ID), type: 'private' },
        text: 'Expired plain message should not cancel',
      },
    });
    assert.equal(jk.calls.filter((c) => c.pathname === '/interactive-input/api/v1/questions/q-331/answer').length, 0);
    assert.equal(getGateByBuild(331).consumed, false);

    // 3c. Single active armed gate + omitted reply_to_message in 1:1 DM -> accepted!
    const ev332 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 332,
      prNumber: 332,
      headBranch: 'feat/plain-dm-reason',
      baseBranch: 'development',
      headSha: SHA_A,
    });
    const card332 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    const reasonCb332 = card332.body.reply_markup.inline_keyboard[1][0].callback_data;
    await bridge.processUpdate({
      update_id: 3320,
      callback_query: {
        id: 'cb-332-r',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev332.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: reasonCb332,
      },
    });
    // Explicit reply to an unrelated message must NOT fall back to omitted-reply branch
    await bridge.processUpdate({
      update_id: 3321,
      message: {
        message_id: 8020,
        from: { id: Number(OWNER_ID), is_bot: false },
        chat: { id: Number(OWNER_ID), type: 'private' },
        reply_to_message: { message_id: 999999 },
        text: 'Reply to unrelated message',
      },
    });
    assert.equal(jk.calls.filter((c) => c.pathname === '/interactive-input/api/v1/questions/q-332/answer').length, 0);

    // Plain 1:1 DM message without reply_to_message cancels the single armed gate #332!
    await bridge.processUpdate({
      update_id: 3322,
      message: {
        message_id: 8021,
        from: { id: Number(OWNER_ID), is_bot: false },
        chat: { id: Number(OWNER_ID), type: 'private' },
        text: 'Need to tweak modal padding first',
      },
    });
    const ans332 = jk.calls.find((c) => c.pathname === '/interactive-input/api/v1/questions/q-332/answer');
    assert.ok(ans332);
    assert.deepEqual(ans332.body, {
      parameters: { DECISION: 'Cancel Merge', CANCEL_REASON: 'Need to tweak modal padding first' },
    });
    assert.equal(getGateByBuild(332).consumed, true);

    // 3d. >1 active gates with non-expired ForceReply armed + omitted reply_to_message -> FAIL CLOSED!
    const ev333 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 333,
      prNumber: 333,
      headBranch: 'feat/multi-1',
      baseBranch: 'development',
      headSha: SHA_A,
    });
    const card333 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    const reasonCb333 = card333.body.reply_markup.inline_keyboard[1][0].callback_data;

    const ev334 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 334,
      prNumber: 334,
      headBranch: 'feat/multi-2',
      baseBranch: 'development',
      headSha: SHA_B,
    });
    const card334 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    const reasonCb334 = card334.body.reply_markup.inline_keyboard[1][0].callback_data;

    await bridge.processUpdate({
      update_id: 3330,
      callback_query: {
        id: 'cb-333-r',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev333.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: reasonCb333,
      },
    });
    await bridge.processUpdate({
      update_id: 3331,
      callback_query: {
        id: 'cb-334-r',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev334.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: reasonCb334,
      },
    });

    // Plain DM without reply_to_message must FAIL CLOSED when 2 gates have ForceReply armed
    await bridge.processUpdate({
      update_id: 3332,
      message: {
        message_id: 8030,
        from: { id: Number(OWNER_ID), is_bot: false },
        chat: { id: Number(OWNER_ID), type: 'private' },
        text: 'Ambiguous cancel reason',
      },
    });
    assert.equal(jk.calls.filter((c) => c.pathname === '/interactive-input/api/v1/questions/q-333/answer').length, 0);
    assert.equal(jk.calls.filter((c) => c.pathname === '/interactive-input/api/v1/questions/q-334/answer').length, 0);
    assert.equal(getGateByBuild(333).consumed, false);
    assert.equal(getGateByBuild(334).consumed, false);
    const disambigNotice = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    assert.match(disambigNotice.body.text, /Multiple approval gates.*#333.*#334/i);

    // Explicit reply to #334's card cancels ONLY #334; then omitted reply_to_message cancels remaining #333!
    await bridge.processUpdate({
      update_id: 3333,
      message: {
        message_id: 8031,
        from: { id: Number(OWNER_ID), is_bot: false },
        chat: { id: Number(OWNER_ID), type: 'private' },
        reply_to_message: { message_id: ev334.json.messageId },
        text: 'Cancel 334 specifically',
      },
    });
    const ans334 = jk.calls.find((c) => c.pathname === '/interactive-input/api/v1/questions/q-334/answer');
    assert.deepEqual(ans334.body, {
      parameters: { DECISION: 'Cancel Merge', CANCEL_REASON: 'Cancel 334 specifically' },
    });
    assert.equal(getGateByBuild(334).consumed, true);
    assert.equal(getGateByBuild(333).consumed, false);

    // Now only #333 has an active non-expired ForceReply -> omitted reply_to_message cancels #333
    await bridge.processUpdate({
      update_id: 3334,
      message: {
        message_id: 8032,
        from: { id: Number(OWNER_ID), is_bot: false },
        chat: { id: Number(OWNER_ID), type: 'private' },
        text: 'Now cancel 333 unambiguously',
      },
    });
    const ans333 = jk.calls.find((c) => c.pathname === '/interactive-input/api/v1/questions/q-333/answer');
    assert.deepEqual(ans333.body, {
      parameters: { DECISION: 'Cancel Merge', CANCEL_REASON: 'Now cancel 333 unambiguously' },
    });
    assert.equal(getGateByBuild(333).consumed, true);

    // 3e. Verify answerQuestion dynamically resolves exact Jenkinsfile DECISION choice & CANCEL_REASON
    jk.setQuestion({
      id: 'q-335',
      jobFullName: 'sample',
      buildNumber: 335,
      status: 'WAITING',
      parameters: [
        { name: 'DECISION', choices: ['Approve & Merge', 'Cancel Merge'] },
        { name: 'CANCEL_REASON', defaultValue: '' },
      ],
    });
    const jkClient = createJenkinsInteractiveClient({
      jenkinsBaseUrl: jk.baseUrl,
      jenkinsUser: 'admin',
      jenkinsApiToken: secrets.jenkinsApiToken,
    });
    const resolvedCancel = await jkClient.answerQuestion({
      questionId: 'q-335',
      job: 'sample',
      buildNumber: 335,
      decision: 'Cancel',
      cancelReason: 'Dynamic choice verification',
    });
    assert.equal(resolvedCancel.ok, true);
    const ans335 = jk.calls.find((c) => c.pathname === '/interactive-input/api/v1/questions/q-335/answer');
    assert.deepEqual(ans335.body, {
      parameters: { DECISION: 'Cancel Merge', CANCEL_REASON: 'Dynamic choice verification' },
    });
  } finally {
    await bridge.stop();
    await tg.close();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('16. QA P1-1: serialized m/b/r callback edits racing with build_verdict/lockApprovalCard never resurrect buttons or arm ForceReply on a locked gate', async () => {
  const secrets = makeValidSecrets();
  const stateDir = makeTempDir();
  const jk = await startMockJenkinsServer();
  jk.setQuestion({ id: 'q-140', jobFullName: 'sample', buildNumber: 140, status: 'WAITING' });
  jk.setQuestion({ id: 'q-141', jobFullName: 'sample', buildNumber: 141, status: 'WAITING' });
  jk.setQuestion({ id: 'q-142', jobFullName: 'sample', buildNumber: 142, status: 'WAITING' });
  jk.setQuestion({ id: 'q-143', jobFullName: 'sample', buildNumber: 143, status: 'WAITING' });
  jk.setQuestion({ id: 'q-144', jobFullName: 'sample', buildNumber: 144, status: 'WAITING' });

  let nextMessageId = 5000;
  const tgCalls = [];
  let pauseNextEdit = null;
  let pauseNextSend = null;

  const customTgClient = {
    sendMessage: async (args) => {
      const call = { method: 'sendMessage', args };
      tgCalls.push(call);
      if (pauseNextSend) {
        const blocker = pauseNextSend;
        pauseNextSend = null;
        blocker.onEntered(call);
        await blocker.promise;
      }
      nextMessageId += 1;
      return { message_id: nextMessageId };
    },
    editMessageText: async (args) => {
      const call = { method: 'editMessageText', args };
      tgCalls.push(call);
      if (pauseNextEdit) {
        const blocker = pauseNextEdit;
        pauseNextEdit = null;
        blocker.onEntered(call);
        await blocker.promise;
      }
      return { message_id: args.messageId };
    },
    answerCallbackQuery: async (args) => {
      tgCalls.push({ method: 'answerCallbackQuery', args });
      return true;
    },
    getUpdates: async () => [],
  };

  function makeBlocker() {
    let release;
    let enteredResolve;
    const entered = new Promise((r) => { enteredResolve = r; });
    const promise = new Promise((r) => { release = r; });
    return { promise, release, entered, onEntered: (call) => enteredResolve(call) };
  }

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: 'https://api.telegram.org',
    localPreviewHealthzUrl: null,
    pollEnabled: false,
    telegramClient: customTgClient,
  });

  try {
    // 16a. 'm' (PROD Step 1/2) in-flight editMessageText races with concurrent build_verdict -> lockApprovalCard runs strictly after 'm'
    const ev140 = await bridge.handleEvent({
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 140,
      prNumber: 140,
      headBranch: 'development',
      baseBranch: 'main',
      headSha: SHA_A,
      slaMinutes: 60,
    });
    const card140 = tgCalls.filter((c) => c.method === 'sendMessage').at(-1);
    const step1Cb140 = card140.args.replyMarkup.inline_keyboard[0][0].callback_data;
    assert.ok(step1Cb140.startsWith('cka:m:140:'));

    const editBlocker140 = makeBlocker();
    pauseNextEdit = editBlocker140;

    const mPromise140 = bridge.processUpdate({
      update_id: 1601,
      callback_query: {
        id: 'cb-140-m-race',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev140.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: step1Cb140,
      },
    });
    await editBlocker140.entered;

    const editsBeforeVerdict140 = tgCalls.filter((c) => c.method === 'editMessageText' && c.args.messageId === ev140.messageId).length;
    const verdictPromise140 = bridge.handleEvent({
      event: 'build_verdict',
      job: 'sample',
      buildNumber: 140,
      prNumber: 140,
      headBranch: 'development',
      baseBranch: 'main',
      headSha: SHA_A,
      result: 'SUCCESS',
      merged: true,
    });
    // Give microtasks a chance to run: lockApprovalCard MUST wait behind 'm' in enqueueGateCardUpdate
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      tgCalls.filter((c) => c.method === 'editMessageText' && c.args.messageId === ev140.messageId).length,
      editsBeforeVerdict140,
      'lockApprovalCard must serialize behind in-flight m editMessageText'
    );

    editBlocker140.release();
    await Promise.all([mPromise140, verdictPromise140]);

    const finalEdit140 = tgCalls.filter((c) => c.method === 'editMessageText' && c.args.messageId === ev140.messageId).at(-1);
    assert.deepEqual(finalEdit140.args.replyMarkup, { inline_keyboard: [] });
    assert.equal(bridge.getState().gates['sample:140'].consumed, true);
    assert.equal(bridge.getState().gates['sample:140'].buttonsLocked, true);
    assert.equal(bridge.getState().gates['sample:140'].mainConfirmArmed, false);
    const ack140 = tgCalls.find((c) => c.method === 'answerCallbackQuery' && c.args.callbackQueryId === 'cb-140-m-race');
    assert.equal(ack140.args.text, 'This approval gate was already resolved');

    // 16b. 'b' (Back) in-flight editMessageText races with concurrent build_verdict -> final card stays locked
    const ev141 = await bridge.handleEvent({
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 141,
      prNumber: 141,
      headBranch: 'development',
      baseBranch: 'main',
      headSha: SHA_A,
      slaMinutes: 60,
    });
    const card141 = tgCalls.filter((c) => c.method === 'sendMessage').at(-1);
    const step1Cb141 = card141.args.replyMarkup.inline_keyboard[0][0].callback_data;
    await bridge.processUpdate({
      update_id: 1602,
      callback_query: {
        id: 'cb-141-arm',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev141.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: step1Cb141,
      },
    });
    const armedEdit141 = tgCalls.filter((c) => c.method === 'editMessageText' && c.args.messageId === ev141.messageId).at(-1);
    const backCb141 = armedEdit141.args.replyMarkup.inline_keyboard[0][1].callback_data;
    assert.ok(backCb141.startsWith('cka:b:141:'));

    const editBlocker141 = makeBlocker();
    pauseNextEdit = editBlocker141;
    const bPromise141 = bridge.processUpdate({
      update_id: 1603,
      callback_query: {
        id: 'cb-141-b-race',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev141.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: backCb141,
      },
    });
    await editBlocker141.entered;

    const verdictPromise141 = bridge.handleEvent({
      event: 'build_verdict',
      job: 'sample',
      buildNumber: 141,
      prNumber: 141,
      headBranch: 'development',
      baseBranch: 'main',
      headSha: SHA_A,
      result: 'ABORTED',
    });
    await new Promise((r) => setTimeout(r, 20));
    editBlocker141.release();
    await Promise.all([bPromise141, verdictPromise141]);

    const finalEdit141 = tgCalls.filter((c) => c.method === 'editMessageText' && c.args.messageId === ev141.messageId).at(-1);
    assert.deepEqual(finalEdit141.args.replyMarkup, { inline_keyboard: [] });
    assert.equal(bridge.getState().gates['sample:141'].consumed, true);
    assert.equal(bridge.getState().gates['sample:141'].buttonsLocked, true);
    assert.equal(bridge.getState().gates['sample:141'].mainConfirmArmed, false);
    const ack141 = tgCalls.find((c) => c.method === 'answerCallbackQuery' && c.args.callbackQueryId === 'cb-141-b-race');
    assert.equal(ack141.args.text, 'This approval gate was already resolved');

    // 16c. 'r' (Cancel Add Reason) in-flight ForceReply sendMessage races with build_verdict ->
    // must NOT persist pendingForceReplyMessageId or call active-button editMessageText; card ends locked!
    const ev142 = await bridge.handleEvent({
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 142,
      prNumber: 142,
      headBranch: 'feat/r-send-race',
      baseBranch: 'development',
      headSha: SHA_B,
      slaMinutes: 60,
    });
    const card142 = tgCalls.filter((c) => c.method === 'sendMessage').at(-1);
    const reasonCb142 = card142.args.replyMarkup.inline_keyboard[1][0].callback_data;
    assert.ok(reasonCb142.startsWith('cka:r:142:'));

    const sendBlocker142 = makeBlocker();
    pauseNextSend = sendBlocker142;
    const rPromise142 = bridge.processUpdate({
      update_id: 1604,
      callback_query: {
        id: 'cb-142-r-send-race',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev142.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: reasonCb142,
      },
    });
    await sendBlocker142.entered;

    const verdictPromise142 = bridge.handleEvent({
      event: 'build_verdict',
      job: 'sample',
      buildNumber: 142,
      prNumber: 142,
      headBranch: 'feat/r-send-race',
      baseBranch: 'development',
      headSha: SHA_B,
      result: 'SUCCESS',
      merged: true,
    });
    await new Promise((r) => setTimeout(r, 20));
    sendBlocker142.release();
    await Promise.all([rPromise142, verdictPromise142]);

    const edits142 = tgCalls.filter((c) => c.method === 'editMessageText' && c.args.messageId === ev142.messageId);
    assert.equal(edits142.length, 1, 'r must not emit an active-button editMessageText after concurrent build_verdict');
    assert.deepEqual(edits142[0].args.replyMarkup, { inline_keyboard: [] });
    assert.equal(bridge.getState().gates['sample:142'].consumed, true);
    assert.equal(bridge.getState().gates['sample:142'].buttonsLocked, true);
    assert.equal(bridge.getState().gates['sample:142'].pendingForceReplyMessageId, null);
    const ack142 = tgCalls.find((c) => c.method === 'answerCallbackQuery' && c.args.callbackQueryId === 'cb-142-r-send-race');
    assert.equal(ack142.args.text, 'This approval gate was already resolved');

    // 16d. 'r' in-flight editMessageText races with build_verdict -> lockApprovalCard runs after and leaves card locked
    const ev143 = await bridge.handleEvent({
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 143,
      prNumber: 143,
      headBranch: 'feat/r-edit-race',
      baseBranch: 'development',
      headSha: SHA_B,
      slaMinutes: 60,
    });
    const card143 = tgCalls.filter((c) => c.method === 'sendMessage').at(-1);
    const reasonCb143 = card143.args.replyMarkup.inline_keyboard[1][0].callback_data;

    const editBlocker143 = makeBlocker();
    pauseNextEdit = editBlocker143;
    const rPromise143 = bridge.processUpdate({
      update_id: 1605,
      callback_query: {
        id: 'cb-143-r-edit-race',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev143.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: reasonCb143,
      },
    });
    await editBlocker143.entered;

    const verdictPromise143 = bridge.handleEvent({
      event: 'build_verdict',
      job: 'sample',
      buildNumber: 143,
      prNumber: 143,
      headBranch: 'feat/r-edit-race',
      baseBranch: 'development',
      headSha: SHA_B,
      result: 'SUCCESS',
      merged: true,
    });
    await new Promise((r) => setTimeout(r, 20));
    editBlocker143.release();
    await Promise.all([rPromise143, verdictPromise143]);

    const finalEdit143 = tgCalls.filter((c) => c.method === 'editMessageText' && c.args.messageId === ev143.messageId).at(-1);
    assert.deepEqual(finalEdit143.args.replyMarkup, { inline_keyboard: [] });
    assert.equal(bridge.getState().gates['sample:143'].consumed, true);
    assert.equal(bridge.getState().gates['sample:143'].buttonsLocked, true);
    assert.equal(bridge.getState().gates['sample:143'].pendingForceReplyMessageId, null);

    // 16e. Concurrent syncPendingGates (Web UI approval) racing with 'm' -> final card stays locked
    const ev144 = await bridge.handleEvent({
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 144,
      prNumber: 144,
      headBranch: 'development',
      baseBranch: 'main',
      headSha: SHA_A,
      slaMinutes: 60,
    });
    const card144 = tgCalls.filter((c) => c.method === 'sendMessage').at(-1);
    const step1Cb144 = card144.args.replyMarkup.inline_keyboard[0][0].callback_data;
    const reasonCb144 = card144.args.replyMarkup.inline_keyboard[1][0].callback_data;
    const gate144Snapshot = bridge.getState().gates['sample:144'];
    const backCb144 = signCallbackData({
      secret: secrets.callbackSigningSecret,
      job: 'sample',
      buildNumber: 144,
      actionCode: 'b',
      headSha: SHA_A,
      baseBranch: 'main',
      expiresAtMs: gate144Snapshot.expiresAtMs,
      nonce: gate144Snapshot.nonce,
    });

    const editBlocker144 = makeBlocker();
    pauseNextEdit = editBlocker144;
    const mPromise144 = bridge.processUpdate({
      update_id: 1606,
      callback_query: {
        id: 'cb-144-m-sync-race',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev144.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: step1Cb144,
      },
    });
    await editBlocker144.entered;

    jk.setQuestion({
      id: 'q-144',
      jobFullName: 'sample',
      buildNumber: 144,
      status: 'ANSWERED',
      answer: { parameters: { DECISION: 'Approve & Merge', CANCEL_REASON: '' }, answeredBy: 'admin' },
    });
    jk.setBuildStatus('sample', 144, {
      building: true,
      result: null,
      workflowStatus: 'IN_PROGRESS',
      stages: [{ id: '111', name: 'Owner Preview Approval Gate', status: 'SUCCESS' }],
    });
    const syncPromise144 = bridge.syncPendingGates();
    await new Promise((r) => setTimeout(r, 20));
    editBlocker144.release();
    await Promise.all([mPromise144, syncPromise144]);

    const finalEdit144 = tgCalls.filter((c) => c.method === 'editMessageText' && c.args.messageId === ev144.messageId).at(-1);
    assert.deepEqual(finalEdit144.args.replyMarkup, { inline_keyboard: [] });
    assert.equal(bridge.getState().gates['sample:144'].consumed, true);
    assert.equal(bridge.getState().gates['sample:144'].buttonsLocked, true);
    assert.equal(bridge.getState().gates['sample:144'].mainConfirmArmed, false);

    // 16f. Persisted gate with buttonsLocked === true (even if consumed === false) rejects m, b, and r inside enqueueGateCardUpdate
    const statePath = path.join(stateDir, 'state.json');
    const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    persisted.gates['sample:144'].consumed = false;
    persisted.gates['sample:144'].buttonsLocked = true;
    persisted.gates['sample:144'].mainConfirmArmed = false;
    persisted.gates['sample:144'].pendingForceReplyMessageId = null;
    persisted.consumedNonces = persisted.consumedNonces.filter((n) => n !== persisted.gates['sample:144'].nonce);
    fs.writeFileSync(statePath, JSON.stringify(persisted, null, 2), { mode: 0o600 });

    const lockedBridge = createTelegramJenkinsBridge({
      host: '127.0.0.1',
      port: 0,
      allowZeroPort: true,
      stateDir,
      telegramChatId: OWNER_ID,
      telegramAllowedUserId: OWNER_ID,
      ...secrets,
      jenkinsBaseUrl: jk.baseUrl,
      telegramApiBase: 'https://api.telegram.org',
      localPreviewHealthzUrl: null,
      pollEnabled: false,
      telegramClient: customTgClient,
    });
    try {
      const sendsBeforeLocked144 = tgCalls.filter((c) => c.method === 'sendMessage').length;
      const editsBeforeLocked144 = tgCalls.filter((c) => c.method === 'editMessageText' && c.args.messageId === ev144.messageId).length;

      await lockedBridge.processUpdate({
        update_id: 1607,
        callback_query: {
          id: 'cb-144-m-locked',
          from: { id: Number(OWNER_ID), is_bot: false },
          message: { message_id: ev144.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
          data: step1Cb144,
        },
      });
      await lockedBridge.processUpdate({
        update_id: 1608,
        callback_query: {
          id: 'cb-144-b-locked',
          from: { id: Number(OWNER_ID), is_bot: false },
          message: { message_id: ev144.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
          data: backCb144,
        },
      });
      await lockedBridge.processUpdate({
        update_id: 1609,
        callback_query: {
          id: 'cb-144-r-locked',
          from: { id: Number(OWNER_ID), is_bot: false },
          message: { message_id: ev144.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
          data: reasonCb144,
        },
      });

      assert.equal(
        tgCalls.filter((c) => c.method === 'editMessageText' && c.args.messageId === ev144.messageId).length,
        editsBeforeLocked144,
        'm/b/r must never call editMessageText when gate.buttonsLocked is true'
      );
      assert.equal(
        tgCalls.filter((c) => c.method === 'sendMessage').length,
        sendsBeforeLocked144,
        'r must never send a ForceReply message when gate.buttonsLocked is true'
      );
      assert.equal(lockedBridge.getState().gates['sample:144'].mainConfirmArmed, false);
      assert.equal(lockedBridge.getState().gates['sample:144'].pendingForceReplyMessageId, null);
      for (const cbId of ['cb-144-m-locked', 'cb-144-b-locked', 'cb-144-r-locked']) {
        const ack = tgCalls.find((c) => c.method === 'answerCallbackQuery' && c.args.callbackQueryId === cbId);
        assert.equal(ack.args.text, 'This approval gate was already resolved');
      }
    } finally {
      await lockedBridge.stop();
    }
  } finally {
    await bridge.stop();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('17. QA P2-1: missing cloudflareTunnelUrl with null or hanging /healthz probes /healthz at most once (< 2000ms)', async () => {
  const secrets = makeValidSecrets();
  const stateDir = makeTempDir();
  const tg = await startMockTelegramServer();
  const jk = await startMockJenkinsServer();
  jk.setQuestion({ id: 'q-150', jobFullName: 'sample', buildNumber: 150, status: 'WAITING' });
  jk.setQuestion({ id: 'q-152', jobFullName: 'sample', buildNumber: 152, status: 'WAITING' });

  let healthzMode = 'inactive';
  let healthzHits = 0;
  const openSockets = new Set();
  const healthzServer = http.createServer((req, res) => {
    healthzHits += 1;
    if (healthzMode === 'hang') {
      // Intentionally never respond so fetchActivePreviewTunnelUrl hits its 1500ms AbortSignal.timeout
      return;
    }
    sendJson(res, 200, {
      ok: true,
      activeMode: 'pr-preview',
      activeSha: SHA_A,
      busy: false,
      tunnelStatus: 'inactive',
      tunnelUrl: '',
    });
  });
  healthzServer.on('connection', (socket) => {
    openSockets.add(socket);
    socket.on('close', () => openSockets.delete(socket));
  });
  const healthzAddr = await new Promise((resolve, reject) => {
    healthzServer.once('error', reject);
    healthzServer.listen(0, '127.0.0.1', () => resolve(healthzServer.address()));
  });
  const healthzUrl = `http://127.0.0.1:${healthzAddr.port}/healthz`;

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: tg.baseUrl,
    localPreviewHealthzUrl: healthzUrl,
    pollEnabled: false,
    questionPollIntervalsMs: [15],
    questionPollTimeoutMs: 35,
  });

  try {
    const addr = await bridge.start();

    // 17a. Fast-path approval_requested with null/inactive /healthz invokes /healthz strictly once
    healthzHits = 0;
    healthzMode = 'inactive';
    const ev150 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 150,
      prNumber: 150,
      headBranch: 'feat/p2-null-fast',
      baseBranch: 'development',
      headSha: SHA_A,
    });
    assert.equal(ev150.status, 200);
    assert.equal(ev150.json.queued, false);
    assert.equal(healthzHits, 1, `Expected exactly 1 /healthz probe on fast-path null result, got ${healthzHits}`);
    assert.equal(bridge.getState().gates['sample:150'].cloudflareTunnelUrl, '');

    // 17b. Queued approval_requested (watcher later calls sendApprovalCardForGate) still invokes /healthz strictly once
    healthzHits = 0;
    healthzMode = 'inactive';
    const ev151 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 151,
      prNumber: 151,
      headBranch: 'feat/p2-null-queued',
      baseBranch: 'development',
      headSha: SHA_A,
    });
    assert.equal(ev151.status, 200);
    assert.equal(ev151.json.queued, true);
    for (let i = 0; i < 40; i += 1) {
      if (bridge.getState().gates['sample:151']?.messageId) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(Number.isInteger(bridge.getState().gates['sample:151'].messageId));
    assert.equal(healthzHits, 1, `Expected exactly 1 /healthz probe across queued approval_requested lifecycle, got ${healthzHits}`);

    // 17c. Hanging /healthz hits the 1500ms timeout once (NOT twice / ~3000ms) and completes in < 2000ms
    healthzHits = 0;
    healthzMode = 'hang';
    const startMs = Date.now();
    const ev152 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 152,
      prNumber: 152,
      headBranch: 'feat/p2-hang',
      baseBranch: 'development',
      headSha: SHA_B,
    });
    const elapsedMs = Date.now() - startMs;
    assert.equal(ev152.status, 200);
    assert.equal(ev152.json.queued, false);
    assert.equal(healthzHits, 1, `Expected at most 1 /healthz probe when /healthz hangs, got ${healthzHits}`);
    assert.ok(elapsedMs < 2000, `Expected hanging /healthz approval_requested to complete in < 2000ms, took ${elapsedMs}ms`);
    assert.equal(bridge.getState().gates['sample:152'].cloudflareTunnelUrl, '');
    const card152 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    const buttons152 = card152.body.reply_markup.inline_keyboard.flat();
    assert.equal(buttons152.some((b) => b.text === '🌐 Open HTTPS Preview'), false);
  } finally {
    for (const socket of openSockets) {
      socket.destroy();
    }
    await bridge.stop();
    await new Promise((r) => healthzServer.close(r));
    await tg.close();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('18. Build #36 duplicate-card regression (a): sendMessage executes strictly ONCE on TimeoutError/ECONNRESET/502 across callMethod, concurrent handleEvent & pollForInteractiveQuestion', async () => {
  const secrets = makeValidSecrets();

  // 18a. Error classifier distinguishes provably pre-write connect/DNS/TLS errors from indeterminate post-connect errors
  const preWriteSamples = [
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT', message: 'Connect Timeout Error' } }),
    Object.assign(new Error('Connect Timeout Error')),
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 149.154.166.110:443' } }),
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND api.telegram.org' } }),
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'EAI_AGAIN', message: 'getaddrinfo EAI_AGAIN api.telegram.org' } }),
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENETUNREACH', message: 'connect ENETUNREACH' } }),
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'EHOSTUNREACH', message: 'connect EHOSTUNREACH' } }),
    Object.assign(new TypeError('fetch failed'), {
      cause: new Error('Client network socket disconnected before secure TLS connection was established'),
    }),
    Object.assign(new TypeError('fetch failed'), {
      cause: new AggregateError([
        Object.assign(new Error('connect ECONNREFUSED ::1:443'), { code: 'ECONNREFUSED' }),
        Object.assign(new Error('connect ECONNREFUSED 149.154.166.110:443'), { code: 'ECONNREFUSED' }),
      ]),
    }),
  ];
  for (const err of preWriteSamples) {
    assert.equal(isProvablyPreWriteConnectError(err), true, `Expected pre-write classification for ${err.message} / ${err.cause?.code || err.cause?.message}`);
    assert.equal(isIndeterminatePostConnectError(err), false, `Expected non-indeterminate classification for ${err.message}`);
  }

  const indeterminateSamples = [
    Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }),
    Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }),
    new Error('The operation was aborted due to timeout'),
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET', message: 'read ECONNRESET' } }),
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET', message: 'other side closed' } }),
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_HEADERS_TIMEOUT', message: 'Headers Timeout Error' } }),
    Object.assign(new Error('Telegram sendMessage failed (HTTP 502): Bad Gateway'), { statusCode: 502 }),
    Object.assign(new Error('Telegram sendMessage failed (HTTP 503): Service Unavailable'), { statusCode: 503 }),
    Object.assign(new Error('Telegram sendMessage failed (HTTP 504): Gateway Timeout'), { statusCode: 504 }),
    new TypeError('fetch failed'),
  ];
  for (const err of indeterminateSamples) {
    assert.equal(isProvablyPreWriteConnectError(err), false, `Expected NOT pre-write for ${err.name || ''} ${err.message} / ${err.cause?.code || err.statusCode}`);
    assert.equal(isIndeterminatePostConnectError(err), true, `Expected indeterminate classification for ${err.name || ''} ${err.message}`);
  }

  // 18b. callMethod('sendMessage') NEVER retries any indeterminate post-connect error (1 attempt, 0 retries)
  let fetchAttempts = 0;
  let retryDelays = [];
  let nextStep = null;
  const apiClient = createTelegramApiClient({
    botToken: secrets.botToken,
    telegramApiBase: 'https://api.telegram.org',
    fetchImpl: async () => {
      fetchAttempts += 1;
      if (nextStep.throwError) throw nextStep.throwError;
      return {
        ok: nextStep.status >= 200 && nextStep.status < 300,
        status: nextStep.status,
        text: async () => JSON.stringify(nextStep.body),
      };
    },
    secretsToRedact: [secrets.botToken],
    retryBaseDelayMs: 25,
    retryDelay: async (ms) => { retryDelays.push(ms); },
  });

  const nonRetryableSendSteps = [
    { label: 'TimeoutError', throwError: Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }) },
    { label: 'AbortError', throwError: Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }) },
    { label: 'ECONNRESET', throwError: Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET', message: 'read ECONNRESET' } }) },
    { label: 'UND_ERR_SOCKET', throwError: Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET', message: 'other side closed' } }) },
    { label: 'UND_ERR_HEADERS_TIMEOUT', throwError: Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_HEADERS_TIMEOUT', message: 'Headers Timeout Error' } }) },
    { label: 'HTTP 502', status: 502, body: { ok: false, description: 'Bad Gateway' } },
    { label: 'HTTP 503', status: 503, body: { ok: false, description: 'Service Unavailable' } },
    { label: 'HTTP 504', status: 504, body: { ok: false, description: 'Gateway Timeout' } },
  ];
  for (const step of nonRetryableSendSteps) {
    fetchAttempts = 0;
    retryDelays = [];
    nextStep = step;
    await assert.rejects(
      () => apiClient.sendMessage({ chatId: OWNER_ID, text: `test-${step.label}` }),
      (err) => {
        assert.equal(err.isPreWriteConnectError, false, `${step.label} must not be marked pre-write`);
        assert.equal(err.isIndeterminateDeliveryError, true, `${step.label} must be marked indeterminate`);
        return true;
      }
    );
    assert.equal(fetchAttempts, 1, `sendMessage must execute strictly ONCE on ${step.label}, got ${fetchAttempts}`);
    assert.equal(retryDelays.length, 0, `sendMessage must have 0 retry delays on ${step.label}`);
  }

  // 18c. Real AbortSignal.timeout via configurable requestTimeoutMs fires real TimeoutError on hanging server -> 1 attempt
  const openSockets = new Set();
  let slowServerHits = 0;
  const hangingTgServer = http.createServer((req, res) => {
    slowServerHits += 1;
    // Intentionally hold connection open past the 60ms requestTimeoutMs
  });
  hangingTgServer.on('connection', (socket) => {
    openSockets.add(socket);
    socket.on('close', () => openSockets.delete(socket));
  });
  const hangingAddr = await new Promise((resolve, reject) => {
    hangingTgServer.once('error', reject);
    hangingTgServer.listen(0, '127.0.0.1', () => resolve(hangingTgServer.address()));
  });
  try {
    const fastTimeoutClient = createTelegramApiClient({
      botToken: secrets.botToken,
      telegramApiBase: `http://127.0.0.1:${hangingAddr.port}`,
      requestTimeoutMs: 60,
      retryBaseDelayMs: 5,
      retryDelay: async () => {},
    });
    slowServerHits = 0;
    await assert.rejects(
      () => fastTimeoutClient.sendMessage({ chatId: OWNER_ID, text: 'slow-send' }),
      /aborted due to timeout/i
    );
    assert.equal(slowServerHits, 1, `Real TimeoutError on sendMessage must execute strictly ONCE, got ${slowServerHits}`);
  } finally {
    for (const socket of openSockets) socket.destroy();
    await new Promise((r) => hangingTgServer.close(r));
  }

  // 18d. End-to-end single-flight lock + gate.cardSendIndeterminate across concurrent handleEvent AND pollForInteractiveQuestion
  // for TimeoutError, ECONNRESET, and HTTP 502: strictly 1 sendMessage call total per build, 0 duplicates, 0 unhandled rejections!
  const unhandledRejections = [];
  const onUnhandled = (reason) => unhandledRejections.push(reason);
  process.on('unhandledRejection', onUnhandled);

  const scenarios = [
    {
      buildNumber: 361,
      label: 'TimeoutError',
      failSend: () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }),
    },
    {
      buildNumber: 362,
      label: 'ECONNRESET',
      failSend: () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET', message: 'read ECONNRESET' } }),
    },
    {
      buildNumber: 363,
      label: 'HTTP 502',
      httpFailure: { status: 502, body: { ok: false, description: 'Bad Gateway' } },
    },
  ];

  const stateDir = makeTempDir();
  const jk = await startMockJenkinsServer();
  const sendCountsByBuild = new Map();
  let activeScenario = null;
  let sendEnteredResolve = null;
  let sendEntered = null;
  let releaseSend = null;
  let sendGate = null;

  const armSendBlocker = () => {
    sendEntered = new Promise((r) => { sendEnteredResolve = r; });
    sendGate = new Promise((r) => { releaseSend = r; });
  };

  const scenarioFetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr.endsWith('/sendMessage')) {
      const buildKey = activeScenario.buildNumber;
      sendCountsByBuild.set(buildKey, (sendCountsByBuild.get(buildKey) || 0) + 1);
      if (sendEnteredResolve) {
        const resolveNow = sendEnteredResolve;
        sendEnteredResolve = null;
        resolveNow();
      }
      if (sendGate) {
        await sendGate;
      }
      if (activeScenario.failSend) {
        throw activeScenario.failSend();
      }
      if (activeScenario.httpFailure) {
        return {
          ok: false,
          status: activeScenario.httpFailure.status,
          text: async () => JSON.stringify(activeScenario.httpFailure.body),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, result: { message_id: 700 + buildKey } }),
      };
    }
    return fetch(url, init);
  };

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: 'https://api.telegram.org',
    localPreviewHealthzUrl: null,
    pollEnabled: false,
    fetchImpl: scenarioFetch,
    telegramRetryBaseDelayMs: 0,
    telegramRetryDelay: async () => {},
    questionPollIntervalsMs: [10, 10, 10, 10],
    questionPollTimeoutMs: 120,
  });

  try {
    const addr = await bridge.start();

    for (const sc of scenarios) {
      activeScenario = sc;
      sendCountsByBuild.set(sc.buildNumber, 0);
      armSendBlocker();

      // Queue approval_requested (question not yet in Jenkins -> starts pollForInteractiveQuestion)
      jk.setQuestionsListSequence([
        [],
        [{ id: `q-${sc.buildNumber}`, jobFullName: 'sample', buildNumber: sc.buildNumber, status: 'WAITING' }],
        [{ id: `q-${sc.buildNumber}`, jobFullName: 'sample', buildNumber: sc.buildNumber, status: 'WAITING' }],
        [{ id: `q-${sc.buildNumber}`, jobFullName: 'sample', buildNumber: sc.buildNumber, status: 'WAITING' }],
      ]);

      const firstEv = await postEvent(addr.port, secrets.hookToken, {
        event: 'approval_requested',
        job: 'sample',
        buildNumber: sc.buildNumber,
        prNumber: sc.buildNumber,
        headBranch: `feat/dedupe-${sc.buildNumber}`,
        baseBranch: 'development',
        headSha: SHA_A,
      });
      assert.equal(firstEv.status, 200);
      assert.equal(firstEv.json.queued, true);

      // Wait until pollForInteractiveQuestion has entered the single in-flight sendMessage
      await sendEntered;
      assert.equal(sendCountsByBuild.get(sc.buildNumber), 1);

      // While pollForInteractiveQuestion's sendMessage is IN FLIGHT, fire 2 concurrent /v1/telegram-event requests!
      const concurrentEv1 = postEvent(addr.port, secrets.hookToken, {
        event: 'approval_requested',
        job: 'sample',
        buildNumber: sc.buildNumber,
        prNumber: sc.buildNumber,
        headBranch: `feat/dedupe-${sc.buildNumber}`,
        baseBranch: 'development',
        headSha: SHA_A,
      });
      const concurrentEv2 = postEvent(addr.port, secrets.hookToken, {
        event: 'approval_requested',
        job: 'sample',
        buildNumber: sc.buildNumber,
        prNumber: sc.buildNumber,
        headBranch: `feat/dedupe-${sc.buildNumber}`,
        baseBranch: 'development',
        headSha: SHA_A,
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(
        sendCountsByBuild.get(sc.buildNumber),
        1,
        `Concurrent handleEvent during in-flight poll send (${sc.label}) must NOT start a parallel sendMessage`
      );

      // Release in-flight sendMessage so it fails with the indeterminate error
      releaseSend();
      await Promise.all([concurrentEv1, concurrentEv2]);

      // Wait well past questionPollTimeoutMs (120ms) so multiple poll ticks & deadline fallback would have fired if buggy
      await new Promise((r) => setTimeout(r, 180));

      assert.equal(
        sendCountsByBuild.get(sc.buildNumber),
        1,
        `${sc.label}: expected strictly 1 sendMessage across callMethod + concurrent handleEvent + pollForInteractiveQuestion, got ${sendCountsByBuild.get(sc.buildNumber)}`
      );
      const gateState = bridge.getState().gates[makeGateKey('sample', sc.buildNumber)];
      assert.equal(gateState.cardSendIndeterminate, true, `${sc.label}: gate.cardSendIndeterminate must be persisted true`);
      assert.equal(gateState.messageId, null, `${sc.label}: gate.messageId stays null`);

      // A follow-up duplicate /v1/telegram-event after settlement must ALSO be suppressed (0 extra sendMessage)
      const afterEv = await postEvent(addr.port, secrets.hookToken, {
        event: 'approval_requested',
        job: 'sample',
        buildNumber: sc.buildNumber,
        prNumber: sc.buildNumber,
        headBranch: `feat/dedupe-${sc.buildNumber}`,
        baseBranch: 'development',
        headSha: SHA_A,
      });
      assert.equal(afterEv.status, 200);
      assert.equal(afterEv.json.deduplicated, true);
      assert.equal(afterEv.json.indeterminate, true);
      assert.equal(sendCountsByBuild.get(sc.buildNumber), 1);
    }

    // 18e. Direct concurrent fast-path handleEvent calls racing on a slow successful sendMessage -> strictly 1 card sent
    activeScenario = { buildNumber: 364, label: 'concurrent-success' };
    sendCountsByBuild.set(364, 0);
    armSendBlocker();
    jk.setQuestionsListSequence([]);
    jk.setQuestion({ id: 'q-364', jobFullName: 'sample', buildNumber: 364, status: 'WAITING' });
    const fast1 = postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 364,
      prNumber: 364,
      headBranch: 'feat/concurrent-ok',
      baseBranch: 'development',
      headSha: SHA_B,
    });
    const fast2 = postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 364,
      prNumber: 364,
      headBranch: 'feat/concurrent-ok',
      baseBranch: 'development',
      headSha: SHA_B,
    });
    await sendEntered;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sendCountsByBuild.get(364), 1);
    releaseSend();
    const [res1, res2] = await Promise.all([fast1, fast2]);
    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);
    assert.equal(res1.json.messageId, 1064);
    assert.equal(res2.json.messageId, 1064);
    assert.equal(sendCountsByBuild.get(364), 1, 'Concurrent fast-path handleEvent must deliver strictly 1 approval card');
    assert.equal(bridge.getState().gates['sample:364'].cardSendIndeterminate, false);
    assert.equal(unhandledRejections.length, 0, 'Must never emit UnhandledPromiseRejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    if (releaseSend) releaseSend();
    await bridge.stop();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('19. Build #36 duplicate-card regression (b & c): sendMessage retries provably pre-write Connect Timeout Error (and poll retries after pre-write exhaustion); editMessageText & answerCallbackQuery retry TimeoutError/502 and handle "message is not modified" idempotently', async () => {
  const secrets = makeValidSecrets();

  // 19a. sendMessage retries provably pre-write UND_ERR_CONNECT_TIMEOUT (Connect Timeout Error) and succeeds
  let attempts = 0;
  let delays = [];
  let script = [];
  const apiClient = createTelegramApiClient({
    botToken: secrets.botToken,
    telegramApiBase: 'https://api.telegram.org',
    fetchImpl: async () => {
      attempts += 1;
      const step = script.shift();
      if (!step) throw new Error('Unexpected fetch step');
      if (step.throwError) throw step.throwError;
      return {
        ok: step.status >= 200 && step.status < 300,
        status: step.status,
        text: async () => JSON.stringify(step.body),
      };
    },
    secretsToRedact: [secrets.botToken],
    retryBaseDelayMs: 30,
    retryDelay: async (ms) => { delays.push(ms); },
  });

  const preWriteConnectTimeout = Object.assign(new TypeError('fetch failed'), {
    cause: { code: 'UND_ERR_CONNECT_TIMEOUT', message: 'Connect Timeout Error' },
  });
  const preWriteTlsDrop = Object.assign(new TypeError('fetch failed'), {
    cause: new Error('Client network socket disconnected before secure TLS connection was established'),
  });
  const timeoutErr = Object.assign(new Error('The operation was aborted due to timeout'), {
    name: 'TimeoutError',
  });

  attempts = 0;
  delays = [];
  script = [
    { throwError: preWriteConnectTimeout },
    { throwError: preWriteTlsDrop },
    { status: 200, body: { ok: true, result: { message_id: 8801 } } },
  ];
  const sentRes = await apiClient.sendMessage({ chatId: OWNER_ID, text: 'pre-write-retry-ok' });
  assert.equal(sentRes.message_id, 8801);
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [30, 60]);

  // 19b. End-to-end pollForInteractiveQuestion DOES retry when poll tick 1 fails all 3 callMethod attempts with UND_ERR_CONNECT_TIMEOUT
  const stateDir = makeTempDir();
  const jk = await startMockJenkinsServer();
  jk.setQuestionsListSequence([
    [],
    [{ id: 'q-365', jobFullName: 'sample', buildNumber: 365, status: 'WAITING' }],
    [{ id: 'q-365', jobFullName: 'sample', buildNumber: 365, status: 'WAITING' }],
  ]);

  let pollSendAttempts = 0;
  const preWritePollFetch = async (url, init = {}) => {
    if (String(url).endsWith('/sendMessage')) {
      pollSendAttempts += 1;
      // Fail all 3 attempts of poll tick 1 (1 initial + 2 retries) with UND_ERR_CONNECT_TIMEOUT,
      // then succeed on poll tick 2 (attempt 4)!
      if (pollSendAttempts <= 3) {
        throw Object.assign(new TypeError('fetch failed'), {
          cause: { code: 'UND_ERR_CONNECT_TIMEOUT', message: 'Connect Timeout Error' },
        });
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, result: { message_id: 8865 } }),
      };
    }
    return fetch(url, init);
  };

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: 'https://api.telegram.org',
    localPreviewHealthzUrl: null,
    pollEnabled: false,
    fetchImpl: preWritePollFetch,
    telegramRetryBaseDelayMs: 0,
    telegramRetryDelay: async () => {},
    questionPollIntervalsMs: [10, 10, 10],
    questionPollTimeoutMs: 500,
  });

  try {
    const addr = await bridge.start();
    const ev = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 365,
      prNumber: 365,
      headBranch: 'feat/prewrite-poll-retry',
      baseBranch: 'development',
      headSha: SHA_A,
    });
    assert.equal(ev.status, 200);
    assert.equal(ev.json.queued, true);

    for (let i = 0; i < 40; i += 1) {
      if (bridge.getState().gates['sample:365']?.messageId) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const gate365 = bridge.getState().gates['sample:365'];
    assert.equal(gate365.messageId, 8865, 'Poll tick 2 must retry and deliver card after pre-write Connect Timeout Error');
    assert.equal(gate365.cardSendIndeterminate, false);
    assert.equal(pollSendAttempts, 4, 'Expected 3 pre-write attempts on tick 1 + 1 successful attempt on tick 2');
  } finally {
    await bridge.stop();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }

  // 19c. editMessageText still retries TimeoutError + HTTP 502 and treats Telegram 400 "message is not modified" as idempotent success
  attempts = 0;
  delays = [];
  script = [
    { throwError: timeoutErr },
    { status: 502, body: { ok: false, description: 'Bad Gateway' } },
    { status: 200, body: { ok: true, result: { message_id: 8801, text: 'locked' } } },
  ];
  const editRetryOk = await apiClient.editMessageText({ chatId: OWNER_ID, messageId: 8801, text: 'locked' });
  assert.equal(editRetryOk.message_id, 8801);
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [30, 60]);

  // TimeoutError on attempt 1 (Telegram actually applied edit) -> retry attempt 2 returns HTTP 400 "message is not modified" -> idempotent success!
  attempts = 0;
  delays = [];
  script = [
    { throwError: timeoutErr },
    {
      status: 400,
      body: {
        ok: false,
        error_code: 400,
        description: 'Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message',
      },
    },
  ];
  const editNotModifiedAfterTimeout = await apiClient.editMessageText({
    chatId: OWNER_ID,
    messageId: 8801,
    text: 'locked',
    replyMarkup: { inline_keyboard: [] },
  });
  assert.deepEqual(editNotModifiedAfterTimeout, { message_id: 8801, notModified: true });
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [30]);

  // Direct HTTP 400 "message is not modified" -> 1 attempt, 0 retries, idempotent success
  attempts = 0;
  delays = [];
  script = [
    { status: 400, body: { ok: false, error_code: 400, description: 'Bad Request: message is not modified' } },
  ];
  const editNotModifiedDirect = await apiClient.editMessageText({ chatId: OWNER_ID, messageId: 8801, text: 'locked' });
  assert.deepEqual(editNotModifiedDirect, { message_id: 8801, notModified: true });
  assert.equal(attempts, 1);
  assert.equal(delays.length, 0);

  // 19d. answerCallbackQuery still retries TimeoutError + HTTP 502 and succeeds on attempt 3
  attempts = 0;
  delays = [];
  script = [
    { throwError: timeoutErr },
    { status: 502, body: { ok: false, description: 'Bad Gateway' } },
    { status: 200, body: { ok: true, result: true } },
  ];
  const answerRetryOk = await apiClient.answerCallbackQuery({ callbackQueryId: 'cb-retry-36', text: 'Approved' });
  assert.equal(answerRetryOk, true);
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [30, 60]);
});

test('20. prod-ssm-refresh E2E 2-tap Telegram flow, decision mapping, zero key/in-flight collision with sample#N, 1:1 DM cancel-reason flow, and legacy state migration', async () => {
  const tg = await startMockTelegramServer();
  const jk = await startMockJenkinsServer();
  const stateDir = makeTempDir();
  const secrets = makeValidSecrets();

  let healthzHits = 0;
  const healthzServer = http.createServer((req, res) => {
    healthzHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, activeMode: 'idle', tunnelStatus: 'inactive' }));
  });
  await new Promise((resolve) => healthzServer.listen(0, '127.0.0.1', resolve));
  const healthzPort = healthzServer.address().port;

  // Register WAITING questions for prod-ssm-refresh#5, #6, #7, #9 AND sample#5 simultaneously!
  jk.setQuestion({
    id: 'q-ssm-5',
    jobFullName: 'prod-ssm-refresh',
    buildNumber: 5,
    status: 'WAITING',
    parameters: [
      { name: 'DECISION', choices: ['Confirm Production Refresh', 'Cancel Refresh'] },
      { name: 'CANCEL_REASON', defaultValue: '' },
    ],
  });
  jk.setQuestion({
    id: 'q-sample-5',
    jobFullName: 'sample',
    buildNumber: 5,
    status: 'WAITING',
    parameters: [
      { name: 'DECISION', choices: ['Approve & Merge', 'Cancel Merge'] },
      { name: 'CANCEL_REASON', defaultValue: '' },
    ],
  });
  jk.setQuestion({
    id: 'q-ssm-6',
    jobFullName: 'prod-ssm-refresh',
    buildNumber: 6,
    status: 'WAITING',
    parameters: [
      { name: 'DECISION', choices: ['Confirm Production Refresh', 'Cancel Refresh'] },
      { name: 'CANCEL_REASON', defaultValue: '' },
    ],
  });
  jk.setQuestion({
    id: 'q-ssm-7',
    jobFullName: 'prod-ssm-refresh',
    buildNumber: 7,
    status: 'WAITING',
  });
  jk.setQuestion({
    id: 'q-ssm-9',
    jobFullName: 'prod-ssm-refresh',
    buildNumber: 9,
    status: 'WAITING',
    parameters: [
      { name: 'DECISION', choices: ['Confirm Production Refresh', 'Cancel Refresh'] },
      { name: 'CANCEL_REASON', defaultValue: '' },
    ],
  });

  // Seed a legacy state.json containing a bare numeric key "199" to verify backward-compatible migration to "sample:199"
  const legacyExpiresAtMs = Date.now() + 30 * 60_000;
  fs.writeFileSync(
    path.join(stateDir, 'state.json'),
    JSON.stringify(
      {
        version: 1,
        lastUpdateOffset: 0,
        gates: {
          '199': {
            job: 'sample',
            buildNumber: 199,
            headSha: SHA_A,
            baseBranch: 'development',
            nonce: '0123456789abcdef',
            createdAtMs: Date.now() - 1000,
            expiresAtMs: legacyExpiresAtMs,
            questionId: 'q-199',
            messageId: 1990,
            consumed: false,
            buttonsLocked: false,
          },
        },
        consumedNonces: [],
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: tg.baseUrl,
    localPreviewHealthzUrl: `http://127.0.0.1:${healthzPort}/healthz`,
    pollEnabled: false,
  });

  try {
    // 20a. Legacy bare key "199" migrated to "sample:199" on load
    const migratedState = bridge.getState();
    assert.equal(migratedState.gates['199'], undefined, 'Legacy bare key should be migrated');
    assert.equal(migratedState.gates['sample:199']?.questionId, 'q-199');
    assert.equal(makeGateKey('prod-ssm-refresh', 5), 'prod-ssm-refresh:5');

    const addr = await bridge.start();

    // 20b. Unknown job still rejected with 403 FORBIDDEN_JOB, and sample approval_requested without headSha still 400
    const badJob = await postEvent(addr.port, secrets.hookToken, {
      event: 'build_started',
      job: 'unauthorized-prod-job',
      buildNumber: 1,
    });
    assert.equal(badJob.status, 403);
    assert.equal(badJob.json.error, 'FORBIDDEN_JOB');

    const sampleMissingSha = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 999,
      baseBranch: 'development',
    });
    assert.equal(sampleMissingSha.status, 400);

    // 20c. prod-ssm-refresh#5 build_started -> concurrent approval_requested with sample#5 (zero gateEventInFlight/gateCardSendInFlight/state.gates collision!)
    const startRes = await postEvent(addr.port, secrets.hookToken, {
      event: 'build_started',
      job: 'prod-ssm-refresh',
      buildNumber: 5,
      buildUrl: 'http://localhost:8080/job/prod-ssm-refresh/5/',
      flowMode: 'ssm-refresh',
      refreshTarget: 'cka-simulator',
      refreshReason: 'Rotate OAuth secret',
      awsRegion: 'ap-southeast-2',
      ssmPath: '/cka-simulator/production',
    });
    assert.equal(startRes.status, 200);
    const startMsg = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    assert.ok(startMsg.body.text.includes('prod-ssm-refresh'));
    assert.ok(startMsg.body.text.includes('cka-simulator'));
    assert.ok(startMsg.body.text.includes('Rotate OAuth secret'));

    // Fire prod-ssm-refresh#5 and sample#5 concurrently to verify gateEventInFlight & gateCardSendInFlight never collide on buildNumber=5!
    const [ssmReq5, sampleReq5] = await Promise.all([
      postEvent(addr.port, secrets.hookToken, {
        event: 'approval_requested',
        job: 'prod-ssm-refresh',
        buildNumber: 5,
        buildUrl: 'http://localhost:8080/job/prod-ssm-refresh/5/',
        flowMode: 'ssm-refresh',
        refreshTarget: 'cka-simulator',
        refreshReason: 'Rotate OAuth secret',
        awsRegion: 'ap-southeast-2',
        ssmPath: '/cka-simulator/production',
        slaMinutes: 8,
      }),
      postEvent(addr.port, secrets.hookToken, {
        event: 'approval_requested',
        job: 'sample',
        buildNumber: 5,
        prNumber: 505,
        headBranch: 'feat/concurrent-sample',
        baseBranch: 'development',
        headSha: SHA_A,
      }),
    ]);
    assert.equal(ssmReq5.status, 200);
    assert.equal(ssmReq5.json.queued, false);
    assert.equal(ssmReq5.json.questionId, 'q-ssm-5');
    assert.equal(sampleReq5.status, 200);
    assert.equal(sampleReq5.json.questionId, 'q-sample-5');
    assert.notEqual(ssmReq5.json.messageId, sampleReq5.json.messageId, 'Concurrent sample#5 and prod-ssm-refresh#5 must send distinct cards');

    const bothState = bridge.getState();
    const ssmGate5 = bothState.gates['prod-ssm-refresh:5'];
    const sampleGate5 = bothState.gates['sample:5'];
    assert.ok(ssmGate5 && sampleGate5, 'Both prod-ssm-refresh:5 and sample:5 must coexist in state.gates');
    assert.equal(ssmGate5.requiresTwoStepConfirmation, true);
    assert.equal(ssmGate5.questionId, 'q-ssm-5');
    assert.equal(sampleGate5.questionId, 'q-sample-5');

    // Inspect signed callback tokens on prod-ssm-refresh#5 card (<= 64 bytes, 2-tap enforced!)
    const ssmCard5 = tg.calls.find((c) => c.method === 'sendMessage' && c.body.text.includes('PROD SSM REFRESH APPROVAL'));
    assert.ok(ssmCard5, 'Expected PROD SSM REFRESH APPROVAL card');
    const step1Btn5 = ssmCard5.body.reply_markup.inline_keyboard[0][0];
    assert.ok(step1Btn5.text.includes('Step 1/2'));
    assert.ok(step1Btn5.callback_data.startsWith('cka2:ssm:m:5:'));
    assert.ok(Buffer.byteLength(step1Btn5.callback_data, 'utf8') <= MAX_CALLBACK_DATA_BYTES);
    const parsedStep1 = parseCallbackData(step1Btn5.callback_data);
    assert.equal(parsedStep1.jobHint, 'prod-ssm-refresh');
    assert.equal(parsedStep1.actionCode, 'm');

    // Forged direct 'a' and premature 'p' before 'm' must fail closed!
    const forgedA = signCallbackData({
      secret: secrets.callbackSigningSecret,
      job: 'prod-ssm-refresh',
      buildNumber: 5,
      actionCode: 'a',
      refreshTarget: 'cka-simulator',
      expiresAtMs: ssmGate5.expiresAtMs,
      nonce: ssmGate5.nonce,
    });
    const prematureP = signCallbackData({
      secret: secrets.callbackSigningSecret,
      job: 'prod-ssm-refresh',
      buildNumber: 5,
      actionCode: 'p',
      refreshTarget: 'cka-simulator',
      expiresAtMs: ssmGate5.expiresAtMs,
      nonce: ssmGate5.nonce,
    });
    await bridge.processUpdate({
      update_id: 2000,
      callback_query: {
        id: 'cb-ssm-forged-a',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ssmGate5.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: forgedA,
      },
    });
    await bridge.processUpdate({
      update_id: 2001,
      callback_query: {
        id: 'cb-ssm-premature-p',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ssmGate5.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: prematureP,
      },
    });
    const getAnswerCalls = () => jk.calls.filter((c) => c.pathname.endsWith('/answer'));
    assert.equal(getAnswerCalls().length, 0, 'Direct a and premature p must NOT submit to Jenkins');

    // Tap 1 ('m') arms Step 2/2 on prod-ssm-refresh:5 without touching sample:5
    await bridge.processUpdate({
      update_id: 2002,
      callback_query: {
        id: 'cb-ssm-m-5',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ssmGate5.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: step1Btn5.callback_data,
      },
    });
    assert.equal(bridge.getState().gates['prod-ssm-refresh:5'].mainConfirmArmed, true);
    assert.equal(bridge.getState().gates['sample:5'].mainConfirmArmed, false);

    const armedEdit5 = tg.calls.filter((c) => c.method === 'editMessageText' && c.body.message_id === ssmGate5.messageId).at(-1);
    const confirmBtn5 = armedEdit5.body.reply_markup.inline_keyboard[0][0];
    const backBtn5 = armedEdit5.body.reply_markup.inline_keyboard[0][1];
    assert.equal(confirmBtn5.text, '✅ Confirm Refresh (cka-simulator)');
    assert.ok(confirmBtn5.callback_data.startsWith('cka2:ssm:p:5:'));
    assert.ok(Buffer.byteLength(confirmBtn5.callback_data, 'utf8') <= MAX_CALLBACK_DATA_BYTES);
    assert.ok(backBtn5.callback_data.startsWith('cka2:ssm:b:5:'));

    // Tap Back ('b') disarms, then re-arm ('m') and Tap 2 ('p') confirms!
    await bridge.processUpdate({
      update_id: 2003,
      callback_query: {
        id: 'cb-ssm-b-5',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ssmGate5.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: backBtn5.callback_data,
      },
    });
    assert.equal(bridge.getState().gates['prod-ssm-refresh:5'].mainConfirmArmed, false);

    await bridge.processUpdate({
      update_id: 2004,
      callback_query: {
        id: 'cb-ssm-m-5b',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ssmGate5.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: step1Btn5.callback_data,
      },
    });
    await bridge.processUpdate({
      update_id: 2005,
      callback_query: {
        id: 'cb-ssm-p-5',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ssmGate5.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: confirmBtn5.callback_data,
      },
    });

    const ans1 = getAnswerCalls();
    assert.equal(ans1.length, 1);
    assert.equal(ans1[0].pathname, '/interactive-input/api/v1/questions/q-ssm-5/answer');
    assert.equal(ans1[0].body.parameters.DECISION, 'Confirm Production Refresh');
    assert.equal(bridge.getState().gates['prod-ssm-refresh:5'].consumed, true);
    assert.equal(bridge.getState().gates['sample:5'].consumed, false, 'Confirming prod-ssm-refresh#5 must NOT consume sample#5');

    // Now approve sample#5 -> submits 'Approve & Merge' to q-sample-5!
    const sampleCard5 = tg.calls.find((c) => c.method === 'sendMessage' && c.body.text.includes('#505'));
    const sampleApproveCb5 = sampleCard5.body.reply_markup.inline_keyboard[0][0].callback_data;
    assert.ok(sampleApproveCb5.startsWith('cka:a:5:'));
    await bridge.processUpdate({
      update_id: 2006,
      callback_query: {
        id: 'cb-sample-a-5',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: sampleGate5.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: sampleApproveCb5,
      },
    });
    const ans2 = getAnswerCalls();
    assert.equal(ans2.length, 2);
    assert.equal(ans2[1].pathname, '/interactive-input/api/v1/questions/q-sample-5/answer');
    assert.equal(ans2[1].body.parameters.DECISION, 'Approve & Merge');
    assert.equal(bridge.getState().gates['sample:5'].consumed, true);

    // 20d. prod-ssm-refresh#6 1-tap Cancel Immediately ('x') submits 'Cancel Refresh' and does NOT probe /healthz
    healthzHits = 0;
    const ssmReq6 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'prod-ssm-refresh',
      buildNumber: 6,
      refreshTarget: 'all',
    });
    assert.equal(ssmReq6.status, 200);
    assert.equal(healthzHits, 0, 'prod-ssm-refresh must not probe local preview /healthz');
    const ssmGate6 = bridge.getState().gates['prod-ssm-refresh:6'];
    const ssmCard6 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    const cancelNowCb6 = ssmCard6.body.reply_markup.inline_keyboard[1][1].callback_data;
    assert.ok(cancelNowCb6.startsWith('cka2:ssm:x:6:'));
    await bridge.processUpdate({
      update_id: 2007,
      callback_query: {
        id: 'cb-ssm-x-6',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ssmGate6.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: cancelNowCb6,
      },
    });
    const ans3 = getAnswerCalls();
    assert.equal(ans3.length, 3);
    assert.equal(ans3[2].pathname, '/interactive-input/api/v1/questions/q-ssm-6/answer');
    assert.equal(ans3[2].body.parameters.DECISION, 'Cancel Refresh');

    // 20e. prod-ssm-refresh#7 ForceReply cancel ('r' + reply) submits 'Cancel Refresh' with reason
    const ssmReq7 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'prod-ssm-refresh',
      buildNumber: 7,
      refreshTarget: 'cka-alloy',
    });
    assert.equal(ssmReq7.status, 200);
    const ssmGate7 = bridge.getState().gates['prod-ssm-refresh:7'];
    const ssmCard7 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    const cancelReasonCb7 = ssmCard7.body.reply_markup.inline_keyboard[1][0].callback_data;
    assert.ok(cancelReasonCb7.startsWith('cka2:ssm:r:7:'));
    await bridge.processUpdate({
      update_id: 2008,
      callback_query: {
        id: 'cb-ssm-r-7',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ssmGate7.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: cancelReasonCb7,
      },
    });
    const forceReplyMsgId7 = bridge.getState().gates['prod-ssm-refresh:7'].pendingForceReplyMessageId;
    assert.ok(Number.isInteger(forceReplyMsgId7));
    await bridge.processUpdate({
      update_id: 2009,
      message: {
        message_id: 9007,
        from: { id: Number(OWNER_ID), is_bot: false },
        chat: { id: Number(OWNER_ID), type: 'private' },
        reply_to_message: { message_id: forceReplyMsgId7 },
        text: 'Hold off until maintenance window',
      },
    });
    const ans4 = getAnswerCalls();
    assert.equal(ans4.length, 4);
    assert.equal(ans4[3].pathname, '/interactive-input/api/v1/questions/q-ssm-7/answer');
    assert.equal(ans4[3].body.parameters.DECISION, 'Cancel Refresh');
    assert.equal(ans4[3].body.parameters.CANCEL_REASON, 'Hold off until maintenance window');

    // 20f. prod-ssm-refresh#9 1:1 DM omitted reply_to_message cancel reason (PR #54 flow) submits 'Cancel Refresh'
    const ssmReq9 = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'prod-ssm-refresh',
      buildNumber: 9,
      refreshTarget: 'cka-simulator',
    });
    assert.equal(ssmReq9.status, 200);
    const ssmGate9 = bridge.getState().gates['prod-ssm-refresh:9'];
    const ssmCard9 = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    const cancelReasonCb9 = ssmCard9.body.reply_markup.inline_keyboard[1][0].callback_data;
    await bridge.processUpdate({
      update_id: 2010,
      callback_query: {
        id: 'cb-ssm-r-9',
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ssmGate9.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: cancelReasonCb9,
      },
    });
    // Send plain 1:1 DM without reply_to_message (single armed prod-ssm-refresh gate)
    await bridge.processUpdate({
      update_id: 2011,
      message: {
        message_id: 9009,
        from: { id: Number(OWNER_ID), is_bot: false },
        chat: { id: Number(OWNER_ID), type: 'private' },
        text: 'Waiting for secret rotation confirmation',
      },
    });
    const ans5 = getAnswerCalls();
    assert.equal(ans5.length, 5);
    assert.equal(ans5[4].pathname, '/interactive-input/api/v1/questions/q-ssm-9/answer');
    assert.equal(ans5[4].body.parameters.DECISION, 'Cancel Refresh');
    assert.equal(ans5[4].body.parameters.CANCEL_REASON, 'Waiting for secret rotation confirmation');

    // 20g. Stage matching for "Owner Production Refresh Confirmation" in wfapi/describe + build_verdict
    jk.setBuildStatus('prod-ssm-refresh', 8, {
      building: true,
      result: null,
      workflowStatus: 'IN_PROGRESS',
      stages: [
        { name: 'Validate Target & Parameters', status: 'SUCCESS' },
        { name: 'Owner Production Refresh Confirmation', status: 'SUCCESS' },
        { name: 'Pre-Validate SSM & Restart EC2 Service(s)', status: 'IN_PROGRESS' },
      ],
    });
    const jkClient = createJenkinsInteractiveClient({
      jenkinsBaseUrl: jk.baseUrl,
      jenkinsUser: 'admin',
      jenkinsApiToken: secrets.jenkinsApiToken,
    });
    const status8 = await jkClient.getBuildStatus('prod-ssm-refresh', 8);
    assert.equal(status8.approvalStage?.name, 'Owner Production Refresh Confirmation');
    assert.equal(status8.approvalStage?.status, 'SUCCESS');
    const inactive8 = classifyInactiveGateState({
      gate: { job: 'prod-ssm-refresh', buildNumber: 8 },
      latestQuestion: null,
      buildStatus: status8,
    });
    assert.equal(inactive8.state, 'already_approved');
    assert.match(inactive8.callbackText, /refresh in progress/);

    const verdictRes = await postEvent(addr.port, secrets.hookToken, {
      event: 'build_verdict',
      job: 'prod-ssm-refresh',
      buildNumber: 6,
      result: 'ABORTED',
      refreshTarget: 'all',
      cancelReason: 'Cancelled via Telegram inline button',
    });
    assert.equal(verdictRes.status, 200);
    const verdictMsg = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    assert.ok(verdictMsg.body.text.includes('PROD REFRESH CANCELLED (ABORTED)'));
  } finally {
    await bridge.stop();
    await new Promise((r) => healthzServer.close(r));
    await tg.close();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('21. PR #54 P3 polish (Item 221): bare Telegram /commands ignored in 1:1 DM cancel-reason handler while prose and path-containing reasons are accepted', async () => {
  // 21a. Pure helper unit tests
  for (const bareCmd of [
    '/start',
    '/help',
    '/cancel',
    '/status',
    '/menu',
    '/commands',
    '/start@mybot',
    '/help@cka_jenkins_bot',
    '  /start  ',
    '\n/cancel\r\n',
    '/STATUS_2@MyBot_1',
  ]) {
    assert.equal(isBareTelegramCommand(bareCmd), true, `Expected bare command to be ignored: ${JSON.stringify(bareCmd)}`);
  }

  for (const validReason of [
    '/api/health returned 502',
    '/api/health broken',
    'fixing /ws/terminal timeout',
    'rollback /ws/terminal',
    '/api/health',
    '/ws/terminal',
    '/health-check',
    '/cancel because preview modal is broken',
    '/start@mybot preview is down',
    'Hold merge until QA signs off',
    '/',
    '/start@',
    '',
    '   ',
    null,
    undefined,
  ]) {
    assert.equal(isBareTelegramCommand(validReason), false, `Expected non-bare-command input not to be filtered: ${JSON.stringify(validReason)}`);
  }

  // 21b. End-to-end 1:1 DM cancel-reason handler regression tests
  const secrets = makeValidSecrets();
  const stateDir = makeTempDir();
  const tg = await startMockTelegramServer();
  const jk = await startMockJenkinsServer();

  for (const num of [401, 402, 403, 404]) {
    jk.setQuestion({
      id: `q-${num}`,
      jobFullName: 'sample',
      buildNumber: num,
      status: 'WAITING',
      parameters: [
        { name: 'DECISION', choices: ['Approve & Merge', 'Cancel Merge'] },
        { name: 'CANCEL_REASON', defaultValue: '' },
      ],
    });
  }

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: tg.baseUrl,
    localPreviewHealthzUrl: null,
    pollEnabled: false,
  });

  const armGate = async (addrPort, buildNumber, updateId) => {
    const ev = await postEvent(addrPort, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber,
      prNumber: buildNumber,
      headBranch: `feat/bare-cmd-${buildNumber}`,
      baseBranch: 'development',
      headSha: SHA_A,
    });
    assert.equal(ev.status, 200);
    const card = tg.calls.filter((c) => c.method === 'sendMessage').at(-1);
    const reasonCb = card.body.reply_markup.inline_keyboard[1][0].callback_data;
    await bridge.processUpdate({
      update_id: updateId,
      callback_query: {
        id: `cb-r-${buildNumber}`,
        from: { id: Number(OWNER_ID), is_bot: false },
        message: { message_id: ev.json.messageId, chat: { id: Number(OWNER_ID), type: 'private' } },
        data: reasonCb,
      },
    });
    const gate = bridge.getState().gates[makeGateKey('sample', buildNumber)];
    assert.ok(Number.isInteger(gate.pendingForceReplyMessageId));
    return gate;
  };

  try {
    const addr = await bridge.start();
    const gate401 = await armGate(addr.port, 401, 4100);

    // Stray bare slash commands (plain 1:1 DM and explicit ForceReply/card replies) are ignored
    const strayUpdates = [
      { update_id: 4101, text: '/start' },
      { update_id: 4102, text: '/help' },
      { update_id: 4103, text: '/cancel' },
      { update_id: 4104, text: '/status' },
      { update_id: 4105, text: '/menu' },
      { update_id: 4106, text: '/commands' },
      { update_id: 4107, text: '/start@mybot' },
      { update_id: 4108, text: '  /help@cka_jenkins_bot  ' },
      { update_id: 4109, text: '/cancel', replyTo: gate401.pendingForceReplyMessageId },
      { update_id: 4110, text: '/start@mybot', replyTo: gate401.messageId },
    ];
    const sendCountBefore = tg.calls.filter((c) => c.method === 'sendMessage').length;
    for (const item of strayUpdates) {
      const msg = {
        message_id: 9500 + item.update_id,
        from: { id: Number(OWNER_ID), is_bot: false },
        chat: { id: Number(OWNER_ID), type: 'private' },
        text: item.text,
      };
      if (item.replyTo !== undefined) {
        msg.reply_to_message = { message_id: item.replyTo };
      }
      await bridge.processUpdate({ update_id: item.update_id, message: msg });
    }

    assert.equal(jk.calls.filter((c) => c.pathname.endsWith('/answer')).length, 0, 'Bare /commands must never submit to Jenkins');
    assert.equal(tg.calls.filter((c) => c.method === 'sendMessage').length, sendCountBefore, 'Bare /commands must not trigger extra Telegram messages');
    const stillArmed401 = bridge.getState().gates['sample:401'];
    assert.equal(stillArmed401.consumed, false, 'Gate must stay waiting after bare /commands');
    assert.equal(stillArmed401.buttonsLocked, false);
    assert.equal(stillArmed401.pendingForceReplyMessageId, gate401.pendingForceReplyMessageId);
    assert.equal(bridge.getState().lastUpdateOffset, 4111);

    // Path-containing reason starting with '/' (e.g. '/api/health returned 502') is accepted normally on the still-armed gate
    await bridge.processUpdate({
      update_id: 4111,
      message: {
        message_id: 9601,
        from: { id: Number(OWNER_ID), is_bot: false },
        chat: { id: Number(OWNER_ID), type: 'private' },
        text: '/api/health returned 502',
      },
    });
    const ans401 = jk.calls.find((c) => c.pathname === '/interactive-input/api/v1/questions/q-401/answer');
    assert.ok(ans401, 'Expected path-containing reason /api/health returned 502 to cancel gate #401');
    assert.deepEqual(ans401.body, {
      parameters: { DECISION: 'Cancel Merge', CANCEL_REASON: '/api/health returned 502' },
    });
    assert.equal(bridge.getState().gates['sample:401'].consumed, true);

    // Gate #402: path-containing reason mid-sentence ('rollback /ws/terminal') accepted in 1:1 DM
    await armGate(addr.port, 402, 4120);
    await bridge.processUpdate({
      update_id: 4121,
      message: {
        message_id: 9602,
        from: { id: Number(OWNER_ID), is_bot: false },
        chat: { id: Number(OWNER_ID), type: 'private' },
        text: 'rollback /ws/terminal',
      },
    });
    const ans402 = jk.calls.find((c) => c.pathname === '/interactive-input/api/v1/questions/q-402/answer');
    assert.ok(ans402);
    assert.deepEqual(ans402.body, {
      parameters: { DECISION: 'Cancel Merge', CANCEL_REASON: 'rollback /ws/terminal' },
    });
    assert.equal(bridge.getState().gates['sample:402'].consumed, true);

    // Multi-gate armed (#403 & #404): bare /start must NOT even trigger disambiguation notice; then both accept real reasons
    const gate403 = await armGate(addr.port, 403, 4130);
    await armGate(addr.port, 404, 4131);
    const sendsBeforeMultiBare = tg.calls.filter((c) => c.method === 'sendMessage').length;
    await bridge.processUpdate({
      update_id: 4132,
      message: {
        message_id: 9603,
        from: { id: Number(OWNER_ID), is_bot: false },
        chat: { id: Number(OWNER_ID), type: 'private' },
        text: '/start',
      },
    });
    assert.equal(
      tg.calls.filter((c) => c.method === 'sendMessage').length,
      sendsBeforeMultiBare,
      'Bare /start with multiple armed gates must be ignored silently without disambiguation notice'
    );
    assert.equal(bridge.getState().gates['sample:403'].consumed, false);
    assert.equal(bridge.getState().gates['sample:404'].consumed, false);

    // Explicit reply to #403 ForceReply with path-containing prose ('fixing /ws/terminal timeout')
    await bridge.processUpdate({
      update_id: 4133,
      message: {
        message_id: 9604,
        from: { id: Number(OWNER_ID), is_bot: false },
        chat: { id: Number(OWNER_ID), type: 'private' },
        reply_to_message: { message_id: gate403.pendingForceReplyMessageId },
        text: 'fixing /ws/terminal timeout',
      },
    });
    const ans403 = jk.calls.find((c) => c.pathname === '/interactive-input/api/v1/questions/q-403/answer');
    assert.ok(ans403);
    assert.deepEqual(ans403.body, {
      parameters: { DECISION: 'Cancel Merge', CANCEL_REASON: 'fixing /ws/terminal timeout' },
    });
    assert.equal(bridge.getState().gates['sample:403'].consumed, true);

    // Plain 1:1 DM normal cancel prose on remaining #404
    await bridge.processUpdate({
      update_id: 4134,
      message: {
        message_id: 9605,
        from: { id: Number(OWNER_ID), is_bot: false },
        chat: { id: Number(OWNER_ID), type: 'private' },
        text: 'Normal cancel prose after verifying preview',
      },
    });
    const ans404 = jk.calls.find((c) => c.pathname === '/interactive-input/api/v1/questions/q-404/answer');
    assert.ok(ans404);
    assert.deepEqual(ans404.body, {
      parameters: { DECISION: 'Cancel Merge', CANCEL_REASON: 'Normal cancel prose after verifying preview' },
    });
    assert.equal(bridge.getState().gates['sample:404'].consumed, true);
  } finally {
    await bridge.stop();
    await tg.close();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('22. Owner Preview Approval Gate TL;DR on Telegram approval card: escaping, secret redaction, 4096-char budget & PR #48/#54/#55/#73 invariants', async () => {
  const secrets = makeValidSecrets();
  const fakeGhPat = ['ghp', '_', 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2'].join('');
  const fakeAwsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');

  // 22a. sanitizePrTldr redacts secrets, strips ANSI & control chars, clamps to MAX_PR_TLDR_LENGTH
  const sanitized = sanitizePrTldr(
    `Changes: 4 files (+80/-10)\r\n- Fix leak ${fakeGhPat} & ${fakeAwsKey}\u0000\u0007\u001b[32m ok\u001b[0m\n\n\n- Second bullet`
  );
  assert.equal(sanitized.includes(fakeGhPat), false);
  assert.equal(sanitized.includes(fakeAwsKey), false);
  assert.match(sanitized, /\[REDACTED_TOKEN\]/);
  assert.match(sanitized, /\[REDACTED_AWS_KEY\]/);
  assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(sanitized), false);
  assert.equal(sanitized.includes('\n\n\n'), false);
  const clamped = sanitizePrTldr('x'.repeat(2000));
  assert.ok(clamped.length <= MAX_PR_TLDR_LENGTH);

  // 22b. Hostile HTML-expanding prTitle + prTldr + checksSummary stay strictly <= 4000 (< 4096) with balanced tags & zero broken entities
  const hostileChunk = '"<>&"'.repeat(1000);
  const hostileCard = formatApprovalCardMessage(
    {
      job: 'sample',
      buildNumber: 520,
      prNumber: 82,
      prTitle: hostileChunk,
      prTldr: `Changes: 6 files (+120/-15)\n- ${hostileChunk}`,
      headBranch: 'feat/ci-approval-gate-tldr',
      baseBranch: 'development',
      headSha: SHA_A,
      localPreviewUrl: 'http://localhost:5173',
      buildUrl: 'http://localhost:8080/job/sample/520/',
      checksSummary: hostileChunk,
      enableSsmDeploy: false,
      nonce: '0123456789abcdef',
      expiresAtMs: Date.now() + 60_000,
      consumed: false,
      mainConfirmArmed: false,
    },
    { secret: secrets.callbackSigningSecret }
  );
  assert.ok(hostileCard.text.length <= MAX_TELEGRAM_MESSAGE_CHARS, `Card exceeded ${MAX_TELEGRAM_MESSAGE_CHARS} chars (${hostileCard.text.length})`);
  assert.ok(hostileCard.text.length < 4096);
  assert.match(hostileCard.text, /<b>TL;DR:<\/b>/);
  for (const tag of ['b', 'code', 'pre']) {
    const opens = (hostileCard.text.match(new RegExp(`<${tag}>`, 'g')) || []).length;
    const closes = (hostileCard.text.match(new RegExp(`</${tag}>`, 'g')) || []).length;
    assert.equal(opens, closes, `Unbalanced <${tag}> tag in approval card with TL;DR`);
  }
  assert.equal(/&(?:amp|lt|gt|quot)?$/.test(hostileCard.text), false, 'Broken trailing HTML entity');
  assert.equal(hostileCard.text.includes('<script>'), false);

  // 22c. End-to-end /v1/telegram-event approval_requested delivers formatted TL;DR on card while preserving 1-tap Cancel Immediately & all invariants
  const stateDir = makeTempDir();
  const tg = await startMockTelegramServer();
  const jk = await startMockJenkinsServer();
  jk.setQuestion({
    id: 'q-tldr-521',
    jobFullName: 'sample',
    buildNumber: 521,
    status: 'WAITING',
    parameters: [
      { name: 'DECISION', choices: ['Approve & Merge', 'Cancel Merge'] },
      { name: 'CANCEL_REASON', defaultValue: '' },
    ],
  });

  const bridge = createTelegramJenkinsBridge({
    host: '127.0.0.1',
    port: 0,
    allowZeroPort: true,
    stateDir,
    telegramChatId: OWNER_ID,
    telegramAllowedUserId: OWNER_ID,
    ...secrets,
    jenkinsBaseUrl: jk.baseUrl,
    telegramApiBase: tg.baseUrl,
    localPreviewHealthzUrl: null,
    pollEnabled: false,
  });

  try {
    const addr = await bridge.start();
    const res = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 521,
      prNumber: 82,
      prTitle: 'feat(ci): add TL;DR overview & <safe> escaping',
      prTldr: `Changes: 5 files (+140/-10)\n- Add secret-free TL;DR for <Stage 5> & Telegram\n- Redact ${fakeGhPat} cleanly`,
      headBranch: 'feat/ci-approval-gate-tldr',
      baseBranch: 'development',
      headSha: SHA_A,
      localPreviewUrl: 'http://localhost:5173',
      githubPrUrl: 'https://github.com/albaragista/cka-simulator/pull/82',
      checksSummary: 'All 4 required checks passed',
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);

    const sentCard = tg.calls.find((c) => c.method === 'sendMessage');
    assert.ok(sentCard);
    assert.ok(sentCard.body.text.length < 4096);
    assert.match(sentCard.body.text, /<b>TL;DR:<\/b>/);
    assert.match(sentCard.body.text, /Changes: 5 files \(\+140\/-10\)/);
    assert.match(sentCard.body.text, /• Add secret-free TL;DR for &lt;Stage 5&gt; &amp; Telegram/);
    assert.match(sentCard.body.text, /\[REDACTED_TOKEN\]/);
    assert.equal(sentCard.body.text.includes(fakeGhPat), false);

    // 1-tap Cancel Immediately button still present alongside Approve & Merge and Cancel (Add Reason)
    const buttons = sentCard.body.reply_markup.inline_keyboard.flat();
    assert.ok(buttons.some((b) => b.text.includes('Approve & Merge')));
    assert.ok(buttons.some((b) => b.text.includes('Cancel (Add Reason)')));
    assert.ok(buttons.some((b) => b.text.includes('Cancel Immediately')));

    // State persisted with makeGateKey('sample', 521) and prTldr intact
    const gate = bridge.getState().gates[makeGateKey('sample', 521)];
    assert.ok(gate);
    assert.match(gate.prTldr, /Changes: 5 files \(\+140\/-10\)/);

    // Empty prTldr gracefully omits TL;DR section without breaking card
    const emptyCard = formatApprovalCardMessage(
      { ...gate, prTldr: '' },
      { secret: secrets.callbackSigningSecret }
    );
    assert.equal(emptyCard.text.includes('<b>TL;DR:</b>'), false);

    // Invariants check: exact Stage 5 name, ipv4first, requestTimeoutMs=30000, bare /command filter
    assert.equal(APPROVAL_GATE_STAGE_NAME, 'Owner Preview Approval Gate');
    assert.equal(DEFAULT_TELEGRAM_REQUEST_TIMEOUT_MS, 30_000);
    assert.equal(dns.getDefaultResultOrder(), 'ipv4first');
    assert.equal(isBareTelegramCommand('/start'), true);
    assert.equal(isBareTelegramCommand('/api/health broken'), false);

    // 22d. SEC-80-01 defense-in-depth redaction in Telegram bridge sanitizePrTldr & /v1/telegram-event
    const fakePg = ['postgresql://', 'dbuser', ':', 'pgPassSecret99', '@ep-cool.neon.tech/neondb'].join('');
    const fakeGoogle = ['GOCSPX', '-', 'SecretValue1234567890abcd'].join('');
    const fakeGrafana = ['glsa', '_', 'GrafanaServiceToken1234567'].join('');
    const fakeNeon = ['npg', '_', 'NeonPass12345678'].join('');
    const fakeScrypt = ['scrypt', 'N=16384,r=8,p=1', 'saltCanary99', 'hashCanary88'].join('$');
    const sec80Tldr = sanitizePrTldr(
      [
        `- DB ${fakePg} ${fakeNeon}`,
        `- Auth ${fakeGoogle} ${fakeGrafana} ${fakeScrypt}`,
        '- Host i-0123456789abcdef0 at /Users/alice/app /var/jenkins_home/key /run/cka-sandbox',
        '- COOKIE=sess_val12345 CRUMB=crumb_987654 DSN=postgres://u:p@h/db',
      ].join('\n')
    );
    for (const secretPart of [
      'pgPassSecret99',
      fakeGoogle,
      fakeGrafana,
      fakeNeon,
      'saltCanary99',
      'hashCanary88',
      'i-0123456789abcdef0',
      '/Users/alice',
      '/var/jenkins_home',
      '/run/cka-sandbox',
      'sess_val12345',
      'crumb_987654',
    ]) {
      assert.equal(sec80Tldr.includes(secretPart), false, `Telegram sanitizePrTldr leaked SEC-80-01 vector: ${secretPart}`);
    }
    assert.match(sec80Tldr, /postgresql:\/\/\[REDACTED\]@ep-cool\.neon\.tech/);
    assert.match(sec80Tldr, /\[REDACTED_TOKEN\]/);
    assert.match(sec80Tldr, /\[REDACTED_HASH\]/);
    assert.match(sec80Tldr, /\[REDACTED_INSTANCE_ID\]/);
    assert.match(sec80Tldr, /\[REDACTED_PATH\]/);

    // 22e. QA Item 261 (P1-1 surrogate-safe slicing, P1-2 empty-user Redis & Basic == auth, P2-2 Bidi stripping)
    const hasLoneSurrogate = (s) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
    const bidiRegex = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/;
    const emojiOverflowTldr = sanitizePrTldr('🚀'.repeat(400), 550);
    assert.equal(hasLoneSurrogate(emojiOverflowTldr), false, 'sanitizePrTldr must never emit lone UTF-16 surrogates');
    assert.ok(emojiOverflowTldr.length <= 550);

    const qaRes = await postEvent(addr.port, secrets.hookToken, {
      event: 'approval_requested',
      job: 'sample',
      buildNumber: 522,
      prNumber: 83,
      prTitle: `Fix \u202Ebidi\u202C ${'🎉'.repeat(160)}`,
      prTldr: [
        `- \u2066Bidi\u2069 ${'🔥'.repeat(300)}`,
        `- ${['redis://', ':onlyPass88', '@redis.local:6379'].join('')}`,
        `- Authorization: Basic ${Buffer.from('admin:supersecret').toString('base64')}`,
      ].join('\n'),
      headBranch: 'feat/ci-approval-gate-tldr',
      baseBranch: 'development',
      headSha: SHA_A,
    });
    assert.equal(qaRes.status, 200);
    const qaGate = bridge.getState().gates[makeGateKey('sample', 522)];
    assert.ok(qaGate);
    assert.equal(hasLoneSurrogate(qaGate.prTitle), false, 'validateEventPayload prTitle must never emit lone surrogate');
    assert.equal(hasLoneSurrogate(qaGate.prTldr), false, 'validateEventPayload prTldr must never emit lone surrogate');
    assert.equal(bidiRegex.test(qaGate.prTitle), false, 'validateEventPayload must strip Bidi chars from prTitle');
    assert.equal(bidiRegex.test(qaGate.prTldr), false, 'validateEventPayload must strip Bidi chars from prTldr');
    assert.equal(qaGate.prTldr.includes('onlyPass88'), false);
    assert.equal(qaGate.prTldr.includes(Buffer.from('admin:supersecret').toString('base64')), false);
  } finally {
    await bridge.stop();
    await tg.close();
    await jk.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
