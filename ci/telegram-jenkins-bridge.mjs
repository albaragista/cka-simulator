#!/usr/bin/env node
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  MAX_PR_TLDR_CHARS,
  MAX_RAW_PR_BODY_CHARS,
  redactPotentialSecrets,
  sliceUtf16Safe,
  stripBidiControlChars,
} from './jenkins-github-flow.mjs';
import { validateTryCloudflareUrl } from './preview-tunnel-proxy.mjs';

export { validateTryCloudflareUrl };

if (typeof dns.setDefaultResultOrder === 'function') {
  dns.setDefaultResultOrder('ipv4first');
}

export const DEFAULT_LISTEN_HOST = '127.0.0.1';
export const DEFAULT_LISTEN_PORT = 15176;
export const DEFAULT_JENKINS_BASE_URL = 'http://127.0.0.1:8080';
export const DEFAULT_JENKINS_APPROVAL_USER = 'admin';
export const DEFAULT_TELEGRAM_API_BASE = 'https://api.telegram.org';
export const DEFAULT_LOCAL_PREVIEW_HEALTHZ_URL = 'http://127.0.0.1:15175/healthz';
export const DEFAULT_LOCAL_PREVIEW_HEALTHZ_TIMEOUT_MS = 1500;
export const DEFAULT_BRIDGE_ROOT_DIR = path.join(os.homedir(), '.orca', 'cka-telegram-bridge');

export const PROD_SSM_REFRESH_JOB = 'prod-ssm-refresh';
export const NEON_MIGRATION_JOB = 'cka-neon-migration';
export const ALLOWED_LISTEN_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
export const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
export const ALLOWED_JENKINS_JOBS = new Set(['sample', PROD_SSM_REFRESH_JOB, NEON_MIGRATION_JOB]);
export const ALLOWED_BASE_BRANCHES = new Set(['development', 'main']);
export const VALID_EVENTS = new Set(['build_started', 'approval_requested', 'build_verdict']);
export const VALID_VERDICT_RESULTS = new Set(['SUCCESS', 'FAILURE', 'ABORTED', 'UNSTABLE']);
export const VALID_CALLBACK_ACTIONS = new Set(['a', 'm', 'p', 'b', 'r', 'x']);

export const MAX_BODY_BYTES = 32 * 1024;
export const MAX_APPROVAL_SLA_MINUTES = 60;
export const FORCE_REPLY_WINDOW_MS = 5 * 60_000;
export const MAX_CANCEL_REASON_LENGTH = 500;
export const MAX_PR_TLDR_LENGTH = MAX_PR_TLDR_CHARS;
export const MAX_CALLBACK_DATA_BYTES = 64;
export const MAX_TELEGRAM_MESSAGE_CHARS = 4000;
export const POLL_STALL_THRESHOLD_MS = 90_000;
export const MAX_CONSECUTIVE_POLL_FAILURES = 3;
export const GATE_RETENTION_MS = 24 * 60 * 60_000;
export const MAX_CONSUMED_NONCES = 500;
export const MAX_LATENCY_SAMPLES = 200;
export const DEFAULT_JENKINS_REQUEST_TIMEOUT_MS = 4500;
export const DEFAULT_TELEGRAM_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_CALLBACK_QUESTION_WAIT_MS = 4000;
export const DEFAULT_CALLBACK_QUESTION_POLL_INTERVAL_MS = 450;
export const DEFAULT_PENDING_GATE_SYNC_INTERVAL_MS = 5000;
export const APPROVAL_GATE_STAGE_NAME = 'Owner Preview Approval Gate';
export const PROD_SSM_APPROVAL_STAGE_NAME = 'Owner Production Refresh Confirmation';
export const APPROVAL_GATE_STAGE_NAMES = new Set([
  APPROVAL_GATE_STAGE_NAME,
  PROD_SSM_APPROVAL_STAGE_NAME,
]);
export const ACTIVE_QUESTION_STATUSES = new Set(['WAITING', 'PENDING']);
export const TERMINAL_QUESTION_STATUSES = new Set(['ANSWERED', 'ABORTED', 'EXPIRED']);
const IN_PROGRESS_STAGE_STATUSES = new Set(['IN_PROGRESS', 'PAUSED_PENDING_INPUT']);

export const MIN_SIGNING_SECRET_LENGTH = 32;
export const MIN_HOOK_TOKEN_LENGTH = 32;
export const MIN_JENKINS_TOKEN_LENGTH = 16;

const POSITIVE_NUMERIC_ID_PATTERN = /^[1-9][0-9]{0,19}$/;
const TELEGRAM_BOT_TOKEN_PATTERN = /^[0-9]{6,15}:[A-Za-z0-9_-]{30,60}$/;
const TELEGRAM_TOKEN_LOG_REGEX = /(?:\bbot|\b)([0-9]{6,15}:[A-Za-z0-9_-]{30,60})(?![A-Za-z0-9_-])/g;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const JENKINS_JOB_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const REFRESH_TARGET_PATTERN = /^(?:all|cka-simulator|cka-alloy)$/;
const LEGACY_BARE_GATE_KEY_PATTERN = /^[1-9][0-9]*$/;
const CALLBACK_DATA_PATTERN = /^cka:([a-z]):([1-9][0-9]{0,9}):([0-9a-f]{8}):([0-9a-f]{20})$/;
const CALLBACK_DATA_V2_PATTERN = /^cka2:([a-z0-9_-]{1,8}):([a-z]):([1-9][0-9]{0,9}):([0-9a-f]{8}):([0-9a-f]{20})$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const ANSI_ESCAPE_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const CHECKS_SUMMARY_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const BARE_TELEGRAM_COMMAND_PATTERN = /^\/[A-Za-z0-9_]{1,64}(?:@[A-Za-z0-9_]{1,64})?$/;

export function makeGateKey(job, buildNumber) {
  const cleanJob = String(job || 'sample').trim() || 'sample';
  return `${cleanJob}:${Number(buildNumber)}`;
}

export function isSsmRefreshJob(job) {
  return String(job || '').trim() === PROD_SSM_REFRESH_JOB;
}

export function parseAllowedJenkinsJobs(raw) {
  if (raw == null || raw === '') {
    return new Set(ALLOWED_JENKINS_JOBS);
  }
  const items = raw instanceof Set || Array.isArray(raw)
    ? [...raw]
    : String(raw).split(',');
  const result = new Set();
  for (const entry of items) {
    const trimmed = String(entry ?? '').trim();
    if (!trimmed) continue;
    if (!JENKINS_JOB_NAME_PATTERN.test(trimmed)) {
      throw new Error(`Invalid TELEGRAM_JENKINS_JOBS entry '${trimmed}'.`);
    }
    result.add(trimmed);
  }
  if (result.size === 0) {
    throw new Error('Invalid TELEGRAM_JENKINS_JOBS: must specify at least one allowed job name.');
  }
  return result;
}

function getJobCallbackTag(job) {
  if (job === PROD_SSM_REFRESH_JOB) return 'ssm';
  return crypto.createHash('sha256').update(String(job || ''), 'utf8').digest('hex').slice(0, 6);
}

export function formatFetchErrorDetail(error, extraSecrets = []) {
  const baseMsg = error?.message || String(error);
  const cause = error?.cause;
  let causeDetail = '';
  if (cause && typeof cause === 'object') {
    causeDetail = cause.message || cause.code || '';
  } else if (typeof cause === 'string') {
    causeDetail = cause;
  }
  const combined = causeDetail && !baseMsg.includes(causeDetail)
    ? `${baseMsg} (cause: ${causeDetail})`
    : baseMsg;
  return redactBridgeSecrets(combined, extraSecrets);
}

export function sanitizeChecksSummary(raw) {
  return String(raw ?? '')
    .replace(ANSI_ESCAPE_PATTERN, '')
    .replace(/\r\n?/g, '\n')
    .replace(CHECKS_SUMMARY_CONTROL_PATTERN, '')
    .trim();
}

export function sanitizePrTldr(raw, maxLength = MAX_PR_TLDR_LENGTH) {
  const cleaned = stripBidiControlChars(
    redactPotentialSecrets(sliceUtf16Safe(String(raw ?? ''), MAX_RAW_PR_BODY_CHARS))
  )
    .replace(ANSI_ESCAPE_PATTERN, '')
    .replace(/\r\n?/g, '\n')
    .replace(CHECKS_SUMMARY_CONTROL_PATTERN, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!cleaned) return '';
  if (!Number.isFinite(maxLength) || maxLength <= 0) return '';
  if (cleaned.length <= maxLength) return cleaned;
  return maxLength === 1 ? '…' : `${sliceUtf16Safe(cleaned, maxLength - 1).trimEnd()}…`;
}

export function redactBridgeSecrets(text, extraSecrets = []) {
  let result = String(text ?? '');
  result = result.replace(TELEGRAM_TOKEN_LOG_REGEX, '[REDACTED_TELEGRAM_TOKEN]');
  const uniqueSecrets = [...new Set(extraSecrets.filter((s) => typeof s === 'string' && s.length > 0))]
    .sort((a, b) => b.length - a.length);
  for (const secret of uniqueSecrets) {
    result = result.split(secret).join('[REDACTED]');
  }
  return result;
}

export function escapeTelegramHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function escapeTelegramHtmlBounded(value, maxEscapedChars) {
  const str = String(value ?? '');
  if (!Number.isFinite(maxEscapedChars) || maxEscapedChars <= 0) return '';
  const full = escapeTelegramHtml(str);
  if (full.length <= maxEscapedChars) return full;
  const ellipsis = maxEscapedChars >= 1 ? '…' : '';
  const budget = maxEscapedChars - ellipsis.length;
  let out = '';
  for (const ch of str) {
    const escaped = escapeTelegramHtml(ch);
    if (out.length + escaped.length > budget) break;
    out += escaped;
  }
  return out + ellipsis;
}

export function sanitizeCancelReason(raw, maxLength = MAX_CANCEL_REASON_LENGTH) {
  const cleaned = String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  return cleaned.slice(0, maxLength);
}

export function isBareTelegramCommand(raw) {
  if (typeof raw !== 'string') return false;
  const cleaned = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  if (!cleaned) return false;
  return BARE_TELEGRAM_COMMAND_PATTERN.test(cleaned);
}

function isPrivateOrLocalHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host === 'host.docker.internal' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) {
    return true;
  }
  const m172 = /^172\.(\d{1,3})\./.exec(host);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  if (!host.includes('.')) return true;
  return false;
}

export function isPublicHttpsButtonUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (isPrivateOrLocalHostname(parsed.hostname)) return null;
  return parsed.toString();
}

export function validateListenHost(raw) {
  const host = (raw == null || raw === '') ? DEFAULT_LISTEN_HOST : String(raw).trim();
  if (!ALLOWED_LISTEN_HOSTS.has(host)) {
    throw new Error(
      `Refusing to bind non-loopback host '${host}'. Allowed hosts: 127.0.0.1, ::1, localhost.`
    );
  }
  return host;
}

export function validateListenPort(raw, { allowZero = false } = {}) {
  if (raw == null || raw === '') return DEFAULT_LISTEN_PORT;
  const str = String(raw).trim();
  if (!/^[0-9]+$/.test(str)) {
    throw new Error(`Invalid TELEGRAM_BRIDGE_PORT '${str}': expected an integer port.`);
  }
  const port = Number(str);
  const minPort = allowZero ? 0 : 1;
  if (!Number.isInteger(port) || port < minPort || port > 65535) {
    throw new Error(`Invalid TELEGRAM_BRIDGE_PORT '${str}': must be between ${minPort} and 65535.`);
  }
  return port;
}

export function validatePrivateDmIds(rawChatId, rawAllowedUserId) {
  const chatId = rawChatId == null ? '' : String(rawChatId);
  const allowedUserId = rawAllowedUserId == null ? '' : String(rawAllowedUserId);
  if (!POSITIVE_NUMERIC_ID_PATTERN.test(chatId)) {
    throw new Error(
      'Invalid TELEGRAM_CHAT_ID: must be a positive numeric private user chat ID matching /^[1-9][0-9]{0,19}$/ (groups/channels/handles are forbidden).'
    );
  }
  if (!POSITIVE_NUMERIC_ID_PATTERN.test(allowedUserId)) {
    throw new Error(
      'Invalid TELEGRAM_ALLOWED_USER_ID: must be a positive numeric Telegram user ID matching /^[1-9][0-9]{0,19}$/.'
    );
  }
  if (chatId !== allowedUserId) {
    throw new Error(
      'Private 1:1 DM invariant violated: TELEGRAM_CHAT_ID must equal TELEGRAM_ALLOWED_USER_ID.'
    );
  }
  return { telegramChatId: chatId, telegramAllowedUserId: allowedUserId };
}

export function validateBridgeSecrets({
  botToken,
  callbackSigningSecret,
  hookToken,
  jenkinsApiToken,
} = {}) {
  const cleanBot = typeof botToken === 'string' ? botToken.trim() : '';
  const cleanCallback = typeof callbackSigningSecret === 'string' ? callbackSigningSecret.trim() : '';
  const cleanHook = typeof hookToken === 'string' ? hookToken.trim() : '';
  const cleanJenkins = typeof jenkinsApiToken === 'string' ? jenkinsApiToken.trim() : '';

  if (!TELEGRAM_BOT_TOKEN_PATTERN.test(cleanBot)) {
    throw new Error(
      'Invalid TELEGRAM_BOT_TOKEN: must match /^[0-9]{6,15}:[A-Za-z0-9_-]{30,60}$/.'
    );
  }
  if (cleanCallback.length < MIN_SIGNING_SECRET_LENGTH || /[\s\u0000-\u001f\u007f]/.test(cleanCallback)) {
    throw new Error(
      `Invalid TELEGRAM_CALLBACK_SIGNING_SECRET: must be at least ${MIN_SIGNING_SECRET_LENGTH} non-whitespace characters.`
    );
  }
  if (cleanHook.length < MIN_HOOK_TOKEN_LENGTH || /[\s\u0000-\u001f\u007f]/.test(cleanHook)) {
    throw new Error(
      `Invalid TELEGRAM_BRIDGE_HOOK_TOKEN: must be at least ${MIN_HOOK_TOKEN_LENGTH} non-whitespace characters.`
    );
  }
  if (cleanJenkins.length < MIN_JENKINS_TOKEN_LENGTH || /[\s\u0000-\u001f\u007f]/.test(cleanJenkins)) {
    throw new Error(
      `Invalid JENKINS_APPROVAL_API_TOKEN: must be at least ${MIN_JENKINS_TOKEN_LENGTH} non-whitespace characters.`
    );
  }

  const distinct = new Set([cleanBot, cleanCallback, cleanHook, cleanJenkins]);
  if (distinct.size !== 4) {
    throw new Error(
      'All bridge secrets (TELEGRAM_BOT_TOKEN, TELEGRAM_CALLBACK_SIGNING_SECRET, TELEGRAM_BRIDGE_HOOK_TOKEN, JENKINS_APPROVAL_API_TOKEN) must be pairwise distinct.'
    );
  }

  return {
    botToken: cleanBot,
    callbackSigningSecret: cleanCallback,
    hookToken: cleanHook,
    jenkinsApiToken: cleanJenkins,
  };
}

export function validateJenkinsBaseUrl(raw) {
  const value = (raw == null || String(raw).trim() === '')
    ? DEFAULT_JENKINS_BASE_URL
    : String(raw).trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('Invalid JENKINS_BASE_URL: must be a valid URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Invalid JENKINS_BASE_URL: protocol must be http: or https:.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Invalid JENKINS_BASE_URL: embedded credentials are not allowed.');
  }
  if (parsed.search || parsed.hash || value.includes('?') || value.includes('#')) {
    throw new Error('Invalid JENKINS_BASE_URL: query strings and fragments are not allowed.');
  }
  if (!ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Refusing non-loopback JENKINS_BASE_URL host '${parsed.hostname}'. Allowed hosts: 127.0.0.1, localhost, ::1, [::1].`
    );
  }
  return value;
}

export function validateTelegramApiBase(raw) {
  const value = (raw == null || String(raw).trim() === '')
    ? DEFAULT_TELEGRAM_API_BASE
    : String(raw).trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('Invalid TELEGRAM_API_BASE: must be a valid URL.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Invalid TELEGRAM_API_BASE: embedded credentials are not allowed.');
  }
  const hostname = parsed.hostname.toLowerCase();
  const isTelegramOfficial = parsed.protocol === 'https:' && hostname === 'api.telegram.org';
  const isLocalTest = (parsed.protocol === 'http:' || parsed.protocol === 'https:') && ALLOWED_LOOPBACK_HOSTS.has(hostname);
  if (!isTelegramOfficial && !isLocalTest) {
    throw new Error(
      'Invalid TELEGRAM_API_BASE: must be https://api.telegram.org (or loopback http://127.0.0.1 for local tests).'
    );
  }
  return value;
}

export function validateLocalPreviewHealthzUrl(raw) {
  const value = (raw == null || String(raw).trim() === '')
    ? DEFAULT_LOCAL_PREVIEW_HEALTHZ_URL
    : String(raw).trim();
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('Invalid LOCAL_PREVIEW_HEALTHZ_URL: must be a valid URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Invalid LOCAL_PREVIEW_HEALTHZ_URL: protocol must be http: or https:.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Invalid LOCAL_PREVIEW_HEALTHZ_URL: embedded credentials are not allowed.');
  }
  if (parsed.search || parsed.hash || value.includes('?') || value.includes('#')) {
    throw new Error('Invalid LOCAL_PREVIEW_HEALTHZ_URL: query strings and fragments are not allowed.');
  }
  if (!ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Refusing non-loopback LOCAL_PREVIEW_HEALTHZ_URL host '${parsed.hostname}'. Allowed hosts: 127.0.0.1, localhost, ::1, [::1].`
    );
  }
  return parsed.toString();
}

export async function fetchActivePreviewTunnelUrl({
  healthzUrl = DEFAULT_LOCAL_PREVIEW_HEALTHZ_URL,
  expectedHeadSha,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_LOCAL_PREVIEW_HEALTHZ_TIMEOUT_MS,
} = {}) {
  if (!healthzUrl || !SHA_PATTERN.test(String(expectedHeadSha || ''))) {
    return null;
  }
  let validatedUrl;
  try {
    validatedUrl = validateLocalPreviewHealthzUrl(healthzUrl);
  } catch {
    return null;
  }
  const boundedTimeoutMs = Math.max(1, Math.min(DEFAULT_LOCAL_PREVIEW_HEALTHZ_TIMEOUT_MS, Number(timeoutMs) || DEFAULT_LOCAL_PREVIEW_HEALTHZ_TIMEOUT_MS));
  try {
    const res = await fetchImpl(validatedUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(boundedTimeoutMs),
    });
    if (!res.ok) return null;
    const rawText = await res.text();
    if (!rawText) return null;
    const json = JSON.parse(rawText);
    if (!json || typeof json !== 'object') return null;
    if (json.ok !== true) return null;
    if (json.activeMode !== 'pr-preview') return null;
    if (typeof json.activeSha !== 'string' || json.activeSha !== expectedHeadSha) return null;
    if (json.tunnelStatus !== 'active') return null;
    return validateTryCloudflareUrl(json.tunnelUrl);
  } catch {
    return null;
  }
}

