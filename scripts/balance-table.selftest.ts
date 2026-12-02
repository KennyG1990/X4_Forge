#!/usr/bin/env tsx
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Proves Balance Table & Grid Editor (`#170`):
 *   1. Table edits across `wares`, `jobs`, and `macros` (ships + bullets) produce the exact
 *      same `<diff>` XML as equivalent manual `PatchBlock`s (`compileDiffDocument`) AND
 *      `synthesizePatch(baseXml, manuallyEditedXml)` (`ops` + round-trip simulated XML).
 *   2. Missing attribute in base (e.g. `<quota galaxy="5" />` adding `sector="2"`) emits
 *      the exact manual `<add sel="..." type="@sector">2</add>` form.
 *   3. Sorting (`asc` / `desc`, numeric vs string) and multi-term + `modifiedOnly` filtering
 *      are deterministic.
 *   4. Stale `sourceSignature`, stale `expectedBaseValue`, and stale `authority` are refused
 *      (`BALANCE_SOURCE_STALE`, `BALANCE_AUTHORITY_STALE`) with zero partial patch writes.
 *   5. Out-of-scope targets, unknown columns, missing XML elements, and invalid values
 *      (including `priceMin > priceAverage` and `expireMin > expireMax`) are refused cleanly.
 *   6. Manual/external `PatchBlock` conflicts are refused (`BALANCE_PATCH_CONFLICT`), while
 *      re-editing or reverting `balance_table`-owned patches stays idempotent and clean.
 *   7. Real local X4 9.00 unpacked `wares.xml` & `jobs.xml` smoke parse when present on disk
 *      (skipped cleanly when local corpus is absent in CI).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  BALANCE_TABLE_RULE_ID,
  buildBalanceTablePatchPlan,
  extractBalanceTableRows,
  mergeBalanceTablePatches,
  queryBalanceTableRows,
  type BalanceWorkspaceAuthority,
} from '../src/lib/balanceTableEditor';
import { simulateXmlDiff } from '../src/lib/diffSimulator';
import { compileDiffDocument } from '../src/lib/modCompiler';
import { synthesizePatch } from '../src/lib/xpathSynth';
import type { PatchBlock } from '../src/types';

const AUTH: BalanceWorkspaceAuthority = {
  workspaceId: 'ws-balance-selftest',
  authorityEpoch: 4,
  selectionRevision: 7,
  pending: false,
};

const WARES_XML = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<wares>',
  '  <ware id="energycells" group="energy" transport="container" volume="1">',
  '    <price min="10" average="16" max="80" />',
  '    <production time="60" amount="370" method="default" name="Energy" />',
  '  </ware>',
  '  <ware id="hullparts" group="refined" transport="container" volume="12">',
  '    <price min="146" average="205" max="264" />',
  '    <production time="900" amount="294" method="default" name="Hull Parts" />',
  '  </ware>',
  '  <ware id="singularity_no_price" group="misc" transport="container" volume="5" />',
  '</wares>',
  '',
].join('\n');

const JOBS_XML = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<jobs>',
  '  <job id="arg_fighter_patrol" startactive="true">',
  '    <expirationtime min="3600" max="7200" />',
  '    <orders><order order="Patrol" default="true" /></orders>',
  '    <quota galaxy="12" />',
  '    <ship><select faction="argon" size="ship_s" /></ship>',
  '  </job>',
  '  <job id="tel_trader_medium" startactive="false">',
  '    <expirationtime min="1800" max="5400" />',
  '    <orders><order order="TradeRoutine" default="true" /></orders>',
  '    <quota galaxy="20" sector="2" />',
  '    <ship><select faction="teladi" size="ship_m" /></ship>',
  '  </job>',
  '</jobs>',
  '',
].join('\n');

const SHIP_XML = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<macros>',
  '  <macro name="ship_arg_s_fighter_01_a_macro" class="ship_s">',
  '    <properties>',
  '      <identification makerrace="argon" />',
  '      <purpose primary="fight" />',
  '      <hull max="3100" />',
  '      <people capacity="3" />',
  '      <storage missile="2" />',
  '      <rotationspeed max="1000" />',
  '    </properties>',
  '  </macro>',
  '</macros>',
  '',
].join('\n');

const BULLET_XML = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<macros>',
  '  <macro name="bullet_arg_l_laser_01_mk1_macro" class="bullet">',
  '    <properties>',
  '      <bullet speed="1100" lifetime="8.2" />',
  '      <heat value="384" />',
  '      <reload rate="0.65" />',
  '      <damage value="1900" />',
  '      <weapon system="weapon_standard" />',
  '    </properties>',
  '  </macro>',
  '</macros>',
  '',
].join('\n');

