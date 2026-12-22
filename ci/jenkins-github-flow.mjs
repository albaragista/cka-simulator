#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateTryCloudflareUrl } from './preview-tunnel-proxy.mjs';

export { validateTryCloudflareUrl };

export const DEFAULT_GITHUB_REPO = 'albaragista/cka-simulator';
export const DEFAULT_GITHUB_API_BASE = 'https://api.github.com';
export const DEFAULT_LOCAL_PREVIEW_HOOK_URL = 'http://host.docker.internal:15175/v1/preview-deploy';
export const DEFAULT_LOCAL_PREVIEW_WEB_URL = 'http://localhost:5173';
export const DEFAULT_LOCAL_PREVIEW_API_HEALTH_URL = 'http://localhost:5174/api/health';
export const DEFAULT_TELEGRAM_BRIDGE_URL = 'http://host.docker.internal:15176/v1/telegram-event';
export const DEFAULT_TELEGRAM_BRIDGE_TIMEOUT_MS = 5000;
export const DEFAULT_POLL_SECONDS = 15;
export const DEFAULT_TIMEOUT_SECONDS = 900;
export const ALLOWED_BASE_BRANCHES = new Set(['development', 'main']);
export const ALLOWED_DEPLOY_ENVS = new Set(['auto', 'staging', 'production']);
export const ALLOWED_TELEGRAM_JOBS = new Set(['sample', 'prod-ssm-refresh']);
const TELEGRAM_JOB_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export function parseAllowedTelegramJobs(raw) {
  if (raw == null || String(raw).trim() === '') {
    return new Set(ALLOWED_TELEGRAM_JOBS);
  }
  const jobs = new Set();
  for (const part of String(raw).split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (!TELEGRAM_JOB_NAME_PATTERN.test(trimmed)) {
      throw new Error(`Invalid TELEGRAM_JENKINS_JOBS entry '${trimmed}'.`);
    }
    jobs.add(trimmed);
  }
  if (jobs.size === 0) {
    throw new Error('Invalid TELEGRAM_JENKINS_JOBS: must specify at least one valid job name.');
  }
  return jobs;
}
export const VALID_TELEGRAM_EVENTS = new Set([
  'build_started',
  'approval_requested',
  'build_verdict',
]);
export const ALLOWED_LOCAL_PREVIEW_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  '[::1]',
  'host.docker.internal',
]);
export const VALID_LOCAL_PREVIEW_MODES = new Set([
  'pr-preview',
  'post-merge',
  'rollback-development',
]);

export const PR_REQUIRED_CHECK_RUNS = Object.freeze([
  'Typecheck, Test & Build',
  'Docker Build & Health Validation',
  'Secret & Token Leak Scan',
  'Dependency & Security Patch Audit',
]);

export const PR_REQUIRED_STATUS_CONTEXTS = Object.freeze([]);

export const PR_OPTIONAL_STATUS_CONTEXTS = Object.freeze([
  'Vercel',
  'Vercel CI',
]);

export const BRANCH_REQUIRED_CHECK_RUNS = Object.freeze([
  'Typecheck, Test & Build',
  'Docker Build & Health Validation',
]);

export const BRANCH_OPTIONAL_CHECKS = Object.freeze([
  'Secret & Token Leak Scan',
  'Dependency & Security Patch Audit',
  'Vercel',
  'Vercel CI',
]);

const FAIL_CHECK_CONCLUSIONS = new Set([
  'failure',
  'cancelled',
  'timed_out',
  'action_required',
  'stale',
]);

const FAIL_STATUS_STATES = new Set(['failure', 'error']);

export const VERCEL_QUOTA_PAUSED_REASON = 'VERCEL_QUOTA_PAUSED';
export const VERCEL_IGNORED_BUILD_REASON = 'VERCEL_IGNORED_BUILD';
export const VERCEL_REMOVED_REASON = 'VERCEL_REMOVED';

const VERCEL_QUOTA_BLOCKED_HOSTNAME = 'vercel.com';
const VERCEL_QUOTA_BLOCKED_PATH = '/knowledge/why-is-my-account-deployment-blocked';
const VERCEL_QUOTA_DESCRIPTION_REGEX = /\b(?:account is blocked|fair[_ -]?use(?: limits? exceeded)?|deployment[_ -]?blocked)\b/i;
const VERCEL_IGNORED_BUILD_DESCRIPTION_REGEX = /ignored build step|deployment (?:has been )?(?:canceled|cancelled|skipped)|build skipped/i;

export function isVercelQuotaBlockedUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
    return false;
  }
  if (parsed.hostname.toLowerCase() !== VERCEL_QUOTA_BLOCKED_HOSTNAME) {
    return false;
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return (
    normalizedPath === VERCEL_QUOTA_BLOCKED_PATH ||
    normalizedPath.startsWith(`${VERCEL_QUOTA_BLOCKED_PATH}/`)
  );
}

export function isVercelQuotaPausedStatus(status) {
  if (!status || typeof status !== 'object') return false;
  const state = String(status.state || '');
  if (!FAIL_STATUS_STATES.has(state)) return false;
  if (isVercelQuotaBlockedUrl(status.target_url)) return true;
  const description = String(status.description || '');
  return VERCEL_QUOTA_DESCRIPTION_REGEX.test(description);
}

export function isVercelIgnoredBuildStatus(status) {
  if (!status || typeof status !== 'object') return false;
  const state = String(status.state || '');
  if (state !== 'success' && state !== 'neutral') return false;
  const description = String(status.description || '');
  return VERCEL_IGNORED_BUILD_DESCRIPTION_REGEX.test(description);
}

const PR_PATTERN = /^[0-9]{0,6}$/;
const BRANCH_PATTERN = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._/-]{1,120}$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const TELEGRAM_TOKEN_LOG_REGEX = /(?:\bbot|\b)([0-9]{6,15}:[A-Za-z0-9_-]{30,60})(?![A-Za-z0-9_-])/g;

export const MAX_PR_TLDR_BULLETS = 4;
export const MAX_PR_TLDR_BULLET_CHARS = 140;
export const MAX_PR_TLDR_CHARS = 550;
export const MAX_PR_TITLE_CHARS = 200;
export const MAX_RAW_PR_BODY_CHARS = 32_768;
export const MAX_PR_TLDR_B64_CHARS = 2048;
export const MAX_STATE_FILE_BYTES = 8 * 1024;
const MAX_MARKDOWN_STRIP_PASSES = 4;

const ANSI_ESCAPE_REGEX = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL_CHARS_REGEX = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const INLINE_CONTROL_CHARS_REGEX = /[\u0000-\u001f\u007f]/g;
const BIDI_CONTROL_CHARS_REGEX = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;
const PEM_PRIVATE_KEY_BLOCK_REGEX = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi;
const PEM_PRIVATE_KEY_HEADER_REGEX = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*(?:[\r\n]+[A-Za-z0-9+/=]{16,})*/gi;
const GITHUB_TOKEN_REGEX = /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const AWS_ACCESS_KEY_REGEX = /\b(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}\b/g;
const GENERIC_PROVIDER_TOKEN_REGEX = /\b(?:xox[baprs]-[A-Za-z0-9-]{10,}|sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{20,}|GOCSPX-[A-Za-z0-9_-]{16,}|glc_[A-Za-z0-9+/_=-]{12,}|glsa_[A-Za-z0-9_-]{16,}|npg_[A-Za-z0-9]{12,})\b/g;
const SCRYPT_HASH_REGEX = /\$?scrypt\$[A-Za-z0-9+/=$:,_-]{11,}[A-Za-z0-9+/=$_-]/gi;
const JWT_TOKEN_REGEX = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const AUTH_SCHEME_TOKEN_REGEX = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}(?![A-Za-z0-9._~+/=-])/gi;
const URL_EMBEDDED_CREDS_REGEX = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]*):([^/\s@]+)@/gi;
const URL_SENSITIVE_QUERY_REGEX = /([?&](?:token|key|api_key|apikey|secret|password|passwd|auth|sig|signature|access_token|client_secret|cookie|crumb|passphrase|dsn)=)[^&#\s]+/gi;
const SECRET_ENV_ASSIGN_REGEX = /\b([A-Za-z0-9_-]{0,64}(?:secret|token|password|passwd|pwd|api[_-]?key|private[_-]?key|access[_-]?key|auth[_-]?key|client[_-]?secret|signing[_-]?key|webhook[_-]?url|dsn|database[_-]?url|redis[_-]?url|mongodb[_-]?uri|mongo[_-]?uri|connection[_-]?string|passphrase|hash|cookie|crumb)[A-Za-z0-9_-]{0,64})\s*=\s*(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})'|([^\s,;'"`]{4,}))/gi;
const SECRET_COLON_ASSIGN_REGEX = /\b([A-Za-z0-9_-]{0,64}(?:secret|token|password|passwd|pwd|api[_-]?key|private[_-]?key|access[_-]?key|auth[_-]?key|client[_-]?secret|signing[_-]?key|dsn|database[_-]?url|redis[_-]?url|mongodb[_-]?uri|mongo[_-]?uri|connection[_-]?string|passphrase|hash|cookie|crumb)[A-Za-z0-9_-]{0,64})\s*:\s*(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})'|([^\s,;'"`]{8,}))/gi;
const EC2_INSTANCE_ID_REGEX = /\bi-(?:[0-9a-f]{17}|[0-9a-f]{8})\b/gi;
const HOST_PATH_REGEX = /(?:^|(?<=[\s"'`(\[=:,]|file:\/\/))(?:\/private\/Users|\/Users|\/home|\/var\/jenkins_home|\/opt\/cka-simulator|\/run\/(?:cka-simulator|cka-alloy|cka-sandbox|alloy|sandbox))(?:\/[^\s"'`<>()\]\\,;]*)?(?=$|[\s"'`<>()\]\\,;:])/g;
const DANGEROUS_URI_SCHEME_REGEX = /\b(?:javascript|vbscript|data):[^\s)'"<>]*/gi;
const STRICT_BASE64_REGEX = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

const PREFERRED_TLDR_HEADING_REGEX = /\b(?:tl\s*;?\s*dr|summary|overview|what(?:'s|s|\s+is|\s+was)?\s+(?:changed|new|fixed)|changes(?:\s+made)?|key\s+changes|bug\s+fixes|fixes|highlights)\b/i;
const SKIPPED_TLDR_HEADING_REGEX = /\b(?:checklist|test\s*plan|testing|verification|how\s+to\s+test|screenshots?|screen\s+recordings?|rollback|related\s+issues?|references|deployment\s+checklist)\b/i;
const CHECKBOX_LINE_REGEX = /^\s*(?:[-*+•]|\d+[.)])\s*\[[ xX]\]/;
const BULLET_LINE_REGEX = /^(\s*)(?:[-*+•]|\d+[.)])\s+(.+)$/;
const TABLE_SEPARATOR_REGEX = /^\|?[\s:-]+\|[\s|:-]*$/;
const HORIZONTAL_RULE_REGEX = /^(?:[-*_]\s*){3,}$/;
const PLACEHOLDER_LINE_REGEX = /^(?:n\/?a|none|tbd|todo|_?no response_?|-)$/i;
const MERGE_COMMIT_SUBJECT_REGEX = /^Merge (?:pull request #\d+|branch\b|remote-tracking branch\b)/i;

export function redactSecrets(text, secrets = []) {
  let result = String(text ?? '');
  result = result.replace(TELEGRAM_TOKEN_LOG_REGEX, '[REDACTED_TELEGRAM_TOKEN]');
  const uniqueSecrets = [...new Set(secrets.filter((s) => typeof s === 'string' && s.length > 0))]
    .sort((a, b) => b.length - a.length);
  for (const secret of uniqueSecrets) {
    result = result.split(secret).join('[REDACTED]');
  }
  return result;
}

export function redactPotentialSecrets(text, extraSecrets = []) {
  let result = redactSecrets(text, extraSecrets);
  result = result
    .replace(PEM_PRIVATE_KEY_BLOCK_REGEX, '[REDACTED_PRIVATE_KEY]')
    .replace(PEM_PRIVATE_KEY_HEADER_REGEX, '[REDACTED_PRIVATE_KEY]')
    .replace(GITHUB_TOKEN_REGEX, '[REDACTED_TOKEN]')
    .replace(AWS_ACCESS_KEY_REGEX, '[REDACTED_AWS_KEY]')
    .replace(GENERIC_PROVIDER_TOKEN_REGEX, '[REDACTED_TOKEN]')
    .replace(SCRYPT_HASH_REGEX, '[REDACTED_HASH]')
    .replace(JWT_TOKEN_REGEX, '[REDACTED_JWT]')
    .replace(AUTH_SCHEME_TOKEN_REGEX, '$1 [REDACTED]')
    .replace(URL_EMBEDDED_CREDS_REGEX, '$1[REDACTED]@')
    .replace(URL_SENSITIVE_QUERY_REGEX, '$1[REDACTED]')
    .replace(EC2_INSTANCE_ID_REGEX, '[REDACTED_INSTANCE_ID]')
    .replace(HOST_PATH_REGEX, '[REDACTED_PATH]')
    .replace(SECRET_ENV_ASSIGN_REGEX, (match, key, dq, sq, bare) => {
      const val = dq ?? sq ?? bare ?? '';
      if (/^\[REDACTED(?:_[A-Z0-9_]+)?\]$/.test(val)) return match;
      return `${key}=[REDACTED]`;
    })
    .replace(SECRET_COLON_ASSIGN_REGEX, (match, key, dq, sq, bare) => {
      const val = dq ?? sq ?? bare ?? '';
      if (/^\[REDACTED(?:_[A-Z0-9_]+)?\]$/.test(val)) return match;
      // For unquoted colon values, avoid false-positives on plain lowercase English words
      if (bare !== undefined && /^[a-z]{8,15}$/.test(bare)) {
        return match;
      }
      return `${key}: [REDACTED]`;
    });
  return result;
}

export function sliceUtf16Safe(raw, maxCodeUnits) {
  const str = String(raw ?? '');
  if (!Number.isFinite(maxCodeUnits) || maxCodeUnits <= 0) return '';
  let sliced = str.length <= maxCodeUnits ? str : str.slice(0, maxCodeUnits);
  if (sliced.length > 0 && sliced.length < str.length) {
    const lastCode = sliced.charCodeAt(sliced.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      sliced = sliced.slice(0, -1);
    }
  }
  if (typeof sliced.toWellFormed === 'function') {
    sliced = sliced.toWellFormed();
  }
  return sliced;
}

export function stripBidiControlChars(raw) {
  return String(raw ?? '').replace(BIDI_CONTROL_CHARS_REGEX, '');
}

function truncateCleanly(text, maxChars) {
  const rawStr = String(text ?? '').trim();
  const str = typeof rawStr.toWellFormed === 'function' ? rawStr.toWellFormed() : rawStr;
  if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
  if (str.length <= maxChars) return str;
  if (maxChars === 1) return '…';

  let cut = sliceUtf16Safe(str, maxChars - 1);
  // Never slice mid-[REDACTED...] marker
  const lastRedactedOpen = cut.lastIndexOf('[REDACTED');
  if (lastRedactedOpen !== -1 && cut.indexOf(']', lastRedactedOpen) === -1) {
    cut = cut.slice(0, lastRedactedOpen);
  }
  const lastSpace = cut.lastIndexOf(' ');
  if (lastSpace > Math.floor(maxChars * 0.65)) {
    cut = cut.slice(0, lastSpace);
  }
  cut = cut.replace(/[\s,;:\-–—]+$/g, '').trim();
  if (!cut) {
    const fallback = sliceUtf16Safe(str, maxChars - 1).trim();
    return `${fallback}…`;
  }
  return `${cut}…`;
}

export function shortenLongUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return '';
  }
  if (trimmed.length <= 42) return trimmed;
  return `${parsed.protocol}//${parsed.host}/…`;
}

const BALANCED_LINK_TARGET_SRC = '[^()]*(?:\\([^()]*\\)[^()]*)*';
const MD_LINKED_BADGE_REGEX = new RegExp(`\\[!\\[[^\\]]*\\]\\(${BALANCED_LINK_TARGET_SRC}\\)\\]\\(${BALANCED_LINK_TARGET_SRC}\\)`, 'g');
const MD_IMAGE_REGEX = new RegExp(`!\\[[^\\]]*\\]\\(${BALANCED_LINK_TARGET_SRC}\\)`, 'g');
const MD_LINK_REGEX = new RegExp(`\\[([^\\]]*)\\]\\((${BALANCED_LINK_TARGET_SRC})\\)`, 'g');

function stripMarkdownLinksAndImages(raw, { maxPasses = MAX_MARKDOWN_STRIP_PASSES } = {}) {
  let s = String(raw ?? '');
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const next = s
      .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
      .replace(MD_LINKED_BADGE_REGEX, ' ')
      .replace(MD_IMAGE_REGEX, ' ')
      .replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?>/g, ' ')
      .replace(MD_LINK_REGEX, (_, label, target) => {
        const cleanLabel = String(label || '').trim();
        const targetToken = String(target || '').trim().split(/\s+/)[0] || '';
        if (!cleanLabel) return '';
        if (/^[a-z][a-z0-9+.-]*:/i.test(cleanLabel)) {
          return shortenLongUrl(targetToken) || shortenLongUrl(cleanLabel);
        }
        return cleanLabel;
      });
    if (next === s) break;
    s = next;
  }
  return s.replace(DANGEROUS_URI_SCHEME_REGEX, '').replace(/\]\(/g, '] (');
}