export function validateJenkinsApprovalUser(raw) {
  const user = (raw == null || String(raw).trim() === '')
    ? DEFAULT_JENKINS_APPROVAL_USER
    : String(raw).trim();
  if (!user || /[:\s\u0000-\u001f\u007f]/.test(user)) {
    throw new Error('Invalid JENKINS_APPROVAL_USER: must be a non-empty username without whitespace or colons.');
  }
  return user;
}

export function verifyBearerToken(authHeader, expectedToken) {
  if (typeof authHeader !== 'string' || typeof expectedToken !== 'string' || expectedToken.length < MIN_HOOK_TOKEN_LENGTH) {
    return false;
  }
  const match = /^Bearer\s+(\S+)$/.exec(authHeader.trim());
  if (!match) return false;
  const provided = match[1];
  const expectedDigest = crypto.createHash('sha256').update(expectedToken, 'utf8').digest();
  const providedDigest = crypto.createHash('sha256').update(provided, 'utf8').digest();
  return crypto.timingSafeEqual(expectedDigest, providedDigest);
}

export function signCallbackData({
  secret,
  job,
  buildNumber,
  actionCode,
  headSha = '',
  baseBranch = '',
  refreshTarget = '',
  expiresAtMs,
  nonce,
  allowedJobs = ALLOWED_JENKINS_JOBS,
}) {
  if (!allowedJobs.has(job)) {
    throw new Error(`Refusing to sign callback for disallowed job '${job}'.`);
  }
  if (!VALID_CALLBACK_ACTIONS.has(actionCode)) {
    throw new Error(`Invalid callback actionCode '${actionCode}'.`);
  }
  if (!Number.isInteger(buildNumber) || buildNumber < 1) {
    throw new Error('Invalid buildNumber for callback signing.');
  }
  const cleanHeadSha = headSha == null ? '' : String(headSha).trim();
  const cleanBaseBranch = baseBranch == null ? '' : String(baseBranch).trim();
  const cleanRefreshTarget = refreshTarget == null ? '' : String(refreshTarget).trim();

  if (job === 'sample') {
    if (!SHA_PATTERN.test(cleanHeadSha)) {
      throw new Error('Invalid 40-hex headSha for callback signing.');
    }
    if (!ALLOWED_BASE_BRANCHES.has(cleanBaseBranch)) {
      throw new Error(`Invalid baseBranch '${cleanBaseBranch}' for callback signing.`);
    }
  } else {
    if (cleanHeadSha !== '' && !SHA_PATTERN.test(cleanHeadSha)) {
      throw new Error('Invalid 40-hex headSha for callback signing.');
    }
    if (cleanBaseBranch !== '' && !ALLOWED_BASE_BRANCHES.has(cleanBaseBranch)) {
      throw new Error(`Invalid baseBranch '${cleanBaseBranch}' for callback signing.`);
    }
  }
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= 0) {
    throw new Error('Invalid expiresAtMs for callback signing.');
  }
  if (!/^[0-9a-f]{16}$/.test(String(nonce || ''))) {
    throw new Error('Invalid 16-hex nonce for callback signing.');
  }

  const nonce8 = nonce.slice(0, 8);
  let callbackData;
  if (job === 'sample') {
    const signingInput = `v1|${job}|${buildNumber}|${actionCode}|${cleanHeadSha}|${cleanBaseBranch}|${expiresAtMs}|${nonce}`;
    const mac20 = crypto
      .createHmac('sha256', secret)
      .update(signingInput, 'utf8')
      .digest('hex')
      .slice(0, 20);
    callbackData = `cka:${actionCode}:${buildNumber}:${nonce8}:${mac20}`;
  } else {
    const jobTag = getJobCallbackTag(job);
    const signingInput = `v2|${job}|${buildNumber}|${actionCode}|${cleanHeadSha}|${cleanBaseBranch}|${cleanRefreshTarget}|${expiresAtMs}|${nonce}`;
    const mac20 = crypto
      .createHmac('sha256', secret)
      .update(signingInput, 'utf8')
      .digest('hex')
      .slice(0, 20);
    callbackData = `cka2:${jobTag}:${actionCode}:${buildNumber}:${nonce8}:${mac20}`;
  }
  const byteLength = Buffer.byteLength(callbackData, 'utf8');
  if (byteLength > MAX_CALLBACK_DATA_BYTES) {
    throw new Error(`Generated callback_data exceeds Telegram 64-byte limit (${byteLength} bytes).`);
  }
  return callbackData;
}

export function parseCallbackData(raw) {
  if (typeof raw !== 'string') return null;
  if (Buffer.byteLength(raw, 'utf8') > MAX_CALLBACK_DATA_BYTES) return null;

  const v1Match = CALLBACK_DATA_PATTERN.exec(raw);
  if (v1Match) {
    const actionCode = v1Match[1];
    const buildNumber = Number(v1Match[2]);
    const nonce8 = v1Match[3];
    const mac20 = v1Match[4];
    if (!VALID_CALLBACK_ACTIONS.has(actionCode) || !Number.isInteger(buildNumber) || buildNumber < 1) {
      return null;
    }
    return { version: 1, jobHint: 'sample', jobTag: '', actionCode, buildNumber, nonce8, mac20 };
  }

  const v2Match = CALLBACK_DATA_V2_PATTERN.exec(raw);
  if (v2Match) {
    const jobTag = v2Match[1];
    const actionCode = v2Match[2];
    const buildNumber = Number(v2Match[3]);
    const nonce8 = v2Match[4];
    const mac20 = v2Match[5];
    if (!VALID_CALLBACK_ACTIONS.has(actionCode) || !Number.isInteger(buildNumber) || buildNumber < 1) {
      return null;
    }
    const jobHint = jobTag === 'ssm' ? PROD_SSM_REFRESH_JOB : '';
    return { version: 2, jobHint, jobTag, actionCode, buildNumber, nonce8, mac20 };
  }

  return null;
}

export function verifyCallbackSignature({
  secret,
  gate,
  actionCode,
  nonce8,
  mac20,
  allowedJobs = ALLOWED_JENKINS_JOBS,
}) {
  if (!gate || typeof gate !== 'object') return false;
  if (!allowedJobs.has(gate.job)) return false;
  if (typeof gate.nonce !== 'string' || !gate.nonce.startsWith(nonce8)) return false;
  let expectedCallbackData;
  try {
    expectedCallbackData = signCallbackData({
      secret,
      job: gate.job,
      buildNumber: gate.buildNumber,
      actionCode,
      headSha: gate.headSha,
      baseBranch: gate.baseBranch,
      refreshTarget: gate.refreshTarget || '',
      expiresAtMs: gate.expiresAtMs,
      nonce: gate.nonce,
      allowedJobs,
    });
  } catch {
    return false;
  }
  const parsedExpected = parseCallbackData(expectedCallbackData);
  if (!parsedExpected) return false;
  const providedBuf = Buffer.from(String(mac20 || ''), 'utf8');
  const expectedBuf = Buffer.from(parsedExpected.mac20, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function parseOptionalString(val, maxLen = 2000) {
  if (val === undefined || val === null) return '';
  if (typeof val !== 'string') {
    throw new Error('Expected string field.');
  }
  return sliceUtf16Safe(val.trim(), maxLen);
}

function parsePositiveIntStrict(val, label) {
  if (typeof val === 'number') {
    if (!Number.isInteger(val) || val < 1 || val > 999_999_999) {
      throw new Error(`Invalid '${label}': must be a positive integer.`);
    }
    return val;
  }
  if (typeof val === 'string' && /^[1-9][0-9]{0,8}$/.test(val.trim())) {
    return Number(val.trim());
  }
  throw new Error(`Invalid '${label}': must be a positive integer.`);
}

export function validateEventPayload(body, { allowedJobs = ALLOWED_JENKINS_JOBS } = {}) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw Object.assign(new Error('Request body must be a JSON object.'), { statusCode: 400 });
  }
  const event = typeof body.event === 'string' ? body.event.trim() : '';
  if (!VALID_EVENTS.has(event)) {
    throw Object.assign(
      new Error("Invalid 'event': must be one of 'build_started', 'approval_requested', 'build_verdict'."),
      { statusCode: 400 }
    );
  }
  const job = typeof body.job === 'string' ? body.job.trim() : '';
  if (!job || CONTROL_CHAR_PATTERN.test(job) || !JENKINS_JOB_NAME_PATTERN.test(job)) {
    throw Object.assign(new Error("Invalid 'job': non-empty valid job name is required."), { statusCode: 400 });
  }
  if (!allowedJobs.has(job)) {
    throw Object.assign(
      new Error(`Refusing event for disallowed Jenkins job '${job}'. Allowed jobs: ${[...allowedJobs].join(', ')}.`),
      { statusCode: 403, errorCode: 'FORBIDDEN_JOB' }
    );
  }

  const buildNumber = parsePositiveIntStrict(body.buildNumber, 'buildNumber');
  const isSsmRefresh = isSsmRefreshJob(job);

  const rawHeadSha = body.headSha == null ? '' : String(body.headSha).trim();
  if (rawHeadSha !== '' && !SHA_PATTERN.test(rawHeadSha)) {
    throw Object.assign(
      new Error("Invalid 'headSha': must be a 40-character lowercase hexadecimal SHA."),
      { statusCode: 400 }
    );
  }
  if (event === 'approval_requested' && !isSsmRefresh && !rawHeadSha) {
    throw Object.assign(
      new Error("Missing 'headSha': required 40-character hexadecimal SHA for 'approval_requested'."),
      { statusCode: 400 }
    );
  }

  const rawBaseBranch = body.baseBranch == null ? '' : String(body.baseBranch).trim();
  if (rawBaseBranch !== '' && !ALLOWED_BASE_BRANCHES.has(rawBaseBranch)) {
    throw Object.assign(
      new Error(`Invalid 'baseBranch' '${rawBaseBranch}': must be 'development' or 'main'.`),
      { statusCode: 400 }
    );
  }
  if (event === 'approval_requested' && !isSsmRefresh && !rawBaseBranch) {
    throw Object.assign(
      new Error("Missing 'baseBranch': required ('development' or 'main') for 'approval_requested'."),
      { statusCode: 400 }
    );
  }

  const refreshTarget = parseOptionalString(body.refreshTarget, 64);
  if (refreshTarget !== '' && !REFRESH_TARGET_PATTERN.test(refreshTarget)) {
    throw Object.assign(
      new Error("Invalid 'refreshTarget': must be 'all', 'cka-simulator', or 'cka-alloy'."),
      { statusCode: 400 }
    );
  }

  let prNumber = null;
  if (body.prNumber !== undefined && body.prNumber !== null && body.prNumber !== '') {
    prNumber = parsePositiveIntStrict(body.prNumber, 'prNumber');
  }

  let slaMinutes = MAX_APPROVAL_SLA_MINUTES;
  if (body.slaMinutes !== undefined && body.slaMinutes !== null && body.slaMinutes !== '') {
    const parsedSla = Number(body.slaMinutes);
    if (!Number.isFinite(parsedSla) || parsedSla <= 0) {
      throw Object.assign(new Error("Invalid 'slaMinutes': must be a positive number."), { statusCode: 400 });
    }
    slaMinutes = Math.min(parsedSla, MAX_APPROVAL_SLA_MINUTES);
  }

  let result = '';
  if (event === 'build_verdict') {
    result = typeof body.result === 'string' ? body.result.trim().toUpperCase() : '';
    if (!VALID_VERDICT_RESULTS.has(result)) {
      throw Object.assign(
        new Error("Invalid 'result': must be one of 'SUCCESS', 'FAILURE', 'ABORTED', 'UNSTABLE'."),
        { statusCode: 400 }
      );
    }
  }

  const mergeCommitSha = body.mergeCommitSha == null ? '' : String(body.mergeCommitSha).trim();
  if (mergeCommitSha !== '' && !SHA_PATTERN.test(mergeCommitSha)) {
    throw Object.assign(
      new Error("Invalid 'mergeCommitSha': must be a 40-character lowercase hexadecimal SHA."),
      { statusCode: 400 }
    );
  }

  const rawFlowMode = parseOptionalString(body.flowMode, 32);

  return {
    event,
    job,
    buildNumber,
    buildUrl: parseOptionalString(body.buildUrl, 500),
    flowMode: rawFlowMode || (isSsmRefresh ? 'ssm-refresh' : ''),
    prNumber,
    prTitle: sliceUtf16Safe(
      stripBidiControlChars(redactPotentialSecrets(parseOptionalString(body.prTitle, 300)))
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .trim(),
      300
    ),
    prTldr: sanitizePrTldr(parseOptionalString(body.prTldr, 1200), MAX_PR_TLDR_LENGTH),
    githubPrUrl: parseOptionalString(body.githubPrUrl ?? body.prUrl, 500),
    headBranch: parseOptionalString(body.headBranch, 160),
    baseBranch: rawBaseBranch,
    headSha: rawHeadSha,
    refreshTarget,
    refreshReason: parseOptionalString(body.refreshReason, 200),
    awsRegion: parseOptionalString(body.awsRegion, 64),
    ssmPath: parseOptionalString(body.ssmPath, 160),
    vercelPreviewUrl: parseOptionalString(body.vercelPreviewUrl ?? body.previewUrl, 500),
    localPreviewUrl: parseOptionalString(body.localPreviewUrl, 500),
    cloudflareTunnelUrl: validateTryCloudflareUrl(parseOptionalString(body.cloudflareTunnelUrl, 500)) || '',
    checksSummary: parseOptionalString(body.checksSummary, 1600),
    enableSsmDeploy: body.enableSsmDeploy === true || body.enableSsmDeploy === 'true',
    slaMinutes,
    questionId: parseOptionalString(body.questionId, 200),
    result,
    merged: body.merged === true || body.merged === 'true',
    mergeCommitSha,
    decidedBy: parseOptionalString(body.decidedBy, 120),
    cancelReason: parseOptionalString(body.cancelReason, MAX_CANCEL_REASON_LENGTH),
    failedStage: parseOptionalString(body.failedStage, 160),
    localPreviewStatus: parseOptionalString(body.localPreviewStatus, 160),
  };
}

function ensurePrivateDir(dirPath, fsModule = fs) {
  fsModule.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fsModule.chmodSync(dirPath, 0o700);
  } catch {
    // Best-effort permission tightening.
  }
}

function writeJsonAtomic0600(filePath, data, fsModule = fs) {
  const dir = path.dirname(filePath);
  ensurePrivateDir(dir, fsModule);
  const nonce = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${nonce}`);
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  try {
    fsModule.writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
    try {
      fsModule.chmodSync(tmpPath, 0o600);
    } catch {
      // Best-effort chmod.
    }
    fsModule.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      if (fsModule.existsSync(tmpPath)) fsModule.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw error;
  }
}

function readBoundedBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader !== undefined) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        reject(Object.assign(new Error('Request payload exceeds maximum allowed size.'), { statusCode: 413, errorCode: 'PAYLOAD_TOO_LARGE' }));
        req.resume();
        return;
      }
    }

    const chunks = [];
    let totalBytes = 0;
    let rejected = false;

    req.on('data', (chunk) => {
      if (rejected) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        rejected = true;
        reject(Object.assign(new Error('Request payload exceeds maximum allowed size.'), { statusCode: 413, errorCode: 'PAYLOAD_TOO_LARGE' }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (!rejected) {
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    });

    req.on('error', (error) => {
      if (!rejected) {
        rejected = true;
        reject(error);
      }
    });
  });
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function buildCallbackButton(text, callbackData) {
  const bytes = Buffer.byteLength(callbackData, 'utf8');
  if (bytes > MAX_CALLBACK_DATA_BYTES) {
    throw new Error(`Inline button callback_data exceeds ${MAX_CALLBACK_DATA_BYTES} bytes (${bytes}).`);
  }
  return { text, callback_data: callbackData };
}

function buildPublicUrlRow({ githubPrUrl, prNumber, vercelPreviewUrl }) {
  const row = [];
  const safePrUrl = isPublicHttpsButtonUrl(githubPrUrl);
  if (safePrUrl) {
    row.push({ text: prNumber ? `🔗 PR #${prNumber}` : '🔗 GitHub PR', url: safePrUrl });
  }
  const safePreviewUrl = isPublicHttpsButtonUrl(vercelPreviewUrl);
  if (safePreviewUrl) {
    row.push({ text: '🌐 Vercel Preview', url: safePreviewUrl });
  }
  return row;
}

function isProdGate(gate) {
  return (
    isSsmRefreshJob(gate?.job) ||
    gate?.requiresTwoStepConfirmation === true ||
    gate?.baseBranch === 'main' ||
    gate?.enableSsmDeploy === true
  );
}

export function resolveGateDecisions(gate, liveQuestion = null) {
  const ssm = isSsmRefreshJob(gate?.job);
  const defaults = ssm
    ? { approve: 'Confirm Production Refresh', cancel: 'Cancel Refresh' }
    : { approve: 'Approve & Merge', cancel: 'Cancel Merge' };

  const params = Array.isArray(liveQuestion?.parameters) ? liveQuestion.parameters : [];
  const decisionParam = params.find((p) => p && String(p.name || '').trim() === 'DECISION');
  const choices = Array.isArray(decisionParam?.choices)
    ? decisionParam.choices.map((c) => String(c ?? '').trim()).filter(Boolean)
    : [];

  if (choices.length === 0) {
    return defaults;
  }

  let approve = defaults.approve;
  if (!choices.includes(approve)) {
    const matchedApprove = choices.find((c) => /(?:approve|confirm)/i.test(c) && !/(?:cancel|abort|reject)/i.test(c));
    if (matchedApprove) approve = matchedApprove;
  }

  let cancel = defaults.cancel;
  if (!choices.includes(cancel)) {
    const matchedCancel = choices.find((c) => /(?:cancel|abort|reject)/i.test(c));
    if (matchedCancel) cancel = matchedCancel;
  }

  return { approve, cancel };
}

