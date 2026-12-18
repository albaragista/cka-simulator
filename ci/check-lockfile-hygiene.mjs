#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ALLOWED_REGISTRY_PREFIX = 'https://registry.npmjs.org/';
export const DEPENDENCY_SECTIONS = Object.freeze([
  'dependencies',
  'devDependencies',
  'optionalDependencies',
]);

// Audited, minimal allowlist of npm packages permitted to set hasInstallScript: true.
// Any new package requiring lifecycle install scripts must be explicitly reviewed and added here.
export const ALLOWED_INSTALL_SCRIPT_PACKAGES = Object.freeze([
  'cpu-features', // optional native addon via dockerode -> docker-modem -> ssh2
  'fsevents', // optional macOS filesystem watcher via vite
  'node-pty', // native PTY addon required for interactive CKA terminal
  'protobufjs', // postinstall step via dockerode / @grpc/proto-loader
  'ssh2', // optional native crypto addon via dockerode -> docker-modem
]);

const SHA512_TOKEN_REGEX = /^sha512-[A-Za-z0-9+/]{86}==$/;
const DISALLOWED_ENCODED_PATH_REGEX = /%2e|%2f|%5c/i;
const CONTROL_OR_WHITESPACE_REGEX = /[\u0000-\u001f\u007f\s]/;
const STRONG_COPYLEFT_ID_REGEX = /^(?:A?GPL)(?:-\d+(?:\.\d+)*)?(?:-(?:only|or-later))?\+?$/i;
const PERMISSIVE_ID_REGEX = /^(?:MIT(?:-0)?|Apache-2\.0|ISC|0BSD|BSD-[23]-Clause(?:-Clear|-Patent)?|Unlicense|CC0-1\.0|BlueOak-1\.0\.0|Zlib|WTFPL)$/i;
const PACKAGE_NAME_REGEX = /^(?:@[a-z0-9._-]+\/[a-z0-9._-]+|[a-z0-9._-]+)$/i;

function readJson(filePath, label) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(`Unable to read ${label} at ${filePath}: ${error.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON in ${label} at ${filePath}: ${error.message}`);
  }
}

export function extractPackageName(lockfileKey) {
  if (typeof lockfileKey !== 'string') return null;
  const marker = 'node_modules/';
  const idx = lockfileKey.lastIndexOf(marker);
  if (idx === -1) return null;
  if (idx > 0 && lockfileKey[idx - 1] !== '/') return null;
  const candidate = lockfileKey.slice(idx + marker.length);
  if (!PACKAGE_NAME_REGEX.test(candidate)) return null;
  return candidate;
}

export function validateResolvedUrl(resolved) {
  if (typeof resolved !== 'string' || resolved.length === 0) {
    return { ok: false, reason: 'missing or non-string "resolved" URL' };
  }
  if (!resolved.startsWith(ALLOWED_REGISTRY_PREFIX)) {
    return {
      ok: false,
      reason: `resolved URL "${resolved}" does not start with "${ALLOWED_REGISTRY_PREFIX}"`,
    };
  }

  // Inspect raw, un-normalized path suffix BEFORE new URL() collapses dot-segments.
  const rawSuffix = resolved.slice(ALLOWED_REGISTRY_PREFIX.length);
  if (rawSuffix.length === 0) {
    return { ok: false, reason: `resolved URL "${resolved}" is missing a tarball path` };
  }
  if (rawSuffix.includes('?') || rawSuffix.includes('#')) {
    return { ok: false, reason: `resolved URL "${resolved}" must not contain query strings or fragments` };
  }
  if (rawSuffix.includes('\\') || CONTROL_OR_WHITESPACE_REGEX.test(rawSuffix)) {
    return { ok: false, reason: `resolved URL "${resolved}" contains disallowed characters` };
  }
  if (DISALLOWED_ENCODED_PATH_REGEX.test(rawSuffix)) {
    return {
      ok: false,
      reason: `resolved URL "${resolved}" contains disallowed percent-encoded path characters`,
    };
  }
  const rawSegments = rawSuffix.split('/');
  if (rawSegments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return {
      ok: false,
      reason: `resolved URL "${resolved}" contains empty or dot path segments`,
    };
  }

  let parsed;
  try {
    parsed = new URL(resolved);
  } catch {
    return { ok: false, reason: `resolved URL "${resolved}" is not a valid URL` };
  }
  if (
    parsed.origin !== 'https://registry.npmjs.org' ||
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'registry.npmjs.org'
  ) {
    return { ok: false, reason: `resolved URL "${resolved}" must use https://registry.npmjs.org` };
  }
  if (parsed.username || parsed.password || parsed.port) {
    return { ok: false, reason: `resolved URL "${resolved}" must not include credentials or a custom port` };
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    return { ok: false, reason: `resolved URL "${resolved}" must not include query strings or fragments` };
  }
  const pathSegments = parsed.pathname.split('/');
  if (pathSegments.includes('..') || pathSegments.includes('.') || !parsed.pathname.endsWith('.tgz')) {
    return { ok: false, reason: `resolved URL "${resolved}" must point to a registry .tgz tarball without traversal` };
  }
  return { ok: true, reason: null };
}

