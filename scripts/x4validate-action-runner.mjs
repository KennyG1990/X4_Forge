#!/usr/bin/env node
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Cross-platform composite Action runner for `.github/actions/x4-validate` (#155).
 * Reads inputs exclusively from `INPUT_*` / `GITHUB_WORKSPACE` environment variables
 * and invokes `dist/x4validate.cjs` directly with `shell: false`.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function envValue(name) {
  return String(process.env[name] ?? '').trim();
}

export function buildActionValidatorArgs(env = process.env) {
  const get = name => String(env[name] ?? '').trim();
  const baseRoot = get('GITHUB_WORKSPACE') || process.cwd();
  const modPath = get('INPUT_MOD_PATH') || '.';
  const targetDir = path.resolve(baseRoot, modPath);
  const format = get('INPUT_FORMAT') || 'github';
  const failOn = get('INPUT_FAIL_ON') || 'error';
  const unpacked = get('INPUT_UNPACKED');
  const additiveOnly = get('INPUT_ADDITIVE_ONLY').toLowerCase() === 'true';
  const readOnly = get('INPUT_READ_ONLY').toLowerCase() !== 'false';
  const runGates = get('INPUT_RUN_GATES').toLowerCase() === 'true';
  const gatesParallel = get('INPUT_GATES_PARALLEL');
  const receiptOut = get('INPUT_RECEIPT_OUT');
  const filesRaw = String(env.INPUT_FILES ?? '');

  const args = [targetDir, '--format', format, '--fail-on', failOn];
  if (readOnly) args.push('--read-only');
  if (unpacked) args.push('--unpacked', unpacked);
  if (additiveOnly) args.push('--additive-only');
  if (runGates) args.push('--run-gates');
  if (gatesParallel) args.push('--gates-parallel', gatesParallel);
  if (receiptOut) args.push('--receipt-out', receiptOut);

  for (const rawLine of filesRaw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line) args.push('--file', line);
  }
  return args;
}

export function runActionValidator(env = process.env) {
  const cliPath = path.resolve(REPO_ROOT, 'dist', 'x4validate.cjs');
  if (!fs.existsSync(cliPath)) {
    console.error(`Validator bundle missing at ${cliPath}; run npm run build:cli first.`);
    return 2;
  }
  const args = buildActionValidatorArgs(env);
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: REPO_ROOT,
    env,
    stdio: 'inherit',
    shell: false,
    windowsHide: true,
  });
  if (result.error) {
    console.error(result.error.message);
    return 2;
  }
  return typeof result.status === 'number' ? result.status : 1;
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isEntrypoint) {
  process.exitCode = runActionValidator(process.env);
}