function formatProdConfirmLabel(gate) {
  if (isSsmRefreshJob(gate?.job)) {
    return `✅ Confirm Refresh (${gate.refreshTarget || 'all'})`;
  }
  const sha8 = String(gate?.headSha || '').slice(0, 8);
  return gate?.baseBranch === 'main'
    ? `✅ Confirm main @ ${sha8}`
    : `✅ Confirm PROD @ ${sha8}`;
}

function formatBuildUrl(buildUrl, job, buildNumber) {
  return buildUrl || `http://localhost:8080/job/${job}/${buildNumber}/`;
}

function formatTargetSummaryLines(payload) {
  const lines = [];
  if (payload.prNumber) {
    const safeTitle = stripBidiControlChars(payload.prTitle || '');
    const titleSuffix = safeTitle ? ` — ${escapeTelegramHtmlBounded(safeTitle, 240)}` : '';
    lines.push(`<b>PR:</b> #${payload.prNumber}${titleSuffix}`);
  }
  if (payload.refreshTarget) {
    lines.push(`<b>Refresh Target:</b> <code>${escapeTelegramHtmlBounded(payload.refreshTarget, 64)}</code>`);
  }
  if (payload.awsRegion) {
    lines.push(`<b>AWS Region:</b> <code>${escapeTelegramHtmlBounded(payload.awsRegion, 64)}</code>`);
  }
  if (payload.ssmPath) {
    lines.push(`<b>SSM Path:</b> <code>${escapeTelegramHtmlBounded(payload.ssmPath, 160)}</code>`);
  }
  if (payload.refreshReason) {
    lines.push(`<b>Reason:</b> ${escapeTelegramHtmlBounded(payload.refreshReason, 200)}`);
  }
  if (payload.headBranch && payload.baseBranch) {
    lines.push(
      `<b>Branch:</b> <code>${escapeTelegramHtmlBounded(payload.headBranch, 160)}</code> → <code>${escapeTelegramHtmlBounded(payload.baseBranch, 64)}</code>`
    );
  } else if (payload.headBranch) {
    lines.push(`<b>Branch:</b> <code>${escapeTelegramHtmlBounded(payload.headBranch, 160)}</code>`);
  }
  if (payload.headSha) {
    lines.push(`<b>SHA:</b> <code>${escapeTelegramHtmlBounded(payload.headSha.slice(0, 12), 16)}</code>`);
  }
  return lines;
}

export function formatBuildStartedMessage(payload) {
  const lines = [
    `🔵 <b>BUILD STARTED · Jenkins #${payload.buildNumber}</b>`,
    '',
    ...formatTargetSummaryLines(payload),
    `<b>Job:</b> <code>${escapeTelegramHtmlBounded(payload.job, 64)}</code>`,
    `<b>Build URL:</b> <code>${escapeTelegramHtmlBounded(formatBuildUrl(payload.buildUrl, payload.job, payload.buildNumber), 300)}</code>`,
  ];
  const urlRow = buildPublicUrlRow(payload);
  return {
    text: lines.join('\n'),
    replyMarkup: urlRow.length > 0 ? { inline_keyboard: [urlRow] } : undefined,
  };
}

export function formatApprovalCardMessage(
  gate,
  {
    secret,
    statusNote = '',
    includeActionButtons = true,
    forceReplyActive = false,
    allowedJobs = ALLOWED_JENKINS_JOBS,
  } = {}
) {
  const prod = isProdGate(gate);
  const ssm = isSsmRefreshJob(gate.job);
  const header = ssm
    ? `🟠 <b>PROD SSM REFRESH APPROVAL · Jenkins #${gate.buildNumber}</b>`
    : prod
      ? `🟠 <b>PROD APPROVAL REQUIRED · Jenkins #${gate.buildNumber}</b>`
      : `🟡 <b>APPROVAL REQUIRED · Jenkins #${gate.buildNumber}</b>`;
  const lines = [
    header,
    '',
    ...formatTargetSummaryLines(gate),
  ];
  if (ssm) {
    lines.push(`<b>Job:</b> <code>${escapeTelegramHtmlBounded(gate.job, 64)}</code>`);
  }
  if (prod) {
    lines.push('<b>Environment:</b> <code>PRODUCTION (2-step confirmation required)</code>');
  }
  const safeTunnelUrl = validateTryCloudflareUrl(gate.cloudflareTunnelUrl);
  if (safeTunnelUrl) {
    const escapedTunnelUrl = escapeTelegramHtml(safeTunnelUrl);
    lines.push(`<b>HTTPS Preview:</b> <a href="${escapedTunnelUrl}">${escapedTunnelUrl}</a>`);
  }
  if (gate.localPreviewUrl) {
    lines.push(`<b>Localhost Preview:</b> <code>${escapeTelegramHtmlBounded(gate.localPreviewUrl, 300)}</code>`);
  }
  lines.push(`<b>Jenkins Build:</b> <code>${escapeTelegramHtmlBounded(formatBuildUrl(gate.buildUrl, gate.job, gate.buildNumber), 300)}</code>`);

  const footerLines = statusNote ? ['', statusNote] : [];
  const baseFixedLength = lines.join('\n').length + (footerLines.length > 0 ? 1 + footerLines.join('\n').length : 0);

  const cleanPrTldr = sanitizePrTldr(gate.prTldr, MAX_PR_TLDR_LENGTH);
  if (cleanPrTldr) {
    // Compute exact remaining HTML budget before escaping so <b>TL;DR:</b> and entities are never split.
    const tldrOverhead = '\n\n<b>TL;DR:</b>\n'.length;
    const tldrBudget = Math.min(700, MAX_TELEGRAM_MESSAGE_CHARS - baseFixedLength - tldrOverhead);
    if (tldrBudget > 20) {
      const displayTldr = cleanPrTldr
        .split('\n')
        .map((line) => line.replace(/^\s*-\s+/, '• '))
        .join('\n');
      lines.push('');
      lines.push(`<b>TL;DR:</b>\n${escapeTelegramHtmlBounded(displayTldr, tldrBudget)}`);
    }
  }

  const fixedLength = lines.join('\n').length + (footerLines.length > 0 ? 1 + footerLines.join('\n').length : 0);

  const cleanChecksSummary = sanitizeChecksSummary(gate.checksSummary);
  if (cleanChecksSummary) {
    // Compute exact remaining HTML budget before escaping so <pre>...</pre> and entities are never split.
    const wrapperOverhead = '\n\n<pre></pre>'.length;
    const summaryBudget = Math.min(1200, MAX_TELEGRAM_MESSAGE_CHARS - fixedLength - wrapperOverhead);
    if (summaryBudget > 20) {
      lines.push('');
      lines.push(`<pre>${escapeTelegramHtmlBounded(cleanChecksSummary, summaryBudget)}</pre>`);
    }
  }
  if (footerLines.length > 0) {
    lines.push(...footerLines);
  }

  let replyMarkup = { inline_keyboard: [] };
  if (includeActionButtons && !gate.consumed) {
    const makeSignedBtn = (label, actionCode) =>
      buildCallbackButton(
        label,
        signCallbackData({
          secret,
          job: gate.job,
          buildNumber: gate.buildNumber,
          actionCode,
          headSha: gate.headSha,
          baseBranch: gate.baseBranch,
          refreshTarget: gate.refreshTarget || '',
          expiresAtMs: gate.expiresAtMs,
          nonce: gate.nonce,
          allowedJobs,
        })
      );

    const rows = [];
    if (safeTunnelUrl) {
      rows.push([{ text: '🌐 Open HTTPS Preview', url: safeTunnelUrl }]);
    }
    if (prod) {
      if (gate.mainConfirmArmed) {
        const confirmLabel = formatProdConfirmLabel(gate);
        rows.push([
          makeSignedBtn(confirmLabel, 'p'),
          makeSignedBtn('↩️ Back', 'b'),
        ]);
      } else {
        const step1Label = ssm
          ? '⚠️ Confirm PROD Refresh (Step 1/2)'
          : '⚠️ Approve PROD Merge (Step 1/2)';
        rows.push([makeSignedBtn(step1Label, 'm')]);
      }
    } else {
      rows.push([makeSignedBtn('✅ Approve & Merge', 'a')]);
    }

    const immediateCancelLabel =
      forceReplyActive === 'fallback'
        ? '🚫 Cancel Immediately (Default Reason)'
        : forceReplyActive
          ? '🚫 Cancel Without Reason'
          : '🚫 Cancel Immediately';
    rows.push([
      makeSignedBtn('❌ Cancel (Add Reason)', 'r'),
      makeSignedBtn(immediateCancelLabel, 'x'),
    ]);

    const urlRow = buildPublicUrlRow(gate);
    if (urlRow.length > 0) {
      rows.push(urlRow);
    }
    replyMarkup = { inline_keyboard: rows };
  }

  return {
    text: lines.join('\n'),
    replyMarkup,
  };
}

export function formatBuildVerdictMessage(payload) {
  let header;
  if (payload.result === 'SUCCESS' && payload.merged) {
    header = `✅ <b>BUILD SUCCESS &amp; MERGED · Jenkins #${payload.buildNumber}</b>`;
  } else if (payload.result === 'SUCCESS') {
    header = `✅ <b>BUILD SUCCESS · Jenkins #${payload.buildNumber}</b>`;
  } else if (payload.result === 'ABORTED') {
    header = isSsmRefreshJob(payload.job)
      ? `🚫 <b>PROD REFRESH CANCELLED (ABORTED) · Jenkins #${payload.buildNumber}</b>`
      : `🚫 <b>MERGE CANCELLED (ABORTED) · Jenkins #${payload.buildNumber}</b>`;
  } else if (payload.result === 'UNSTABLE') {
    header = `⚠️ <b>BUILD UNSTABLE · Jenkins #${payload.buildNumber}</b>`;
  } else {
    header = `❌ <b>BUILD FAILED · Jenkins #${payload.buildNumber}</b>`;
  }

  const lines = [
    header,
    '',
    ...formatTargetSummaryLines(payload),
    `<b>Result:</b> <code>${escapeTelegramHtmlBounded(payload.result, 32)}</code>`,
  ];
  if (payload.flowMode) {
    lines.push(`<b>Flow Mode:</b> <code>${escapeTelegramHtmlBounded(payload.flowMode, 32)}</code>`);
  }
  if (payload.merged) {
    const mergeShaSuffix = payload.mergeCommitSha
      ? ` (<code>${escapeTelegramHtmlBounded(payload.mergeCommitSha.slice(0, 12), 16)}</code>)`
      : '';
    lines.push(`<b>Merged:</b> Yes${mergeShaSuffix}`);
  }
  if (payload.decidedBy) {
    lines.push(`<b>Decided By:</b> ${escapeTelegramHtmlBounded(payload.decidedBy, 120)}`);
  }
  if (payload.failedStage) {
    lines.push(`<b>Failed Stage:</b> <code>${escapeTelegramHtmlBounded(payload.failedStage, 180)}</code>`);
  }
  if (payload.localPreviewStatus) {
    lines.push(`<b>Localhost Preview:</b> <code>${escapeTelegramHtmlBounded(payload.localPreviewStatus, 160)}</code>`);
  }
  if (payload.localPreviewUrl) {
    lines.push(`<b>Localhost URL:</b> <code>${escapeTelegramHtmlBounded(payload.localPreviewUrl, 300)}</code>`);
  }
  const buildUrlLine = `<b>Jenkins Build:</b> <code>${escapeTelegramHtmlBounded(formatBuildUrl(payload.buildUrl, payload.job, payload.buildNumber), 300)}</code>`;

  if (payload.cancelReason) {
    const fixedLen = lines.join('\n').length + 1 + buildUrlLine.length + '\n<b>Cancel Reason:</b> '.length;
    const reasonBudget = Math.max(0, Math.min(1800, MAX_TELEGRAM_MESSAGE_CHARS - fixedLen));
    if (reasonBudget > 0) {
      lines.push(`<b>Cancel Reason:</b> ${escapeTelegramHtmlBounded(payload.cancelReason, reasonBudget)}`);
    }
  }
  lines.push(buildUrlLine);

  const urlRow = buildPublicUrlRow(payload);
  return {
    text: lines.join('\n'),
    replyMarkup: urlRow.length > 0 ? { inline_keyboard: [urlRow] } : undefined,
  };
}

function extractQuestionsList(json) {
  if (Array.isArray(json)) return json;
  if (json && typeof json === 'object') {
    if (Array.isArray(json.questions)) return json.questions;
    if (Array.isArray(json.items)) return json.items;
    if (Array.isArray(json.data)) return json.data;
  }
  return [];
}

function parseQuestionBuildNumber(question) {
  const raw = question?.buildNumber ?? question?.runNumber;
  if (raw === undefined || raw === null || raw === '') return NaN;
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw > 0 ? raw : NaN;
  }
  if (typeof raw === 'string' && /^[1-9][0-9]*$/.test(raw.trim())) {
    return Number(raw.trim());
  }
  return NaN;
}

export function questionMatchesTarget(question, job, buildNumber) {
  if (!question || typeof question !== 'object') return false;
  const targetJob = String(job ?? '').trim().replace(/^\/+|\/+$/g, '');
  const targetBuild = Number(buildNumber);
  if (!targetJob || !Number.isInteger(targetBuild) || targetBuild < 1) return false;

  const rawJobCandidate = question.jobFullName ?? question.jobName ?? question.job;
  if (typeof rawJobCandidate !== 'string') return false;
  const rawJob = rawJobCandidate.trim().replace(/^\/+|\/+$/g, '');
  if (!rawJob || rawJob !== targetJob) return false;

  const qBuildNum = parseQuestionBuildNumber(question);
  return Number.isInteger(qBuildNum) && qBuildNum === targetBuild;
}

export function isActiveQuestionStatus(status) {
  return ACTIVE_QUESTION_STATUSES.has(String(status || '').trim().toUpperCase());
}

function isPendingQuestionStatus(status) {
  return isActiveQuestionStatus(status);
}

function selectLatestQuestion(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  let best = candidates[0];
  let bestTs = Number.isFinite(Number(best?.createdTs)) ? Number(best.createdTs) : -Infinity;
  for (let i = 1; i < candidates.length; i += 1) {
    const item = candidates[i];
    const ts = Number.isFinite(Number(item?.createdTs)) ? Number(item.createdTs) : -Infinity;
    if (ts >= bestTs) {
      best = item;
      bestTs = ts;
    }
  }
  return best;
}

export function findQuestionForBuild(questionsOrJson, job, buildNumber, { activeOnly = true } = {}) {
  const list = extractQuestionsList(questionsOrJson);
  const matching = list.filter(
    (q) => questionMatchesTarget(q, job, buildNumber) && typeof q.id === 'string' && q.id.trim().length > 0
  );
  if (matching.length === 0) return null;
  const activeMatches = matching.filter((q) => isActiveQuestionStatus(q.status));
  if (activeOnly) {
    return selectLatestQuestion(activeMatches);
  }
  return activeMatches.length > 0 ? selectLatestQuestion(activeMatches) : selectLatestQuestion(matching);
}

function formatBuildPrLabel(gate) {
  return gate?.prNumber
    ? `Build #${gate.buildNumber} (PR #${gate.prNumber})`
    : `Build #${gate?.buildNumber ?? '?'}`;
}

export function classifyInactiveGateState({ gate, latestQuestion = null, buildStatus = null }) {
  const label = formatBuildPrLabel(gate);
  const qStatus = String(latestQuestion?.status || '').trim().toUpperCase();
  const buildFinished = buildStatus?.building === false;
  const buildResult = String(buildStatus?.result || buildStatus?.workflowStatus || '').trim().toUpperCase();
  const stageStatus = String(buildStatus?.approvalStage?.status || '').trim().toUpperCase();

  if (qStatus && !isActiveQuestionStatus(qStatus)) {
    if (qStatus === 'EXPIRED') {
      return {
        state: 'expired',
        resolvedVia: 'expired',
        callbackText: `${label} approval gate expired in Jenkins`,
        cardNote: `<i>⌛ ${escapeTelegramHtml(label)} approval gate expired in Jenkins.</i>`,
        showAlert: true,
      };
    }
    if (qStatus === 'ABORTED') {
      return {
        state: 'already_cancelled',
        resolvedVia: 'jenkins_web_ui',
        callbackText: `${label} was already aborted in Jenkins`,
        cardNote: `<i>🚫 ${escapeTelegramHtml(label)} was already aborted in Jenkins.</i>`,
        showAlert: false,
      };
    }
    if (qStatus === 'ANSWERED') {
      const decision = String(latestQuestion?.answer?.parameters?.DECISION || '').trim();
      if (decision && decision.toLowerCase().includes('cancel')) {
        if (buildFinished) {
          const resultLabel = buildResult || 'ABORTED';
          return {
            state: 'finished',
            resolvedVia: 'jenkins_web_ui',
            callbackText: `${label} already finished (${resultLabel})`,
            cardNote: `<i>🚫 ${escapeTelegramHtml(label)} was cancelled in Jenkins (${escapeTelegramHtml(resultLabel)}).</i>`,
            showAlert: false,
          };
        }
        return {
          state: 'already_cancelled',
          resolvedVia: 'jenkins_web_ui',
          callbackText: `${label} was already cancelled in Jenkins`,
          cardNote: `<i>🚫 ${escapeTelegramHtml(label)} was already cancelled in Jenkins.</i>`,
          showAlert: false,
        };
      }
      if (buildFinished) {
        const resultLabel = buildResult || 'SUCCESS';
        return {
          state: 'finished',
          resolvedVia: 'jenkins_web_ui',
          callbackText: `${label} already finished (${resultLabel})`,
          cardNote: `<i>ℹ️ ${escapeTelegramHtml(label)} already finished (${escapeTelegramHtml(resultLabel)}).</i>`,
          showAlert: false,
        };
      }
      const actionInProgress = isSsmRefreshJob(gate?.job) ? 'refresh in progress' : 'merge in progress';
      return {
        state: 'already_approved',
        resolvedVia: 'jenkins_web_ui',
        callbackText: `${label} is already approved — ${actionInProgress}`,
        cardNote: `<i>ℹ️ ${escapeTelegramHtml(label)} is already approved in Jenkins — ${actionInProgress}.</i>`,
        showAlert: false,
      };
    }
  }

  if (buildFinished) {
    const resultLabel = buildResult || 'FINISHED';
    return {
      state: 'finished',
      resolvedVia: 'jenkins_build_finished',
      callbackText: `${label} already finished (${resultLabel})`,
      cardNote: `<i>ℹ️ ${escapeTelegramHtml(label)} already finished (${escapeTelegramHtml(resultLabel)}).</i>`,
      showAlert: false,
    };
  }

  if (buildStatus?.building === true) {
    if (stageStatus === 'SUCCESS') {
      const actionInProgress = isSsmRefreshJob(gate?.job) ? 'refresh in progress' : 'merge in progress';
      return {
        state: 'already_approved',
        resolvedVia: 'jenkins_web_ui',
        callbackText: `${label} is already approved — ${actionInProgress}`,
        cardNote: `<i>ℹ️ ${escapeTelegramHtml(label)} is already approved in Jenkins — ${actionInProgress}.</i>`,
        showAlert: false,
      };
    }
    if (stageStatus === 'ABORTED') {
      return {
        state: 'already_cancelled',
        resolvedVia: 'jenkins_web_ui',
        callbackText: `${label} was already cancelled/aborted in Jenkins`,
        cardNote: `<i>🚫 ${escapeTelegramHtml(label)} approval gate was aborted in Jenkins.</i>`,
        showAlert: false,
      };
    }
    if (stageStatus === 'FAILED' || stageStatus === 'UNSTABLE') {
      return {
        state: 'already_cancelled',
        resolvedVia: 'jenkins_web_ui',
        callbackText: `${label} approval gate already ended (${stageStatus})`,
        cardNote: `<i>❌ ${escapeTelegramHtml(label)} approval gate ended (${escapeTelegramHtml(stageStatus)}).</i>`,
        showAlert: false,
      };
    }
    if (!stageStatus || IN_PROGRESS_STAGE_STATUSES.has(stageStatus)) {
      return {
        state: 'initializing',
        resolvedVia: null,
        callbackText: `${label} approval gate is still initializing — tap again shortly`,
        cardNote: '',
        showAlert: true,
      };
    }
  }

  return {
    state: 'not_active',
    resolvedVia: null,
    callbackText: 'Approval gate not active in Jenkins',
    cardNote: '',
    showAlert: true,
  };
}