function sanitizeTldrInlineText(raw, { extraSecrets = [], maxChars = MAX_PR_TLDR_BULLET_CHARS } = {}) {
  if (raw == null) return '';
  let s = sliceUtf16Safe(String(raw), MAX_RAW_PR_BODY_CHARS);
  s = redactPotentialSecrets(s, extraSecrets);
  s = stripBidiControlChars(s.replace(ANSI_ESCAPE_REGEX, ''));
  s = stripMarkdownLinksAndImages(s);
  s = s
    .replace(/https?:\/\/[^\s<>)\]]+/gi, (url) => shortenLongUrl(url))
    .replace(/`([^`\r\n]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(^|[\s(])\*([^*\s][^*]*?)\*(?=$|[\s).,;:!?])/g, '$1$2')
    .replace(INLINE_CONTROL_CHARS_REGEX, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  s = stripBidiControlChars(redactPotentialSecrets(s, extraSecrets));
  if (!s || PLACEHOLDER_LINE_REGEX.test(s)) return '';
  return truncateCleanly(s, maxChars);
}

export function sanitizePrTitle(raw, { extraSecrets = [], maxChars = MAX_PR_TITLE_CHARS } = {}) {
  return sanitizeTldrInlineText(raw, { extraSecrets, maxChars });
}

function stripPrBodyNoise(rawBody, extraSecrets = []) {
  const bounded = sliceUtf16Safe(String(rawBody ?? ''), MAX_RAW_PR_BODY_CHARS);
  let body = redactPotentialSecrets(bounded, extraSecrets);
  body = stripBidiControlChars(body)
    .replace(ANSI_ESCAPE_REGEX, '')
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_CHARS_REGEX, '')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '\n')
    .replace(/```[\s\S]*?(?:```|$)/g, '\n')
    .replace(/~~~[\s\S]*?(?:~~~|$)/g, '\n')
    .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/<\/?(?:details|summary|br|p|div|span|img|a|table|thead|tbody|tr|th|td|hr|sub|sup|code|pre|b|strong|i|em)\b[^>]*>/gi, '\n')
    .replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?>/g, '');
  return body;
}

function parseMarkdownSections(cleanBody) {
  const sections = [];
  let current = { heading: '', lines: [] };
  for (const rawLine of cleanBody.split('\n')) {
    const trimmed = rawLine.trim();
    const headingMatch = /^#{1,6}\s+(.+?)\s*#*$/.exec(trimmed);
    if (headingMatch) {
      if (current.heading || current.lines.length > 0) {
        sections.push(current);
      }
      current = { heading: headingMatch[1].trim(), lines: [] };
      continue;
    }
    current.lines.push(rawLine);
  }
  if (current.heading || current.lines.length > 0) {
    sections.push(current);
  }
  return sections;
}

function classifySectionHeading(heading) {
  const clean = String(heading || '')
    .replace(/[^\p{L}\p{N}\s;:'-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return 'preamble';
  if (SKIPPED_TLDR_HEADING_REGEX.test(clean)) return 'skipped';
  if (PREFERRED_TLDR_HEADING_REGEX.test(clean)) return 'preferred';
  return 'other';
}

function extractBulletsFromLines(lines, { extraSecrets = [], maxBulletTextChars = MAX_PR_TLDR_BULLET_CHARS - 2 } = {}) {
  const topLevel = [];
  const nested = [];
  for (const rawLine of lines) {
    if (!rawLine || !rawLine.trim()) continue;
    if (CHECKBOX_LINE_REGEX.test(rawLine)) continue;
    const match = BULLET_LINE_REGEX.exec(rawLine);
    if (!match) continue;
    const indent = match[1].length;
    const text = sanitizeTldrInlineText(match[2], { extraSecrets, maxChars: maxBulletTextChars });
    if (!text) continue;
    if (indent < 2) {
      topLevel.push(text);
    } else {
      nested.push(text);
    }
  }
  return topLevel.length > 0 ? topLevel : nested;
}

function extractSentencesFromLines(lines, { extraSecrets = [], maxBulletTextChars = MAX_PR_TLDR_BULLET_CHARS - 2 } = {}) {
  const proseLines = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (proseLines.length > 0) break; // Stop at first blank line after meaningful paragraph
      continue;
    }
    if (CHECKBOX_LINE_REGEX.test(rawLine)) continue;
    if (BULLET_LINE_REGEX.test(rawLine)) continue;
    if (TABLE_SEPARATOR_REGEX.test(trimmed) || HORIZONTAL_RULE_REGEX.test(trimmed)) continue;
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) continue;
    const cleaned = sanitizeTldrInlineText(trimmed.replace(/^>\s*/, ''), { extraSecrets, maxChars: 600 });
    if (cleaned) proseLines.push(cleaned);
  }
  if (proseLines.length === 0) return [];
  const paragraph = proseLines.join(' ').replace(/\s+/g, ' ').trim();
  if (!paragraph) return [];
  const parts = paragraph
    .split(/(?<=[.!?])\s+(?=[A-Z0-9])/)
    .map((part) => truncateCleanly(part, maxBulletTextChars))
    .filter(Boolean);
  return parts.length > 0 ? parts.slice(0, 2) : [truncateCleanly(paragraph, maxBulletTextChars)];
}

function parseOptionalNonNegInt(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  if (!Number.isInteger(num) || num < 0) return null;
  return num;
}

export function formatDiffStatsLine({ changedFiles = null, additions = null, deletions = null } = {}) {
  const files = parseOptionalNonNegInt(changedFiles);
  const adds = parseOptionalNonNegInt(additions);
  const dels = parseOptionalNonNegInt(deletions);
  if (files !== null && adds !== null && dels !== null) {
    return `${files} ${files === 1 ? 'file' : 'files'} (+${adds}/-${dels})`;
  }
  if (files !== null) {
    return `${files} ${files === 1 ? 'file' : 'files'}`;
  }
  if (adds !== null && dels !== null) {
    return `+${adds}/-${dels}`;
  }
  return '';
}

export function decodePrTldrBase64(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_PR_TLDR_B64_CHARS ||
    trimmed.length % 4 !== 0 ||
    !STRICT_BASE64_REGEX.test(trimmed)
  ) {
    return '';
  }
  try {
    const bytes = Buffer.from(trimmed, 'base64');
    const decoded = STRICT_UTF8_DECODER.decode(bytes);
    if (decoded.length > MAX_PR_TLDR_CHARS) {
      return '';
    }
    return decoded;
  } catch {
    return '';
  }
}

export function extractPrTldrSummary({
  prTitle = '',
  prBody = '',
  changedFiles = null,
  additions = null,
  deletions = null,
  commitSubjects = [],
  headBranch = '',
  extraSecrets = [],
  maxBullets = MAX_PR_TLDR_BULLETS,
  maxBulletChars = MAX_PR_TLDR_BULLET_CHARS,
  maxTotalChars = MAX_PR_TLDR_CHARS,
} = {}) {
  const boundedMaxBullets = Math.max(1, Math.min(MAX_PR_TLDR_BULLETS, Number(maxBullets) || MAX_PR_TLDR_BULLETS));
  const boundedMaxBulletChars = Math.max(20, Math.min(MAX_PR_TLDR_BULLET_CHARS, Number(maxBulletChars) || MAX_PR_TLDR_BULLET_CHARS));
  const boundedMaxTotalChars = Math.max(60, Math.min(MAX_PR_TLDR_CHARS, Number(maxTotalChars) || MAX_PR_TLDR_CHARS));
  const maxBulletTextChars = Math.max(18, boundedMaxBulletChars - 2); // reserves '- ' prefix so full bullet line <= boundedMaxBulletChars

  const cleanTitle = sanitizePrTitle(prTitle, { extraSecrets, maxChars: MAX_PR_TITLE_CHARS });
  const statsLine = formatDiffStatsLine({ changedFiles, additions, deletions });

  const candidates = [];
  const seenNormalized = new Set();
  const addCandidate = (rawText) => {
    if (candidates.length >= boundedMaxBullets) return;
    const item = truncateCleanly(rawText, maxBulletTextChars);
    if (!item) return;
    const norm = item.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() || item.trim();
    if (!norm || seenNormalized.has(norm)) return;
    seenNormalized.add(norm);
    candidates.push(item);
  };

  const boundedBody = typeof prBody === 'string' ? sliceUtf16Safe(prBody, MAX_RAW_PR_BODY_CHARS) : '';
  if (boundedBody.trim().length > 0) {
    const cleanBody = stripPrBodyNoise(boundedBody, extraSecrets);
    const sections = parseMarkdownSections(cleanBody);
    const preferredSections = sections.filter((s) => classifySectionHeading(s.heading) === 'preferred');
    const preambleSections = sections.filter((s) => classifySectionHeading(s.heading) === 'preamble');
    const otherSections = sections.filter((s) => classifySectionHeading(s.heading) === 'other');

    // 1. Preferred sections: bullets first, then prose sentences if a preferred section has no bullets
    for (const section of preferredSections) {
      const bullets = extractBulletsFromLines(section.lines, { extraSecrets, maxBulletTextChars });
      if (bullets.length > 0) {
        for (const b of bullets) addCandidate(b);
      } else {
        for (const s of extractSentencesFromLines(section.lines, { extraSecrets, maxBulletTextChars })) {
          addCandidate(s);
        }
      }
    }

    // 2. Preamble / other non-boilerplate sections: leading bullets
    if (candidates.length === 0) {
      for (const section of [...preambleSections, ...otherSections]) {
        for (const b of extractBulletsFromLines(section.lines, { extraSecrets, maxBulletTextChars })) {
          addCandidate(b);
        }
        if (candidates.length >= boundedMaxBullets) break;
      }
    }

    // 3. Fallback to first meaningful prose sentence(s) in preamble or other non-boilerplate sections
    if (candidates.length === 0) {
      for (const section of [...preambleSections, ...otherSections]) {
        for (const s of extractSentencesFromLines(section.lines, { extraSecrets, maxBulletTextChars })) {
          addCandidate(s);
        }
        if (candidates.length > 0) break;
      }
    }
  }

  // 4. Fallback to commit subjects if PR body was empty or yielded nothing meaningful
  if (candidates.length === 0 && Array.isArray(commitSubjects) && commitSubjects.length > 0) {
    const cleanedCommits = commitSubjects
      .map((subj) => {
        const firstLine = String(subj ?? '').split(/\r?\n/)[0] || '';
        return sanitizeTldrInlineText(firstLine, { extraSecrets, maxChars: maxBulletTextChars });
      })
      .filter(Boolean);
    const nonMerge = cleanedCommits.filter((c) => !MERGE_COMMIT_SUBJECT_REGEX.test(c));
    const chosen = nonMerge.length > 0 ? nonMerge : cleanedCommits;
    for (const subj of chosen) {
      addCandidate(subj);
    }
  }

  // 5. Final graceful fallback to PR title or branch name
  if (candidates.length === 0) {
    if (cleanTitle) {
      addCandidate(cleanTitle);
    } else if (typeof headBranch === 'string' && headBranch.trim()) {
      const safeBranch = sanitizeTldrInlineText(headBranch, { extraSecrets, maxChars: maxBulletTextChars - 7 });
      if (safeBranch) {
        addCandidate(`Branch ${safeBranch}`);
      }
    }
  }

  // Assemble bounded TL;DR text strictly <= boundedMaxTotalChars
  const outputLines = [];
  const finalBullets = [];
  let usedChars = 0;

  if (statsLine) {
    const statsHeader = truncateCleanly(`Changes: ${statsLine}`, Math.min(boundedMaxBulletChars, boundedMaxTotalChars));
    outputLines.push(statsHeader);
    usedChars = statsHeader.length;
  }

  for (const bullet of candidates) {
    const sepLen = outputLines.length > 0 ? 1 : 0;
    const remaining = boundedMaxTotalChars - usedChars - sepLen;
    if (remaining < 20 && finalBullets.length > 0) break;
    const allowedTextLen = Math.min(maxBulletTextChars, Math.max(0, remaining - 2));
    if (allowedTextLen < 8) break;
    const boundedBullet = truncateCleanly(bullet, allowedTextLen);
    if (!boundedBullet) continue;
    const line = `- ${boundedBullet}`;
    if (usedChars + sepLen + line.length > boundedMaxTotalChars) break;
    outputLines.push(line);
    finalBullets.push(boundedBullet);
    usedChars += sepLen + line.length;
  }

  let text = outputLines.join('\n');
  text = redactPotentialSecrets(text, extraSecrets);
  if (text.length > boundedMaxTotalChars) {
    text = truncateCleanly(text, boundedMaxTotalChars);
  }

  return {
    title: cleanTitle,
    statsLine,
    bullets: finalBullets,
    text,
  };
}

