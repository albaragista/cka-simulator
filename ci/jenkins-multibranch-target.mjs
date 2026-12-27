#!/usr/bin/env node

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ALLOWED_TARGETS = new Set(['development', 'main']);
const PR_NUMBER = /^[1-9][0-9]*$/;
const BRANCH_NAME = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._/-]{1,120}$/;

function required(name, value) {
  const normalized = String(value ?? '').trim();
  if (!normalized) throw new Error(`${name} is required for a Multibranch PR build.`);
  return normalized;
}

export function resolveMultibranchTarget(env = process.env) {
  const changeId = required('CHANGE_ID', env.CHANGE_ID);
  if (!PR_NUMBER.test(changeId)) {
    throw new Error(`Invalid CHANGE_ID '${changeId}': expected a positive integer.`);
  }

  const target = required('CHANGE_TARGET', env.CHANGE_TARGET);
  if (!ALLOWED_TARGETS.has(target)) {
    throw new Error(`Unsupported CHANGE_TARGET '${target}': allowed targets are development or main.`);
  }

  const head = required('CHANGE_BRANCH', env.CHANGE_BRANCH);
  if (!BRANCH_NAME.test(head) || head.startsWith('/') || head.endsWith('/') || head.endsWith('.lock')) {
    throw new Error(`Invalid CHANGE_BRANCH '${head}'.`);
  }

  return { prNumber: Number(changeId), headBranch: head, targetBranch: target };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const target = resolveMultibranchTarget();
    for (const [key, value] of Object.entries({
      JENKINS_PR_NUMBER: target.prNumber,
      JENKINS_PR_HEAD_BRANCH: target.headBranch,
      JENKINS_PR_TARGET_BRANCH: target.targetBranch,
    })) {
      console.log(`${key}=${value}`);
    }
  } catch (error) {
    console.error(`Jenkins Multibranch target validation failed: ${error.message}`);
    process.exitCode = 1;
  }
}