export function createJenkinsInteractiveClient({
  jenkinsBaseUrl,
  jenkinsUser,
  jenkinsApiToken,
  fetchImpl = fetch,
  requestTimeoutMs = DEFAULT_JENKINS_REQUEST_TIMEOUT_MS,
  secretsToRedact = [],
}) {
  const baseUrl = validateJenkinsBaseUrl(jenkinsBaseUrl);
  const user = validateJenkinsApprovalUser(jenkinsUser);
  const basicAuthValue = Buffer.from(`${user}:${jenkinsApiToken}`, 'utf8').toString('base64');
  const basicHeader = `Basic ${basicAuthValue}`;
  const allSecrets = [...secretsToRedact, jenkinsApiToken, basicAuthValue];

  async function requestJson(method, endpoint, { body, extraHeaders = {}, timeoutMs = requestTimeoutMs } = {}) {
    const url = `${baseUrl}${endpoint}`;
    const headers = {
      Authorization: basicHeader,
      Accept: 'application/json',
      ...extraHeaders,
    };
    const init = {
      method,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    let response;
    try {
      response = await fetchImpl(url, init);
    } catch (error) {
      const safe = formatFetchErrorDetail(error, allSecrets);
      throw new Error(`Jenkins REST request failed (${method} ${endpoint}): ${safe}`);
    }

    const rawText = await response.text();
    let json = null;
    if (rawText) {
      try {
        json = JSON.parse(rawText);
      } catch {
        json = null;
      }
    }
    const setCookie = typeof response.headers?.get === 'function' ? response.headers.get('set-cookie') : null;
    return {
      status: response.status,
      ok: response.ok,
      json,
      text: redactBridgeSecrets(rawText, allSecrets),
      setCookie,
    };
  }

  async function fetchCrumb() {
    const res = await requestJson('GET', '/crumbIssuer/api/json');
    if (res.status === 404) {
      return { headers: {} };
    }
    if (!res.ok) {
      throw new Error(`Jenkins crumbIssuer failed with HTTP ${res.status}`);
    }
    const field = res.json?.crumbRequestField;
    const crumb = res.json?.crumb;
    const headers = {};
    if (typeof field === 'string' && field && typeof crumb === 'string' && crumb) {
      headers[field] = crumb;
    }
    if (res.setCookie) {
      const cookiePairs = res.setCookie
        .split(/,(?=\s*[A-Za-z0-9_-]+=)/)
        .map((part) => part.split(';')[0].trim())
        .filter(Boolean);
      if (cookiePairs.length > 0) {
        headers.Cookie = cookiePairs.join('; ');
      }
    }
    return { headers };
  }

  async function checkHealth() {
    try {
      const res = await requestJson('GET', '/interactive-input/api/v1/health', { timeoutMs: Math.min(3000, requestTimeoutMs) });
      return res.ok;
    } catch {
      return false;
    }
  }

  async function lookupQuestionsForBuild(job, buildNumber, { timeoutMs = requestTimeoutMs } = {}) {
    // Canonical Stapler doIndex collection route requires trailing slash (bare /questions returns HTTP 302).
    // Passing ?job=<job>&build=<n> hits QuestionStore.listForBuild(job, build) which returns both active
    // WAITING and terminal (ANSWERED/ABORTED/EXPIRED) questions regardless of userScopedNotifications.
    const endpoint = `/interactive-input/api/v1/questions/?job=${encodeURIComponent(job)}&build=${encodeURIComponent(String(buildNumber))}`;
    const res = await requestJson('GET', endpoint, { timeoutMs });
    if (!res.ok) {
      throw new Error(`Fetching Jenkins interactive questions failed with HTTP ${res.status}`);
    }
    const active = findQuestionForBuild(res.json, job, buildNumber, { activeOnly: true });
    const latest = active || findQuestionForBuild(res.json, job, buildNumber, { activeOnly: false });
    return { active, latest };
  }

  async function findPendingQuestion(job, buildNumber, opts = {}) {
    const { active } = await lookupQuestionsForBuild(job, buildNumber, opts);
    return active || null;
  }

  async function getBuildStatus(job, buildNumber, { timeoutMs = requestTimeoutMs } = {}) {
    const encodedJobPath = String(job)
      .trim()
      .replace(/^\/+|\/+$/g, '')
      .split('/')
      .map(encodeURIComponent)
      .join('/job/');
    const buildSegment = encodeURIComponent(String(buildNumber));

    let buildJson = null;
    let wfJson = null;

    const buildRes = await requestJson(
      'GET',
      `/job/${encodedJobPath}/${buildSegment}/api/json?tree=number,building,result,url`,
      { timeoutMs }
    );
    if (buildRes.ok && buildRes.json && typeof buildRes.json === 'object') {
      buildJson = buildRes.json;
    } else if (buildRes.status !== 404) {
      throw new Error(`Fetching Jenkins build status for ${job}#${buildNumber} failed with HTTP ${buildRes.status}`);
    }

    try {
      const wfRes = await requestJson(
        'GET',
        `/job/${encodedJobPath}/${buildSegment}/wfapi/describe`,
        { timeoutMs }
      );
      if (wfRes.ok && wfRes.json && typeof wfRes.json === 'object') {
        wfJson = wfRes.json;
      }
    } catch {
      // wfapi/describe is best-effort; api/json alone still reports building/result.
    }

    if (!buildJson && !wfJson) {
      return {
        available: false,
        building: null,
        result: null,
        workflowStatus: null,
        approvalStage: null,
        stages: [],
      };
    }

    const stages = Array.isArray(wfJson?.stages) ? wfJson.stages : [];
    const expectedStageName = isSsmRefreshJob(job) ? PROD_SSM_APPROVAL_STAGE_NAME : APPROVAL_GATE_STAGE_NAME;
    const matchedStage =
      stages.find((s) => s && typeof s.name === 'string' && s.name.trim() === expectedStageName) ||
      stages.find((s) => s && typeof s.name === 'string' && APPROVAL_GATE_STAGE_NAMES.has(s.name.trim()));
    const workflowStatus = typeof wfJson?.status === 'string' && wfJson.status.trim()
      ? wfJson.status.trim().toUpperCase()
      : null;

    let building = typeof buildJson?.building === 'boolean' ? buildJson.building : null;
    if (building === null && workflowStatus) {
      building = workflowStatus === 'IN_PROGRESS' || workflowStatus === 'PAUSED_PENDING_INPUT';
    }
    const result = typeof buildJson?.result === 'string' && buildJson.result.trim()
      ? buildJson.result.trim().toUpperCase()
      : null;

    return {
      available: true,
      building,
      result,
      workflowStatus,
      approvalStage: matchedStage
        ? {
            name: matchedStage.name,
            status: String(matchedStage.status || '').trim().toUpperCase(),
          }
        : null,
      stages,
    };
  }

  async function getQuestion(questionId) {
    // Canonical Stapler QuestionEndpoint.doIndex route requires trailing slash (bare /questions/<id> returns HTTP 302).
    const res = await requestJson('GET', `/interactive-input/api/v1/questions/${encodeURIComponent(questionId)}/`);
    if (res.status === 404) {
      return { found: false, status: 404, question: null };
    }
    if (!res.ok) {
      throw new Error(`Fetching Jenkins question '${questionId}' failed with HTTP ${res.status}`);
    }
    return { found: true, status: res.status, question: res.json };
  }

  function resolveDecisionChoiceForQuestion(question, requestedDecision) {
    const fallback = String(requestedDecision ?? '').trim();
    const params = Array.isArray(question?.parameters) ? question.parameters : [];
    const decisionParam = params.find((p) => p && String(p.name || '').trim() === 'DECISION');
    const choices = Array.isArray(decisionParam?.choices)
      ? decisionParam.choices.map((c) => String(c ?? '').trim()).filter(Boolean)
      : [];
    if (choices.length === 0 || choices.includes(fallback)) {
      return fallback;
    }
    if (/(?:cancel|abort|reject)/i.test(fallback)) {
      const matchedCancel = choices.find((c) => /(?:cancel|abort|reject)/i.test(c));
      if (matchedCancel) return matchedCancel;
    } else {
      const matchedApprove = choices.find(
        (c) => /(?:approve|confirm)/i.test(c) && !/(?:cancel|abort|reject)/i.test(c)
      );
      if (matchedApprove) return matchedApprove;
    }
    return fallback;
  }

  async function answerQuestion({ questionId, job, buildNumber, decision, cancelReason = '' }) {
    // 1. Verify live question status is still WAITING/PENDING and belongs to sample#<buildNumber>
    const lookup = await getQuestion(questionId);
    if (!lookup.found) {
      return { ok: false, conflict: true, reason: 'Question no longer exists', question: null };
    }
    const q = lookup.question;
    if (
      q &&
      (q.jobFullName !== undefined ||
        q.jobName !== undefined ||
        q.job !== undefined ||
        q.runNumber !== undefined ||
        q.buildNumber !== undefined)
    ) {
      if (!questionMatchesTarget(q, job, buildNumber)) {
        throw new Error(`Question '${questionId}' does not match ${job}#${buildNumber}.`);
      }
    }
    if (q && q.status !== undefined && !isPendingQuestionStatus(q.status)) {
      return { ok: false, conflict: true, reason: `Question status is '${q.status}'`, question: q };
    }

    const resolvedDecision = resolveDecisionChoiceForQuestion(q, decision);

    // 2. Fetch CSRF crumb (gracefully handling 404 when crumb issuer is disabled)
    const { headers: crumbHeaders } = await fetchCrumb();

    // 3. Submit answer
    const answerRes = await requestJson(
      'POST',
      `/interactive-input/api/v1/questions/${encodeURIComponent(questionId)}/answer`,
      {
        extraHeaders: crumbHeaders,
        body: {
          parameters: {
            DECISION: resolvedDecision,
            CANCEL_REASON: String(cancelReason ?? ''),
          },
        },
      }
    );

    if (answerRes.status === 409) {
      return { ok: false, conflict: true, reason: 'Already answered in Jenkins Web UI (HTTP 409)', question: null };
    }
    if (!answerRes.ok) {
      throw new Error(`Jenkins answer API failed with HTTP ${answerRes.status}: ${answerRes.text.slice(0, 200)}`);
    }
    return { ok: true, conflict: false, data: answerRes.json };
  }

  return {
    checkHealth,
    lookupQuestionsForBuild,
    findPendingQuestion,
    findQuestionForBuild: findPendingQuestion,
    getBuildStatus,
    getQuestion,
    answerQuestion,
  };
}

export const DEFAULT_TELEGRAM_METHOD_MAX_RETRIES = 2;
export const DEFAULT_TELEGRAM_RETRY_BASE_DELAY_MS = 250;
const IDEMPOTENT_RETRYABLE_TELEGRAM_METHODS = new Set(['answerCallbackQuery', 'editMessageText']);
const PRE_WRITE_ONLY_RETRYABLE_TELEGRAM_METHODS = new Set(['sendMessage']);
const RETRYABLE_TELEGRAM_HTTP_STATUSES = new Set([502, 503, 504]);

const PRE_WRITE_CONNECT_ERROR_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);

const PRE_WRITE_CONNECT_MESSAGE_PATTERNS = [
  /Connect Timeout Error/i,
  /\bUND_ERR_CONNECT_TIMEOUT\b/,
  /\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH)\b/,
  /Client network socket disconnected before secure TLS connection was established/i,
];

const INDETERMINATE_POST_CONNECT_ERROR_NAMES = new Set([
  'TimeoutError',
  'AbortError',
]);

const INDETERMINATE_POST_CONNECT_ERROR_CODES = new Set([
  'ECONNRESET',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ABORT_ERR',
]);

const INDETERMINATE_POST_CONNECT_MESSAGE_PATTERNS = [
  /The operation was aborted due to timeout/i,
  /\b(?:TimeoutError|AbortError|ECONNRESET|UND_ERR_SOCKET|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)\b/,
];

