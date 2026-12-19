#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_JENKINS_BASE_URL = 'http://127.0.0.1:8080';
export const DEFAULT_JOB_NAME = 'prod-ssm-refresh';
export const DEFAULT_JOB_DISPLAY_NAME = 'Production AWS SSM Refresh';
export const DEFAULT_SCM_REPO_URL = 'https://github.com/albaragista/cka-simulator';
export const DEFAULT_SCM_BRANCH = 'development';
export const DEFAULT_SCRIPT_PATH = 'ci/Jenkinsfile.ssm-refresh';
export const WORKFLOW_JOB_CLASS = 'org.jenkinsci.plugins.workflow.job.WorkflowJob';
export const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const JOB_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const BRANCH_NAME_RE = /^[A-Za-z0-9._/-]{1,128}$/;
const CRED_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SCRIPT_PATH_RE = /^[A-Za-z0-9._/-]{1,128}$/;

export function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function validateLoopbackJenkinsUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('Jenkins base URL is required.');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Jenkins base URL is not a valid URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Jenkins base URL must use http:// or https://.');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Jenkins base URL must not contain embedded credentials, query strings, or fragments.');
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Refusing non-loopback Jenkins host '${parsed.hostname}'. Only localhost/127.0.0.1/::1 is allowed.`);
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${normalizedPath}`;
}

export function validateScmRepoUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('SCM repository URL is required.');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('SCM repository URL is not a valid URL.');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('SCM repository URL must be a clean https:// URL without credentials, query, or fragment.');
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function validateJobName(jobName) {
  const value = String(jobName ?? '').trim();
  if (!JOB_NAME_RE.test(value) || value === '.' || value === '..') {
    throw new Error(`Invalid Jenkins job name '${value}'.`);
  }
  if (value === 'sample') {
    throw new Error(
      "Refusing to target Jenkins job 'sample': prod-ssm-refresh provisioner must never overwrite the PR/branch pipeline job 'sample'.",
    );
  }
  return value;
}

export function validateBranchName(branch) {
  const value = String(branch ?? '').trim();
  if (!BRANCH_NAME_RE.test(value) || value.includes('..') || value.startsWith('/') || value.endsWith('/')) {
    throw new Error(`Invalid Git branch name '${value}'.`);
  }
  return value;
}

export function validateScriptPath(scriptPath) {
  const value = String(scriptPath ?? '').trim();
  if (!SCRIPT_PATH_RE.test(value) || value.includes('..') || value.startsWith('/')) {
    throw new Error(`Invalid Jenkinsfile scriptPath '${value}'.`);
  }
  return value;
}

export function validateCredentialsId(credId) {
  if (credId == null || String(credId).trim() === '') {
    return '';
  }
  const value = String(credId).trim();
  if (!CRED_ID_RE.test(value)) {
    throw new Error(`Invalid Jenkins Git credentialsId '${value}'.`);
  }
  return value;
}

