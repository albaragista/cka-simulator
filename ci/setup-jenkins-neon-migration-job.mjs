#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULTS = { job: 'cka-neon-migration', repo: 'https://github.com/albaragista/cka-simulator', branch: 'development', script: 'ci/Jenkinsfile.neon-migration', url: 'http://127.0.0.1:8080' };
const NAME = /^[A-Za-z0-9._-]{1,64}$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,128}$/;

export function validateJobName(value) {
  const name = String(value || '').trim();
  if (!NAME.test(name) || name === '.' || name === '..' || name === 'sample') throw new Error(`Invalid or forbidden Jenkins job name '${name}'.`);
  return name;
}
export function validateBranch(value) {
  const branch = String(value || '').trim();
  if (!BRANCH.test(branch) || branch.includes('..') || branch.startsWith('/') || branch.endsWith('/')) throw new Error(`Invalid branch '${branch}'.`);
  return branch;
}
export function escapeXml(value) { return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;'); }

export function buildJobConfigXml({ repoUrl = DEFAULTS.repo, branch = DEFAULTS.branch, credentialsId = '', scriptPath = DEFAULTS.script } = {}) {
  if (!/^https:\/\/[^/?#]+(?:\/[^?#]*)?$/.test(repoUrl) || /[@?\s#]/.test(repoUrl)) throw new Error('SCM URL must be a clean HTTPS URL.');
  const safeBranch = validateBranch(branch);
  if (!/^[A-Za-z0-9._/-]{1,128}$/.test(scriptPath) || scriptPath.includes('..') || scriptPath.startsWith('/')) throw new Error('Invalid script path.');
  const cred = credentialsId ? `\n            <credentialsId>${escapeXml(credentialsId)}</credentialsId>` : '';
  return `<?xml version='1.1' encoding='UTF-8'?>
<flow-definition plugin="workflow-job"><actions/><description>Approval-gated Neon schema migration; invoked by sample only for migration SQL changes.</description><displayName>CKA Neon Migration</displayName><keepDependencies>false</keepDependencies>
<properties><jenkins.model.BuildDiscarderProperty><strategy class="hudson.tasks.LogRotator"><daysToKeep>-1</daysToKeep><numToKeep>30</numToKeep><artifactDaysToKeep>-1</artifactDaysToKeep><artifactNumToKeep>-1</artifactNumToKeep></strategy></jenkins.model.BuildDiscarderProperty><org.jenkinsci.plugins.workflow.job.properties.DisableConcurrentBuildsJobProperty><abortPrevious>false</abortPrevious></org.jenkinsci.plugins.workflow.job.properties.DisableConcurrentBuildsJobProperty></properties>
<definition class="org.jenkinsci.plugins.workflow.cps.CpsScmFlowDefinition" plugin="workflow-cps"><scm class="hudson.plugins.git.GitSCM" plugin="git"><configVersion>2</configVersion><userRemoteConfigs><hudson.plugins.git.UserRemoteConfig><refspec>+refs/heads/*:refs/remotes/origin/*</refspec><url>${escapeXml(repoUrl)}</url>${cred}</hudson.plugins.git.UserRemoteConfig></userRemoteConfigs><branches><hudson.plugins.git.BranchSpec><name>*/${escapeXml(safeBranch)}</name></hudson.plugins.git.BranchSpec></branches><doGenerateSubmoduleConfigurations>false</doGenerateSubmoduleConfigurations><submoduleCfg class="empty-list"/><extensions/></scm><scriptPath>${escapeXml(scriptPath)}</scriptPath><lightweight>true</lightweight></definition><triggers/><disabled>false</disabled></flow-definition>`;
}

function args(argv) { const out = {}; for (let i = 0; i < argv.length; i += 1) { const a = argv[i]; if (a === '--print-xml') out.print = true; else if (a === '--dry-run') out.dry = true; else if (a === '--job-name') out.job = argv[++i]; else if (a === '--branch') out.branch = argv[++i]; else if (a === '--repo-url') out.repo = argv[++i]; else if (a === '--git-credentials-id') out.cred = argv[++i]; else if (a === '--jenkins-url') out.url = argv[++i]; else if (a === '--dotenv-file') out.dotenv = argv[++i]; else if (a === '--help') out.help = true; else throw new Error(`Unknown argument ${a}`); } return out; }

async function main() {
  const cli = args(process.argv.slice(2));
  if (cli.help) { process.stdout.write('Usage: node ./ci/setup-jenkins-neon-migration-job.mjs [--print-xml|--dry-run] [--job-name name] [--branch branch]\n'); return; }
  const envFile = cli.dotenv || process.env.DOTENV_FILE || path.join(ROOT, '.env');
  const env = fs.existsSync(envFile) ? Object.fromEntries(fs.readFileSync(envFile, 'utf8').split(/\r?\n/).map((line) => line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2]])) : {};
  const job = validateJobName(cli.job || env.JENKINS_NEON_MIGRATION_JOB_NAME || DEFAULTS.job);
  const branch = cli.branch || env.JENKINS_SCM_BRANCH || DEFAULTS.branch;
  const xml = buildJobConfigXml({ repoUrl: cli.repo || env.JENKINS_SCM_REPO_URL || DEFAULTS.repo, branch, credentialsId: cli.cred || env.JENKINS_GIT_CREDENTIALS_ID || '' });
  if (cli.print) { process.stdout.write(xml); return; }
  const url = cli.url || env.JENKINS_BASE_URL || DEFAULTS.url;
  if (!/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(url)) throw new Error('Jenkins URL must be loopback.');
  if (cli.dry || !env.JENKINS_USERNAME || !(env.JENKINS_TOKEN || env.JENKINS_API_TOKEN)) { process.stdout.write(`DRY_RUN=true (offline): validated '${job}' at ${url}/job/${encodeURIComponent(job)}/ using ${DEFAULTS.script} (no credentials or migration run).\n`); return; }
  throw new Error('Online provisioning is intentionally not implicit; use Jenkins UI/API with reviewed XML.');
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) main().catch((error) => { process.stderr.write(`ERROR: ${error.message}\n`); process.exit(1); });