export function validatePr(raw) {
  const value = raw == null ? '' : String(raw);
  if (value === '') return null;
  if (!PR_PATTERN.test(value)) {
    throw new Error('Invalid PR parameter: must be empty or a positive integer (1..999999).');
  }
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1 || num > 999999 || String(num) !== value) {
    throw new Error('Invalid PR parameter: must be a positive integer between 1 and 999999 (cannot be 0 or leading-zero).');
  }
  return num;
}

export function validateBranchName(raw, { allowEmpty = false } = {}) {
  const value = raw == null ? '' : String(raw);
  if (value === '') {
    if (allowEmpty) return '';
    throw new Error('Invalid BRANCH_NAME parameter: branch name cannot be empty.');
  }
  if (!BRANCH_PATTERN.test(value)) {
    throw new Error('Invalid BRANCH_NAME parameter: contains disallowed characters or forbidden git ref sequences.');
  }
  if (value.startsWith('/') || value.endsWith('/') || value.endsWith('.lock')) {
    throw new Error('Invalid BRANCH_NAME parameter: cannot start/end with "/" or end with ".lock".');
  }
  const segments = value.split('/');
  for (const segment of segments) {
    if (
      segment === '' ||
      segment === '.' ||
      segment === '..' ||
      segment.startsWith('.') ||
      segment.endsWith('.') ||
      segment.endsWith('.lock')
    ) {
      throw new Error('Invalid BRANCH_NAME parameter: contains an invalid git ref path segment.');
    }
  }
  return value;
}

export function validateRepoSlug(raw) {
  const value = (raw == null || raw === '') ? DEFAULT_GITHUB_REPO : String(raw);
  if (!REPO_PATTERN.test(value)) {
    throw new Error('Invalid GITHUB_REPO: must match "<owner>/<repo>".');
  }
  return value;
}

export function validateSha(raw, label = 'HEAD_SHA') {
  const value = raw == null ? '' : String(raw);
  if (!SHA_PATTERN.test(value)) {
    throw new Error(`Invalid ${label}: expected a 40-character lowercase hexadecimal SHA.`);
  }
  return value;
}

export function validateAllowedBaseBranch(raw, label = 'base.ref') {
  const baseRef = validateBranchName(raw);
  if (!ALLOWED_BASE_BRANCHES.has(baseRef)) {
    const allowed = [...ALLOWED_BASE_BRANCHES].join(', ');
    throw new Error(`Unsupported ${label} '${baseRef}': allowed PR base branches are [${allowed}].`);
  }
  return baseRef;
}

export function validateSameRepoPullRequest(pr, repo, label = 'PR') {
  const headRepoFullName = typeof pr?.head?.repo?.full_name === 'string'
    ? pr.head.repo.full_name.trim()
    : '';
  if (!headRepoFullName || headRepoFullName.toLowerCase() !== repo.toLowerCase()) {
    throw new Error(
      `Refusing cross-repository/fork ${label}: head repository '${headRepoFullName || 'unknown'}' does not match '${repo}'.`
    );
  }
  return headRepoFullName;
}

export function validateApiBase(raw) {
  const value = (raw == null || raw === '') ? DEFAULT_GITHUB_API_BASE : String(raw).replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('Invalid GITHUB_API_BASE: must be a valid URL.');
  }
  const isLocalHttp = parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw new Error('Invalid GITHUB_API_BASE: must use https:// (or http://localhost / http://127.0.0.1 for local tests).');
  }
  return value;
}

export function validateWebhookUrl(raw) {
  const value = raw == null ? '' : String(raw).trim();
  if (!value) return '';
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('Invalid ORCA_WEBHOOK_URL: must be a valid URL.');
  }
  const isLocalHttp = parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw new Error('Invalid ORCA_WEBHOOK_URL: must use https:// (or http://localhost / http://127.0.0.1 for local tests).');
  }
  return value;
}

export function validateLocalPreviewUrl(raw) {
  const value = (raw == null || String(raw).trim() === '')
    ? DEFAULT_LOCAL_PREVIEW_HOOK_URL
    : String(raw).trim();
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('Invalid LOCAL_PREVIEW_HOOK_URL: must be a valid URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Invalid LOCAL_PREVIEW_HOOK_URL: protocol must be http: or https:.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Invalid LOCAL_PREVIEW_HOOK_URL: embedded credentials are not allowed.');
  }
  if (parsed.search || parsed.hash || value.includes('?') || value.includes('#')) {
    throw new Error('Invalid LOCAL_PREVIEW_HOOK_URL: query strings and fragments are not allowed.');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOCAL_PREVIEW_HOSTS.has(hostname)) {
    throw new Error(
      `Refusing non-local LOCAL_PREVIEW_HOOK_URL host '${hostname}'. ` +
      'Allowed hosts: 127.0.0.1, localhost, ::1, [::1], host.docker.internal.'
    );
  }
  return parsed.toString();
}

export function validateTelegramBridgeUrl(raw) {
  const value = (raw == null || String(raw).trim() === '')
    ? DEFAULT_TELEGRAM_BRIDGE_URL
    : String(raw).trim();
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('Invalid TELEGRAM_BRIDGE_URL: must be a valid URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Invalid TELEGRAM_BRIDGE_URL: protocol must be http: or https:.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Invalid TELEGRAM_BRIDGE_URL: embedded credentials are not allowed.');
  }
  if (parsed.search || parsed.hash || value.includes('?') || value.includes('#')) {
    throw new Error('Invalid TELEGRAM_BRIDGE_URL: query strings and fragments are not allowed.');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOCAL_PREVIEW_HOSTS.has(hostname)) {
    throw new Error(
      `Refusing non-local TELEGRAM_BRIDGE_URL host '${hostname}'. ` +
      'Allowed hosts: 127.0.0.1, localhost, ::1, [::1], host.docker.internal.'
    );
  }
  return parsed.toString();
}

export function normalizeGitBranchFallback(rawGitBranch) {
  if (!rawGitBranch) return '';
  let candidate = String(rawGitBranch).trim();
  if (candidate.startsWith('refs/heads/')) candidate = candidate.slice('refs/heads/'.length);
  if (candidate.startsWith('origin/')) candidate = candidate.slice('origin/'.length);
  if (!candidate || candidate === 'HEAD') return '';
  return candidate;
}

function getStateDir(env) {
  return path.resolve(env.CI_STATE_DIR || '.ci');
}

export function ensureSafeStateDir(stateDir) {
  const resolvedDir = path.resolve(stateDir);
  let stat = null;
  try {
    stat = fs.lstatSync(resolvedDir);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (stat) {
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlinked CI state directory '${resolvedDir}'.`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`Refusing non-directory CI state path '${resolvedDir}'.`);
    }
    return resolvedDir;
  }
  fs.mkdirSync(resolvedDir, { recursive: true });
  const createdStat = fs.lstatSync(resolvedDir);
  if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
    throw new Error(`Refusing unsafe CI state directory '${resolvedDir}'.`);
  }
  return resolvedDir;
}

function resolveStateFilePath(stateDir, fileNameOrPath) {
  const resolvedDir = path.resolve(stateDir);
  const resolvedFile = path.isAbsolute(fileNameOrPath)
    ? path.resolve(fileNameOrPath)
    : path.resolve(resolvedDir, fileNameOrPath);
  const rel = path.relative(resolvedDir, resolvedFile);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing CI state path outside state directory: '${resolvedFile}'.`);
  }
  return { resolvedDir, resolvedFile };
}