export function parseDotEnv(rawText) {
  const out = {};
  for (const rawLine of String(rawText ?? '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) {
      continue;
    }
    const key = match[1];
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

export function loadEnvFile(envFilePath) {
  if (!envFilePath || !fs.existsSync(envFilePath)) {
    return {};
  }
  return parseDotEnv(fs.readFileSync(envFilePath, 'utf8'));
}

export function buildJobConfigXml({
  displayName = DEFAULT_JOB_DISPLAY_NAME,
  description = 'Refresh Production AWS SSM Parameter Store secrets (/cka-simulator/production/*) into EC2 tmpfs and restart selected systemd service(s) on demand.',
  repoUrl = DEFAULT_SCM_REPO_URL,
  branch = DEFAULT_SCM_BRANCH,
  gitCredentialsId = '',
  scriptPath = DEFAULT_SCRIPT_PATH,
} = {}) {
  const safeRepoUrl = validateScmRepoUrl(repoUrl);
  const safeBranch = validateBranchName(branch);
  const safeScriptPath = validateScriptPath(scriptPath);
  const safeCredId = validateCredentialsId(gitCredentialsId);

  const credentialsLine = safeCredId
    ? `\n          <credentialsId>${escapeXml(safeCredId)}</credentialsId>`
    : '';

  return `<?xml version='1.1' encoding='UTF-8'?>
<flow-definition plugin="workflow-job">
  <actions/>
  <description>${escapeXml(description)}</description>
  <displayName>${escapeXml(displayName)}</displayName>
  <keepDependencies>false</keepDependencies>
  <properties>
    <jenkins.model.BuildDiscarderProperty>
      <strategy class="hudson.tasks.LogRotator">
        <daysToKeep>-1</daysToKeep>
        <numToKeep>30</numToKeep>
        <artifactDaysToKeep>-1</artifactDaysToKeep>
        <artifactNumToKeep>-1</artifactNumToKeep>
        <removeLastBuild>false</removeLastBuild>
      </strategy>
    </jenkins.model.BuildDiscarderProperty>
    <org.jenkinsci.plugins.workflow.job.properties.DisableConcurrentBuildsJobProperty>
      <abortPrevious>false</abortPrevious>
    </org.jenkinsci.plugins.workflow.job.properties.DisableConcurrentBuildsJobProperty>
    <hudson.model.ParametersDefinitionProperty>
      <parameterDefinitions>
        <hudson.model.ChoiceParameterDefinition>
          <name>TARGET</name>
          <description>Which EC2 systemd service(s) to refresh from AWS SSM Parameter Store (/cka-simulator/production/*) and restart</description>
          <choices class="java.util.Arrays$ArrayList">
            <a class="string-array">
              <string>all</string>
              <string>cka-simulator</string>
              <string>cka-alloy</string>
            </a>
          </choices>
        </hudson.model.ChoiceParameterDefinition>
        <hudson.model.ChoiceParameterDefinition>
          <name>SSM_TRANSPORT</name>
          <description>SSM transport mode: auto (try AWS-RunShellScript, fall back to AWS-StartSSHSession strictly on pre-execution AccessDenied), send-command, or ssh-session</description>
          <choices class="java.util.Arrays$ArrayList">
            <a class="string-array">
              <string>auto</string>
              <string>send-command</string>
              <string>ssh-session</string>
            </a>
          </choices>
        </hudson.model.ChoiceParameterDefinition>
        <hudson.model.BooleanParameterDefinition>
          <name>CONFIRM_PROD_RESTART</name>
          <description>Confirm rolling restart of selected Production service(s) after zero-downtime SSM pre-validation</description>
          <defaultValue>true</defaultValue>
        </hudson.model.BooleanParameterDefinition>
        <hudson.model.StringParameterDefinition>
          <name>REASON</name>
          <description>Short audit note for Jenkins build history (no secrets)</description>
          <defaultValue>Manual AWS SSM env refresh</defaultValue>
          <trim>false</trim>
        </hudson.model.StringParameterDefinition>
      </parameterDefinitions>
    </hudson.model.ParametersDefinitionProperty>
  </properties>
  <definition class="org.jenkinsci.plugins.workflow.cps.CpsScmFlowDefinition" plugin="workflow-cps">
    <scm class="hudson.plugins.git.GitSCM" plugin="git">
      <configVersion>2</configVersion>
      <userRemoteConfigs>
        <hudson.plugins.git.UserRemoteConfig>
          <refspec>+refs/heads/*:refs/remotes/origin/*</refspec>
          <url>${escapeXml(safeRepoUrl)}</url>${credentialsLine}
        </hudson.plugins.git.UserRemoteConfig>
      </userRemoteConfigs>
      <branches>
        <hudson.plugins.git.BranchSpec>
          <name>*/${escapeXml(safeBranch)}</name>
        </hudson.plugins.git.BranchSpec>
      </branches>
      <doGenerateSubmoduleConfigurations>false</doGenerateSubmoduleConfigurations>
      <submoduleCfg class="empty-list"/>
      <extensions/>
    </scm>
    <scriptPath>${escapeXml(safeScriptPath)}</scriptPath>
    <lightweight>true</lightweight>
  </definition>
  <triggers/>
  <disabled>false</disabled>
</flow-definition>
`;
}

function extractSetCookieHeader(response) {
  if (typeof response.headers.getSetCookie === 'function') {
    const cookies = response.headers.getSetCookie();
    if (Array.isArray(cookies) && cookies.length > 0) {
      return cookies.map((c) => c.split(';')[0].trim()).filter(Boolean).join('; ');
    }
  }
  const raw = response.headers.get('set-cookie');
  if (!raw) {
    return '';
  }
  return raw
    .split(/,(?=[^;]+=[^;]+)/)
    .map((c) => c.split(';')[0].trim())
    .filter(Boolean)
    .join('; ');
}

function buildAuthHeader(username, token) {
  return `Basic ${Buffer.from(`${username}:${token}`, 'utf8').toString('base64')}`;
}

async function jenkinsFetch(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.timeout(options.timeoutMs ?? 15000),
  });
  return res;
}