function defaultTelegramRetryDelay(ms, signal) {
  return new Promise((resolve) => {
    if (!Number.isFinite(ms) || ms <= 0 || signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isNonRetryableFetchError(error) {
  const msg = String(error?.message || '');
  const causeMsg = String(error?.cause?.message || '');
  const causeCode = String(error?.cause?.code || '');
  return (
    causeCode === 'ERR_UNEXPECTED_REDIRECT' ||
    /redirect/i.test(msg) ||
    /redirect/i.test(causeMsg)
  );
}

function hasIndeterminateErrorSignal(error, visited = new Set(), depth = 0) {
  if (!error || typeof error !== 'object' || visited.has(error) || depth > 8) {
    return false;
  }
  visited.add(error);
  if (error.isIndeterminateDeliveryError === true) {
    return true;
  }
  if (
    Number.isInteger(error.statusCode) &&
    (RETRYABLE_TELEGRAM_HTTP_STATUSES.has(error.statusCode) || error.statusCode >= 500)
  ) {
    return true;
  }
  if (INDETERMINATE_POST_CONNECT_ERROR_NAMES.has(String(error.name || ''))) {
    return true;
  }
  if (INDETERMINATE_POST_CONNECT_ERROR_CODES.has(String(error.code || ''))) {
    return true;
  }
  const msg = String(error.message || '');
  if (INDETERMINATE_POST_CONNECT_MESSAGE_PATTERNS.some((pattern) => pattern.test(msg))) {
    return true;
  }
  if (error.cause && hasIndeterminateErrorSignal(error.cause, visited, depth + 1)) {
    return true;
  }
  if (Array.isArray(error.errors) && error.errors.some((sub) => hasIndeterminateErrorSignal(sub, visited, depth + 1))) {
    return true;
  }
  return false;
}

function hasPreWriteConnectErrorSignal(error, visited = new Set(), depth = 0) {
  if (!error || typeof error !== 'object' || visited.has(error) || depth > 8) {
    return false;
  }
  visited.add(error);
  if (Number.isInteger(error.statusCode)) {
    return false;
  }
  if (PRE_WRITE_CONNECT_ERROR_CODES.has(String(error.code || ''))) {
    return true;
  }
  const msg = String(error.message || '');
  if (PRE_WRITE_CONNECT_MESSAGE_PATTERNS.some((pattern) => pattern.test(msg))) {
    return true;
  }
  if (error.cause && hasPreWriteConnectErrorSignal(error.cause, visited, depth + 1)) {
    return true;
  }
  if (Array.isArray(error.errors) && error.errors.length > 0) {
    return error.errors.every((sub) => isProvablyPreWriteConnectError(sub));
  }
  return false;
}

export function isProvablyPreWriteConnectError(error) {
  if (!error || typeof error !== 'object') return false;
  if (isNonRetryableFetchError(error)) return false;
  if (Number.isInteger(error.statusCode)) return false;
  if (hasIndeterminateErrorSignal(error)) return false;
  if (error.isPreWriteConnectError === true) return true;
  return hasPreWriteConnectErrorSignal(error);
}

export function isIndeterminatePostConnectError(error) {
  if (!error || typeof error !== 'object') return false;
  if (isNonRetryableFetchError(error)) return false;
  if (hasIndeterminateErrorSignal(error)) return true;
  if (Number.isInteger(error.statusCode)) {
    return error.statusCode >= 500;
  }
  return !isProvablyPreWriteConnectError(error);
}

export function createTelegramApiClient({
  botToken,
  telegramApiBase = DEFAULT_TELEGRAM_API_BASE,
  fetchImpl = fetch,
  secretsToRedact = [],
  requestTimeoutMs = DEFAULT_TELEGRAM_REQUEST_TIMEOUT_MS,
  maxRetries = DEFAULT_TELEGRAM_METHOD_MAX_RETRIES,
  retryBaseDelayMs = DEFAULT_TELEGRAM_RETRY_BASE_DELAY_MS,
  retryDelay = defaultTelegramRetryDelay,
}) {
  const apiBase = validateTelegramApiBase(telegramApiBase);
  const allSecrets = [...secretsToRedact, botToken];
  const configuredRequestTimeoutMs = Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
    ? requestTimeoutMs
    : DEFAULT_TELEGRAM_REQUEST_TIMEOUT_MS;
  const configuredMaxRetries = Number.isInteger(maxRetries) && maxRetries >= 0
    ? maxRetries
    : DEFAULT_TELEGRAM_METHOD_MAX_RETRIES;
  const configuredRetryBaseDelayMs = Number.isFinite(retryBaseDelayMs) && retryBaseDelayMs >= 0
    ? retryBaseDelayMs
    : DEFAULT_TELEGRAM_RETRY_BASE_DELAY_MS;
  const delayFn = typeof retryDelay === 'function' ? retryDelay : defaultTelegramRetryDelay;

  async function callMethod(
    method,
    payload,
    { timeoutMs = configuredRequestTimeoutMs, signal, maxRetries: callMaxRetries } = {}
  ) {
    const url = `${apiBase}/bot${botToken}/${method}`;
    const bodyStr = JSON.stringify(payload);
    const isIdempotentMethod = IDEMPOTENT_RETRYABLE_TELEGRAM_METHODS.has(method);
    const isPreWriteOnlyMethod = PRE_WRITE_ONLY_RETRYABLE_TELEGRAM_METHODS.has(method);
    const effectiveMaxRetries = (isIdempotentMethod || isPreWriteOnlyMethod)
      ? Math.max(0, Number.isInteger(callMaxRetries) ? callMaxRetries : configuredMaxRetries)
      : 0;

    for (let attempt = 0; attempt <= effectiveMaxRetries; attempt += 1) {
      const combinedSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);

      let response;
      let rawText;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: bodyStr,
          redirect: 'error',
          signal: combinedSignal,
        });
        rawText = await response.text();
      } catch (error) {
        const safe = formatFetchErrorDetail(error, allSecrets);
        const wrapped = new Error(`Telegram ${method} network error: ${safe}`);
        wrapped.cause = error;
        wrapped.isAbort = error?.name === 'AbortError' || error?.name === 'TimeoutError';
        const nonRetryable = isNonRetryableFetchError(error);
        const preWriteConnectError = !nonRetryable && isProvablyPreWriteConnectError(error);
        wrapped.isPreWriteConnectError = preWriteConnectError;
        wrapped.isIndeterminateDeliveryError = !nonRetryable && !preWriteConnectError;
        const canRetry =
          attempt < effectiveMaxRetries &&
          !signal?.aborted &&
          !nonRetryable &&
          (isIdempotentMethod || (isPreWriteOnlyMethod && preWriteConnectError));
        if (canRetry) {
          await delayFn(configuredRetryBaseDelayMs * Math.pow(2, attempt), signal);
          if (signal?.aborted) {
            throw wrapped;
          }
          continue;
        }
        throw wrapped;
      }

      let json = null;
      if (rawText) {
        try {
          json = JSON.parse(rawText);
        } catch {
          json = null;
        }
      }

      if (!response.ok || !json?.ok) {
        const desc = redactBridgeSecrets(json?.description || rawText || `HTTP ${response.status}`, allSecrets);
        const err = new Error(`Telegram ${method} failed (HTTP ${response.status}): ${desc}`);
        err.statusCode = response.status;
        err.telegramDescription = desc;
        err.retryAfterSeconds = Number.isFinite(Number(json?.parameters?.retry_after))
          ? Number(json.parameters.retry_after)
          : null;
        err.isPreWriteConnectError = false;
        err.isIndeterminateDeliveryError =
          RETRYABLE_TELEGRAM_HTTP_STATUSES.has(response.status) || response.status >= 500;
        const canRetryStatus =
          isIdempotentMethod &&
          attempt < effectiveMaxRetries &&
          !signal?.aborted &&
          RETRYABLE_TELEGRAM_HTTP_STATUSES.has(response.status);
        if (canRetryStatus) {
          await delayFn(configuredRetryBaseDelayMs * Math.pow(2, attempt), signal);
          if (signal?.aborted) {
            throw err;
          }
          continue;
        }
        throw err;
      }

      return json.result;
    }
  }

  async function sendMessage({ chatId, text, replyMarkup }) {
    const body = {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    };
    if (replyMarkup) {
      body.reply_markup = replyMarkup;
    }
    return callMethod('sendMessage', body);
  }

  async function editMessageText({ chatId, messageId, text, replyMarkup }) {
    const body = {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    };
    if (replyMarkup !== undefined) {
      body.reply_markup = replyMarkup;
    }
    try {
      return await callMethod('editMessageText', body);
    } catch (error) {
      if (
        (error?.statusCode === undefined || error?.statusCode === 400) &&
        typeof error?.telegramDescription === 'string' &&
        /message is not modified/i.test(error.telegramDescription)
      ) {
        return { message_id: messageId, notModified: true };
      }
      throw error;
    }
  }

  async function answerCallbackQuery({ callbackQueryId, text, showAlert = false }) {
    const body = {
      callback_query_id: callbackQueryId,
    };
    if (text) {
      body.text = String(text).slice(0, 200);
    }
    if (showAlert) {
      body.show_alert = true;
    }
    return callMethod('answerCallbackQuery', body);
  }

  async function getUpdates({ offset, timeoutSeconds = 25, httpTimeoutMs = 35_000, signal }) {
    const body = {
      timeout: timeoutSeconds,
      allowed_updates: ['callback_query', 'message'],
    };
    if (Number.isInteger(offset) && offset > 0) {
      body.offset = offset;
    }
    return callMethod('getUpdates', body, { timeoutMs: httpTimeoutMs, signal });
  }

  return {
    callMethod,
    sendMessage,
    editMessageText,
    answerCallbackQuery,
    getUpdates,
  };
}

function computeLatencyStats(samples) {
  if (!samples || samples.length === 0) {
    return { last: null, p95: null };
  }
  const last = samples[samples.length - 1];
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return { last, p95: sorted[idx] };
}