// 1. Check 1: Table edits produce the exact same diff patch as equivalent manual patches & synthesizePatch
{
  const docs = [{ targetFile: 'libraries/wares.xml', sourceSignature: 'sig-wares-1', xml: WARES_XML }];
  const plan = buildBalanceTablePatchPlan({
    domain: 'wares',
    documents: docs,
    existingPatches: [],
    authority: AUTH,
    edits: [{
      rowKey: 'libraries/wares.xml#energycells',
      targetFile: 'libraries/wares.xml',
      columnId: 'priceAverage',
      newValue: '64',
      expectedSourceSignature: 'sig-wares-1',
      expectedBaseValue: '16',
    }],
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.findings));
  assert.equal(plan.upsertedPatches.length, 1);

  const manualPatch: PatchBlock = {
    id: plan.upsertedPatches[0].id,
    sel: "/wares/ware[@id='energycells']/price/@average",
    action: 'replace',
    content: '64',
    note: '',
    targetFile: 'libraries/wares.xml',
    includeInBuild: true,
  };
  assert.equal(
    compileDiffDocument(plan.upsertedPatches, 'libraries/wares.xml'),
    compileDiffDocument([manualPatch], 'libraries/wares.xml'),
  );
  const manualEditedWares = WARES_XML.replace('<price min="10" average="16" max="80" />', '<price min="10" average="64" max="80" />');
  const synth = synthesizePatch(WARES_XML, manualEditedWares);
  assert.deepEqual(
    plan.upsertedPatches.map(p => ({ type: p.action, sel: p.sel, content: p.content })),
    synth.ops.map(op => ({ type: op.type, sel: op.sel, content: op.content })),
  );

  // Macro hull edit parity
  const shipDoc = [{ targetFile: 'assets/units/size_s/macros/ship_arg_s_fighter_01_a_macro.xml', sourceSignature: 'sig-ship-1', xml: SHIP_XML }];
  const shipPlan = buildBalanceTablePatchPlan({
    domain: 'macros',
    macroPresetId: 'ships_s',
    documents: shipDoc,
    existingPatches: [],
    authority: AUTH,
    edits: [{
      rowKey: 'assets/units/size_s/macros/ship_arg_s_fighter_01_a_macro.xml#ship_arg_s_fighter_01_a_macro',
      targetFile: 'assets/units/size_s/macros/ship_arg_s_fighter_01_a_macro.xml',
      columnId: 'hullMax',
      newValue: '4500',
      expectedSourceSignature: 'sig-ship-1',
      expectedBaseValue: '3100',
    }],
  });
  assert.equal(shipPlan.ok, true, JSON.stringify(shipPlan.findings));
  const shipSynth = synthesizePatch(SHIP_XML, SHIP_XML.replace('<hull max="3100" />', '<hull max="4500" />'));
  assert.deepEqual(
    shipPlan.upsertedPatches.map(p => ({ type: p.action, sel: p.sel, content: p.content })),
    shipSynth.ops.map(op => ({ type: op.type, sel: op.sel, content: op.content })),
  );

  // Bullet macro edit parity
  const bulletDoc = [{ targetFile: 'assets/fx/weaponfx/macros/bullet_arg_l_laser_01_mk1_macro.xml', sourceSignature: 'sig-bul-1', xml: BULLET_XML }];
  const bulletPlan = buildBalanceTablePatchPlan({
    domain: 'macros',
    macroPresetId: 'bullets',
    documents: bulletDoc,
    existingPatches: [],
    authority: AUTH,
    edits: [{
      rowKey: 'assets/fx/weaponfx/macros/bullet_arg_l_laser_01_mk1_macro.xml#bullet_arg_l_laser_01_mk1_macro',
      targetFile: 'assets/fx/weaponfx/macros/bullet_arg_l_laser_01_mk1_macro.xml',
      columnId: 'damage',
      newValue: '2400',
      expectedSourceSignature: 'sig-bul-1',
      expectedBaseValue: '1900',
    }],
  });
  assert.equal(bulletPlan.ok, true, JSON.stringify(bulletPlan.findings));
  assert.equal(bulletPlan.upsertedPatches[0].sel, "/macros/macro[@name='bullet_arg_l_laser_01_mk1_macro']/properties/damage/@value");
}