export function validateIntegrity(integrity) {
  if (typeof integrity !== 'string' || integrity.trim().length === 0) {
    return { ok: false, reason: 'missing or empty "integrity" SRI hash' };
  }
  const tokens = integrity.trim().split(/\s+/);
  for (const token of tokens) {
    if (!SHA512_TOKEN_REGEX.test(token)) {
      return {
        ok: false,
        reason: `integrity "${integrity}" contains invalid or non-sha512 token "${token}"`,
      };
    }
  }
  return { ok: true, reason: null };
}

function tokenizeSpdx(expr) {
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ type: ch, value: ch });
      i += 1;
      continue;
    }
    let start = i;
    while (i < expr.length && !/[\s()]/.test(expr[i])) {
      i += 1;
    }
    const word = expr.slice(start, i);
    const upper = word.toUpperCase();
    if (upper === 'AND' || upper === 'OR' || upper === 'WITH') {
      tokens.push({ type: upper, value: word });
    } else {
      tokens.push({ type: 'ID', value: word });
    }
  }
  return tokens;
}

function evaluateSpdxExpressionString(rawExpr) {
  const expr = rawExpr.trim();
  if (!expr) {
    return { allowed: true, isPermissive: false, hasStrongCopyleft: false, reason: null };
  }

  const tokens = tokenizeSpdx(expr);
  let pos = 0;

  function peek() {
    return tokens[pos] || null;
  }

  function consume() {
    const tok = tokens[pos] || null;
    pos += 1;
    return tok;
  }

  function parseOr() {
    let left = parseAnd();
    while (peek()?.type === 'OR') {
      consume();
      const right = parseAnd();
      const hasStrongCopyleft = left.hasStrongCopyleft || right.hasStrongCopyleft;
      const leftPermissive = left.allowed && left.isPermissive;
      const rightPermissive = right.allowed && right.isPermissive;
      const allowed = hasStrongCopyleft
        ? leftPermissive || rightPermissive
        : left.allowed || right.allowed;
      left = {
        allowed,
        isPermissive: leftPermissive || rightPermissive,
        hasStrongCopyleft,
      };
    }
    return left;
  }

  function parseAnd() {
    let left = parsePrimary();
    while (peek()?.type === 'AND') {
      consume();
      const right = parsePrimary();
      left = {
        allowed: left.allowed && right.allowed,
        isPermissive: left.isPermissive && right.isPermissive,
        hasStrongCopyleft: left.hasStrongCopyleft || right.hasStrongCopyleft,
      };
    }
    return left;
  }

  function parsePrimary() {
    const tok = peek();
    if (!tok) {
      throw new Error('unexpected end of SPDX expression');
    }
    if (tok.type === '(') {
      consume();
      const inner = parseOr();
      if (peek()?.type !== ')') {
        throw new Error('unmatched "(" in SPDX expression');
      }
      consume();
      return inner;
    }
    if (tok.type !== 'ID') {
      throw new Error(`unexpected token "${tok.value}" in SPDX expression`);
    }
    const idTok = consume();
    if (peek()?.type === 'WITH') {
      consume();
      const exc = peek();
      if (!exc || exc.type !== 'ID') {
        throw new Error('expected license exception identifier after WITH');
      }
      consume();
    }
    const id = idTok.value;
    const hasStrongCopyleft = STRONG_COPYLEFT_ID_REGEX.test(id);
    const isPermissive = !hasStrongCopyleft && PERMISSIVE_ID_REGEX.test(id);
    return {
      allowed: !hasStrongCopyleft,
      isPermissive,
      hasStrongCopyleft,
    };
  }

  try {
    const result = parseOr();
    if (pos !== tokens.length) {
      throw new Error(`unexpected trailing token "${tokens[pos].value}"`);
    }
    return {
      ...result,
      reason: result.allowed
        ? null
        : `strong copyleft license "${expr}" is not permitted on non-dev runtime dependencies`,
    };
  } catch (error) {
    // Fail closed if an unparseable expression references GPL/AGPL tokens.
    const rawTokens = expr.split(/[\s(),/]+/).filter(Boolean);
    const hasStrongCopyleft = rawTokens.some((token) => STRONG_COPYLEFT_ID_REGEX.test(token));
    if (hasStrongCopyleft) {
      return {
        allowed: false,
        isPermissive: false,
        hasStrongCopyleft: true,
        reason: `unparseable strong copyleft license "${expr}" (${error.message})`,
      };
    }
    return { allowed: true, isPermissive: false, hasStrongCopyleft: false, reason: null };
  }
}

