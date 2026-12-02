#!/usr/bin/env tsx
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Proves standalone CI validator bundle & `.github/actions/x4-validate` action runner (#155):
 *   1. Cross-platform action runner handles `GITHUB_WORKSPACE`, relative/absolute `INPUT_MOD_PATH`,
 *      CRLF `INPUT_FILES`, `INPUT_READ_ONLY=true`, `INPUT_RUN_GATES=true`, and `INPUT_RECEIPT_OUT`,
 *      passing clean named files even when an unrequested broken sibling file exists on disk.
 *   2. SARIF 2.1.0 output format (`INPUT_FORMAT=sarif`) emits valid machine-readable SARIF JSON.
 *   3. Planted malformed XML/MD defect with `INPUT_FORMAT=github` exits `1` and prints `::error file=...`.
 *   4. `.github/actions/x4-validate/action.yml` contains zero `${{ inputs.* }}` interpolations inside
 *      any shell `run:` block.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function writeFile(root: string, rel: string, content: string): void {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = path.relative(root, abs).replace(/\\/g, '/');
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) out[rel] = createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
    }
  };
  walk(root);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

const repoRoot = process.cwd();
const runnerScript = path.resolve(repoRoot, 'scripts', 'x4validate-action-runner.mjs');
const cliBundle = path.resolve(repoRoot, 'dist', 'x4validate.cjs');
if (!fs.existsSync(cliBundle)) {
  const build = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build:cli'], {
    cwd: repoRoot,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    windowsHide: true,
  });
  assert.equal(build.status, 0, `npm run build:cli failed: ${build.stderr}`);
}