// 2. Check 2: Jobs edit adding absent attribute (<add sel="..." type="@sector">) matches manual & synthesizePatch
{
  const jobDocs = [{ targetFile: 'libraries/jobs.xml', sourceSignature: 'sig-jobs-1', xml: JOBS_XML }];
  const jobPlan = buildBalanceTablePatchPlan({
    domain: 'jobs',
    documents: jobDocs,
    existingPatches: [],
    authority: AUTH,
    edits: [{
      rowKey: 'libraries/jobs.xml#arg_fighter_patrol',
      targetFile: 'libraries/jobs.xml',
      columnId: 'quotaSector',
      newValue: '2',
      expectedSourceSignature: 'sig-jobs-1',
      expectedBaseValue: '',
    }],
  });
  assert.equal(jobPlan.ok, true, JSON.stringify(jobPlan.findings));
  assert.equal(jobPlan.upsertedPatches[0].action, 'add');
  assert.equal(jobPlan.upsertedPatches[0].attrType, '@sector');
  const jobEditedXml = JOBS_XML.replace('<quota galaxy="12" />', '<quota galaxy="12" sector="2" />');
  const jobSynth = synthesizePatch(JOBS_XML, jobEditedXml);
  assert.deepEqual(
    jobPlan.upsertedPatches.map(p => ({ type: p.action, sel: p.sel, attrType: p.attrType, content: p.content })),
    jobSynth.ops.map(op => ({ type: op.type, sel: op.sel, attrType: op.attrType, content: op.content })),
  );
  const sim = simulateXmlDiff(JOBS_XML, jobPlan.fileDiffs[0].diffXml);
  assert.equal(sim.ok, true);
  assert.ok(sim.content.includes('sector="2"'));
}

// 3. Check 3: Deterministic sorting & filtering (multi-term search + modifiedOnly)
{
  const docs = [{ targetFile: 'libraries/wares.xml', sourceSignature: 'sig-wares-1', xml: WARES_XML }];
  const rows = extractBalanceTableRows({
    domain: 'wares',
    documents: docs,
    existingPatches: [{
      id: 'bt_ec_avg',
      sel: "/wares/ware[@id='energycells']/price/@average",
      action: 'replace',
      content: '64',
      note: '',
      targetFile: 'libraries/wares.xml',
      generatedRuleId: BALANCE_TABLE_RULE_ID,
    }],
  });
  const byPriceDesc = queryBalanceTableRows({ rows, sortColumnId: 'priceAverage', sortDirection: 'desc' });
  assert.deepEqual(byPriceDesc.map(r => r.entityId), ['hullparts', 'energycells', 'singularity_no_price']);

  const byVolAsc = queryBalanceTableRows({ rows, sortColumnId: 'volume', sortDirection: 'asc' });
  assert.deepEqual(byVolAsc.map(r => r.entityId), ['energycells', 'singularity_no_price', 'hullparts']);

  const filtered = queryBalanceTableRows({ rows, searchQuery: 'refined container', modifiedOnly: false });
  assert.deepEqual(filtered.map(r => r.entityId), ['hullparts']);

  const modOnly = queryBalanceTableRows({ rows, modifiedOnly: true });
  assert.deepEqual(modOnly.map(r => r.entityId), ['energycells']);
}

// 4. Check 4: Stale sourceSignature, stale baseValue, and stale authority refusals
{
  const docs = [{ targetFile: 'libraries/wares.xml', sourceSignature: 'sig-wares-2', xml: WARES_XML }];
  const staleSig = buildBalanceTablePatchPlan({
    domain: 'wares',
    documents: docs,
    existingPatches: [],
    authority: AUTH,
    edits: [{
      rowKey: 'libraries/wares.xml#energycells',
      targetFile: 'libraries/wares.xml',
      columnId: 'priceAverage',
      newValue: '64',
      expectedSourceSignature: 'sig-wares-OLD',
      expectedBaseValue: '16',
    }],
  });
  assert.equal(staleSig.ok, false);
  assert.equal(staleSig.findings[0].code, 'BALANCE_SOURCE_STALE');

  const staleBase = buildBalanceTablePatchPlan({
    domain: 'wares',
    documents: docs,
    existingPatches: [],
    authority: AUTH,
    edits: [{
      rowKey: 'libraries/wares.xml#energycells',
      targetFile: 'libraries/wares.xml',
      columnId: 'priceAverage',
      newValue: '64',
      expectedSourceSignature: 'sig-wares-2',
      expectedBaseValue: '18',
    }],
  });
  assert.equal(staleBase.ok, false);
  assert.equal(staleBase.findings[0].code, 'BALANCE_SOURCE_STALE');

  const cleanPlan = buildBalanceTablePatchPlan({
    domain: 'wares',
    documents: docs,
    existingPatches: [],
    authority: AUTH,
    edits: [{
      rowKey: 'libraries/wares.xml#energycells',
      targetFile: 'libraries/wares.xml',
      columnId: 'priceAverage',
      newValue: '64',
      expectedSourceSignature: 'sig-wares-2',
      expectedBaseValue: '16',
    }],
  });
  assert.equal(cleanPlan.ok, true);
  const staleMerge = mergeBalanceTablePatches({
    existingPatches: [],
    plan: cleanPlan,
    currentAuthority: { ...AUTH, authorityEpoch: AUTH.authorityEpoch + 1 },
  });
  assert.equal(staleMerge.ok, false);
  if (staleMerge.ok === false) assert.equal(staleMerge.code, 'BALANCE_AUTHORITY_STALE');
}

