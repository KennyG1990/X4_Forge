#!/usr/bin/env tsx
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Proves X4 version migration advisor, cited rules, and repair preview (`#157` gap #3):
 *   1. `runMigrationLintSelftest()` passes all checks + zero Node built-in imports in `migrationLint.ts` and `migrationAdvisor.ts`.
 *   2. `previewMigrationRepairs` rewrites `.isexceedingmadscore` / `.currentbestyield` in live XML attributes while preserving comments and `.isexceedingmadscore_custom`, and refuses semantic/removed/restructure items explicitly.
 *   3. `scripts/x4migrate.ts` CLI analyzes a synthetic legacy mod against a synthetic 9.00 corpus in read-only dry-run mode, flags cited breaks + `<diff>` selector breakages (`--fail-on-findings` exit 1), writes `--out` outside the mod, and applies verified fixes on `--apply-fixes`.
 *   4. Safety refusals (`--apply-fixes` without `content.xml`, overlapping `--corpus` / `--mod`, `--out` inside `--mod` or `--corpus`) exit `2` with zero writes.
 *   5. Optional live local X4 9.00 corpus sweep (skipped cleanly in CI when absent) verifies `0` findings across all base + official DLC `md/`, `aiscripts/`, and `libraries/` XML files (including UTF-8 BOM files).
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { previewMigrationRepairs } from '../src/lib/migrationAdvisor';
import { lintMigration, runMigrationLintSelftest } from '../src/lib/migrationLint';
import { resolveXsdConfig } from '../src/lib/xsdParser';

const ROOT = process.cwd();
const TSX_CLI = path.resolve(ROOT, 'node_modules/tsx/dist/cli.mjs');
const X4MIGRATE_SCRIPT = path.resolve(ROOT, 'scripts/x4migrate.ts');

function runMigrateCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [TSX_CLI, X4MIGRATE_SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    shell: false,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function writeTextFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

// Check 1: migrationLint selftest + pure browser/Node guard
{
  const selftest = runMigrationLintSelftest();
  const failed = selftest.checks.filter(c => !c.pass);
  assert.equal(selftest.allPassed, true, `migrationLint selftest failures: ${JSON.stringify(failed)}`);

  for (const rel of ['src/lib/migrationLint.ts', 'src/lib/migrationAdvisor.ts']) {
    const src = fs.readFileSync(path.resolve(ROOT, rel), 'utf8');
    assert.equal(
      /['"]node:(?:fs|path|crypto|os|child_process)['"]|\bfrom\s+['"](?:fs|path|crypto|os|child_process)['"]|\brequire\(['"](?:fs|path|crypto)['"]\)/.test(src),
      false,
      `${rel} must remain pure browser+Node without Node built-in imports`,
    );
  }
}

// Check 2: Deterministic mechanical repair preview + comment/suffix safety + non-mechanical refusal
{
  const sampleMd = [
    '\uFEFF<?xml version="1.0" encoding="utf-8"?>',
    '<mdscript name="LegacyTest">',
    '  <cues>',
    '    <cue name="Boot">',
    '      <actions>',
    '        <!-- $ship.isexceedingmadscore in comment must stay untouched -->',
    '        <do_if value="$ship.isexceedingmadscore and not $ship.isexceedingmadscore_custom">',
    '          <set_value name="$best" exact="$probe.currentbestyield" />',
    '        </do_if>',
    '        <get_highest_resource_yield result="$y" sector="$s" ware="$w" />',
    '      </actions>',
    '    </cue>',
    '  </cues>',
    '</mdscript>',
    '',
  ].join('\n');
  const sampleLib = '<?xml version="1.0"?><parameters><holomap><radar><camera fov="20" /></radar></holomap></parameters>\n';

  const plan = previewMigrationRepairs([
    { path: 'md/legacy.xml', content: sampleMd },
    { path: 'libraries/parameters.xml', content: sampleLib },
  ]);

  assert.equal(plan.repairs.length, 1);
  assert.equal(plan.repairs[0].filePath, 'md/legacy.xml');
  assert.equal(plan.repairs[0].replacementsApplied, 2);
  const fixed = plan.repairs[0].updatedContent;
  assert.ok(fixed.includes('<!-- $ship.isexceedingmadscore in comment must stay untouched -->'));
  assert.ok(fixed.includes('$ship.madscore.isexceedingmax and not $ship.isexceedingmadscore_custom'));
  assert.ok(fixed.includes('$probe.bestyieldrating'));
  assert.ok(plan.refused.some(r => r.match === 'get_highest_resource_yield' && r.changeClass === 'semantic_replacement'));
  assert.ok(plan.refused.some(r => r.match === 'holomap/radar' && r.changeClass === 'schema_restructure'));
}

// Checks 3 & 4: End-to-end CLI dry-run, fail-on-findings, report export, apply-fixes, and negative refusals
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'x4-migrate-selftest-'));
try {
  const corpusRoot = path.join(tempRoot, 'corpus-900');
  const modDir = path.join(tempRoot, 'legacy-mod');
  const reportOut = path.join(tempRoot, 'reports', 'migration-report.md');

  writeTextFile(path.join(corpusRoot, 'libraries/parameters.xml'), '<?xml version="1.0"?><parameters><holomap><radar><mode><camera fov="20" /></mode></radar></holomap></parameters>\n');
  writeTextFile(path.join(corpusRoot, 'libraries/wares.xml'), '<?xml version="1.0"?><wares><ware id="energycells" /></wares>\n');

  const legacyMdOriginal = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<mdscript name="LegacyMigrationFixture">',
    '  <cues><cue name="Check"><actions>',
    '    <do_if value="$ship.isexceedingmadscore">',
    '      <get_highest_resource_yield result="$res" sector="$sec" ware="ware.ore" />',
    '    </do_if>',
    '  </actions></cue></cues>',
    '</mdscript>',
    '',
  ].join('\n');

  writeTextFile(path.join(modDir, 'content.xml'), '<content id="legacy_fixture" name="Legacy Fixture" version="100" date="2023-05-01" />\n');
  writeTextFile(path.join(modDir, 'md/legacy.xml'), legacyMdOriginal);
  writeTextFile(
    path.join(modDir, 'libraries/parameters.xml'),
    '<?xml version="1.0"?><diff><replace sel="/parameters/holomap/radar/camera/@fov">35</replace></diff>\n',
  );

  // Check 3a: Dry-run with --fail-on-findings returns 1 and writes zero mod files, writes external --out report
  const dryRun = runMigrateCli([modDir, '--corpus', corpusRoot, '--preview-fixes', '--fail-on-findings', '--json', '--out', reportOut]);
  assert.equal(dryRun.status, 1, dryRun.stderr);
  const dryReport = JSON.parse(dryRun.stdout);
  assert.equal(dryReport.mode, 'preview-fixes');
  assert.deepEqual(dryReport.appliedFiles, []);
  assert.ok(dryReport.summary.breakingRuleHits >= 3);
  assert.ok(dryReport.diffBreakages.some((d: { code: string }) => d.code === 'DIFF_SELECTOR_ZERO'));
  assert.ok(dryReport.migrationFindings.every((f: { citation?: string }) => typeof f.citation === 'string' && f.citation.length > 0));
  assert.equal(fs.readFileSync(path.join(modDir, 'md/legacy.xml'), 'utf8'), legacyMdOriginal, 'Dry-run must not mutate mod files');
  assert.ok(fs.existsSync(reportOut), 'External --out report should be written');

  // Check 3b: --apply-fixes updates mechanical rename while leaving semantic action refused
  const applyRun = runMigrateCli([modDir, '--corpus', corpusRoot, '--apply-fixes', '--json']);
  assert.equal(applyRun.status, 0, applyRun.stderr);
  const applyReport = JSON.parse(applyRun.stdout);
  assert.deepEqual(applyReport.appliedFiles, ['md/legacy.xml']);
  const updatedMd = fs.readFileSync(path.join(modDir, 'md/legacy.xml'), 'utf8');
  assert.ok(updatedMd.includes('$ship.madscore.isexceedingmax'));
  assert.ok(updatedMd.includes('<get_highest_resource_yield'));
  assert.ok(!applyReport.migrationFindings.some((f: { match: string }) => f.match === 'isexceedingmadscore'));
  assert.ok(applyReport.migrationFindings.some((f: { match: string }) => f.match === 'get_highest_resource_yield'));

  // Check 4: Negative/safety refusals (exit 2, zero mutations)
  const noContentMod = path.join(tempRoot, 'missing-content-mod');
  fs.mkdirSync(noContentMod, { recursive: true });
  assert.equal(runMigrateCli([noContentMod, '--corpus', corpusRoot, '--apply-fixes']).status, 2);

  const overlapMod = path.join(corpusRoot, 'nested-mod');
  writeTextFile(path.join(overlapMod, 'content.xml'), '<content id="overlap" />\n');
  assert.equal(runMigrateCli([overlapMod, '--corpus', corpusRoot, '--apply-fixes']).status, 2);

  const badOutInsideMod = path.join(modDir, 'leak-report.md');
  assert.equal(runMigrateCli([modDir, '--corpus', corpusRoot, '--out', badOutInsideMod]).status, 2);
  assert.equal(fs.existsSync(badOutInsideMod), false);

  const badOutInsideCorpus = path.join(corpusRoot, 'leak-report.md');
  assert.equal(runMigrateCli([modDir, '--corpus', corpusRoot, '--out', badOutInsideCorpus]).status, 2);
  assert.equal(fs.existsSync(badOutInsideCorpus), false);
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

