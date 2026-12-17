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
  // Reject real Grafana Cloud tokens (allowing the redaction regex literal glc_[A-Za-z0-9+/=_-]+ and glc_[REDACTED]).
  const realGlcToken = /glc_(?!\[(?:A-Za-z0-9\+\/=_-|REDACTED)\])[A-Za-z0-9+/=_-]{12,}/;
  assert.doesNotMatch(content, realGlcToken, `Potential hardcoded Grafana API key in ${relPath}`);
  assert.doesNotMatch(
    content,
    /https:\/\/(?:logs|prometheus)-prod-[^\s"'`]+/,
    `Potential hardcoded Grafana Cloud tenant URL in ${relPath}`,
  );
  assert.doesNotMatch(
    content,
    /postgres(?:ql)?:\/\/[^/\s"'`]+:[^@\s"'`]+@/,
    `Potential hardcoded Postgres credentials in ${relPath}`,
  );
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
  const allExprs = panels.flatMap((p) => (p.targets ?? []).map((t) => String(t.expr ?? ''))).join('\n');

  const requiredQueries = [
    'up{service_name="cka-backend", environment=~"$environment"}',
    'cka_http_requests_total',
    'histogram_quantile(0.95',
    'cka_http_request_duration_seconds_bucket',
    'process_resident_memory_bytes',
    'cka_neon_pool_initialized',
    'cka_lockscreen_unlock_total',
    'cka_lab_provision_total',
    '{service_name=~"cka-backend|cka-web|jenkins-ci-cd", environment=~"$environment"}',
  ];
  for (const needle of requiredQueries) {
    assert.ok(allExprs.includes(needle), `Dashboard panels missing expected query fragment: ${needle}`);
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
  assert.doesNotMatch(
    raw,
    /(?:\benv=~|\benv="|\benv:\s|by\s*\([^)]*\benv\b)/,
    'Alerts YAML must standardize strictly on environment label (never env)',
  );
}

// 3. Validate Grafana provisioning files
{
  const dsPath = 'infra/grafana/provisioning/datasources/grafana-cloud.yaml';
  const dsRaw = readText(dsPath);
  assertNoHardcodedSecrets(dsPath, dsRaw);
  assert.match(dsRaw, /^apiVersion:\s*1\b/m);
  for (const envPlaceholder of [
    '${GRAFANA_PROMETHEUS_URL}',
    '${GRAFANA_PROMETHEUS_USER}',
    '${GRAFANA_LOKI_URL}',
    '${GRAFANA_LOKI_USER}',
    '${GRAFANA_API_KEY}',
  ]) {
    assert.ok(dsRaw.includes(envPlaceholder), `Datasources YAML missing placeholder ${envPlaceholder}`);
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

  // Verify all 5 required redaction stages exist
  const redactionFragments = [
    'Authorization:\\s*Bearer\\s+',
    'cka_session|cka_lockscreen',
    'postgres(?:ql)?://',
    'passphrase|password|token|secret|apiKey|api_key',
    'glc_[A-Za-z0-9+/=_-]+',
  ];
  for (const frag of redactionFragments) {
    assert.ok(raw.includes(frag), `${relPath} missing redaction rule fragment: ${frag}`);
  }

  assert.ok(
    raw.includes('coalesce(sys.env("GRAFANA_PROMETHEUS_URL")'),
    `${relPath} must guard GRAFANA_PROMETHEUS_URL with coalesce(sys.env(...), noop)`,
  );
  assert.match(raw, /max_samples_per_send\s*=\s*500/, `${relPath} must bound max_samples_per_send`);
  assert.match(raw, /capacity\s*=\s*2500/, `${relPath} must bound queue_config capacity`);
}

{
  const relPath = 'alloy-config.alloy';
  const raw = readText(relPath);
  assertCommonAlloyHardening(relPath, raw);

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

  assert.ok(raw.includes('loki.source.journal'), 'alloy-production.alloy must tail systemd journal');
  assert.ok(
    raw.includes('_SYSTEMD_UNIT=cka-simulator.service'),
    'alloy-production.alloy must filter journal to cka-simulator.service',
  );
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

// 6. Validate EC2 systemd unit & installer script
{
  const unitPath = 'infra/grafana/ec2/cka-alloy.service';
  const unitRaw = readText(unitPath);
  assertNoHardcodedSecrets(unitPath, unitRaw);

  for (const directive of [
    'User=alloy',
    'MemoryHigh=96M',
    'MemoryMax=128M',
    'CPUQuota=15%',
    'NoNewPrivileges=true',
    'ProtectSystem=strict',
    'ProtectHome=true',
    'EnvironmentFile=/etc/cka-alloy/alloy.env',
    '--server.http.listen-addr=127.0.0.1:12345',
  ]) {
    assert.ok(unitRaw.includes(directive), `cka-alloy.service missing required directive: ${directive}`);
  }

  const installerPath = 'infra/grafana/ec2/install-alloy-systemd.sh';
  const installerRaw = readText(installerPath);
  assertNoHardcodedSecrets(installerPath, installerRaw);

  assert.match(installerRaw, /ALLOY_PINNED_VERSION=.*1\.11\.2-1/, 'Installer must pin explicit Alloy version');
  assert.match(installerRaw, /chmod 0600 "\$ENV_FILE"/, 'Installer must enforce 0600 permissions on alloy.env');
  assert.doesNotMatch(installerRaw, /\bufw\s+allow\b/, 'Installer must never run ufw allow');
  assert.doesNotMatch(
    installerRaw,
    /authorize-security-group-ingress/,
    'Installer must never open EC2 security group ingress',
  );
}

// 7. Validate .env.example & run.sh observability additions
{
  const envRaw = readText('.env.example');
  assertNoHardcodedSecrets('.env.example', envRaw);
  for (const key of [
    'CKA_TOKEN_ENCRYPTION_KEY=',
    'CKA_ALLOWED_ORIGINS=',
    'GRAFANA_LOKI_URL=',
    'GRAFANA_LOKI_USER=',
    'GRAFANA_PROMETHEUS_URL=',
    'GRAFANA_PROMETHEUS_USER=',
    'GRAFANA_API_KEY=',
    'CKA_METRICS_ENABLED=true',
    'CKA_METRICS_BEARER_TOKEN=',
    'CKA_PREVIEW_METRICS_BEARER_TOKEN=',
  ]) {
    assert.ok(envRaw.includes(key), `.env.example missing expected key: ${key}`);
  }

  const runRaw = readText('run.sh');
  assert.ok(runRaw.includes('mkdir -p "$LOG_DIR"'), 'run.sh must create .cka/logs directory');
  assert.ok(runRaw.includes('chmod 700 "$LOG_DIR"'), 'run.sh must restrict .cka/logs with chmod 700');
  assert.ok(runRaw.includes('backend.log'), 'run.sh must tee backend logs');
  assert.ok(runRaw.includes('web.log'), 'run.sh must tee web logs');
}

console.log('All Grafana Cloud observability configs, dashboard, alerts, and EC2 Alloy hardening checks passed.');