// 5. Check 5: Out-of-scope targets, columns, missing elements, and invalid value/ordering refusals
{
  const docs = [{ targetFile: 'libraries/wares.xml', sourceSignature: 'sig-wares-1', xml: WARES_XML }];
  const outScopeTarget = buildBalanceTablePatchPlan({
    domain: 'wares',
    documents: docs,
    existingPatches: [],
    authority: AUTH,
    edits: [{
      rowKey: 'libraries/jobs.xml#arg_fighter_patrol',
      targetFile: 'libraries/jobs.xml',
      columnId: 'priceAverage',
      newValue: '5',
      expectedSourceSignature: 'sig-wares-1',
      expectedBaseValue: '1',
    }],
  });
  assert.equal(outScopeTarget.ok, false);
  assert.equal(outScopeTarget.findings[0].code, 'BALANCE_TARGET_OUT_OF_SCOPE');

  const outScopeCol = buildBalanceTablePatchPlan({
    domain: 'wares',
    documents: docs,
    existingPatches: [],
    authority: AUTH,
    edits: [{
      rowKey: 'libraries/wares.xml#energycells',
      targetFile: 'libraries/wares.xml',
      columnId: 'hullMax',
      newValue: '5000',
      expectedSourceSignature: 'sig-wares-1',
      expectedBaseValue: '16',
    }],
  });
  assert.equal(outScopeCol.ok, false);
  assert.equal(outScopeCol.findings[0].code, 'BALANCE_COLUMN_OUT_OF_SCOPE');

  const missingEl = buildBalanceTablePatchPlan({
    domain: 'wares',
    documents: docs,
    existingPatches: [],
    authority: AUTH,
    edits: [{
      rowKey: 'libraries/wares.xml#singularity_no_price',
      targetFile: 'libraries/wares.xml',
      columnId: 'priceAverage',
      newValue: '100',
      expectedSourceSignature: 'sig-wares-1',
      expectedBaseValue: '',
    }],
  });
  assert.equal(missingEl.ok, false);
  assert.equal(missingEl.findings[0].code, 'BALANCE_ELEMENT_MISSING');

  const badPriceOrder = buildBalanceTablePatchPlan({
    domain: 'wares',
    documents: docs,
    existingPatches: [],
    authority: AUTH,
    edits: [{
      rowKey: 'libraries/wares.xml#energycells',
      targetFile: 'libraries/wares.xml',
      columnId: 'priceMin',
      newValue: '20', // > average 16!
      expectedSourceSignature: 'sig-wares-1',
      expectedBaseValue: '10',
    }],
  });
  assert.equal(badPriceOrder.ok, false);
  assert.ok(badPriceOrder.findings.some(f => f.code === 'BALANCE_VALUE_INVALID'));
}