export async function fetchJenkinsCrumb(baseUrl, authHeader) {
  const res = await jenkinsFetch(`${baseUrl}/crumbIssuer/api/json`, {
    method: 'GET',
    headers: {
      Authorization: authHeader,
      Accept: 'application/json',
    },
  });

  if (res.status === 404) {
    return { crumbField: null, crumb: null, cookie: extractSetCookieHeader(res) };
  }
  if (!res.ok) {
    throw new Error(`Failed to fetch Jenkins CSRF crumb (HTTP ${res.status}).`);
  }

  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error('Jenkins CSRF crumb response was not valid JSON.');
  }
  if (!data?.crumbRequestField || !data?.crumb) {
    throw new Error('Jenkins CSRF crumb response missing crumbRequestField or crumb.');
  }
  return {
    crumbField: String(data.crumbRequestField),
    crumb: String(data.crumb),
    cookie: extractSetCookieHeader(res),
  };
}

export async function discoverSampleGitCredentialsId(baseUrl, authHeader) {
  try {
    const res = await jenkinsFetch(`${baseUrl}/job/sample/config.xml`, {
      method: 'GET',
      headers: {
        Authorization: authHeader,
        Accept: 'application/xml',
      },
    });
    if (!res.ok) {
      return '';
    }
    const xml = await res.text();
    const match = xml.match(/<credentialsId>([^<]+)<\/credentialsId>/);
    if (!match) {
      return '';
    }
    const candidate = match[1].trim();
    return CRED_ID_RE.test(candidate) ? candidate : '';
  } catch {
    return '';
  }
}

export async function verifyRequiredJenkinsPlugins(baseUrl, authHeader) {
  const res = await jenkinsFetch(`${baseUrl}/pluginManager/api/json?depth=1`, {
    method: 'GET',
    headers: {
      Authorization: authHeader,
      Accept: 'application/json',
    },
  });
  if (!res.ok) {
    throw new Error(
      `Failed to verify required Jenkins plugins via /pluginManager/api/json?depth=1 (HTTP ${res.status}).`,
    );
  }
  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new Error('Jenkins pluginManager API response was not valid JSON.');
  }
  const plugins = Array.isArray(payload?.plugins) ? payload.plugins : null;
  if (!plugins) {
    throw new Error('Jenkins pluginManager API response missing plugins array.');
  }
  const awsCredsPlugin = plugins.find((p) => p && p.shortName === 'aws-credentials');
  if (!awsCredsPlugin || awsCredsPlugin.active !== true || awsCredsPlugin.enabled === false) {
    throw new Error(
      "Required Jenkins plugin 'aws-credentials' is not installed and active. Install/enable it before provisioning 'prod-ssm-refresh'.",
    );
  }
  return {
    checked: true,
    awsCredentialsVersion: String(awsCredsPlugin.version || 'unknown'),
  };
}

export async function inspectRequiredJenkinsCredentials(baseUrl, authHeader) {
  const required = ['aws-prod-ssm-refresh', 'prod-ec2-instance-id'];
  try {
    const res = await jenkinsFetch(
      `${baseUrl}/credentials/store/system/domain/_/api/json?tree=credentials[id,typeName]`,
      {
        method: 'GET',
        headers: {
          Authorization: authHeader,
          Accept: 'application/json',
        },
      },
    );
    if (!res.ok) {
      return { checked: false, present: [], missing: required };
    }
    const payload = await res.json();
    const existing = new Set(
      (Array.isArray(payload?.credentials) ? payload.credentials : [])
        .map((c) => (typeof c?.id === 'string' ? c.id : ''))
        .filter(Boolean),
    );
    const present = required.filter((id) => existing.has(id));
    const missing = required.filter((id) => !existing.has(id));
    return { checked: true, present, missing };
  } catch {
    return { checked: false, present: [], missing: required };
  }
}

