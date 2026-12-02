/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Proves manifest-driven release pipeline (`#166`):
 *   1. Dry run on a fixture mod (`forge.release.json`) strips declared dev files & inline
 *      `stripBlocks`, stamps `content.xml` version/date in candidate memory only, runs declared
 *      isolated `forge.checks.json` gates, passes secret scan, emits a verified
 *      `ReleaseVerdictReceipt` (`zip.sha256`, `releaseUrl`, `storeVersions`), and leaves the
 *      source folder 100% untouched.
 *   2. Non-dry-run builds and writes a reopen-verified `.zip` outside the source folder whose
 *      entries contain stamped `content.xml`, stripped scripts, `README_INSTALL.md`, and zero
 *      stripped dev/manifest files.
 *   3. Planted secrets in a shipped file or in `CHANGELOG.md` are refused at `secret-scan`,
 *      write no archive, and never echo the raw secret into stdout, stderr, or `--receipt-out`.
 *   4. Pipeline halts on the first failing stage (`strip-and-stamp` on unclosed block markers;
 *      `validate` before `package-and-verify`/`secret-scan` on invalid XML).
 *   5. Unsafe `--out-dir` or `--receipt-out` inside the mod folder exits `2` without mutating source.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyZipArchive } from '../src/lib/modDistribution';

function writeFile(root: string, rel: string, content: string): void {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function snapshotTree(root: string): Record<string, { size: number; sha256: string }> {
  const out: Record<string, { size: number; sha256: string }> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = path.relative(root, abs).replace(/\\/g, '/');
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) {
        const bytes = fs.readFileSync(abs);
        out[rel] = { size: bytes.length, sha256: sha256(bytes) };
      }
    }
  };
  walk(root);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

function runReleaseCli(args: string[], tempDir: string) {
  const tsxBin = path.resolve(process.cwd(), 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
  const script = path.resolve(process.cwd(), 'scripts', 'x4release.ts');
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
  '<content id="release_fixture_mod" name="Release Fixture Mod" description="Deterministic release fixture" author="ForgeQA" version="100" date="2026-01-01" save="0" enabled="1"/>',
  '',
].join('\n');

const CLEAN_LUA = [
  'local mod = { name = "ReleaseFixture" }',
  'return mod',
  '',
].join('\n');

const CLEAN_AISCRIPT_WITH_BLOCK = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<aiscript name="order.rel.clean" xsi:noNamespaceSchemaLocation="aiscripts.xsd" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
  '  <params/>',
  '  <attention min="unknown">',
  '    <actions>',
  '      <!-- forge:dev-only:start -->',
  '      <debug_text text="\'DEV_ONLY_HOOK\'" filter="general"/>',
  '      <!-- forge:dev-only:end -->',
  '    </actions>',
  '  </attention>',
  '</aiscript>',
  '',
].join('\n');

const INVALID_AISCRIPT = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<aiscript name="order.rel.clean" xsi:noNamespaceSchemaLocation="aiscripts.xsd" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
  '  <params/>',
  '  <attention min="unknown">',
  '    <actions>',
  '      <resume label="nonexistent_label"/>',
  '    </actions>',
  '  </attention>',
  '</aiscript>',
  '',
].join('\n');

const RELEASE_GATE_PY = `
import os, sys

root = os.environ["FORGE_ARTIFACT_ROOT"]
with open(os.path.join(root, "content.xml"), "r", encoding="utf-8") as fh:
    content = fh.read()
assert 'version="204"' in content, f"expected stamped version=204 in {content}"
assert not os.path.exists(os.path.join(root, "devtools", "debug.lua")), "devtools/debug.lua must be stripped before gates"
with open(os.path.join(root, "aiscripts", "order.rel.clean.xml"), "r", encoding="utf-8") as fh:
    ai = fh.read()
assert "DEV_ONLY_HOOK" not in ai, "dev-only block must be stripped"
print("release candidate gate ok")
`;