export function createTelegramJenkinsBridge(options = {}) {
  const host = validateListenHost(options.host ?? DEFAULT_LISTEN_HOST);
  const port = validateListenPort(options.port ?? DEFAULT_LISTEN_PORT, { allowZero: Boolean(options.allowZeroPort) });
  const { telegramChatId, telegramAllowedUserId } = validatePrivateDmIds(
    options.telegramChatId,
    options.telegramAllowedUserId
  );
  const secrets = validateBridgeSecrets({
    botToken: options.botToken,
    callbackSigningSecret: options.callbackSigningSecret,
    hookToken: options.hookToken,
    jenkinsApiToken: options.jenkinsApiToken,
  });
  const jenkinsBaseUrl = validateJenkinsBaseUrl(options.jenkinsBaseUrl ?? DEFAULT_JENKINS_BASE_URL);
  const jenkinsUser = validateJenkinsApprovalUser(options.jenkinsUser ?? DEFAULT_JENKINS_APPROVAL_USER);
  const telegramApiBase = validateTelegramApiBase(options.telegramApiBase ?? DEFAULT_TELEGRAM_API_BASE);
  const allowedJobs = parseAllowedJenkinsJobs(options.allowedJobs);
  const localPreviewHealthzUrl =
    options.localPreviewHealthzUrl === null
      ? null
      : validateLocalPreviewHealthzUrl(options.localPreviewHealthzUrl ?? DEFAULT_LOCAL_PREVIEW_HEALTHZ_URL);
  const localPreviewHealthzTimeoutMs = Math.max(
    1,
    Math.min(
      DEFAULT_LOCAL_PREVIEW_HEALTHZ_TIMEOUT_MS,
      Number(options.localPreviewHealthzTimeoutMs) || DEFAULT_LOCAL_PREVIEW_HEALTHZ_TIMEOUT_MS
    )
  );

  const stateDir = path.resolve(options.stateDir || DEFAULT_BRIDGE_ROOT_DIR);
  const stateFilePath = path.join(stateDir, 'state.json');
  const fsModule = options.fsModule || fs;
  const fetchImpl = options.fetchImpl || fetch;
  const sleep = options.sleep || ((ms, signal) => new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  }));
  const now = options.now || (() => Date.now());
  const random = options.random || (() => Math.random());
  const logger = options.logger || {
    info: (msg) => console.log(msg),
    warn: (msg) => console.warn(msg),
    error: (msg) => console.error(msg),
  };

  const pollEnabled = options.pollEnabled !== false;
  const pollTimeoutSeconds = options.pollTimeoutSeconds ?? 25;
  const pollHttpTimeoutMs = options.pollHttpTimeoutMs ?? 35_000;
  const pollBaseBackoffMs = options.pollBaseBackoffMs ?? 1000;
  const pollMaxBackoffMs = options.pollMaxBackoffMs ?? 30_000;
  const pollJitterMaxMs = options.pollJitterMaxMs ?? 500;
  const pollStallThresholdMs = options.pollStallThresholdMs ?? POLL_STALL_THRESHOLD_MS;
  const questionPollTimeoutMs = options.questionPollTimeoutMs ?? 15_000;
  const questionPollIntervalsMs = options.questionPollIntervalsMs || [150, 250, 500, 500, 1000];
  const callbackQuestionWaitMs = options.callbackQuestionWaitMs ?? DEFAULT_CALLBACK_QUESTION_WAIT_MS;
  const callbackQuestionPollIntervalMs = options.callbackQuestionPollIntervalMs ?? DEFAULT_CALLBACK_QUESTION_POLL_INTERVAL_MS;
  const pendingGateSyncIntervalMs = options.pendingGateSyncIntervalMs ?? DEFAULT_PENDING_GATE_SYNC_INTERVAL_MS;
  const jenkinsHealthCacheMs = options.jenkinsHealthCacheMs ?? 5000;

  const allSecrets = [
    secrets.botToken,
    secrets.callbackSigningSecret,
    secrets.hookToken,
    secrets.jenkinsApiToken,
    Buffer.from(`${jenkinsUser}:${secrets.jenkinsApiToken}`, 'utf8').toString('base64'),
  ];

  const telegramClient = options.telegramClient || createTelegramApiClient({
    botToken: secrets.botToken,
    telegramApiBase,
    fetchImpl,
    secretsToRedact: allSecrets,
    requestTimeoutMs: options.telegramRequestTimeoutMs,
    maxRetries: options.telegramMaxRetries,
    retryBaseDelayMs: options.telegramRetryBaseDelayMs,
    retryDelay: options.telegramRetryDelay,
  });

  const jenkinsClient = options.jenkinsClient || createJenkinsInteractiveClient({
    jenkinsBaseUrl,
    jenkinsUser,
    jenkinsApiToken: secrets.jenkinsApiToken,
    fetchImpl,
    secretsToRedact: allSecrets,
  });

  function logSafe(level, msg) {
    const safe = redactBridgeSecrets(msg, allSecrets);
    if (typeof logger[level] === 'function') {
      logger[level](safe);
    }
  }

  // Persistent state
  const state = {
    version: 1,
    lastUpdateOffset: 0,
    gates: {},
    consumedNonces: [],
  };

  function pruneState() {
    const cutoff = now() - GATE_RETENTION_MS;
    for (const [key, gate] of Object.entries(state.gates)) {
      if (!gate || typeof gate !== 'object' || (Number.isFinite(gate.expiresAtMs) && gate.expiresAtMs < cutoff)) {
        delete state.gates[key];
      }
    }
    if (state.consumedNonces.length > MAX_CONSUMED_NONCES) {
      state.consumedNonces = state.consumedNonces.slice(state.consumedNonces.length - MAX_CONSUMED_NONCES);
    }
  }

  function loadState() {
    ensurePrivateDir(stateDir, fsModule);
    if (!fsModule.existsSync(stateFilePath)) {
      return;
    }
    try {
      const parsed = JSON.parse(fsModule.readFileSync(stateFilePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        if (Number.isInteger(parsed.lastUpdateOffset) && parsed.lastUpdateOffset >= 0) {
          state.lastUpdateOffset = parsed.lastUpdateOffset;
        }
        if (parsed.gates && typeof parsed.gates === 'object' && !Array.isArray(parsed.gates)) {
          const migratedGates = {};
          for (const [rawKey, rawGate] of Object.entries(parsed.gates)) {
            if (!rawGate || typeof rawGate !== 'object') continue;
            if (LEGACY_BARE_GATE_KEY_PATTERN.test(rawKey)) {
              const job = typeof rawGate.job === 'string' && rawGate.job.trim() ? rawGate.job.trim() : 'sample';
              const buildNumber = Number(rawGate.buildNumber || rawKey);
              const namespacedKey = makeGateKey(job, buildNumber);
              if (!Object.prototype.hasOwnProperty.call(parsed.gates, namespacedKey)) {
                migratedGates[namespacedKey] = { ...rawGate, job, buildNumber };
              }
            } else {
              migratedGates[rawKey] = rawGate;
            }
          }
          state.gates = migratedGates;
        }
        if (Array.isArray(parsed.consumedNonces)) {
          state.consumedNonces = parsed.consumedNonces.filter((n) => typeof n === 'string');
        }
      }
      pruneState();
    } catch (error) {
      logSafe('warn', `Failed to load state.json, starting fresh: ${error?.message || error}`);
    }
  }

  function persistState() {
    pruneState();
    writeJsonAtomic0600(stateFilePath, state, fsModule);
  }

  loadState();

  // Runtime metrics & liveness
  const startedAtMs = now();
  let pollRunning = false;
  let consecutivePollFailures = 0;
  let lastPollSuccessMs = null;
  let pollAbortController = null;
  let pollLoopPromise = null;
  let pendingGateSyncPromise = null;
  let pendingGateSyncInFlight = false;
  const activeQuestionWatchers = new Map();
  const gateCardUpdateQueues = new Map();
  const gateCardSendInFlight = new Map();
  const gateEventInFlight = new Map();
  const latencySamples = [];

  let cachedJenkinsHealth = { checkedAtMs: -Infinity, reachable: true };

  function recordLatency(ms) {
    const value = Math.max(0, Math.round(ms));
    latencySamples.push(value);
    if (latencySamples.length > MAX_LATENCY_SAMPLES) {
      latencySamples.shift();
    }
  }

  async function isJenkinsReachableCached() {
    const currentMs = now();
    if (currentMs - cachedJenkinsHealth.checkedAtMs < jenkinsHealthCacheMs) {
      return cachedJenkinsHealth.reachable;
    }
    const reachable = await jenkinsClient.checkHealth();
    cachedJenkinsHealth = { checkedAtMs: now(), reachable };
    return reachable;
  }

  function countPendingGates() {
    const currentMs = now();
    let count = 0;
    for (const gate of Object.values(state.gates)) {
      if (gate && !gate.consumed && currentMs < gate.expiresAtMs) {
        count += 1;
      }
    }
    return count;
  }

  async function getHealthSnapshot() {
    const jenkinsReachable = await isJenkinsReachableCached();
    const currentMs = now();
    const referenceMs = lastPollSuccessMs ?? startedAtMs;
    const pollStalled = pollEnabled && (currentMs - referenceMs > pollStallThresholdMs);
    const healthy =
      jenkinsReachable &&
      consecutivePollFailures <= MAX_CONSECUTIVE_POLL_FAILURES &&
      !pollStalled &&
      (!pollEnabled || pollRunning || lastPollSuccessMs !== null);

    return {
      statusCode: healthy ? 200 : 503,
      body: {
        ok: healthy,
        status: healthy ? 'nominal' : 'degraded',
        pollLiveness: {
          running: pollRunning,
          consecutiveFailures: consecutivePollFailures,
          lastPollSuccessAt: lastPollSuccessMs !== null ? new Date(lastPollSuccessMs).toISOString() : null,
          lastUpdateOffset: state.lastUpdateOffset,
        },
        jenkinsReachable,
        pendingGatesCount: countPendingGates(),
        dispatchLatencyMs: computeLatencyStats(latencySamples),
      },
    };
  }

  function markGateConsumed(gate, resolvedVia) {
    gate.consumed = true;
    gate.mainConfirmArmed = false;
    gate.pendingForceReplyMessageId = null;
    gate.forceReplyExpiresAtMs = null;
    gate.resolvedVia = gate.resolvedVia || resolvedVia;
    gate.resolvedAtMs = now();
    if (gate.nonce && !state.consumedNonces.includes(gate.nonce)) {
      state.consumedNonces.push(gate.nonce);
    }
    cancelQuestionWatcher(gate.job, gate.buildNumber);
    persistState();
  }

  function cancelQuestionWatcher(job, buildNumber) {
    const key = makeGateKey(job, buildNumber);
    const existing = activeQuestionWatchers.get(key);
    if (existing) {
      existing.abort();
      activeQuestionWatchers.delete(key);
    }
  }

  function sleepWithSignal(ms, signal) {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  function enqueueGateCardUpdate(gate, fn) {
    const key = makeGateKey(gate.job, gate.buildNumber);
    const prev = gateCardUpdateQueues.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tracked = next.catch(() => {}).finally(() => {
      if (gateCardUpdateQueues.get(key) === tracked) {
        gateCardUpdateQueues.delete(key);
      }
    });
    gateCardUpdateQueues.set(key, tracked);
    return next;
  }

  async function lookupQuestionsForGate(gate, opts = {}) {
    if (typeof jenkinsClient.lookupQuestionsForBuild === 'function') {
      return jenkinsClient.lookupQuestionsForBuild(gate.job, gate.buildNumber, opts);
    }
    const active = await jenkinsClient.findPendingQuestion(gate.job, gate.buildNumber, opts);
    return { active, latest: active };
  }

  async function safeGetBuildStatusForGate(gate, opts = {}) {
    if (typeof jenkinsClient.getBuildStatus !== 'function') {
      return {
        available: false,
        building: null,
        result: null,
        workflowStatus: null,
        approvalStage: null,
        stages: [],
      };
    }
    try {
      return await jenkinsClient.getBuildStatus(gate.job, gate.buildNumber, opts);
    } catch (error) {
      logSafe('warn', `Failed fetching Jenkins build status for ${gate.job}#${gate.buildNumber}: ${error?.message || error}`);
      return {
        available: false,
        building: null,
        result: null,
        workflowStatus: null,
        approvalStage: null,
        stages: [],
      };
    }
  }

  async function sendApprovalCardForGate(gate, statusNote = '', { isInitializingNote = false } = {}) {
    const key = makeGateKey(gate.job, gate.buildNumber);

    // Single-flight initial card send lock across handleEvent and pollForInteractiveQuestion:
    // concurrent callers never fire parallel sendMessage calls for the same gate.
    if (!gate.messageId) {
      if (gate.consumed || gate.buttonsLocked || gate.cardSendIndeterminate) {
        return null;
      }
      const inFlightSend = gateCardSendInFlight.get(key);
      if (inFlightSend) {
        const existingMessageId = await inFlightSend;
        if (!existingMessageId || gate.consumed || gate.buttonsLocked || gate.cardSendIndeterminate) {
          return existingMessageId;
        }
        // Only fall through to editMessageText if the initial card showed an initializing note
        // and we now have a non-initializing update (e.g. questionId arrived).
        if (!gate.initializingNoteShown || isInitializingNote) {
          return existingMessageId;
        }
      }
    }

    if (!gate.messageId) {
      let initialSendPromise;
      initialSendPromise = enqueueGateCardUpdate(gate, async () => {
        try {
          if (gate.consumed || gate.buttonsLocked || gate.cardSendIndeterminate) return null;
          if (!isSsmRefreshJob(gate.job) && !gate.cloudflareTunnelUrl && !gate.tunnelFallbackAttempted && !gate.messageId && localPreviewHealthzUrl) {
            gate.tunnelFallbackAttempted = true;
            const discoveredTunnelUrl = await fetchActivePreviewTunnelUrl({
              healthzUrl: localPreviewHealthzUrl,
              expectedHeadSha: gate.headSha,
              fetchImpl,
              timeoutMs: localPreviewHealthzTimeoutMs,
            });
            if (discoveredTunnelUrl) {
              gate.cloudflareTunnelUrl = discoveredTunnelUrl;
            }
            persistState();
            if (gate.consumed || gate.buttonsLocked || gate.cardSendIndeterminate) return null;
          }
          // If questionId was already discovered while this card update was queued, clear stale initializing note.
          const effectiveIsInitNote = isInitializingNote && !gate.questionId;
          const effectiveStatusNote = effectiveIsInitNote ? statusNote : (isInitializingNote ? '' : statusNote);
          const card = formatApprovalCardMessage(gate, {
            secret: secrets.callbackSigningSecret,
            statusNote: effectiveStatusNote,
            // Always render signed action buttons for unconsumed gates: callback handlers
            // resolve questionId on-demand if Jenkins askInteractive registered late.
            includeActionButtons: true,
            allowedJobs,
          });
          if (gate.messageId) {
            await telegramClient.editMessageText({
              chatId: telegramChatId,
              messageId: gate.messageId,
              text: card.text,
              replyMarkup: card.replyMarkup,
            });
            gate.initializingNoteShown = effectiveIsInitNote;
            persistState();
            return gate.messageId;
          }
          let sent;
          try {
            sent = await telegramClient.sendMessage({
              chatId: telegramChatId,
              text: card.text,
              replyMarkup: card.replyMarkup,
            });
          } catch (sendError) {
            if (isIndeterminatePostConnectError(sendError)) {
              gate.cardSendIndeterminate = true;
              persistState();
              logSafe(
                'warn',
                `Initial approval card sendMessage for ${gate.job}#${gate.buildNumber} failed with indeterminate post-connect error (suppressing duplicate retries): ${sendError?.message || sendError}`
              );
            }
            throw sendError;
          }
          gate.messageId = sent?.message_id ?? null;
          gate.cardSendIndeterminate = false;
          gate.initializingNoteShown = effectiveIsInitNote;
          persistState();
          // If questionId arrived while sendMessage was in flight, immediately edit out the initializing banner.
          if (
            effectiveIsInitNote &&
            gate.questionId &&
            gate.messageId &&
            !gate.consumed &&
            !gate.buttonsLocked &&
            !gate.mainConfirmArmed &&
            !gate.pendingForceReplyMessageId
          ) {
            const readyCard = formatApprovalCardMessage(gate, {
              secret: secrets.callbackSigningSecret,
              statusNote: '',
              includeActionButtons: true,
              allowedJobs,
            });
            await telegramClient.editMessageText({
              chatId: telegramChatId,
              messageId: gate.messageId,
              text: readyCard.text,
              replyMarkup: readyCard.replyMarkup,
            });
            gate.initializingNoteShown = false;
            persistState();
          }
          return gate.messageId;
        } finally {
          if (gateCardSendInFlight.get(key) === initialSendPromise) {
            gateCardSendInFlight.delete(key);
          }
        }
      });
      gateCardSendInFlight.set(key, initialSendPromise);
      return initialSendPromise;
    }

    return enqueueGateCardUpdate(gate, async () => {
      if (gate.consumed || gate.buttonsLocked || !gate.messageId) return null;
      const effectiveIsInitNote = isInitializingNote && !gate.questionId;
      const effectiveStatusNote = effectiveIsInitNote ? statusNote : (isInitializingNote ? '' : statusNote);
      const card = formatApprovalCardMessage(gate, {
        secret: secrets.callbackSigningSecret,
        statusNote: effectiveStatusNote,
        includeActionButtons: true,
        allowedJobs,
      });
      await telegramClient.editMessageText({
        chatId: telegramChatId,
        messageId: gate.messageId,
        text: card.text,
        replyMarkup: card.replyMarkup,
      });
      gate.initializingNoteShown = effectiveIsInitNote;
      persistState();
      return gate.messageId;
    });
  }

  async function finalizeInactiveGate(gate, inactive) {
    if (!inactive || !inactive.resolvedVia) return false;
    markGateConsumed(gate, inactive.resolvedVia);
    if (gate.messageId) {
      await lockApprovalCard(gate, inactive.cardNote || '<i>ℹ️ Already resolved in Jenkins.</i>');
    }
    return true;
  }

  async function pollForInteractiveQuestion(gate, controller) {
    const deadline = now() + questionPollTimeoutMs;
    let attempt = 0;
    while (!controller.signal.aborted && !gate.consumed && !gate.cardSendIndeterminate && now() < deadline) {
      const waitMs = questionPollIntervalsMs[Math.min(attempt, questionPollIntervalsMs.length - 1)];
      attempt += 1;
      await sleep(waitMs, controller.signal);
      if (controller.signal.aborted || gate.consumed || gate.cardSendIndeterminate) return;

      let lookup;
      try {
        lookup = await lookupQuestionsForGate(gate);
      } catch (error) {
        logSafe('warn', `Question poll attempt ${attempt} for ${gate.job}#${gate.buildNumber} failed: ${error?.message || error}`);
        continue;
      }

      if (controller.signal.aborted || gate.consumed || gate.cardSendIndeterminate) return;
      const { active, latest } = lookup;
      if (active?.id) {
        gate.questionId = active.id;
        gate.initializingNoteShown = false;
        persistState();
        try {
          await sendApprovalCardForGate(gate);
          return;
        } catch (sendError) {
          if (gate.cardSendIndeterminate || !isProvablyPreWriteConnectError(sendError)) {
            logSafe(
              'warn',
              `Stopping question poll for ${gate.job}#${gate.buildNumber} after indeterminate/non-pre-write sendMessage failure: ${sendError?.message || sendError}`
            );
            return;
          }
          logSafe(
            'warn',
            `Question poll attempt ${attempt} initial card send for ${gate.job}#${gate.buildNumber} failed pre-write (will retry): ${sendError?.message || sendError}`
          );
          continue;
        }
      }
      if (latest && !isActiveQuestionStatus(latest.status)) {
        try {
          const buildStatus = await safeGetBuildStatusForGate(gate);
          const inactive = classifyInactiveGateState({ gate, latestQuestion: latest, buildStatus });
          if (inactive.resolvedVia) {
            await finalizeInactiveGate(gate, inactive);
            return;
          }
        } catch (error) {
          logSafe('warn', `Question poll attempt ${attempt} for ${gate.job}#${gate.buildNumber} failed: ${error?.message || error}`);
        }
      }
    }
    if (!controller.signal.aborted && !gate.consumed && !gate.messageId && !gate.cardSendIndeterminate) {
      const buildStatus = await safeGetBuildStatusForGate(gate);
      const inactive = classifyInactiveGateState({ gate, latestQuestion: null, buildStatus });
      if (inactive.resolvedVia) {
        await finalizeInactiveGate(gate, inactive);
        return;
      }
      await sendApprovalCardForGate(
        gate,
        '<i>Jenkins interactive question still initializing — tap a button once ready (or approve in Jenkins Web UI).</i>',
        { isInitializingNote: true }
      );
    }
  }

  function startQuestionWatcher(gate) {
    const key = makeGateKey(gate.job, gate.buildNumber);
    cancelQuestionWatcher(gate.job, gate.buildNumber);
    const controller = new AbortController();
    activeQuestionWatchers.set(key, controller);

    const runWatcher = async () => {
      try {
        await pollForInteractiveQuestion(gate, controller);
      } catch (error) {
        logSafe('error', `Approval card dispatch failed for ${gate.job}#${gate.buildNumber}: ${error?.message || error}`);
      } finally {
        if (activeQuestionWatchers.get(key) === controller) {
          activeQuestionWatchers.delete(key);
        }
      }
    };

    void runWatcher();
  }

  async function lockApprovalCard(gate, statusNote) {
    return enqueueGateCardUpdate(gate, async () => {
      if (!gate.messageId || gate.buttonsLocked) {
        return null;
      }
      const locked = formatApprovalCardMessage(gate, {
        secret: secrets.callbackSigningSecret,
        statusNote,
        includeActionButtons: false,
        allowedJobs,
      });
      try {
        await telegramClient.editMessageText({
          chatId: telegramChatId,
          messageId: gate.messageId,
          text: locked.text,
          replyMarkup: { inline_keyboard: [] },
        });
        gate.buttonsLocked = true;
        gate.initializingNoteShown = false;
        persistState();
        return gate.messageId;
      } catch (error) {
        logSafe('warn', `Failed to lock approval card message ${gate.messageId}: ${error?.message || error}`);
        return null;
      }
    });
  }

  async function syncPendingGates() {
    if (pendingGateSyncInFlight) return { checked: 0, updated: 0, locked: 0 };
    pendingGateSyncInFlight = true;
    let checked = 0;
    let updated = 0;
    let locked = 0;
    try {
      const gates = Object.values(state.gates);
      for (const gate of gates) {
        if (!gate || gate.consumed) continue;
        checked += 1;

        if (now() >= gate.expiresAtMs) {
          markGateConsumed(gate, 'expired');
          await lockApprovalCard(gate, '<i>⌛ Approval gate expired.</i>');
          locked += 1;
          continue;
        }

        let lookup;
        try {
          lookup = await lookupQuestionsForGate(gate);
        } catch (error) {
          logSafe('warn', `Pending gate sync question lookup failed for ${gate.job}#${gate.buildNumber}: ${error?.message || error}`);
          continue;
        }

        if (gate.consumed) continue;

        if (lookup.active?.id) {
          const wasEmpty = !gate.questionId;
          if (wasEmpty || gate.questionId !== lookup.active.id) {
            gate.questionId = lookup.active.id;
            persistState();
          }
          if (
            gate.initializingNoteShown &&
            gate.messageId &&
            !gate.consumed &&
            !gate.buttonsLocked &&
            !gate.mainConfirmArmed &&
            !gate.pendingForceReplyMessageId
          ) {
            gate.initializingNoteShown = false;
            await sendApprovalCardForGate(gate);
            updated += 1;
          }
          continue;
        }

        const buildStatus = await safeGetBuildStatusForGate(gate);
        if (gate.consumed) continue;
        const inactive = classifyInactiveGateState({
          gate,
          latestQuestion: lookup.latest,
          buildStatus,
        });
        if (inactive.resolvedVia) {
          await finalizeInactiveGate(gate, inactive);
          locked += 1;
        }
      }
      return { checked, updated, locked };
    } finally {
      pendingGateSyncInFlight = false;
    }
  }

  async function handleEvent(payload) {
    if (payload.event === 'build_started') {
      const msg = formatBuildStartedMessage(payload);
      const sent = await telegramClient.sendMessage({
        chatId: telegramChatId,
        text: msg.text,
        replyMarkup: msg.replyMarkup,
      });
      return { ok: true, event: 'build_started', messageId: sent?.message_id ?? null };
    }

    if (payload.event === 'approval_requested') {
      const key = makeGateKey(payload.job, payload.buildNumber);
      const existingGate = state.gates[key];
      const ssmJob = isSsmRefreshJob(payload.job);
      const payloadTunnelUrl = validateTryCloudflareUrl(payload.cloudflareTunnelUrl) || '';

      if (existingGate && existingGate.job === payload.job && existingGate.buildNumber === payload.buildNumber) {
        let updated = false;
        if (payload.questionId && !existingGate.questionId) {
          existingGate.questionId = payload.questionId;
          updated = true;
        }
        if (payloadTunnelUrl && !existingGate.cloudflareTunnelUrl) {
          existingGate.cloudflareTunnelUrl = payloadTunnelUrl;
          updated = true;
        }
        if (payload.prTldr && !existingGate.prTldr) {
          existingGate.prTldr = payload.prTldr;
          updated = true;
        }
        if (updated) {
          persistState();
        }

        if (existingGate.consumed) {
          return {
            ok: true,
            event: 'approval_requested',
            queued: false,
            deduplicated: true,
            alreadyResolved: true,
            questionId: existingGate.questionId,
            messageId: existingGate.messageId ?? null,
          };
        }
        if (existingGate.messageId) {
          return {
            ok: true,
            event: 'approval_requested',
            queued: false,
            deduplicated: true,
            questionId: existingGate.questionId,
            messageId: existingGate.messageId,
          };
        }
        if (existingGate.cardSendIndeterminate) {
          return {
            ok: true,
            event: 'approval_requested',
            queued: false,
            deduplicated: true,
            indeterminate: true,
            questionId: existingGate.questionId,
            messageId: null,
          };
        }
        const inFlightSend = gateCardSendInFlight.get(key);
        if (inFlightSend) {
          const messageId = await inFlightSend;
          return {
            ok: true,
            event: 'approval_requested',
            queued: false,
            deduplicated: true,
            questionId: existingGate.questionId,
            messageId,
          };
        }
        const inFlightEvent = gateEventInFlight.get(key);
        if (inFlightEvent) {
          return inFlightEvent;
        }
        if (activeQuestionWatchers.has(key)) {
          if (existingGate.questionId) {
            cancelQuestionWatcher(payload.job, payload.buildNumber);
            const messageId = await sendApprovalCardForGate(existingGate);
            return {
              ok: true,
              event: 'approval_requested',
              queued: false,
              deduplicated: true,
              questionId: existingGate.questionId,
              messageId,
            };
          }
          return {
            ok: true,
            event: 'approval_requested',
            queued: true,
            deduplicated: true,
          };
        }
      }

      cancelQuestionWatcher(payload.job, payload.buildNumber);
      const reuseGate = Boolean(
        existingGate &&
          existingGate.job === payload.job &&
          existingGate.buildNumber === payload.buildNumber &&
          !existingGate.consumed &&
          !existingGate.messageId &&
          !existingGate.cardSendIndeterminate
      );
      const createdAtMs = now();
      const expiresAtMs = createdAtMs + Math.min(payload.slaMinutes || MAX_APPROVAL_SLA_MINUTES, MAX_APPROVAL_SLA_MINUTES) * 60_000;
      const gate = reuseGate
        ? existingGate
        : {
            job: payload.job,
            buildNumber: payload.buildNumber,
            buildUrl: payload.buildUrl,
            flowMode: payload.flowMode || (ssmJob ? 'ssm-refresh' : 'pr'),
            prNumber: payload.prNumber,
            prTitle: payload.prTitle,
            prTldr: payload.prTldr || '',
            githubPrUrl: payload.githubPrUrl,
            headBranch: payload.headBranch,
            baseBranch: payload.baseBranch,
            headSha: payload.headSha,
            refreshTarget: payload.refreshTarget || '',
            refreshReason: payload.refreshReason || '',
            awsRegion: payload.awsRegion || '',
            ssmPath: payload.ssmPath || '',
            requiresTwoStepConfirmation: ssmJob || payload.baseBranch === 'main' || payload.enableSsmDeploy === true,
            vercelPreviewUrl: payload.vercelPreviewUrl,
            localPreviewUrl: payload.localPreviewUrl,
            cloudflareTunnelUrl: payloadTunnelUrl,
            tunnelFallbackAttempted: ssmJob,
            checksSummary: payload.checksSummary,
            enableSsmDeploy: payload.enableSsmDeploy,
            nonce: crypto.randomBytes(8).toString('hex'),
            createdAtMs,
            expiresAtMs,
            questionId: payload.questionId || '',
            messageId: null,
            cardSendIndeterminate: false,
            initializingNoteShown: false,
            consumed: false,
            buttonsLocked: false,
            mainConfirmArmed: false,
            pendingForceReplyMessageId: null,
            forceReplyExpiresAtMs: null,
            resolvedVia: null,
            resolvedAtMs: null,
          };
      state.gates[key] = gate;
      persistState();

      let eventPromise;
      eventPromise = (async () => {
        try {
          if (!isSsmRefreshJob(gate.job) && !gate.cloudflareTunnelUrl && !gate.tunnelFallbackAttempted && localPreviewHealthzUrl) {
            gate.tunnelFallbackAttempted = true;
            const discoveredTunnelUrl = await fetchActivePreviewTunnelUrl({
              healthzUrl: localPreviewHealthzUrl,
              expectedHeadSha: gate.headSha,
              fetchImpl,
              timeoutMs: localPreviewHealthzTimeoutMs,
            });
            if (discoveredTunnelUrl) {
              gate.cloudflareTunnelUrl = discoveredTunnelUrl;
            }
            persistState();
          }

          if (gate.consumed) {
            return {
              ok: true,
              event: 'approval_requested',
              queued: false,
              alreadyResolved: true,
              questionId: gate.questionId,
              messageId: gate.messageId ?? null,
            };
          }
          if (gate.messageId) {
            return {
              ok: true,
              event: 'approval_requested',
              queued: false,
              questionId: gate.questionId,
              messageId: gate.messageId,
            };
          }
          if (gate.cardSendIndeterminate) {
            return {
              ok: true,
              event: 'approval_requested',
              queued: false,
              indeterminate: true,
              questionId: gate.questionId,
              messageId: null,
            };
          }

          if (gate.questionId) {
            const messageId = await sendApprovalCardForGate(gate);
            return { ok: true, event: 'approval_requested', queued: false, questionId: gate.questionId, messageId };
          }

          // Fast-path: check if question is already registered in Jenkins QuestionStore
          let immediateLookup = null;
          try {
            immediateLookup = await lookupQuestionsForGate(gate);
          } catch (error) {
            logSafe('warn', `Immediate question lookup failed for ${gate.job}#${gate.buildNumber}: ${error?.message || error}`);
          }

          if (immediateLookup?.active?.id) {
            gate.questionId = immediateLookup.active.id;
            persistState();
            try {
              const messageId = await sendApprovalCardForGate(gate);
              return { ok: true, event: 'approval_requested', queued: false, questionId: gate.questionId, messageId };
            } catch (sendError) {
              if (gate.cardSendIndeterminate || !isProvablyPreWriteConnectError(sendError)) {
                throw sendError;
              }
              logSafe(
                'warn',
                `Immediate initial card send for ${gate.job}#${gate.buildNumber} failed pre-write (queuing poll retry): ${sendError?.message || sendError}`
              );
            }
          } else if (immediateLookup?.latest && !isActiveQuestionStatus(immediateLookup.latest.status)) {
            try {
              const buildStatus = await safeGetBuildStatusForGate(gate);
              const inactive = classifyInactiveGateState({
                gate,
                latestQuestion: immediateLookup.latest,
                buildStatus,
              });
              if (inactive.resolvedVia) {
                await finalizeInactiveGate(gate, inactive);
                return { ok: true, event: 'approval_requested', queued: false, alreadyResolved: true };
              }
            } catch (error) {
              logSafe('warn', `Immediate inactive gate check failed for ${gate.job}#${gate.buildNumber}: ${error?.message || error}`);
            }
          }

          if (gate.consumed || gate.messageId || gate.cardSendIndeterminate) {
            return {
              ok: true,
              event: 'approval_requested',
              queued: false,
              questionId: gate.questionId,
              messageId: gate.messageId ?? null,
              indeterminate: Boolean(gate.cardSendIndeterminate),
            };
          }

          // Async background poller so Jenkinsfile immediately enters askInteractive() without blocking
          startQuestionWatcher(gate);
          return { ok: true, event: 'approval_requested', queued: true };
        } finally {
          if (gateEventInFlight.get(key) === eventPromise) {
            gateEventInFlight.delete(key);
          }
        }
      })();
      gateEventInFlight.set(key, eventPromise);
      return eventPromise;
    }

    if (payload.event === 'build_verdict') {
      const key = makeGateKey(payload.job, payload.buildNumber);
      const gate = state.gates[key];
      let lockedApprovalMessageId = null;
      if (gate) {
        const note = gate.resolvedVia
          ? `<i>Resolved (${escapeTelegramHtml(gate.resolvedVia)}) — Build Verdict: ${escapeTelegramHtml(payload.result)}</i>`
          : `<i>Resolved in Jenkins Web UI — Build Verdict: ${escapeTelegramHtml(payload.result)}</i>`;
        markGateConsumed(gate, 'jenkins_verdict');
        lockedApprovalMessageId = await lockApprovalCard(gate, note);
      }

      const verdict = formatBuildVerdictMessage(payload);
      const sent = await telegramClient.sendMessage({
        chatId: telegramChatId,
        text: verdict.text,
        replyMarkup: verdict.replyMarkup,
      });
      return {
        ok: true,
        event: 'build_verdict',
        messageId: sent?.message_id ?? null,
        lockedApprovalMessageId,
      };
    }

    throw Object.assign(new Error(`Unsupported event '${payload.event}'.`), { statusCode: 400 });
  }

  async function resolveLiveQuestionOrInactiveForGate(gate) {
    if (gate.questionId) {
      return { questionId: gate.questionId, question: null, inactive: null };
    }

    const firstLookup = await lookupQuestionsForGate(gate);
    if (firstLookup.active?.id) {
      gate.questionId = firstLookup.active.id;
      gate.initializingNoteShown = false;
      persistState();
      return { questionId: firstLookup.active.id, question: firstLookup.active, inactive: null };
    }
    if (firstLookup.latest && !isActiveQuestionStatus(firstLookup.latest.status)) {
      const buildStatus = await safeGetBuildStatusForGate(gate);
      return {
        questionId: '',
        question: null,
        inactive: classifyInactiveGateState({ gate, latestQuestion: firstLookup.latest, buildStatus }),
      };
    }

    // No question found yet: inspect Jenkins build/stage status to decide whether to wait or lock.
    let buildStatus = await safeGetBuildStatusForGate(gate);
    let inactive = classifyInactiveGateState({ gate, latestQuestion: null, buildStatus });
    if (inactive.state !== 'initializing') {
      return { questionId: '', question: null, inactive };
    }

    // Build is actively running and Stage 5 has not completed yet (Stage 4 -> Stage 5 transition):
    // poll findQuestionForBuild every ~450ms for up to 4000ms before giving up.
    const waitDeadline = now() + callbackQuestionWaitMs;
    while (!gate.consumed && now() < waitDeadline) {
      const remainingMs = waitDeadline - now();
      if (remainingMs <= 0) break;
      await sleep(Math.min(callbackQuestionPollIntervalMs, remainingMs));
      if (gate.consumed) {
        return { questionId: '', question: null, inactive: null };
      }

      const pollTimeoutMs = Math.max(500, Math.min(DEFAULT_JENKINS_REQUEST_TIMEOUT_MS, Math.max(0, waitDeadline - now()) + 500));
      const lookup = await lookupQuestionsForGate(gate, { timeoutMs: pollTimeoutMs });
      if (lookup.active?.id) {
        gate.questionId = lookup.active.id;
        gate.initializingNoteShown = false;
        persistState();
        return { questionId: lookup.active.id, question: lookup.active, inactive: null };
      }
      if (lookup.latest && !isActiveQuestionStatus(lookup.latest.status)) {
        buildStatus = await safeGetBuildStatusForGate(gate, { timeoutMs: pollTimeoutMs });
        return {
          questionId: '',
          question: null,
          inactive: classifyInactiveGateState({ gate, latestQuestion: lookup.latest, buildStatus }),
        };
      }

      buildStatus = await safeGetBuildStatusForGate(gate, { timeoutMs: pollTimeoutMs });
      inactive = classifyInactiveGateState({ gate, latestQuestion: null, buildStatus });
      if (inactive.state !== 'initializing') {
        return { questionId: '', question: null, inactive };
      }
    }

    return { questionId: '', question: null, inactive };
  }

  async function submitDecisionToJenkins({ gate, decision, decisionType, cancelReason, callbackQueryId, resolvedNote }) {
    const startMs = now();
    let questionId;
    let resolvedQuestion = null;
    let inactiveState = null;
    let answerResult;
    let effectiveDecision = decision;
    try {
      const resolved = await resolveLiveQuestionOrInactiveForGate(gate);
      questionId = resolved.questionId;
      resolvedQuestion = resolved.question || null;
      inactiveState = resolved.inactive;

      if (!questionId) {
        if (inactiveState?.resolvedVia) {
          await finalizeInactiveGate(gate, inactiveState);
          if (callbackQueryId) {
            await telegramClient.answerCallbackQuery({
              callbackQueryId,
              text: inactiveState.callbackText,
              showAlert: Boolean(inactiveState.showAlert),
            });
          } else {
            await telegramClient.sendMessage({
              chatId: telegramChatId,
              text: `ℹ️ ${escapeTelegramHtml(inactiveState.callbackText)}.`,
            });
          }
          return { submitted: false, conflict: true };
        }

        const fallbackText = inactiveState?.callbackText || 'Approval gate not active in Jenkins';
        if (callbackQueryId) {
          await telegramClient.answerCallbackQuery({
            callbackQueryId,
            text: fallbackText,
            showAlert: true,
          });
        } else {
          await telegramClient.sendMessage({
            chatId: telegramChatId,
            text: `⚠️ ${escapeTelegramHtml(fallbackText)}.`,
          });
        }
        return { submitted: false, conflict: false };
      }

      if (decisionType === 'approve' || decisionType === 'cancel') {
        const decisions = resolveGateDecisions(gate, resolvedQuestion);
        effectiveDecision = decisionType === 'approve' ? decisions.approve : decisions.cancel;
      }

      answerResult = await jenkinsClient.answerQuestion({
        questionId,
        job: gate.job,
        buildNumber: gate.buildNumber,
        decision: effectiveDecision,
        cancelReason,
      });
    } catch (error) {
      logSafe(
        'warn',
        `Transient Jenkins error dispatching '${effectiveDecision || decisionType}' for ${gate.job}#${gate.buildNumber}: ${error?.message || error}`
      );
      if (callbackQueryId) {
        try {
          await telegramClient.answerCallbackQuery({
            callbackQueryId,
            text: 'Jenkins temporarily unreachable — tap again to retry',
            showAlert: true,
          });
        } catch (cbErr) {
          logSafe('warn', `Failed to answer callback query after transient Jenkins error: ${cbErr?.message || cbErr}`);
        }
      } else {
        try {
          await telegramClient.sendMessage({
            chatId: telegramChatId,
            text: `⚠️ Jenkins temporarily unreachable for #${gate.buildNumber} — reply again or tap Cancel Without Reason to retry.`,
          });
        } catch (msgErr) {
          logSafe('warn', `Failed to notify owner after transient ForceReply Jenkins error: ${msgErr?.message || msgErr}`);
        }
      }
      return { submitted: false, conflict: false, transientError: true };
    }
    recordLatency(now() - startMs);

    if (answerResult.conflict) {
      const buildStatus = await safeGetBuildStatusForGate(gate);
      const conflictInactive = (answerResult.question || buildStatus.available)
        ? classifyInactiveGateState({
            gate,
            latestQuestion: answerResult.question || null,
            buildStatus,
          })
        : null;
      const resolvedVia = conflictInactive?.resolvedVia || 'jenkins_web_ui';
      const callbackText = conflictInactive?.resolvedVia
        ? conflictInactive.callbackText
        : 'Already resolved in Jenkins Web UI';
      const cardNote = conflictInactive?.resolvedVia
        ? conflictInactive.cardNote
        : '<i>ℹ️ Already resolved in Jenkins Web UI.</i>';

      markGateConsumed(gate, resolvedVia);
      if (callbackQueryId) {
        await telegramClient.answerCallbackQuery({
          callbackQueryId,
          text: callbackText,
          showAlert: Boolean(conflictInactive?.showAlert),
        });
      } else {
        await telegramClient.sendMessage({
          chatId: telegramChatId,
          text: `ℹ️ ${escapeTelegramHtml(callbackText)}.`,
        });
      }
      await lockApprovalCard(gate, cardNote);
      return { submitted: false, conflict: true };
    }

    markGateConsumed(gate, 'telegram');
    await lockApprovalCard(gate, resolvedNote);
    return { submitted: true, conflict: false };
  }

  async function handleCallbackQuery(callbackQuery) {
    const callbackQueryId = String(callbackQuery?.id || '');
    const fromId = String(callbackQuery?.from?.id ?? '');
    const isBot = callbackQuery?.from?.is_bot === true;
    const chatType = String(callbackQuery?.message?.chat?.type ?? '');
    const chatId = String(callbackQuery?.message?.chat?.id ?? '');

    if (isBot || fromId !== telegramAllowedUserId || chatType !== 'private' || chatId !== telegramChatId) {
      if (callbackQueryId) {
        try {
          await telegramClient.answerCallbackQuery({
            callbackQueryId,
            text: 'Unauthorized',
            showAlert: true,
          });
        } catch (error) {
          logSafe('warn', `Failed to answer unauthorized callback query: ${error?.message || error}`);
        }
      }
      return;
    }

    const parsed = parseCallbackData(callbackQuery?.data);
    if (!parsed) {
      await telegramClient.answerCallbackQuery({
        callbackQueryId,
        text: 'Invalid or malformed action',
        showAlert: true,
      });
      return;
    }

    let gate = null;
    if (parsed.jobHint) {
      gate = state.gates[makeGateKey(parsed.jobHint, parsed.buildNumber)] || null;
    } else if (parsed.jobTag) {
      gate =
        Object.values(state.gates).find(
          (g) =>
            g &&
            g.buildNumber === parsed.buildNumber &&
            getJobCallbackTag(g.job) === parsed.jobTag &&
            typeof g.nonce === 'string' &&
            g.nonce.startsWith(parsed.nonce8)
        ) || null;
    }
    if (!gate || !allowedJobs.has(gate.job)) {
      await telegramClient.answerCallbackQuery({
        callbackQueryId,
        text: 'Approval gate not found',
        showAlert: true,
      });
      return;
    }

    if (gate.messageId !== null && gate.messageId !== undefined && callbackQuery?.message?.message_id !== gate.messageId) {
      await telegramClient.answerCallbackQuery({
        callbackQueryId,
        text: 'Invalid or stale approval card',
        showAlert: true,
      });
      return;
    }

    if (gate.consumed || state.consumedNonces.includes(gate.nonce)) {
      await telegramClient.answerCallbackQuery({
        callbackQueryId,
        text: 'This approval gate was already resolved',
        showAlert: false,
      });
      await lockApprovalCard(gate, '<i>ℹ️ Approval gate already resolved.</i>');
      return;
    }

    if (now() >= gate.expiresAtMs) {
      markGateConsumed(gate, 'expired');
      await telegramClient.answerCallbackQuery({
        callbackQueryId,
        text: 'Approval gate expired (SLA elapsed)',
        showAlert: true,
      });
      await lockApprovalCard(gate, '<i>⌛ Approval gate expired.</i>');
      return;
    }

    const sigValid = verifyCallbackSignature({
      secret: secrets.callbackSigningSecret,
      gate,
      actionCode: parsed.actionCode,
      nonce8: parsed.nonce8,
      mac20: parsed.mac20,
      allowedJobs,
    });
    if (!sigValid) {
      await telegramClient.answerCallbackQuery({
        callbackQueryId,
        text: 'Invalid or tampered signature',
        showAlert: true,
      });
      return;
    }

    const prod = isProdGate(gate);
    const ssm = isSsmRefreshJob(gate.job);

    if (parsed.actionCode === 'a') {
      if (prod) {
        await telegramClient.answerCallbackQuery({
          callbackQueryId,
          text: ssm
            ? 'Production SSM refresh requires 2-step confirmation'
            : 'Production deploy requires 2-step confirmation',
          showAlert: true,
        });
        return;
      }
      const res = await submitDecisionToJenkins({
        gate,
        decisionType: 'approve',
        cancelReason: '',
        callbackQueryId,
        resolvedNote: '⏳ <b>Approved via Telegram</b> — executing SHA-locked merge...',
      });
      if (res.submitted) {
        await telegramClient.answerCallbackQuery({
          callbackQueryId,
          text: 'Approved! Merging PR...',
          showAlert: false,
        });
      }
      return;
    }

    if (parsed.actionCode === 'm') {
      if (!prod) {
        await telegramClient.answerCallbackQuery({
          callbackQueryId,
          text: 'Invalid action for non-production gate',
          showAlert: true,
        });
        return;
      }
      const armed = await enqueueGateCardUpdate(gate, async () => {
        if (gate.consumed || gate.buttonsLocked || !gate.messageId) {
          return false;
        }
        gate.mainConfirmArmed = true;
        persistState();
        const confirmLabel = formatProdConfirmLabel(gate);
        const armedCard = formatApprovalCardMessage(gate, {
          secret: secrets.callbackSigningSecret,
          statusNote: `⚠️ <b>Step 1/2 complete:</b> Tap <b>${escapeTelegramHtml(confirmLabel)}</b> to proceed or <b>Back</b> to disarm.`,
          includeActionButtons: true,
          allowedJobs,
        });
        await telegramClient.editMessageText({
          chatId: telegramChatId,
          messageId: gate.messageId,
          text: armedCard.text,
          replyMarkup: armedCard.replyMarkup,
        });
        return !gate.consumed && !gate.buttonsLocked;
      });
      await telegramClient.answerCallbackQuery({
        callbackQueryId,
        text: armed
          ? (ssm ? 'Confirm production SSM refresh (Step 2/2)' : 'Confirm production deploy (Step 2/2)')
          : 'This approval gate was already resolved',
        showAlert: false,
      });
      return;
    }

    if (parsed.actionCode === 'b') {
      const disarmed = await enqueueGateCardUpdate(gate, async () => {
        if (gate.consumed || gate.buttonsLocked || !gate.messageId) {
          return false;
        }
        gate.mainConfirmArmed = false;
        persistState();
        const disarmedCard = formatApprovalCardMessage(gate, {
          secret: secrets.callbackSigningSecret,
          includeActionButtons: true,
          allowedJobs,
        });
        await telegramClient.editMessageText({
          chatId: telegramChatId,
          messageId: gate.messageId,
          text: disarmedCard.text,
          replyMarkup: disarmedCard.replyMarkup,
        });
        return !gate.consumed && !gate.buttonsLocked;
      });
      await telegramClient.answerCallbackQuery({
        callbackQueryId,
        text: disarmed ? 'Disarmed production confirmation' : 'This approval gate was already resolved',
        showAlert: false,
      });
      return;
    }

    if (parsed.actionCode === 'p') {
      if (!prod || gate.mainConfirmArmed !== true) {
        await telegramClient.answerCallbackQuery({
          callbackQueryId,
          text: 'Step 1/2 confirmation required first',
          showAlert: true,
        });
        return;
      }
      const res = await submitDecisionToJenkins({
        gate,
        decisionType: 'approve',
        cancelReason: '',
        callbackQueryId,
        resolvedNote: ssm
          ? '⏳ <b>PROD SSM Refresh Confirmed via Telegram (2-step)</b> — executing SSM refresh...'
          : '⏳ <b>PROD Approved via Telegram (2-step)</b> — executing SHA-locked merge &amp; deploy...',
      });
      if (res.submitted) {
        await telegramClient.answerCallbackQuery({
          callbackQueryId,
          text: ssm
            ? 'PROD Refresh Confirmed! Executing SSM refresh...'
            : 'PROD Approved! Merging & deploying...',
          showAlert: false,
        });
      }
      return;
    }

    if (parsed.actionCode === 'r') {
      const forceReplyArmed = await enqueueGateCardUpdate(gate, async () => {
        if (gate.consumed || gate.buttonsLocked || !gate.messageId) {
          return false;
        }
        const prLabel = gate.prNumber
          ? `PR #${gate.prNumber}`
          : ssm
            ? `PROD SSM Refresh (${gate.refreshTarget || 'all'})`
            : `Build #${gate.buildNumber}`;
        const promptText = [
          `✏️ <b>Cancel ${escapeTelegramHtml(prLabel)} · Jenkins #${gate.buildNumber}</b>`,
          'Reply to this message with your cancel reason (≤ 500 chars), or tap <b>Cancel Without Reason</b> on the card above.',
        ].join('\n');
        let sent;
        try {
          sent = await telegramClient.sendMessage({
            chatId: telegramChatId,
            text: promptText,
            replyMarkup: {
              force_reply: true,
              selective: true,
              input_field_placeholder: 'Reason for cancelling (<= 500 chars)...',
            },
          });
        } catch (sendError) {
          logSafe(
            'warn',
            `ForceReply sendMessage failed for ${gate.job}#${gate.buildNumber}: ${sendError?.message || sendError}`
          );
          if (gate.consumed || gate.buttonsLocked || !gate.messageId) {
            return false;
          }
          gate.pendingForceReplyMessageId = null;
          gate.forceReplyExpiresAtMs = null;
          persistState();
          const fallbackCard = formatApprovalCardMessage(gate, {
            secret: secrets.callbackSigningSecret,
            statusNote:
              '⚠️ <i>Could not open cancel-reason reply prompt (Telegram network timeout). Tap <b>Cancel (Add Reason)</b> to retry or <b>Cancel Immediately (Default Reason)</b> below.</i>',
            includeActionButtons: true,
            forceReplyActive: 'fallback',
            allowedJobs,
          });
          try {
            await telegramClient.editMessageText({
              chatId: telegramChatId,
              messageId: gate.messageId,
              text: fallbackCard.text,
              replyMarkup: fallbackCard.replyMarkup,
            });
          } catch (editError) {
            logSafe(
              'warn',
              `Fallback card editMessageText failed for ${gate.job}#${gate.buildNumber}: ${editError?.message || editError}`
            );
          }
          return 'fallback';
        }
        if (gate.consumed || gate.buttonsLocked || !gate.messageId) {
          return false;
        }
        gate.pendingForceReplyMessageId = sent?.message_id ?? null;
        gate.forceReplyExpiresAtMs = Math.min(gate.expiresAtMs, now() + FORCE_REPLY_WINDOW_MS);
        persistState();

        const updatedCard = formatApprovalCardMessage(gate, {
          secret: secrets.callbackSigningSecret,
          statusNote: '✏️ <i>Waiting for cancel reason reply (or tap Cancel Without Reason below)...</i>',
          includeActionButtons: true,
          forceReplyActive: true,
          allowedJobs,
        });
        try {
          await telegramClient.editMessageText({
            chatId: telegramChatId,
            messageId: gate.messageId,
            text: updatedCard.text,
            replyMarkup: updatedCard.replyMarkup,
          });
        } catch (editError) {
          logSafe(
            'warn',
            `Cancel-reason card editMessageText failed for ${gate.job}#${gate.buildNumber}: ${editError?.message || editError}`
          );
        }
        return !gate.consumed && !gate.buttonsLocked;
      });
      try {
        await telegramClient.answerCallbackQuery({
          callbackQueryId,
          text:
            forceReplyArmed === 'fallback'
              ? 'Could not open reply prompt — retry or tap Cancel Immediately (Default Reason)'
              : forceReplyArmed
                ? 'Reply with your cancel reason (5 min window)'
                : 'This approval gate was already resolved',
          showAlert: forceReplyArmed === 'fallback',
        });
      } catch (cbErr) {
        logSafe(
          'warn',
          `Failed to answer callback query for cancel reason on ${gate.job}#${gate.buildNumber}: ${cbErr?.message || cbErr}`
        );
      }
      return;
    }

    if (parsed.actionCode === 'x') {
      const res = await submitDecisionToJenkins({
        gate,
        decisionType: 'cancel',
        cancelReason: 'Cancelled via Telegram inline button',
        callbackQueryId,
        resolvedNote: ssm
          ? '🚫 <b>Production Refresh Cancelled via Telegram</b> — live EC2 untouched.'
          : '🚫 <b>Cancelled via Telegram</b> — rolling back localhost...',
      });
      if (res.submitted) {
        await telegramClient.answerCallbackQuery({
          callbackQueryId,
          text: ssm
            ? 'Production refresh cancelled — live EC2 untouched'
            : 'Merge cancelled — rolling back localhost',
          showAlert: false,
        });
      }
    }
  }

  async function handleMessage(message) {
    const fromId = String(message?.from?.id ?? '');
    const isBot = message?.from?.is_bot === true;
    const chatType = String(message?.chat?.type ?? '');
    const chatId = String(message?.chat?.id ?? '');

    if (isBot || fromId !== telegramAllowedUserId || chatType !== 'private' || chatId !== telegramChatId) {
      return;
    }

    const rawCandidate = message?.text ?? message?.caption;
    if (isBareTelegramCommand(rawCandidate)) {
      return;
    }

    const currentMs = now();
    const isForceReplyArmedAndUnexpired = (g) =>
      Boolean(
        g &&
          !g.consumed &&
          currentMs < g.expiresAtMs &&
          Number.isInteger(g.pendingForceReplyMessageId) &&
          (!g.forceReplyExpiresAtMs || currentMs < g.forceReplyExpiresAtMs)
      );

    const replyToId = message?.reply_to_message?.message_id;
    let gate = null;

    if (replyToId !== undefined && replyToId !== null) {
      gate =
        Object.values(state.gates).find((g) => g && g.pendingForceReplyMessageId === replyToId) ||
        Object.values(state.gates).find(
          (g) => g && g.messageId === replyToId && isForceReplyArmedAndUnexpired(g)
        ) ||
        null;
    } else {
      const armedGates = Object.values(state.gates).filter((g) => isForceReplyArmedAndUnexpired(g));
      if (armedGates.length === 0) {
        return;
      }
      if (typeof rawCandidate !== 'string' || !sanitizeCancelReason(rawCandidate, MAX_CANCEL_REASON_LENGTH)) {
        return;
      }
      if (armedGates.length > 1) {
        const buildsList = [...armedGates]
          .sort((a, b) => Number(a.buildNumber) - Number(b.buildNumber) || String(a.job).localeCompare(String(b.job)))
          .map((g) => (g.job === 'sample' ? `#${g.buildNumber}` : `${g.job}#${g.buildNumber}`))
          .join(', ');
        try {
          await telegramClient.sendMessage({
            chatId: telegramChatId,
            text: `⚠️ Multiple approval gates are waiting for a cancel reason (${escapeTelegramHtml(buildsList)}). Please reply directly to the specific cancel prompt or approval card so I cancel the right build.`,
          });
        } catch (notifyErr) {
          logSafe('warn', `Failed to send cancel-reason disambiguation notice: ${notifyErr?.message || notifyErr}`);
        }
        return;
      }
      gate = armedGates[0];
    }

    if (!gate) return;

    if (gate.consumed || now() >= gate.expiresAtMs) {
      if (!gate.consumed && now() >= gate.expiresAtMs) {
        markGateConsumed(gate, 'expired');
        await lockApprovalCard(gate, '<i>⌛ Approval gate expired.</i>');
      } else {
        gate.pendingForceReplyMessageId = null;
        gate.forceReplyExpiresAtMs = null;
        persistState();
      }
      await telegramClient.sendMessage({
        chatId: telegramChatId,
        text: `ℹ️ Approval gate for Jenkins #${gate.buildNumber} is already resolved or expired.`,
      });
      return;
    }

    if (gate.forceReplyExpiresAtMs && now() >= gate.forceReplyExpiresAtMs) {
      gate.pendingForceReplyMessageId = null;
      gate.forceReplyExpiresAtMs = null;
      persistState();
      await telegramClient.sendMessage({
        chatId: telegramChatId,
        text: `⏱️ Cancel-reason prompt timed out (5m window), but Jenkins #${gate.buildNumber} is still awaiting approval. Tap <b>Cancel</b> on the approval card above to try again.`,
      });
      return;
    }

    const sanitizedReason = sanitizeCancelReason(rawCandidate ?? '', MAX_CANCEL_REASON_LENGTH);
    const reasonDisplay = sanitizedReason ? escapeTelegramHtmlBounded(sanitizedReason, 1200) : '(no reason provided)';
    await submitDecisionToJenkins({
      gate,
      decisionType: 'cancel',
      cancelReason: sanitizedReason,
      callbackQueryId: null,
      resolvedNote: `🚫 <b>Cancelled via Telegram</b>\n<b>Reason:</b> ${reasonDisplay}`,
    });
  }

  async function processUpdate(update) {
    if (!update || typeof update !== 'object') return;
    try {
      if (update.callback_query) {
        await handleCallbackQuery(update.callback_query);
      } else if (update.message) {
        await handleMessage(update.message);
      }
    } catch (error) {
      logSafe('error', `Failed processing Telegram update ${update.update_id}: ${error?.message || error}`);
    } finally {
      if (Number.isInteger(update.update_id) && update.update_id >= 0) {
        const nextOffset = update.update_id + 1;
        if (nextOffset > state.lastUpdateOffset) {
          state.lastUpdateOffset = nextOffset;
          persistState();
        }
      }
    }
  }

  function startPollLoop() {
    if (!pollEnabled || pollRunning) return;
    pollRunning = true;
    pollAbortController = new AbortController();
    const signal = pollAbortController.signal;

    const loop = async () => {
      try {
        while (!signal.aborted) {
          try {
            const updates = await telegramClient.getUpdates({
              offset: state.lastUpdateOffset,
              timeoutSeconds: pollTimeoutSeconds,
              httpTimeoutMs: pollHttpTimeoutMs,
              signal,
            });
            consecutivePollFailures = 0;
            lastPollSuccessMs = now();
            if (Array.isArray(updates)) {
              for (const update of updates) {
                if (signal.aborted) break;
                await processUpdate(update);
              }
            }
          } catch (error) {
            if (signal.aborted) break;
            consecutivePollFailures += 1;
            const expDelay = Math.min(
              pollMaxBackoffMs,
              pollBaseBackoffMs * Math.pow(2, Math.min(consecutivePollFailures - 1, 5))
            );
            const retryAfterMs = error?.statusCode === 429 && Number.isFinite(error?.retryAfterSeconds) && error.retryAfterSeconds > 0
              ? error.retryAfterSeconds * 1000
              : 0;
            const jitterMs = Math.floor(random() * (pollJitterMaxMs + 1));
            const waitMs = Math.max(expDelay, retryAfterMs) + jitterMs;
            logSafe(
              'warn',
              `Telegram getUpdates error (failure #${consecutivePollFailures}, retry in ${waitMs}ms): ${error?.message || error}`
            );
            await sleep(waitMs, signal);
          }
        }
      } finally {
        pollRunning = false;
      }
    };

    const syncLoop = async () => {
      while (!signal.aborted) {
        await sleepWithSignal(pendingGateSyncIntervalMs, signal);
        if (signal.aborted) break;
        if (countPendingGates() > 0) {
          try {
            await syncPendingGates();
          } catch (error) {
            logSafe('warn', `Pending gate sync loop error: ${error?.message || error}`);
          }
        }
      }
    };

    pollLoopPromise = loop();
    pendingGateSyncPromise = syncLoop();
  }

  async function handleHttpRequest(req, res) {
    let pathname;
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      sendJson(res, 400, { ok: false, error: 'INVALID_REQUEST' });
      return;
    }
    const method = (req.method || 'GET').toUpperCase();

    if (pathname === '/healthz') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET' });
        return;
      }
      const health = await getHealthSnapshot();
      sendJson(res, health.statusCode, health.body);
      return;
    }

    if (pathname === '/v1/telegram-event') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' }, { Allow: 'POST' });
        return;
      }
      if (!verifyBearerToken(req.headers.authorization, secrets.hookToken)) {
        sendJson(res, 401, { ok: false, error: 'UNAUTHORIZED' });
        return;
      }
      const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (contentType !== 'application/json') {
        sendJson(res, 415, { ok: false, error: 'UNSUPPORTED_MEDIA_TYPE' });
        return;
      }

      let rawBody;
      try {
        rawBody = await readBoundedBody(req, MAX_BODY_BYTES);
      } catch (error) {
        if (error?.statusCode === 413) {
          sendJson(res, 413, { ok: false, error: 'PAYLOAD_TOO_LARGE' });
          return;
        }
        sendJson(res, 400, { ok: false, error: 'INVALID_REQUEST' });
        return;
      }

      let parsedBody;
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        sendJson(res, 400, { ok: false, error: 'INVALID_REQUEST', message: 'Malformed JSON body.' });
        return;
      }

      let validatedPayload;
      try {
        validatedPayload = validateEventPayload(parsedBody, { allowedJobs });
      } catch (error) {
        const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 400;
        const errorCode = error?.errorCode || 'INVALID_REQUEST';
        sendJson(res, statusCode, { ok: false, error: errorCode, message: error.message });
        return;
      }

      try {
        const result = await handleEvent(validatedPayload);
        sendJson(res, 200, result);
      } catch (error) {
        const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 502;
        const safeMessage = redactBridgeSecrets(error?.message || 'Event dispatch failed.', allSecrets);
        logSafe('error', `Event '${validatedPayload.event}' failed: ${safeMessage}`);
        sendJson(res, statusCode, { ok: false, error: 'EVENT_DISPATCH_FAILED', message: safeMessage });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
  }

  const server = http.createServer((req, res) => {
    handleHttpRequest(req, res).catch((error) => {
      const safeMessage = redactBridgeSecrets(error?.message || 'Internal server error.', allSecrets);
      logSafe('error', `Unhandled HTTP error: ${safeMessage}`);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: 'INTERNAL_ERROR', message: safeMessage });
      }
    });
  });

  return {
    server,
    host,
    port,
    allowedJobs: new Set(allowedJobs),
    stateFilePath,
    getState: () => structuredClone(state),
    getHealthSnapshot,
    processUpdate,
    handleEvent,
    syncPendingGates,
    start: async () => {
      const address = await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve(server.address());
        });
      });
      startPollLoop();
      return address;
    },
    stop: async () => {
      for (const controller of activeQuestionWatchers.values()) {
        controller.abort();
      }
      activeQuestionWatchers.clear();
      if (pollAbortController) {
        pollAbortController.abort();
      }
      if (pollLoopPromise) {
        await pollLoopPromise;
        pollLoopPromise = null;
      }
      if (pendingGateSyncPromise) {
        await pendingGateSyncPromise;
        pendingGateSyncPromise = null;
      }
      if (server.listening) {
        await new Promise((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        });
      }
    },
  };
}