export async function provisionJenkinsSsmRefreshJob({
  jenkinsBaseUrl = DEFAULT_JENKINS_BASE_URL,
  username,
  token,
  jobName = DEFAULT_JOB_NAME,
  displayName = DEFAULT_JOB_DISPLAY_NAME,
  repoUrl = DEFAULT_SCM_REPO_URL,
  branch = DEFAULT_SCM_BRANCH,
  gitCredentialsId = '',
  scriptPath = DEFAULT_SCRIPT_PATH,
  dryRun = false,
} = {}) {
  const baseUrl = validateLoopbackJenkinsUrl(jenkinsBaseUrl);
  const safeJobName = validateJobName(jobName);
  if (!username || !token) {
    throw new Error('Jenkins credentials are required (JENKINS_USERNAME/JENKINS_USER and JENKINS_TOKEN/JENKINS_API_TOKEN).');
  }

  const authHeader = buildAuthHeader(username, token);
  const effectiveCredId = gitCredentialsId
    ? validateCredentialsId(gitCredentialsId)
    : await discoverSampleGitCredentialsId(baseUrl, authHeader);

  const xml = buildJobConfigXml({
    displayName,
    repoUrl,
    branch,
    gitCredentialsId: effectiveCredId,
    scriptPath,
  });

  const existingRes = await jenkinsFetch(
    `${baseUrl}/job/${encodeURIComponent(safeJobName)}/api/json?tree=name,_class`,
    {
      method: 'GET',
      headers: {
        Authorization: authHeader,
        Accept: 'application/json',
      },
    },
  );

  let mode;
  if (existingRes.status === 404) {
    mode = 'create';
  } else if (existingRes.ok) {
    let existingInfo;
    try {
      existingInfo = await existingRes.json();
    } catch {
      throw new Error(`Existing job '${safeJobName}' metadata was not valid JSON.`);
    }
    if (existingInfo?._class !== WORKFLOW_JOB_CLASS) {
      throw new Error(
        `Refusing to overwrite job '${safeJobName}': expected ${WORKFLOW_JOB_CLASS}, found ${existingInfo?._class || 'unknown'}.`,
      );
    }
    mode = 'update';
  } else {
    throw new Error(`Failed to inspect Jenkins job '${safeJobName}' (HTTP ${existingRes.status}).`);
  }

  const credCheck = await inspectRequiredJenkinsCredentials(baseUrl, authHeader);

  if (dryRun) {
    return {
      action: `dry-run-${mode}`,
      jobName: safeJobName,
      jobUrl: `${baseUrl}/job/${encodeURIComponent(safeJobName)}/`,
      gitCredentialsId: effectiveCredId || '(none)',
      credentialsCheck: credCheck,
      xml,
    };
  }

  const pluginCheck = await verifyRequiredJenkinsPlugins(baseUrl, authHeader);

  const { crumbField, crumb, cookie } = await fetchJenkinsCrumb(baseUrl, authHeader);
  const postHeaders = {
    Authorization: authHeader,
    'Content-Type': 'application/xml; charset=utf-8',
  };
  if (crumbField && crumb) {
    postHeaders[crumbField] = crumb;
  }
  if (cookie) {
    postHeaders.Cookie = cookie;
  }

  const targetUrl =
    mode === 'create'
      ? `${baseUrl}/createItem?name=${encodeURIComponent(safeJobName)}`
      : `${baseUrl}/job/${encodeURIComponent(safeJobName)}/config.xml`;

  const writeRes = await jenkinsFetch(targetUrl, {
    method: 'POST',
    headers: postHeaders,
    body: xml,
  });

  if (!writeRes.ok) {
    throw new Error(`Jenkins ${mode} failed for job '${safeJobName}' (HTTP ${writeRes.status}).`);
  }

  return {
    action: mode === 'create' ? 'created' : 'updated',
    jobName: safeJobName,
    jobUrl: `${baseUrl}/job/${encodeURIComponent(safeJobName)}/`,
    gitCredentialsId: effectiveCredId || '(none)',
    credentialsCheck: credCheck,
    pluginCheck,
    xml,
  };
}

