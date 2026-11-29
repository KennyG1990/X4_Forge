import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import DeployValidationSummary from '../src/components/DeployValidationSummary';
import { deployReviewView, deployValidationLabel, prepareDeployReview, type DeployReviewData } from '../src/lib/deployClient';
import { parseCatManifest, writeCatDatCatalogs } from '../src/lib/x4CatDat';
import { previewLuaRegistrationChange } from '../src/server/deployLuaRegistration';
import { previewDeployReloadAdvisory } from '../src/server/deployReloadComparison';
import { installedLuaBootCoverage } from '../src/server/installedLuaBootCoverage';
import type { DeploymentSnapshot } from '../src/server/deploymentSnapshot';
import { readX4MenuLuaPaths } from '../src/lib/x4UiSourceBundle';
import type { DeployReloadAdvisory } from '../src/lib/deployReloadAdvisory';

const fixtures=JSON.parse(fs.readFileSync('tests/fixtures/forge-regression/deploy-responses.json','utf8'));
const checks:string[]=[];
function check(name:string,fn:()=>void){fn();checks.push(name);}
check('actual-clean-green',()=>{const v=deployReviewView(fixtures.clean);assert.equal(v.tone,'clean');assert.equal(v.clean,true);assert.equal(v.confirmed,true);});
check('actual-warning-amber',()=>{const v=deployReviewView(fixtures.warnings);assert.equal(v.tone,'qualified');assert.equal(v.counts!.unacceptedWarnings,1);assert.match(v.title,/outstanding findings/);});
check('actual-accepted-still-qualified',()=>{const v=deployReviewView(fixtures.accepted);assert.equal(v.clean,false);assert.equal(v.counts!.acceptedWarnings,1);assert.match(v.title,/accepted findings/);assert.match(v.countText,/Accepted: 0 errors, 1 warnings/);});
check('new-warning-stands-out',()=>{const v=deployReviewView(fixtures.mixed);assert.equal(v.counts!.acceptedWarnings,1);assert.equal(v.counts!.unacceptedWarnings,1);assert.match(v.title,/outstanding findings/);});
check('actual-incomplete-qualified',()=>{const v=deployReviewView(fixtures.incomplete);assert.equal(v.tone,'qualified');assert.ok(v.counts!.unavailableChecks>0);assert.match(v.title,/incomplete checks/);});
check('preview-is-not-deployment',()=>{const v=deployReviewView(fixtures.proposed);assert.equal(v.confirmed,false);assert.equal(v.preview,true);assert.match(v.title,/not deployed/);assert.match(v.countText,/Proposed acceptance/);});
check('missing-bytes-not-verified',()=>{const v=deployReviewView({...fixtures.clean,bytesConfirmed:undefined});assert.equal(v.tone,'qualified');assert.match(v.title,/bytes unconfirmed/);});
check('failed-cannot-be-green',()=>{const v=deployReviewView({...fixtures.clean,ok:false});assert.equal(v.tone,'error');assert.equal(v.confirmed,false);});
check('missing-validation-not-clean',()=>{const v=deployReviewView({...fixtures.clean,validation:undefined});assert.equal(v.clean,false);assert.equal(v.counts,null);assert.match(v.validationText,/unavailable/);});
check('missing-counts-not-zero',()=>{const p=structuredClone(fixtures.clean);delete p.validation.review.counts;const v=deployReviewView(p);assert.equal(v.clean,false);assert.equal(v.counts,null);assert.match(v.countText,/unavailable/);});
check('contradictory-clean-counts-not-green',()=>{const p=structuredClone(fixtures.clean);p.validation.review.counts.unacceptedWarnings=1;assert.equal(deployReviewView(p).clean,false);});
for(const invalid of [-1,0.5,NaN,Infinity,'0',null])check('invalid-count-'+String(invalid),()=>{const p=structuredClone(fixtures.clean);p.validation.review.counts.unacceptedWarnings=invalid;assert.equal(deployReviewView(p).counts,null);assert.equal(deployReviewView(p).clean,false);});
check('proposed-approval-not-recorded',()=>{const p=structuredClone(fixtures.accepted);p.validation.review.status='proposed';assert.match(deployReviewView(p).title,/approvals unconfirmed/);assert.match(deployReviewView(p).countText,/Proposed/);});
check('unknown-approval-status-not-recorded',()=>{const p=structuredClone(fixtures.accepted);delete p.validation.review.status;assert.match(deployReviewView(p).title,/approvals unconfirmed/);assert.match(deployReviewView(p).countText,/Acceptance reported/);});
check('readable-shared-labels',()=>{for(const p of Object.values(fixtures) as DeployReviewData[]){const s=deployValidationLabel(p);assert.ok(!s.includes('accepted-findings'));assert.ok(!s.includes('incomplete-checks'));}});
check('lua-registration-notice-shows-paths-and-qualified-restart', () => {
  const html = renderToStaticMarkup(createElement(DeployValidationSummary, { result: {
    ...fixtures.clean, effect: { luaRegistration: {
      status: 'added', addedCount: 2, addedPaths: ['ui/late.lua'], restartMayBeRequired: true,
    } },
  } }));
  assert.match(html, /may require a full X4 restart/);
  assert.match(html, /ui\/late\.lua/);
  assert.match(html, /Plus 1 more\./);
});
check('unavailable-registration-comparison-stays-neutral', () => {
  const html = renderToStaticMarkup(createElement(DeployValidationSummary, { result: {
    ...fixtures.proposed, effect: { luaRegistration: { status: 'unavailable', detail: 'Comparison unavailable.' } },
  } }));
  assert.match(html, /Comparison unavailable\./);
  assert.doesNotMatch(html, /may require a full X4 restart/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(DeployValidationSummary, { result: fixtures.clean })), /deploy-lua-registration-notice/);
});
check('registration-comparison-distinguishes-empty-and-invalid', () => {
  const menu = (children: string, environment = 'menus') =>
    `<addon name="qa"><environment type="${environment}">${children}</environment></addon>`;
  assert.deepEqual([...readX4MenuLuaPaths(menu('<dependency name="helper"/><savedvariable name="state" storage="savegame"/>'), true)!], []);
  assert.deepEqual([...readX4MenuLuaPaths(menu('<file name="ui/late.lua"/>'), true)!], ['ui/late.lua']);
  assert.equal(readX4MenuLuaPaths(menu('<file name="../bad.lua"/>'), true), null);
  assert.equal(readX4MenuLuaPaths(menu('<file name="ui/late.lua"/>', 'savegame'), true), null);
  assert.equal(readX4MenuLuaPaths(menu('<dependency name="helper"><file name="ui/nested.lua"/></dependency>'), true), null);
});
check('strict-catalog-comparison-refuses-unparseable-index-rows', () => {
  const index = `ui.xml 12 0 ${'a'.repeat(32)}\ncorrupt row\n`;
  assert.equal(parseCatManifest(index).length, 1);
  assert.throws(() => parseCatManifest(index, { strict: true }), /malformed entry/);
  for (const name of ['../ui.xml', './ui.xml', '/ui.xml', 'C:ui.xml']) {
    assert.throws(() => parseCatManifest(`${name} 12 0 ${'a'.repeat(32)}`, { strict: true }), /unsafe entry path/);
  }
});
check('installed Lua advisory and boot coverage compare both file preferences', () => {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'x4-lua-source-preference-'));
  try {
    const target = path.join(root, 'mixed');
    const ui = (file: string) => `<addon name="fixture"><environment type="menus"><file name="${file}"/></environment></addon>`;
    const next = ui('ui/planned.lua');
    const packed = ui('ui/packed.lua');
    const snapshot = {
      plan: { entries: [{ path: 'ui.xml', size: Buffer.byteLength(next) }] },
      files: [{ path: 'ui.xml', content: next }],
      manifest: { format: 'loose' },
    } as DeploymentSnapshot;

    const first = previewLuaRegistrationChange(snapshot, path.join(root, 'first-install'), []);
    assert.equal(first?.status, 'added');
    const built = writeCatDatCatalogs([{ name: 'ui.xml', size: Buffer.byteLength(packed), content: packed }], target);
    assert.ok(built.ok, built.errors.join('\n'));
    fs.writeFileSync(path.join(target, 'ui.xml'), next);
    const conflict = previewLuaRegistrationChange(snapshot, target, []);
    assert.equal(conflict?.status, 'unavailable');
    assert.match(conflict?.status === 'unavailable' ? conflict.detail : '', /loose and packed/i);

    fs.writeFileSync(path.join(target, 'content.xml'), '<content id="mixed"/>');
    fs.writeFileSync(path.join(target, 'forge-lua-boot.json'), JSON.stringify({ version: 1, files: ['ui/planned.lua'] }));
    const boot = installedLuaBootCoverage({ extensionsRoot: root, target, modId: 'mixed', logPath: '' });
    assert.equal(boot?.status, 'window-unavailable');
    assert.equal(boot?.missing, null);
    assert.match(boot && 'detail' in boot ? boot.detail : '', /loose and packed/i);

    fs.writeFileSync(path.join(target, 'ui.xml'), ui('ui/loose.lua'));
    const common = previewLuaRegistrationChange(snapshot, target, []);
    assert.deepEqual(common?.status === 'added' ? common.addedPaths : null, ['ui/planned.lua']);

    const empty = path.join(root, 'empty_manifest');
    const emptyCatalog = writeCatDatCatalogs([
      { name: 'forge-lua-boot.json', size: 0, content: '', timestamp: 5 },
    ], empty);
    assert.ok(emptyCatalog.ok, emptyCatalog.errors.join('\n'));
    fs.writeFileSync(path.join(empty, 'content.xml'), '<content id="empty_manifest"/>');
    const invalidBoot = installedLuaBootCoverage({ extensionsRoot: root, target: empty, modId: 'empty_manifest', logPath: '' });
    assert.equal(invalidBoot?.status, 'invalid-manifest');
  } finally {
    const owned = fs.realpathSync.native(root);
    assert.equal(path.dirname(owned), parent);
    assert.equal(owned, root);
    fs.rmSync(owned, { recursive: true });
  }
});
check('review-freezes-serialized-body-and-destination', () => {
  const request = { workspace: { name: 'Reviewed workspace', description: 'Exact draft' },
    allowStaleOverwrite: true, allowErrors: ['reviewed-error'], allowWarnings: ['reviewed-warning'], dryRun: true };
  const preview = { dryRun: true, targetRoot: 'C:/owned-scratch/game/extensions/reviewed', modId: 'reviewed',
    sourceHash: 'a'.repeat(64), artifactHash: 'b'.repeat(64), bindingHash: 'c'.repeat(64), targetFingerprint: 'd'.repeat(64) };
  const body = JSON.stringify(request);
  const review = prepareDeployReview(body, preview);
  const expected = { ...JSON.parse(body), dryRun: false, expectedModId: 'reviewed', expectedSourceHash: 'a'.repeat(64),
    expectedArtifactHash: 'b'.repeat(64), expectedBindingHash: 'c'.repeat(64), expectedTargetFingerprint: 'd'.repeat(64) };
  assert.equal(review.destination, preview.targetRoot);
  assert.equal(review.applyBody, JSON.stringify(expected));
  assert.deepEqual(JSON.parse(review.applyBody), expected);
  request.workspace.description = 'Later unreviewed draft';
  request.allowErrors.push('later-error');
  preview.targetRoot = 'C:/different-destination';
  preview.bindingHash = 'e'.repeat(64);
  assert.equal(review.destination, 'C:/owned-scratch/game/extensions/reviewed');
  assert.equal(review.applyBody, JSON.stringify(expected));
});
check('review-refuses-invalid-preview-or-destination', () => {
  const preview = { dryRun: true, targetRoot: 'C:/owned-scratch/game/extensions/reviewed', modId: 'reviewed',
    sourceHash: 'a'.repeat(64), artifactHash: 'b'.repeat(64), bindingHash: 'c'.repeat(64), targetFingerprint: 'absent' };
  for (const dryRun of [undefined, false, 'true', 1]) {
    assert.throws(() => prepareDeployReview('{}', { ...preview, dryRun }), /exact X4 install destination/);
  }
  for (const targetRoot of [undefined, null, '', ' \t ', 42]) {
    assert.throws(() => prepareDeployReview('{}', { ...preview, targetRoot }), /exact X4 install destination/);
  }
  assert.equal(JSON.parse(prepareDeployReview('{}', preview).applyBody).expectedTargetFingerprint, 'absent');
});
check('review-refuses-missing-or-invalid-binding-identities', () => {
  const preview = { dryRun: true, targetRoot: 'C:/owned-scratch/game/extensions/reviewed', modId: 'reviewed',
    sourceHash: 'a'.repeat(64), artifactHash: 'b'.repeat(64), bindingHash: 'c'.repeat(64), targetFingerprint: 'd'.repeat(64) };
  for (const key of ['modId', 'sourceHash', 'artifactHash', 'bindingHash', 'targetFingerprint']) {
    for (const value of [undefined, '', 7]) {
      assert.throws(() => prepareDeployReview('{}', { ...preview, [key]: value }), /deploy identity/);
    }
  }
  for (const key of ['sourceHash', 'artifactHash', 'bindingHash', 'targetFingerprint']) {
    for (const value of ['a'.repeat(63), 'g'.repeat(64)]) {
      assert.throws(() => prepareDeployReview('{}', { ...preview, [key]: value }), /deploy identity/);
    }
  }
  assert.throws(() => prepareDeployReview('{broken', preview), SyntaxError);
});
check('failed-response-with-committed-receipt-stays-qualified', () => {
  const result: DeployReviewData = { ...fixtures.clean, ok: false,
    deployRecord: { id: 'receipt-committed-before-response-failure', status: 'committed' } };
  const view = deployReviewView(result);
  assert.equal(view.title, 'Deployment committed — verify receipt');
  assert.equal(view.tone, 'qualified');
  assert.equal(view.confirmed, false);
  assert.equal(view.preview, false);
  const html = renderToStaticMarkup(createElement(DeployValidationSummary, { result }));
  assert.match(html, /Deployment committed — verify receipt/);
  assert.doesNotMatch(html, /Deployment failed/);
  assert.equal(deployReviewView({ ...result, deployRecord: { status: 'prepared' } }).tone, 'error');
  const preview = deployReviewView({ ...result, dryRun: true });
  assert.equal(preview.title, 'Preview — not deployed');
  assert.equal(preview.confirmed, false);
});
check('deploy-reload-advisory-classifies-disk-scenarios', () => {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'x4-reload-advisory-'));
  try {
    const target = path.join(root, 'mod_alpha');
    fs.mkdirSync(path.join(target, 'md'), { recursive: true });
    fs.mkdirSync(path.join(target, 'ui'), { recursive: true });

    const baseMd = '<mdscript name="qa"><cues><cue name="ParentA"><cues><cue name="Worker"/></cues></cue><cue name="ParentB"/></cues></mdscript>';
    const baseLua = 'DebugError("v1")';
    const baseUiXml = '<addon name="qa"><environment type="menus"><file name="ui/panel.lua"/></environment></addon>';

    fs.writeFileSync(path.join(target, 'md', 'qa.xml'), baseMd);
    fs.writeFileSync(path.join(target, 'ui', 'panel.lua'), baseLua);
    fs.writeFileSync(path.join(target, 'ui.xml'), baseUiXml);

    const makeSnap = (files: Array<{ path: string; content: string }>) => ({
      plan: { entries: files.map(f => ({ path: f.path, size: Buffer.byteLength(f.content) })) },
      files,
      manifest: { format: 'loose' as const },
    });
    const baseEffect = { added: [], overwritten: [], deleted: [], preserved: [] };

    // (a) Lua-only byte edit -> /reloadui
    const luaOnlySnap = makeSnap([
      { path: 'md/qa.xml', content: baseMd },
      { path: 'ui/panel.lua', content: 'DebugError("v2")' },
      { path: 'ui.xml', content: baseUiXml },
    ]);
    const luaRegA = previewLuaRegistrationChange(luaOnlySnap as DeploymentSnapshot, target, []);
    const resA = previewDeployReloadAdvisory(luaOnlySnap, target, baseEffect, luaRegA);
    assert.equal(resA.status, 'classified');
    if (resA.status === 'classified') {
      assert.equal(resA.action, 'reloadui');
      assert.deepEqual(resA.commands, ['/reloadui']);
      assert.equal(resA.changedCounts.md, 0);
      assert.equal(resA.changedCounts.lua, 1);
    }

    // (b) Existing MD cue edit (unchanged parent) -> /refreshmd
    const mdEdit = '<mdscript name="qa"><cues><cue name="ParentA"><actions><debug_text text="\'v2\'"/></actions><cues><cue name="Worker"/></cues></cue><cue name="ParentB"/></cues></mdscript>';
    const mdOnlySnap = makeSnap([
      { path: 'md/qa.xml', content: mdEdit },
      { path: 'ui/panel.lua', content: baseLua },
      { path: 'ui.xml', content: baseUiXml },
    ]);
    const resB = previewDeployReloadAdvisory(mdOnlySnap, target, baseEffect, previewLuaRegistrationChange(mdOnlySnap as DeploymentSnapshot, target, []));
    assert.equal(resB.status, 'classified');
    if (resB.status === 'classified') {
      assert.equal(resB.action, 'refreshmd');
      assert.deepEqual(resB.commands, ['/refreshmd']);
      assert.equal(resB.cueParentRestructures.length, 0);
    }

    // (c) New ui.xml Lua file added -> reloadui_or_restart + needsExtraReloadUiAfterLoad
    const expandedUiXml = '<addon name="qa"><environment type="menus"><file name="ui/panel.lua"/><file name="ui/new_panel.lua"/></environment></addon>';
    const newLuaSnap = makeSnap([
      { path: 'md/qa.xml', content: baseMd },
      { path: 'ui/panel.lua', content: baseLua },
      { path: 'ui/new_panel.lua', content: 'DebugError("new")' },
      { path: 'ui.xml', content: expandedUiXml },
    ]);
    const luaRegC = previewLuaRegistrationChange(newLuaSnap as DeploymentSnapshot, target, []);
    const resC = previewDeployReloadAdvisory(newLuaSnap, target, { ...baseEffect, added: [{ path: 'ui/new_panel.lua', bytes: 17 }] }, luaRegC);
    assert.equal(resC.status, 'classified');
    if (resC.status === 'classified') {
      assert.equal(resC.action, 'reloadui_or_restart');
      assert.equal(resC.needsExtraReloadUiAfterLoad, true);
      assert.deepEqual(resC.addedLuaRegistrations, ['ui/new_panel.lua']);
    }

    // (d) Cue parent moved (ParentA -> ParentB) -> savegame_load
    const movedMd = '<mdscript name="qa"><cues><cue name="ParentA"/><cue name="ParentB"><cues><cue name="Worker"/></cues></cue></cues></mdscript>';
    const movedSnap = makeSnap([
      { path: 'md/qa.xml', content: movedMd },
      { path: 'ui/panel.lua', content: baseLua },
      { path: 'ui.xml', content: baseUiXml },
    ]);
    const resD = previewDeployReloadAdvisory(movedSnap, target, baseEffect, previewLuaRegistrationChange(movedSnap as DeploymentSnapshot, target, []));
    assert.equal(resD.status, 'classified');
    if (resD.status === 'classified') {
      assert.equal(resD.action, 'savegame_load');
      assert.equal(resD.needsSavegameLoad, true);
      assert.equal(resD.cueParentRestructures[0]?.cueName, 'Worker');
      assert.equal(resD.cueParentRestructures[0]?.previousParent, 'ParentA');
      assert.equal(resD.cueParentRestructures[0]?.nextParent, 'ParentB');
    }

    // (c)+(d) Combined cue restructure + new ui.xml Lua registration -> savegame_load_then_reloadui
    const combinedSnap = makeSnap([
      { path: 'md/qa.xml', content: movedMd },
      { path: 'ui/panel.lua', content: baseLua },
      { path: 'ui/new_panel.lua', content: 'DebugError("new")' },
      { path: 'ui.xml', content: expandedUiXml },
    ]);
    const luaRegCD = previewLuaRegistrationChange(combinedSnap as DeploymentSnapshot, target, []);
    const resCD = previewDeployReloadAdvisory(combinedSnap, target, { ...baseEffect, added: [{ path: 'ui/new_panel.lua', bytes: 17 }] }, luaRegCD);
    assert.equal(resCD.status, 'classified');
    if (resCD.status === 'classified') {
      assert.equal(resCD.action, 'savegame_load_then_reloadui');
      assert.equal(resCD.needsSavegameLoad, true);
      assert.equal(resCD.needsExtraReloadUiAfterLoad, true);
      assert.deepEqual(resCD.commands, ['/reloadui']);
    }

    // (e) AI script change -> savegame_load + unchanged witness token detection
    fs.mkdirSync(path.join(target, 'aiscripts'), { recursive: true });
    const baseAi = `<aiscript name="order.foo" version="1"><init><debug_text text="'[FORGE-AI-SCRIPT] mod=mod_alpha script=order.foo hash=1111'"/></init></aiscript>`;
    fs.writeFileSync(path.join(target, 'aiscripts', 'order.foo.xml'), baseAi);
    const aiBumpedSnap = makeSnap([
      { path: 'md/qa.xml', content: baseMd },
      { path: 'ui/panel.lua', content: baseLua },
      { path: 'ui.xml', content: baseUiXml },
      { path: 'aiscripts/order.foo.xml', content: baseAi.replace('hash=1111', 'hash=2222') },
    ]);
    const resAiBumped = previewDeployReloadAdvisory(aiBumpedSnap, target, baseEffect, null);
    assert.equal(resAiBumped.status, 'classified');
    if (resAiBumped.status === 'classified') {
      assert.equal(resAiBumped.action, 'savegame_load');
      assert.equal(resAiBumped.needsSavegameLoad, true);
      assert.deepEqual(resAiBumped.commands, []);
      assert.deepEqual(resAiBumped.changedAiScripts, ['aiscripts/order.foo.xml']);
      assert.deepEqual(resAiBumped.unchangedAiScriptWitnesses, []);
    }
    const aiUnbumpedSnap = makeSnap([
      { path: 'md/qa.xml', content: baseMd },
      { path: 'ui/panel.lua', content: baseLua },
      { path: 'ui.xml', content: baseUiXml },
      { path: 'aiscripts/order.foo.xml', content: baseAi.replace('</init>', '<debug_text text="\'edit\'"/></init>') },
    ]);
    const resAiUnbumped = previewDeployReloadAdvisory(aiUnbumpedSnap, target, baseEffect, null);
    assert.equal(resAiUnbumped.status, 'classified');
    if (resAiUnbumped.status === 'classified') {
      assert.equal(resAiUnbumped.action, 'savegame_load');
      assert.deepEqual(resAiUnbumped.unchangedAiScriptWitnesses, ['aiscripts/order.foo.xml']);
      assert.ok(resAiUnbumped.reasons.some(r => /unchanged \[FORGE-AI-SCRIPT\]/i.test(r)));
    }

    // Negative fail-closed: malformed MD XML & mixed loose+packed catalog target
    const badXmlSnap = makeSnap([{ path: 'md/qa.xml', content: '<mdscript name="qa"><cue name="Unclosed"></mdscript>' }]);
    const resBadXml = previewDeployReloadAdvisory(badXmlSnap, target, baseEffect, null);
    assert.equal(resBadXml.status, 'unavailable');

    const catBuild = writeCatDatCatalogs([{ name: 'ui.xml', size: Buffer.byteLength(baseUiXml), content: baseUiXml }], target);
    assert.ok(catBuild.ok, catBuild.errors.join('\n'));
    const resMixed = previewDeployReloadAdvisory(luaOnlySnap, target, baseEffect, null);
    assert.equal(resMixed.status, 'unavailable');
  } finally {
    const owned = fs.realpathSync.native(root);
    assert.equal(path.dirname(owned), parent);
    assert.equal(owned, root);
    fs.rmSync(owned, { recursive: true });
  }
});
check('deploy-validation-summary-renders-reload-advisory', () => {
  const advisory: DeployReloadAdvisory = {
    status: 'classified',
    action: 'savegame_load_then_reloadui',
    commands: ['/reloadui'],
    needsSavegameLoad: true,
    needsExtraReloadUiAfterLoad: true,
    needsFullRestart: false,
    restartMayBeRequired: true,
    summary: 'Needs a savegame load + /reloadui after loading (and new ui.xml entries do not start on savegame load alone).',
    reasons: ['Cue "Worker" moved parent (ParentA -> ParentB) in md/qa.xml; /refreshmd fails with "Cannot change or remove parent cue".'],
    changedCounts: { md: 1, lua: 1, uiXml: 1, aiScripts: 0, otherRuntime: 0, nonRuntime: 0 },
    cueParentRestructures: [{ filePath: 'md/qa.xml', cueName: 'Worker', previousParent: 'ParentA', nextParent: 'ParentB' }],
    addedLuaRegistrations: ['ui/new_panel.lua'],
    changedAiScripts: [],
    unchangedAiScriptWitnesses: [],
  };
  const classifiedHtml = renderToStaticMarkup(createElement(DeployValidationSummary, {
    result: { ...fixtures.clean, effect: { reloadAdvisory: advisory } },
  }));
  assert.match(classifiedHtml, /data-testid="deploy-reload-advisory"/);
  assert.match(classifiedHtml, /savegame load \+ \/reloadui/i);
  assert.match(classifiedHtml, /Cannot change or remove parent cue/);

  const unavailableHtml = renderToStaticMarkup(createElement(DeployValidationSummary, {
    result: {
      ...fixtures.proposed,
      effect: { reloadAdvisory: { status: 'unavailable', detail: 'Mixed loose and packed catalog.' } },
    },
  }));
  assert.match(unavailableHtml, /X4 reload guidance unavailable: Mixed loose and packed catalog\./);
});
check('deploy-validation-summary-renders-game-reload-outcome', () => {
  const loadedHtml = renderToStaticMarkup(createElement(DeployValidationSummary, {
    result: {
      ...fixtures.clean,
      gameReload: {
        requestedMode: 'auto',
        status: 'loaded',
        loaded: true,
        runtimeControlEnabled: true,
        helperAvailable: true,
        plannedCommands: ['reloadui'],
        unsupportedCommands: [],
        needsSavegameLoad: false,
        needsExtraReloadUiAfterLoad: false,
        needsFullRestart: false,
        commands: [{ command: 'reloadui', requestId: 'a'.repeat(32), status: 'invocation-observed', boot: 'b1', detail: 'Ack' }],
        markerCheck: { required: true, status: 'matched', expected: 'BUILD_1', matchedLine: 'BUILD_1', matchedAtByte: 42 },
        startCheck: {
          configured: true,
          status: 'complete',
          run: 'r1',
          registered: 2,
          tracked: 2,
          observed: 2,
          missing: 0,
          needsReloadUiAfterLoad: false,
          advisory: null,
          files: [{ path: 'ui/a.lua', state: 'observed' }, { path: 'ui/b.lua', state: 'observed' }],
        },
        runtimeErrors: { count: 0, samples: [] },
        boundTo: {
          modId: 'qa_mod',
          contentId: 'qa_mod',
          sourceHash: 'c'.repeat(64),
          artifactHash: 'd'.repeat(64),
          bindingHash: 'e'.repeat(64),
          deployedFingerprint: 'f'.repeat(64),
          deployReceiptId: null,
          deployedAt: '2026-11-28T00:00:00.000Z',
          logFenceByte: 40,
        },
        detail: 'Executed /reloadui; build marker matched; start check 2/2 files observed; 0 post-deploy runtime errors.',
      },
    },
  }));
  assert.match(loadedHtml, /data-testid="deploy-game-reload"/);
  assert.match(loadedHtml, /data-status="loaded"/);
  assert.match(loadedHtml, /data-loaded="true"/);
  assert.match(loadedHtml, /BUILD_1/);
  assert.match(loadedHtml, /2\/2 tracked file\(s\) started/);

  const partialHtml = renderToStaticMarkup(createElement(DeployValidationSummary, {
    result: {
      ...fixtures.clean,
      gameReload: {
        requestedMode: 'auto',
        status: 'partial-boot',
        loaded: false,
        runtimeControlEnabled: true,
        helperAvailable: true,
        plannedCommands: ['reloadui'],
        unsupportedCommands: [],
        needsSavegameLoad: false,
        needsExtraReloadUiAfterLoad: true,
        needsFullRestart: false,
        commands: [{ command: 'reloadui', requestId: 'b'.repeat(32), status: 'invocation-observed', detail: 'Ack' }],
        markerCheck: { required: false, status: 'not-configured', expected: null, matchedLine: null, matchedAtByte: null },
        startCheck: {
          configured: true,
          status: 'partial-boot',
          run: 'r2',
          registered: 2,
          tracked: 2,
          observed: 1,
          missing: 1,
          needsReloadUiAfterLoad: true,
          advisory: '1 of 2 registered Lua file(s) did not start — needs /reloadui after the load.',
          files: [{ path: 'ui/a.lua', state: 'observed' }, { path: 'ui/new.lua', state: 'missing' }],
        },
        runtimeErrors: { count: 0, samples: [] },
        boundTo: {
          modId: 'qa_mod',
          contentId: 'qa_mod',
          sourceHash: null,
          artifactHash: null,
          bindingHash: null,
          deployedFingerprint: null,
          deployReceiptId: null,
          deployedAt: null,
          logFenceByte: null,
        },
        detail: '1 of 2 registered Lua file(s) did not start — needs /reloadui after the load.',
      },
    },
  }));
  assert.match(partialHtml, /data-status="partial-boot"/);
  assert.match(partialHtml, /data-loaded="false"/);
  assert.match(partialHtml, /ui\/new\.lua/);

  const aiStaleHtml = renderToStaticMarkup(createElement(DeployValidationSummary, {
    result: {
      ...fixtures.clean,
      gameReload: {
        requestedMode: 'ui',
        status: 'ai-script-stale',
        loaded: false,
        runtimeControlEnabled: true,
        helperAvailable: true,
        plannedCommands: ['reloadui'],
        unsupportedCommands: [],
        needsSavegameLoad: false,
        needsExtraReloadUiAfterLoad: false,
        needsFullRestart: false,
        commands: [{ command: 'reloadui', requestId: 'c'.repeat(32), status: 'invocation-observed', detail: 'Ack' }],
        markerCheck: { required: true, status: 'matched', expected: 'BUILD_1', matchedLine: 'BUILD_1', matchedAtByte: 42 },
        startCheck: {
          configured: true, status: 'complete', run: 'r3', registered: 1, tracked: 1, observed: 1, missing: 0,
          needsReloadUiAfterLoad: false, advisory: null, files: [{ path: 'ui/a.lua', state: 'observed' }],
        },
        aiScriptCheck: {
          configured: true,
          status: 'stale-witness',
          installedScripts: 1,
          tracked: 1,
          observed: 0,
          stale: 1,
          unobserved: 0,
          advisory: '1 AI script emitted stale witness.',
          files: [{
            path: 'aiscripts/order.foo.xml',
            scriptId: 'order.foo',
            kind: 'hash',
            expectedToken: '2222',
            observedToken: '1111',
            observedKind: 'hash',
            state: 'stale',
            matchedAtByte: 80,
          }],
        },
        runtimeErrors: { count: 0, samples: [] },
        boundTo: {
          modId: 'qa_mod', contentId: 'qa_mod', sourceHash: null, artifactHash: null,
          bindingHash: null, deployedFingerprint: null, deployReceiptId: null, deployedAt: null, logFenceByte: null,
        },
        detail: '1 AI script emitted stale witness.',
      },
    },
  }));
  assert.match(aiStaleHtml, /data-testid="deploy-ai-script-check"/);
  assert.match(aiStaleHtml, /data-status="ai-script-stale"/);
  assert.match(aiStaleHtml, /data-loaded="false"/);
  assert.match(aiStaleHtml, /saw 1111, expected 2222/);

  const aiCompleteHtml = renderToStaticMarkup(createElement(DeployValidationSummary, {
    result: {
      ...fixtures.clean,
      gameReload: {
        requestedMode: 'ui',
        status: 'loaded',
        loaded: true,
        runtimeControlEnabled: true,
        helperAvailable: true,
        plannedCommands: ['reloadui'],
        unsupportedCommands: [],
        needsSavegameLoad: false,
        needsExtraReloadUiAfterLoad: false,
        needsFullRestart: false,
        commands: [{ command: 'reloadui', requestId: 'd'.repeat(32), status: 'invocation-observed', detail: 'Ack' }],
        markerCheck: { required: false, status: 'not-configured', expected: null, matchedLine: null, matchedAtByte: null },
        startCheck: {
          configured: false, status: 'not-configured', run: null, registered: 0, tracked: 0, observed: 0, missing: null,
          needsReloadUiAfterLoad: false, advisory: null, files: [],
        },
        aiScriptCheck: {
          configured: true,
          status: 'complete',
          installedScripts: 1,
          tracked: 1,
          observed: 1,
          stale: 0,
          unobserved: 0,
          advisory: null,
          files: [{
            path: 'aiscripts/order.foo.xml',
            scriptId: 'order.foo',
            kind: 'hash',
            expectedToken: '2222',
            observedToken: '2222',
            observedKind: 'hash',
            state: 'observed',
            matchedAtByte: 140,
          }],
        },
        runtimeErrors: { count: 0, samples: [] },
        boundTo: {
          modId: 'qa_mod', contentId: 'qa_mod', sourceHash: null, artifactHash: null,
          bindingHash: null, deployedFingerprint: null, deployReceiptId: null, deployedAt: null, logFenceByte: null,
        },
        detail: 'Executed /reloadui; AI witness 1/1 (complete); 0 post-deploy runtime errors.',
      },
    },
  }));
  assert.match(aiCompleteHtml, /data-testid="deploy-ai-script-check"/);
  assert.match(aiCompleteHtml, /1\/1 instrumented script\(s\) observed/);
});
console.log(JSON.stringify({pass:true,total:checks.length,checks}));