export function writeStateFileSafe(stateDir, fileNameOrPath, content) {
  const { resolvedDir, resolvedFile } = resolveStateFilePath(stateDir, fileNameOrPath);
  ensureSafeStateDir(resolvedDir);
  let existing = null;
  try {
    existing = fs.lstatSync(resolvedFile);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (existing) {
    if (existing.isDirectory()) {
      throw new Error(`Refusing to overwrite directory at CI state path '${resolvedFile}'.`);
    }
    fs.unlinkSync(resolvedFile);
  }
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(resolvedFile, flags, 0o600);
  try {
    fs.writeFileSync(fd, String(content ?? ''), 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  return resolvedFile;
}

export function readStateFileSafe(stateDir, fileNameOrPath, { maxBytes = MAX_STATE_FILE_BYTES, allowMissing = false } = {}) {
  const { resolvedDir, resolvedFile } = resolveStateFilePath(stateDir, fileNameOrPath);
  let dirStat = null;
  try {
    dirStat = fs.lstatSync(resolvedDir);
  } catch (error) {
    if (error?.code === 'ENOENT' && allowMissing) return null;
    throw error;
  }
  if (dirStat.isSymbolicLink()) {
    throw new Error(`Refusing symlinked CI state directory '${resolvedDir}'.`);
  }
  if (!dirStat.isDirectory()) {
    throw new Error(`Refusing non-directory CI state path '${resolvedDir}'.`);
  }
  let stat = null;
  try {
    stat = fs.lstatSync(resolvedFile);
  } catch (error) {
    if (error?.code === 'ENOENT' && allowMissing) return null;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing symlinked CI state file '${resolvedFile}'.`);
  }
  if (!stat.isFile()) {
    throw new Error(`Refusing non-regular CI state file '${resolvedFile}'.`);
  }
  if (stat.size > maxBytes) {
    throw new Error(`Refusing oversized CI state file '${resolvedFile}' (${stat.size} bytes > ${maxBytes} byte limit).`);
  }
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(resolvedFile, openFlags);
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      throw new Error(`Refusing non-regular CI state file '${resolvedFile}'.`);
    }
    if (fstat.size > maxBytes) {
      throw new Error(`Refusing oversized CI state file '${resolvedFile}' (${fstat.size} bytes > ${maxBytes} byte limit).`);
    }
    const buf = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total <= maxBytes) {
      const n = fs.readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > maxBytes) {
      throw new Error(`Refusing oversized CI state file '${resolvedFile}' (> ${maxBytes} byte limit).`);
    }
    return buf.subarray(0, total).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function sanitizeEnvValue(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function writeEnvFile(filePath, entries) {
  const lines = Object.entries(entries).map(([key, value]) => `${key}=${sanitizeEnvValue(value)}`);
  writeStateFileSafe(path.dirname(filePath), path.basename(filePath), `${lines.join('\n')}\n`);
}

function readBestEffortPrTldrFile(stateDir) {
  try {
    const raw = readStateFileSafe(stateDir, 'pr-tldr.txt', { allowMissing: true });
    return raw ? raw.trim() : '';
  } catch (error) {
    if (error?.code === 'EACCES' || error?.code === 'EPERM') {
      console.warn(`Warning: unable to read .ci/pr-tldr.txt (${error.code}); continuing with fallback.`);
      return '';
    }
    throw error;
  }
}

function readJsonFile(filePath, description) {
  const raw = readStateFileSafe(path.dirname(filePath), path.basename(filePath), { allowMissing: true });
  if (raw === null) {
    throw new Error(`Missing ${description} at ${filePath}. Run "resolve" first.`);
  }
  return JSON.parse(raw);
}

function parsePositiveInt(raw, fallback, label) {
  if (raw == null || raw === '') return fallback;
  const str = String(raw).trim();
  if (!/^[1-9][0-9]*$/.test(str)) {
    throw new Error(`Invalid ${label}: must be a positive integer.`);
  }
  return Number(str);
}

function parseNonNegativeInt(raw, fallback, label) {
  if (raw == null || raw === '') return fallback;
  const str = String(raw).trim();
  if (!/^[0-9]+$/.test(str)) {
    throw new Error(`Invalid ${label}: must be a non-negative integer.`);
  }
  return Number(str);
}

export function validateDeployEnvParam(raw) {
  const value = raw == null || String(raw).trim() === ''
    ? 'auto'
    : String(raw).trim().toLowerCase();
  if (!ALLOWED_DEPLOY_ENVS.has(value)) {
    throw new Error(
      `Invalid DEPLOY_ENV '${value}'. Allowed values: ${[...ALLOWED_DEPLOY_ENVS].join(', ')}.`
    );
  }
  return value;
}

export function parseBooleanParam(raw, defaultValue, label) {
  if (raw == null || String(raw).trim() === '') {
    return Boolean(defaultValue);
  }
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error(`Invalid ${label} '${raw}'. Expected 'true' or 'false'.`);
}

export function formatPipelineModeSummary(mode) {
  const shortSha = mode.headSha ? mode.headSha.slice(0, 12) : 'unknown';
  const targetLabel = mode.flowMode === 'pr'
    ? `PR #${mode.prNumber} (${mode.headBranch} -> ${mode.baseBranch} @ ${shortSha})`
    : mode.flowMode === 'preview'
      ? `post-merge preview branch ${mode.headBranch} @ ${shortSha}`
      : `branch ${mode.headBranch} @ ${shortSha}`;
  const workflowTitle = {
    'prod-release-pr': 'Production Release PR',
    'dev-pr': 'Development PR',
    'main-branch': 'Production Main Branch',
    'post-merge-local-preview': 'Post-Merge Localhost Preview',
    'branch-check': 'Branch Validation',
  }[mode.pipelineWorkflow] || mode.pipelineWorkflow;

  const envDetail = mode.requestedDeployEnv === 'auto'
    ? `${mode.effectiveDeployEnv} (derived from DEPLOY_ENV=auto)`
    : `${mode.effectiveDeployEnv} (explicit DEPLOY_ENV=${mode.requestedDeployEnv})`;

  let previewDetail;
  if (mode.effectiveLocalhostPreview) {
    previewDetail = mode.flowMode === 'preview'
      ? 'on (exact SHA post-merge preview enabled)'
      : 'on (dev PR localhost preview enabled)';
  } else if (!mode.requestedLocalhostPreview) {
    previewDetail = 'off (DEPLOY_LOCALHOST_PREVIEW=false)';
  } else if (mode.flowMode === 'pr' && mode.baseBranch === 'main') {
    previewDetail = 'off (ignored for base=main)';
  } else {
    previewDetail = 'off (branch-only mode)';
  }

  let ssmDetail;
  if (mode.effectiveEnableSsmDeploy) {
    ssmDetail = 'on (explicit opt-in on main)';
  } else if (mode.requestedEnableSsmDeploy && !mode.isMainTarget) {
    ssmDetail = 'off (ignored: target is not main)';
  } else {
    ssmDetail = 'off (opt-in not requested)';
  }

  let smokeDetail;
  if (mode.autoSmokeForProdSsm && !mode.requestedPostDeploySmoke) {
    smokeDetail = 'on (auto-enabled for production SSM deploy)';
  } else if (mode.autoSmokeForProdSsm && mode.requestedPostDeploySmoke) {
    smokeDetail = 'on (explicit opt-in + production SSM deploy)';
  } else if (mode.effectivePostDeploySmoke) {
    smokeDetail = 'on (explicit opt-in on main)';
  } else if (mode.requestedPostDeploySmoke && !mode.isMainTarget) {
    smokeDetail = 'off (ignored: target is not main)';
  } else {
    smokeDetail = 'off';
  }

  return [
    '=== Pipeline Mode Summary ===',
    `  Workflow          : ${workflowTitle}`,
    `  Target            : ${targetLabel}`,
    `  Flow Mode         : ${mode.flowMode} (base: ${mode.baseBranch || 'n/a'}, head: ${mode.headBranch})`,
    `  Effective Env     : ${envDetail}`,
    `  Localhost Preview : ${previewDetail}`,
    `  AWS SSM Deploy    : ${ssmDetail}`,
    `  Post-Deploy Smoke : ${smokeDetail}`,
  ].join('\n');
}

export function resolvePipelineMode(env = process.env) {
  const stateDir = getStateDir(env);
  const targetPath = path.join(stateDir, 'resolved-target.json');
  let target = readOptionalJson(targetPath);

  if (!target) {
    const flowModeFallback = String(env.FLOW_MODE || '').trim();
    if (!flowModeFallback) {
      throw new Error(`Missing resolved target at ${targetPath}. Run "resolve" first.`);
    }
    target = {
      mode: flowModeFallback,
      prNumber: env.PR_NUMBER ? validatePr(env.PR_NUMBER) : null,
      headBranch: String(env.HEAD_BRANCH || '').trim(),
      baseBranch: String(env.BASE_BRANCH || '').trim(),
      headSha: String(env.HEAD_SHA || '').trim(),
    };
  }

  const flowMode = String(target.mode || '').trim();
  if (flowMode !== 'pr' && flowMode !== 'branch' && flowMode !== 'preview') {
    throw new Error(`Invalid FLOW_MODE '${flowMode}'. Expected 'pr', 'branch', or 'preview'.`);
  }
  const headBranch = validateBranchName(target.headBranch);
  const baseBranch = flowMode === 'pr'
    ? validateAllowedBaseBranch(target.baseBranch, 'resolved target baseBranch')
    : '';
  const headSha = target.headSha ? validateSha(target.headSha, 'resolved target headSha') : '';
  const prNumber = flowMode === 'pr' ? validatePr(String(target.prNumber ?? '')) : null;
  if (flowMode === 'pr' && prNumber === null) {
    throw new Error('Resolved PR target is missing a valid prNumber.');
  }

  const requestedDeployEnv = validateDeployEnvParam(env.PARAM_DEPLOY_ENV ?? env.DEPLOY_ENV ?? 'auto');
  const requestedLocalhostPreview = parseBooleanParam(
    env.PARAM_DEPLOY_LOCALHOST_PREVIEW ?? env.DEPLOY_LOCALHOST_PREVIEW,
    true,
    'DEPLOY_LOCALHOST_PREVIEW'
  );
  const requestedEnableSsmDeploy = parseBooleanParam(
    env.PARAM_ENABLE_SSM_DEPLOY ?? env.ENABLE_SSM_DEPLOY,
    false,
    'ENABLE_SSM_DEPLOY'
  );
  const requestedPostDeploySmoke = parseBooleanParam(
    env.PARAM_POST_DEPLOY_SMOKE ?? env.POST_DEPLOY_SMOKE,
    false,
    'POST_DEPLOY_SMOKE'
  );
  const forcePreviewSha = parseBooleanParam(
    env.PARAM_FORCE_PREVIEW_SHA ?? env.FORCE_PREVIEW_SHA,
    false,
    'FORCE_PREVIEW_SHA'
  );
  const requestedPreviewSha = String(env.PARAM_PREVIEW_SHA ?? env.PREVIEW_SHA ?? '').trim();
  if (forcePreviewSha) {
    validateSha(requestedPreviewSha, 'PREVIEW_SHA');
  }

  const isMainTarget = (flowMode === 'pr' && baseBranch === 'main') ||
    (flowMode === 'branch' && headBranch === 'main');
  const isDevPr = flowMode === 'pr' && baseBranch === 'development';

  const effectiveDeployEnv = flowMode === 'preview'
    ? 'staging'
    : requestedDeployEnv === 'auto'
    ? (isMainTarget ? 'production' : 'staging')
    : requestedDeployEnv;
  const effectiveLocalhostPreview = flowMode === 'preview' || (isDevPr && requestedLocalhostPreview);
  const effectiveEnableSsmDeploy = flowMode === 'preview' ? false : isMainTarget && requestedEnableSsmDeploy;
  const autoSmokeForProdSsm = effectiveEnableSsmDeploy && effectiveDeployEnv === 'production';
  const effectivePostDeploySmoke = flowMode === 'preview' ? false : isMainTarget && (requestedPostDeploySmoke || autoSmokeForProdSsm);

  let pipelineWorkflow = 'branch-check';
  if (flowMode === 'pr' && baseBranch === 'main') {
    pipelineWorkflow = 'prod-release-pr';
  } else if (isDevPr) {
    pipelineWorkflow = 'dev-pr';
  } else if (flowMode === 'preview') {
    pipelineWorkflow = 'post-merge-local-preview';
  } else if (flowMode === 'branch' && headBranch === 'main') {
    pipelineWorkflow = 'main-branch';
  }

  const resolvedMode = {
    flowMode,
    prNumber,
    headBranch,
    baseBranch,
    headSha,
    isMainTarget,
    isDevPr,
    pipelineWorkflow,
    requestedDeployEnv,
    requestedLocalhostPreview,
    requestedEnableSsmDeploy,
    requestedPostDeploySmoke,
    effectiveDeployEnv,
    effectiveLocalhostPreview,
    effectiveEnableSsmDeploy,
    autoSmokeForProdSsm,
    effectivePostDeploySmoke,
    forcePreviewSha,
    requestedPreviewSha: forcePreviewSha ? requestedPreviewSha : '',
  };
  resolvedMode.summary = formatPipelineModeSummary(resolvedMode);

  writeStateFileSafe(stateDir, 'pipeline-mode.json', `${JSON.stringify(resolvedMode, null, 2)}\n`);
  writeEnvFile(path.join(stateDir, 'pipeline-mode.env'), {
    EFFECTIVE_DEPLOY_ENV: resolvedMode.effectiveDeployEnv,
    EFFECTIVE_LOCALHOST_PREVIEW: resolvedMode.effectiveLocalhostPreview ? 'true' : 'false',
    EFFECTIVE_ENABLE_SSM_DEPLOY: resolvedMode.effectiveEnableSsmDeploy ? 'true' : 'false',
    EFFECTIVE_POST_DEPLOY_SMOKE: resolvedMode.effectivePostDeploySmoke ? 'true' : 'false',
    FORCE_PREVIEW_SHA: resolvedMode.forcePreviewSha ? 'true' : 'false',
    PREVIEW_SHA: resolvedMode.requestedPreviewSha,
    PIPELINE_WORKFLOW: resolvedMode.pipelineWorkflow,
  });

  return resolvedMode;
}

export async function githubRequest({
  apiBase,
  method = 'GET',
  endpoint,
  token,
  body,
  fetchImpl = fetch,
}) {
  if (!token) {
    throw new Error('GITHUB_TOKEN environment variable is required.');
  }
  const url = `${apiBase}${endpoint}`;
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'User-Agent': 'cka-simulator-jenkins-github-flow',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    const safeMsg = redactSecrets(error?.message || String(error), [token]);
    throw new Error(`GitHub API request failed (${method} ${endpoint}): ${safeMsg}`);
  }
  const text = await response.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  if (!response.ok && json && typeof json === 'object' && typeof json.message === 'string') {
    json = { ...json, message: redactSecrets(json.message, [token]) };
  }
  return { status: response.status, ok: response.ok, json, text: redactSecrets(text, [token]) };
}

function requireOk(res, context) {
  if (!res.ok) {
    const apiMessage = res.json?.message ? `: ${res.json.message}` : '';
    throw new Error(`${context} failed with HTTP ${res.status}${apiMessage}`);
  }
  return res.json;
}

export async function resolveTarget(env = process.env, { fetchImpl = fetch } = {}) {
  const repo = validateRepoSlug(env.GITHUB_REPO);
  const apiBase = validateApiBase(env.GITHUB_API_BASE);
  const token = env.GITHUB_TOKEN || '';
  const prNumber = validatePr(env.PARAM_PR ?? '');
  let branchName = validateBranchName(env.PARAM_BRANCH_NAME ?? '', { allowEmpty: true });
  let resolved;
  const forcePreviewSha = parseBooleanParam(
    env.PARAM_FORCE_PREVIEW_SHA ?? env.FORCE_PREVIEW_SHA,
    false,
    'FORCE_PREVIEW_SHA'
  );
  const previewShaRaw = String(env.PARAM_PREVIEW_SHA ?? '').trim();
  const previewBranchRaw = String(env.PARAM_PREVIEW_BRANCH ?? '').trim();

  // Explicit post-merge verification target. This path deliberately bypasses
  // PR checks/merge and is only available with an exact SHA and branch label.
  // A closed PR may be supplied as provenance, but an open PR must use the
  // normal validation/approval/merge path below.
  if (previewShaRaw && !forcePreviewSha) {
    const previewSha = validateSha(previewShaRaw, 'PREVIEW_SHA');
    const previewBranch = validateBranchName(previewBranchRaw, { allowEmpty: false });
    let sourcePr = null;
    if (prNumber !== null) {
      const prRes = await githubRequest({
        apiBase,
        endpoint: `/repos/${repo}/pulls/${prNumber}`,
        token,
        fetchImpl,
      });
      sourcePr = requireOk(prRes, `Fetching PR #${prNumber}`);
      if (sourcePr.state === 'open') {
        throw new Error(`PREVIEW_SHA mode requires PR to be empty or closed; PR #${prNumber} is open.`);
      }
      validateSameRepoPullRequest(sourcePr, repo, `PR #${prNumber}`);
    }
    resolved = {
      mode: 'preview',
      repo,
      prNumber: null,
      sourcePrNumber: prNumber,
      prTitle: sourcePr ? String(sourcePr.title || '') : '',
      prTldr: '',
      prChangedFiles: null,
      prAdditions: null,
      prDeletions: null,
      prUrl: sourcePr ? String(sourcePr.html_url || '') : '',
      headBranch: previewBranch,
      baseBranch: '',
      headSha: previewSha,
    };
  }

  if (!resolved && prNumber === null && !branchName) {
    const fallback = normalizeGitBranchFallback(env.GIT_BRANCH);
    if (fallback) {
      branchName = validateBranchName(fallback);
    }
  }
  if (!resolved && prNumber === null && !branchName) {
    throw new Error('Either PR or BRANCH_NAME must be provided.');
  }

  const [owner] = repo.split('/');

  const fetchPrCommitSubjectsBestEffort = async (num) => {
    try {
      const commitsRes = await githubRequest({
        apiBase,
        endpoint: `/repos/${repo}/pulls/${num}/commits?per_page=10`,
        token,
        fetchImpl,
      });
      if (commitsRes.ok && Array.isArray(commitsRes.json)) {
        return commitsRes.json
          .map((item) => String(item?.commit?.message || '').split(/\r?\n/)[0]?.trim() || '')
          .filter(Boolean);
      }
    } catch {
      // Best-effort commit subject fallback; never fail resolve.
    }
    return [];
  };

  if (resolved) {
    // Explicit preview target was fully resolved above.
  } else if (prNumber !== null) {
    const prRes = await githubRequest({
      apiBase,
      endpoint: `/repos/${repo}/pulls/${prNumber}`,
      token,
      fetchImpl,
    });
    const pr = requireOk(prRes, `Fetching PR #${prNumber}`);
    if (pr.state !== 'open') {
      throw new Error(`PR #${prNumber} is not open (state='${pr.state}'). Refusing to proceed.`);
    }
    validateSameRepoPullRequest(pr, repo, `PR #${prNumber}`);
    const headRef = validateBranchName(pr.head?.ref);
    const baseRef = validateAllowedBaseBranch(pr.base?.ref, `PR #${prNumber} base.ref`);
    const headSha = validateSha(pr.head?.sha, `PR #${prNumber} head.sha`);

    if (branchName && branchName !== headRef) {
      throw new Error(
        `ERROR: PR #${prNumber} head branch is '${headRef}' but BRANCH_NAME='${branchName}'. ` +
        `Set BRANCH_NAME='${headRef}' (or leave PR blank for a branch-only run).`
      );
    }

    const rawBody = typeof pr.body === 'string' ? sliceUtf16Safe(pr.body, MAX_RAW_PR_BODY_CHARS) : '';
    const commitSubjects = rawBody.trim() ? [] : await fetchPrCommitSubjectsBestEffort(prNumber);
    const changedFiles = parseOptionalNonNegInt(pr.changed_files);
    const additions = parseOptionalNonNegInt(pr.additions);
    const deletions = parseOptionalNonNegInt(pr.deletions);
    const tldr = extractPrTldrSummary({
      prTitle: String(pr.title || ''),
      prBody: rawBody,
      changedFiles,
      additions,
      deletions,
      commitSubjects,
      headBranch: headRef,
      extraSecrets: [token],
    });

    resolved = {
      mode: 'pr',
      repo,
      prNumber,
      prTitle: tldr.title,
      prTldr: tldr.text,
      prChangedFiles: changedFiles,
      prAdditions: additions,
      prDeletions: deletions,
      prUrl: String(pr.html_url || ''),
      headBranch: headRef,
      baseBranch: baseRef,
      headSha,
    };
  } else {
    const headQuery = encodeURIComponent(`${owner}:${branchName}`);
    const listRes = await githubRequest({
      apiBase,
      endpoint: `/repos/${repo}/pulls?state=open&head=${headQuery}&per_page=10`,
      token,
      fetchImpl,
    });
    const prs = requireOk(listRes, `Listing open PRs for branch '${branchName}'`);
    const matches = Array.isArray(prs) ? prs.filter((p) => p?.state === 'open' && p?.head?.ref === branchName) : [];

    if (matches.length > 1) {
      const nums = matches.map((p) => `#${p.number}`).join(', ');
      throw new Error(`Multiple open PRs found for branch '${branchName}' (${nums}). Specify PR=<number> explicitly.`);
    }

    if (matches.length === 1) {
      let pr = matches[0];
      validateSameRepoPullRequest(pr, repo, `PR #${pr.number}`);
      const headRef = validateBranchName(pr.head?.ref);
      const baseRef = validateAllowedBaseBranch(pr.base?.ref, `PR #${pr.number} base.ref`);
      const headSha = validateSha(pr.head?.sha, `PR #${pr.number} head.sha`);

      // List pulls endpoint omits changed_files/additions/deletions; enrich best-effort when absent.
      if (pr.changed_files === undefined && pr.additions === undefined && pr.deletions === undefined) {
        try {
          const detailRes = await githubRequest({
            apiBase,
            endpoint: `/repos/${repo}/pulls/${pr.number}`,
            token,
            fetchImpl,
          });
          if (detailRes.ok && detailRes.json && typeof detailRes.json === 'object') {
            pr = { ...pr, ...detailRes.json };
          }
        } catch {
          // Best-effort metadata enrichment; never fail resolve.
        }
      }

      const rawBody = typeof pr.body === 'string' ? sliceUtf16Safe(pr.body, MAX_RAW_PR_BODY_CHARS) : '';
      const commitSubjects = rawBody.trim() ? [] : await fetchPrCommitSubjectsBestEffort(Number(pr.number));
      const changedFiles = parseOptionalNonNegInt(pr.changed_files);
      const additions = parseOptionalNonNegInt(pr.additions);
      const deletions = parseOptionalNonNegInt(pr.deletions);
      const tldr = extractPrTldrSummary({
        prTitle: String(pr.title || ''),
        prBody: rawBody,
        changedFiles,
        additions,
        deletions,
        commitSubjects,
        headBranch: headRef,
        extraSecrets: [token],
      });

      resolved = {
        mode: 'pr',
        repo,
        prNumber: Number(pr.number),
        prTitle: tldr.title,
        prTldr: tldr.text,
        prChangedFiles: changedFiles,
        prAdditions: additions,
        prDeletions: deletions,
        prUrl: String(pr.html_url || ''),
        headBranch: headRef,
        baseBranch: baseRef,
        headSha,
      };
    } else {
      const encodedBranch = branchName.split('/').map(encodeURIComponent).join('/');
      const commitRes = await githubRequest({
        apiBase,
        endpoint: `/repos/${repo}/commits/${encodedBranch}`,
        token,
        fetchImpl,
      });
      const commit = requireOk(commitRes, `Resolving commit for branch '${branchName}'`);
      const headSha = validateSha(commit?.sha, `branch '${branchName}' commit SHA`);
      const commitSubject = String(commit?.commit?.message || '').split(/\r?\n/)[0]?.trim() || '';
      const changedFiles = Array.isArray(commit?.files) ? commit.files.length : null;
      const additions = parseOptionalNonNegInt(commit?.stats?.additions);
      const deletions = parseOptionalNonNegInt(commit?.stats?.deletions);
      const tldr = extractPrTldrSummary({
        prTitle: '',
        prBody: '',
        changedFiles,
        additions,
        deletions,
        commitSubjects: commitSubject ? [commitSubject] : [],
        headBranch: branchName,
        extraSecrets: [token],
      });
      resolved = {
        mode: 'branch',
        repo,
        prNumber: null,
        prTitle: '',
        prTldr: tldr.text,
        prChangedFiles: changedFiles,
        prAdditions: additions,
        prDeletions: deletions,
        prUrl: '',
        headBranch: branchName,
        baseBranch: '',
        headSha,
      };
    }
  }

  const stateDir = getStateDir(env);
  ensureSafeStateDir(stateDir);
  const targetEnvPath = path.join(stateDir, 'resolved-target.env');
  const prTldrB64 = resolved.prTldr ? Buffer.from(resolved.prTldr, 'utf8').toString('base64') : '';
  writeStateFileSafe(stateDir, 'resolved-target.json', `${JSON.stringify(resolved, null, 2)}\n`);
  writeStateFileSafe(stateDir, 'pr-tldr.txt', resolved.prTldr ? `${resolved.prTldr}\n` : '');
  writeEnvFile(targetEnvPath, {
    FLOW_MODE: resolved.mode,
    PR_NUMBER: resolved.prNumber ?? '',
    PR_URL: resolved.prUrl,
    PR_TITLE: resolved.prTitle,
    PR_TLDR_B64: prTldrB64,
    HEAD_BRANCH: resolved.headBranch,
    BASE_BRANCH: resolved.baseBranch,
    HEAD_SHA: resolved.headSha,
  });

  return resolved;
}

export function pinShaCheckout(env = process.env, { execFile = execFileSync } = {}) {
  const stateDir = getStateDir(env);
  const target = readJsonFile(path.join(stateDir, 'resolved-target.json'), 'resolved target');
  const headSha = validateSha(target.headSha, 'resolved target headSha');
  const headBranch = validateBranchName(target.headBranch);
  const token = env.GITHUB_TOKEN || '';

  let hasCommit = false;
  try {
    execFile('git', ['cat-file', '-e', `${headSha}^{commit}`], { stdio: 'ignore' });
    hasCommit = true;
  } catch {
    hasCommit = false;
  }

  if (!hasCommit) {
    let askpassDir = null;
    try {
      const gitEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };
      if (token) {
        askpassDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cka-git-askpass-'));
        const askpassPath = path.join(askpassDir, 'askpass.sh');
        fs.writeFileSync(
          askpassPath,
          '#!/bin/sh\ncase "$1" in\n  *Username*) printf "x-access-token\\n" ;;\n  *) printf "%s\\n" "$GITHUB_TOKEN" ;;\nesac\n',
          { mode: 0o700 }
        );
        gitEnv.GIT_ASKPASS = askpassPath;
      }
      try {
        execFile('git', ['fetch', '--no-tags', 'origin', headSha], { env: gitEnv, stdio: 'inherit' });
      } catch {
        execFile('git', ['fetch', '--no-tags', 'origin', headBranch], { env: gitEnv, stdio: 'inherit' });
      }
    } finally {
      if (askpassDir) {
        fs.rmSync(askpassDir, { recursive: true, force: true });
      }
    }
  }

  const trackedCi = execFile('git', ['ls-tree', '-r', headSha, '--', '.ci'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (String(trackedCi ?? '').trim().length > 0) {
    throw new Error(
      `Refusing checkout of ${headSha}: commit contains tracked '.ci' path(s), which is forbidden to protect CI state integrity.`
    );
  }

  execFile('git', ['checkout', '--detach', headSha], { stdio: 'inherit' });
  execFile('git', ['submodule', 'update', '--init', '--recursive'], { stdio: 'inherit' });
  return { headSha, targetSha: headSha, headBranch };
}

export function indexLatestCheckRuns(checkRuns = []) {
  const map = new Map();
  for (const run of checkRuns) {
    if (!run?.name) continue;
    const prev = map.get(run.name);
    if (!prev || Number(run.id || 0) >= Number(prev.id || 0)) {
      map.set(run.name, run);
    }
  }
  return map;
}

export function indexCommitStatuses(statuses = []) {
  const map = new Map();
  for (const status of statuses) {
    if (!status?.context) continue;
    if (!map.has(status.context)) {
      map.set(status.context, status);
    }
  }
  return map;
}

function evaluateSingleCheck({ name, preferredSource, required, checkRunsByName, statusesByContext }) {
  const run = checkRunsByName.get(name);
  const status = statusesByContext.get(name);

  if (preferredSource === 'status') {
    if (status) {
      const state = String(status.state || 'pending');
      const url = String(status.target_url || '');
      const description = String(status.description || '');
      if (name === 'Vercel' && isVercelIgnoredBuildStatus(status)) {
        return {
          name,
          source: 'status',
          required,
          outcome: 'passed',
          reason: VERCEL_IGNORED_BUILD_REASON,
          status: 'completed',
          conclusion: state,
          url,
          description,
        };
      }
      if (state === 'success') {
        return {
          name,
          source: 'status',
          required,
          outcome: 'passed',
          status: 'completed',
          conclusion: 'success',
          url,
          description,
        };
      }
      if (name === 'Vercel' && isVercelQuotaPausedStatus(status)) {
        return {
          name,
          source: 'status',
          required,
          outcome: 'warning',
          reason: VERCEL_QUOTA_PAUSED_REASON,
          status: 'completed',
          conclusion: state,
          url,
          description,
        };
      }
      if (FAIL_STATUS_STATES.has(state)) {
        return {
          name,
          source: 'status',
          required,
          outcome: 'failed',
          status: 'completed',
          conclusion: state,
          url,
          description,
        };
      }
      return {
        name,
        source: 'status',
        required,
        outcome: 'pending',
        status: state,
        conclusion: '',
        url,
        description,
      };
    }
    if (run) {
      return evaluateCheckRun(name, required, run);
    }
  } else {
    if (run) {
      return evaluateCheckRun(name, required, run);
    }
    if (status) {
      return evaluateSingleCheck({
        name,
        preferredSource: 'status',
        required,
        checkRunsByName: new Map(),
        statusesByContext,
      });
    }
  }

  return {
    name,
    source: preferredSource,
    required,
    outcome: required ? 'pending' : 'absent',
    status: 'missing',
    conclusion: '',
    url: '',
    description: '',
  };
}

function evaluateCheckRun(name, required, run) {
  const runStatus = String(run.status || 'queued');
  const conclusion = String(run.conclusion || '');
  const url = String(run.html_url || run.details_url || '');
  if (runStatus !== 'completed') {
    return {
      name,
      source: 'check_run',
      required,
      outcome: 'pending',
      status: runStatus,
      conclusion,
      url,
      description: '',
    };
  }
  if (conclusion === 'success') {
    return {
      name,
      source: 'check_run',
      required,
      outcome: 'passed',
      status: runStatus,
      conclusion,
      url,
      description: '',
    };
  }
  if (FAIL_CHECK_CONCLUSIONS.has(conclusion) || conclusion !== 'success') {
    return {
      name,
      source: 'check_run',
      required,
      outcome: 'failed',
      status: runStatus,
      conclusion: conclusion || 'unknown',
      url,
      description: '',
    };
  }
  return {
    name,
    source: 'check_run',
    required,
    outcome: 'pending',
    status: runStatus,
    conclusion,
    url,
    description: '',
  };
}

function resolveSkippedVercel(entry) {
  if (entry.name !== 'Vercel' || entry.status !== 'missing') {
    return entry;
  }
  return {
    name: 'Vercel',
    source: 'status',
    required: entry.required,
    outcome: 'skipped',
    reason: VERCEL_REMOVED_REASON,
    status: 'skipped',
    conclusion: 'skipped',
    url: '',
    description: 'Skipped because Vercel GitHub App integration is optional/disconnected.',
  };
}

function resolveSkippedVercelCi(entry, vercelEntry, { allowRemoved = false } = {}) {
  if (entry.name !== 'Vercel CI' || entry.status !== 'missing') {
    return entry;
  }
  if (vercelEntry?.outcome === 'warning' && vercelEntry.reason === VERCEL_QUOTA_PAUSED_REASON) {
    return {
      name: 'Vercel CI',
      source: 'status',
      required: entry.required,
      outcome: 'skipped',
      reason: VERCEL_QUOTA_PAUSED_REASON,
      status: 'skipped',
      conclusion: 'skipped',
      url: '',
      description: 'Skipped because Vercel account deployment is quota-paused.',
    };
  }
  if (vercelEntry?.outcome === 'passed' && vercelEntry.reason === VERCEL_IGNORED_BUILD_REASON) {
    return {
      name: 'Vercel CI',
      source: 'status',
      required: entry.required,
      outcome: 'skipped',
      reason: VERCEL_IGNORED_BUILD_REASON,
      status: 'skipped',
      conclusion: 'skipped',
      url: '',
      description: 'Skipped because Vercel ignored build step skipped deployment.',
    };
  }
  if (allowRemoved) {
    return {
      name: 'Vercel CI',
      source: 'status',
      required: entry.required,
      outcome: 'skipped',
      reason: VERCEL_REMOVED_REASON,
      status: 'skipped',
      conclusion: 'skipped',
      url: '',
      description: 'Skipped because Vercel CI status is optional/not reported.',
    };
  }
  return entry;
}

export function evaluateCommitChecks({ mode, checkRuns = [], statuses = [] }) {
  const checkRunsByName = indexLatestCheckRuns(checkRuns);
  const statusesByContext = indexCommitStatuses(statuses);
  const evaluated = [];

  if (mode === 'pr') {
    for (const name of PR_REQUIRED_CHECK_RUNS) {
      evaluated.push(evaluateSingleCheck({ name, preferredSource: 'check_run', required: true, checkRunsByName, statusesByContext }));
    }
    for (const name of PR_REQUIRED_STATUS_CONTEXTS) {
      evaluated.push(evaluateSingleCheck({ name, preferredSource: 'status', required: true, checkRunsByName, statusesByContext }));
    }
    let vercelEntry = null;
    for (const name of PR_OPTIONAL_STATUS_CONTEXTS) {
      let entry = evaluateSingleCheck({ name, preferredSource: 'status', required: false, checkRunsByName, statusesByContext });
      if (name === 'Vercel') {
        entry = resolveSkippedVercel(entry);
        vercelEntry = entry;
      } else if (name === 'Vercel CI') {
        entry = resolveSkippedVercelCi(entry, vercelEntry, { allowRemoved: true });
      }
      evaluated.push(entry);
    }
  } else {
    for (const name of BRANCH_REQUIRED_CHECK_RUNS) {
      evaluated.push(evaluateSingleCheck({ name, preferredSource: 'check_run', required: true, checkRunsByName, statusesByContext }));
    }
    let vercelEntry = null;
    for (const name of BRANCH_OPTIONAL_CHECKS) {
      const preferredSource = name.startsWith('Vercel') ? 'status' : 'check_run';
      let entry = evaluateSingleCheck({ name, preferredSource, required: false, checkRunsByName, statusesByContext });
      if (name === 'Vercel') {
        vercelEntry = entry;
      } else if (name === 'Vercel CI') {
        entry = resolveSkippedVercelCi(entry, vercelEntry);
      }
      if (entry.outcome !== 'absent') {
        evaluated.push(entry);
      }
    }
  }

  const failed = evaluated.filter((c) => c.outcome === 'failed');
  const pending = evaluated.filter((c) => c.outcome === 'pending');
  const warnings = evaluated.filter((c) => c.outcome === 'warning');
  const skipped = evaluated.filter((c) => c.outcome === 'skipped');
  const overallStatus = failed.length > 0 ? 'failed' : pending.length > 0 ? 'pending' : 'passed';

  return { overallStatus, checks: evaluated, failed, pending, warnings, skipped };
}

function extractVercelAppUrl(text) {
  if (!text) return '';
  const match = String(text).match(/https:\/\/[A-Za-z0-9.-]+\.vercel\.app(?:\/[^\s)'"<>]*)?/);
  return match ? match[0] : '';
}

async function discoverPreviewUrls({ apiBase, repo, target, checks, token, fetchImpl }) {
  const vercelCheck = checks.find((c) => c.name === 'Vercel');
  if (
    !vercelCheck ||
    vercelCheck.reason === VERCEL_QUOTA_PAUSED_REASON ||
    vercelCheck.reason === VERCEL_IGNORED_BUILD_REASON ||
    vercelCheck.reason === VERCEL_REMOVED_REASON
  ) {
    return {
      previewUrl: '',
      vercelInspectUrl: '',
    };
  }
  const rawVercelUrl = vercelCheck?.url || '';
  const vercelInspectUrl = isVercelQuotaBlockedUrl(rawVercelUrl) ? '' : rawVercelUrl;
  let previewUrl = extractVercelAppUrl(vercelCheck?.description) || extractVercelAppUrl(vercelInspectUrl);
  let fallbackDeploymentUrl = '';

  if (!previewUrl) {
    try {
      const depRes = await githubRequest({
        apiBase,
        endpoint: `/repos/${repo}/deployments?sha=${target.headSha}&per_page=20`,
        token,
        fetchImpl,
      });
      if (depRes.ok && Array.isArray(depRes.json)) {
        for (const dep of depRes.json) {
          const stRes = await githubRequest({
            apiBase,
            endpoint: `/repos/${repo}/deployments/${dep.id}/statuses?per_page=10`,
            token,
            fetchImpl,
          });
          if (stRes.ok && Array.isArray(stRes.json)) {
            for (const st of stRes.json) {
              const envUrl = String(st?.environment_url || '');
              const vercelUrl = extractVercelAppUrl(envUrl);
              if (vercelUrl) {
                previewUrl = vercelUrl;
                break;
              }
              if (
                !fallbackDeploymentUrl &&
                envUrl.startsWith('https://') &&
                !isVercelQuotaBlockedUrl(envUrl) &&
                String(dep?.environment || '').toLowerCase() !== 'dockerhub'
              ) {
                fallbackDeploymentUrl = envUrl;
              }
            }
          }
          if (previewUrl) break;
        }
      }
    } catch {
      // Best-effort preview URL discovery.
    }
  }

  if (!previewUrl && target.mode === 'pr' && target.prNumber) {
    try {
      const commentsRes = await githubRequest({
        apiBase,
        endpoint: `/repos/${repo}/issues/${target.prNumber}/comments?per_page=50`,
        token,
        fetchImpl,
      });
      if (commentsRes.ok && Array.isArray(commentsRes.json)) {
        const reversed = [...commentsRes.json].reverse();
        for (const comment of reversed) {
          if (comment?.user?.login === 'vercel[bot]') {
            const candidate = extractVercelAppUrl(comment?.body);
            if (candidate) {
              previewUrl = candidate;
              break;
            }
          }
        }
      }
    } catch {
      // Best-effort preview URL discovery.
    }
  }

  return {
    previewUrl: previewUrl || fallbackDeploymentUrl || vercelInspectUrl || '',
    vercelInspectUrl,
  };
}

function formatCheckLabel(check) {
  if (check.outcome === 'passed') return 'PASS';
  if (check.outcome === 'warning') {
    return check.reason ? `WARN: ${check.reason}` : `WARN (${check.conclusion || check.status || 'warning'})`;
  }
  if (check.outcome === 'skipped') {
    return check.reason ? `SKIPPED: ${check.reason}` : 'SKIPPED';
  }
  if (check.outcome === 'failed') {
    return `FAIL (${check.conclusion || check.status})`;
  }
  return `PENDING (${check.status})`;
}

export function formatChecksReport({
  target,
  checks,
  overallStatus,
  previewUrl,
  vercelInspectUrl,
  localPreviewUrl,
  localApiHealthUrl,
  cloudflareTunnelUrl = '',
}) {
  const lines = [];
  const header = target.mode === 'pr'
    ? `PR #${target.prNumber} (${target.headBranch} -> ${target.baseBranch}) @ ${target.headSha}`
    : `Branch ${target.headBranch} @ ${target.headSha}`;
  lines.push(`=== GitHub CI & Vercel Checks Report (${overallStatus.toUpperCase()}) ===`);
  lines.push(`Target: ${header}`);
  if (localPreviewUrl) {
    const healthNote = localApiHealthUrl
      ? ` (Backend Health 200 OK: ${localApiHealthUrl})`
      : '';
    lines.push(`Localhost Preview (./run.sh): ${localPreviewUrl}${healthNote}`);
  }
  const safeTunnelUrl = validateTryCloudflareUrl(cloudflareTunnelUrl);
  if (safeTunnelUrl) {
    lines.push(`Cloudflare HTTPS Preview: ${safeTunnelUrl}`);
  }
  if (target.prUrl) lines.push(`PR URL: ${target.prUrl}`);
  if (previewUrl) lines.push(`Preview URL: ${previewUrl}`);
  if (vercelInspectUrl && vercelInspectUrl !== previewUrl) lines.push(`Vercel Inspect: ${vercelInspectUrl}`);
  lines.push('Jenkins Preflight: PASSED');
  lines.push('Checks:');
  for (const check of checks) {
    const label = formatCheckLabel(check);
    const descriptionSuffix = check.outcome === 'warning' && check.description
      ? ` — ${check.description}`
      : '';
    const urlSuffix = check.url ? ` - ${check.url}` : '';
    lines.push(`  - [${label}] ${check.name}${descriptionSuffix}${urlSuffix}`);
  }
  return lines.join('\n');
}

function sanitizeRenderedTldr(raw, extraSecrets = []) {
  const str = sliceUtf16Safe(String(raw ?? ''), MAX_RAW_PR_BODY_CHARS).trim();
  if (!str) return '';
  let cleaned = stripBidiControlChars(redactPotentialSecrets(str, extraSecrets))
    .replace(ANSI_ESCAPE_REGEX, '')
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_CHARS_REGEX, '');
  cleaned = stripMarkdownLinksAndImages(cleaned)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  cleaned = stripBidiControlChars(redactPotentialSecrets(cleaned, extraSecrets));
  return truncateCleanly(cleaned, MAX_PR_TLDR_CHARS);
}

export function formatInteractiveContextMarkdown({
  target,
  checks = [],
  overallStatus = 'passed',
  previewUrl = '',
  vercelInspectUrl = '',
  localPreviewUrl = '',
  localApiHealthUrl = '',
  cloudflareTunnelUrl = '',
  prTitle = '',
  prTldr = '',
}) {
  const lines = ['### Owner Preview Approval Summary', ''];
  if (localPreviewUrl) {
    const healthUrl = localApiHealthUrl || DEFAULT_LOCAL_PREVIEW_API_HEALTH_URL;
    lines.push(
      `- **Localhost Preview (\`./run.sh\`):** [${localPreviewUrl}](${localPreviewUrl}) *(Backend Health \`200 OK\`: \`${healthUrl}\`)*`
    );
  }
  const safeTunnelUrl = validateTryCloudflareUrl(cloudflareTunnelUrl);
  if (safeTunnelUrl) {
    lines.push(`- **Cloudflare HTTPS Preview:** [${safeTunnelUrl}](${safeTunnelUrl})`);
  }
  if (previewUrl) {
    lines.push(`- **Vercel Cloud Preview:** [${previewUrl}](${previewUrl})`);
  }
  if (vercelInspectUrl && vercelInspectUrl !== previewUrl) {
    lines.push(`- **Vercel Inspect:** [${vercelInspectUrl}](${vercelInspectUrl})`);
  }
  const resolvedTitle = sanitizePrTitle(prTitle || target.prTitle || '');
  if (target.mode === 'pr') {
    const prLink = target.prUrl ? `[PR #${target.prNumber}](${target.prUrl})` : `PR #${target.prNumber}`;
    const titleSuffix = resolvedTitle ? ` — ${resolvedTitle}` : '';
    lines.push(
      `- **Pull Request:** ${prLink}${titleSuffix} (\`${target.headBranch}\` → \`${target.baseBranch}\`, pinned SHA \`${target.headSha}\`)`
    );
  } else {
    lines.push(`- **Branch:** \`${target.headBranch}\` (pinned SHA \`${target.headSha}\`)`);
  }
  lines.push('- **Jenkins Preflight:** `PASSED`');

  const cleanTldr = sanitizeRenderedTldr(prTldr || target.prTldr || '');
  if (cleanTldr) {
    lines.push('');
    lines.push('#### TL;DR Overview');
    for (const rawLine of cleanTldr.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('Changes: ')) {
        lines.push(`- **Changes:** \`${line.slice('Changes: '.length).trim()}\``);
      } else if (line.startsWith('- ')) {
        lines.push(line);
      } else {
        lines.push(`- ${line}`);
      }
    }
  }

  lines.push('');
  lines.push(`#### Required Checks (${String(overallStatus || 'passed').toUpperCase()})`);
  for (const check of checks) {
    const label = formatCheckLabel(check);
    const title = check.url ? `[${check.name}](${check.url})` : check.name;
    const detail = check.outcome === 'warning' && check.description ? ` — ${check.description}` : '';
    lines.push(`- **[${label}]** ${title}${detail}`);
  }
  return lines.join('\n');
}

function writeChecksArtifacts(stateDir, report) {
  ensureSafeStateDir(stateDir);
  const contextMarkdown = formatInteractiveContextMarkdown({
    target: {
      mode: report.mode,
      prNumber: report.prNumber,
      prTitle: report.prTitle || '',
      prTldr: report.prTldr || '',
      prUrl: report.prUrl,
      headBranch: report.headBranch,
      baseBranch: report.baseBranch,
      headSha: report.headSha,
    },
    checks: report.checks,
    overallStatus: report.overallStatus,
    previewUrl: report.previewUrl,
    vercelInspectUrl: report.vercelInspectUrl,
    localPreviewUrl: report.localPreviewUrl || '',
    localApiHealthUrl: report.localApiHealthUrl || '',
    cloudflareTunnelUrl: report.cloudflareTunnelUrl || '',
  });
  writeStateFileSafe(stateDir, 'github-checks-report.json', `${JSON.stringify(report, null, 2)}\n`);
  writeStateFileSafe(stateDir, 'github-checks-summary.txt', `${report.summary}\n`);
  writeStateFileSafe(stateDir, 'interactive-context.md', `${contextMarkdown}\n`);
  writeEnvFile(path.join(stateDir, 'github-checks-report.env'), {
    CHECKS_STATUS: report.overallStatus,
    PREVIEW_URL: report.previewUrl,
    VERCEL_INSPECT_URL: report.vercelInspectUrl,
  });
}

export async function fetchCheckRunsWithActionsFallback({
  apiBase,
  repo,
  headSha,
  token,
  fetchImpl = fetch,
}) {
  const checkRunsRes = await githubRequest({
    apiBase,
    endpoint: `/repos/${repo}/commits/${headSha}/check-runs?per_page=100`,
    token,
    fetchImpl,
  });

  if (checkRunsRes.ok) {
    return Array.isArray(checkRunsRes.json?.check_runs) ? checkRunsRes.json.check_runs : [];
  }

  if (checkRunsRes.status !== 403) {
    requireOk(checkRunsRes, `Fetching check-runs for ${headSha}`);
  }

  const runsRes = await githubRequest({
    apiBase,
    endpoint: `/repos/${repo}/actions/runs?head_sha=${headSha}&per_page=100`,
    token,
    fetchImpl,
  });
  const runsJson = requireOk(
    runsRes,
    `Fetching Actions workflow runs for ${headSha} (after check-runs HTTP 403)`
  );

  const workflowRuns = Array.isArray(runsJson?.workflow_runs) ? runsJson.workflow_runs : [];
  const matchingRuns = workflowRuns.filter(
    (run) =>
      run?.head_sha === headSha &&
      typeof run?.id !== 'boolean' &&
      Number.isInteger(Number(run?.id)) &&
      Number(run.id) > 0
  );

  const jobLists = await Promise.all(
    matchingRuns.map(async (run) => {
      const runId = String(run.id);
      const jobsRes = await githubRequest({
        apiBase,
        endpoint: `/repos/${repo}/actions/runs/${encodeURIComponent(runId)}/jobs?filter=latest&per_page=100`,
        token,
        fetchImpl,
      });
      const jobsJson = requireOk(jobsRes, `Fetching Actions jobs for workflow run ${runId} (${headSha})`);
      const jobs = Array.isArray(jobsJson?.jobs) ? jobsJson.jobs : [];
      return jobs
        .filter((job) => job && typeof job === 'object')
        .map((job) => ({
          id: job.id,
          name: job.name,
          status: job.status,
          conclusion: job.conclusion,
          html_url: job.html_url,
        }));
    })
  );

  return jobLists.flat();
}

export async function waitForChecks(env = process.env, { fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now() } = {}) {
  const stateDir = getStateDir(env);
  const target = readJsonFile(path.join(stateDir, 'resolved-target.json'), 'resolved target');
  const repo = validateRepoSlug(target.repo || env.GITHUB_REPO);
  const headSha = validateSha(target.headSha, 'resolved target headSha');
  const apiBase = validateApiBase(env.GITHUB_API_BASE);
  const token = env.GITHUB_TOKEN || '';

  const pollSeconds = parsePositiveInt(env.GITHUB_CHECKS_POLL_SECONDS, DEFAULT_POLL_SECONDS, 'GITHUB_CHECKS_POLL_SECONDS');
  const pollMs = env.GITHUB_CHECKS_POLL_MS !== undefined
    ? parseNonNegativeInt(env.GITHUB_CHECKS_POLL_MS, pollSeconds * 1000, 'GITHUB_CHECKS_POLL_MS')
    : pollSeconds * 1000;
  const timeoutSeconds = parsePositiveInt(env.GITHUB_CHECKS_TIMEOUT_SECONDS, DEFAULT_TIMEOUT_SECONDS, 'GITHUB_CHECKS_TIMEOUT_SECONDS');
  const timeoutMs = env.GITHUB_CHECKS_TIMEOUT_MS !== undefined
    ? parsePositiveInt(env.GITHUB_CHECKS_TIMEOUT_MS, timeoutSeconds * 1000, 'GITHUB_CHECKS_TIMEOUT_MS')
    : timeoutSeconds * 1000;

  const deadline = now() + timeoutMs;
  const expectedBaseBranch = target.mode === 'pr'
    ? validateAllowedBaseBranch(target.baseBranch, 'resolved target baseBranch')
    : '';

  while (true) {
    let prMergeable = true;
    if (target.mode === 'pr') {
      const prRes = await githubRequest({
        apiBase,
        endpoint: `/repos/${repo}/pulls/${target.prNumber}`,
        token,
        fetchImpl,
      });
      const pr = requireOk(prRes, `Re-checking PR #${target.prNumber}`);
      if (pr.state !== 'open') {
        throw new Error(`PR #${target.prNumber} is no longer open (state='${pr.state}').`);
      }
      validateSameRepoPullRequest(pr, repo, `PR #${target.prNumber}`);
      if (pr.head?.sha !== headSha) {
        throw new Error(
          `SHA drift detected on PR #${target.prNumber}: pinned ${headSha} but GitHub head is now ${pr.head?.sha}. ` +
          'Re-run Jenkins after the new commit completes checks.'
        );
      }
      const currentBaseRef = validateAllowedBaseBranch(pr.base?.ref, `PR #${target.prNumber} base.ref`);
      if (currentBaseRef !== expectedBaseBranch) {
        throw new Error(
          `Base branch drift detected on PR #${target.prNumber}: pinned '${expectedBaseBranch}' but GitHub base is now '${currentBaseRef}'. ` +
          'Re-run Jenkins against the updated PR target.'
        );
      }
      if (pr.mergeable === false) {
        throw new Error(`PR #${target.prNumber} is not mergeable (mergeable=false). Resolve merge conflicts first.`);
      }
      prMergeable = pr.mergeable;
    }

    const [checkRuns, statusRes] = await Promise.all([
      fetchCheckRunsWithActionsFallback({
        apiBase,
        repo,
        headSha,
        token,
        fetchImpl,
      }),
      githubRequest({
        apiBase,
        endpoint: `/repos/${repo}/commits/${headSha}/status?per_page=100`,
        token,
        fetchImpl,
      }),
    ]);

    const statusJson = requireOk(statusRes, `Fetching commit status for ${headSha}`);

    const evaluation = evaluateCommitChecks({
      mode: target.mode,
      checkRuns,
      statuses: statusJson?.statuses || [],
    });

    const localPreviewUrl = String(env.LOCAL_PREVIEW_WEB_URL || '').trim();
    const localApiHealthUrl = String(env.LOCAL_PREVIEW_API_HEALTH_URL || '').trim();

    if (evaluation.overallStatus === 'failed') {
      const urls = await discoverPreviewUrls({ apiBase, repo, target, checks: evaluation.checks, token, fetchImpl });
      const summary = formatChecksReport({
        target,
        checks: evaluation.checks,
        overallStatus: 'failed',
        ...urls,
        localPreviewUrl,
        localApiHealthUrl,
      });
      const report = {
        ...target,
        overallStatus: 'failed',
        checks: evaluation.checks,
        warnings: evaluation.warnings,
        skipped: evaluation.skipped,
        ...urls,
        localPreviewUrl,
        localApiHealthUrl,
        summary,
      };
      writeChecksArtifacts(stateDir, report);
      const failedNames = evaluation.failed.map((c) => `${c.name} (${c.conclusion || c.status})`).join(', ');
      throw new Error(`Required GitHub checks failed on ${headSha}: ${failedNames}\n${summary}`);
    }

    if (evaluation.overallStatus === 'passed' && (target.mode !== 'pr' || prMergeable !== null)) {
      const urls = await discoverPreviewUrls({ apiBase, repo, target, checks: evaluation.checks, token, fetchImpl });
      const summary = formatChecksReport({
        target,
        checks: evaluation.checks,
        overallStatus: 'passed',
        ...urls,
        localPreviewUrl,
        localApiHealthUrl,
      });
      const report = {
        ...target,
        overallStatus: 'passed',
        checks: evaluation.checks,
        warnings: evaluation.warnings,
        skipped: evaluation.skipped,
        ...urls,
        localPreviewUrl,
        localApiHealthUrl,
        summary,
      };
      writeChecksArtifacts(stateDir, report);
      return report;
    }

    if (now() >= deadline) {
      const urls = await discoverPreviewUrls({ apiBase, repo, target, checks: evaluation.checks, token, fetchImpl });
      const summary = formatChecksReport({
        target,
        checks: evaluation.checks,
        overallStatus: 'timed_out',
        ...urls,
        localPreviewUrl,
        localApiHealthUrl,
      });
      const report = {
        ...target,
        overallStatus: 'timed_out',
        checks: evaluation.checks,
        warnings: evaluation.warnings,
        skipped: evaluation.skipped,
        ...urls,
        localPreviewUrl,
        localApiHealthUrl,
        summary,
      };
      writeChecksArtifacts(stateDir, report);
      const pendingNames = evaluation.pending.map((c) => `${c.name} (${c.status})`).join(', ');
      throw new Error(`Timed out after ${timeoutSeconds}s waiting for checks on ${headSha}: ${pendingNames || 'PR mergeability calculation'}`);
    }

    const pendingNames = evaluation.pending.map((c) => c.name).join(', ') || 'PR mergeability';
    console.log(`Waiting for checks on ${headSha.slice(0, 8)} (${pendingNames})...`);
    await sleep(pollMs);
  }
}

export async function triggerLocalPreview(env = process.env, { fetchImpl = fetch } = {}) {
  const stateDir = getStateDir(env);
  const mode = String(env.LOCAL_PREVIEW_MODE || '').trim();
  if (!VALID_LOCAL_PREVIEW_MODES.has(mode)) {
    throw new Error(
      `Invalid LOCAL_PREVIEW_MODE '${mode}': must be one of 'pr-preview', 'post-merge', 'rollback-development'.`
    );
  }
  const token = String(env.LOCAL_PREVIEW_HOOK_TOKEN || '').trim();
  if (!token) {
    throw new Error('LOCAL_PREVIEW_HOOK_TOKEN environment variable is required for local-preview.');
  }
  const hookUrl = validateLocalPreviewUrl(env.LOCAL_PREVIEW_HOOK_URL);

  let requestedSha = '';
  if (mode === 'pr-preview') {
    const target = readJsonFile(path.join(stateDir, 'resolved-target.json'), 'resolved target');
    const forcePreview = parseBooleanParam(
      env.FORCE_PREVIEW_SHA ?? env.PARAM_FORCE_PREVIEW_SHA,
      false,
      'FORCE_PREVIEW_SHA'
    );
    requestedSha = forcePreview
      ? validateSha(env.PREVIEW_SHA ?? env.PARAM_PREVIEW_SHA, 'PREVIEW_SHA')
      : validateSha(target.headSha, 'resolved target headSha');
  } else if (env.LOCAL_PREVIEW_SHA) {
    requestedSha = validateSha(env.LOCAL_PREVIEW_SHA, 'LOCAL_PREVIEW_SHA');
  }

  const payload = requestedSha ? { mode, sha: requestedSha } : { mode };
  let response;
  try {
    response = await fetchImpl(hookUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    const safeMsg = redactSecrets(error?.message || String(error), [token]);
    throw new Error(`Local preview daemon request failed (${mode}): ${safeMsg}`);
  }

  const rawText = await response.text();
  const safeText = redactSecrets(rawText, [token]);
  let json = null;
  if (rawText) {
    try {
      json = JSON.parse(rawText);
    } catch {
      json = null;
    }
  }

  if (!response.ok || !json?.ok) {
    const detail = json?.message || json?.error || safeText.trim() || 'unknown error';
    throw new Error(
      `Local preview daemon failed (${mode}) with HTTP ${response.status}: ${redactSecrets(detail, [token])}`
    );
  }

  const localWebUrl = String(json.localWebUrl || DEFAULT_LOCAL_PREVIEW_WEB_URL);
  const localApiHealthUrl = String(json.localApiHealthUrl || DEFAULT_LOCAL_PREVIEW_API_HEALTH_URL);
  const resolvedSha = String(json.sha || requestedSha || '');
  if (mode === 'pr-preview' && parseBooleanParam(
    env.FORCE_PREVIEW_SHA ?? env.PARAM_FORCE_PREVIEW_SHA,
    false,
    'FORCE_PREVIEW_SHA'
  )) {
    console.log(`Force-preview requested SHA: ${requestedSha}`);
    const checkedOutSha = validateSha(resolvedSha, 'localhost preview checked-out SHA');
    if (checkedOutSha !== requestedSha) {
      throw new Error(`Force-preview checked-out SHA mismatch: requested ${requestedSha}, got ${checkedOutSha}.`);
    }
    console.log(`Force-preview checked-out SHA: ${checkedOutSha}`);
  }
  const tunnelUrl = validateTryCloudflareUrl(json.tunnelUrl);
  const tunnelStatus = typeof json.tunnelStatus === 'string' ? json.tunnelStatus : '';

  ensureSafeStateDir(stateDir);
  writeEnvFile(path.join(stateDir, 'local-preview.env'), {
    LOCAL_PREVIEW_WEB_URL: localWebUrl,
    LOCAL_PREVIEW_API_HEALTH_URL: localApiHealthUrl,
    LOCAL_PREVIEW_SHA: resolvedSha,
    CLOUDFLARE_PREVIEW_URL: tunnelUrl || '',
  });

  // Refresh approval gate summary/context with verified localhost & Cloudflare preview links when in pr-preview mode.
  const rawChecksReport = mode === 'pr-preview'
    ? readStateFileSafe(stateDir, 'github-checks-report.json', { allowMissing: true })
    : null;
  if (mode === 'pr-preview' && rawChecksReport !== null) {
    const checksReport = JSON.parse(rawChecksReport);
    const resolvedTarget = readOptionalJson(path.join(stateDir, 'resolved-target.json'));
    const fallbackTldr = readBestEffortPrTldrFile(stateDir);
    const prTitle = checksReport.prTitle || resolvedTarget?.prTitle || '';
    const prTldr = checksReport.prTldr || resolvedTarget?.prTldr || fallbackTldr;
    const target = {
      mode: checksReport.mode,
      prNumber: checksReport.prNumber,
      prTitle,
      prTldr,
      prUrl: checksReport.prUrl,
      headBranch: checksReport.headBranch,
      baseBranch: checksReport.baseBranch,
      headSha: checksReport.headSha,
    };
    const updatedSummary = formatChecksReport({
      target,
      checks: checksReport.checks || [],
      overallStatus: checksReport.overallStatus || 'passed',
      previewUrl: checksReport.previewUrl || '',
      vercelInspectUrl: checksReport.vercelInspectUrl || '',
      localPreviewUrl: localWebUrl,
      localApiHealthUrl,
      cloudflareTunnelUrl: tunnelUrl || '',
    });
    const updatedReport = {
      ...checksReport,
      prTitle,
      prTldr,
      localPreviewUrl: localWebUrl,
      localApiHealthUrl,
      cloudflareTunnelUrl: tunnelUrl || '',
      summary: updatedSummary,
    };
    writeChecksArtifacts(stateDir, updatedReport);
  }

  return {
    ok: true,
    mode,
    sha: resolvedSha,
    localWebUrl,
    localApiHealthUrl,
    tunnelUrl,
    tunnelStatus,
  };
}

export async function mergePullRequest(env = process.env, { fetchImpl = fetch } = {}) {
  if (parseBooleanParam(env.FORCE_PREVIEW_SHA ?? env.PARAM_FORCE_PREVIEW_SHA, false, 'FORCE_PREVIEW_SHA')) {
    throw new Error('Force-preview mode is localhost-preview-only; refusing PR owner-gate merge substitution.');
  }
  const stateDir = getStateDir(env);
  const target = readJsonFile(path.join(stateDir, 'resolved-target.json'), 'resolved target');
  if (target.mode !== 'pr' || !target.prNumber) {
    throw new Error('Merge is only allowed in PR mode (FLOW_MODE=pr).');
  }
  const repo = validateRepoSlug(target.repo || env.GITHUB_REPO);
  const headSha = validateSha(target.headSha, 'resolved target headSha');
  const apiBase = validateApiBase(env.GITHUB_API_BASE);
  const token = env.GITHUB_TOKEN || '';

  const prRes = await githubRequest({
    apiBase,
    endpoint: `/repos/${repo}/pulls/${target.prNumber}`,
    token,
    fetchImpl,
  });
  const pr = requireOk(prRes, `Re-fetching PR #${target.prNumber} before merge`);
  if (pr.state !== 'open') {
    throw new Error(`PR #${target.prNumber} is not open (state='${pr.state}'). Refusing merge.`);
  }
  validateSameRepoPullRequest(pr, repo, `PR #${target.prNumber}`);
  if (pr.head?.sha !== headSha) {
    throw new Error(
      `SHA drift detected before merge on PR #${target.prNumber}: expected ${headSha}, got ${pr.head?.sha}. Refusing merge.`
    );
  }
  if (pr.mergeable === false) {
    throw new Error(`PR #${target.prNumber} is not mergeable (mergeable=false). Refusing merge.`);
  }

  const expectedBaseBranch = validateAllowedBaseBranch(target.baseBranch, 'resolved target baseBranch');
  const baseRef = validateAllowedBaseBranch(pr.base?.ref, `PR #${target.prNumber} base.ref`);
  if (baseRef !== expectedBaseBranch) {
    throw new Error(
      `Base branch drift detected before merge on PR #${target.prNumber}: expected '${expectedBaseBranch}', got '${baseRef}'. Refusing merge.`
    );
  }
  const headRef = validateBranchName(pr.head?.ref);
  const mergeMethod = baseRef === 'main' ? 'merge' : 'squash';

  const mergeRes = await githubRequest({
    apiBase,
    method: 'PUT',
    endpoint: `/repos/${repo}/pulls/${target.prNumber}/merge`,
    token,
    body: {
      sha: headSha,
      merge_method: mergeMethod,
    },
    fetchImpl,
  });
  const mergeJson = requireOk(mergeRes, `Merging PR #${target.prNumber} (${mergeMethod})`);
  if (!mergeJson?.merged) {
    throw new Error(`GitHub did not confirm merge for PR #${target.prNumber}: ${mergeJson?.message || 'unknown error'}`);
  }

  let branchDeleted = false;
  const sameRepo = pr.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase();
  if (baseRef === 'development' && headRef !== 'development' && headRef !== 'main' && sameRepo) {
    const encodedRef = headRef.split('/').map(encodeURIComponent).join('/');
    try {
      const delRes = await githubRequest({
        apiBase,
        method: 'DELETE',
        endpoint: `/repos/${repo}/git/refs/heads/${encodedRef}`,
        token,
        fetchImpl,
      });
      if (delRes.ok || delRes.status === 204) {
        branchDeleted = true;
      } else {
        console.warn(`Best-effort branch cleanup skipped for '${headRef}' (HTTP ${delRes.status}).`);
      }
    } catch (error) {
      console.warn(`Best-effort branch cleanup failed for '${headRef}': ${redactSecrets(error?.message || error, [token])}`);
    }
  }

  const mergeSha = String(mergeJson.sha || '');
  let webhookPosted = false;
  const rawWebhookUrl = String(env.ORCA_WEBHOOK_URL ?? '').trim();
  if (rawWebhookUrl) {
    let validatedWebhookUrl = '';
    try {
      validatedWebhookUrl = validateWebhookUrl(rawWebhookUrl);
      const whRes = await fetchImpl(validatedWebhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          event: 'pr_merged',
          repo,
          prNumber: target.prNumber,
          headBranch: headRef,
          baseBranch: baseRef,
          headSha,
          mergeSha,
        }),
      });
      webhookPosted = Boolean(whRes.ok);
      if (!whRes.ok) {
        console.warn(`Warning: ORCA_WEBHOOK_URL returned HTTP ${whRes.status} for pr_merged notification.`);
      }
    } catch (error) {
      console.warn(
        `Warning: failed to notify ORCA_WEBHOOK_URL for pr_merged: ${redactSecrets(error?.message || error, [token, rawWebhookUrl, validatedWebhookUrl])}`
      );
    }
  }

  const mergeResult = {
    merged: true,
    prNumber: target.prNumber,
    mergeMethod,
    headSha,
    mergeCommitSha: mergeSha,
    baseBranch: baseRef,
    headBranch: headRef,
    branchDeleted,
    webhookPosted,
  };
  writeStateFileSafe(stateDir, 'merge-result.json', `${JSON.stringify(mergeResult, null, 2)}\n`);
  return mergeResult;
}

export async function reportCancelled(env = process.env, { fetchImpl = fetch } = {}) {
  const stateDir = getStateDir(env);
  const target = readOptionalJson(path.join(stateDir, 'resolved-target.json')) || {
    mode: env.FLOW_MODE || 'pr',
    repo: validateRepoSlug(env.GITHUB_REPO),
    prNumber: env.PR_NUMBER ? validatePr(env.PR_NUMBER) : null,
    headBranch: env.HEAD_BRANCH || '',
    baseBranch: env.BASE_BRANCH || '',
    headSha: env.HEAD_SHA || '',
  };
  const checksReport = readOptionalJson(path.join(stateDir, 'github-checks-report.json'));
  const repo = validateRepoSlug(target.repo || env.GITHUB_REPO);
  const apiBase = validateApiBase(env.GITHUB_API_BASE);
  const token = env.GITHUB_TOKEN || '';
  const cancelReason = String(env.CANCEL_REASON ?? '').trim();
  const cancelledBy = String(env.CANCELLED_BY || env.APPROVED_BY || '').trim();
  const buildNumber = String(env.BUILD_NUMBER || 'manual').trim();
  const buildUrl = String(env.BUILD_URL || '').trim();
  const previewUrl = String(checksReport?.previewUrl || env.PREVIEW_URL || '').trim();
  const postComment = String(env.POST_PR_CANCEL_COMMENT ?? 'true').toLowerCase() !== 'false';
  const webhookUrl = validateWebhookUrl(env.ORCA_WEBHOOK_URL);

  const lines = [
    `### Jenkins Owner Preview Gate — Merge Cancelled (No Merge / No Deploy)`,
    '',
    `- **PR:** ${target.prNumber ? `#${target.prNumber}` : 'N/A'}`,
    `- **Branches:** \`${target.headBranch || 'unknown'}\` -> \`${target.baseBranch || 'unknown'}\``,
    `- **Pinned SHA:** \`${target.headSha || 'unknown'}\``,
    `- **Preview URL:** ${previewUrl || 'N/A'}`,
    `- **Jenkins Build:** #${buildNumber}${buildUrl ? ` (${buildUrl})` : ''}`,
  ];
  if (cancelledBy) {
    lines.push(`- **Cancelled By:** ${cancelledBy}`);
  }
  lines.push('');
  if (cancelReason) {
    lines.push(`Reason provided: ${cancelReason}`);
  } else {
    lines.push(
      'Merge cancelled at Jenkins Owner Preview Gate without a reason — please reply in Project CKA - Gemini (or on this PR) with why it was cancelled / what needs to be fixed.'
    );
  }
  const message = lines.join('\n');

  let prCommentPosted = false;
  if (target.mode === 'pr' && target.prNumber && token && postComment) {
    try {
      const commentRes = await githubRequest({
        apiBase,
        method: 'POST',
        endpoint: `/repos/${repo}/issues/${target.prNumber}/comments`,
        token,
        body: { body: message },
        fetchImpl,
      });
      if (commentRes.ok) {
        prCommentPosted = true;
      } else {
        console.warn(`Warning: failed to post PR cancellation comment (HTTP ${commentRes.status}).`);
      }
    } catch (error) {
      console.warn(`Warning: failed to post PR cancellation comment: ${redactSecrets(error?.message || error, [token, webhookUrl])}`);
    }
  }

  let webhookPosted = false;
  if (webhookUrl) {
    try {
      const payload = {
        event: 'jenkins_merge_cancelled',
        repo,
        prNumber: target.prNumber,
        headBranch: target.headBranch,
        baseBranch: target.baseBranch,
        headSha: target.headSha,
        previewUrl,
        buildNumber,
        buildUrl,
        cancelledBy,
        cancelReason,
        needsReasonFollowUp: !cancelReason,
        message,
      };
      const whRes = await fetchImpl(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      webhookPosted = whRes.ok;
      if (!whRes.ok) {
        console.warn(`Warning: ORCA_WEBHOOK_URL returned HTTP ${whRes.status}.`);
      }
    } catch (error) {
      console.warn(`Warning: failed to notify ORCA_WEBHOOK_URL: ${redactSecrets(error?.message || error, [token, webhookUrl])}`);
    }
  }

  const result = {
    cancelled: true,
    merged: false,
    deployed: false,
    prNumber: target.prNumber,
    headBranch: target.headBranch,
    baseBranch: target.baseBranch,
    headSha: target.headSha,
    previewUrl,
    buildNumber,
    cancelReason,
    needsReasonFollowUp: !cancelReason,
    prCommentPosted,
    webhookPosted,
    message,
  };
  writeStateFileSafe(stateDir, 'cancel-report.json', `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

function readOptionalJson(filePath) {
  const raw = readStateFileSafe(path.dirname(filePath), path.basename(filePath), { allowMissing: true });
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function notifyTelegramBridge(env = process.env, { fetchImpl = fetch } = {}) {
  const event = String(env.TELEGRAM_EVENT || '').trim();
  if (!VALID_TELEGRAM_EVENTS.has(event)) {
    throw new Error(
      `Invalid TELEGRAM_EVENT '${event}': must be one of 'build_started', 'approval_requested', 'build_verdict'.`
    );
  }

  const allowedJobs = parseAllowedTelegramJobs(env.TELEGRAM_JENKINS_JOBS);
  const job = String(env.JOB_NAME || 'sample').trim();
  if (!allowedJobs.has(job)) {
    return {
      ok: true,
      skipped: true,
      event,
      reason: `Job '${job}' is outside Telegram bridge scope (${[...allowedJobs].join(', ')}).`,
    };
  }

  const bridgeUrl = validateTelegramBridgeUrl(env.TELEGRAM_BRIDGE_URL);
  const requireBridge = String(env.REQUIRE_TELEGRAM_BRIDGE || 'false').toLowerCase() === 'true';
  const token = String(env.TELEGRAM_BRIDGE_HOOK_TOKEN || '').trim();
  if (!token) {
    const msg = 'TELEGRAM_BRIDGE_HOOK_TOKEN environment variable is not set for telegram-notify.';
    if (requireBridge) {
      throw new Error(msg);
    }
    console.warn(`Warning: ${msg}`);
    return { ok: false, skipped: true, event, warning: msg };
  }

  const buildNumber = parsePositiveInt(env.BUILD_NUMBER, null, 'BUILD_NUMBER');
  if (!buildNumber) {
    throw new Error('BUILD_NUMBER environment variable is required and must be a positive integer for telegram-notify.');
  }
  const timeoutMs = parsePositiveInt(
    env.TELEGRAM_BRIDGE_TIMEOUT_MS,
    DEFAULT_TELEGRAM_BRIDGE_TIMEOUT_MS,
    'TELEGRAM_BRIDGE_TIMEOUT_MS'
  );

  const stateDir = getStateDir(env);
  const target = readOptionalJson(path.join(stateDir, 'resolved-target.json'));
  const checksReport = readOptionalJson(path.join(stateDir, 'github-checks-report.json'));
  const mergeResult = readOptionalJson(path.join(stateDir, 'merge-result.json'));

  const isSsmRefresh = job === 'prod-ssm-refresh';
  const prNumberRaw = isSsmRefresh ? null : (target?.prNumber ?? (env.PR_NUMBER ? validatePr(env.PR_NUMBER) : null));
  const headSha = isSsmRefresh
    ? String(env.HEAD_SHA || '').trim()
    : String(target?.headSha || env.HEAD_SHA || '').trim();
  const baseBranch = isSsmRefresh
    ? String(env.BASE_BRANCH || '').trim()
    : String(target?.baseBranch || env.BASE_BRANCH || '').trim();
  const headBranch = isSsmRefresh
    ? String(env.HEAD_BRANCH || '').trim()
    : String(target?.headBranch || env.HEAD_BRANCH || '').trim();
  const flowMode = isSsmRefresh
    ? String(env.FLOW_MODE || 'ssm-refresh').trim()
    : String(target?.mode || env.FLOW_MODE || '').trim();

  const bestEffortPrTldrFile = isSsmRefresh ? '' : readBestEffortPrTldrFile(stateDir);
  const rawPrTldr = isSsmRefresh
    ? ''
    : (
        target?.prTldr ||
        bestEffortPrTldrFile ||
        decodePrTldrBase64(env.PR_TLDR_B64 || '') ||
        String(env.PR_TLDR || '').trim()
      );
  const sanitizedPrTitle = isSsmRefresh
    ? ''
    : sanitizePrTitle(target?.prTitle || env.PR_TITLE || '', { extraSecrets: [token] });
  const sanitizedPrTldr = isSsmRefresh || !rawPrTldr
    ? ''
    : sanitizeRenderedTldr(rawPrTldr, [token]);

  const payload = {
    event,
    job,
    buildNumber,
    buildUrl: String(env.BUILD_URL || '').trim(),
    flowMode,
    prNumber: prNumberRaw,
    prTitle: sanitizedPrTitle,
    prTldr: sanitizedPrTldr,
    githubPrUrl: isSsmRefresh ? '' : String(target?.prUrl || env.PR_URL || '').trim(),
    headBranch,
    baseBranch,
    headSha,
    vercelPreviewUrl: isSsmRefresh ? '' : String(checksReport?.previewUrl || env.PREVIEW_URL || '').trim(),
    localPreviewUrl: isSsmRefresh ? '' : String(env.LOCAL_PREVIEW_WEB_URL || checksReport?.localPreviewUrl || '').trim(),
    checksSummary: isSsmRefresh ? '' : String(checksReport?.summary || '').trim(),
    enableSsmDeploy: String(
      env.EFFECTIVE_ENABLE_SSM_DEPLOY !== undefined && env.EFFECTIVE_ENABLE_SSM_DEPLOY !== ''
        ? env.EFFECTIVE_ENABLE_SSM_DEPLOY
        : (env.ENABLE_SSM_DEPLOY || 'false')
    ).toLowerCase() === 'true',
  };

  if (isSsmRefresh || env.REFRESH_TARGET || env.REFRESH_REASON) {
    const refreshTarget = String(env.REFRESH_TARGET || env.TARGET || '').trim();
    const refreshReason = String(env.REFRESH_REASON || env.REASON || '').trim();
    const awsRegion = String(env.AWS_REGION || '').trim();
    const ssmPath = String(env.SSM_PATH || '').trim();
    if (refreshTarget) payload.refreshTarget = refreshTarget;
    if (refreshReason) payload.refreshReason = refreshReason;
    if (awsRegion) payload.awsRegion = awsRegion;
    if (ssmPath) payload.ssmPath = ssmPath;
  }

  if (env.TELEGRAM_APPROVAL_SLA_MINUTES) {
    payload.slaMinutes = parsePositiveInt(env.TELEGRAM_APPROVAL_SLA_MINUTES, 60, 'TELEGRAM_APPROVAL_SLA_MINUTES');
  }
  if (env.TELEGRAM_QUESTION_ID) {
    payload.questionId = String(env.TELEGRAM_QUESTION_ID).trim();
  }

  if (event === 'build_verdict') {
    payload.result = String(env.BUILD_RESULT || 'SUCCESS').trim().toUpperCase();
    payload.merged = String(env.MERGE_COMPLETED || '').toLowerCase() === 'true' || Boolean(mergeResult?.merged);
    payload.mergeCommitSha = String(env.MERGE_COMMIT_SHA || mergeResult?.mergeCommitSha || '').trim();
    payload.decidedBy = String(env.DECIDED_BY || env.APPROVED_BY || env.CANCELLED_BY || '').trim();
    payload.cancelReason = String(env.CANCEL_REASON || '').trim();
    payload.failedStage = String(env.FAILED_STAGE || '').trim();
    payload.localPreviewStatus = String(env.LOCAL_PREVIEW_STATUS || '').trim();
  }

  const handleFailure = (rawMessage) => {
    const safeMsg = redactSecrets(rawMessage, [token]);
    if (requireBridge) {
      throw new Error(safeMsg);
    }
    console.warn(`Warning: ${safeMsg}`);
    return { ok: false, event, warning: safeMsg };
  };

  let response;
  try {
    response = await fetchImpl(bridgeUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return handleFailure(`Telegram bridge notification failed (${event}): ${error?.message || String(error)}`);
  }

  const rawText = await response.text();
  const safeText = redactSecrets(rawText, [token]);
  let json = null;
  if (rawText) {
    try {
      json = JSON.parse(rawText);
    } catch {
      json = null;
    }
  }

  if (!response.ok || !json?.ok) {
    const detail = json?.message || json?.error || safeText.trim() || 'unknown error';
    return handleFailure(`Telegram bridge rejected '${event}' with HTTP ${response.status}: ${detail}`);
  }

  return {
    ok: true,
    event,
    queued: Boolean(json.queued),
    messageId: json.messageId ?? null,
    questionId: json.questionId ?? null,
  };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const command = argv[0];
  switch (command) {
    case 'resolve': {
      const resolved = await resolveTarget(env);
      const summary = resolved.mode === 'pr'
        ? `Resolved PR #${resolved.prNumber}: ${resolved.headBranch} -> ${resolved.baseBranch} @ ${resolved.headSha}`
        : resolved.mode === 'preview'
          ? `Resolved post-merge preview target: ${resolved.headBranch} @ ${resolved.headSha}`
          : `Resolved branch-only target: ${resolved.headBranch} @ ${resolved.headSha}`;
      console.log(summary);
      return resolved;
    }
    case 'pin-sha': {
      const pinned = pinShaCheckout(env);
      console.log(`Checked out detached HEAD at pinned SHA ${pinned.headSha} (${pinned.headBranch}) and initialized submodules.`);
      return pinned;
    }
    case 'resolve-mode': {
      const mode = resolvePipelineMode(env);
      console.log(mode.summary);
      return mode;
    }
    case 'wait-checks': {
      const report = await waitForChecks(env);
      console.log(report.summary);
      return report;
    }
    case 'local-preview': {
      const preview = await triggerLocalPreview(env);
      console.log(
        `Local preview (${preview.mode}) healthy @ ${preview.sha || 'origin/development'}: ` +
        `${preview.localWebUrl} (API: ${preview.localApiHealthUrl})`
      );
      if (preview.tunnelUrl) {
        console.log(`Cloudflare HTTPS Preview: ${preview.tunnelUrl}`);
      }
      return preview;
    }
    case 'merge': {
      const merged = await mergePullRequest(env);
      console.log(
        `Merged PR #${merged.prNumber} (${merged.headBranch} -> ${merged.baseBranch}) ` +
        `via ${merged.mergeMethod} @ ${merged.headSha} -> merge commit ${merged.mergeCommitSha}` +
        `${merged.branchDeleted ? ' (source branch deleted)' : ''}.`
      );
      return merged;
    }
    case 'report-cancelled': {
      const cancelled = await reportCancelled(env);
      console.log(cancelled.message);
      return cancelled;
    }
    case 'telegram-notify': {
      const notified = await notifyTelegramBridge(env);
      if (notified.skipped) {
        console.log(`Telegram notification skipped (${notified.event}): ${notified.reason || notified.warning}`);
      } else if (notified.ok) {
        console.log(`Telegram bridge notified (${notified.event}${notified.queued ? ', queued' : ''}).`);
      }
      return notified;
    }
    default:
      throw new Error(
        `Unknown subcommand '${command || ''}'. Expected one of: resolve, pin-sha, resolve-mode, wait-checks, local-preview, merge, report-cancelled, telegram-notify.`
      );
  }
}

const isDirectExecution = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectExecution) {
  main().catch((error) => {
    const safeMessage = redactSecrets(error?.message || String(error), [
      process.env.GITHUB_TOKEN,
      process.env.ORCA_WEBHOOK_URL,
      process.env.LOCAL_PREVIEW_HOOK_TOKEN,
      process.env.TELEGRAM_BRIDGE_HOOK_TOKEN,
    ]);
    console.error(safeMessage);
    process.exit(1);
  });
}
