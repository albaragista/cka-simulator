#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');

function readText(relPath) {
  const fullPath = path.join(ROOT_DIR, relPath);
  assert.ok(fs.existsSync(fullPath), `Missing expected file: ${relPath}`);
  return fs.readFileSync(fullPath, 'utf8');
}

function assertNoHardcodedSecrets(relPath, content) {
  const realGlcToken = /(?:glc|glsa)_(?!\[(?:A-Za-z0-9\+\/=_-|REDACTED)\])[A-Za-z0-9+/=_-]{12,}/;
  assert.doesNotMatch(content, realGlcToken, `Potential hardcoded Grafana API key in ${relPath}`);
  assert.doesNotMatch(
    content,
    /GOCSPX-(?!\[A-Za-z0-9_-\])[A-Za-z0-9_-]{8,}/,
    `Potential hardcoded Google OAuth client secret in ${relPath}`,
  );
  assert.doesNotMatch(
    content,
    /https:\/\/(?:logs|prometheus)-prod-(?!XX)[a-z0-9-]+[^\s"'`]+/,
    `Potential hardcoded Grafana Cloud tenant URL in ${relPath}`,
  );
  assert.doesNotMatch(
    content,
    /postgres(?:ql)?:\/\/[^/\s"'`]+:[^@\s"'`]+@/,
    `Potential hardcoded Postgres credentials in ${relPath}`,
  );
}

/**
 * Extract stage.replace blocks from a named `loki.process "<name>"` block in an Alloy file
 * and apply exact Alloy/Loki capture-group-1 replacement semantics.
 */
function extractReplaceStages(alloyContent, processName) {
  const marker = `loki.process "${processName}" {`;
  const start = alloyContent.indexOf(marker);
  assert.notEqual(start, -1, `Missing loki.process "${processName}" block`);

  // Find matching closing brace for the loki.process block while ignoring braces inside strings.
  let depth = 0;
  let end = -1;
  let inBacktick = false;
  let inDoubleQuote = false;
  for (let i = start; i < alloyContent.length; i += 1) {
    const ch = alloyContent[i];
    if (inBacktick) {
      if (ch === '`') inBacktick = false;
      continue;
    }
    if (inDoubleQuote) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === '"') {
        inDoubleQuote = false;
      }
      continue;
    }
    if (ch === '`') {
      inBacktick = true;
    } else if (ch === '"') {
      inDoubleQuote = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  assert.notEqual(end, -1, `Unclosed loki.process "${processName}" block`);
  const block = alloyContent.slice(start, end + 1);

  const stages = [];
  const stageRe =
    /stage\.replace\s*\{\s*expression\s*=\s*`([^`]+)`\s*replace\s*=\s*"([^"]*)"\s*\}/g;
  for (const match of block.matchAll(stageRe)) {
    let expr = match[1];
    let flags = 'g';
    if (expr.startsWith('(?i)')) {
      expr = expr.slice(4);
      flags += 'i';
    }
    const re = new RegExp(expr, flags);
    stages.push({ rawExpr: match[1], re, replace: match[2] });
  }
  assert.ok(stages.length > 0, `Expected stage.replace rules inside loki.process "${processName}"`);
  return stages;
}

function applyAlloyReplaceStages(line, stages) {
  let current = line;
  for (const { re, replace } of stages) {
    re.lastIndex = 0;
    current = current.replace(re, (fullMatch, g1, offset) => {
      if (typeof g1 !== 'string') return fullMatch;
      const g1Start = fullMatch.indexOf(g1);
      if (g1Start === -1) return fullMatch;
      // Verify single-group capture replacement matching Loki/Alloy stage.replace.
      return `${fullMatch.slice(0, g1Start)}${replace}${fullMatch.slice(g1Start + g1.length)}`;
    });
  }
  return current;
}

function runRedactionTestSuite(relPath, stages, { includeNginx = false, nginxStages = [] } = {}) {
  // Constructed dynamically so secret scanners do not false-positive on test fixtures.
  const telegramTestToken = ['123456789', ':', 'AAH', '_testSecretTokenValue_0123456789abcdef'].join('');
  const telegramTrailingHyphenToken = ['123456789', ':', 'AAH', '_testSecretTokenValue_0123456789abcde-'].join('');

  const positiveCases = [
    {
      name: 'postgres DSN with commas & semicolons in password',
      input: 'db error url=postgres://appuser:p,a;s$w0rd@ep-cool-123.us-east-1.aws.neon.tech/neondb?sslmode=require ok',
      forbidden: ['p,a;s$w0rd', 'ep-cool-123.us-east-1.aws.neon.tech'],
      expected: 'postgresql://[REDACTED]',
    },
    {
      name: 'scrypt lockscreen passphrase hash ($-delimited)',
      input: 'config hash=scrypt$16384$8$1$0123456789abcdef$fedcba9876543210 loaded',
      forbidden: ['0123456789abcdef', 'fedcba9876543210'],
      expected: 'scrypt$[REDACTED]',
    },
    {
      name: 'scrypt lockscreen passphrase hash with comma-separated N,r,p params (P1-4A)',
      input: 'hash=scrypt$N=16384,r=8,p=1$mysalt123$myhash456, user=alice',
      forbidden: ['N=16384', 'r=8', 'p=1', 'mysalt123', 'myhash456'],
      expected: 'hash=scrypt$[REDACTED], user=alice',
    },
    {
      name: 'ENV_KEY=scrypt comma-param dump leaves zero fragments or stray brackets (P1-4A)',
      input: 'CKA_LOCKSCREEN_PASSPHRASE_HASH=scrypt$N=16384,r=8,p=1$mysalt123$myhash456 ok',
      forbidden: ['N=16384', 'r=8', 'p=1', 'mysalt123', 'myhash456', '[REDACTED]]'],
      expected: 'CKA_LOCKSCREEN_PASSPHRASE_HASH=[REDACTED] ok',
    },
    {
      name: 'JSON passphraseHash with comma-separated scrypt hash (P1-4A)',
      input: '{"passphraseHash":"scrypt$N=16384,r=8,p=1$mysalt123$myhash456"}',
      forbidden: ['N=16384', 'r=8', 'p=1', 'mysalt123', 'myhash456'],
      expected: '{"passphraseHash":"[REDACTED]"}',
    },
    {
      name: 'Bearer header and JSON-logged authorization',
      input: '{"authorization":"Bearer super-secret-jwt-999"} Authorization: Bearer another-secret-888',
      forbidden: ['super-secret-jwt-999', 'another-secret-888'],
      expected: '[REDACTED]',
    },
    {
      name: 'Basic auth header',
      input: 'Authorization: Basic dXNlcjpzZWNyZXRwYXNz',
      forbidden: ['dXNlcjpzZWNyZXRwYXNz'],
      expected: 'Authorization: Basic [REDACTED]',
    },
    {
      name: 'CKA cookies and Set-Cookie header',
      input: 'cka_unlock=unlockVal123; cka_session=sessVal456; __Host-cka_csrf=csrfVal789 Set-Cookie: cka_session=rawcookie999; HttpOnly',
      forbidden: ['unlockVal123', 'sessVal456', 'csrfVal789', 'rawcookie999'],
      expected: '[REDACTED]',
    },
    {
      name: 'OAuth callback and URL query secrets',
      input: 'GET /api/auth/google/callback?code=4/0AeaSecretCode&access_token=ya29.tok1&refresh_token=1//ref2&client_secret=csSecret3&state=public_state',
      forbidden: ['4/0AeaSecretCode', 'ya29.tok1', '1//ref2', 'csSecret3'],
      expected: 'state=public_state',
    },
    {
      name: 'Compound camelCase and snake_case JSON secret fields with escaped quotes',
      input: JSON.stringify({
        accessToken: 'at-secret-1',
        refresh_token: 'rt-secret-2',
        idToken: 'id-secret-3',
        session_token: 'st-secret-4',
        bearerToken: 'bt-secret-5',
        unlock_token: 'ut-secret-6',
        csrfToken: 'ct-secret-7',
        upstash_token: 'up-secret-8',
        terminalTicket: 'tt-secret-9',
        code_verifier: 'cv-secret-10',
        signingSecret: 'ss-secret-11',
        client_secret: 'cs-secret-12',
        passphraseHash: 'ph-secret-13',
        encryption_key: 'ek-secret-14',
        privateKey: 'pk-secret-15',
        database_url: 'du-secret-16',
        neonDatabaseUrlProduction: 'ndu-secret-17',
        connectionString: 'conn-secret-18',
        passphrase: 'my"quoted"passphrase-19',
        apiKey: 'ak-secret-20',
        signing_secret_v2: 'ssv2-secret-21',
        api_key_v2: 'akv2-secret-22',
        access_token_next: 'atn-secret-23',
        passphrase_hash_v1: 'phv1-secret-24',
        oauth_code: 'oc-secret-25',
      }),
      forbidden: [
        'at-secret-1',
        'rt-secret-2',
        'id-secret-3',
        'st-secret-4',
        'bt-secret-5',
        'ut-secret-6',
        'ct-secret-7',
        'up-secret-8',
        'tt-secret-9',
        'cv-secret-10',
        'ss-secret-11',
        'cs-secret-12',
        'ph-secret-13',
        'ek-secret-14',
        'pk-secret-15',
        'du-secret-16',
        'ndu-secret-17',
        'conn-secret-18',
        'passphrase-19',
        'ak-secret-20',
        'ssv2-secret-21',
        'akv2-secret-22',
        'atn-secret-23',
        'phv1-secret-24',
        'oc-secret-25',
      ],
      expected: '[REDACTED]',
      assertValidJson: true,
    },
    {
      name: 'Grafana glc_/glsa_ and Google GOCSPX- tokens',
      input: 'leaked glc_eyJvIjoiMTIzNDU2Nzg5MCJ9 and glsa_AbCdEfGhIjKlMnOpQr and GOCSPX-AbCdEf123456',
      forbidden: ['eyJvIjoiMTIzNDU2Nzg5MCJ9', 'AbCdEfGhIjKlMnOpQr', 'AbCdEf123456'],
      expected: '[REDACTED]',
    },
    {
      name: 'Telegram Bot API token in /bot<token> URL path (SEC-34-01)',
      input: `fetch failed https://api.telegram.org/bot${telegramTestToken}/sendMessage status=500`,
      forbidden: ['123456789:', 'AAH_testSecretTokenValue_0123456789abcdef'],
      expected: 'https://api.telegram.org/bot[REDACTED_TELEGRAM_TOKEN]/sendMessage',
    },
    {
      name: 'Standalone Telegram Bot API token in log line (SEC-34-01)',
      input: `telegram auth failed for ${telegramTestToken} while polling`,
      forbidden: ['123456789:', 'AAH_testSecretTokenValue_0123456789abcdef'],
      expected: 'telegram auth failed for [REDACTED_TELEGRAM_TOKEN] while polling',
    },
    {
      name: 'Telegram Bot API token ending in trailing hyphen in URL path (SRE P1-2)',
      input: `fetch failed https://api.telegram.org/bot${telegramTrailingHyphenToken}/sendMessage status=500`,
      forbidden: ['123456789:', 'AAH_testSecretTokenValue_0123456789abcde-'],
      expected: 'https://api.telegram.org/bot[REDACTED_TELEGRAM_TOKEN]/sendMessage',
    },
    {
      name: 'Standalone Telegram Bot API token ending in trailing hyphen (SRE P1-2)',
      input: `${telegramTrailingHyphenToken}`,
      forbidden: ['123456789:', 'AAH_testSecretTokenValue_0123456789abcde-'],
      expected: '[REDACTED_TELEGRAM_TOKEN]',
    },
    {
      name: 'Explicit ENV_KEY=value dumps (including Telegram, Jenkins & release-identity secrets, SRE P2-2)',
      input:
        `GRAFANA_API_KEY=gkey999 CKA_METRICS_BEARER_TOKEN=mtok888 CKA_RELEASE_IDENTITY_TOKEN=ridtok777 NEON_DATABASE_URL_PRODUCTION=neonval777 UPSTASH_REDIS_REST_TOKEN_PREVIEW=upval666 GOOGLE_CLIENT_SECRET=gcs555 LOCAL_PREVIEW_HOOK_TOKEN=hook444 TELEGRAM_BOT_TOKEN=${telegramTrailingHyphenToken} TELEGRAM_BRIDGE_HOOK_TOKEN=tghook333 TELEGRAM_CALLBACK_SIGNING_SECRET=tgsign222 JENKINS_APPROVAL_API_TOKEN=jktok111 JENKINS_API_TOKEN=jkapi000 JENKINS_TOKEN=jkgen999`,
      forbidden: [
        'gkey999',
        'mtok888',
        'ridtok777',
        'neonval777',
        'upval666',
        'gcs555',
        'hook444',
        'AAH_testSecretTokenValue_0123456789abcde-',
        'tghook333',
        'tgsign222',
        'jktok111',
        'jkapi000',
        'jkgen999',
        '[REDACTED]]',
      ],
      expected: 'CKA_RELEASE_IDENTITY_TOKEN=[REDACTED]',
    },
  ];

  for (const tc of positiveCases) {
    const out = applyAlloyReplaceStages(tc.input, stages);
    for (const leaked of tc.forbidden) {
      assert.ok(
        !out.includes(leaked),
        `${relPath} failed to redact "${leaked}" in test case "${tc.name}": got ${out}`,
      );
    }
    assert.ok(
      out.includes(tc.expected),
      `${relPath} output missing "${tc.expected}" in test case "${tc.name}": got ${out}`,
    );
    if (tc.assertValidJson) {
      JSON.parse(out);
    }
  }

  const negativeCases = [
    'GET /api/health 200 OK duration_ms=4',
    '{"level":"info","service":"cka-backend","environment":"production","route_group":"labs","status":200}',
    '{"code":"INVALID_DATE","status":400,"message":"Invalid exam date"}',
    'NODE_ENV=production CKA_STORAGE_ADAPTER=neon CKA_METRICS_ENABLED=true',
    '2026-12-18T05:30:00Z INFO jenkins-ci-cd build=42 job=sample status=SUCCESS',
  ];

  for (const benign of negativeCases) {
    const out = applyAlloyReplaceStages(benign, stages);
    assert.equal(
      out,
      benign,
      `${relPath} unexpectedly altered benign log line:\n  in:  ${benign}\n  out: ${out}`,
    );
  }

  if (includeNginx) {
    const combinedPipeline = [...nginxStages, ...stages];
    const nginxAccess =
      '203.0.113.42 - - [18/Dec/2026:03:00:00 +0000] "GET /api/auth/google/callback?code=4/0AeaNginxSecret&state=ok HTTP/1.1" 302 0';
    const outAccess = applyAlloyReplaceStages(nginxAccess, combinedPipeline);
    assert.ok(!outAccess.includes('203.0.113.42'), `Nginx IPv4 not anonymized: ${outAccess}`);
    assert.ok(!outAccess.includes('4/0AeaNginxSecret'), `Nginx OAuth code not redacted: ${outAccess}`);
    assert.ok(outAccess.includes('[REDACTED_IP]'), `Nginx access missing [REDACTED_IP]: ${outAccess}`);
    assert.ok(outAccess.includes('state=ok'), `Nginx benign query param should remain: ${outAccess}`);

    const nginxError =
      '2026/12/18 03:00:00 [error] 123#0: *45 upstream timed out, client: 198.51.100.77, server: cka.example.com';
    const outError = applyAlloyReplaceStages(nginxError, combinedPipeline);
    assert.ok(!outError.includes('198.51.100.77'), `Nginx error client IP not anonymized: ${outError}`);
    assert.ok(outError.includes('client: [REDACTED_IP]'), `Nginx error missing [REDACTED_IP]: ${outError}`);

    const nginxIpv6 =
      '2001:db8::42 - - [18/Dec/2026:03:00:00 +0000] "GET /api/health HTTP/1.1" 200 15';
    const outIpv6 = applyAlloyReplaceStages(nginxIpv6, combinedPipeline);
    assert.ok(!outIpv6.includes('2001:db8::42'), `Nginx IPv6 not anonymized: ${outIpv6}`);
    assert.ok(outIpv6.includes('[REDACTED_IP]'), `Nginx IPv6 missing [REDACTED_IP]: ${outIpv6}`);

    // P1-4C: Dual-stack IPv4-mapped IPv6 (::ffff:203.0.113.42) in both access and error logs.
    const nginxMappedAccess =
      '::ffff:203.0.113.42 - - [18/Dec/2026:03:00:00 +0000] "GET /api/health HTTP/1.1" 200 15';
    const outMappedAccess = applyAlloyReplaceStages(nginxMappedAccess, combinedPipeline);
    assert.ok(!outMappedAccess.includes('203.0.113.42'), `Nginx ::ffff: IPv4 leaked: ${outMappedAccess}`);
    assert.ok(!outMappedAccess.includes('.0.113.42'), `Nginx ::ffff: tail leaked: ${outMappedAccess}`);
    assert.ok(
      outMappedAccess.startsWith('[REDACTED_IP] - - '),
      `Nginx ::ffff: access log unexpected output: ${outMappedAccess}`,
    );

    const nginxMappedError =
      '2026/12/18 03:00:00 [error] 123#0: *45 upstream timed out, client: ::ffff:203.0.113.42, server: cka.example.com';
    const outMappedError = applyAlloyReplaceStages(nginxMappedError, combinedPipeline);
    assert.ok(!outMappedError.includes('203.0.113.42'), `Nginx error ::ffff: IPv4 leaked: ${outMappedError}`);
    assert.ok(!outMappedError.includes('.0.113.42'), `Nginx error ::ffff: tail leaked: ${outMappedError}`);
    assert.ok(
      outMappedError.includes('client: [REDACTED_IP], server: cka.example.com'),
      `Nginx error ::ffff: unexpected output: ${outMappedError}`,
    );
  }
}