// Check 5: Optional live X4 9.00 zero-cry-wolf sweep across all base + official DLC md/aiscripts/libraries XMLs
let corpusNote = 'skipped (no local corpus)';
{
  const config = resolveXsdConfig();
  if (config.x4ReferenceExists && config.x4ReferenceRoot && fs.existsSync(path.join(config.x4ReferenceRoot, 'md'))) {
    const roots = [config.x4ReferenceRoot];
    const extDir = path.join(config.x4ReferenceRoot, 'extensions');
    if (fs.existsSync(extDir)) {
      for (const entry of fs.readdirSync(extDir, { withFileTypes: true })) {
        if (entry.isDirectory() && /^ego_dlc_/i.test(entry.name)) {
          roots.push(path.join(extDir, entry.name));
        }
      }
    }
    const corpusFiles: Array<{ path: string; content: string }> = [];
    for (const rootDir of roots) {
      for (const folder of ['md', 'aiscripts', 'libraries']) {
        const absFolder = path.join(rootDir, folder);
        if (!fs.existsSync(absFolder)) continue;
        for (const entry of fs.readdirSync(absFolder, { withFileTypes: true })) {
          if (entry.isFile() && entry.name.toLowerCase().endsWith('.xml')) {
            const absFile = path.join(absFolder, entry.name);
            corpusFiles.push({
              path: path.relative(config.x4ReferenceRoot, absFile).replace(/\\/g, '/'),
              content: fs.readFileSync(absFile, 'utf8'),
            });
          }
        }
      }
    }
    const sweep = lintMigration({ files: corpusFiles });
    assert.equal(sweep.findings.length, 0, `Expected 0 findings on official X4 9.00 corpus, got: ${JSON.stringify(sweep.findings.slice(0, 5))}`);
    corpusNote = `${sweep.summary.files} files, 0 findings`;
  }
}

console.log(`Migration advisor selftest: 5/5 checks PASS (lint/purity, repair preview + refusals, CLI dry-run + apply-fixes, safety guards, corpus=${corpusNote})`);
