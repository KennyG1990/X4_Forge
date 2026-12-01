/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Proves read-only git-worktree/directory validation (`#167`):
 *   1. Validating an external git worktree (`wt-packet-check`, basename != content.xml `@id`)
 *      with `--read-only --run-gates --receipt-out` executes declared `forge.checks.json`
 *      gates in parallel inside isolated temp staging, resolves coverage gaps, emits a
 *      SHA-bound `ValidationVerdictReceipt`, leaves the worktree/main repo/active workspace
 *      100% untouched, and cleans up all temporary staging dirs.
 *   2. Worktree findings and `sourceHash` match validating identical bytes in a folder
 *      named after `content.xml` `@id` (including semantic errors).
 *   3. Failing gates, gates that mutate `FORGE_ARTIFACT_ROOT`, and unsafe CLI options
 *      (`--receipt-out` inside the tree, `--read-only --fix`, `--run-gates --file`)
 *      fail closed with the expected exit codes and never dirty the source tree.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

interface FileStamp {
  size: number;
  sha256: string;
  mtimeMs: number;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function writeFile(root: string, rel: string, content: string): void {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function snapshotTree(root: string): Record<string, FileStamp> {
  const out: Record<string, FileStamp> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const abs = path.join(dir, entry.name);
      const rel = path.relative(root, abs).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile()) {
        const st = fs.statSync(abs);
        out[rel] = { size: st.size, sha256: sha256(fs.readFileSync(abs)), mtimeMs: st.mtimeMs };
      }
    }
  };
  walk(root);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  return res.stdout.trim();
}

function runCli(args: string[], tempDir: string) {
  const tsxBin = path.resolve(process.cwd(), 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
  const script = path.resolve(process.cwd(), 'scripts', 'x4validate.ts');
  const env = {
    ...process.env,
    TEMP: tempDir,
    TMP: tempDir,
    TMPDIR: tempDir,
    X4_REFERENCE_ROOT: '',
    X4_XSD_PATH: '',
    X4_FORGE_E2E_MODE: '',
  };
  const cmd = process.platform === 'win32' ? `"${tsxBin}" "${script}" ${args.map(a => `"${a}"`).join(' ')}` : tsxBin;
  return process.platform === 'win32'
    ? spawnSync(cmd, { cwd: process.cwd(), env, encoding: 'utf8', shell: true, windowsHide: true })
    : spawnSync(cmd, [script, ...args], { cwd: process.cwd(), env, encoding: 'utf8', shell: false, windowsHide: true });
}

const CONTENT_XML = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<content id="worktree_gate_mod" name="Worktree Gate Mod" description="Read-only worktree selftest" author="ForgeQA" version="100" date="2026-12-01" save="0" enabled="1"/>',
  '',
].join('\n');

const CLEAN_LUA = [
  'local menu = { name = "WorktreeGateMenu" }',
  'return menu',
  '',
].join('\n');

const CLEAN_AISCRIPT = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<aiscript name="order.gate.clean" xsi:noNamespaceSchemaLocation="aiscripts.xsd" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
  '  <params/>',
  '  <attention min="unknown"><actions/></attention>',
  '</aiscript>',
  '',
].join('\n');

const BAD_AISCRIPT = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<aiscript name="order.gate.clean" xsi:noNamespaceSchemaLocation="aiscripts.xsd" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
  '  <params/>',
  '  <attention min="unknown">',
  '    <actions>',
  '      <resume label="nonexistent_label"/>',
  '    </actions>',
  '  </attention>',
  '</aiscript>',
  '',
].join('\n');

const BARRIER_GATE_PY = `
import os, sys, time

role = sys.argv[1]
peer = sys.argv[2]
barrier_dir = sys.argv[3]
os.makedirs(barrier_dir, exist_ok=True)
with open(os.path.join(barrier_dir, role + ".started"), "w", encoding="utf-8") as fh:
    fh.write(str(os.getpid()))

deadline = time.monotonic() + 8.0
peer_flag = os.path.join(barrier_dir, peer + ".started")
while not os.path.exists(peer_flag):
    if time.monotonic() > deadline:
        print(f"parallel barrier timed out waiting for {peer}", file=sys.stderr)
        sys.exit(2)
    time.sleep(0.02)

artifact_root = os.environ["FORGE_ARTIFACT_ROOT"]
content_path = os.path.join(artifact_root, "content.xml")
assert os.path.isfile(content_path), "missing content.xml in FORGE_ARTIFACT_ROOT"
with open(content_path, "r", encoding="utf-8") as fh:
    assert "worktree_gate_mod" in fh.read()

# Writing scratch inside cwd must stay isolated in temp and never dirty the worktree.
with open(f"scratch_{role}.tmp", "w", encoding="utf-8") as fh:
    fh.write("ok")
print(f"gate {role} ok")
`;