export function evaluateLicensePolicy(licenseField) {
  if (licenseField == null || licenseField === '') {
    return { allowed: true, reason: null };
  }
  if (typeof licenseField === 'string') {
    const res = evaluateSpdxExpressionString(licenseField);
    return { allowed: res.allowed, reason: res.reason };
  }
  if (Array.isArray(licenseField)) {
    for (const item of licenseField) {
      const res = evaluateLicensePolicy(item);
      if (!res.allowed) {
        return res;
      }
    }
    return { allowed: true, reason: null };
  }
  if (typeof licenseField === 'object' && typeof licenseField.type === 'string') {
    return evaluateLicensePolicy(licenseField.type);
  }
  return { allowed: true, reason: null };
}

function findEnclosingPackageKey(lockfileKey) {
  const marker = '/node_modules/';
  const idx = lockfileKey.lastIndexOf(marker);
  if (idx <= 0) return null;
  return lockfileKey.slice(0, idx);
}

function validateBundledAncestry(key, packages, workspaceKeys) {
  let childKey = key;
  let parentKey = findEnclosingPackageKey(childKey);
  const visited = new Set([key]);

  while (parentKey) {
    if (visited.has(parentKey)) {
      return { ok: false, reason: 'cyclic bundled ancestry' };
    }
    visited.add(parentKey);

    if (workspaceKeys.has(parentKey)) {
      return { ok: false, reason: `bundled package "${key}" cannot be rooted directly in workspace "${parentKey}"` };
    }
    const parentEntry = packages[parentKey];
    if (!parentEntry || typeof parentEntry !== 'object' || parentEntry.link === true) {
      return { ok: false, reason: `bundled package "${key}" is missing enclosing package "${parentKey}"` };
    }

    if (parentEntry.inBundle === true) {
      childKey = parentKey;
      parentKey = findEnclosingPackageKey(childKey);
      continue;
    }

    const parentResolvedCheck = validateResolvedUrl(parentEntry.resolved);
    const parentIntegrityCheck = validateIntegrity(parentEntry.integrity);
    if (!parentResolvedCheck.ok || !parentIntegrityCheck.ok) {
      return {
        ok: false,
        reason: `bundled package "${key}" has unverified enclosing package "${parentKey}"`,
      };
    }

    const bundleDecl = parentEntry.bundleDependencies ?? parentEntry.bundledDependencies;
    const directBundledName = extractPackageName(childKey);
    const explicitlyBundled =
      bundleDecl === true ||
      (Array.isArray(bundleDecl) && directBundledName !== null && bundleDecl.includes(directBundledName));

    if (!explicitlyBundled) {
      return {
        ok: false,
        reason: `bundled package "${key}" is not declared in bundleDependencies of "${parentKey}"`,
      };
    }

    return { ok: true, reason: null };
  }

  return {
    ok: false,
    reason: `package "${key}" sets inBundle: true without a verified enclosing parent package`,
  };
}

