#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationDir = path.join(root, 'packages/backend/migrations');
const detecting = process.argv.includes('--detect');
const target = String(process.env.TARGET || process.argv[2] || '').trim();
if (!detecting && !['preview', 'production'].includes(target)) throw new Error('TARGET must be preview or production.');

function safeSql(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error(`Unsafe migration file: ${file}`);
  const sql = fs.readFileSync(file, 'utf8');
  if (/\b(?:DROP\s+DATABASE|DROP\s+SCHEMA|TRUNCATE)\b/i.test(sql)) throw new Error(`Destructive SQL is not allowed: ${file}`);
  return sql;
}

const admin = path.join(migrationDir, '002_admin_console.sql');
const adminSql = safeSql(admin);
for (const schema of ['cka_preview', 'cka_production']) if (!adminSql.includes(schema)) throw new Error(`002_admin_console.sql missing ${schema}.`);
if (!detecting) {
  const baseline = path.join(migrationDir, `001_neon_${target}.sql`);
  const baselineSql = safeSql(baseline);
  if (!/CREATE\s+SCHEMA\s+IF\s+NOT\s+EXISTS/i.test(baselineSql)) throw new Error('Baseline must create its schema idempotently.');
}

function changedFiles() {
  const base = String(process.env.BASE_SHA || '').trim();
  const head = String(process.env.HEAD_SHA || 'HEAD').trim();
  if (base && /^[0-9a-f]{40}$/i.test(base) && /^[0-9a-f]{40}$/i.test(head)) {
    return execFileSync('git', ['diff', '--name-only', `${base}...${head}`], { cwd: root, encoding: 'utf8' }).trim().split(/\r?\n/).filter(Boolean);
  }
  return execFileSync('git', ['diff', '--name-only', 'HEAD^', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim().split(/\r?\n/).filter(Boolean);
}

if (detecting) {
  const required = changedFiles().some((file) => file.startsWith('packages/backend/migrations/') && file.endsWith('.sql'));
  fs.mkdirSync(path.join(root, '.ci'), { recursive: true });
  fs.writeFileSync(path.join(root, '.ci/neon-migration.env'), `NEON_MIGRATION_REQUIRED=${required ? 'true' : 'false'}\n`);
  process.stdout.write(`NEON_MIGRATION_REQUIRED=${required ? 'true' : 'false'}\n`);
} else {
  process.stdout.write(`Validated Neon ${target} baseline and idempotent admin migration.\n`);
}