export function parseCliArgs(argv) {
  const opts = {
    printXml: false,
    dryRun: false,
    help: false,
    dotenvFile: '',
    jenkinsUrl: '',
    jobName: '',
    branch: '',
    repoUrl: '',
    gitCredentialsId: '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--':
        break;
      case '--print-xml':
        opts.printXml = true;
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '--dotenv-file':
        if (i + 1 >= argv.length) throw new Error('--dotenv-file requires a path.');
        opts.dotenvFile = argv[++i];
        break;
      case '--jenkins-url':
        if (i + 1 >= argv.length) throw new Error('--jenkins-url requires a value.');
        opts.jenkinsUrl = argv[++i];
        break;
      case '--job-name':
        if (i + 1 >= argv.length) throw new Error('--job-name requires a value.');
        opts.jobName = argv[++i];
        break;
      case '--branch':
        if (i + 1 >= argv.length) throw new Error('--branch requires a value.');
        opts.branch = argv[++i];
        break;
      case '--repo-url':
        if (i + 1 >= argv.length) throw new Error('--repo-url requires a value.');
        opts.repoUrl = argv[++i];
        break;
      case '--git-credentials-id':
        if (i + 1 >= argv.length) throw new Error('--git-credentials-id requires a value.');
        opts.gitCredentialsId = argv[++i];
        break;
      case '-h':
      case '--help':
        opts.help = true;
        break;
      default:
        throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

function printUsage() {
  process.stdout.write(`Usage: node ./ci/setup-jenkins-ssm-refresh-job.mjs [options]

Idempotently creates or updates the local Jenkins Pipeline job ('prod-ssm-refresh')
pointing to ci/Jenkinsfile.ssm-refresh via SCM checkout.

Options:
  --print-xml                 Print generated config.xml to stdout without contacting Jenkins
  --dry-run                   Validate config and inspect Jenkins (read-only) without mutating
  --dotenv-file <path>        Path to .env file containing Jenkins admin credentials
  --jenkins-url <url>         Loopback Jenkins URL (default: http://127.0.0.1:8080)
  --job-name <name>           Jenkins job name (default: prod-ssm-refresh; never 'sample')
  --branch <branch>           Git branch to checkout (default: development)
  --repo-url <https-url>      Git repository URL (default: https://github.com/albaragista/cka-simulator)
  --git-credentials-id <id>   Optional Jenkins Git credentials ID (auto-discovered from /job/sample if omitted)
  -h, --help                  Show this help message
`);
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }

  const defaultEnvPath = path.join(REPO_ROOT, '.env');
  const envFilePath = opts.dotenvFile || process.env.DOTENV_FILE || process.env.ENV_FILE || defaultEnvPath;
  const dotEnv = loadEnvFile(envFilePath);
  const env = { ...dotEnv, ...process.env };

  const jobName = opts.jobName || env.JENKINS_SSM_REFRESH_JOB_NAME || DEFAULT_JOB_NAME;
  const repoUrl = opts.repoUrl || env.JENKINS_SCM_REPO_URL || DEFAULT_SCM_REPO_URL;
  const branch = opts.branch || env.JENKINS_SCM_BRANCH || DEFAULT_SCM_BRANCH;
  const gitCredentialsId = opts.gitCredentialsId || env.JENKINS_GIT_CREDENTIALS_ID || '';
  const jenkinsBaseUrl =
    opts.jenkinsUrl || env.JENKINS_BASE_URL || env.JENKINS_URL || DEFAULT_JENKINS_BASE_URL;

  if (opts.printXml) {
    validateLoopbackJenkinsUrl(jenkinsBaseUrl);
    validateJobName(jobName);
    const xml = buildJobConfigXml({
      repoUrl,
      branch,
      gitCredentialsId,
    });
    process.stdout.write(xml);
    return;
  }

  const username =
    env.JENKINS_USERNAME || env.JENKINS_USER || env.JENKINS_ADMIN_USER || '';
  const token =
    env.JENKINS_TOKEN || env.JENKINS_API_TOKEN || env.JENKINS_PASSWORD || '';

  if (opts.dryRun && (!username || !token)) {
    const safeBaseUrl = validateLoopbackJenkinsUrl(jenkinsBaseUrl);
    const safeJobName = validateJobName(jobName);
    buildJobConfigXml({ repoUrl, branch, gitCredentialsId });
    process.stdout.write(
      `DRY_RUN=true (offline): validated config for job '${safeJobName}' at ${safeBaseUrl}/job/${encodeURIComponent(safeJobName)}/ (branch=${branch}, scriptPath=${DEFAULT_SCRIPT_PATH}).\n`,
    );
    return;
  }

  const result = await provisionJenkinsSsmRefreshJob({
    jenkinsBaseUrl,
    username,
    token,
    jobName,
    repoUrl,
    branch,
    gitCredentialsId,
    dryRun: opts.dryRun,
  });

  process.stdout.write(
    `Jenkins job '${result.jobName}' ${result.action}: ${result.jobUrl} (gitCredentialsId=${result.gitCredentialsId})\n`,
  );
  if (result.credentialsCheck?.checked) {
    if (result.credentialsCheck.missing.length === 0) {
      process.stdout.write(
        `Jenkins required credentials verified: ${result.credentialsCheck.present.join(', ')}\n`,
      );
    } else {
      process.stdout.write(
        `NOTE: Missing Jenkins credential(s) required before first run: ${result.credentialsCheck.missing.join(', ')}. See docs/jenkins-prod-ssm-refresh.md.\n`,
      );
    }
  }
}

const isDirectRun =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write(`ERROR: ${err?.message || String(err)}\n`);
    process.exit(1);
  });
}