// 1. Validate Grafana dashboard JSON
{
  const relPath = 'infra/grafana/dashboards/cka-simulator-overview.json';
  const raw = readText(relPath);
  assertNoHardcodedSecrets(relPath, raw);

  const dashboard = JSON.parse(raw);
  assert.equal(dashboard.schemaVersion, 39, 'Dashboard schemaVersion must be 39');
  assert.equal(dashboard.uid, 'cka-simulator-overview', 'Dashboard UID mismatch');
  assert.equal(
    dashboard.title,
    'CKA Simulator — All-Environment Overview',
    'Dashboard title mismatch',
  );

  const vars = dashboard.templating?.list ?? [];
  const envVar = vars.find((v) => v.name === 'environment');
  assert.ok(envVar, 'Dashboard must define $environment template variable');
  assert.equal(envVar.includeAll, true, '$environment variable must include All option');
  for (const envName of ['local', 'preview', 'production']) {
    assert.ok(
      String(envVar.query ?? '').includes(envName),
      `$environment variable must include ${envName}`,
    );
  }
  assert.ok(
    !vars.some((v) => v.name === 'env'),
    'Dashboard must use $environment (not legacy $env)',
  );
  assert.ok(
    vars.some((v) => v.name === 'DS_PROMETHEUS' && v.type === 'datasource'),
    'Dashboard must define DS_PROMETHEUS datasource variable',
  );
  assert.ok(
    vars.some((v) => v.name === 'DS_LOKI' && v.type === 'datasource'),
    'Dashboard must define DS_LOKI datasource variable',
  );

  const panels = dashboard.panels ?? [];
  assert.ok(panels.length >= 8, `Expected at least 8 panels, found ${panels.length}`);
  const exprList = panels.flatMap((p) => (p.targets ?? []).map((t) => String(t.expr ?? '')));
  const allExprs = exprList.join('\n');

  const requiredQueries = [
    'up{service_name="cka-backend", environment=~"$environment"}',
    'cka_http_requests_total',
    'histogram_quantile(0.95',
    'cka_http_request_duration_seconds_bucket',
    'process_resident_memory_bytes',
    'cka_neon_pool_initialized',
    'cka_lockscreen_unlock_total',
    'cka_lab_provision_total',
    '{service_name=~"cka-backend|cka-web|cka-nginx|jenkins-ci-cd", environment=~"$environment"}',
  ];
  for (const needle of requiredQueries) {
    assert.ok(allExprs.includes(needle), `Dashboard panels missing expected query fragment: ${needle}`);
  }

  // QA P1-3: every rate()/increase() query in the dashboard must use [$__rate_interval].
  for (const expr of exprList) {
    if (/\b(?:rate|increase)\(/.test(expr)) {
      assert.ok(
        expr.includes('[$__rate_interval]'),
        `Dashboard rate/increase query must use [$__rate_interval]: ${expr}`,
      );
      assert.doesNotMatch(
        expr,
        /\[5m\]/,
        `Dashboard rate/increase query must not hardcode [5m] (breaks 300s Preview scrapes): ${expr}`,
      );
    }
  }

  assert.doesNotMatch(
    raw,
    /(?:\$env\b|\benv=~|\benv="|\{\{env\}\}|by\s*\([^)]*\benv\b)/,
    'Dashboard must standardize strictly on environment / $environment (never env / $env)',
  );
  assert.ok(
    panels.some((p) => p.type === 'logs' && p.datasource?.uid === '${DS_LOKI}'),
    'Dashboard must include a Loki logs panel bound to ${DS_LOKI}',
  );
}

// 2. Validate Grafana Unified Alerting rules YAML
{
  const relPath = 'infra/grafana/alerts/cka-simulator-alerts.yaml';
  const raw = readText(relPath);
  assertNoHardcodedSecrets(relPath, raw);

  assert.match(raw, /^apiVersion:\s*1\b/m, 'Alerts YAML must declare apiVersion: 1');
  const requiredRules = [
    'CKAApiDown',
    'CKAHigh5xxErrorRate',
    'CKAHighMemoryUsage',
    'CKALockscreenRateLimitSpike',
    'CKAKindProvisionFailures',
    'CKANeonIdleWakeRegression',
  ];
  for (const ruleTitle of requiredRules) {
    assert.match(
      raw,
      new RegExp(`title:\\s*${ruleTitle}\\b`),
      `Alerts YAML missing required rule: ${ruleTitle}`,
    );
  }
  const runbookMatches = raw.match(/^\s+runbook:/gm) ?? [];
  assert.equal(runbookMatches.length, 6, 'All 6 alert rules must include a runbook annotation');
  const severityMatches = raw.match(/^\s+severity:\s*(?:critical|warning)\b/gm) ?? [];
  assert.equal(severityMatches.length, 6, 'All 6 alert rules must declare critical or warning severity');

  // QA P1-1 & CBB-49: CKANeonIdleWakeRegression must use `unless` against cumulative
  // cka_http_requests_total (excluding health|metrics|static_spa|not_found), never absent()
  // or a rolling increase(...[15m]) window against the process-lifetime pool latch.
  assert.ok(
    raw.includes(
      '(max by (environment) (cka_neon_pool_initialized{environment=~"preview|production"}) == 1) unless (sum by (environment) (cka_http_requests_total{route_group!~"health|metrics|static_spa|not_found", environment=~"preview|production"}) > 0)',
    ),
    'CKANeonIdleWakeRegression must use unless-based cumulative counter guard excluding not_found',
  );
  assert.doesNotMatch(
    raw,
    /increase\(cka_http_requests_total\{[^}]*route_group!~[^}]*\}\[\d+[smhd]\]\)/,
    'CKANeonIdleWakeRegression must not compare latched cka_neon_pool_initialized against a rolling increase() window',
  );
  assert.doesNotMatch(raw, /\babsent\(/, 'Alerts YAML must not use absent() in CKANeonIdleWakeRegression');

  // QA P1-3: Zero preview-covering alert rules may use [5m] on rate()/increase().
  assert.doesNotMatch(
    raw,
    /(?:rate|increase)\([^)]+\[5m\]\)/,
    'Preview-covering alert rules must not use [5m] range selectors on rate()/increase()',
  );

  assert.doesNotMatch(
    raw,
    /(?:\benv=~|\benv="|\benv:\s|by\s*\([^)]*\benv\b)/,
    'Alerts YAML must standardize strictly on environment label (never env)',
  );
}

// 3. Validate Grafana provisioning files (QA P2-1: query base URLs, never /push)
{
  const dsPath = 'infra/grafana/provisioning/datasources/grafana-cloud.yaml';
  const dsRaw = readText(dsPath);
  assertNoHardcodedSecrets(dsPath, dsRaw);
  assert.match(dsRaw, /^apiVersion:\s*1\b/m);
  for (const envPlaceholder of [
    '${GRAFANA_PROMETHEUS_QUERY_URL}',
    '${GRAFANA_PROMETHEUS_USER}',
    '${GRAFANA_LOKI_QUERY_URL}',
    '${GRAFANA_LOKI_USER}',
    '${GRAFANA_API_KEY}',
  ]) {
    assert.ok(dsRaw.includes(envPlaceholder), `Datasources YAML missing placeholder ${envPlaceholder}`);
  }
  const urlLines = dsRaw.match(/^\s*url:\s*.+$/gm) ?? [];
  assert.equal(urlLines.length, 2, 'Datasources YAML must define 2 datasource URLs');
  for (const line of urlLines) {
    assert.doesNotMatch(
      line,
      /\/push\b|GRAFANA_(?:PROMETHEUS|LOKI)_URL\}/,
      `Datasource provisioning URL must use query base URL, never /push ingestion endpoint: ${line}`,
    );
  }

  const dashPath = 'infra/grafana/provisioning/dashboards/dashboards.yaml';
  const dashRaw = readText(dashPath);
  assertNoHardcodedSecrets(dashPath, dashRaw);
  assert.match(dashRaw, /^apiVersion:\s*1\b/m);
  assert.match(dashRaw, /allowUiUpdates:\s*false/);
}

