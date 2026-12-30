import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decodePrTldrBase64,
  ensureSafeStateDir,
  evaluateCommitChecks,
  extractPrTldrSummary,
  formatChecksReport,
  formatDiffStatsLine,
  formatInteractiveContextMarkdown,
  formatPipelineModeSummary,
  isVercelIgnoredBuildStatus,
  isVercelQuotaBlockedUrl,
  isVercelQuotaPausedStatus,
  MAX_PR_TLDR_B64_CHARS,
  MAX_PR_TLDR_BULLET_CHARS,
  MAX_PR_TLDR_BULLETS,
  MAX_PR_TLDR_CHARS,
  MAX_RAW_PR_BODY_CHARS,
  MAX_STATE_FILE_BYTES,
  mergePullRequest,
  notifyTelegramBridge,
  parseBooleanParam,
  pinShaCheckout,
  PR_OPTIONAL_STATUS_CONTEXTS,
  PR_REQUIRED_CHECK_RUNS,
  PR_REQUIRED_STATUS_CONTEXTS,
  readStateFileSafe,
  redactPotentialSecrets,
  redactSecrets,
  reportCancelled,
  resolvePipelineMode,
  resolveTarget,
  sanitizePrTitle,
  shortenLongUrl,
  sliceUtf16Safe,
  stripBidiControlChars,
  triggerLocalPreview,
  validateBranchName,
  validateDeployEnvParam,
  validateLocalPreviewUrl,
  validatePr,
  validateRepoSlug,
  validateTelegramBridgeUrl,
  VERCEL_IGNORED_BUILD_REASON,
  VERCEL_QUOTA_PAUSED_REASON,
  VERCEL_REMOVED_REASON,
  waitForChecks,
  writeStateFileSafe,
} from './jenkins-github-flow.mjs';

const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const FAKE_TOKEN = 'test-redaction-sentinel-value';

function makeTempStateDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cka-jenkins-flow-test-'));
}

function mockResponse(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => text,
  };
}

function createRouter(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const parsed = new URL(url);
    const key = `${method} ${parsed.pathname}${parsed.search}`;
    const pathOnlyKey = `${method} ${parsed.pathname}`;
    calls.push({ method, url, pathname: parsed.pathname, search: parsed.search, body: init.body ? JSON.parse(init.body) : null, headers: init.headers || {} });
    const handler = routes[key] || routes[pathOnlyKey];
    if (!handler) {
      return mockResponse(404, { message: `No mock route for ${key}` });
    }
    return typeof handler === 'function' ? handler({ url, parsed, init, calls }) : handler;
  };
  return { fetchImpl, calls };
}