export function discoverWorkspaceDescriptors(rootDir, rootPkg) {
  const descriptors = [{ key: '', manifestPath: path.join(rootDir, 'package.json'), manifest: rootPkg }];
  const rawWorkspaces = Array.isArray(rootPkg.workspaces)
    ? rootPkg.workspaces
    : Array.isArray(rootPkg.workspaces?.packages)
      ? rootPkg.workspaces.packages
      : [];

  const seenKeys = new Set(['']);
  const discoveredRelPaths = [];

  for (const pattern of rawWorkspaces) {
    if (typeof pattern !== 'string' || pattern.trim().length === 0) continue;
    const normalized = pattern.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normalized.endsWith('/*')) {
      const parentRel = normalized.slice(0, -2);
      const parentAbs = path.join(rootDir, parentRel);
      if (!fs.existsSync(parentAbs) || !fs.statSync(parentAbs).isDirectory()) continue;
      const entries = fs.readdirSync(parentAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const dirent of entries) {
        if (!dirent.isDirectory()) continue;
        const wsRel = `${parentRel}/${dirent.name}`;
        const manifestPath = path.join(rootDir, wsRel, 'package.json');
        if (fs.existsSync(manifestPath)) {
          discoveredRelPaths.push(wsRel);
        }
      }
    } else {
      const manifestPath = path.join(rootDir, normalized, 'package.json');
      if (fs.existsSync(manifestPath)) {
        discoveredRelPaths.push(normalized);
      }
    }
  }

  discoveredRelPaths.sort((a, b) => a.localeCompare(b));
  for (const wsRel of discoveredRelPaths) {
    if (seenKeys.has(wsRel)) continue;
    seenKeys.add(wsRel);
    const manifestPath = path.join(rootDir, wsRel, 'package.json');
    descriptors.push({
      key: wsRel,
      manifestPath,
      manifest: readJson(manifestPath, `${wsRel}/package.json`),
    });
  }

  return descriptors;
}

function hasConcreteResolvedDependency(packages, wsKey, depName) {
  const candidates = [];
  if (typeof wsKey === 'string' && wsKey.length > 0) {
    const parts = wsKey.split('/').filter(Boolean);
    for (let i = parts.length; i >= 1; i -= 1) {
      candidates.push(`${parts.slice(0, i).join('/')}/node_modules/${depName}`);
    }
  }
  candidates.push(`node_modules/${depName}`);

  for (const candidateKey of candidates) {
    if (!Object.prototype.hasOwnProperty.call(packages, candidateKey)) continue;
    const entry = packages[candidateKey];
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      return true;
    }
  }
  return false;
}