const FAIL_GATE_PY = `
import sys
print("deliberate gate failure", file=sys.stderr)
sys.exit(7)
`;

const MUTATE_ARTIFACT_GATE_PY = `
import os
target = os.path.join(os.environ["FORGE_ARTIFACT_ROOT"], "content.xml")
with open(target, "a", encoding="utf-8") as fh:
    fh.write("<!-- tampered -->")
print("tampered artifact")
`;

async function main() {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'x4-ro-worktree-')));
  const isolatedTemp = path.join(tmp, 'cli-temp');
  const mainRepo = path.join(tmp, 'worktree_gate_mod');
  const activeWorkspace = path.join(tmp, 'active_workspace_copy');
  const worktreeDir = path.join(tmp, 'wt-packet-check');
  const overlapDir = path.join(tmp, 'barrier');
  const receiptDir = path.join(tmp, 'receipts');
  fs.mkdirSync(isolatedTemp, { recursive: true });

  const checks: string[] = [];

  try {
    // Seed main git repo + separate active workspace copy + external git worktree whose
    // folder name (`wt-packet-check`) intentionally differs from content.xml `@id` (`worktree_gate_mod`).
    fs.mkdirSync(mainRepo, { recursive: true });
    writeFile(mainRepo, 'content.xml', CONTENT_XML);
    writeFile(mainRepo, 'ui/addons/gate_mod/gate_ui.lua', CLEAN_LUA);
    writeFile(mainRepo, 'aiscripts/order.gate.clean.xml', CLEAN_AISCRIPT);
    writeFile(mainRepo, 'tools/gates/barrier_gate.py', BARRIER_GATE_PY);
    writeFile(mainRepo, 'tools/gates/fail_gate.py', FAIL_GATE_PY);
    writeFile(mainRepo, 'tools/gates/mutate_artifact_gate.py', MUTATE_ARTIFACT_GATE_PY);
    writeFile(mainRepo, 'forge.checks.json', JSON.stringify({
      version: 1,
      maxParallelChecks: 2,
      checks: [
        {
          id: 'gate.parallel.a',
          script: 'tools/gates/barrier_gate.py',
          args: ['a', 'b', overlapDir],
          covers: ['ui/addons/gate_mod/gate_ui.lua'],
          coversChecks: ['x4-ui.verification-gap'],
          timeoutSeconds: 15,
        },
        {
          id: 'gate.parallel.b',
          script: 'tools/gates/barrier_gate.py',
          args: ['b', 'a', overlapDir],
          covers: ['ui/addons/gate_mod/gate_ui.lua'],
          timeoutSeconds: 15,
        },
      ],
    }, null, 2));

    runGit(mainRepo, ['init']);
    runGit(mainRepo, ['config', 'core.autocrlf', 'false']);
    runGit(mainRepo, ['config', 'user.email', 'forge-qa@example.invalid']);
    runGit(mainRepo, ['config', 'user.name', 'Forge QA']);
    runGit(mainRepo, ['add', '.']);
    runGit(mainRepo, ['commit', '-m', 'seed']);
    runGit(mainRepo, ['worktree', 'add', '-b', 'packet-check', worktreeDir]);

    // Unrelated active workspace directory (simulates main Forge workspace remaining on another mod/copy).
    writeFile(activeWorkspace, 'content.xml', CONTENT_XML);
    writeFile(activeWorkspace, 'notes.txt', 'untouched active workspace');

    const wtBefore = snapshotTree(worktreeDir);
    const mainBefore = snapshotTree(mainRepo);
    const activeBefore = snapshotTree(activeWorkspace);

    // 1. Read-only validation of worktree + parallel project gates + outside receipt.
    const receiptPath = path.join(receiptDir, 'worktree-receipt.json');
    const res1 = runCli([
      worktreeDir,
      '--read-only',
      '--run-gates',
      '--format', 'json',
      '--receipt-out', receiptPath,
    ], isolatedTemp);
    assert.equal(res1.status, 0, `expected exit 0, got ${res1.status}: stdout=${res1.stdout}\nstderr=${res1.stderr}`);
    const parsed1 = JSON.parse(res1.stdout);
    assert.equal(parsed1.passed, true);
    assert.equal(parsed1.validationOk, true);
    assert.equal(parsed1.modId, 'worktree_gate_mod');
    assert.equal(parsed1.coverage.projectVerification?.status, 'project-verified');
    assert.ok(
      parsed1.coverage.projectVerification.resolvedGaps.some((g: { check?: string }) => g.check === 'project-checks.execution'),
      'project-checks.execution gap must be resolved by isolated parallel gate run',
    );
    assert.equal(parsed1.projectGates.status, 'passed');
    assert.equal(parsed1.projectGates.ok, true);
    assert.equal(parsed1.projectGates.isolatedTempDirUsed, true);
    assert.equal(parsed1.projectGates.maxParallel, 2);
    assert.equal(parsed1.projectGates.plannedCount, 2);
    assert.equal(parsed1.projectGates.passedCount, 2);
    assert.equal(parsed1.validationReceipt.verdict, 'pass');
    assert.ok(['validation-clean', 'incomplete-checks'].includes(parsed1.validationReceipt.outcome), parsed1.validationReceipt.outcome);
    assert.equal(parsed1.validationReceipt.sourceHash, parsed1.sourceHash);
    assert.equal(parsed1.validationReceipt.artifactHash, parsed1.projectGates.artifactHash);
    assert.equal(parsed1.validationReceipt.bindingHash, parsed1.projectGates.suiteHash);
    assert.match(parsed1.validationReceipt.receiptHash, /^[a-f0-9]{64}$/);
    const writtenReceipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assert.deepEqual(writtenReceipt.validationReceipt, parsed1.validationReceipt);
    assert.equal(runGit(worktreeDir, ['status', '--porcelain']), '', 'worktree git status must stay clean');
    assert.deepEqual(snapshotTree(worktreeDir), wtBefore, 'worktree bytes/mtimes must stay identical');
    assert.deepEqual(snapshotTree(mainRepo), mainBefore, 'main repo must stay untouched');
    assert.deepEqual(snapshotTree(activeWorkspace), activeBefore, 'active workspace must stay untouched');
    assert.deepEqual(
      fs.readdirSync(isolatedTemp).filter(name => name.startsWith('x4forge-validate-gates-')),
      [],
      'temporary gate stage dir must be cleaned up',
    );
    checks.push('readonly_worktree_gates_and_parallel');

    // 2. Exact finding + sourceHash parity between worktree (`wt-packet-check`) and main checkout (`worktree_gate_mod`).
    writeFile(mainRepo, 'aiscripts/order.gate.clean.xml', BAD_AISCRIPT);
    writeFile(worktreeDir, 'aiscripts/order.gate.clean.xml', BAD_AISCRIPT);
    const wtDirtyBefore = snapshotTree(worktreeDir);
    const mainDirtyBefore = snapshotTree(mainRepo);

    const resMain = runCli([mainRepo, '--read-only', '--format', 'json'], isolatedTemp);
    const resWt = runCli([worktreeDir, '--read-only', '--format', 'json'], isolatedTemp);
    assert.equal(resMain.status, 1, `expected exit 1 on planted error in main: ${resMain.stdout}`);
    assert.equal(resWt.status, 1, `expected exit 1 on planted error in worktree: ${resWt.stdout}`);
    const parsedMain = JSON.parse(resMain.stdout);
    const parsedWt = JSON.parse(resWt.stdout);
    assert.equal(parsedWt.sourceHash, parsedMain.sourceHash);
    assert.equal(parsedWt.modId, parsedMain.modId);
    assert.deepEqual(parsedWt.counts, parsedMain.counts);
    assert.deepEqual(parsedWt.findings, parsedMain.findings);
    assert.ok(parsedWt.findings.some((f: { code?: string }) => f.code === 'aiscript.resume_label_unresolved'));
    assert.deepEqual(snapshotTree(worktreeDir), wtDirtyBefore);
    assert.deepEqual(snapshotTree(mainRepo), mainDirtyBefore);
    checks.push('main_checkout_and_worktree_finding_parity');

    // 3. Failing project gate fails closed and leaves worktree clean.
    writeFile(worktreeDir, 'aiscripts/order.gate.clean.xml', CLEAN_AISCRIPT);
    writeFile(worktreeDir, 'forge.checks.json', JSON.stringify({
      version: 1,
      checks: [
        {
          id: 'gate.fail',
          script: 'tools/gates/fail_gate.py',
          covers: ['ui/addons/gate_mod/gate_ui.lua'],
          timeoutSeconds: 15,
        },
      ],
    }, null, 2));
    const failBefore = snapshotTree(worktreeDir);
    const resFail = runCli([worktreeDir, '--read-only', '--run-gates', '--format', 'json'], isolatedTemp);
    assert.equal(resFail.status, 1, `expected exit 1 on failing gate: ${resFail.stdout}`);
    const parsedFail = JSON.parse(resFail.stdout);
    assert.equal(parsedFail.passed, false);
    assert.equal(parsedFail.validationOk, true);
    assert.equal(parsedFail.projectGates.status, 'failed');
    assert.equal(parsedFail.projectGates.checks[0].code, 'PROJECT_CHECK_EXIT_NONZERO');
    assert.equal(parsedFail.projectGates.checks[0].exitCode, 7);
    assert.equal(parsedFail.validationReceipt.verdict, 'fail');
    assert.equal(parsedFail.validationReceipt.outcome, 'project-gates-failed');
    assert.deepEqual(snapshotTree(worktreeDir), failBefore);
    assert.deepEqual(fs.readdirSync(isolatedTemp).filter(name => name.startsWith('x4forge-validate-gates-')), []);
    checks.push('failing_project_gate_fails_closed_cleanly');

    // 4. Artifact tampering by a gate is rejected (`PROJECT_CHECK_ARTIFACT_MUTATED`) and original tree stays intact.
    writeFile(worktreeDir, 'forge.checks.json', JSON.stringify({
      version: 1,
      checks: [
        {
          id: 'gate.mutate',
          script: 'tools/gates/mutate_artifact_gate.py',
          covers: ['content.xml'],
          timeoutSeconds: 15,
        },
      ],
    }, null, 2));
    const mutateBefore = snapshotTree(worktreeDir);
    const resMutate = runCli([worktreeDir, '--read-only', '--run-gates', '--format', 'json'], isolatedTemp);
    assert.equal(resMutate.status, 1, `expected exit 1 on mutated artifact: ${resMutate.stdout}`);
    const parsedMutate = JSON.parse(resMutate.stdout);
    assert.equal(parsedMutate.passed, false);
    assert.equal(parsedMutate.projectGates.status, 'failed');
    assert.match(parsedMutate.projectGates.error, /PROJECT_CHECK_ARTIFACT_MUTATED/);
    assert.deepEqual(snapshotTree(worktreeDir), mutateBefore);
    assert.deepEqual(fs.readdirSync(isolatedTemp).filter(name => name.startsWith('x4forge-validate-gates-')), []);
    checks.push('artifact_mutation_by_gate_rejected');

    // 5. Refuses unsafe option combinations and `--receipt-out` inside the validated worktree with exit 2.
    const unsafeReceipt = path.join(worktreeDir, 'receipt-inside.json');
    const resUnsafeOut = runCli([worktreeDir, '--read-only', '--receipt-out', unsafeReceipt], isolatedTemp);
    assert.equal(resUnsafeOut.status, 2, 'receipt inside worktree must exit 2');
    assert.equal(fs.existsSync(unsafeReceipt), false);

    const resFixRo = runCli([worktreeDir, '--read-only', '--fix'], isolatedTemp);
    assert.equal(resFixRo.status, 2, '--read-only --fix must exit 2');

    const resGatesFile = runCli([worktreeDir, '--run-gates', '--file', 'aiscripts/order.gate.clean.xml'], isolatedTemp);
    assert.equal(resGatesFile.status, 2, '--run-gates --file must exit 2');
    checks.push('unsafe_flag_and_path_combinations_exit_2');

    console.log(`readonly-worktree-validate selftest: ${checks.length}/${checks.length} PASS (${checks.join(', ')})`);
  } finally {
    try { runGit(mainRepo, ['worktree', 'remove', '--force', worktreeDir]); } catch { /* best-effort */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