const BASE_MANIFEST = {
  version: 1,
  releaseVersion: '2.04',
  releaseDate: '2026-12-01',
  notesFile: 'CHANGELOG.md',
  strip: ['devtools/**', '*_test.lua'],
  stripBlocks: [{ start: '<!-- forge:dev-only:start -->', end: '<!-- forge:dev-only:end -->' }],
  runGates: true,
  targets: {
    zip: { fileName: 'release_fixture_v2.04.zip' },
    github: { repo: 'ForgeQA/release_fixture_mod', tag: 'v2.04', prerelease: true },
    nexus: { modPageId: '99999', storeVersion: '2.04' },
    steam: { workshopId: 'ws_888888', storeVersion: '2.04' },
  },
};

async function main() {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'x4-release-cmd-')));
  const isolatedTemp = path.join(tmp, 'cli-temp');
  const modDir = path.join(tmp, 'release_fixture_mod');
  const outDir = path.join(tmp, 'release-out');
  const receiptDir = path.join(tmp, 'receipts');
  fs.mkdirSync(isolatedTemp, { recursive: true });
  const checks: string[] = [];

  try {
    writeFile(modDir, 'content.xml', CONTENT_XML);
    writeFile(modDir, 'CHANGELOG.md', '## v2.04\n\n- Fixed release candidate validation and added clean notes.\n');
    writeFile(modDir, 'ui/addons/rel_mod/main.lua', CLEAN_LUA);
    writeFile(modDir, 'aiscripts/order.rel.clean.xml', CLEAN_AISCRIPT_WITH_BLOCK);
    writeFile(modDir, 'devtools/debug.lua', 'DebugPrint("secret dev helper")\n');
    writeFile(modDir, 'ui/addons/rel_mod/main_test.lua', 'assert(true)\n');
    writeFile(modDir, 'tools/gates/release_gate.py', RELEASE_GATE_PY);
    writeFile(modDir, 'forge.checks.json', JSON.stringify({
      version: 1,
      checks: [
        {
          id: 'release.gate',
          script: 'tools/gates/release_gate.py',
          covers: ['ui/addons/rel_mod/main.lua'],
          timeoutSeconds: 15,
        },
      ],
    }, null, 2));
    writeFile(modDir, 'forge.release.json', JSON.stringify(BASE_MANIFEST, null, 2));

    const sourceBefore = snapshotTree(modDir);

    // 1. Dry-run produces verified SHA-bound receipt, strips hooks in candidate, and never mutates source.
    const dryReceiptFile = path.join(receiptDir, 'dry-receipt.json');
    const dryRes = runReleaseCli([modDir, '--dry-run', '--json', '--receipt-out', dryReceiptFile], isolatedTemp);
    assert.equal(dryRes.status, 0, `expected exit 0, got ${dryRes.status}: stdout=${dryRes.stdout}\nstderr=${dryRes.stderr}`);
    const dryReceipt = JSON.parse(dryRes.stdout);
    assert.equal(dryReceipt.schemaVersion, 'forge.release-receipt.v1');
    assert.equal(dryReceipt.verdict, 'pass');
    assert.equal(dryReceipt.dryRun, true);
    assert.equal(dryReceipt.stoppedAtStage, null);
    assert.equal(dryReceipt.modId, 'release_fixture_mod');
    assert.equal(dryReceipt.releaseVersion, '2.04');
    assert.equal(dryReceipt.contentVersion, '204');
    assert.equal(dryReceipt.zip.fileName, 'release_fixture_v2.04.zip');
    assert.equal(dryReceipt.zip.diskVerified, false);
    assert.match(dryReceipt.zip.sha256, /^[a-f0-9]{64}$/);
    assert.equal(dryReceipt.secretScan.clean, true);
    assert.equal(dryReceipt.releaseUrl, 'https://github.com/ForgeQA/release_fixture_mod/releases/tag/v2.04');
    assert.equal(dryReceipt.published, false);
    assert.deepEqual(dryReceipt.storeVersions, {
      contentXml: '204',
      release: '2.04',
      nexus: '2.04',
      steam: '2.04',
    });
    assert.equal(dryReceipt.removedBlockCount, 1);
    assert.ok(dryReceipt.strippedFiles.includes('devtools/debug.lua'));
    assert.ok(dryReceipt.strippedFiles.includes('ui/addons/rel_mod/main_test.lua'));
    assert.ok(dryReceipt.strippedFiles.includes('forge.release.json'));
    assert.match(dryReceipt.receiptHash, /^[a-f0-9]{64}$/);
    assert.deepEqual(JSON.parse(fs.readFileSync(dryReceiptFile, 'utf8')), dryReceipt);
    assert.equal(fs.existsSync(outDir), false, 'dry-run must not create outDir');
    assert.deepEqual(snapshotTree(modDir), sourceBefore, 'source tree must stay completely untouched');
    checks.push('dry_run_produces_receipt_strips_hooks_and_preserves_source');

    // 2. Non-dry-run writes and reopen-verifies ZIP archive outside the source folder.
    const liveReceiptFile = path.join(receiptDir, 'live-receipt.json');
    const liveRes = runReleaseCli([modDir, '--out-dir', outDir, '--json', '--receipt-out', liveReceiptFile], isolatedTemp);
    assert.equal(liveRes.status, 0, `expected exit 0, got ${liveRes.status}: stdout=${liveRes.stdout}\nstderr=${liveRes.stderr}`);
    const liveReceipt = JSON.parse(liveRes.stdout);
    assert.equal(liveReceipt.verdict, 'pass');
    assert.equal(liveReceipt.dryRun, false);
    assert.equal(liveReceipt.zip.diskVerified, true);
    const writtenZip = path.join(outDir, 'release_fixture_v2.04.zip');
    assert.equal(fs.existsSync(writtenZip), true);
    const zipBytes = fs.readFileSync(writtenZip);
    assert.equal(sha256(zipBytes), liveReceipt.zip.sha256);
    const reopened = verifyZipArchive(zipBytes);
    assert.equal(reopened.ok, true, JSON.stringify(reopened.errors));
    const zipPaths = reopened.entries.map(e => e.path);
    assert.ok(zipPaths.includes('release_fixture_mod/content.xml'));
    assert.ok(zipPaths.includes('release_fixture_mod/README_INSTALL.md'));
    assert.ok(!zipPaths.some(p => p.includes('devtools/') || p.endsWith('main_test.lua') || p.endsWith('forge.release.json')));
    assert.deepEqual(snapshotTree(modDir), sourceBefore);
    checks.push('archive_build_writes_reopen_verified_zip_outside_source');

    // 3. Planted secret in shipped file and in release notes is refused without leaking secret value.
    const secretToken = ['x4fk', 'planted', 'fixture', 'token', '9876543210'].join('_');
    const secOutDir = path.join(tmp, 'secret-out-never-created');
    const secReceiptFile = path.join(receiptDir, 'secret-receipt.json');
    writeFile(modDir, 'ui/addons/rel_mod/main.lua', `local mod = { name = "ReleaseFixture", token = "${secretToken}" }\nreturn mod\n`);
    const secCodeRes = runReleaseCli([modDir, '--dry-run', '--out-dir', secOutDir, '--json', '--receipt-out', secReceiptFile], isolatedTemp);
    assert.equal(secCodeRes.status, 1);
    const secCodeReceipt = JSON.parse(secCodeRes.stdout);
    assert.equal(secCodeReceipt.verdict, 'fail');
    assert.equal(secCodeReceipt.stoppedAtStage, 'secret-scan');
    assert.equal(secCodeReceipt.secretScan.clean, false);
    assert.ok(secCodeReceipt.secretScan.findings.some((f: { path: string; ruleId: string }) =>
      f.path === 'release_fixture_mod/ui/addons/rel_mod/main.lua' && f.ruleId === 'secret.api_token'));
    assert.equal(fs.existsSync(secOutDir), false, 'secret scan refusal must never write ZIP');
    assert.equal(secCodeRes.stdout.includes(secretToken), false, 'stdout must never leak secret');
    assert.equal(secCodeRes.stderr.includes(secretToken), false, 'stderr must never leak secret');
    assert.equal(fs.readFileSync(secReceiptFile, 'utf8').includes(secretToken), false, 'receipt must never leak secret');

    writeFile(modDir, 'ui/addons/rel_mod/main.lua', CLEAN_LUA);
    writeFile(modDir, 'CHANGELOG.md', `## v2.04\n- Oops api_key=${secretToken}\n`);
    const secNotesRes = runReleaseCli([modDir, '--dry-run', '--json'], isolatedTemp);
    assert.equal(secNotesRes.status, 1);
    const secNotesReceipt = JSON.parse(secNotesRes.stdout);
    assert.equal(secNotesReceipt.stoppedAtStage, 'secret-scan');
    assert.ok(secNotesReceipt.secretScan.findings.some((f: { path: string }) => f.path === 'CHANGELOG.md'));
    assert.equal(secNotesRes.stdout.includes(secretToken), false);
    checks.push('planted_secret_in_mod_and_notes_refused_without_leaking');

    // 4. Fail-fast stage ordering: stops at validate before package/secret-scan, and stops at strip-and-stamp on unclosed block.
    writeFile(modDir, 'CHANGELOG.md', '## v2.04\n\nClean notes.\n');
    writeFile(modDir, 'aiscripts/order.rel.clean.xml', INVALID_AISCRIPT);
    writeFile(modDir, 'ui/addons/rel_mod/main.lua', `local mod = { name = "ReleaseFixture", token = "${secretToken}" }\nreturn mod\n`);
    const stopValRes = runReleaseCli([modDir, '--dry-run', '--json'], isolatedTemp);
    assert.equal(stopValRes.status, 1);
    const stopValReceipt = JSON.parse(stopValRes.stdout);
    assert.equal(stopValReceipt.stoppedAtStage, 'validate', 'must stop at validate before package/secret-scan');
    assert.equal(stopValReceipt.zip.sha256, null);

    writeFile(modDir, 'ui/addons/rel_mod/main.lua', CLEAN_LUA);
    writeFile(modDir, 'aiscripts/order.rel.clean.xml', '<aiscript name="order.rel.clean"><!-- forge:dev-only:start --><params/></aiscript>');
    const stopStripRes = runReleaseCli([modDir, '--dry-run', '--json'], isolatedTemp);
    assert.equal(stopStripRes.status, 1);
    const stopStripReceipt = JSON.parse(stopStripRes.stdout);
    assert.equal(stopStripReceipt.stoppedAtStage, 'strip-and-stamp');
    checks.push('stops_on_first_failure_stage_ordering');

    // 5. Unsafe output paths inside the mod folder exit 2 cleanly.
    writeFile(modDir, 'aiscripts/order.rel.clean.xml', CLEAN_AISCRIPT_WITH_BLOCK);
    const unsafeOutRes = runReleaseCli([modDir, '--out-dir', path.join(modDir, 'dist-out')], isolatedTemp);
    assert.equal(unsafeOutRes.status, 2);
    const unsafeReceiptRes = runReleaseCli([modDir, '--dry-run', '--receipt-out', path.join(modDir, 'receipt.json')], isolatedTemp);
    assert.equal(unsafeReceiptRes.status, 2);
    assert.equal(fs.existsSync(path.join(modDir, 'receipt.json')), false);
    checks.push('unsafe_output_paths_inside_source_exit_2');

    console.log(`release-command selftest: ${checks.length}/${checks.length} PASS (${checks.join(', ')})`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