// 4. Validate grafana-docker-compose.yaml
{
  const relPath = 'grafana-docker-compose.yaml';
  const raw = readText(relPath);
  assertNoHardcodedSecrets(relPath, raw);

  assert.match(
    raw,
    /image:\s*grafana\/alloy:v\d+\.\d+\.\d+\b/,
    'Alloy image must be pinned to an explicit release tag (grafana/alloy:vX.Y.Z)',
  );
  assert.doesNotMatch(raw, /grafana\/alloy:latest\b/, 'Alloy image must NEVER use :latest');
  assert.match(
    raw,
    /"127\.0\.0\.1:12345:12345"/,
    'Alloy UI/HTTP port must be bound strictly to loopback 127.0.0.1:12345:12345',
  );
  assert.doesNotMatch(
    raw,
    /["']?0\.0\.0\.0:12345:12345["']?/,
    'Alloy host port binding must never expose 0.0.0.0',
  );
  assert.match(raw, /mem_limit:\s*192m\b/, 'Alloy compose service must set mem_limit: 192m');
  assert.match(
    raw,
    /host\.docker\.internal:host-gateway/,
    'Alloy compose service must configure host.docker.internal:host-gateway',
  );
  assert.ok(
    raw.includes('CKA_PREVIEW_METRICS_BEARER_TOKEN'),
    'grafana-docker-compose.yaml must pass CKA_PREVIEW_METRICS_BEARER_TOKEN',
  );
  for (const mount of [
    './alloy-config.alloy:/etc/alloy/config.alloy:ro',
    './.cka/logs:/var/log/cka-simulator:ro',
    '/var/run/docker.sock:/var/run/docker.sock:ro',
    'alloy-data:/var/lib/alloy/data',
  ]) {
    assert.ok(raw.includes(mount), `grafana-docker-compose.yaml missing mount: ${mount}`);
  }
}

// 5. Validate alloy-config.alloy (local) and infra/grafana/ec2/alloy-production.alloy (EC2)
function assertCommonAlloyHardening(relPath, raw) {
  assertNoHardcodedSecrets(relPath, raw);
  assert.ok(
    raw.includes('loki.process "sanitize_and_drop_stale"'),
    `${relPath} must define loki.process "sanitize_and_drop_stale"`,
  );
  assert.match(raw, /older_than\s*=\s*"167h"/, `${relPath} must drop logs older than 167h`);
  assert.match(
    raw,
    /drop_counter_reason\s*=\s*"too_old_for_loki_retention"/,
    `${relPath} must set drop_counter_reason = "too_old_for_loki_retention"`,
  );

  // QA P3-1: drop duplicate exported_environment before remote_write.
  assert.ok(
    raw.includes('prometheus.relabel "drop_exported_environment"'),
    `${relPath} must define prometheus.relabel "drop_exported_environment"`,
  );
  assert.match(raw, /action\s*=\s*"labeldrop"/, `${relPath} must drop exported_environment with labeldrop`);
  assert.match(raw, /regex\s*=\s*"\^exported_environment\$"/, `${relPath} must match ^exported_environment$`);

  assert.ok(
    raw.includes('coalesce(sys.env("GRAFANA_PROMETHEUS_URL")'),
    `${relPath} must guard GRAFANA_PROMETHEUS_URL with coalesce(sys.env(...), noop)`,
  );
  assert.match(raw, /max_samples_per_send\s*=\s*500/, `${relPath} must bound max_samples_per_send`);
  assert.match(raw, /capacity\s*=\s*2500/, `${relPath} must bound queue_config capacity`);
  assert.ok(
    raw.includes('(?:\\bbot|[^A-Za-z0-9_-]|^)([0-9]{6,15}:[A-Za-z0-9_-]{30,60})') &&
      raw.includes('[REDACTED_TELEGRAM_TOKEN]'),
    `${relPath} must include Go-RE2-safe SEC-34-01 / SRE P1-2 Telegram Bot token pre-egress stage.replace rule`,
  );
  assert.ok(
    raw.includes('TELEGRAM_(?:BOT_TOKEN|BRIDGE_HOOK_TOKEN|CALLBACK_SIGNING_SECRET)') &&
      raw.includes('JENKINS_(?:APPROVAL_API_TOKEN|API_TOKEN|TOKEN)'),
    `${relPath} must redact Telegram & Jenkins bridge ENV_KEY=value dumps (SRE P2-2)`,
  );
}

{
  const relPath = 'alloy-config.alloy';
  const raw = readText(relPath);
  assertCommonAlloyHardening(relPath, raw);

  const stages = extractReplaceStages(raw, 'sanitize_and_drop_stale');
  runRedactionTestSuite(relPath, stages);

  assert.ok(
    raw.includes('^/(jenkins-ci-cd|cka-simulator.*|cka-.*)$'),
    'alloy-config.alloy must allowlist Docker containers matching ^/(jenkins-ci-cd|cka-simulator.*|cka-.*)$',
  );
  assert.match(raw, /action\s*=\s*"keep"/, 'alloy-config.alloy must use action = "keep" for Docker allowlist');
  assert.ok(raw.includes('/var/log/cka-simulator/backend.log'), 'alloy-config.alloy must tail native backend.log');
  assert.ok(raw.includes('/var/log/cka-simulator/web.log'), 'alloy-config.alloy must tail native web.log');
  assert.ok(raw.includes('host.docker.internal:5174'), 'alloy-config.alloy must scrape local backend metrics');
  assert.match(raw, /scrape_interval\s*=\s*"30s"/, 'Local backend scrape interval must be 30s');
  assert.ok(raw.includes('cka-sigma.vercel.app'), 'alloy-config.alloy must include optional preview scrape target');
  assert.match(raw, /scrape_interval\s*=\s*"300s"/, 'Preview scrape interval must be 300s to protect budgets');
  assert.ok(
    raw.includes('coalesce(sys.env("CKA_PREVIEW_METRICS_BEARER_TOKEN"), sys.env("CKA_METRICS_BEARER_TOKEN"))'),
    'Preview scrape must prefer CKA_PREVIEW_METRICS_BEARER_TOKEN with fallback to CKA_METRICS_BEARER_TOKEN',
  );
  assert.match(raw, /target_label\s*=\s*"environment"/, 'Docker container relabel must set target_label = "environment"');
  assert.match(raw, /environment\s*=\s*"local"/, 'Native log targets must label environment = "local"');
  assert.match(raw, /"environment"\s*=\s*"local"/, 'Local metrics scrape must label environment = "local"');
  assert.match(raw, /"environment"\s*=\s*"preview"/, 'Preview metrics scrape must label environment = "preview"');
  assert.doesNotMatch(
    raw,
    /(?:target_label\s*=\s*"env"|\b"env"\s*=|^\s*env\s*=)/m,
    'alloy-config.alloy must standardize strictly on environment label (never env)',
  );
}

{
  const relPath = 'infra/grafana/ec2/alloy-production.alloy';
  const raw = readText(relPath);
  assertCommonAlloyHardening(relPath, raw);

  const stages = extractReplaceStages(raw, 'sanitize_and_drop_stale');
  const nginxStages = extractReplaceStages(raw, 'anonymize_nginx_ip');
  runRedactionTestSuite(relPath, stages, { includeNginx: true, nginxStages });
  {
    const outRid = applyAlloyReplaceStages('RELEASE_IDENTITY_TOKEN=ridraw999 ok', stages);
    assert.ok(!outRid.includes('ridraw999'), `alloy-production.alloy failed to redact RELEASE_IDENTITY_TOKEN: ${outRid}`);
    assert.equal(outRid, 'RELEASE_IDENTITY_TOKEN=[REDACTED] ok');
  }

  assert.ok(raw.includes('loki.source.journal'), 'alloy-production.alloy must tail systemd journal');
  assert.ok(
    raw.includes('_SYSTEMD_UNIT=cka-simulator.service'),
    'alloy-production.alloy must filter journal to cka-simulator.service',
  );
  assert.ok(raw.includes('/var/log/nginx/access.log'), 'alloy-production.alloy must tail Nginx access.log');
  assert.ok(raw.includes('/var/log/nginx/error.log'), 'alloy-production.alloy must tail Nginx error.log');
  assert.match(raw, /service_name\s*=\s*"cka-nginx"/, 'alloy-production.alloy must label Nginx logs cka-nginx');
  assert.match(raw, /environment\s*=\s*"production"/, 'alloy-production.alloy must label logs environment = "production"');
  assert.ok(raw.includes('127.0.0.1:5174'), 'alloy-production.alloy must scrape loopback 127.0.0.1:5174');
  assert.match(raw, /scrape_interval\s*=\s*"60s"/, 'Production scrape interval must be 60s');
  assert.match(raw, /"environment"\s*=\s*"production"/, 'Production metrics scrape must label environment = "production"');
  assert.doesNotMatch(
    raw,
    /(?:target_label\s*=\s*"env"|\b"env"\s*=|^\s*env\s*=)/m,
    'alloy-production.alloy must standardize strictly on environment label (never env)',
  );
}

// 6. Validate EC2 systemd unit & installer script (QA P1-2 + SEC-33-01b + SEC-33-03)
{
  const unitPath = 'infra/grafana/ec2/cka-alloy.service';
  const unitRaw = readText(unitPath);
  assertNoHardcodedSecrets(unitPath, unitRaw);

  for (const directive of [
    'User=alloy',
    'SupplementaryGroups=systemd-journal adm',
    'Requires=cka-alloy-ssm-secrets.service cka-imds-isolation.service',
    'PartOf=cka-alloy-ssm-secrets.service',
    'MemoryHigh=96M',
    'MemoryMax=128M',
    'CPUQuota=15%',
    'NoNewPrivileges=true',
    'ProtectSystem=strict',
    'ProtectHome=true',
    'EnvironmentFile=/run/cka-alloy/alloy.env',
    '--server.http.listen-addr=127.0.0.1:12345',
    'ReadOnlyPaths=/etc/cka-alloy -/var/log/journal -/run/log/journal -/var/log/nginx',
  ]) {
    assert.ok(unitRaw.includes(directive), `cka-alloy.service missing required directive: ${directive}`);
  }
  assert.match(
    unitRaw,
    /^After=.*cka-alloy-ssm-secrets\.service/m,
    'cka-alloy.service must order After=cka-alloy-ssm-secrets.service to prevent ENOENT before tmpfs render',
  );
  assert.match(
    unitRaw,
    /^After=.*cka-imds-isolation\.service/m,
    'cka-alloy.service must order After=cka-imds-isolation.service so IMDS block is active before startup',
  );
  assert.doesNotMatch(
    unitRaw,
    /EnvironmentFile=\/etc\/cka-alloy\/alloy\.env/,
    'cka-alloy.service must NEVER load persistent plaintext secrets from /etc/cka-alloy/alloy.env',
  );

  const installerPath = 'infra/grafana/ec2/install-alloy-systemd.sh';
  const installerRaw = readText(installerPath);
  assertNoHardcodedSecrets(installerPath, installerRaw);

  assert.match(installerRaw, /ALLOY_PINNED_VERSION=.*1\.11\.2-1/, 'Installer must pin explicit Alloy version');
  assert.match(
    installerRaw,
    /GRAFANA_GPG_FINGERPRINT=.*B53AE77BADB630A683046005963FA27710458545/,
    'Installer must pin official Grafana APT GPG fingerprint',
  );
  assert.match(
    installerRaw,
    /gpg --show-keys --with-colons/,
    'Installer must verify GPG fingerprint via gpg --show-keys --with-colons',
  );
  assert.match(
    installerRaw,
    /ENV_FILE="\/run\/cka-alloy\/alloy\.env"/,
    'Installer must target tmpfs /run/cka-alloy/alloy.env',
  );
  assert.match(
    installerRaw,
    /cka-alloy-ssm-secrets\.service/,
    'Installer must install and enable cka-alloy-ssm-secrets.service',
  );
  assert.match(
    installerRaw,
    /"400:0:0"/,
    'Installer must verify 0400 root:root on rendered /run/cka-alloy/alloy.env',
  );
  assert.doesNotMatch(
    installerRaw,
    /cat\s*>"\$ENV_FILE"|cat\s*>"\/etc\/cka-alloy\/alloy\.env"/,
    'Installer must never write plaintext secret templates to EBS',
  );
  assert.doesNotMatch(installerRaw, /\bufw\s+allow\b/, 'Installer must never run ufw allow');
  assert.doesNotMatch(
    installerRaw,
    /authorize-security-group-ingress/,
    'Installer must never open EC2 security group ingress',
  );
}

// 7. Validate .env.example (SEC-33-02) & run.sh observability additions
{
  const envRaw = readText('.env.example');
  assertNoHardcodedSecrets('.env.example', envRaw);
  assert.match(envRaw, /^CKA_TOKEN_ENCRYPTION_KEY=/m, '.env.example must keep CKA_TOKEN_ENCRYPTION_KEY=');
  assert.match(envRaw, /^CKA_ALLOWED_ORIGINS=/m, '.env.example must keep CKA_ALLOWED_ORIGINS=');
  assert.match(envRaw, /^CKA_METRICS_ENABLED=true$/m, '.env.example must set CKA_METRICS_ENABLED=true');

  // SEC-33-02: Optional bearer token / API key placeholders must NOT be uncommented empty exports.
  assert.doesNotMatch(
    envRaw,
    /^CKA_METRICS_BEARER_TOKEN=\s*$/m,
    '.env.example must not export empty CKA_METRICS_BEARER_TOKEN= (breaks strict startup validation)',
  );
  assert.doesNotMatch(
    envRaw,
    /^CKA_PREVIEW_METRICS_BEARER_TOKEN=\s*$/m,
    '.env.example must not export empty CKA_PREVIEW_METRICS_BEARER_TOKEN=',
  );
  assert.doesNotMatch(
    envRaw,
    /^GRAFANA_API_KEY=\s*$/m,
    '.env.example must not export empty GRAFANA_API_KEY=',
  );

  for (const commentedKey of [
    '# GRAFANA_LOKI_URL=',
    '# GRAFANA_LOKI_USER=',
    '# GRAFANA_PROMETHEUS_URL=',
    '# GRAFANA_PROMETHEUS_USER=',
    '# GRAFANA_API_KEY=',
    '# GRAFANA_PROMETHEUS_QUERY_URL=',
    '# GRAFANA_LOKI_QUERY_URL=',
    '# CKA_METRICS_BEARER_TOKEN=',
    '# CKA_PREVIEW_METRICS_BEARER_TOKEN=',
  ]) {
    assert.ok(envRaw.includes(commentedKey), `.env.example missing documented placeholder: ${commentedKey}`);
  }

  const runRaw = readText('run.sh');
  assert.ok(runRaw.includes('mkdir -p "$LOG_DIR"'), 'run.sh must create .cka/logs directory');
  assert.ok(runRaw.includes('chmod 700 "$LOG_DIR"'), 'run.sh must restrict .cka/logs with chmod 700');
  assert.ok(runRaw.includes('backend.log'), 'run.sh must tee backend logs');
  assert.ok(runRaw.includes('web.log'), 'run.sh must tee web logs');
}

console.log(
  'All Grafana Cloud observability configs, redaction tests, dashboard, alerts, and EC2 Alloy hardening checks passed.',
);