async function runTests() {
  // 1. Validation & CWE-78 / secret redaction tests
  assert.equal(validatePr(''), null);
  assert.equal(validatePr('1'), 1);
  assert.equal(validatePr('28'), 28);
  assert.equal(validatePr('999999'), 999999);
  for (const badPr of ['0', '00', '01', '-1', '1000000', '28; id', '28$(whoami)', ' 28', 'abc']) {
    assert.throws(() => validatePr(badPr), `Expected PR '${badPr}' to fail validation`);
  }

  for (const goodBranch of ['development', 'main', 'feat/backend-admin-lockscreen', 'ci/dynamic-jenkins-github-merge-flow', 'release_1.2.3']) {
    assert.equal(validateBranchName(goodBranch), goodBranch);
  }
  assert.equal(validateBranchName('', { allowEmpty: true }), '');
  for (const badBranch of [
    '',
    '-leading-dash',
    'feat/../main',
    'feat//double',
    'feat@{1}',
    '/leading-slash',
    'trailing-slash/',
    'branch.lock',
    'dir/sub.lock/name',
    '.hidden',
    'dir/.hidden',
    'feat;rm -rf /',
    'feat$(id)',
    'feat with space',
    'a'.repeat(121),
  ]) {
    assert.throws(() => validateBranchName(badBranch), `Expected branch '${badBranch}' to fail validation`);
  }

  assert.equal(validateRepoSlug('albaragista/cka-simulator'), 'albaragista/cka-simulator');
  assert.throws(() => validateRepoSlug('albaragista/cka-simulator;id'));
  assert.throws(() => validateRepoSlug('noslash'));
  assert.equal(redactSecrets(`error with ${FAKE_TOKEN} inside`, [FAKE_TOKEN]), 'error with [REDACTED] inside');

  // 2. resolve: PR + matching BRANCH_NAME
  {
    const stateDir = makeTempStateDir();
    try {
      const { fetchImpl } = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/28': mockResponse(200, {
          number: 28,
          state: 'open',
          title: 'Add lockscreen',
          html_url: 'https://github.com/albaragista/cka-simulator/pull/28',
          head: { ref: 'feat/backend-admin-lockscreen', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
          base: { ref: 'development' },
        }),
      });
      const resolved = await resolveTarget(
        {
          CI_STATE_DIR: stateDir,
          GITHUB_TOKEN: FAKE_TOKEN,
          PARAM_PR: '28',
          PARAM_BRANCH_NAME: 'feat/backend-admin-lockscreen',
        },
        { fetchImpl }
      );
      assert.equal(resolved.mode, 'pr');
      assert.equal(resolved.prNumber, 28);
      assert.equal(resolved.headBranch, 'feat/backend-admin-lockscreen');
      assert.equal(resolved.baseBranch, 'development');
      assert.equal(resolved.headSha, SHA_A);
      const writtenJson = fs.readFileSync(path.join(stateDir, 'resolved-target.json'), 'utf8');
      const writtenEnv = fs.readFileSync(path.join(stateDir, 'resolved-target.env'), 'utf8');
      assert.equal(writtenJson.includes(FAKE_TOKEN), false);
      assert.equal(writtenEnv.includes(FAKE_TOKEN), false);
      assert.match(writtenEnv, /FLOW_MODE=pr/);
      assert.match(writtenEnv, new RegExp(`HEAD_SHA=${SHA_A}`));
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // 2a. FORCE_PREVIEW_SHA keeps an open PR in normal PR mode while pinning only localhost preview.
  {
    const stateDir = makeTempStateDir();
    try {
      const { fetchImpl } = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/28': mockResponse(200, {
          number: 28,
          state: 'open',
          title: 'Force localhost preview',
          body: 'Use the forced localhost preview SHA.',
          html_url: 'https://github.com/albaragista/cka-simulator/pull/28',
          head: { ref: 'feat/backend-admin-lockscreen', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
          base: { ref: 'development' },
        }),
      });
      const resolved = await resolveTarget(
        {
          CI_STATE_DIR: stateDir,
          GITHUB_TOKEN: FAKE_TOKEN,
          PARAM_PR: '28',
          PARAM_BRANCH_NAME: 'feat/backend-admin-lockscreen',
          PARAM_FORCE_PREVIEW_SHA: 'true',
          PARAM_PREVIEW_SHA: SHA_B,
        },
        { fetchImpl }
      );
      assert.equal(resolved.mode, 'pr');
      assert.equal(resolved.headSha, SHA_A);
      const mode = resolvePipelineMode({
        CI_STATE_DIR: stateDir,
        PARAM_FORCE_PREVIEW_SHA: 'true',
        PARAM_PREVIEW_SHA: SHA_B,
        PARAM_ENABLE_SSM_DEPLOY: 'true',
        PARAM_POST_DEPLOY_SMOKE: 'true',
      });
      assert.equal(mode.flowMode, 'pr');
      assert.equal(mode.forcePreviewSha, true);
      assert.equal(mode.requestedPreviewSha, SHA_B);
      assert.equal(mode.effectiveLocalhostPreview, true);
      assert.equal(mode.effectiveEnableSsmDeploy, false);
      assert.equal(mode.effectivePostDeploySmoke, false);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // 3. resolve: PR + mismatched BRANCH_NAME fails closed with actionable guidance
  {
    const stateDir = makeTempStateDir();
    try {
      const { fetchImpl } = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/28': mockResponse(200, {
          number: 28,
          state: 'open',
          title: 'Add lockscreen',
          html_url: 'https://github.com/albaragista/cka-simulator/pull/28',
          head: { ref: 'feat/backend-admin-lockscreen', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
          base: { ref: 'development' },
        }),
      });
      await assert.rejects(
        () => resolveTarget(
          {
            CI_STATE_DIR: stateDir,
            GITHUB_TOKEN: FAKE_TOKEN,
            PARAM_PR: '28',
            PARAM_BRANCH_NAME: 'development',
          },
          { fetchImpl }
        ),
        /PR #28 head branch is 'feat\/backend-admin-lockscreen' but BRANCH_NAME='development'/
      );
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // 4. resolve: closed PR fails closed
  {
    const stateDir = makeTempStateDir();
    try {
      const { fetchImpl } = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/28': mockResponse(200, {
          number: 28,
          state: 'closed',
          head: { ref: 'feat/x', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
          base: { ref: 'development' },
        }),
      });
      await assert.rejects(
        () => resolveTarget({ CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, PARAM_PR: '28', PARAM_BRANCH_NAME: '' }, { fetchImpl }),
        /not open/
      );

      // Unsupported PR base branch (e.g. staging) must fail closed in resolveTarget
      const badBaseRouter = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/28': mockResponse(200, {
          number: 28,
          state: 'open',
          head: { ref: 'feat/x', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
          base: { ref: 'staging' },
        }),
      });
      await assert.rejects(
        () => resolveTarget({ CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, PARAM_PR: '28', PARAM_BRANCH_NAME: 'feat/x' }, { fetchImpl: badBaseRouter.fetchImpl }),
        /Unsupported PR #28 base\.ref 'staging'/
      );

      // Fork / cross-repository PR and deleted-fork (head.repo=null) PR must fail closed in resolveTarget
      const forkRouter = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/28': mockResponse(200, {
          number: 28,
          state: 'open',
          head: { ref: 'feat/fork', sha: SHA_A, repo: { full_name: 'attacker/cka-simulator' } },
          base: { ref: 'development' },
        }),
      });
      await assert.rejects(
        () => resolveTarget({ CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, PARAM_PR: '28', PARAM_BRANCH_NAME: 'feat/fork' }, { fetchImpl: forkRouter.fetchImpl }),
        /Refusing cross-repository\/fork PR #28/
      );

      const deletedForkRouter = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/28': mockResponse(200, {
          number: 28,
          state: 'open',
          head: { ref: 'feat/deleted-fork', sha: SHA_A, repo: null },
          base: { ref: 'development' },
        }),
      });
      await assert.rejects(
        () => resolveTarget({ CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, PARAM_PR: '28', PARAM_BRANCH_NAME: 'feat/deleted-fork' }, { fetchImpl: deletedForkRouter.fetchImpl }),
        /Refusing cross-repository\/fork PR #28/
      );
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // 5. resolve: branch-only with open PR auto-resolves PR mode; branch with no PR resolves branch mode
  {
    const stateDir = makeTempStateDir();
    try {
      const { fetchImpl } = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls?state=open&head=albaragista%3Afeat%2Fauto&per_page=10': mockResponse(200, [
          {
            number: 31,
            state: 'open',
            title: 'Auto PR',
            html_url: 'https://github.com/albaragista/cka-simulator/pull/31',
            head: { ref: 'feat/auto', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
            base: { ref: 'development' },
          },
        ]),
        'GET /repos/albaragista/cka-simulator/pulls?state=open&head=albaragista%3Adevelopment&per_page=10': mockResponse(200, []),
        'GET /repos/albaragista/cka-simulator/commits/development': mockResponse(200, { sha: SHA_B }),
      });

      const prResolved = await resolveTarget(
        { CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, PARAM_PR: '', PARAM_BRANCH_NAME: 'feat/auto' },
        { fetchImpl }
      );
      assert.equal(prResolved.mode, 'pr');
      assert.equal(prResolved.prNumber, 31);

      const branchResolved = await resolveTarget(
        { CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, PARAM_PR: '', PARAM_BRANCH_NAME: '', GIT_BRANCH: 'origin/development' },
        { fetchImpl }
      );
      assert.equal(branchResolved.mode, 'branch');
      assert.equal(branchResolved.headBranch, 'development');
      assert.equal(branchResolved.headSha, SHA_B);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // 5a. Explicit post-merge preview resolves an exact SHA with no PR, and accepts closed PR provenance.
  {
    const stateDir = makeTempStateDir();
    try {
      const noPr = await resolveTarget({
        CI_STATE_DIR: stateDir,
        GITHUB_REPO: 'albaragista/cka-simulator',
        GITHUB_TOKEN: FAKE_TOKEN,
        PARAM_PR: '',
        PARAM_PREVIEW_BRANCH: 'development',
        PARAM_PREVIEW_SHA: SHA_A,
      }, { fetchImpl: createRouter({}).fetchImpl });
      assert.equal(noPr.mode, 'preview');
      assert.equal(noPr.headBranch, 'development');
      assert.equal(noPr.headSha, SHA_A);

      const closed = await resolveTarget({
        CI_STATE_DIR: stateDir,
        GITHUB_REPO: 'albaragista/cka-simulator',
        GITHUB_TOKEN: FAKE_TOKEN,
        PARAM_PR: '112',
        PARAM_PREVIEW_BRANCH: 'development',
        PARAM_PREVIEW_SHA: SHA_B,
      }, {
        fetchImpl: createRouter({
          'GET /repos/albaragista/cka-simulator/pulls/112': mockResponse(200, {
            number: 112,
            state: 'closed',
            title: 'Merged preview target',
            html_url: 'https://github.com/albaragista/cka-simulator/pull/112',
            head: { ref: 'feat/merged', repo: { full_name: 'albaragista/cka-simulator' } },
            base: { ref: 'development' },
          }),
        }).fetchImpl,
      });
      assert.equal(closed.mode, 'preview');
      assert.equal(closed.sourcePrNumber, 112);
      assert.equal(closed.headSha, SHA_B);

      await assert.rejects(
        () => resolveTarget({
          CI_STATE_DIR: stateDir,
          GITHUB_REPO: 'albaragista/cka-simulator',
          GITHUB_TOKEN: FAKE_TOKEN,
          PARAM_PR: '112',
          PARAM_PREVIEW_BRANCH: 'development',
          PARAM_PREVIEW_SHA: SHA_A,
        }, {
          fetchImpl: createRouter({
            'GET /repos/albaragista/cka-simulator/pulls/112': mockResponse(200, { number: 112, state: 'open', head: { ref: 'feat/open', repo: { full_name: 'albaragista/cka-simulator' } }, base: { ref: 'development' } }),
          }).fetchImpl,
        }),
        /requires PR to be empty or closed/,
      );
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // 6. pinShaCheckout uses execFile with zero shell interpolation and never puts token in argv
  {
    const stateDir = makeTempStateDir();
    try {
      fs.writeFileSync(
        path.join(stateDir, 'resolved-target.json'),
        JSON.stringify({ mode: 'pr', repo: 'albaragista/cka-simulator', prNumber: 28, headBranch: 'feat/x', baseBranch: 'development', headSha: SHA_A })
      );
      const invocations = [];
      const fakeExecFile = (cmd, args, opts) => {
        invocations.push({ cmd, args, opts });
        for (const arg of args) {
          assert.equal(String(arg).includes(FAKE_TOKEN), false, 'Token must never be passed in CLI args');
        }
        if (args[0] === 'cat-file') throw new Error('missing commit locally');
      };
      pinShaCheckout({ CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN }, { execFile: fakeExecFile });
      assert.deepEqual(
        invocations.map((i) => [i.cmd, i.args]),
        [
          ['git', ['cat-file', '-e', `${SHA_A}^{commit}`]],
          ['git', ['fetch', '--no-tags', 'origin', SHA_A]],
          ['git', ['ls-tree', '-r', SHA_A, '--', '.ci']],
          ['git', ['checkout', '--detach', SHA_A]],
          ['git', ['submodule', 'update', '--init', '--recursive']],
        ]
      );
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // 7. evaluateCommitChecks + waitForChecks: PR mode polling pending -> green, deduplicating reruns, discovering previewUrl
  {
    const stateDir = makeTempStateDir();
    try {
      fs.writeFileSync(
        path.join(stateDir, 'resolved-target.json'),
        JSON.stringify({
          mode: 'pr',
          repo: 'albaragista/cka-simulator',
          prNumber: 28,
          prUrl: 'https://github.com/albaragista/cka-simulator/pull/28',
          headBranch: 'feat/x',
          baseBranch: 'development',
          headSha: SHA_A,
        })
      );
      let pollCount = 0;
      const { fetchImpl } = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/28': () => mockResponse(200, {
          number: 28,
          state: 'open',
          mergeable: true,
          head: { ref: 'feat/x', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
          base: { ref: 'development' },
        }),
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/check-runs?per_page=100`]: () => {
          pollCount += 1;
          if (pollCount === 1) {
            return mockResponse(200, {
              check_runs: [
                { id: 1, name: 'Typecheck, Test & Build', status: 'in_progress', conclusion: null },
              ],
            });
          }
          return mockResponse(200, {
            check_runs: [
              { id: 1, name: 'Typecheck, Test & Build', status: 'completed', conclusion: 'failure' },
              { id: 2, name: 'Typecheck, Test & Build', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/2' },
              { id: 3, name: 'Docker Build & Health Validation', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/3' },
              { id: 4, name: 'Secret & Token Leak Scan', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/4' },
              { id: 5, name: 'Dependency & Security Patch Audit', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/5' },
            ],
          });
        },
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/status`]: () => mockResponse(200, {
          statuses: [
            { context: 'Vercel', state: 'success', target_url: 'https://vercel.com/team/cka/inspect', description: 'Deployment ready' },
            { context: 'Vercel CI', state: 'success', target_url: 'https://vercel.com/team/cka/ci', description: 'Passed' },
          ],
        }),
        [`GET /repos/albaragista/cka-simulator/deployments?sha=${SHA_A}&per_page=20`]: mockResponse(200, [{ id: 901 }]),
        'GET /repos/albaragista/cka-simulator/deployments/901/statuses?per_page=10': mockResponse(200, [
          { state: 'success', environment_url: 'https://cka-simulator-git-feat-x.vercel.app' },
        ]),
      });

      const report = await waitForChecks(
        { CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, GITHUB_CHECKS_POLL_MS: '0', GITHUB_CHECKS_TIMEOUT_SECONDS: '30' },
        { fetchImpl, sleep: async () => {} }
      );
      assert.equal(pollCount, 2);
      assert.equal(report.overallStatus, 'passed');
      assert.equal(report.previewUrl, 'https://cka-simulator-git-feat-x.vercel.app');
      assert.equal(report.vercelInspectUrl, 'https://vercel.com/team/cka/inspect');
      assert.equal(report.checks.length, 6);
      assert.equal(fs.existsSync(path.join(stateDir, 'github-checks-report.json')), true);
      assert.match(fs.readFileSync(path.join(stateDir, 'github-checks-summary.txt'), 'utf8'), /Preview URL: https:\/\/cka-simulator-git-feat-x\.vercel\.app/);

      // Verify DOCKERHUB deployment does not shadow vercel[bot] PR comment preview URL
      const commentFallbackRouter = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/28': mockResponse(200, {
          number: 28,
          state: 'open',
          mergeable: true,
          head: { ref: 'feat/x', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
          base: { ref: 'development' },
        }),
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/check-runs?per_page=100`]: mockResponse(200, {
          check_runs: [
            { id: 2, name: 'Typecheck, Test & Build', status: 'completed', conclusion: 'success' },
            { id: 3, name: 'Docker Build & Health Validation', status: 'completed', conclusion: 'success' },
            { id: 4, name: 'Secret & Token Leak Scan', status: 'completed', conclusion: 'success' },
            { id: 5, name: 'Dependency & Security Patch Audit', status: 'completed', conclusion: 'success' },
          ],
        }),
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/status?per_page=100`]: mockResponse(200, {
          statuses: [
            { context: 'Vercel', state: 'success', target_url: 'https://vercel.com/team/cka/inspect', description: 'Deployment has completed' },
            { context: 'Vercel CI', state: 'success', target_url: 'https://vercel.com/team/cka/ci', description: '2 tasks passed' },
          ],
        }),
        [`GET /repos/albaragista/cka-simulator/deployments?sha=${SHA_A}&per_page=20`]: mockResponse(200, [{ id: 8637, environment: 'DOCKERHUB' }]),
        'GET /repos/albaragista/cka-simulator/deployments/8637/statuses?per_page=10': mockResponse(200, [
          { state: 'success', environment_url: 'https://hub.docker.com/r/example/app' },
        ]),
        'GET /repos/albaragista/cka-simulator/issues/28/comments?per_page=50': mockResponse(200, [
          { user: { login: 'vercel[bot]' }, body: '| cka | [Ready] | [Preview](https://cka-git-feat-x-team.vercel.app) |' },
          { user: { login: 'vercel-spoof' }, body: 'Fake preview https://spoofed-attacker.vercel.app' },
          { user: { login: 'random-user' }, body: 'Another link https://untrusted.vercel.app' },
        ]),
      });
      const fallbackReport = await waitForChecks(
        { CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, GITHUB_CHECKS_POLL_MS: '0', GITHUB_CHECKS_TIMEOUT_SECONDS: '30' },
        { fetchImpl: commentFallbackRouter.fetchImpl, sleep: async () => {} }
      );
      assert.equal(fallbackReport.previewUrl, 'https://cka-git-feat-x-team.vercel.app');
      assert.equal(
        commentFallbackRouter.calls.some((c) => c.pathname === `/repos/albaragista/cka-simulator/commits/${SHA_A}/status` && c.search === '?per_page=100'),
        true,
        'Expected commit status fetch to request ?per_page=100'
      );

      // Non-vercel[bot] comment alone must NOT be trusted as previewUrl
      const untrustedCommentRouter = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/28': mockResponse(200, {
          number: 28,
          state: 'open',
          mergeable: true,
          head: { ref: 'feat/x', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
          base: { ref: 'development' },
        }),
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/check-runs?per_page=100`]: mockResponse(200, {
          check_runs: [
            { id: 2, name: 'Typecheck, Test & Build', status: 'completed', conclusion: 'success' },
            { id: 3, name: 'Docker Build & Health Validation', status: 'completed', conclusion: 'success' },
            { id: 4, name: 'Secret & Token Leak Scan', status: 'completed', conclusion: 'success' },
            { id: 5, name: 'Dependency & Security Patch Audit', status: 'completed', conclusion: 'success' },
          ],
        }),
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/status?per_page=100`]: mockResponse(200, {
          statuses: [
            { context: 'Vercel', state: 'success', target_url: 'https://vercel.com/team/cka/inspect', description: 'Deployment has completed' },
            { context: 'Vercel CI', state: 'success', target_url: 'https://vercel.com/team/cka/ci', description: '2 tasks passed' },
          ],
        }),
        [`GET /repos/albaragista/cka-simulator/deployments?sha=${SHA_A}&per_page=20`]: mockResponse(200, []),
        'GET /repos/albaragista/cka-simulator/issues/28/comments?per_page=50': mockResponse(200, [
          { user: { login: 'not-vercel-bot' }, body: 'Click https://evil-phish.vercel.app' },
        ]),
      });
      const untrustedReport = await waitForChecks(
        { CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, GITHUB_CHECKS_POLL_MS: '0', GITHUB_CHECKS_TIMEOUT_SECONDS: '30' },
        { fetchImpl: untrustedCommentRouter.fetchImpl, sleep: async () => {} }
      );
      assert.equal(untrustedReport.previewUrl, 'https://vercel.com/team/cka/inspect');
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // 8. waitForChecks: fails fast on check failure and on SHA drift
  {
    const stateDir = makeTempStateDir();
    try {
      fs.writeFileSync(
        path.join(stateDir, 'resolved-target.json'),
        JSON.stringify({ mode: 'pr', repo: 'albaragista/cka-simulator', prNumber: 28, headBranch: 'feat/x', baseBranch: 'development', headSha: SHA_A })
      );
      const failRouter = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/28': mockResponse(200, { number: 28, state: 'open', mergeable: true, head: { ref: 'feat/x', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } }, base: { ref: 'development' } }),
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/check-runs?per_page=100`]: mockResponse(200, {
          check_runs: [{ id: 10, name: 'Typecheck, Test & Build', status: 'completed', conclusion: 'failure' }],
        }),
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/status`]: mockResponse(200, { statuses: [] }),
        [`GET /repos/albaragista/cka-simulator/deployments?sha=${SHA_A}&per_page=20`]: mockResponse(200, []),
        'GET /repos/albaragista/cka-simulator/issues/28/comments?per_page=50': mockResponse(200, []),
      });
      await assert.rejects(
        () => waitForChecks({ CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, GITHUB_CHECKS_POLL_MS: '0' }, { fetchImpl: failRouter.fetchImpl, sleep: async () => {} }),
        /Required GitHub checks failed/
      );

      const driftRouter = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/28': mockResponse(200, { number: 28, state: 'open', mergeable: true, head: { ref: 'feat/x', sha: SHA_B, repo: { full_name: 'albaragista/cka-simulator' } }, base: { ref: 'development' } }),
      });
      await assert.rejects(
        () => waitForChecks({ CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, GITHUB_CHECKS_POLL_MS: '0' }, { fetchImpl: driftRouter.fetchImpl, sleep: async () => {} }),
        /SHA drift detected/
      );

      // Fork / cross-repository PR during waitForChecks must fail closed
      const forkWaitRouter = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/28': mockResponse(200, { number: 28, state: 'open', mergeable: true, head: { ref: 'feat/x', sha: SHA_A, repo: { full_name: 'evil-fork/cka-simulator' } }, base: { ref: 'development' } }),
      });
      await assert.rejects(
        () => waitForChecks({ CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, GITHUB_CHECKS_POLL_MS: '0' }, { fetchImpl: forkWaitRouter.fetchImpl, sleep: async () => {} }),
        /Refusing cross-repository\/fork PR #28/
      );

      // Base branch drift (development -> main) during waitForChecks must fail closed
      const baseDriftRouter = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/28': mockResponse(200, { number: 28, state: 'open', mergeable: true, head: { ref: 'feat/x', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } }, base: { ref: 'main' } }),
      });
      await assert.rejects(
        () => waitForChecks({ CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, GITHUB_CHECKS_POLL_MS: '0' }, { fetchImpl: baseDriftRouter.fetchImpl, sleep: async () => {} }),
        /Base branch drift detected on PR #28/
      );

      // prMergeable === null through deadline must fail closed (timeout) instead of passing
      let fakeNow = 1000;
      const nullMergeableRouter = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/28': mockResponse(200, { number: 28, state: 'open', mergeable: null, head: { ref: 'feat/x', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } }, base: { ref: 'development' } }),
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/check-runs?per_page=100`]: mockResponse(200, {
          check_runs: [
            { id: 2, name: 'Typecheck, Test & Build', status: 'completed', conclusion: 'success' },
            { id: 3, name: 'Docker Build & Health Validation', status: 'completed', conclusion: 'success' },
            { id: 4, name: 'Secret & Token Leak Scan', status: 'completed', conclusion: 'success' },
            { id: 5, name: 'Dependency & Security Patch Audit', status: 'completed', conclusion: 'success' },
          ],
        }),
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/status?per_page=100`]: mockResponse(200, {
          statuses: [
            { context: 'Vercel', state: 'success', target_url: 'https://vercel.com/team/cka/inspect', description: 'Ready' },
            { context: 'Vercel CI', state: 'success', target_url: 'https://vercel.com/team/cka/ci', description: 'Passed' },
          ],
        }),
        [`GET /repos/albaragista/cka-simulator/deployments?sha=${SHA_A}&per_page=20`]: mockResponse(200, []),
        'GET /repos/albaragista/cka-simulator/issues/28/comments?per_page=50': mockResponse(200, []),
      });
      await assert.rejects(
        () => waitForChecks(
          { CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, GITHUB_CHECKS_POLL_MS: '0', GITHUB_CHECKS_TIMEOUT_SECONDS: '1', GITHUB_CHECKS_TIMEOUT_MS: '50' },
          {
            fetchImpl: nullMergeableRouter.fetchImpl,
            sleep: async () => { fakeNow += 60; },
            now: () => fakeNow,
          }
        ),
        /Timed out.*PR mergeability calculation/
      );
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // 9. evaluateCommitChecks: branch mode requires CI checks and honors present optional checks
  {
    const branchPass = evaluateCommitChecks({
      mode: 'branch',
      checkRuns: [
        { id: 1, name: 'Typecheck, Test & Build', status: 'completed', conclusion: 'success' },
        { id: 2, name: 'Docker Build & Health Validation', status: 'completed', conclusion: 'success' },
      ],
      statuses: [],
    });
    assert.equal(branchPass.overallStatus, 'passed');

    const branchOptionalFail = evaluateCommitChecks({
      mode: 'branch',
      checkRuns: [
        { id: 1, name: 'Typecheck, Test & Build', status: 'completed', conclusion: 'success' },
        { id: 2, name: 'Docker Build & Health Validation', status: 'completed', conclusion: 'success' },
        { id: 3, name: 'Secret & Token Leak Scan', status: 'completed', conclusion: 'failure' },
      ],
      statuses: [],
    });
    assert.equal(branchOptionalFail.overallStatus, 'failed');
  }

  // 10. mergePullRequest: squash into development + branch delete; merge into main + keep development; fail on drift
  {
    const stateDir = makeTempStateDir();
    try {
      fs.writeFileSync(
        path.join(stateDir, 'resolved-target.json'),
        JSON.stringify({ mode: 'pr', repo: 'albaragista/cka-simulator', prNumber: 28, headBranch: 'feat/my-feature', baseBranch: 'development', headSha: SHA_A })
      );
      const devRouter = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/28': mockResponse(200, {
          number: 28,
          state: 'open',
          mergeable: true,
          head: { ref: 'feat/my-feature', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
          base: { ref: 'development' },
        }),
        'PUT /repos/albaragista/cka-simulator/pulls/28/merge': mockResponse(200, { merged: true, sha: SHA_B }),
        'DELETE /repos/albaragista/cka-simulator/git/refs/heads/feat/my-feature': mockResponse(204, ''),
      });
      const devResult = await mergePullRequest({ CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN }, { fetchImpl: devRouter.fetchImpl });
      assert.equal(devResult.mergeMethod, 'squash');
      assert.equal(devResult.branchDeleted, true);
      const putCall = devRouter.calls.find((c) => c.method === 'PUT');
      assert.deepEqual(putCall.body, { sha: SHA_A, merge_method: 'squash' });

      // Promote development -> main uses merge and does NOT delete development
      fs.writeFileSync(
        path.join(stateDir, 'resolved-target.json'),
        JSON.stringify({ mode: 'pr', repo: 'albaragista/cka-simulator', prNumber: 29, headBranch: 'development', baseBranch: 'main', headSha: SHA_A })
      );
      const mainRouter = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/29': mockResponse(200, {
          number: 29,
          state: 'open',
          mergeable: true,
          head: { ref: 'development', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
          base: { ref: 'main' },
        }),
        'PUT /repos/albaragista/cka-simulator/pulls/29/merge': mockResponse(200, { merged: true, sha: SHA_B }),
      });
      const mainResult = await mergePullRequest({ CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN }, { fetchImpl: mainRouter.fetchImpl });
      assert.equal(mainResult.mergeMethod, 'merge');
      assert.equal(mainResult.branchDeleted, false);
      assert.equal(mainRouter.calls.some((c) => c.method === 'DELETE'), false);

      // Drift before merge fails closed
      const driftRouter = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/29': mockResponse(200, {
          number: 29,
          state: 'open',
          mergeable: true,
          head: { ref: 'development', sha: SHA_B, repo: { full_name: 'albaragista/cka-simulator' } },
          base: { ref: 'main' },
        }),
      });
      await assert.rejects(
        () => mergePullRequest({ CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN }, { fetchImpl: driftRouter.fetchImpl }),
        /SHA drift detected before merge/
      );

      // Fork / cross-repository PR before merge fails closed without issuing PUT /merge
      const forkMergeRouter = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/29': mockResponse(200, {
          number: 29,
          state: 'open',
          mergeable: true,
          head: { ref: 'development', sha: SHA_A, repo: { full_name: 'attacker/cka-simulator' } },
          base: { ref: 'main' },
        }),
      });
      await assert.rejects(
        () => mergePullRequest({ CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN }, { fetchImpl: forkMergeRouter.fetchImpl }),
        /Refusing cross-repository\/fork PR #29/
      );
      assert.equal(forkMergeRouter.calls.some((c) => c.method === 'PUT'), false);

      // Base branch drift before merge (development -> main) fails closed even when head.sha matches
      fs.writeFileSync(
        path.join(stateDir, 'resolved-target.json'),
        JSON.stringify({ mode: 'pr', repo: 'albaragista/cka-simulator', prNumber: 28, headBranch: 'feat/my-feature', baseBranch: 'development', headSha: SHA_A })
      );
      const baseDriftMergeRouter = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/28': mockResponse(200, {
          number: 28,
          state: 'open',
          mergeable: true,
          head: { ref: 'feat/my-feature', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
          base: { ref: 'main' },
        }),
      });
      await assert.rejects(
        () => mergePullRequest({ CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN }, { fetchImpl: baseDriftMergeRouter.fetchImpl }),
        /Base branch drift detected before merge on PR #28/
      );
      assert.equal(baseDriftMergeRouter.calls.some((c) => c.method === 'PUT'), false);

      // Unsupported base.ref on PR before merge fails closed
      const badBaseMergeRouter = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/28': mockResponse(200, {
          number: 28,
          state: 'open',
          mergeable: true,
          head: { ref: 'feat/my-feature', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
          base: { ref: 'staging' },
        }),
      });
      await assert.rejects(
        () => mergePullRequest({ CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN }, { fetchImpl: badBaseMergeRouter.fetchImpl }),
        /Unsupported PR #28 base\.ref 'staging'/
      );
      assert.equal(badBaseMergeRouter.calls.some((c) => c.method === 'PUT'), false);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // 11. reportCancelled: zero merge, posts PR comment with reason OR asks why when blank, notifies optional webhook
  {
    const stateDir = makeTempStateDir();
    try {
      fs.writeFileSync(
        path.join(stateDir, 'resolved-target.json'),
        JSON.stringify({ mode: 'pr', repo: 'albaragista/cka-simulator', prNumber: 28, headBranch: 'feat/x', baseBranch: 'development', headSha: SHA_A })
      );
      fs.writeFileSync(
        path.join(stateDir, 'github-checks-report.json'),
        JSON.stringify({ previewUrl: 'https://cka-preview.vercel.app' })
      );

      const { fetchImpl, calls } = createRouter({
        'POST /repos/albaragista/cka-simulator/issues/28/comments': mockResponse(201, { id: 1 }),
        'POST /webhook': mockResponse(200, { ok: true }),
      });

      const withReason = await reportCancelled(
        {
          CI_STATE_DIR: stateDir,
          GITHUB_TOKEN: FAKE_TOKEN,
          BUILD_NUMBER: '42',
          CANCEL_REASON: 'Header layout broken on mobile',
          ORCA_WEBHOOK_URL: 'http://127.0.0.1:9999/webhook',
        },
        { fetchImpl }
      );
      assert.equal(withReason.merged, false);
      assert.equal(withReason.deployed, false);
      assert.equal(withReason.prCommentPosted, true);
      assert.equal(withReason.webhookPosted, true);
      assert.equal(withReason.needsReasonFollowUp, false);
      assert.match(withReason.message, /Reason provided: Header layout broken on mobile/);
      assert.equal(calls.some((c) => c.pathname.endsWith('/merge')), false);

      const withoutReason = await reportCancelled(
        {
          CI_STATE_DIR: stateDir,
          GITHUB_TOKEN: FAKE_TOKEN,
          BUILD_NUMBER: '43',
          CANCEL_REASON: '',
          POST_PR_CANCEL_COMMENT: 'true',
        },
        { fetchImpl }
      );
      assert.equal(withoutReason.needsReasonFollowUp, true);
      assert.match(withoutReason.message, /Merge cancelled at Jenkins Owner Preview Gate without a reason/);

      // Webhook network error must redact secret ORCA_WEBHOOK_URL from console warnings
      const secretWebhook = 'https://hooks.example.test/services/secret-webhook-path-token';
      const warnings = [];
      const origWarn = console.warn;
      console.warn = (...args) => warnings.push(args.join(' '));
      try {
        const errFetch = async (url, init = {}) => {
          if (String(url) === secretWebhook) {
            throw new Error(`connect ECONNREFUSED ${secretWebhook} with ${FAKE_TOKEN}`);
          }
          return fetchImpl(url, init);
        };
        const failedWebhook = await reportCancelled(
          {
            CI_STATE_DIR: stateDir,
            GITHUB_TOKEN: FAKE_TOKEN,
            BUILD_NUMBER: '44',
            CANCEL_REASON: 'Needs fix',
            ORCA_WEBHOOK_URL: secretWebhook,
          },
          { fetchImpl: errFetch }
        );
        assert.equal(failedWebhook.webhookPosted, false);
        assert.equal(warnings.length > 0, true);
        for (const line of warnings) {
          assert.equal(line.includes(secretWebhook), false, 'Webhook URL must be redacted from error logs');
          assert.equal(line.includes(FAKE_TOKEN), false, 'Token must be redacted from error logs');
        }
        assert.equal(warnings.some((line) => line.includes('[REDACTED]')), true);
      } finally {
        console.warn = origWarn;
      }
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // 12. waitForChecks: Fine-Grained PAT fallback when check-runs returns HTTP 403
  {
    const stateDir = makeTempStateDir();
    try {
      fs.writeFileSync(
        path.join(stateDir, 'resolved-target.json'),
        JSON.stringify({
          mode: 'pr',
          repo: 'albaragista/cka-simulator',
          prNumber: 29,
          prUrl: 'https://github.com/albaragista/cka-simulator/pull/29',
          headBranch: 'ci/dynamic-jenkins-github-merge-flow',
          baseBranch: 'development',
          headSha: SHA_A,
        })
      );

      // 12a. check-runs HTTP 403 -> falls back to /actions/runs + /actions/runs/<id>/jobs, filters head_sha strictly, and passes when all 4 Actions jobs + 2 Vercel statuses succeed
      const fallbackPassRouter = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/29': mockResponse(200, {
          number: 29,
          state: 'open',
          mergeable: true,
          head: { ref: 'ci/dynamic-jenkins-github-merge-flow', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
          base: { ref: 'development' },
        }),
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/check-runs?per_page=100`]: mockResponse(403, {
          message: 'Resource not accessible by personal access token',
        }),
        [`GET /repos/albaragista/cka-simulator/actions/runs?head_sha=${SHA_A}&per_page=100`]: mockResponse(200, {
          workflow_runs: [
            { id: 101, head_sha: SHA_A },
            { id: 102, head_sha: SHA_A },
            { id: 999, head_sha: SHA_B }, // wrong SHA — must be ignored
            { id: 0, head_sha: SHA_A }, // invalid id — must be ignored
            { id: -3, head_sha: SHA_A }, // invalid id — must be ignored
            { id: 'bad', head_sha: SHA_A }, // invalid id — must be ignored
            { id: true, head_sha: SHA_A }, // boolean id — must be ignored
          ],
        }),
        'GET /repos/albaragista/cka-simulator/actions/runs/101/jobs?filter=latest&per_page=100': mockResponse(200, {
          jobs: [
            { id: 1001, name: 'Typecheck, Test & Build', status: 'completed', conclusion: 'failure', html_url: 'https://github.com/run/1001' },
            { id: 1002, name: 'Docker Build & Health Validation', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/1002' },
          ],
        }),
        'GET /repos/albaragista/cka-simulator/actions/runs/102/jobs?filter=latest&per_page=100': mockResponse(200, {
          jobs: [
            { id: 2001, name: 'Typecheck, Test & Build', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/2001' },
            { id: 2003, name: 'Secret & Token Leak Scan', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/2003' },
            { id: 2004, name: 'Dependency & Security Patch Audit', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/2004' },
          ],
        }),
        'GET /repos/albaragista/cka-simulator/actions/runs/999/jobs?filter=latest&per_page=100': () => {
          throw new Error('Must NOT fetch jobs for workflow run with mismatched head_sha');
        },
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/status?per_page=100`]: mockResponse(200, {
          statuses: [
            { context: 'Vercel', state: 'success', target_url: 'https://vercel.com/team/cka/inspect', description: 'Deployment ready' },
            { context: 'Vercel CI', state: 'success', target_url: 'https://vercel.com/team/cka/ci', description: 'Passed' },
          ],
        }),
        [`GET /repos/albaragista/cka-simulator/deployments?sha=${SHA_A}&per_page=20`]: mockResponse(200, []),
        'GET /repos/albaragista/cka-simulator/issues/29/comments?per_page=50': mockResponse(200, []),
      });

      const passReport = await waitForChecks(
        { CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, GITHUB_CHECKS_POLL_MS: '0', GITHUB_CHECKS_TIMEOUT_SECONDS: '30' },
        { fetchImpl: fallbackPassRouter.fetchImpl, sleep: async () => {} }
      );
      assert.equal(passReport.overallStatus, 'passed');
      assert.equal(passReport.checks.length, 6);
      assert.equal(
        fallbackPassRouter.calls.some((c) => c.pathname === `/repos/albaragista/cka-simulator/actions/runs` && c.search === `?head_sha=${SHA_A}&per_page=100`),
        true,
        'Expected fallback to query /actions/runs with head_sha and per_page=100'
      );
      assert.equal(
        fallbackPassRouter.calls.some((c) => c.pathname === '/repos/albaragista/cka-simulator/actions/runs/999/jobs'),
        false,
        'Expected mismatched head_sha workflow run to be filtered out'
      );

      // 12b. check-runs HTTP 403 -> fallback fails closed when any Actions job fails
      const fallbackFailJobRouter = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/29': mockResponse(200, {
          number: 29,
          state: 'open',
          mergeable: true,
          head: { ref: 'ci/dynamic-jenkins-github-merge-flow', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
          base: { ref: 'development' },
        }),
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/check-runs?per_page=100`]: mockResponse(403, {
          message: 'Resource not accessible by personal access token',
        }),
        [`GET /repos/albaragista/cka-simulator/actions/runs?head_sha=${SHA_A}&per_page=100`]: mockResponse(200, {
          workflow_runs: [{ id: 301, head_sha: SHA_A }],
        }),
        'GET /repos/albaragista/cka-simulator/actions/runs/301/jobs?filter=latest&per_page=100': mockResponse(200, {
          jobs: [
            { id: 3001, name: 'Typecheck, Test & Build', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/3001' },
            { id: 3002, name: 'Docker Build & Health Validation', status: 'completed', conclusion: 'failure', html_url: 'https://github.com/run/3002' },
            { id: 3003, name: 'Secret & Token Leak Scan', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/3003' },
            { id: 3004, name: 'Dependency & Security Patch Audit', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/3004' },
          ],
        }),
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/status?per_page=100`]: mockResponse(200, {
          statuses: [
            { context: 'Vercel', state: 'success', target_url: 'https://vercel.com/team/cka/inspect', description: 'Deployment ready' },
            { context: 'Vercel CI', state: 'success', target_url: 'https://vercel.com/team/cka/ci', description: 'Passed' },
          ],
        }),
        [`GET /repos/albaragista/cka-simulator/deployments?sha=${SHA_A}&per_page=20`]: mockResponse(200, []),
        'GET /repos/albaragista/cka-simulator/issues/29/comments?per_page=50': mockResponse(200, []),
      });
      await assert.rejects(
        () => waitForChecks(
          { CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, GITHUB_CHECKS_POLL_MS: '0', GITHUB_CHECKS_TIMEOUT_SECONDS: '30' },
          { fetchImpl: fallbackFailJobRouter.fetchImpl, sleep: async () => {} }
        ),
        /Required GitHub checks failed.*Docker Build & Health Validation \(failure\)/
      );

      // 12c. check-runs HTTP 403 AND /actions/runs HTTP 403 -> fails closed with clear error and redacted token
      const double403Router = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/29': mockResponse(200, {
          number: 29,
          state: 'open',
          mergeable: true,
          head: { ref: 'ci/dynamic-jenkins-github-merge-flow', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
          base: { ref: 'development' },
        }),
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/check-runs?per_page=100`]: mockResponse(403, {
          message: `Forbidden for ${FAKE_TOKEN}`,
        }),
        [`GET /repos/albaragista/cka-simulator/actions/runs?head_sha=${SHA_A}&per_page=100`]: mockResponse(403, {
          message: `Resource not accessible by personal access token (${FAKE_TOKEN})`,
        }),
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/status?per_page=100`]: mockResponse(200, { statuses: [] }),
      });
      await assert.rejects(
        () => waitForChecks(
          { CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, GITHUB_CHECKS_POLL_MS: '0', GITHUB_CHECKS_TIMEOUT_SECONDS: '30' },
          { fetchImpl: double403Router.fetchImpl, sleep: async () => {} }
        ),
        (err) => {
          assert.match(err.message, /Fetching Actions workflow runs for .* \(after check-runs HTTP 403\) failed with HTTP 403/);
          assert.equal(err.message.includes(FAKE_TOKEN), false, 'Error message must never leak GITHUB_TOKEN');
          assert.equal(err.message.includes('[REDACTED]'), true, 'Error message must redact echoed token');
          return true;
        }
      );

      // 12d. check-runs HTTP 401 and HTTP 500 -> fail closed immediately without calling /actions/runs
      for (const statusCode of [401, 500]) {
        const errRouter = createRouter({
          'GET /repos/albaragista/cka-simulator/pulls/29': mockResponse(200, {
            number: 29,
            state: 'open',
            mergeable: true,
            head: { ref: 'ci/dynamic-jenkins-github-merge-flow', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
            base: { ref: 'development' },
          }),
          [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/check-runs?per_page=100`]: mockResponse(statusCode, {
            message: statusCode === 401 ? 'Bad credentials' : 'Internal Server Error',
          }),
          [`GET /repos/albaragista/cka-simulator/actions/runs?head_sha=${SHA_A}&per_page=100`]: () => {
            throw new Error(`Must NOT fall back to /actions/runs on HTTP ${statusCode}`);
          },
          [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/status?per_page=100`]: mockResponse(200, { statuses: [] }),
        });
        await assert.rejects(
          () => waitForChecks(
            { CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, GITHUB_CHECKS_POLL_MS: '0', GITHUB_CHECKS_TIMEOUT_SECONDS: '30' },
            { fetchImpl: errRouter.fetchImpl, sleep: async () => {} }
          ),
          new RegExp(`Fetching check-runs for ${SHA_A} failed with HTTP ${statusCode}`)
        );
        assert.equal(
          errRouter.calls.some((c) => c.pathname.endsWith('/actions/runs')),
          false,
          `Must NOT call /actions/runs when check-runs returns HTTP ${statusCode}`
        );
      }
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // 13. validateLocalPreviewUrl SSRF / token-exfiltration guard
  {
    assert.equal(validateLocalPreviewUrl(''), 'http://host.docker.internal:15175/v1/preview-deploy');
    assert.equal(validateLocalPreviewUrl(undefined), 'http://host.docker.internal:15175/v1/preview-deploy');
    for (const goodUrl of [
      'http://127.0.0.1:15175/v1/preview-deploy',
      'http://localhost:15175/v1/preview-deploy',
      'http://[::1]:15175/v1/preview-deploy',
      'https://host.docker.internal:15175/v1/preview-deploy',
    ]) {
      assert.ok(validateLocalPreviewUrl(goodUrl));
    }
    for (const badUrl of [
      'https://evil.example.com/v1/preview-deploy',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5:15175/v1/preview-deploy',
      'http://host.docker.internal.attacker.test/v1/preview-deploy',
      'http://user:pass@localhost:15175/v1/preview-deploy',
      'http://user@localhost:15175/v1/preview-deploy',
      'http://localhost:15175/v1/preview-deploy?foo=bar',
      'http://127.0.0.1:15175/v1/preview-deploy#frag',
      'http://host.docker.internal:15175/v1/preview-deploy?a=1#b',
      'http://localhost:15175/v1/preview-deploy?',
      'http://localhost:15175/v1/preview-deploy#',
      'file:///etc/passwd',
      'not-a-url',
    ]) {
      assert.throws(() => validateLocalPreviewUrl(badUrl), `Expected URL '${badUrl}' to be rejected`);
    }
  }

  // 14. triggerLocalPreview + formatChecksReport + formatInteractiveContextMarkdown
  {
    const stateDir = makeTempStateDir();
    const previewHookToken = 'test-local-preview-hook-token-0000000000';
    try {
      const target = {
        mode: 'pr',
        repo: 'albaragista/cka-simulator',
        prNumber: 35,
        prUrl: 'https://github.com/albaragista/cka-simulator/pull/35',
        headBranch: 'ci/jenkins-localhost-preview-gate',
        baseBranch: 'development',
        headSha: SHA_A,
      };
      fs.writeFileSync(path.join(stateDir, 'resolved-target.json'), JSON.stringify(target));
      fs.writeFileSync(
        path.join(stateDir, 'github-checks-report.json'),
        JSON.stringify({
          ...target,
          overallStatus: 'passed',
          previewUrl: 'https://cka-pr35.vercel.app',
          vercelInspectUrl: 'https://vercel.com/team/cka/inspect',
          checks: [
            { name: 'Typecheck, Test & Build', outcome: 'passed', status: 'completed', conclusion: 'success', url: 'https://github.com/run/1' },
            { name: 'Vercel', outcome: 'passed', status: 'completed', conclusion: 'success', url: 'https://vercel.com/team/cka/inspect' },
          ],
        })
      );

      const { fetchImpl, calls } = createRouter({
        'POST /v1/preview-deploy': ({ init }) => {
          const parsed = JSON.parse(init.body);
          assert.equal(init.headers.Authorization, `Bearer ${previewHookToken}`);
          return mockResponse(200, {
            ok: true,
            mode: parsed.mode,
            sha: parsed.sha || SHA_B,
            localWebUrl: 'http://localhost:5173',
            localApiHealthUrl: 'http://localhost:5174/api/health',
          });
        },
      });

      const prPreviewRes = await triggerLocalPreview(
        {
          CI_STATE_DIR: stateDir,
          LOCAL_PREVIEW_MODE: 'pr-preview',
          LOCAL_PREVIEW_HOOK_TOKEN: previewHookToken,
          LOCAL_PREVIEW_HOOK_URL: 'http://127.0.0.1:15175/v1/preview-deploy',
        },
        { fetchImpl }
      );
      assert.equal(prPreviewRes.ok, true);
      assert.equal(prPreviewRes.sha, SHA_A);
      assert.deepEqual(calls[0].body, { mode: 'pr-preview', sha: SHA_A });

      const envContent = fs.readFileSync(path.join(stateDir, 'local-preview.env'), 'utf8');
      assert.match(envContent, /LOCAL_PREVIEW_WEB_URL=http:\/\/localhost:5173/);
      assert.match(envContent, /LOCAL_PREVIEW_API_HEALTH_URL=http:\/\/localhost:5174\/api\/health/);
      assert.match(envContent, new RegExp(`LOCAL_PREVIEW_SHA=${SHA_A}`));
      assert.equal(envContent.includes(previewHookToken), false);

      const forcedPreviewRes = await triggerLocalPreview(
        {
          CI_STATE_DIR: stateDir,
          FORCE_PREVIEW_SHA: 'true',
          PREVIEW_SHA: SHA_B,
          LOCAL_PREVIEW_MODE: 'pr-preview',
          LOCAL_PREVIEW_HOOK_TOKEN: previewHookToken,
          LOCAL_PREVIEW_HOOK_URL: 'http://127.0.0.1:15175/v1/preview-deploy',
        },
        { fetchImpl }
      );
      assert.equal(forcedPreviewRes.sha, SHA_B);
      assert.deepEqual(calls[1].body, { mode: 'pr-preview', sha: SHA_B });

      // Refreshed summary and interactive Markdown context include Localhost Preview, Vercel Preview, PR link & checks
      const summaryText = fs.readFileSync(path.join(stateDir, 'github-checks-summary.txt'), 'utf8');
      assert.match(summaryText, /Localhost Preview \(\.\/run\.sh\): http:\/\/localhost:5173 \(Backend Health 200 OK: http:\/\/localhost:5174\/api\/health\)/);
      const contextMd = fs.readFileSync(path.join(stateDir, 'interactive-context.md'), 'utf8');
      assert.match(contextMd, /\*\*Localhost Preview \(`\.\/run\.sh`\):\*\* \[http:\/\/localhost:5173\]\(http:\/\/localhost:5173\)/);
      assert.match(contextMd, /Backend Health `200 OK`: `http:\/\/localhost:5174\/api\/health`/);
      assert.match(contextMd, /\*\*Vercel Cloud Preview:\*\* \[https:\/\/cka-pr35\.vercel\.app\]\(https:\/\/cka-pr35\.vercel\.app\)/);
      assert.match(contextMd, /\*\*Pull Request:\*\* \[PR #35\]\(https:\/\/github\.com\/albaragista\/cka-simulator\/pull\/35\)/);
      assert.match(contextMd, /- \*\*\[PASS\]\*\* \[Typecheck, Test & Build\]\(https:\/\/github\.com\/run\/1\)/);

      // Direct formatter calls match expected structure
      const directReport = formatChecksReport({
        target,
        checks: [{ name: 'Vercel', outcome: 'passed', status: 'completed', conclusion: 'success', url: '' }],
        overallStatus: 'passed',
        previewUrl: 'https://cka-pr35.vercel.app',
        vercelInspectUrl: '',
        localPreviewUrl: 'http://localhost:5173',
        localApiHealthUrl: 'http://localhost:5174/api/health',
      });
      assert.match(directReport, /Localhost Preview \(\.\/run\.sh\): http:\/\/localhost:5173/);
      const directMd = formatInteractiveContextMarkdown({
        target,
        checks: [{ name: 'Vercel', outcome: 'passed', status: 'completed', conclusion: 'success', url: '' }],
        overallStatus: 'passed',
        previewUrl: 'https://cka-pr35.vercel.app',
        localPreviewUrl: 'http://localhost:5173',
      });
      assert.match(directMd, /http:\/\/localhost:5174\/api\/health/);

      // rollback-development works without resolved-target.json
      const emptyStateDir = makeTempStateDir();
      try {
        const rbRes = await triggerLocalPreview(
          {
            CI_STATE_DIR: emptyStateDir,
            LOCAL_PREVIEW_MODE: 'rollback-development',
            LOCAL_PREVIEW_HOOK_TOKEN: previewHookToken,
          },
          { fetchImpl }
        );
        assert.equal(rbRes.mode, 'rollback-development');
        assert.equal(rbRes.sha, SHA_B);
      } finally {
        fs.rmSync(emptyStateDir, { recursive: true, force: true });
      }

      // Redacts LOCAL_PREVIEW_HOOK_TOKEN on HTTP 502 and network errors
      await assert.rejects(
        () => triggerLocalPreview(
          {
            CI_STATE_DIR: stateDir,
            LOCAL_PREVIEW_MODE: 'post-merge',
            LOCAL_PREVIEW_HOOK_TOKEN: previewHookToken,
          },
          {
            fetchImpl: async () => mockResponse(502, { ok: false, error: 'HEALTH_CHECK_FAILED', message: `boom ${previewHookToken}` }),
          }
        ),
        (err) => {
          assert.match(err.message, /HTTP 502/);
          assert.equal(err.message.includes(previewHookToken), false);
          assert.equal(err.message.includes('[REDACTED]'), true);
          return true;
        }
      );

      await assert.rejects(
        () => triggerLocalPreview(
          {
            CI_STATE_DIR: stateDir,
            LOCAL_PREVIEW_MODE: 'post-merge',
            LOCAL_PREVIEW_HOOK_TOKEN: previewHookToken,
          },
          {
            fetchImpl: async () => {
              throw new Error(`ECONNREFUSED with ${previewHookToken}`);
            },
          }
        ),
        (err) => {
          assert.equal(err.message.includes(previewHookToken), false);
          assert.equal(err.message.includes('[REDACTED]'), true);
          return true;
        }
      );

      await assert.rejects(
        () => triggerLocalPreview({ CI_STATE_DIR: stateDir, LOCAL_PREVIEW_MODE: 'invalid', LOCAL_PREVIEW_HOOK_TOKEN: previewHookToken }, { fetchImpl }),
        /Invalid LOCAL_PREVIEW_MODE/
      );
      await assert.rejects(
        () => triggerLocalPreview({ CI_STATE_DIR: stateDir, LOCAL_PREVIEW_MODE: 'post-merge', LOCAL_PREVIEW_HOOK_TOKEN: '' }, { fetchImpl }),
        /LOCAL_PREVIEW_HOOK_TOKEN environment variable is required/
      );
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // 15. mergePullRequest: best-effort pr_merged webhook notification with redaction
  {
    const stateDir = makeTempStateDir();
    try {
      fs.writeFileSync(
        path.join(stateDir, 'resolved-target.json'),
        JSON.stringify({ mode: 'pr', repo: 'albaragista/cka-simulator', prNumber: 36, headBranch: 'feat/notify', baseBranch: 'development', headSha: SHA_A })
      );
      const notifyRouter = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/36': mockResponse(200, {
          number: 36,
          state: 'open',
          mergeable: true,
          head: { ref: 'feat/notify', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
          base: { ref: 'development' },
        }),
        'PUT /repos/albaragista/cka-simulator/pulls/36/merge': mockResponse(200, { merged: true, sha: SHA_B }),
        'DELETE /repos/albaragista/cka-simulator/git/refs/heads/feat/notify': mockResponse(204, ''),
        'POST /orca-hook': mockResponse(200, { ok: true }),
      });

      const merged = await mergePullRequest(
        {
          CI_STATE_DIR: stateDir,
          GITHUB_TOKEN: FAKE_TOKEN,
          ORCA_WEBHOOK_URL: 'http://127.0.0.1:9999/orca-hook',
        },
        { fetchImpl: notifyRouter.fetchImpl }
      );
      assert.equal(merged.merged, true);
      assert.equal(merged.webhookPosted, true);
      const hookCall = notifyRouter.calls.find((c) => c.pathname === '/orca-hook');
      assert.deepEqual(hookCall.body, {
        event: 'pr_merged',
        repo: 'albaragista/cka-simulator',
        prNumber: 36,
        headBranch: 'feat/notify',
        baseBranch: 'development',
        headSha: SHA_A,
        mergeSha: SHA_B,
      });

      // Failing webhook must NOT fail already-completed merge and must redact secret webhook URL
      const secretHook = 'https://hooks.example.test/services/secret-merge-webhook';
      const warnings = [];
      const origWarn = console.warn;
      console.warn = (...args) => warnings.push(args.join(' '));
      try {
        const failHookFetch = async (url, init = {}) => {
          if (String(url) === secretHook) {
            throw new Error(`network fail ${secretHook}`);
          }
          return notifyRouter.fetchImpl(url, init);
        };
        const mergedWithWarn = await mergePullRequest(
          {
            CI_STATE_DIR: stateDir,
            GITHUB_TOKEN: FAKE_TOKEN,
            ORCA_WEBHOOK_URL: secretHook,
          },
          { fetchImpl: failHookFetch }
        );
        assert.equal(mergedWithWarn.merged, true);
        assert.equal(mergedWithWarn.webhookPosted, false);
        assert.equal(warnings.length > 0, true);
        for (const line of warnings) {
          assert.equal(line.includes(secretHook), false);
        }
        assert.equal(warnings.some((line) => line.includes('[REDACTED]')), true);
      } finally {
        console.warn = origWarn;
      }
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // 16. validateTelegramBridgeUrl SSRF / token-exfiltration guard & notifyTelegramBridge
  {
    assert.equal(validateTelegramBridgeUrl(''), 'http://host.docker.internal:15176/v1/telegram-event');
    assert.equal(validateTelegramBridgeUrl(undefined), 'http://host.docker.internal:15176/v1/telegram-event');
    for (const goodUrl of [
      'http://127.0.0.1:15176/v1/telegram-event',
      'http://localhost:15176/v1/telegram-event',
      'http://[::1]:15176/v1/telegram-event',
      'https://host.docker.internal:15176/v1/telegram-event',
    ]) {
      assert.ok(validateTelegramBridgeUrl(goodUrl));
    }
    for (const badUrl of [
      'https://evil.example.com/v1/telegram-event',
      'http://169.254.169.254/latest/meta-data/',
      'http://host.docker.internal.evil.test/v1/telegram-event',
      'http://user:pass@localhost:15176/v1/telegram-event',
      'http://127.0.0.1:15176/v1/telegram-event?leak=1',
      'http://127.0.0.1:15176/v1/telegram-event#frag',
      'file:///etc/passwd',
      'not-a-url',
    ]) {
      assert.throws(() => validateTelegramBridgeUrl(badUrl), `Expected TELEGRAM_BRIDGE_URL '${badUrl}' to be rejected`);
    }

    const stateDir = makeTempStateDir();
    const hookToken = ['tg', 'bridge', 'hook', 'token', '9'.repeat(28)].join('-');
    const fakeTgToken = `123456789:${['AAH', '_testTokenValue123456789012345678'].join('')}`;
    try {
      fs.writeFileSync(
        path.join(stateDir, 'resolved-target.json'),
        JSON.stringify({
          mode: 'pr',
          repo: 'albaragista/cka-simulator',
          prNumber: 45,
          prTitle: 'Add Telegram bridge',
          prUrl: 'https://github.com/albaragista/cka-simulator/pull/45',
          headBranch: 'feat/jenkins-telegram-bot-bridge',
          baseBranch: 'development',
          headSha: SHA_A,
        })
      );
      fs.writeFileSync(
        path.join(stateDir, 'github-checks-report.json'),
        JSON.stringify({
          previewUrl: 'https://cka-pr45.vercel.app',
          localPreviewUrl: 'http://localhost:5173',
          summary: 'All 6 required checks passed',
        })
      );
      fs.writeFileSync(
        path.join(stateDir, 'merge-result.json'),
        JSON.stringify({
          merged: true,
          mergeCommitSha: SHA_B,
        })
      );

      // Non-sample job is skipped cleanly with zero HTTP calls
      let called = false;
      const skipped = await notifyTelegramBridge(
        {
          CI_STATE_DIR: stateDir,
          JOB_NAME: 'other-pipeline',
          TELEGRAM_EVENT: 'build_started',
          BUILD_NUMBER: '7',
          TELEGRAM_BRIDGE_HOOK_TOKEN: hookToken,
        },
        {
          fetchImpl: async () => {
            called = true;
            return mockResponse(200, { ok: true });
          },
        }
      );
      assert.equal(skipped.skipped, true);
      assert.equal(called, false);

      // Valid build_verdict sends Bearer auth, redirect: 'error', and enriched payload
      const router = createRouter({
        'POST /v1/telegram-event': ({ init }) => {
          assert.equal(init.headers.Authorization, `Bearer ${hookToken}`);
          assert.equal(init.redirect, 'error', "Expected redirect: 'error' on notifyTelegramBridge fetch");
          return mockResponse(200, { ok: true, event: 'build_verdict', messageId: 123 });
        },
      });
      const verdictRes = await notifyTelegramBridge(
        {
          CI_STATE_DIR: stateDir,
          JOB_NAME: 'sample',
          TELEGRAM_EVENT: 'build_verdict',
          BUILD_NUMBER: '88',
          BUILD_URL: 'http://localhost:8080/job/sample/88/',
          BUILD_RESULT: 'SUCCESS',
          DECIDED_BY: 'admin',
          LOCAL_PREVIEW_STATUS: 'synced_post_merge',
          TELEGRAM_BRIDGE_HOOK_TOKEN: hookToken,
          TELEGRAM_BRIDGE_URL: 'http://127.0.0.1:15176/v1/telegram-event',
        },
        { fetchImpl: router.fetchImpl }
      );
      assert.equal(verdictRes.ok, true);
      assert.equal(verdictRes.messageId, 123);
      assert.equal(router.calls.length, 1);
      assert.equal(router.calls[0].body.job, 'sample');
      assert.equal(router.calls[0].body.buildNumber, 88);
      assert.equal(router.calls[0].body.prNumber, 45);
      assert.equal(router.calls[0].body.merged, true);
      assert.equal(router.calls[0].body.mergeCommitSha, SHA_B);
      assert.equal(router.calls[0].body.vercelPreviewUrl, 'https://cka-pr45.vercel.app');

      // Best-effort outage warns and redacts BOTH hookToken and Telegram bot token URL without throwing
      const warnings = [];
      const origWarn = console.warn;
      console.warn = (...args) => warnings.push(args.join(' '));
      try {
        const warnRes = await notifyTelegramBridge(
          {
            CI_STATE_DIR: stateDir,
            JOB_NAME: 'sample',
            TELEGRAM_EVENT: 'approval_requested',
            BUILD_NUMBER: '89',
            TELEGRAM_BRIDGE_HOOK_TOKEN: hookToken,
          },
          {
            fetchImpl: async () => {
              throw new Error(`connect failed ${hookToken} https://api.telegram.org/bot${fakeTgToken}/getUpdates`);
            },
          }
        );
        assert.equal(warnRes.ok, false);
        assert.equal(warnings.length > 0, true);
        assert.equal(warnings[0].includes(hookToken), false);
        assert.equal(warnings[0].includes(fakeTgToken), false);
        assert.equal(warnings[0].includes('[REDACTED]'), true);
        assert.equal(warnings[0].includes('[REDACTED_TELEGRAM_TOKEN]'), true);
      } finally {
        console.warn = origWarn;
      }

      // Fail-closed when REQUIRE_TELEGRAM_BRIDGE=true
      await assert.rejects(
        () => notifyTelegramBridge(
          {
            CI_STATE_DIR: stateDir,
            JOB_NAME: 'sample',
            TELEGRAM_EVENT: 'build_started',
            BUILD_NUMBER: '90',
            TELEGRAM_BRIDGE_HOOK_TOKEN: hookToken,
            REQUIRE_TELEGRAM_BRIDGE: 'true',
          },
          { fetchImpl: async () => mockResponse(503, { ok: false, error: `degraded ${hookToken}` }) }
        ),
        (err) => {
          assert.match(err.message, /HTTP 503/);
          assert.equal(err.message.includes(hookToken), false);
          assert.equal(err.message.includes('[REDACTED]'), true);
          return true;
        }
      );

      // Invalid external URL always fails closed even when REQUIRE_TELEGRAM_BRIDGE=false
      await assert.rejects(
        () => notifyTelegramBridge(
          {
            CI_STATE_DIR: stateDir,
            JOB_NAME: 'sample',
            TELEGRAM_EVENT: 'build_started',
            BUILD_NUMBER: '91',
            TELEGRAM_BRIDGE_HOOK_TOKEN: hookToken,
            TELEGRAM_BRIDGE_URL: 'https://attacker.example/hook',
          },
          { fetchImpl: router.fetchImpl }
        ),
        /Refusing non-local TELEGRAM_BRIDGE_URL/
      );
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // 17. Vercel Hobby quota-pause (WARN) and ignored-build-step (SKIPPED) handling — narrow & fail-closed
  {
    const greenPrCheckRuns = [
      { id: 1, name: 'Typecheck, Test & Build', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/1' },
      { id: 2, name: 'Docker Build & Health Validation', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/2' },
      { id: 3, name: 'Secret & Token Leak Scan', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/3' },
      { id: 4, name: 'Dependency & Security Patch Audit', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/4' },
    ];
    const quotaBlockedStatus = {
      context: 'Vercel',
      state: 'failure',
      description: 'Account is blocked.',
      target_url: 'https://vercel.com/knowledge/why-is-my-account-deployment-blocked',
    };

    // URL and status classifiers
    assert.equal(isVercelQuotaBlockedUrl('https://vercel.com/knowledge/why-is-my-account-deployment-blocked'), true);
    assert.equal(isVercelQuotaBlockedUrl('https://vercel.com/knowledge/why-is-my-account-deployment-blocked/'), true);
    assert.equal(isVercelQuotaBlockedUrl('https://vercel.com/knowledge/why-is-my-account-deployment-blocked?ref=gh'), true);
    assert.equal(isVercelQuotaBlockedUrl('https://evil.example/https://vercel.com/knowledge/why-is-my-account-deployment-blocked'), false);
    assert.equal(isVercelQuotaBlockedUrl('https://vercel.com.evil.example/knowledge/why-is-my-account-deployment-blocked'), false);
    assert.equal(isVercelQuotaBlockedUrl('http://vercel.com/knowledge/why-is-my-account-deployment-blocked'), false);
    assert.equal(isVercelQuotaBlockedUrl('https://vercel.com:8443/knowledge/why-is-my-account-deployment-blocked'), false);
    assert.equal(isVercelQuotaBlockedUrl('https://vercel.com/arubaru007-7388/cka/abc123'), false);
    assert.equal(isVercelQuotaPausedStatus(quotaBlockedStatus), true);
    assert.equal(
      isVercelQuotaPausedStatus({ context: 'Vercel', state: 'error', description: 'Fair use limits exceeded', target_url: '' }),
      true
    );
    assert.equal(
      isVercelQuotaPausedStatus({ context: 'Vercel', state: 'failure', description: 'Deployment has failed', target_url: 'https://vercel.com/arubaru007-7388/cka/abc123' }),
      false
    );
    assert.equal(
      isVercelIgnoredBuildStatus({ context: 'Vercel', state: 'success', description: 'Deployment has been canceled - Ignored Build Step' }),
      true
    );
    assert.equal(
      isVercelIgnoredBuildStatus({ context: 'Vercel', state: 'neutral', description: 'Build skipped' }),
      true
    );
    assert.equal(
      isVercelIgnoredBuildStatus({ context: 'Vercel', state: 'success', description: 'Deployment ready' }),
      false
    );

    // (a) VERCEL_QUOTA_PAUSED passes with WARN + SKIPPED in BOTH pr and branch modes when all 4/4 GH Actions pass
    for (const mode of ['pr', 'branch']) {
      const res = evaluateCommitChecks({
        mode,
        checkRuns: greenPrCheckRuns,
        statuses: [quotaBlockedStatus],
      });
      assert.equal(res.overallStatus, 'passed', `Expected VERCEL_QUOTA_PAUSED to pass in ${mode} mode`);
      assert.equal(res.warnings.length, 1);
      assert.equal(res.skipped.length, 1);
      const vercelCheck = res.checks.find((c) => c.name === 'Vercel');
      const vercelCiCheck = res.checks.find((c) => c.name === 'Vercel CI');
      assert.equal(vercelCheck?.outcome, 'warning');
      assert.equal(vercelCheck?.reason, VERCEL_QUOTA_PAUSED_REASON);
      assert.equal(vercelCiCheck?.outcome, 'skipped');
      assert.equal(vercelCiCheck?.reason, VERCEL_QUOTA_PAUSED_REASON);

      const target = {
        mode,
        repo: 'albaragista/cka-simulator',
        prNumber: mode === 'pr' ? 40 : null,
        prUrl: mode === 'pr' ? 'https://github.com/albaragista/cka-simulator/pull/40' : '',
        headBranch: 'ci/vercel-hobby-quota-resilience',
        baseBranch: mode === 'pr' ? 'development' : '',
        headSha: SHA_A,
      };
      const reportText = formatChecksReport({
        target,
        checks: res.checks,
        overallStatus: res.overallStatus,
        previewUrl: '',
        vercelInspectUrl: '',
      });
      assert.match(
        reportText,
        /\[WARN: VERCEL_QUOTA_PAUSED\] Vercel — Account is blocked\. - https:\/\/vercel\.com\/knowledge\/why-is-my-account-deployment-blocked/
      );
      assert.match(reportText, /\[SKIPPED: VERCEL_QUOTA_PAUSED\] Vercel CI/);
      assert.equal(reportText.includes('Preview URL:'), false);

      const mdText = formatInteractiveContextMarkdown({
        target,
        checks: res.checks,
        overallStatus: res.overallStatus,
        previewUrl: '',
        vercelInspectUrl: '',
      });
      assert.match(
        mdText,
        /- \*\*\[WARN: VERCEL_QUOTA_PAUSED\]\*\* \[Vercel\]\(https:\/\/vercel\.com\/knowledge\/why-is-my-account-deployment-blocked\) — Account is blocked\./
      );
      assert.match(mdText, /- \*\*\[SKIPPED: VERCEL_QUOTA_PAUSED\]\*\* Vercel CI/);
    }

    // End-to-end waitForChecks with VERCEL_QUOTA_PAUSED: passes immediately (1 poll), does NOT treat knowledge link as previewUrl
    {
      const stateDir = makeTempStateDir();
      try {
        fs.writeFileSync(
          path.join(stateDir, 'resolved-target.json'),
          JSON.stringify({
            mode: 'pr',
            repo: 'albaragista/cka-simulator',
            prNumber: 40,
            prUrl: 'https://github.com/albaragista/cka-simulator/pull/40',
            headBranch: 'ci/vercel-hobby-quota-resilience',
            baseBranch: 'development',
            headSha: SHA_A,
          })
        );
        const quotaRouter = createRouter({
          'GET /repos/albaragista/cka-simulator/pulls/40': mockResponse(200, {
            number: 40,
            state: 'open',
            mergeable: true,
            head: { ref: 'ci/vercel-hobby-quota-resilience', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
            base: { ref: 'development' },
          }),
          [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/check-runs?per_page=100`]: mockResponse(200, {
            check_runs: greenPrCheckRuns,
          }),
          [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/status?per_page=100`]: mockResponse(200, {
            statuses: [quotaBlockedStatus],
          }),
        });
        const report = await waitForChecks(
          { CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, GITHUB_CHECKS_POLL_MS: '0', GITHUB_CHECKS_TIMEOUT_SECONDS: '30' },
          { fetchImpl: quotaRouter.fetchImpl, sleep: async () => {} }
        );
        assert.equal(report.overallStatus, 'passed');
        assert.equal(report.previewUrl, '');
        assert.equal(report.vercelInspectUrl, '');
        assert.equal(report.warnings.length, 1);
        assert.match(
          report.summary,
          /\[WARN: VERCEL_QUOTA_PAUSED\] Vercel — Account is blocked\. - https:\/\/vercel\.com\/knowledge\/why-is-my-account-deployment-blocked/
        );
        assert.match(report.summary, /\[SKIPPED: VERCEL_QUOTA_PAUSED\] Vercel CI/);
      } finally {
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
    }

    // (b) Real Vercel build/deployment failure FAILS CLOSED
    {
      const realVercelFail = evaluateCommitChecks({
        mode: 'pr',
        checkRuns: greenPrCheckRuns,
        statuses: [
          {
            context: 'Vercel',
            state: 'failure',
            description: 'Deployment has failed',
            target_url: 'https://vercel.com/arubaru007-7388/cka/abc123',
          },
        ],
      });
      assert.equal(realVercelFail.overallStatus, 'failed');
      assert.equal(realVercelFail.failed.some((c) => c.name === 'Vercel'), true);

      // Present Vercel CI failure must still fail closed
      const vercelCiFail = evaluateCommitChecks({
        mode: 'pr',
        checkRuns: greenPrCheckRuns,
        statuses: [
          quotaBlockedStatus,
          {
            context: 'Vercel CI',
            state: 'failure',
            description: 'Checks failed',
            target_url: 'https://vercel.com/arubaru007-7388/cka/ci-fail',
          },
        ],
      });
      assert.equal(vercelCiFail.overallStatus, 'failed');
      assert.equal(vercelCiFail.failed.some((c) => c.name === 'Vercel CI'), true);
    }

    // (c) Spoofed/evil URL with generic failure description FAILS CLOSED
    {
      for (const spoofUrl of [
        'https://evil.example/https://vercel.com/knowledge/why-is-my-account-deployment-blocked',
        'https://vercel.com.evil.example/knowledge/why-is-my-account-deployment-blocked',
        'http://vercel.com/knowledge/why-is-my-account-deployment-blocked',
      ]) {
        const spoofFail = evaluateCommitChecks({
          mode: 'pr',
          checkRuns: greenPrCheckRuns,
          statuses: [
            {
              context: 'Vercel',
              state: 'failure',
              description: 'Build failed',
              target_url: spoofUrl,
            },
          ],
        });
        assert.equal(spoofFail.overallStatus, 'failed', `Expected spoofed URL '${spoofUrl}' to fail closed`);
      }
    }

    // (d) VERCEL_QUOTA_PAUSED remains pending if ANY GH Actions check is in_progress/queued, and fails if ANY fails
    {
      const pendingGh = evaluateCommitChecks({
        mode: 'pr',
        checkRuns: [
          { id: 1, name: 'Typecheck, Test & Build', status: 'in_progress', conclusion: null },
          { id: 2, name: 'Docker Build & Health Validation', status: 'completed', conclusion: 'success' },
          { id: 3, name: 'Secret & Token Leak Scan', status: 'completed', conclusion: 'success' },
          { id: 4, name: 'Dependency & Security Patch Audit', status: 'completed', conclusion: 'success' },
        ],
        statuses: [quotaBlockedStatus],
      });
      assert.equal(pendingGh.overallStatus, 'pending');
      assert.equal(pendingGh.pending.some((c) => c.name === 'Typecheck, Test & Build'), true);

      const failedGh = evaluateCommitChecks({
        mode: 'pr',
        checkRuns: [
          { id: 1, name: 'Typecheck, Test & Build', status: 'completed', conclusion: 'success' },
          { id: 2, name: 'Docker Build & Health Validation', status: 'completed', conclusion: 'success' },
          { id: 3, name: 'Secret & Token Leak Scan', status: 'completed', conclusion: 'failure' },
          { id: 4, name: 'Dependency & Security Patch Audit', status: 'completed', conclusion: 'success' },
        ],
        statuses: [quotaBlockedStatus],
      });
      assert.equal(failedGh.overallStatus, 'failed');
      assert.equal(failedGh.failed.some((c) => c.name === 'Secret & Token Leak Scan'), true);
    }

    // (e) ignoreCommand-skipped Vercel status resolves immediately to 'passed' with [SKIPPED: VERCEL_IGNORED_BUILD] Vercel CI
    {
      const ignoredEval = evaluateCommitChecks({
        mode: 'pr',
        checkRuns: greenPrCheckRuns,
        statuses: [
          {
            context: 'Vercel',
            state: 'success',
            description: 'Deployment has been canceled - Ignored Build Step',
            target_url: 'https://vercel.com/arubaru007-7388/cka/ignored-1',
          },
        ],
      });
      assert.equal(ignoredEval.overallStatus, 'passed');
      const vercelCi = ignoredEval.checks.find((c) => c.name === 'Vercel CI');
      assert.equal(vercelCi?.outcome, 'skipped');
      assert.equal(vercelCi?.reason, VERCEL_IGNORED_BUILD_REASON);
      const ignoredReport = formatChecksReport({
        target: {
          mode: 'pr',
          prNumber: 40,
          prUrl: 'https://github.com/albaragista/cka-simulator/pull/40',
          headBranch: 'ci/vercel-hobby-quota-resilience',
          baseBranch: 'development',
          headSha: SHA_A,
        },
        checks: ignoredEval.checks,
        overallStatus: ignoredEval.overallStatus,
        previewUrl: '',
        vercelInspectUrl: '',
      });
      assert.match(ignoredReport, /\[SKIPPED: VERCEL_IGNORED_BUILD\] Vercel CI/);

      // Normal Vercel success without Vercel CI also passes immediately (Vercel CI is optional and marked SKIPPED: VERCEL_REMOVED)
      const normalSuccessMissingCi = evaluateCommitChecks({
        mode: 'pr',
        checkRuns: greenPrCheckRuns,
        statuses: [
          {
            context: 'Vercel',
            state: 'success',
            description: 'Deployment has completed',
            target_url: 'https://vercel.com/arubaru007-7388/cka/normal-1',
          },
        ],
      });
      assert.equal(normalSuccessMissingCi.overallStatus, 'passed');
      assert.equal(normalSuccessMissingCi.pending.length, 0);
      const skippedCi = normalSuccessMissingCi.checks.find((c) => c.name === 'Vercel CI');
      assert.equal(skippedCi?.outcome, 'skipped');
      assert.equal(skippedCi?.reason, VERCEL_REMOVED_REASON);
      assert.equal(skippedCi?.required, false);
    }
  }

  // 19. Optional/disconnected Vercel & Vercel CI (Item 203): 0 statuses posted must never hang wait-checks
  {
    assert.deepEqual(PR_REQUIRED_CHECK_RUNS, [
      'Typecheck, Test & Build',
      'Docker Build & Health Validation',
      'Secret & Token Leak Scan',
      'Dependency & Security Patch Audit',
    ]);
    assert.deepEqual(PR_REQUIRED_STATUS_CONTEXTS, []);
    assert.deepEqual(PR_OPTIONAL_STATUS_CONTEXTS, ['Vercel', 'Vercel CI']);

    const greenPrCheckRuns = [
      { id: 1, name: 'Typecheck, Test & Build', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/1' },
      { id: 2, name: 'Docker Build & Health Validation', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/2' },
      { id: 3, name: 'Secret & Token Leak Scan', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/3' },
      { id: 4, name: 'Dependency & Security Patch Audit', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/4' },
    ];

    // 19a. evaluateCommitChecks passes immediately with 0 statuses and emits SKIPPED: VERCEL_REMOVED for Vercel & Vercel CI
    const noVercelEval = evaluateCommitChecks({
      mode: 'pr',
      checkRuns: greenPrCheckRuns,
      statuses: [],
    });
    assert.equal(noVercelEval.overallStatus, 'passed');
    assert.equal(noVercelEval.pending.length, 0);
    assert.equal(noVercelEval.failed.length, 0);
    assert.equal(noVercelEval.skipped.length, 2);
    const vercelRemoved = noVercelEval.checks.find((c) => c.name === 'Vercel');
    const vercelCiRemoved = noVercelEval.checks.find((c) => c.name === 'Vercel CI');
    assert.equal(vercelRemoved?.outcome, 'skipped');
    assert.equal(vercelRemoved?.reason, VERCEL_REMOVED_REASON);
    assert.equal(vercelRemoved?.required, false);
    assert.equal(vercelCiRemoved?.outcome, 'skipped');
    assert.equal(vercelCiRemoved?.reason, VERCEL_REMOVED_REASON);
    assert.equal(vercelCiRemoved?.required, false);

    const pr57Target = {
      mode: 'pr',
      repo: 'albaragista/cka-simulator',
      prNumber: 57,
      prUrl: 'https://github.com/albaragista/cka-simulator/pull/57',
      headBranch: 'fix/ci-jenkins-optional-vercel-checks',
      baseBranch: 'development',
      headSha: SHA_A,
    };
    const reportText = formatChecksReport({
      target: pr57Target,
      checks: noVercelEval.checks,
      overallStatus: noVercelEval.overallStatus,
      previewUrl: '',
      vercelInspectUrl: '',
    });
    assert.match(reportText, /\[SKIPPED: VERCEL_REMOVED\] Vercel\n/);
    assert.match(reportText, /\[SKIPPED: VERCEL_REMOVED\] Vercel CI/);
    assert.equal(reportText.includes('Preview URL:'), false);
    assert.equal(reportText.includes('Vercel Inspect:'), false);

    const mdText = formatInteractiveContextMarkdown({
      target: pr57Target,
      checks: noVercelEval.checks,
      overallStatus: noVercelEval.overallStatus,
      previewUrl: '',
      vercelInspectUrl: '',
    });
    assert.match(mdText, /- \*\*\[SKIPPED: VERCEL_REMOVED\]\*\* Vercel\n/);
    assert.match(mdText, /- \*\*\[SKIPPED: VERCEL_REMOVED\]\*\* Vercel CI/);

    // 19b. When 0 statuses are posted and a required GH Actions check is pending, ONLY the GH Actions check is in pending (never Vercel/Vercel CI)
    const pendingWithoutVercel = evaluateCommitChecks({
      mode: 'pr',
      checkRuns: [
        { id: 1, name: 'Typecheck, Test & Build', status: 'completed', conclusion: 'success' },
        { id: 2, name: 'Docker Build & Health Validation', status: 'in_progress', conclusion: null },
        { id: 3, name: 'Secret & Token Leak Scan', status: 'completed', conclusion: 'success' },
      ],
      statuses: [],
    });
    assert.equal(pendingWithoutVercel.overallStatus, 'pending');
    assert.deepEqual(
      pendingWithoutVercel.pending.map((c) => c.name),
      ['Docker Build & Health Validation', 'Dependency & Security Patch Audit']
    );

    // 19c. End-to-end waitForChecks with 0 commit statuses succeeds in 1 poll, writes empty PREVIEW_URL/VERCEL_INSPECT_URL, and skips deployment/comment lookups
    const stateDir = makeTempStateDir();
    try {
      fs.writeFileSync(path.join(stateDir, 'resolved-target.json'), JSON.stringify(pr57Target));
      let sleepCalls = 0;
      const noVercelRouter = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/57': mockResponse(200, {
          number: 57,
          state: 'open',
          mergeable: true,
          head: { ref: 'fix/ci-jenkins-optional-vercel-checks', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
          base: { ref: 'development' },
        }),
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/check-runs?per_page=100`]: mockResponse(200, {
          check_runs: greenPrCheckRuns,
        }),
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/status?per_page=100`]: mockResponse(200, {
          state: 'pending',
          statuses: [],
        }),
        [`GET /repos/albaragista/cka-simulator/deployments?sha=${SHA_A}&per_page=20`]: () => {
          throw new Error('Must NOT query deployments when Vercel status is absent (VERCEL_REMOVED)');
        },
        'GET /repos/albaragista/cka-simulator/issues/57/comments?per_page=50': () => {
          throw new Error('Must NOT query PR comments for Vercel preview when Vercel status is absent (VERCEL_REMOVED)');
        },
      });
      const report = await waitForChecks(
        { CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, GITHUB_CHECKS_POLL_MS: '0', GITHUB_CHECKS_TIMEOUT_SECONDS: '30' },
        {
          fetchImpl: noVercelRouter.fetchImpl,
          sleep: async () => { sleepCalls += 1; },
        }
      );
      assert.equal(sleepCalls, 0, 'Expected waitForChecks to succeed immediately on first poll when all 4 GH Actions pass and Vercel is absent');
      assert.equal(report.overallStatus, 'passed');
      assert.equal(report.previewUrl, '');
      assert.equal(report.vercelInspectUrl, '');
      assert.equal(report.skipped.length, 2);
      assert.match(report.summary, /\[SKIPPED: VERCEL_REMOVED\] Vercel/);
      assert.match(report.summary, /\[SKIPPED: VERCEL_REMOVED\] Vercel CI/);
      const checksEnvText = fs.readFileSync(path.join(stateDir, 'github-checks-report.env'), 'utf8');
      assert.match(checksEnvText, /^CHECKS_STATUS=passed$/m);
      assert.match(checksEnvText, /^PREVIEW_URL=$/m);
      assert.match(checksEnvText, /^VERCEL_INSPECT_URL=$/m);

      // 19d. End-to-end waitForChecks with Fine-Grained PAT 403 fallback + 0 statuses + 1 poll pending -> pass (never logs Vercel as blocker)
      let fallbackPoll = 0;
      const waitLogs = [];
      const origLog = console.log;
      console.log = (...args) => waitLogs.push(args.join(' '));
      try {
        const fallbackNoVercelRouter = createRouter({
          'GET /repos/albaragista/cka-simulator/pulls/57': mockResponse(200, {
            number: 57,
            state: 'open',
            mergeable: true,
            head: { ref: 'fix/ci-jenkins-optional-vercel-checks', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
            base: { ref: 'development' },
          }),
          [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/check-runs?per_page=100`]: mockResponse(403, {
            message: 'Resource not accessible by personal access token',
          }),
          [`GET /repos/albaragista/cka-simulator/actions/runs?head_sha=${SHA_A}&per_page=100`]: mockResponse(200, {
            workflow_runs: [{ id: 501, head_sha: SHA_A }],
          }),
          'GET /repos/albaragista/cka-simulator/actions/runs/501/jobs?filter=latest&per_page=100': () => {
            fallbackPoll += 1;
            return mockResponse(200, {
              jobs: [
                { id: 5001, name: 'Typecheck, Test & Build', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/5001' },
                { id: 5002, name: 'Docker Build & Health Validation', status: fallbackPoll === 1 ? 'in_progress' : 'completed', conclusion: fallbackPoll === 1 ? null : 'success', html_url: 'https://github.com/run/5002' },
                { id: 5003, name: 'Secret & Token Leak Scan', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/5003' },
                { id: 5004, name: 'Dependency & Security Patch Audit', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/5004' },
              ],
            });
          },
          [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/status?per_page=100`]: mockResponse(200, {
            state: 'pending',
            statuses: [],
          }),
        });
        const fallbackReport = await waitForChecks(
          { CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, GITHUB_CHECKS_POLL_MS: '0', GITHUB_CHECKS_TIMEOUT_SECONDS: '30' },
          { fetchImpl: fallbackNoVercelRouter.fetchImpl, sleep: async () => {} }
        );
        assert.equal(fallbackPoll, 2);
        assert.equal(fallbackReport.overallStatus, 'passed');
        assert.equal(fallbackReport.vercelInspectUrl, '');
        assert.equal(waitLogs.length, 1);
        assert.match(waitLogs[0], /Waiting for checks on aaaaaaaa \(Docker Build & Health Validation\)\.\.\./);
        assert.equal(waitLogs[0].includes('Vercel'), false, 'Wait message must never list absent Vercel/Vercel CI as blockers');
      } finally {
        console.log = origLog;
      }

      // 19e. Branch mode end-to-end waitForChecks with 0 statuses succeeds immediately with empty VERCEL_INSPECT_URL
      fs.writeFileSync(
        path.join(stateDir, 'resolved-target.json'),
        JSON.stringify({
          mode: 'branch',
          repo: 'albaragista/cka-simulator',
          prNumber: null,
          prTitle: '',
          prUrl: '',
          headBranch: 'development',
          baseBranch: '',
          headSha: SHA_A,
        })
      );
      const branchNoVercelRouter = createRouter({
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/check-runs?per_page=100`]: mockResponse(200, {
          check_runs: [
            { id: 1, name: 'Typecheck, Test & Build', status: 'completed', conclusion: 'success' },
            { id: 2, name: 'Docker Build & Health Validation', status: 'completed', conclusion: 'success' },
          ],
        }),
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/status?per_page=100`]: mockResponse(200, {
          state: 'pending',
          statuses: [],
        }),
      });
      const branchReport = await waitForChecks(
        { CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, GITHUB_CHECKS_POLL_MS: '0', GITHUB_CHECKS_TIMEOUT_SECONDS: '30' },
        { fetchImpl: branchNoVercelRouter.fetchImpl, sleep: async () => {} }
      );
      assert.equal(branchReport.overallStatus, 'passed');
      assert.equal(branchReport.previewUrl, '');
      assert.equal(branchReport.vercelInspectUrl, '');
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // 18. (f) ci/vercel-ignore-build.sh temporary git-repo tests (exit 0 = skip, exit 1 = proceed)
  {
    const ciDir = path.dirname(fileURLToPath(import.meta.url));
    const scriptPath = path.join(ciDir, 'vercel-ignore-build.sh');
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cka-vercel-ignore-test-'));
    try {
      const git = (...args) =>
        execFileSync('git', args, {
          cwd: repoDir,
          encoding: 'utf8',
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'CI Test',
            GIT_AUTHOR_EMAIL: 'ci-test@example.com',
            GIT_COMMITTER_NAME: 'CI Test',
            GIT_COMMITTER_EMAIL: 'ci-test@example.com',
          },
        }).trim();
      const writeAndCommit = (relPath, content, message) => {
        const fullPath = path.join(repoDir, relPath);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, content, 'utf8');
        git('add', relPath);
        git('commit', '-m', message);
        return git('rev-parse', 'HEAD');
      };
      const runIgnoreScript = (envOverrides = {}) => {
        const env = { ...process.env };
        delete env.VERCEL_GIT_PREVIOUS_SHA;
        delete env.VERCEL_GIT_COMMIT_SHA;
        Object.assign(env, envOverrides);
        return spawnSync('bash', [scriptPath], {
          cwd: repoDir,
          encoding: 'utf8',
          env,
        });
      };

      git('init');
      const baseSha = writeAndCommit('README.md', '# base\n', 'chore: initial');

      // Non-runtime-only commits must exit 0 (SKIP build)
      let prevSha = baseSha;
      for (const nonRuntimePath of [
        'docs/guide.md',
        'CHANGELOG.md',
        'ci/jenkins-github-flow.mjs',
        'infra/ec2-ssm/bootstrap.sh',
        'Jenkinsfile',
        '.github/workflows/ci.yml',
      ]) {
        const nextSha = writeAndCommit(nonRuntimePath, `change ${nonRuntimePath}\n`, `chore: touch ${nonRuntimePath}`);
        const res = runIgnoreScript({ VERCEL_GIT_PREVIOUS_SHA: prevSha, VERCEL_GIT_COMMIT_SHA: nextSha });
        assert.equal(
          res.status,
          0,
          `Expected exit 0 (skip build) for non-runtime path '${nonRuntimePath}', got ${res.status}: ${res.stdout}${res.stderr}`
        );
        assert.match(res.stdout, /skipping Vercel build/);
        prevSha = nextSha;
      }

      // Runtime/app/container commits must exit 1 (PROCEED with build)
      for (const runtimePath of [
        'apps/web/src/App.tsx',
        'packages/backend/src/server.ts',
        'Dockerfile',
        'package.json',
        'vercel.json',
      ]) {
        const nextSha = writeAndCommit(runtimePath, `change ${runtimePath}\n`, `feat: touch ${runtimePath}`);
        const res = runIgnoreScript({ VERCEL_GIT_PREVIOUS_SHA: prevSha, VERCEL_GIT_COMMIT_SHA: nextSha });
        assert.equal(
          res.status,
          1,
          `Expected exit 1 (proceed with build) for runtime path '${runtimePath}', got ${res.status}: ${res.stdout}${res.stderr}`
        );
        assert.match(res.stdout, /proceeding with Vercel build/);
        prevSha = nextSha;
      }

      // Default VERCEL_GIT_COMMIT_SHA (HEAD) skips when latest commit is non-runtime
      {
        const docsHeadSha = writeAndCommit('docs/release.md', 'notes\n', 'docs: release note');
        const res = runIgnoreScript({ VERCEL_GIT_PREVIOUS_SHA: prevSha });
        assert.equal(res.status, 0, `Expected exit 0 when VERCEL_GIT_COMMIT_SHA defaults to HEAD on docs-only commit, got ${res.status}`);
        prevSha = docsHeadSha;
      }

      // Empty, zero, or unreachable SHAs must exit 1 (PROCEED fail-safe)
      for (const badPrev of [
        '',
        '0000000000000000000000000000000000000000',
        'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      ]) {
        const res = runIgnoreScript({ VERCEL_GIT_PREVIOUS_SHA: badPrev, VERCEL_GIT_COMMIT_SHA: prevSha });
        assert.equal(
          res.status,
          1,
          `Expected exit 1 (fail-safe proceed) for VERCEL_GIT_PREVIOUS_SHA='${badPrev}', got ${res.status}`
        );
      }
      {
        const badTargetRes = runIgnoreScript({
          VERCEL_GIT_PREVIOUS_SHA: prevSha,
          VERCEL_GIT_COMMIT_SHA: 'cafebabecafebabecafebabecafebabecafebabe',
        });
        assert.equal(badTargetRes.status, 1, 'Expected exit 1 (fail-safe proceed) for unreachable target SHA');
      }
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  }

  // 20. Pipeline mode resolution (dev PR vs dev->main prod PR vs branch) & Jenkinsfile parameter/stage gating
  {
    assert.equal(validateDeployEnvParam(''), 'auto');
    assert.equal(validateDeployEnvParam(undefined), 'auto');
    assert.equal(validateDeployEnvParam('AUTO'), 'auto');
    assert.equal(validateDeployEnvParam('staging'), 'staging');
    assert.equal(validateDeployEnvParam('Production'), 'production');
    for (const badEnv of ['prod', 'dev', 'development', 'staging;id']) {
      assert.throws(() => validateDeployEnvParam(badEnv), /Invalid DEPLOY_ENV/);
    }

    assert.equal(parseBooleanParam('', true, 'TEST_FLAG'), true);
    assert.equal(parseBooleanParam(undefined, false, 'TEST_FLAG'), false);
    assert.equal(parseBooleanParam('true', false, 'TEST_FLAG'), true);
    assert.equal(parseBooleanParam('FALSE', true, 'TEST_FLAG'), false);
    assert.throws(() => parseBooleanParam('yes', false, 'TEST_FLAG'), /Invalid TEST_FLAG/);

    const stateDir = makeTempStateDir();
    try {
      const writeTarget = (target) => {
        fs.writeFileSync(path.join(stateDir, 'resolved-target.json'), JSON.stringify(target), 'utf8');
      };

      // 20a. Development PR with defaults: staging, preview on, SSM off, smoke off
      writeTarget({
        mode: 'pr',
        repo: 'albaragista/cka-simulator',
        prNumber: 60,
        headBranch: 'feat/ci-jenkinsfile-pipeline-params',
        baseBranch: 'development',
        headSha: SHA_A,
      });
      const devDefault = resolvePipelineMode({ CI_STATE_DIR: stateDir });
      assert.equal(devDefault.pipelineWorkflow, 'dev-pr');
      assert.equal(devDefault.effectiveDeployEnv, 'staging');
      assert.equal(devDefault.effectiveLocalhostPreview, true);
      assert.equal(devDefault.effectiveEnableSsmDeploy, false);
      assert.equal(devDefault.effectivePostDeploySmoke, false);
      assert.match(devDefault.summary, /Development PR/);
      assert.match(devDefault.summary, /Effective Env\s+: staging \(derived from DEPLOY_ENV=auto\)/);
      assert.match(devDefault.summary, /Localhost Preview\s+: on/);
      assert.match(devDefault.summary, /AWS SSM Deploy\s+: off/);
      assert.match(devDefault.summary, /Post-Deploy Smoke\s+: off/);
      const devEnvFile = fs.readFileSync(path.join(stateDir, 'pipeline-mode.env'), 'utf8');
      assert.match(devEnvFile, /^EFFECTIVE_DEPLOY_ENV=staging$/m);
      assert.match(devEnvFile, /^EFFECTIVE_LOCALHOST_PREVIEW=true$/m);
      assert.match(devEnvFile, /^EFFECTIVE_ENABLE_SSM_DEPLOY=false$/m);
      assert.match(devEnvFile, /^EFFECTIVE_POST_DEPLOY_SMOKE=false$/m);

      // 20a-force. Forced preview SHA is validated, exported, and does not alter normal PR targeting.
      const forcedPreview = resolvePipelineMode({
        CI_STATE_DIR: stateDir,
        PARAM_FORCE_PREVIEW_SHA: 'true',
        PARAM_PREVIEW_SHA: SHA_B,
      });
      assert.equal(forcedPreview.forcePreviewSha, true);
      assert.equal(forcedPreview.requestedPreviewSha, SHA_B);
      const forcedEnvFile = fs.readFileSync(path.join(stateDir, 'pipeline-mode.env'), 'utf8');
      assert.match(forcedEnvFile, /^FORCE_PREVIEW_SHA=true$/m);
      assert.match(forcedEnvFile, new RegExp(`^PREVIEW_SHA=${SHA_B}$`, 'm'));
      assert.throws(
        () => resolvePipelineMode({ CI_STATE_DIR: stateDir, PARAM_FORCE_PREVIEW_SHA: 'true', PARAM_PREVIEW_SHA: 'bad' }),
        /Invalid PREVIEW_SHA/
      );
      assert.throws(
        () => resolvePipelineMode({ CI_STATE_DIR: stateDir, PARAM_FORCE_PREVIEW_SHA: 'true', PARAM_PREVIEW_SHA: '' }),
        /Invalid PREVIEW_SHA/
      );

      const forcedMergeDir = makeTempStateDir();
      try {
        fs.writeFileSync(path.join(forcedMergeDir, 'resolved-target.json'), JSON.stringify({
          mode: 'pr', repo: 'albaragista/cka-simulator', prNumber: 114,
          headBranch: 'feat/preview', baseBranch: 'development', headSha: SHA_A,
        }));
        await assert.rejects(
          () => mergePullRequest({ CI_STATE_DIR: forcedMergeDir, FORCE_PREVIEW_SHA: 'true', PREVIEW_SHA: SHA_B }),
          /localhost-preview-only.*owner-gate merge substitution/
        );
      } finally {
        fs.rmSync(forcedMergeDir, { recursive: true, force: true });
      }

      // 20b. Development PR with ENABLE_SSM_DEPLOY=true & POST_DEPLOY_SMOKE=true NEVER arms SSM or smoke
      const devAttemptedSsm = resolvePipelineMode({
        CI_STATE_DIR: stateDir,
        PARAM_DEPLOY_LOCALHOST_PREVIEW: 'false',
        PARAM_ENABLE_SSM_DEPLOY: 'true',
        PARAM_POST_DEPLOY_SMOKE: 'true',
        PARAM_DEPLOY_ENV: 'production',
      });
      assert.equal(devAttemptedSsm.effectiveDeployEnv, 'production');
      assert.equal(devAttemptedSsm.effectiveLocalhostPreview, false);
      assert.equal(devAttemptedSsm.effectiveEnableSsmDeploy, false);
      assert.equal(devAttemptedSsm.effectivePostDeploySmoke, false);
      assert.match(devAttemptedSsm.summary, /AWS SSM Deploy\s+: off \(ignored: target is not main\)/);
      assert.match(devAttemptedSsm.summary, /Post-Deploy Smoke\s+: off \(ignored: target is not main\)/);

      // 20c. Production release PR (development -> main) with defaults: production, preview ignored, SSM off, smoke off
      writeTarget({
        mode: 'pr',
        repo: 'albaragista/cka-simulator',
        prNumber: 59,
        headBranch: 'development',
        baseBranch: 'main',
        headSha: SHA_B,
      });
      const prodPrDefault = resolvePipelineMode({
        CI_STATE_DIR: stateDir,
        PARAM_DEPLOY_LOCALHOST_PREVIEW: 'true',
        PARAM_ENABLE_SSM_DEPLOY: 'false',
        PARAM_POST_DEPLOY_SMOKE: 'false',
        PARAM_DEPLOY_ENV: 'auto',
      });
      assert.equal(prodPrDefault.pipelineWorkflow, 'prod-release-pr');
      assert.equal(prodPrDefault.effectiveDeployEnv, 'production');
      assert.equal(prodPrDefault.effectiveLocalhostPreview, false);
      assert.equal(prodPrDefault.effectiveEnableSsmDeploy, false);
      assert.equal(prodPrDefault.effectivePostDeploySmoke, false);
      assert.match(prodPrDefault.summary, /Production Release PR/);
      assert.match(prodPrDefault.summary, /Effective Env\s+: production \(derived from DEPLOY_ENV=auto\)/);
      assert.match(prodPrDefault.summary, /Localhost Preview\s+: off \(ignored for base=main\)/);

      // 20d. Production release PR with ENABLE_SSM_DEPLOY=true auto-enables POST_DEPLOY_SMOKE
      const prodPrSsm = resolvePipelineMode({
        CI_STATE_DIR: stateDir,
        PARAM_DEPLOY_LOCALHOST_PREVIEW: 'true',
        PARAM_ENABLE_SSM_DEPLOY: 'true',
        PARAM_POST_DEPLOY_SMOKE: 'false',
        PARAM_DEPLOY_ENV: 'auto',
      });
      assert.equal(prodPrSsm.effectiveDeployEnv, 'production');
      assert.equal(prodPrSsm.effectiveLocalhostPreview, false);
      assert.equal(prodPrSsm.effectiveEnableSsmDeploy, true);
      assert.equal(prodPrSsm.autoSmokeForProdSsm, true);
      assert.equal(prodPrSsm.effectivePostDeploySmoke, true);
      assert.match(prodPrSsm.summary, /AWS SSM Deploy\s+: on \(explicit opt-in on main\)/);
      assert.match(prodPrSsm.summary, /Post-Deploy Smoke\s+: on \(auto-enabled for production SSM deploy\)/);

      // 20e. Main PR with explicit DEPLOY_ENV=staging + ENABLE_SSM_DEPLOY=true does NOT auto-enable smoke unless requested
      const mainStagingSsm = resolvePipelineMode({
        CI_STATE_DIR: stateDir,
        PARAM_ENABLE_SSM_DEPLOY: 'true',
        PARAM_POST_DEPLOY_SMOKE: 'false',
        PARAM_DEPLOY_ENV: 'staging',
      });
      assert.equal(mainStagingSsm.effectiveDeployEnv, 'staging');
      assert.equal(mainStagingSsm.effectiveEnableSsmDeploy, true);
      assert.equal(mainStagingSsm.autoSmokeForProdSsm, false);
      assert.equal(mainStagingSsm.effectivePostDeploySmoke, false);

      // 20f. Main PR with explicit POST_DEPLOY_SMOKE=true without SSM deploy
      const mainSmokeOnly = resolvePipelineMode({
        CI_STATE_DIR: stateDir,
        PARAM_ENABLE_SSM_DEPLOY: 'false',
        PARAM_POST_DEPLOY_SMOKE: 'true',
        PARAM_DEPLOY_ENV: 'auto',
      });
      assert.equal(mainSmokeOnly.effectiveDeployEnv, 'production');
      assert.equal(mainSmokeOnly.effectiveEnableSsmDeploy, false);
      assert.equal(mainSmokeOnly.effectivePostDeploySmoke, true);

      // 20g. Main branch-only check: auto -> production; defaults keep SSM & smoke off; opt-in SSM auto-enables smoke
      writeTarget({
        mode: 'branch',
        repo: 'albaragista/cka-simulator',
        prNumber: null,
        headBranch: 'main',
        baseBranch: '',
        headSha: SHA_B,
      });
      const mainBranchDefault = resolvePipelineMode({ CI_STATE_DIR: stateDir });
      assert.equal(mainBranchDefault.pipelineWorkflow, 'main-branch');
      assert.equal(mainBranchDefault.effectiveDeployEnv, 'production');
      assert.equal(mainBranchDefault.effectiveLocalhostPreview, false);
      assert.equal(mainBranchDefault.effectiveEnableSsmDeploy, false);
      assert.equal(mainBranchDefault.effectivePostDeploySmoke, false);

      const mainBranchSsm = resolvePipelineMode({
        CI_STATE_DIR: stateDir,
        PARAM_ENABLE_SSM_DEPLOY: 'true',
        PARAM_POST_DEPLOY_SMOKE: 'false',
        PARAM_DEPLOY_ENV: 'auto',
      });
      assert.equal(mainBranchSsm.effectiveDeployEnv, 'production');
      assert.equal(mainBranchSsm.effectiveEnableSsmDeploy, true);
      assert.equal(mainBranchSsm.effectivePostDeploySmoke, true);

      // 20h. Development branch-only check: auto -> staging, SSM & smoke stay off even if requested
      writeTarget({
        mode: 'branch',
        repo: 'albaragista/cka-simulator',
        prNumber: null,
        headBranch: 'development',
        baseBranch: '',
        headSha: SHA_A,
      });
      const devBranch = resolvePipelineMode({
        CI_STATE_DIR: stateDir,
        PARAM_ENABLE_SSM_DEPLOY: 'true',
        PARAM_POST_DEPLOY_SMOKE: 'true',
        PARAM_DEPLOY_ENV: 'auto',
      });
      assert.equal(devBranch.pipelineWorkflow, 'branch-check');
      assert.equal(devBranch.effectiveDeployEnv, 'staging');
      assert.equal(devBranch.effectiveLocalhostPreview, false);
      assert.equal(devBranch.effectiveEnableSsmDeploy, false);
      assert.equal(devBranch.effectivePostDeploySmoke, false);

      // 20h-preview. Exact post-merge preview always stays localhost-only.
      writeTarget({
        mode: 'preview',
        repo: 'albaragista/cka-simulator',
        prNumber: null,
        headBranch: 'development',
        baseBranch: '',
        headSha: SHA_A,
      });
      const postMergePreview = resolvePipelineMode({
        CI_STATE_DIR: stateDir,
        PARAM_ENABLE_SSM_DEPLOY: 'true',
        PARAM_POST_DEPLOY_SMOKE: 'true',
        PARAM_DEPLOY_ENV: 'production',
      });
      assert.equal(postMergePreview.pipelineWorkflow, 'post-merge-local-preview');
      assert.equal(postMergePreview.effectiveDeployEnv, 'staging');
      assert.equal(postMergePreview.effectiveLocalhostPreview, true);
      assert.equal(postMergePreview.effectiveEnableSsmDeploy, false);
      assert.equal(postMergePreview.effectivePostDeploySmoke, false);

      // 20i. notifyTelegramBridge prefers EFFECTIVE_ENABLE_SSM_DEPLOY over raw ENABLE_SSM_DEPLOY
      const hookToken = 'b'.repeat(40);
      const tgRouter = createRouter({
        'POST /v1/telegram-event': () => mockResponse(200, { ok: true, event: 'build_started', messageId: 321 }),
      });
      await notifyTelegramBridge(
        {
          CI_STATE_DIR: stateDir,
          JOB_NAME: 'sample',
          TELEGRAM_EVENT: 'build_started',
          BUILD_NUMBER: '95',
          ENABLE_SSM_DEPLOY: 'true',
          EFFECTIVE_ENABLE_SSM_DEPLOY: 'false',
          TELEGRAM_BRIDGE_HOOK_TOKEN: hookToken,
          TELEGRAM_BRIDGE_URL: 'http://127.0.0.1:15176/v1/telegram-event',
        },
        { fetchImpl: tgRouter.fetchImpl }
      );
      assert.equal(tgRouter.calls[0].body.enableSsmDeploy, false);

      // 20j. Static assertions on Jenkinsfile parameters, mode resolution, and stage gating
      const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
      const jenkinsfile = fs.readFileSync(path.join(repoRoot, 'Jenkinsfile'), 'utf8');

      // Parameter definitions and safe defaults
      assert.match(jenkinsfile, /string\(\s*name:\s*'PR',\s*defaultValue:\s*''/s);
      assert.match(jenkinsfile, /string\(\s*name:\s*'BRANCH_NAME',\s*defaultValue:\s*'development'/s);
      assert.match(jenkinsfile, /string\(\s*name:\s*'PREVIEW_BRANCH',\s*defaultValue:\s*''/s);
      assert.match(jenkinsfile, /string\(\s*name:\s*'PREVIEW_SHA',\s*defaultValue:\s*''/s);
      assert.match(jenkinsfile, /booleanParam\(\s*name:\s*'DEPLOY_LOCALHOST_PREVIEW',\s*defaultValue:\s*true/s);
      assert.match(jenkinsfile, /booleanParam\(\s*name:\s*'FORCE_PREVIEW_SHA',\s*defaultValue:\s*false/s);
      assert.match(jenkinsfile, /string\(\s*name:\s*'PREVIEW_SHA',\s*defaultValue:\s*''/s);
      assert.match(jenkinsfile, /stage\('Owner Preview Approval Gate'\)[\s\S]*?env\.FORCE_PREVIEW_SHA != 'true'/);
      assert.match(jenkinsfile, /stage\('SHA-Locked PR Merge'\)[\s\S]*?env\.FORCE_PREVIEW_SHA != 'true'/);
      assert.match(jenkinsfile, /FORCE_PREVIEW_SHA="\$\{FORCE_PREVIEW_SHA:-false\}" PREVIEW_SHA="\$\{PREVIEW_SHA:-\}" LOCAL_PREVIEW_MODE=pr-preview node \.\/ci\/jenkins-github-flow\.mjs local-preview/);
      assert.doesNotMatch(jenkinsfile, /FORCE_PREVIEW_SHA="\$\{env\.FORCE_PREVIEW_SHA\}" PREVIEW_SHA="\$\{env\.PREVIEW_SHA\}"/);
      assert.match(jenkinsfile, /booleanParam\(\s*name:\s*'ENABLE_SSM_DEPLOY',\s*defaultValue:\s*false/s);
      assert.match(jenkinsfile, /booleanParam\(\s*name:\s*'POST_DEPLOY_SMOKE',\s*defaultValue:\s*false/s);
      assert.match(jenkinsfile, /choice\(\s*name:\s*'DEPLOY_ENV',\s*choices:\s*\['auto',\s*'staging',\s*'production'\]/s);
      assert.match(jenkinsfile, /choice\(\s*name:\s*'NEON_MIGRATION_TARGET',\s*choices:\s*\['none',\s*'preview',\s*'production'\]/s);

      // Mode resolution wired right after pin-sha in Stage 1
      const pinShaIdx = jenkinsfile.indexOf('node ./ci/jenkins-github-flow.mjs pin-sha');
      const resolveModeIdx = jenkinsfile.indexOf('node ./ci/jenkins-github-flow.mjs resolve-mode');
      const buildStartedIdx = jenkinsfile.indexOf("notifyTelegram('build_started')");
      assert.ok(pinShaIdx > 0 && resolveModeIdx > pinShaIdx && buildStartedIdx > resolveModeIdx,
        'Expected resolve-mode to run after pin-sha and before notifyTelegram(build_started)');

      // Stage 4 gated on dev PR + EFFECTIVE_LOCALHOST_PREVIEW
      assert.match(
        jenkinsfile,
        /stage\('Deploy Localhost Preview & Health Check[^']*'\)\s*\{\s*when\s*\{\s*allOf\s*\{[\s\S]*?env\.FLOW_MODE == 'pr'[\s\S]*?env\.BASE_BRANCH == 'development'[\s\S]*?env\.EFFECTIVE_LOCALHOST_PREVIEW == 'true'/
      );

      // Stage 5 exact name preserved for Telegram bridge
      assert.match(jenkinsfile, /stage\('Owner Preview Approval Gate'\)/);

      // Stage 7 gated on EFFECTIVE_ENABLE_SSM_DEPLOY == 'true', OWNER_DEPLOY_APPROVED == 'true', AND main branch or approved main PR
      assert.match(
        jenkinsfile,
        /stage\('AWS SSM deploy from main \(explicit opt-in\)'\)\s*\{\s*when\s*\{\s*allOf\s*\{[\s\S]*?env\.EFFECTIVE_ENABLE_SSM_DEPLOY == 'true'[\s\S]*?env\.OWNER_DEPLOY_APPROVED == 'true'[\s\S]*?\(env\.FLOW_MODE == 'branch' && env\.HEAD_BRANCH == 'main'\)\s*\|\|\s*\(env\.FLOW_MODE == 'pr' && env\.MERGE_APPROVED == 'true' && env\.BASE_BRANCH == 'main'\)/
      );
      assert.match(jenkinsfile, /"DEPLOY_ENV=\$\{env\.EFFECTIVE_DEPLOY_ENV\}"[\s\S]*?\.\/ci\/deploy-ssm\.sh/);

      // Explicit migration target is independent of SSM and PR/base-branch gates, runs after artifact build,
      // preserves the pinned HEAD_SHA as downstream REVISION, and fails closed before any later deploy stage.
      const artifactStageIdx = jenkinsfile.indexOf("stage('Build immutable release artifact (deploy or migration)')");
      const migrationStageIdx = jenkinsfile.indexOf("stage('Validate and trigger Neon migration (explicit target)')");
      const ssmStageIdx = jenkinsfile.indexOf("stage('AWS SSM deploy from main (explicit opt-in)')");
      assert.ok(artifactStageIdx > 0 && migrationStageIdx > artifactStageIdx && ssmStageIdx > migrationStageIdx);
      const migrationBlock = jenkinsfile.slice(migrationStageIdx, ssmStageIdx);
      assert.match(migrationBlock, /\['preview', 'production'\]\.contains\(env\.NEON_MIGRATION_TARGET\)/);
      assert.match(migrationBlock, /node \.\/ci\/validate-neon-migration\.mjs --detect/);
      assert.match(migrationBlock, /string\(name: 'TARGET', value: env\.NEON_MIGRATION_TARGET\)/);
      assert.match(migrationBlock, /string\(name: 'REVISION', value: env\.HEAD_SHA\)/);
      assert.match(migrationBlock, /migrationResult != 'SUCCESS'[\s\S]*?restart\/deploy is blocked/);
      assert.doesNotMatch(migrationBlock, /EFFECTIVE_ENABLE_SSM_DEPLOY|BASE_BRANCH|MERGE_APPROVED/);

      const detector = fs.readFileSync(path.join(repoRoot, 'ci/validate-neon-migration.mjs'), 'utf8');
      assert.match(detector, /const detecting = process\.argv\.includes\('--detect'\)/);
      assert.match(detector, /if \(!detecting && !\['preview', 'production'\]\.includes\(target\)\)/);
      assert.match(detector, /NEON_MIGRATION_REQUIRED=\$\{required \? 'true' : 'false'\}/);

      // Stage 8 gated on EFFECTIVE_POST_DEPLOY_SMOKE or prod SSM_DEPLOYED, and binds resolved DEPLOY_ENV & POST_DEPLOY_SMOKE
      assert.match(
        jenkinsfile,
        /stage\('Post-deploy smoke gates[^']*'\)\s*\{\s*when\s*\{\s*allOf\s*\{[\s\S]*?env\.EFFECTIVE_POST_DEPLOY_SMOKE == 'true'[\s\S]*?env\.SSM_DEPLOYED == 'true'[\s\S]*?sh '\.\/ci\/post-deploy-smoke\.sh'/
      );
      assert.match(
        jenkinsfile,
        /"DEPLOY_ENV=\$\{env\.EFFECTIVE_DEPLOY_ENV\}",\s*"POST_DEPLOY_SMOKE=\$\{smokeFlag\}"[\s\S]*?sh '\.\/ci\/post-deploy-smoke\.sh'/
      );

      // Summary formatter never leaks tokens if present in unrelated env vars
      assert.equal(formatPipelineModeSummary(prodPrSsm).includes(FAKE_TOKEN), false);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // 21. Owner Preview Approval Gate TL;DR overview extraction, secret redaction, clamping & Stage 5 wiring
  {
    // Dynamically constructed test tokens so secret scanners never false-positive on test fixtures.
    const fakeGhPat = ['ghp', '_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
    const fakeAwsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const fakeTgBotToken = `987654321:${['AAH', '_sampleTestTokenValue12345678901234'].join('')}`;
    const fakeJwt = [
      'eyJhbGciOiJIUzI1NiJ9',
      'eyJzdWIiOiJ0ZXN0In0',
      'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    ].join('.');
    const fakePemStart = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('');
    const fakePemEnd = ['-----END ', 'RSA PRIVATE KEY-----'].join('');
    const fakePemBody = 'MIIEowIBAAKCAQEAtestFakeKeyMaterial1234567890abcdef';
    const fakeBearer = ['Bearer ', 'superSecretBearerTokenValue123456'].join('');
    const fakeEnvSecret = ['API_KEY', '=', 'mySuperSecretValue987654'].join('');

    // 21a. Summary / Changes / What changed bullet extraction, boilerplate stripping & file/line counts
    const structuredPrBody = [
      '<!-- PR template instructions that must be stripped',
      '- fake bullet inside comment -->',
      '[![CI](https://img.shields.io/badge/ci-green)](https://github.com/albaragista/cka-simulator)',
      '![screenshot](https://example.com/preview.png)',
      '',
      '## Summary',
      '- Add compact **TL;DR** overview extraction for `Owner Preview Approval Gate`',
      '- Surface TL;DR bullets in Jenkins Stage 5 `askInteractive` and Telegram approval cards',
      '',
      '### Fixes',
      '- Fix multiline `.env` corruption using single-line base64 + `.ci/pr-tldr.txt`',
      '- Shorten overly long URLs like https://github.com/albaragista/cka-simulator/actions/runs/123456789012/job/987654321098',
      '- Fifth bullet should be capped at 4 bullets total',
      '',
      '## Test plan',
      '- [x] Ran unit tests',
      '- [ ] Verified locally',
      '',
      '```js',
      `const leaked = "${fakeGhPat}";`,
      '```',
    ].join('\n');

    const extracted = extractPrTldrSummary({
      prTitle: 'feat(ci): add TL;DR overview on Owner Preview Approval Gate',
      prBody: structuredPrBody,
      changedFiles: 6,
      additions: 120,
      deletions: 15,
    });
    assert.equal(extracted.statsLine, '6 files (+120/-15)');
    assert.equal(extracted.bullets.length, MAX_PR_TLDR_BULLETS);
    assert.ok(extracted.text.length <= MAX_PR_TLDR_CHARS);
    assert.match(extracted.text, /^Changes: 6 files \(\+120\/-15\)/);
    assert.match(extracted.text, /Add compact TL;DR overview extraction/);
    assert.match(extracted.text, /Surface TL;DR bullets in Jenkins Stage 5/);
    assert.match(extracted.text, /Fix multiline \.env corruption/);
    assert.match(extracted.text, /https:\/\/github\.com\/…/);
    assert.equal(extracted.text.includes('fake bullet inside comment'), false);
    assert.equal(extracted.text.includes('img.shields.io'), false);
    assert.equal(extracted.text.includes('Ran unit tests'), false);
    assert.equal(extracted.text.includes('Fifth bullet'), false);
    assert.equal(extracted.text.includes(fakeGhPat), false);
    for (const line of extracted.text.split('\n')) {
      assert.ok(line.length <= MAX_PR_TLDR_BULLET_CHARS, `Line exceeded ${MAX_PR_TLDR_BULLET_CHARS} chars: ${line.length}`);
    }

    // 21b. Secret/token/private-key redaction, HTML tag & control-char stripping
    const hostileBody = [
      '## What changed',
      `- Rotated ${fakeGhPat} and ${fakeAwsKey} plus ${fakeTgBotToken}`,
      `- Fixed auth leak with ${fakeJwt} and ${fakeBearer} and ${fakeEnvSecret}`,
      `- Stripped <script>alert(1)</script> and \u001b[31mANSI\u001b[0m\u0000\u0007\r\ncontrol chars`,
      `- Cleaned key block:\n${fakePemStart}\n${fakePemBody}\n${fakePemEnd}`,
    ].join('\n');
    const redactedTldr = extractPrTldrSummary({
      prTitle: `Fix leak ${fakeGhPat} \x00\x07 <b>title</b>`,
      prBody: hostileBody,
      changedFiles: 1,
      additions: 4,
      deletions: 2,
      extraSecrets: [FAKE_TOKEN],
    });
    assert.equal(redactedTldr.statsLine, '1 file (+4/-2)');
    for (const secretVal of [fakeGhPat, fakeAwsKey, fakeTgBotToken, fakeJwt, fakePemBody, 'superSecretBearerTokenValue123456', 'mySuperSecretValue987654']) {
      assert.equal(redactedTldr.text.includes(secretVal), false, `TL;DR leaked secret: ${secretVal.slice(0, 12)}`);
      assert.equal(redactedTldr.title.includes(secretVal), false, `Title leaked secret: ${secretVal.slice(0, 12)}`);
    }
    assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(redactedTldr.text), false);
    assert.equal(redactedTldr.text.includes('<script>'), false);
    assert.equal(redactedTldr.title.includes('<b>'), false);
    assert.match(redactedTldr.text, /\[REDACTED_TOKEN\]/);
    assert.match(redactedTldr.text, /\[REDACTED_AWS_KEY\]/);
    assert.match(redactedTldr.text, /\[REDACTED_TELEGRAM_TOKEN\]/);
    assert.match(redactedTldr.text, /\[REDACTED_JWT\]/);
    // Also verify unclosed PEM block redaction
    const unclosedPemRedacted = redactPotentialSecrets(`${fakePemStart}\n${fakePemBody}\nnormal text`);
    assert.equal(unclosedPemRedacted.includes(fakePemBody), false);
    assert.match(unclosedPemRedacted, /\[REDACTED_PRIVATE_KEY\]/);

    // 21c. Length clamping on oversized bullets & total 550-char budget
    const giantWord = 'improvements '.repeat(30);
    const oversizedBody = [
      '## Changes',
      `- First ${giantWord}`,
      `- Second ${giantWord}`,
      `- Third ${giantWord}`,
      `- Fourth ${giantWord}`,
      `- Fifth ${giantWord}`,
    ].join('\n');
    const clamped = extractPrTldrSummary({
      prTitle: 'Massive refactor',
      prBody: oversizedBody,
      changedFiles: 42,
      additions: 999,
      deletions: 321,
    });
    assert.ok(clamped.text.length <= MAX_PR_TLDR_CHARS, `Expected <= ${MAX_PR_TLDR_CHARS}, got ${clamped.text.length}`);
    assert.ok(clamped.bullets.length <= MAX_PR_TLDR_BULLETS);
    for (const line of clamped.text.split('\n')) {
      assert.ok(line.length <= MAX_PR_TLDR_BULLET_CHARS, `Expected line <= ${MAX_PR_TLDR_BULLET_CHARS}, got ${line.length}`);
    }

    // 21d. Prose-only body, empty body, malformed markdown, commit subjects fallback & title+stats fallback
    const proseOnly = extractPrTldrSummary({
      prTitle: 'Fix terminal reconnect',
      prBody: 'Fixes a race condition when reconnecting WebSockets after pod reset. Also adds regression test coverage.',
      changedFiles: 2,
      additions: 30,
      deletions: 5,
    });
    assert.match(proseOnly.text, /Changes: 2 files \(\+30\/-5\)/);
    assert.match(proseOnly.text, /Fixes a race condition when reconnecting WebSockets/);

    const emptyBodyWithCommits = extractPrTldrSummary({
      prTitle: 'Fallback title',
      prBody: '<!-- only comment -->\n- [x] checkbox only\n```sh\nunclosed code block',
      changedFiles: 3,
      additions: 25,
      deletions: 10,
      commitSubjects: ['Merge branch development into feat/x', 'fix(ci): handle empty PR body', 'test(ci): cover empty fallback'],
    });
    assert.match(emptyBodyWithCommits.text, /Changes: 3 files \(\+25\/-10\)/);
    assert.match(emptyBodyWithCommits.text, /fix\(ci\): handle empty PR body/);
    assert.match(emptyBodyWithCommits.text, /test\(ci\): cover empty fallback/);
    assert.equal(emptyBodyWithCommits.text.includes('Merge branch'), false);

    const emptyBodyTitleFallback = extractPrTldrSummary({
      prTitle: 'chore(ci): update Stage 5 wording',
      prBody: null,
      changedFiles: 1,
      additions: 5,
      deletions: 1,
    });
    assert.equal(emptyBodyTitleFallback.text, 'Changes: 1 file (+5/-1)\n- chore(ci): update Stage 5 wording');
    assert.equal(formatDiffStatsLine({ changedFiles: 1, additions: 5, deletions: 1 }), '1 file (+5/-1)');
    assert.equal(sanitizePrTitle('  fix:\x00 ok  '), 'fix: ok');

    // 21e. End-to-end resolveTarget -> waitForChecks -> triggerLocalPreview -> notifyTelegramBridge
    const stateDir = makeTempStateDir();
    try {
      const hookToken = ['tg', 'tldr', 'hook', 'token', '5'.repeat(28)].join('-');
      const previewHookToken = ['pv', 'tldr', 'hook', 'token', '6'.repeat(28)].join('-');
      const router = createRouter({
        'GET /repos/albaragista/cka-simulator/pulls/81': mockResponse(200, {
          number: 81,
          state: 'open',
          mergeable: true,
          title: 'feat(ci): add TL;DR overview to approval gate',
          body: '## Summary\n- Add secret-free TL;DR summary to Jenkins Stage 5\n- Surface TL;DR bullets in Telegram 1-tap approval card\n',
          changed_files: 5,
          additions: 240,
          deletions: 12,
          html_url: 'https://github.com/albaragista/cka-simulator/pull/81',
          head: { ref: 'feat/ci-approval-gate-tldr', sha: SHA_A, repo: { full_name: 'albaragista/cka-simulator' } },
          base: { ref: 'development' },
        }),
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/check-runs?per_page=100`]: mockResponse(200, {
          check_runs: [
            { id: 1, name: 'Typecheck, Test & Build', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/1' },
            { id: 2, name: 'Docker Build & Health Validation', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/2' },
            { id: 3, name: 'Secret & Token Leak Scan', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/3' },
            { id: 4, name: 'Dependency & Security Patch Audit', status: 'completed', conclusion: 'success', html_url: 'https://github.com/run/4' },
          ],
        }),
        [`GET /repos/albaragista/cka-simulator/commits/${SHA_A}/status?per_page=100`]: mockResponse(200, {
          state: 'pending',
          statuses: [],
        }),
        'POST /v1/preview-deploy': () => mockResponse(200, {
          ok: true,
          mode: 'pr-preview',
          sha: SHA_A,
          localWebUrl: 'http://localhost:5173',
          localApiHealthUrl: 'http://localhost:5174/api/health',
        }),
        'POST /v1/telegram-event': ({ init }) => {
          assert.equal(init.redirect, 'error');
          return mockResponse(200, { ok: true, event: 'approval_requested', queued: true });
        },
      });

      const resolved81 = await resolveTarget(
        {
          CI_STATE_DIR: stateDir,
          GITHUB_TOKEN: FAKE_TOKEN,
          PARAM_PR: '81',
          PARAM_BRANCH_NAME: 'feat/ci-approval-gate-tldr',
        },
        { fetchImpl: router.fetchImpl }
      );
      assert.match(resolved81.prTldr, /Changes: 5 files \(\+240\/-12\)/);
      assert.match(resolved81.prTldr, /Add secret-free TL;DR summary/);

      // .ci/resolved-target.env remains strictly single-line key=value with base64-encoded PR_TLDR_B64
      const envRaw = fs.readFileSync(path.join(stateDir, 'resolved-target.env'), 'utf8');
      const envMap = {};
      for (const line of envRaw.trim().split('\n')) {
        const idx = line.indexOf('=');
        assert.ok(idx > 0, `Expected key=value line in resolved-target.env, got: ${line}`);
        envMap[line.slice(0, idx)] = line.slice(idx + 1);
      }
      assert.equal(envMap.PR_TITLE, 'feat(ci): add TL;DR overview to approval gate');
      assert.equal(decodePrTldrBase64(envMap.PR_TLDR_B64), resolved81.prTldr);
      assert.equal(fs.readFileSync(path.join(stateDir, 'pr-tldr.txt'), 'utf8').trim(), resolved81.prTldr);

      await waitForChecks(
        { CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN, GITHUB_CHECKS_POLL_MS: '0', GITHUB_CHECKS_TIMEOUT_SECONDS: '30' },
        { fetchImpl: router.fetchImpl, sleep: async () => {} }
      );
      const mdAfterChecks = fs.readFileSync(path.join(stateDir, 'interactive-context.md'), 'utf8');
      assert.match(mdAfterChecks, /#### TL;DR Overview/);
      assert.match(mdAfterChecks, /`5 files \(\+240\/-12\)`/);
      assert.match(mdAfterChecks, /- Add secret-free TL;DR summary to Jenkins Stage 5/);

      // Stage 4 local-preview refresh must preserve #### TL;DR Overview in interactive-context.md
      await triggerLocalPreview(
        {
          CI_STATE_DIR: stateDir,
          LOCAL_PREVIEW_MODE: 'pr-preview',
          LOCAL_PREVIEW_HOOK_TOKEN: previewHookToken,
          LOCAL_PREVIEW_HOOK_URL: 'http://127.0.0.1:15175/v1/preview-deploy',
        },
        { fetchImpl: router.fetchImpl }
      );
      const mdAfterPreview = fs.readFileSync(path.join(stateDir, 'interactive-context.md'), 'utf8');
      assert.match(mdAfterPreview, /Localhost Preview/);
      assert.match(mdAfterPreview, /#### TL;DR Overview/);
      assert.match(mdAfterPreview, /- Surface TL;DR bullets in Telegram 1-tap approval card/);

      // notifyTelegramBridge sends sanitized prTitle & prTldr
      await notifyTelegramBridge(
        {
          CI_STATE_DIR: stateDir,
          JOB_NAME: 'sample',
          TELEGRAM_EVENT: 'approval_requested',
          BUILD_NUMBER: '101',
          TELEGRAM_BRIDGE_HOOK_TOKEN: hookToken,
          TELEGRAM_BRIDGE_URL: 'http://127.0.0.1:15176/v1/telegram-event',
        },
        { fetchImpl: router.fetchImpl }
      );
      const tgCall = router.calls.find((c) => c.pathname === '/v1/telegram-event');
      assert.ok(tgCall);
      assert.equal(tgCall.body.prTitle, 'feat(ci): add TL;DR overview to approval gate');
      assert.equal(tgCall.body.prTldr, resolved81.prTldr);

      // notifyTelegramBridge falls back cleanly to PR_TLDR_B64 when state files are absent
      const emptyDir = makeTempStateDir();
      try {
        await notifyTelegramBridge(
          {
            CI_STATE_DIR: emptyDir,
            JOB_NAME: 'sample',
            TELEGRAM_EVENT: 'approval_requested',
            BUILD_NUMBER: '102',
            PR_NUMBER: '81',
            PR_TITLE: 'Fallback env title',
            PR_TLDR_B64: envMap.PR_TLDR_B64,
            HEAD_BRANCH: 'feat/ci-approval-gate-tldr',
            BASE_BRANCH: 'development',
            HEAD_SHA: SHA_A,
            TELEGRAM_BRIDGE_HOOK_TOKEN: hookToken,
            TELEGRAM_BRIDGE_URL: 'http://127.0.0.1:15176/v1/telegram-event',
          },
          { fetchImpl: router.fetchImpl }
        );
        const tgCall2 = router.calls.filter((c) => c.pathname === '/v1/telegram-event').at(-1);
        assert.equal(tgCall2.body.prTitle, 'Fallback env title');
        assert.equal(tgCall2.body.prTldr, resolved81.prTldr);
      } finally {
        fs.rmSync(emptyDir, { recursive: true, force: true });
      }

      // 21f. Jenkinsfile static invariants: exact Stage 5 name & TL;DR wiring
      const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
      const jenkinsfile = fs.readFileSync(path.join(repoRoot, 'Jenkinsfile'), 'utf8');
      assert.match(jenkinsfile, /stage\('Owner Preview Approval Gate'\)/);
      assert.match(jenkinsfile, /env\.PR_TITLE = resolved\.get\('PR_TITLE'\)/);
      assert.match(jenkinsfile, /env\.PR_TLDR_B64 = resolved\.get\('PR_TLDR_B64'\)/);
      assert.match(jenkinsfile, /fileExists\('\.ci\/pr-tldr\.txt'\)/);
      assert.match(jenkinsfile, /test ! -L \.ci\s*\n\s*test -d \.ci/);
      assert.match(jenkinsfile, /test ! -L \.ci\/pr-tldr\.txt\s*\n\s*test -f \.ci\/pr-tldr\.txt/);
      assert.match(jenkinsfile, /test "\$bytes" -le 8192/);
      assert.match(jenkinsfile, /TL;DR Overview/);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // 22. SEC-80-01 & SEC-80-02 security hardening regression tests
  {
    // Dynamically constructed canary credentials so secret scanners never false-positive.
    const fakePgUri = ['postgresql://', 'appuser', ':', 'pgSecretPass987', '@db.neon.tech/neondb?sslmode=require'].join('');
    const fakeRedisUri = ['redis://', 'default', ':', 'redisPass1234', '@cache.internal:6379'].join('');
    const fakeAmqpUri = ['amqp://', 'mqadmin', ':', 'amqpPass5678', '@broker.local/vhost'].join('');
    const fakeGoogleSecret = ['GOCSPX', '-', 'AbCdEfGhIjKlMnOpQrStUvWx'].join('');
    const fakeGrafanaCloud = ['glc', '_', 'eyJvIjoiMTIzIiwidyI6InRlc3QifQ=='].join('');
    const fakeGrafanaSa = ['glsa', '_', 'AbCdEf1234567890GhIjKlMn'].join('');
    const fakeNeonToken = ['npg', '_', 'AbCd1234EfGh5678'].join('');
    const fakeScryptHash = ['scrypt', 'N=16384,r=8,p=1', 'canarysalt11', 'canaryhash22'].join('$');
    const fakeDollarScryptHash = ['', 'scrypt', 'ln=14,r=8,p=1', 'saltvalue123', 'digestvalue456'].join('$');
    const fakeEc2Id = 'i-0123456789abcdef0';
    const fakeLegacyEc2Id = 'i-1a2b3c4d';

    const fakeEnvPassphrase = ['PASSPHRASE', '=', 'superSecretPhrase1'].join('');
    const fakeEnvHash = ['HASH', '=', 'abcdef01', '23456789'].join('');
    const fakeEnvCookie = ['COOKIE', '=', 'sid=xyz98765'].join('');
    const fakeEnvCrumb = ['CRUMB', '=', 'crumbval1234'].join('');
    const fakeColonCookie = ['cookie', ': ', 'session_val12345'].join('');
    const fakeColonCrumb = ['crumb', ': ', '9f8e7d6c5b4a'].join('');

    // 22a. SEC-80-01: URI embedded creds across all schemes, cka-simulator providers, new key names, EC2 IDs & host paths
    const sec80Sample = [
      `URIs: ${fakePgUri} ${fakeRedisUri} ${fakeAmqpUri}`,
      `Providers: ${fakeGoogleSecret} ${fakeGrafanaCloud} ${fakeGrafanaSa} ${fakeNeonToken}`,
      `Hashes: ${fakeScryptHash} ${fakeDollarScryptHash}`,
      `Assignments: DATABASE_URL=${fakePgUri} DSN="https://dsn.example/123" CONNECTION_STRING=Server=1.2.3.4;Pwd=abc12345`,
      `More: ${fakeEnvPassphrase} ${fakeEnvHash} ${fakeEnvCookie} ${fakeEnvCrumb}`,
      `Colon: database_url: ${fakePgUri} ${fakeColonCookie} ${fakeColonCrumb} passphrase: "my phrase"`,
      `EC2: ${fakeEc2Id} ${fakeLegacyEc2Id}`,
      'Paths: /private/Users/alice/.ssh/id_ed25519 /Users/alice/work /home/ubuntu/.aws /var/jenkins_home/secrets /opt/cka-simulator/env /run/cka-simulator/app.env /run/cka-alloy/a.env /run/cka-sandbox /run/alloy/x /run/sandbox/y',
      'Safe URL: https://example.com/home/docs',
    ].join('\n');

    const redacted = redactPotentialSecrets(sec80Sample);
    for (const leaked of [
      'pgSecretPass987',
      'redisPass1234',
      'amqpPass5678',
      fakeGoogleSecret,
      fakeGrafanaCloud,
      fakeGrafanaSa,
      fakeNeonToken,
      'canarysalt11',
      'canaryhash22',
      'digestvalue456',
      'https://dsn.example/123',
      'Server=1.2.3.4',
      'superSecretPhrase1',
      ['abcdef01', '23456789'].join(''),
      'xyz98765',
      'crumbval1234',
      'session_val12345',
      '9f8e7d6c5b4a',
      'my phrase',
      fakeEc2Id,
      fakeLegacyEc2Id,
      '/private/Users/alice',
      '/Users/alice',
      '/home/ubuntu',
      '/var/jenkins_home',
      '/opt/cka-simulator',
      '/run/cka-simulator',
      '/run/cka-alloy',
      '/run/cka-sandbox',
      '/run/alloy',
      '/run/sandbox',
    ]) {
      assert.equal(redacted.includes(leaked), false, `SEC-80-01 leak survived redaction: ${leaked}`);
    }
    assert.match(redacted, /postgresql:\/\/\[REDACTED\]@db\.neon\.tech/);
    assert.match(redacted, /redis:\/\/\[REDACTED\]@cache\.internal:6379/);
    assert.match(redacted, /amqp:\/\/\[REDACTED\]@broker\.local\/vhost/);
    assert.match(redacted, /\[REDACTED_TOKEN\]/);
    assert.match(redacted, /\[REDACTED_HASH\]/);
    assert.match(redacted, /\[REDACTED_INSTANCE_ID\]/);
    assert.match(redacted, /\[REDACTED_PATH\]/);
    assert.match(redacted, /https:\/\/example\.com\/home\/docs/, 'Non-host https URL containing /home path must remain intact');

    // 22b. SEC-80-02: pinShaCheckout fails closed BEFORE checkout when commit contains tracked .ci entries
    {
      const stateDir = makeTempStateDir();
      try {
        writeStateFileSafe(
          stateDir,
          'resolved-target.json',
          JSON.stringify({ mode: 'pr', repo: 'albaragista/cka-simulator', prNumber: 80, headBranch: 'feat/x', baseBranch: 'development', headSha: SHA_A })
        );
        const calledArgs = [];
        const poisonedExecFile = (cmd, args) => {
          calledArgs.push([cmd, args]);
          if (args[0] === 'ls-tree') {
            return '120000 blob e69de29bb2d1d6434b8b29ae775ad8c2e48c5391\t.ci/pr-tldr.txt\n';
          }
          return '';
        };
        assert.throws(
          () => pinShaCheckout({ CI_STATE_DIR: stateDir, GITHUB_TOKEN: FAKE_TOKEN }, { execFile: poisonedExecFile }),
          /commit contains tracked '\.ci' path/
        );
        assert.equal(
          calledArgs.some(([, args]) => args[0] === 'checkout'),
          false,
          'git checkout must never run when .ci is tracked in headSha'
        );
      } finally {
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
    }

    // 22c. SEC-80-02: lstatSync-guarded .ci/* helpers reject symlinked stateDir, symlinked files, > 8 KiB files & unlink symlinks before write
    {
      const outerDir = makeTempStateDir();
      try {
        const realDir = path.join(outerDir, 'real');
        fs.mkdirSync(realDir, { recursive: true });
        const targetVictim = path.join(outerDir, 'victim.txt');
        fs.writeFileSync(targetVictim, 'ORIGINAL_VICTIM_CONTENT', 'utf8');

        // Symlinked stateDir rejected on ensureSafeStateDir / read / write
        const symlinkStateDir = path.join(outerDir, 'ci-link');
        fs.symlinkSync(realDir, symlinkStateDir);
        assert.throws(() => ensureSafeStateDir(symlinkStateDir), /Refusing symlinked CI state directory/);
        assert.throws(() => writeStateFileSafe(symlinkStateDir, 'pr-tldr.txt', 'hello'), /Refusing symlinked CI state directory/);
        assert.throws(() => readStateFileSafe(symlinkStateDir, 'pr-tldr.txt'), /Refusing symlinked CI state directory/);

        // Symlinked file inside real stateDir rejected on read, and unlinked (not followed!) on write
        const symlinkFile = path.join(realDir, 'pr-tldr.txt');
        fs.symlinkSync(targetVictim, symlinkFile);
        assert.throws(() => readStateFileSafe(realDir, 'pr-tldr.txt'), /Refusing symlinked CI state file/);

        writeStateFileSafe(realDir, 'pr-tldr.txt', 'SAFE_NEW_TLDR\n');
        assert.equal(fs.lstatSync(symlinkFile).isSymbolicLink(), false, 'writeStateFileSafe must replace symlink with regular file');
        assert.equal(fs.readFileSync(symlinkFile, 'utf8'), 'SAFE_NEW_TLDR\n');
        assert.equal(fs.readFileSync(targetVictim, 'utf8'), 'ORIGINAL_VICTIM_CONTENT', 'writeStateFileSafe must never write through symlink');

        // Oversized (> 8 KiB) file rejected on read
        const bigFile = path.join(realDir, 'oversized.txt');
        fs.writeFileSync(bigFile, 'x'.repeat(MAX_STATE_FILE_BYTES + 1), 'utf8');
        assert.throws(() => readStateFileSafe(realDir, 'oversized.txt'), /Refusing oversized CI state file/);

        // Path traversal outside stateDir rejected
        assert.throws(() => readStateFileSafe(realDir, '../victim.txt'), /outside state directory/);
        assert.throws(() => writeStateFileSafe(realDir, '../victim.txt', 'bad'), /outside state directory/);
      } finally {
        fs.rmSync(outerDir, { recursive: true, force: true });
      }
    }

    // 22d. SEC-80-02: rawBody clamped upfront to MAX_RAW_PR_BODY_CHARS (32768) & bounded SECRET_*_ASSIGN_REGEX (no ReDoS)
    {
      const hugePrefix = `${'a'.repeat(MAX_RAW_PR_BODY_CHARS + 5000)}\n## Summary\n- Hidden after 32KiB limit\n`;
      const t0 = Date.now();
      const clampedRes = extractPrTldrSummary({
        prTitle: 'Huge body fallback',
        prBody: hugePrefix,
      });
      const elapsedMs = Date.now() - t0;
      assert.ok(elapsedMs < 2000, `Expected fast bounded processing without ReDoS, took ${elapsedMs}ms`);
      assert.equal(clampedRes.text.includes('Hidden after 32KiB limit'), false, 'Content past MAX_RAW_PR_BODY_CHARS must be truncated upfront');

      // ReDoS probe on bounded identifier prefix/suffix [A-Za-z0-9_-]{0,64}
      const redosProbe = `${'a'.repeat(20_000)}token${'b'.repeat(20_000)} = `;
      const t1 = Date.now();
      redactPotentialSecrets(redosProbe);
      assert.ok(Date.now() - t1 < 1000, 'SECRET_*_ASSIGN_REGEX must not exhibit quadratic backtracking');
    }

    // 22e. SEC-80-02: decodePrTldrBase64 enforces MAX_PR_TLDR_B64_CHARS (2048) pre-decode & MAX_PR_TLDR_CHARS (550) post-decode
    {
      assert.equal(MAX_PR_TLDR_B64_CHARS, 2048);
      const validStr = 'Changes: 2 files (+10/-3)\n- Short valid summary';
      assert.equal(decodePrTldrBase64(Buffer.from(validStr, 'utf8').toString('base64')), validStr);

      // > 2048 base64 chars pre-decode rejected
      const tooLongB64 = 'A'.repeat(MAX_PR_TLDR_B64_CHARS + 4);
      assert.equal(decodePrTldrBase64(tooLongB64), '');

      // <= 2048 base64 chars but > 550 decoded chars post-decode rejected
      const over550 = Buffer.from('x'.repeat(MAX_PR_TLDR_CHARS + 1), 'utf8').toString('base64');
      assert.ok(over550.length <= MAX_PR_TLDR_B64_CHARS);
      assert.equal(decodePrTldrBase64(over550), '');
    }

    // 22f. SEC-80-02: fixed-point nested Markdown link/image stripping & shortenLongUrl scheme rejection
    {
      assert.equal(shortenLongUrl('javascript:alert(1)'), '');
      assert.equal(shortenLongUrl('data:text/html,<script>alert(1)</script>'), '');
      assert.equal(shortenLongUrl('vbscript:msgbox(1)'), '');
      assert.equal(shortenLongUrl('file:///etc/passwd'), '');
      assert.equal(shortenLongUrl('https://localhost:5173/ok'), 'https://localhost:5173/ok');
      assert.equal(
        shortenLongUrl('https://github.com/albaragista/cka-simulator/actions/runs/123456789012'),
        'https://github.com/…'
      );

      const nestedAttackBody = [
        '## Summary',
        '- Click [Approve]([ ](javascript:alert(1))) now',
        '- Deep [[[Run]([ ](javascript:alert(2)))](data:text/html,evil)](vbscript:bad)',
        '- Badge [![img](javascript:alert(3))](javascript:alert(4)) safe text',
      ].join('\n');
      const cleanedAttack = extractPrTldrSummary({
        prTitle: '[Approve]([ ](javascript:alert(1)))',
        prBody: nestedAttackBody,
      });
      for (const forbidden of ['javascript:', 'data:', 'vbscript:', '](', 'alert(']) {
        assert.equal(cleanedAttack.text.toLowerCase().includes(forbidden), false, `Nested markdown attack survived in text: ${forbidden}`);
        assert.equal(cleanedAttack.title.toLowerCase().includes(forbidden), false, `Nested markdown attack survived in title: ${forbidden}`);
      }
      assert.match(cleanedAttack.text, /Click Approve now/);

      // Direct formatInteractiveContextMarkdown defense-in-depth against nested markdown links
      const mdCtx = formatInteractiveContextMarkdown({
        target: {
          mode: 'pr',
          prNumber: 80,
          prTitle: '[Approve]([ ](javascript:alert(1)))',
          prTldr: '- [Approve]([ ](javascript:alert(1)))\n- [x]([y](data:text/html,boom))',
          prUrl: 'https://github.com/albaragista/cka-simulator/pull/80',
          headBranch: 'feat/ci-approval-gate-tldr',
          baseBranch: 'development',
          headSha: SHA_A,
        },
        checks: [],
      });
      assert.equal(mdCtx.toLowerCase().includes('javascript:'), false);
      assert.equal(mdCtx.toLowerCase().includes('data:text/html'), false);
      assert.equal(mdCtx.includes('[Approve]('), false);
    }

    // 22g. QA Item 261 (P1-1, P1-2, P2-1..3, P3) regression tests
    {
      // P1-1: UTF-16 surrogate-safe slicing never emits lone surrogates on emoji/astral characters
      const hasLoneSurrogate = (s) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
      const emojiRun = '🚀'.repeat(100);
      for (const cutLen of [1, 2, 3, 5, 139, 140, 141]) {
        const sliced = sliceUtf16Safe(emojiRun, cutLen);
        assert.equal(hasLoneSurrogate(sliced), false, `sliceUtf16Safe(${cutLen}) emitted lone surrogate`);
        assert.ok(sliced.length <= cutLen);
      }
      const emojiTldr = extractPrTldrSummary({
        prTitle: `Fix ${'🎉'.repeat(120)}`,
        prBody: `## Summary\n- ${'🚀'.repeat(90)}\n- ${'🔥'.repeat(90)}`,
      });
      assert.equal(hasLoneSurrogate(emojiTldr.title), false, 'Emoji PR title must never contain lone surrogate');
      assert.equal(hasLoneSurrogate(emojiTldr.text), false, 'Emoji PR TL;DR must never contain lone surrogate');

      // P1-2 & P3: empty-username URIs, REDIS_URL/MONGODB_URI/DATABASE_URL/DSN, unquoted >=4 chars, and Basic Auth Base64 ending in = / ==
      const emptyUserRedis = ['redis://', ':redisOnlyPass99', '@cache.local:6379'].join('');
      const mongoSrvUri = ['mongodb+srv://', 'muser', ':', 'mongoPass42', '@cluster0.example.net/db'].join('');
      const mysqlUri = ['mysql://', 'root', ':', 'mysqlPass88', '@db.local:3306/app'].join('');
      const basicEqEq = ['Basic ', Buffer.from('admin:supersecret').toString('base64')].join(''); // ends with ==
      const basicEq = ['Basic ', Buffer.from('admin:supersecr').toString('base64')].join(''); // ends with =
      const p12Sample = [
        `${emptyUserRedis} ${mongoSrvUri} ${mysqlUri}`,
        `Authorization: ${basicEqEq} / ${basicEq}`,
        'REDIS_URL=redis://:short@cache MONGODB_URI=mongodb+srv://u:p@c/d DATABASE_URL=postgres://u:p@h/d DSN=http://k@s/1',
        'TOKEN=abcd PASS=1234 PASSWORD=test',
      ].join('\n');
      const p12Redacted = redactPotentialSecrets(p12Sample);
      for (const secretPart of [
        'redisOnlyPass99',
        'mongoPass42',
        'mysqlPass88',
        Buffer.from('admin:supersecret').toString('base64'),
        Buffer.from('admin:supersecr').toString('base64'),
        'abcd',
        'test',
      ]) {
        assert.equal(p12Redacted.includes(secretPart), false, `P1-2/P3 leak survived redaction: ${secretPart}`);
      }
      assert.match(p12Redacted, /redis:\/\/\[REDACTED\]@cache\.local:6379/);
      assert.match(p12Redacted, /mongodb\+srv:\/\/\[REDACTED\]@cluster0\.example\.net\/db/);
      assert.match(p12Redacted, /mysql:\/\/\[REDACTED\]@db\.local:3306\/app/);
      assert.match(p12Redacted, /Authorization: Basic \[REDACTED\] \/ Basic \[REDACTED\]/);
      assert.match(p12Redacted, /REDIS_URL=\[REDACTED\]/);
      assert.match(p12Redacted, /MONGODB_URI=\[REDACTED\]/);
      assert.match(p12Redacted, /DATABASE_URL=\[REDACTED\]/);
      assert.match(p12Redacted, /DSN=\[REDACTED\]/);
      assert.match(p12Redacted, /TOKEN=\[REDACTED\]/);
      assert.match(p12Redacted, /PASSWORD=\[REDACTED\]/);

      // P2-1: Non-Latin / CJK bullets and titles are preserved (not dropped) and deduplicated cleanly
      const cjkTldr = extractPrTldrSummary({
        prTitle: '修复预览审批门控摘要显示',
        prBody: [
          '## Summary',
          '- 修复终端 WebSocket 重连竞态问题',
          '- 修复终端 WebSocket 重连竞态问题',
          '- プレビュー承認ゲートに要約を追加',
          '- 승인 게이트 요약 기능 추가',
        ].join('\n'),
        changedFiles: 3,
        additions: 45,
        deletions: 7,
      });
      assert.equal(cjkTldr.bullets.length, 3, `Expected 3 unique CJK bullets, got ${cjkTldr.bullets.length}: ${JSON.stringify(cjkTldr.bullets)}`);
      assert.match(cjkTldr.text, /修复终端 WebSocket 重连竞态问题/);
      assert.match(cjkTldr.text, /プレビュー承認ゲートに要約を追加/);
      assert.match(cjkTldr.text, /승인 게이트 요약 기능 추가/);
      assert.equal(cjkTldr.title, '修复预览审批门控摘要显示');

      // P2-2: Unicode Bidi override characters stripped from prTitle and prTldr
      const bidiPayload = 'Safe\u202Etxt.exe\u202C \u2066override\u2069 \u200E\u200F\u061Cend';
      const bidiTldr = extractPrTldrSummary({
        prTitle: bidiPayload,
        prBody: `## Summary\n- ${bidiPayload}`,
      });
      const bidiRegex = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/;
      assert.equal(bidiRegex.test(bidiTldr.title), false, 'Bidi control chars must be stripped from prTitle');
      assert.equal(bidiRegex.test(bidiTldr.text), false, 'Bidi control chars must be stripped from prTldr');
      assert.equal(bidiRegex.test(stripBidiControlChars(bidiPayload)), false);

      // P2-3: Strict RFC 4648 base64 (length % 4 === 0, canonical padding, no mid-string =) + fatal UTF-8 decoding
      assert.equal(decodePrTldrBase64('YWJj'), 'abc');
      assert.equal(decodePrTldrBase64('YWJ='), 'ab');
      assert.equal(decodePrTldrBase64('YQ=='), 'a');
      assert.equal(decodePrTldrBase64('abc'), '', 'Non-multiple-of-4 base64 must be rejected');
      assert.equal(decodePrTldrBase64('YW=jZA=='), '', 'Mid-string = padding must be rejected');
      assert.equal(decodePrTldrBase64('===='), '', 'All-padding base64 must be rejected');
      assert.equal(decodePrTldrBase64(Buffer.from([0xff, 0xfe, 0xfd]).toString('base64')), '', 'Invalid UTF-8 bytes must fail closed');

      // P3 (reconciled with SEC-80-02): EACCES on best-effort .ci/pr-tldr.txt degrades gracefully while symlink still fails closed
      if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
        const permDir = makeTempStateDir();
        const tldrPath = path.join(permDir, 'pr-tldr.txt');
        try {
          fs.writeFileSync(tldrPath, '- Secret-free summary\n', { mode: 0o000 });
          const hookToken = ['tg', 'perm', 'hook', 'token', '7'.repeat(28)].join('-');
          const envB64 = Buffer.from('- Fallback from env', 'utf8').toString('base64');
          const permRouter = createRouter({
            'POST /v1/telegram-event': () => mockResponse(200, { ok: true, event: 'approval_requested', queued: true }),
          });
          const res = await notifyTelegramBridge(
            {
              CI_STATE_DIR: permDir,
              JOB_NAME: 'sample',
              TELEGRAM_EVENT: 'approval_requested',
              BUILD_NUMBER: '110',
              PR_NUMBER: '80',
              PR_TITLE: 'EACCES fallback title',
              PR_TLDR_B64: envB64,
              HEAD_BRANCH: 'feat/ci-approval-gate-tldr',
              BASE_BRANCH: 'development',
              HEAD_SHA: SHA_A,
              TELEGRAM_BRIDGE_HOOK_TOKEN: hookToken,
              TELEGRAM_BRIDGE_URL: 'http://127.0.0.1:15176/v1/telegram-event',
            },
            { fetchImpl: permRouter.fetchImpl }
          );
          assert.equal(res.ok, true);
          assert.equal(permRouter.calls[0].body.prTldr, '- Fallback from env');
        } finally {
          try { fs.chmodSync(tldrPath, 0o600); } catch {}
          fs.rmSync(permDir, { recursive: true, force: true });
        }
      }
    }
  }

  console.log('Jenkins-GitHub dynamic flow unit tests passed.');
}

await runTests();