function parseEnvFile(filePath, fsModule = fs) {
  const result = {};
  if (!fsModule.existsSync(filePath)) return result;
  const content = fsModule.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

function readSecretFromEnvOrFile({ env, envKey, fileEnvKey, defaultFilePath, fsModule = fs }) {
  if (typeof env[envKey] === 'string' && env[envKey].trim().length > 0) {
    return env[envKey].trim();
  }
  const explicitFile = typeof env[fileEnvKey] === 'string' ? env[fileEnvKey].trim() : '';
  const targetFile = explicitFile || defaultFilePath;
  if (targetFile && fsModule.existsSync(targetFile)) {
    if (process.platform !== 'win32') {
      const mode = fsModule.statSync(targetFile).mode & 0o777;
      if ((mode & 0o077) !== 0) {
        throw new Error(
          `Refusing secret file '${targetFile}' with insecure permissions 0${mode.toString(8)}: expected owner-only 0600 (no group/world permissions).`
        );
      }
    }
    return fsModule.readFileSync(targetFile, 'utf8').trim();
  }
  return '';
}

export function loadBridgeConfigFromEnv(env = process.env, { fsModule = fs } = {}) {
  const stateDir = path.resolve(env.TELEGRAM_BRIDGE_HOME || env.BRIDGE_ROOT_DIR || DEFAULT_BRIDGE_ROOT_DIR);
  const fileConfig = parseEnvFile(path.join(stateDir, 'config.env'), fsModule);
  const merged = { ...fileConfig, ...env };

  return {
    host: merged.TELEGRAM_BRIDGE_HOST ?? merged.HOST ?? DEFAULT_LISTEN_HOST,
    port: merged.TELEGRAM_BRIDGE_PORT ?? merged.PORT ?? DEFAULT_LISTEN_PORT,
    stateDir,
    telegramChatId: merged.TELEGRAM_CHAT_ID,
    telegramAllowedUserId: merged.TELEGRAM_ALLOWED_USER_ID,
    botToken: readSecretFromEnvOrFile({
      env: merged,
      envKey: 'TELEGRAM_BOT_TOKEN',
      fileEnvKey: 'TELEGRAM_BOT_TOKEN_FILE',
      defaultFilePath: path.join(stateDir, 'bot.token'),
      fsModule,
    }),
    callbackSigningSecret: readSecretFromEnvOrFile({
      env: merged,
      envKey: 'TELEGRAM_CALLBACK_SIGNING_SECRET',
      fileEnvKey: 'TELEGRAM_CALLBACK_SIGNING_SECRET_FILE',
      defaultFilePath: path.join(stateDir, 'callback.secret'),
      fsModule,
    }),
    hookToken: readSecretFromEnvOrFile({
      env: merged,
      envKey: 'TELEGRAM_BRIDGE_HOOK_TOKEN',
      fileEnvKey: 'TELEGRAM_BRIDGE_HOOK_TOKEN_FILE',
      defaultFilePath: path.join(stateDir, 'hook.token'),
      fsModule,
    }),
    jenkinsApiToken: readSecretFromEnvOrFile({
      env: merged,
      envKey: 'JENKINS_APPROVAL_API_TOKEN',
      fileEnvKey: 'JENKINS_APPROVAL_API_TOKEN_FILE',
      defaultFilePath: path.join(stateDir, 'jenkins.token'),
      fsModule,
    }),
    jenkinsBaseUrl: merged.JENKINS_BASE_URL ?? DEFAULT_JENKINS_BASE_URL,
    jenkinsUser: merged.JENKINS_APPROVAL_USER ?? DEFAULT_JENKINS_APPROVAL_USER,
    telegramApiBase: merged.TELEGRAM_API_BASE ?? DEFAULT_TELEGRAM_API_BASE,
    localPreviewHealthzUrl: merged.LOCAL_PREVIEW_HEALTHZ_URL ?? DEFAULT_LOCAL_PREVIEW_HEALTHZ_URL,
    allowedJobs: parseAllowedJenkinsJobs(merged.TELEGRAM_JENKINS_JOBS),
  };
}

export async function startFromEnv(env = process.env) {
  if (typeof dns.setDefaultResultOrder === 'function') {
    dns.setDefaultResultOrder('ipv4first');
  }
  const config = loadBridgeConfigFromEnv(env);
  const bridge = createTelegramJenkinsBridge(config);
  const address = await bridge.start();
  const boundHost = typeof address === 'object' && address ? address.address : bridge.host;
  const boundPort = typeof address === 'object' && address ? address.port : bridge.port;
  console.log(
    `Telegram-Jenkins bridge listening on http://${boundHost}:${boundPort} (job scope: ${[...bridge.allowedJobs].join(', ')})`
  );

  const shutdown = () => {
    bridge.stop().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return bridge;
}

const isDirectExecution = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectExecution) {
  startFromEnv(process.env).catch((error) => {
    const safeMessage = redactBridgeSecrets(error?.message || String(error), [
      process.env.TELEGRAM_BOT_TOKEN,
      process.env.TELEGRAM_CALLBACK_SIGNING_SECRET,
      process.env.TELEGRAM_BRIDGE_HOOK_TOKEN,
      process.env.JENKINS_APPROVAL_API_TOKEN,
    ]);
    console.error(`Telegram-Jenkins bridge startup failed: ${safeMessage}`);
    process.exit(1);
  });
}
