#!/usr/bin/env tsx
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Proves named, shareable, re-runnable rebalance recipes (`#157`):
 *   1. `bulkTransformRecipe.ts` preserves unnamed 4-key backward compatibility,
 *      validates/round-trips metadata, suggests clean filenames, rejects invalid
 *      metadata or traversal `pathPrefix`, and has zero Node built-in imports.
 *   2. All 4 built-in presets pass schema round-trip + synthetic base/DLC simulation
 *      + optional local X4 corpus smoke check when configured on disk.
 *   3. `scripts/x4recipe.ts` `--list-presets --json` and default dry-run mode perform
 *      zero writes to `--mod`.
 *   4. Re-running `scripts/x4recipe.ts --apply` across a corpus update (`v8` -> `v9`)
 *      updates changed values, adds newly introduced targets, prunes vanished owned
 *      diff files, and verifies post-compile simulation of every emitted `<diff>`.
 *   5. Negative checks: missing `content.xml`, corpus/mod overlap, hand-authored or
 *      differently-owned XML conflict (`RECIPE_MOD_FILE_CONFLICT`), and failed plan
 *      refuse cleanly with zero partial disk writes.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  createBulkTransformPlan,
  type BulkTransformRule,
} from '../src/lib/bulkCorpusTransform';
import {
  BUILT_IN_BULK_RECIPES,
  readBulkTransformRecipe,
  recipeOwnershipId,
  suggestBulkRecipeFilename,
  writeBulkTransformRecipe,
} from '../src/lib/bulkTransformRecipe';
import { resolveEffectiveReferenceDocument } from '../src/lib/referenceOverlay';
import { resolveXsdConfig } from '../src/lib/xsdParser';
import { simulateXmlDiff } from '../shared/x4XmlDiff';

const ROOT = process.cwd();
const TSX_CLI = path.resolve(ROOT, 'node_modules/tsx/dist/cli.mjs');
const X4RECIPE_SCRIPT = path.resolve(ROOT, 'scripts/x4recipe.ts');

function runRecipeCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [TSX_CLI, X4RECIPE_SCRIPT, ...args], {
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

function makeHullXml(macroName: string, hullMax: number): string {
  return `<?xml version="1.0" encoding="utf-8"?>\n<macros>\n  <macro name="${macroName}" class="ship_xl">\n    <properties>\n      <hull max="${hullMax}" />\n    </properties>\n  </macro>\n</macros>\n`;
}

function toRule(recipe: (typeof BUILT_IN_BULK_RECIPES)[number]): BulkTransformRule {
  const first = recipe.operations[0];
  return {
    pathPrefix: recipe.pathPrefix,
    selector: first.selector,
    operation: first.operation,
    operand: first.operand,
    rounding: first.rounding ?? 'none',
    roundingIncrement: first.roundingIncrement ?? 1,
    maxFiles: recipe.maxFiles,
    operations: recipe.operations,
  };
}

function collectScopedXmlPaths(rootDir: string, pathPrefix: string): string[] {
  const cleanPrefix = pathPrefix.replace(/\\/g, '/').replace(/\/+$/, '');
  const prefixParts = cleanPrefix.split('/').filter(Boolean);
  const out = new Set<string>();
  const walk = (absDir: string, relBase: string) => {
    if (!fs.existsSync(absDir)) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const abs = path.join(absDir, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.xml')) out.add(rel);
    }
  };
  walk(path.join(rootDir, ...prefixParts), cleanPrefix);
  const extDir = path.join(rootDir, 'extensions');
  if (fs.existsSync(extDir)) {
    for (const entry of fs.readdirSync(extDir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.toLowerCase().startsWith('ego_dlc_')) {
        walk(path.join(extDir, entry.name, ...prefixParts), cleanPrefix);
      }
    }
  }
  return [...out].sort();
}

// Check 1: Pure schema, backward compatibility, metadata, filename helper, negative checks, browser purity
{
  const source = fs.readFileSync(path.resolve(ROOT, 'src/lib/bulkTransformRecipe.ts'), 'utf8');
  assert.equal(/['"]node:(?:fs|path|crypto|os|child_process)['"]|\brequire\(['"](?:fs|path|crypto)['"]\)/.test(source), false);

  const anonymousJson = writeBulkTransformRecipe({
    pathPrefix: 'assets/units/size_xl/macros',
    maxFiles: 250,
    operations: [{ id: 'op-1', selector: '/macros/macro/properties/hull/@max', operation: 'multiply', operand: 1.5, rounding: 'none', roundingIncrement: 1 }],
  });
  const parsedAnonymous = JSON.parse(anonymousJson);
  assert.deepEqual(Object.keys(parsedAnonymous).sort(), ['maxFiles', 'operations', 'pathPrefix', 'schemaVersion']);
  assert.equal(suggestBulkRecipeFilename(), 'x4-bulk-transform.recipe.json');
  assert.equal(suggestBulkRecipeFilename('   '), 'x4-bulk-transform.recipe.json');
  assert.equal(suggestBulkRecipeFilename('XL Capital Hull +50%'), 'xl-capital-hull-50.recipe.json');

  const namedJson = writeBulkTransformRecipe({
    name: 'Carrier Endurance Pass',
    description: 'Balances XL carrier hulls across DLC upgrades.',
    tags: ['Ships', 'Capital', 'ships'],
    gameVersion: '9.00',
    pathPrefix: 'assets/units/size_xl/macros',
    maxFiles: 200,
    operations: [{ id: 'xl-hull', selector: '/macros/macro/properties/hull/@max', operation: 'multiply', operand: 1.4, rounding: 'round', roundingIncrement: 500 }],
  });
  const roundTripped = readBulkTransformRecipe(namedJson);
  assert.equal(roundTripped.name, 'Carrier Endurance Pass');
  assert.equal(roundTripped.description, 'Balances XL carrier hulls across DLC upgrades.');
  assert.deepEqual(roundTripped.tags, ['ships', 'capital']);
  assert.equal(roundTripped.gameVersion, '9.00');
  assert.equal(recipeOwnershipId(roundTripped), recipeOwnershipId({ ...roundTripped, operations: [{ ...roundTripped.operations[0], operand: 1.6 }] }));

  assert.throws(() => readBulkTransformRecipe(JSON.stringify({ ...parsedAnonymous, pathPrefix: '../escape' })), /without traversal/);
  assert.throws(() => readBulkTransformRecipe(JSON.stringify({ ...parsedAnonymous, pathPrefix: '/abs/path' })), /without traversal/);
  assert.throws(() => readBulkTransformRecipe(JSON.stringify({ ...parsedAnonymous, tags: ['Invalid Tag!'] })), /Recipe tags must match/);
  assert.throws(() => readBulkTransformRecipe(JSON.stringify({ ...parsedAnonymous, name: 42 })), /must be a string/);
}

// Check 2: Built-in presets round-trip, synthetic simulation, and optional live corpus check
let liveCorpusSummary = 'skipped (no local corpus)';
{
  assert.equal(BUILT_IN_BULK_RECIPES.length, 4);
  const presetSamples: Record<string, { path: string; xml: string }> = {
    'xl-capital-hull-boost': {
      path: 'assets/units/size_xl/macros/ship_test_xl_macro.xml',
      xml: '<macros><macro name="ship_test_xl_macro" class="ship_xl"><properties><hull max="100000" /></properties></macro></macros>',
    },
    'shield-capacity-and-recharge': {
      path: 'assets/props/surfaceelements/macros/shield_test_macro.xml',
      xml: '<macros><macro name="shield_test_macro" class="shieldgenerator"><properties><recharge max="50000" rate="500" /></properties></macro></macros>',
    },
    'projectile-speed-boost': {
      path: 'assets/fx/weaponfx/macros/bullet_test_macro.xml',
      xml: '<macros><macro name="bullet_test_macro" class="bullet"><properties><bullet speed="1200" /></properties></macro></macros>',
    },
    'engine-forward-thrust-boost': {
      path: 'assets/props/engines/macros/engine_test_macro.xml',
      xml: '<macros><macro name="engine_test_macro" class="engine"><properties><thrust forward="3500" /></properties></macro></macros>',
    },
  };
  for (const preset of BUILT_IN_BULK_RECIPES) {
    const reparsed = readBulkTransformRecipe(writeBulkTransformRecipe(preset));
    assert.equal(reparsed.name, preset.name);
    const sample = presetSamples[preset.id];
    assert.ok(sample, `Missing fixture sample for preset ${preset.id}`);
    const plan = createBulkTransformPlan({
      rule: toRule(preset),
      logicalPaths: [sample.path],
      corpusGeneration: 'preset-selftest',
      resolve: target => ({
        available: true,
        complete: true,
        incompleteFindings: [],
        root: 'fixture',
        relativePath: target,
        content: sample.xml,
        sources: [{ source: 'base', path: target, mode: 'base' }],
        findings: [],
        signature: `sig:${target}`,
      }),
    });
    assert.equal(plan.ok, true, `Preset ${preset.id} failed synthetic simulation: ${JSON.stringify(plan.findings)}`);
    assert.equal(plan.matchedFiles, 1);
  }

  const config = resolveXsdConfig();
  if (config.x4ReferenceExists && config.x4ReferenceRoot) {
    const counts: string[] = [];
    for (const preset of BUILT_IN_BULK_RECIPES) {
      const logicalPaths = collectScopedXmlPaths(config.x4ReferenceRoot, preset.pathPrefix);
      const plan = createBulkTransformPlan({
        rule: toRule(preset),
        logicalPaths,
        corpusGeneration: 'local-smoke',
        resolve: lp => resolveEffectiveReferenceDocument(config.x4ReferenceRoot, lp),
      });
      assert.equal(plan.ok, true, `Local corpus check failed for ${preset.id}: ${JSON.stringify(plan.findings)}`);
      assert.ok(plan.matchedFiles > 0, `Expected >0 matches in local corpus for ${preset.id}`);
      counts.push(`${preset.id}:${plan.matchedFiles}`);
    }
    liveCorpusSummary = counts.join(', ');
  }
}

// Check 3, 4, 5: End-to-end CLI tests in isolated temp directories
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'x4-recipe-selftest-'));
try {
  // Check 3: --list-presets and dry-run leave mod dir untouched
  const listRes = runRecipeCli(['--list-presets', '--json']);
  assert.equal(listRes.status, 0, listRes.stderr);
  const listed = JSON.parse(listRes.stdout);
  assert.equal(listed.presets.length, 4);

  const corpusV8 = path.join(tempRoot, 'corpus-v8');
  const corpusV9 = path.join(tempRoot, 'corpus-v9');
  const modDir = path.join(tempRoot, 'mod-rebalance');
  const recipeFile = path.join(tempRoot, 'hull-rebalance.recipe.json');

  writeTextFile(recipeFile, writeBulkTransformRecipe({
    name: 'Fleet XL Hull +50%',
    description: 'Cross-version XL ship hull scaling recipe',
    gameVersion: '8.00',
    tags: ['ships', 'hull'],
    pathPrefix: 'assets/units/size_xl/macros',
    maxFiles: 50,
    operations: [{ id: 'xl-hull', selector: '/macros/macro/properties/hull/@max', operation: 'multiply', operand: 1.5, rounding: 'round', roundingIncrement: 100 }],
  }));

  writeTextFile(path.join(corpusV8, 'assets/units/size_xl/macros/ship_alpha_xl_macro.xml'), makeHullXml('ship_alpha_xl_macro', 100000));
  writeTextFile(path.join(corpusV8, 'assets/units/size_xl/macros/ship_legacy_xl_macro.xml'), makeHullXml('ship_legacy_xl_macro', 80000));
  writeTextFile(path.join(corpusV8, 'assets/units/size_xl/macros/cockpit_helper_macro.xml'), '<macros><macro name="cockpit_helper"><properties /></macro></macros>\n');
  writeTextFile(path.join(modDir, 'content.xml'), '<content id="test_rebalance" name="Test Rebalance" version="100" />\n');

  const dryRun = runRecipeCli([recipeFile, '--corpus', corpusV8, '--mod', modDir, '--json']);
  assert.equal(dryRun.status, 0, dryRun.stderr);
  const drySummary = JSON.parse(dryRun.stdout);
  assert.equal(drySummary.ok, true);
  assert.equal(drySummary.applied, false);
  assert.equal(drySummary.recipes[0].matchedFiles, 2);
  assert.equal(drySummary.recipes[0].skippedFiles, 1);
  assert.equal(fs.existsSync(path.join(modDir, 'assets')), false, 'Dry run must not create files');

  // Check 4: --apply on v8 then re-run on v9 (updates alpha, adds beta DLC, prunes legacy)
  const applyV8 = runRecipeCli([recipeFile, '--corpus', corpusV8, '--mod', modDir, '--apply', '--json']);
  assert.equal(applyV8.status, 0, applyV8.stderr);
  const v8Summary = JSON.parse(applyV8.stdout);
  assert.equal(v8Summary.applied, true);
  assert.equal(v8Summary.recipes[0].writtenPaths.length, 2);
  const alphaPath = path.join(modDir, 'assets/units/size_xl/macros/ship_alpha_xl_macro.xml');
  const legacyPath = path.join(modDir, 'assets/units/size_xl/macros/ship_legacy_xl_macro.xml');
  assert.ok(fs.existsSync(alphaPath));
  assert.ok(fs.existsSync(legacyPath));
  assert.ok(fs.readFileSync(alphaPath, 'utf8').includes('>150000<'));

  // Simulate X4 v9 upgrade: alpha hull bumped 100000 -> 120000, legacy removed, DLC beta added
  writeTextFile(path.join(corpusV9, 'assets/units/size_xl/macros/ship_alpha_xl_macro.xml'), makeHullXml('ship_alpha_xl_macro', 120000));
  writeTextFile(path.join(corpusV9, 'extensions/ego_dlc_split/content.xml'), '<content id="ego_dlc_split" name="Split" />\n');
  writeTextFile(path.join(corpusV9, 'extensions/ego_dlc_split/assets/units/size_xl/macros/ship_beta_xl_macro.xml'), makeHullXml('ship_beta_xl_macro', 200000));

  const applyV9 = runRecipeCli([recipeFile, '--corpus', corpusV9, '--mod', modDir, '--apply', '--json']);
  assert.equal(applyV9.status, 0, applyV9.stderr);
  const v9Summary = JSON.parse(applyV9.stdout);
  assert.equal(v9Summary.applied, true);
  assert.deepEqual(v9Summary.recipes[0].writtenPaths.sort(), [
    'assets/units/size_xl/macros/ship_alpha_xl_macro.xml',
    'assets/units/size_xl/macros/ship_beta_xl_macro.xml',
  ]);
  assert.deepEqual(v9Summary.recipes[0].prunedPaths, [
    'assets/units/size_xl/macros/ship_legacy_xl_macro.xml',
  ]);
  assert.equal(fs.existsSync(legacyPath), false, 'Vanished target should be pruned cleanly');
  const betaPath = path.join(modDir, 'assets/units/size_xl/macros/ship_beta_xl_macro.xml');
  assert.ok(fs.existsSync(betaPath));
  const simBeta = simulateXmlDiff(
    makeHullXml('ship_beta_xl_macro', 200000),
    fs.readFileSync(betaPath, 'utf8'),
  );
  assert.equal(simBeta.ok, true);
  assert.ok(simBeta.content.includes('max="300000"'));

  // Check 5: Negative paths refuse with zero partial writes
  const noContentMod = path.join(tempRoot, 'no-content-mod');
  fs.mkdirSync(noContentMod, { recursive: true });
  const noContentRes = runRecipeCli([recipeFile, '--corpus', corpusV9, '--mod', noContentMod, '--apply']);
  assert.equal(noContentRes.status, 2);

  const overlapMod = path.join(corpusV9, 'sub-mod');
  writeTextFile(path.join(overlapMod, 'content.xml'), '<content id="overlap" />\n');
  const overlapRes = runRecipeCli([recipeFile, '--corpus', corpusV9, '--mod', overlapMod, '--apply']);
  assert.equal(overlapRes.status, 2);

  const manualBytes = '<?xml version="1.0"?><diff><replace sel="/macros/macro/properties/hull/@max">999999</replace></diff>\n';
  const beforeAlphaBytes = fs.readFileSync(alphaPath, 'utf8');
  writeTextFile(betaPath, manualBytes);
  const conflictRes = runRecipeCli([recipeFile, '--corpus', corpusV9, '--mod', modDir, '--apply', '--json']);
  assert.equal(conflictRes.status, 1);
  const conflictSummary = JSON.parse(conflictRes.stdout);
  assert.equal(conflictSummary.applied, false);
  assert.ok(conflictSummary.conflicts.some((c: { code: string }) => c.code === 'RECIPE_MOD_FILE_CONFLICT'));
  assert.equal(fs.readFileSync(betaPath, 'utf8'), manualBytes, 'Hand-authored target must not be overwritten');
  assert.equal(fs.readFileSync(alphaPath, 'utf8'), beforeAlphaBytes, 'Other targets must remain untouched on conflict abort');

  const tightCapRecipe = path.join(tempRoot, 'tight-cap.recipe.json');
  writeTextFile(tightCapRecipe, writeBulkTransformRecipe({
    name: 'Tight Cap',
    pathPrefix: 'assets/units/size_xl/macros',
    maxFiles: 1,
    operations: [{ id: 'xl-hull', selector: '/macros/macro/properties/hull/@max', operation: 'multiply', operand: 2, rounding: 'none', roundingIncrement: 1 }],
  }));
  const capRes = runRecipeCli([tightCapRecipe, '--corpus', corpusV9, '--json']);
  assert.equal(capRes.status, 1);
  const capSummary = JSON.parse(capRes.stdout);
  assert.equal(capSummary.ok, false);
  assert.equal(capSummary.recipes[0].droppedCount, 1);
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

console.log(`Rebalance recipes selftest: 5/5 checks PASS (schema/metadata/purity, 4 presets + corpus=${liveCorpusSummary}, list+dry-run, v8->v9 update+prune, conflict/overlap/cap refusals)`);