function runRunner(envOverrides: Record<string, string>, tempDir: string) {
  const env = {
    ...process.env,
    TEMP: tempDir,
    TMP: tempDir,
    TMPDIR: tempDir,
    X4_REFERENCE_ROOT: '',
    X4_XSD_PATH: '',
    X4_FORGE_E2E_MODE: '',
    ...envOverrides,
  };
  return spawnSync(process.execPath, [runnerScript], {
    cwd: tempDir,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
}

const tempParent = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'x4forge-ci-checker-')));
try {
  // 1a. Named-file CI check (CRLF INPUT_FILES, broken unrequested sibling ignored) + read-only + receipt-out
  // 1b. Whole-directory CI check + isolated project gates (--run-gates + --gates-parallel)
  {
    const modDir = path.join(tempParent, 'case1-mod');
    const outDir = path.join(tempParent, 'case1-out');
    const runnerTemp = path.join(tempParent, 'case1-tmp');
    fs.mkdirSync(outDir, { recursive: true });
    fs.mkdirSync(runnerTemp, { recursive: true });

    writeFile(modDir, 'content.xml', '<?xml version="1.0" encoding="utf-8"?><content id="ci_action_probe" name="CI Action Probe" version="100" date="2026-12-01" save="0" enabled="1" />\n');
    writeFile(modDir, 'md/ci_probe.xml', '<?xml version="1.0" encoding="utf-8"?><mdscript name="CiActionProbe"><cues><cue name="Root" namespace="this"><conditions><event_game_started /></conditions><actions><debug_text text="\'ok\'" chance="0" /></actions></cue></cues></mdscript>\n');
    writeFile(modDir, 'aiscripts/ignored.xml', '<aiscript name="broken.ignored"><unclosed');
    writeFile(modDir, 'forge.checks.json', JSON.stringify({
      version: 1,
      checks: [{
        id: 'ci-smoke-gate',
        script: 'tools/ci_gate.py',
        args: [],
        dependencies: [],
        covers: ['md/ci_probe.xml'],
        timeoutSeconds: 30,
      }],
    }, null, 2) + '\n');
    writeFile(modDir, 'tools/ci_gate.py', 'print("ci gate ok")\n');

    const beforeNamed = snapshotTree(modDir);
    const resNamed = runRunner({
      GITHUB_WORKSPACE: tempParent,
      INPUT_MOD_PATH: 'case1-mod',
      INPUT_FILES: 'content.xml\r\nmd/ci_probe.xml\r\n',
      INPUT_FORMAT: 'github',
      INPUT_FAIL_ON: 'error',
      INPUT_READ_ONLY: 'true',
    }, runnerTemp);

    assert.equal(resNamed.status, 0, `case1a failed (exit ${resNamed.status}): stdout=${resNamed.stdout} stderr=${resNamed.stderr}`);
    assert.deepEqual(snapshotTree(modDir), beforeNamed, 'Read-only named-file CI check mutated source directory');
    assert.ok(!resNamed.stdout.includes('aiscripts/ignored.xml'), 'Named-file run should not validate unrequested broken sibling');

    // Whole-mod + --run-gates after removing broken sibling file
    fs.unlinkSync(path.join(modDir, 'aiscripts/ignored.xml'));
    const beforeGates = snapshotTree(modDir);
    const gatesReceiptPath = path.join(outDir, 'gates-receipt.json');
    const resGates = runRunner({
      GITHUB_WORKSPACE: tempParent,
      INPUT_MOD_PATH: 'case1-mod',
      INPUT_FILES: '',
      INPUT_FORMAT: 'github',
      INPUT_FAIL_ON: 'error',
      INPUT_READ_ONLY: 'true',
      INPUT_RUN_GATES: 'true',
      INPUT_GATES_PARALLEL: '1',
      INPUT_RECEIPT_OUT: gatesReceiptPath,
    }, runnerTemp);

    assert.equal(resGates.status, 0, `case1b failed (exit ${resGates.status}): stdout=${resGates.stdout} stderr=${resGates.stderr}`);
    assert.deepEqual(snapshotTree(modDir), beforeGates, 'Read-only --run-gates CI check mutated source directory');
    assert.equal(fs.existsSync(gatesReceiptPath), true, 'Missing CI gates receipt file');
    const gatesReceipt = JSON.parse(fs.readFileSync(gatesReceiptPath, 'utf8')) as {
      passed: boolean;
      validationOk: boolean;
      validationReceipt: { schemaVersion: string; verdictHash?: string; sourceHash?: string };
      projectGates: { status: string; passedCount: number; isolatedTempDirUsed: boolean };
    };
    assert.equal(gatesReceipt.passed, true);
    assert.equal(gatesReceipt.validationOk, true);
    assert.ok(gatesReceipt.validationReceipt?.schemaVersion);
    assert.equal(gatesReceipt.projectGates.status, 'passed');
    assert.equal(gatesReceipt.projectGates.isolatedTempDirUsed, true);
    assert.equal(gatesReceipt.projectGates.passedCount, 1);
  }

  // 2. SARIF output mode
  {
    const modDir = path.join(tempParent, 'case2-sarif');
    const runnerTemp = path.join(tempParent, 'case2-tmp');
    fs.mkdirSync(runnerTemp, { recursive: true });
    writeFile(modDir, 'content.xml', '<?xml version="1.0" encoding="utf-8"?><content id="sarif_probe" name="SARIF Probe" version="100" date="2026-12-01" save="0" enabled="1" />\n');
    writeFile(modDir, 'md/clean.xml', '<?xml version="1.0" encoding="utf-8"?><mdscript name="CleanSarif"><cues /></mdscript>\n');

    const res = runRunner({
      GITHUB_WORKSPACE: modDir,
      INPUT_MOD_PATH: '.',
      INPUT_FORMAT: 'sarif',
      INPUT_FAIL_ON: 'error',
      INPUT_READ_ONLY: 'true',
    }, runnerTemp);
    assert.equal(res.status, 0, `case2 sarif failed: ${res.stderr}`);
    const sarif = JSON.parse(res.stdout) as { version: string; runs: Array<{ tool: { driver: { name: string } } }> };
    assert.equal(sarif.version, '2.1.0');
    assert.ok(sarif.runs?.[0]?.tool?.driver?.name);
  }

  // 3. Planted XML error emits ::error annotation and exits 1
  {
    const modDir = path.join(tempParent, 'case3-fail');
    const runnerTemp = path.join(tempParent, 'case3-tmp');
    fs.mkdirSync(runnerTemp, { recursive: true });
    writeFile(modDir, 'content.xml', '<?xml version="1.0" encoding="utf-8"?><content id="fail_probe" name="Fail Probe" version="100" date="2026-12-01" save="0" enabled="1" />\n');
    writeFile(modDir, 'md/broken.xml', '<?xml version="1.0" encoding="utf-8"?>\n<mdscript name="Broken">\n  <cues>\n</mdscript>\n');

    const res = runRunner({
      GITHUB_WORKSPACE: modDir,
      INPUT_MOD_PATH: '.',
      INPUT_FILES: 'md/broken.xml',
      INPUT_FORMAT: 'github',
      INPUT_FAIL_ON: 'error',
      INPUT_READ_ONLY: 'true',
    }, runnerTemp);
    assert.equal(res.status, 1, `expected exit 1 on malformed XML, got ${res.status}`);
    assert.match(res.stdout, /::error [^:]*file=md\/broken\.xml::/);
  }

  // 4. Security check: action.yml never interpolates ${{ inputs.* }} directly in shell run blocks
  {
    const actionYaml = fs.readFileSync(path.resolve(repoRoot, '.github', 'actions', 'x4-validate', 'action.yml'), 'utf8');
    const lines = actionYaml.split(/\r?\n/);
    let inRunBlock = false;
    let runIndent = -1;
    for (const line of lines) {
      const runMatch = line.match(/^(\s*)run:\s*(?:\|)?/);
      if (runMatch) {
        inRunBlock = true;
        runIndent = runMatch[1].length;
      } else if (inRunBlock) {
        const curIndent = (line.match(/^(\s*)/)?.[1] ?? '').length;
        if (line.trim() && curIndent <= runIndent) {
          inRunBlock = false;
        }
      }
      if (inRunBlock && /\$\{\{\s*inputs\./.test(line)) {
        assert.fail(`Unsafe \${{ inputs.* }} interpolation inside run: block of action.yml: ${line}`);
      }
    }
  }

  console.log('CI checker selftest: 4/4 checks PASS (runner + read-only + gates + receipt, SARIF 2.1.0, github ::error annotation exit 1, safe env-only action.yml)');
} finally {
  fs.rmSync(tempParent, { recursive: true, force: true });
}