export function checkLockfileHygiene({
  rootManifest,
  workspaceManifests = [],
  lockfile,
  allowedInstallScriptPackages = ALLOWED_INSTALL_SCRIPT_PACKAGES,
}) {
  const errors = [];
  const allowInstallSet = new Set(allowedInstallScriptPackages);

  if (!lockfile || typeof lockfile !== 'object' || Array.isArray(lockfile)) {
    return {
      ok: false,
      errors: ['package-lock.json must be a JSON object.'],
      stats: { checkedPackages: 0, installScriptPackages: [], checkedWorkspaces: 0 },
    };
  }

  if (!Number.isInteger(lockfile.lockfileVersion) || lockfile.lockfileVersion < 3) {
    errors.push(
      `Unsupported lockfileVersion "${String(lockfile.lockfileVersion)}": expected integer >= 3.`
    );
  }

  if (!lockfile.packages || typeof lockfile.packages !== 'object' || Array.isArray(lockfile.packages)) {
    errors.push('package-lock.json is missing a valid top-level "packages" object.');
    return {
      ok: false,
      errors,
      stats: { checkedPackages: 0, installScriptPackages: [], checkedWorkspaces: 0 },
    };
  }

  const packages = lockfile.packages;
  const allDescriptors = [
    { key: '', manifest: rootManifest },
    ...workspaceManifests,
  ];
  const workspaceKeys = new Set(allDescriptors.map((d) => d.key));
  const childWorkspacesByKey = new Map();
  for (const { key, manifest } of workspaceManifests) {
    if (typeof key === 'string' && key.length > 0) {
      childWorkspacesByKey.set(key, manifest);
    }
  }

  // 1. Lockfile Schema & Workspace Sync
  for (const { key, manifest } of allDescriptors) {
    const label = key === '' ? 'root package.json' : `${key}/package.json`;
    const lockDescriptor = packages[key];
    if (!lockDescriptor || typeof lockDescriptor !== 'object') {
      errors.push(`Workspace sync failed: lockfile.packages["${key}"] is missing for ${label}.`);
      continue;
    }

    for (const section of DEPENDENCY_SECTIONS) {
      const manifestDeps = manifest?.[section] && typeof manifest[section] === 'object' ? manifest[section] : {};
      const lockDeps = lockDescriptor?.[section] && typeof lockDescriptor[section] === 'object' ? lockDescriptor[section] : {};

      for (const [depName, expectedSpec] of Object.entries(manifestDeps)) {
        if (!(depName in lockDeps)) {
          errors.push(
            `Workspace sync drift in ${label} (${section}): "${depName}": "${expectedSpec}" is missing from lockfile.packages["${key}"].${section}.`
          );
        } else if (lockDeps[depName] !== expectedSpec) {
          errors.push(
            `Workspace sync drift in ${label} (${section}): "${depName}" has spec "${expectedSpec}" in package.json but "${lockDeps[depName]}" in package-lock.json.`
          );
        }

        if (!hasConcreteResolvedDependency(packages, key, depName)) {
          errors.push(
            `Workspace sync drift in ${label} (${section}): declared dependency "${depName}" has no concrete resolved package entry in lockfile.packages.`
          );
        }
      }

      for (const [depName, lockSpec] of Object.entries(lockDeps)) {
        if (!(depName in manifestDeps)) {
          errors.push(
            `Workspace sync drift in ${label} (${section}): stale "${depName}": "${lockSpec}" in package-lock.json is no longer declared in package.json.`
          );
        }
      }
    }
  }

  let checkedPackages = 0;
  const installScriptPackages = [];

  for (const [key, entry] of Object.entries(packages)) {
    if (workspaceKeys.has(key)) {
      continue;
    }
    if (!entry || typeof entry !== 'object') {
      errors.push(`Invalid lockfile entry at "${key}": expected an object.`);
      continue;
    }

    // Workspace symlinks (e.g. node_modules/@cka/web -> apps/web)
    if (entry.link === true) {
      if (entry.hasInstallScript) {
        errors.push(
          `Disallowed install script on symlink package "${key}": link: true entries must not set hasInstallScript.`
        );
      }
      if (
        typeof entry.resolved !== 'string' ||
        entry.resolved.length === 0 ||
        !childWorkspacesByKey.has(entry.resolved)
      ) {
        errors.push(
          `Disallowed symlink package "${key}": resolved target "${String(entry.resolved)}" is not a declared non-root child workspace.`
        );
      } else {
        const targetManifest = childWorkspacesByKey.get(entry.resolved);
        const expectedKey =
          typeof targetManifest?.name === 'string' && targetManifest.name.length > 0
            ? `node_modules/${targetManifest.name}`
            : null;
        if (!expectedKey || key !== expectedKey) {
          errors.push(
            `Disallowed symlink package "${key}": expected key "${String(expectedKey)}" matching child workspace "${entry.resolved}".`
          );
        }
      }
      continue;
    }

    const pkgName = extractPackageName(key);
    if (!pkgName) {
      errors.push(`Unexpected non-workspace lockfile entry key "${key}" (missing valid node_modules/<pkg> segment).`);
      continue;
    }

    checkedPackages += 1;

    // 2. Registry Provenance & Subresource Integrity (CWE-829)
    if (entry.inBundle === true) {
      const bundleCheck = validateBundledAncestry(key, packages, workspaceKeys);
      if (!bundleCheck.ok) {
        errors.push(`Provenance check failed for "${key}": ${bundleCheck.reason}.`);
      }
      if (entry.resolved !== undefined) {
        const resCheck = validateResolvedUrl(entry.resolved);
        if (!resCheck.ok) {
          errors.push(`Provenance check failed for "${key}": ${resCheck.reason}.`);
        }
      }
      if (entry.integrity !== undefined) {
        const intCheck = validateIntegrity(entry.integrity);
        if (!intCheck.ok) {
          errors.push(`Integrity check failed for "${key}": ${intCheck.reason}.`);
        }
      }
    } else {
      const resCheck = validateResolvedUrl(entry.resolved);
      if (!resCheck.ok) {
        errors.push(`Provenance check failed for "${key}": ${resCheck.reason}.`);
      }
      const intCheck = validateIntegrity(entry.integrity);
      if (!intCheck.ok) {
        errors.push(`Integrity check failed for "${key}": ${intCheck.reason}.`);
      }
    }

    // 3. Install-Script Allowlist
    if (entry.hasInstallScript === true) {
      installScriptPackages.push({ key, name: pkgName });
      if (!allowInstallSet.has(pkgName)) {
        errors.push(
          `Unauthorized install script detected on "${key}" (package "${pkgName}"). ` +
          `Only allowlisted packages [${[...allowInstallSet].join(', ')}] may set hasInstallScript: true.`
        );
      }
    }

    // 4. Runtime Copyleft License Gate (non-dev runtime dependencies only)
    const isDevOnly = entry.dev === true || entry.devOptional === true;
    if (!isDevOnly) {
      const licenseCheck = evaluateLicensePolicy(entry.license);
      if (!licenseCheck.allowed) {
        errors.push(`Runtime license gate failed for "${key}" (${pkgName}): ${licenseCheck.reason}.`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    stats: {
      checkedWorkspaces: allDescriptors.length,
      checkedPackages,
      installScriptPackages,
    },
  };
}

export function checkLockfileHygieneFromDisk(rootDir, options = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const rootManifest = readJson(path.join(resolvedRoot, 'package.json'), 'package.json');
  const lockfile = readJson(path.join(resolvedRoot, 'package-lock.json'), 'package-lock.json');
  const descriptors = discoverWorkspaceDescriptors(resolvedRoot, rootManifest);
  const workspaceManifests = descriptors
    .filter((d) => d.key !== '')
    .map(({ key, manifest }) => ({ key, manifest }));

  return checkLockfileHygiene({
    rootManifest,
    workspaceManifests,
    lockfile,
    allowedInstallScriptPackages: options.allowedInstallScriptPackages ?? ALLOWED_INSTALL_SCRIPT_PACKAGES,
  });
}

function parseCliArgs(argv) {
  const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  let rootDir = defaultRoot;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root' && argv[i + 1]) {
      rootDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      return { help: true, rootDir };
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return { help: false, rootDir };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  try {
    const { help, rootDir } = parseCliArgs(process.argv.slice(2));
    if (help) {
      console.log('Usage: node ./ci/check-lockfile-hygiene.mjs [--root <dir>]');
      process.exit(0);
    }
    const result = checkLockfileHygieneFromDisk(rootDir);
    if (!result.ok) {
      console.error(`Lockfile hygiene check FAILED (${result.errors.length} issue(s)):`);
      for (const err of result.errors) {
        console.error(`  - ${err}`);
      }
      process.exit(1);
    }
    const scriptNames = [...new Set(result.stats.installScriptPackages.map((p) => p.name))].sort();
    console.log(
      `Lockfile hygiene check PASSED: ${result.stats.checkedWorkspaces} manifests synced, ` +
      `${result.stats.checkedPackages} packages verified (registry provenance, sha512 SRI, runtime license gate), ` +
      `${result.stats.installScriptPackages.length} allowlisted install-script package(s) [${scriptNames.join(', ')}].`
    );
  } catch (error) {
    console.error(`Lockfile hygiene check ERROR: ${error.message}`);
    process.exit(1);
  }
}