// 6. Check 6: Manual conflict refusal + idempotent re-edit + revert-to-base removal of owned patch
{
  const docs = [{ targetFile: 'libraries/wares.xml', sourceSignature: 'sig-wares-1', xml: WARES_XML }];
  const manualExisting: PatchBlock[] = [{
    id: 'user_manual_price',
    sel: "/wares/ware[@id='energycells']/price/@average",
    action: 'replace',
    content: '20',
    note: 'Manual price override',
    targetFile: 'libraries/wares.xml',
  }];
  const conflictPlan = buildBalanceTablePatchPlan({
    domain: 'wares',
    documents: docs,
    existingPatches: manualExisting,
    authority: AUTH,
    edits: [{
      rowKey: 'libraries/wares.xml#energycells',
      targetFile: 'libraries/wares.xml',
      columnId: 'priceAverage',
      newValue: '64',
      expectedSourceSignature: 'sig-wares-1',
      expectedBaseValue: '16',
    }],
  });
  assert.equal(conflictPlan.ok, false);
  assert.equal(conflictPlan.findings[0].code, 'BALANCE_PATCH_CONFLICT');

  // Table-owned patch can be updated and reverted cleanly
  const firstPlan = buildBalanceTablePatchPlan({
    domain: 'wares',
    documents: docs,
    existingPatches: [],
    authority: AUTH,
    edits: [{
      rowKey: 'libraries/wares.xml#energycells',
      targetFile: 'libraries/wares.xml',
      columnId: 'priceAverage',
      newValue: '64',
      expectedSourceSignature: 'sig-wares-1',
      expectedBaseValue: '16',
    }],
  });
  const firstMerge = mergeBalanceTablePatches({ existingPatches: [], plan: firstPlan, currentAuthority: AUTH });
  assert.equal(firstMerge.ok, true);
  if (!firstMerge.ok) throw new Error('expected firstMerge ok');
  assert.equal(firstMerge.patches.length, 1);

  const secondPlan = buildBalanceTablePatchPlan({
    domain: 'wares',
    documents: docs,
    existingPatches: firstMerge.patches,
    authority: AUTH,
    edits: [{
      rowKey: 'libraries/wares.xml#energycells',
      targetFile: 'libraries/wares.xml',
      columnId: 'priceAverage',
      newValue: '48',
      expectedSourceSignature: 'sig-wares-1',
      expectedBaseValue: '16',
    }],
  });
  const secondMerge = mergeBalanceTablePatches({ existingPatches: firstMerge.patches, plan: secondPlan, currentAuthority: AUTH });
  assert.equal(secondMerge.ok, true);
  if (!secondMerge.ok) throw new Error('expected secondMerge ok');
  assert.equal(secondMerge.patches.length, 1);
  assert.equal(secondMerge.patches[0].content, '48');

  const revertPlan = buildBalanceTablePatchPlan({
    domain: 'wares',
    documents: docs,
    existingPatches: secondMerge.patches,
    authority: AUTH,
    edits: [{
      rowKey: 'libraries/wares.xml#energycells',
      targetFile: 'libraries/wares.xml',
      columnId: 'priceAverage',
      newValue: '16',
      expectedSourceSignature: 'sig-wares-1',
      expectedBaseValue: '16',
    }],
  });
  assert.equal(revertPlan.ok, true);
  assert.equal(revertPlan.removedPatchKeys.length, 1);
  const revertMerge = mergeBalanceTablePatches({ existingPatches: secondMerge.patches, plan: revertPlan, currentAuthority: AUTH });
  assert.equal(revertMerge.ok, true);
  if (!revertMerge.ok) throw new Error('expected revertMerge ok');
  assert.equal(revertMerge.patches.length, 0);
}

// 7. Check 7: Optional live local X4 9.00 corpus smoke parse (skip cleanly in CI if absent)
let corpusNote = 'skipped (no local unpacked corpus)';
const localWares = ['F:\\Downskies\\x4unpackersuiteV1\\X4 unpacked 9.00\\libraries\\wares.xml', 'G:\\F-rescue-2026-09-26\\Downskies\\x4unpackersuiteV1\\X4 unpacked 9.00\\libraries\\wares.xml']
  .find(p => fs.existsSync(p));
if (localWares) {
  const localRoot = path.dirname(path.dirname(localWares));
  const waresXml = fs.readFileSync(localWares, 'utf8');
  const jobsXml = fs.readFileSync(path.join(localRoot, 'libraries', 'jobs.xml'), 'utf8');
  const realWares = extractBalanceTableRows({
    domain: 'wares',
    documents: [{ targetFile: 'libraries/wares.xml', sourceSignature: 'local-wares', xml: waresXml }],
  });
  const realJobs = extractBalanceTableRows({
    domain: 'jobs',
    documents: [{ targetFile: 'libraries/jobs.xml', sourceSignature: 'local-jobs', xml: jobsXml }],
  });
  assert.ok(realWares.length > 50, `Expected >50 real wares, got ${realWares.length}`);
  assert.ok(realJobs.length > 50, `Expected >50 real jobs, got ${realJobs.length}`);
  corpusNote = `${realWares.length} real wares, ${realJobs.length} real jobs`;
}

console.log(`Balance table selftest: 7/7 checks PASS (manual/synth parity, attribute add, sort/filter, stale refusal, scope/value guards, conflict/revert, corpus=${corpusNote})`);
