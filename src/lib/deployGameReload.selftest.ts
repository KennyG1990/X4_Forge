import assert from 'node:assert/strict';
import {
  deriveDeployGameReloadOutcome,
  emptyStartCheck,
  matchBuildMarkerInLogSlice,
  normalizeStartCheck,
  parseDeployGameReloadInput,
  planDeployGameReload,
} from './deployGameReload';
import type { DeployReloadAdvisory } from './deployReloadAdvisory';

let checks = 0;
function check(name: string, fn: () => void) {
  fn();
  checks += 1;
}

check('parseDeployGameReloadInput handles valid and invalid configurations', () => {
  assert.deepEqual(parseDeployGameReloadInput({}), { ok: true, config: null });
  assert.deepEqual(parseDeployGameReloadInput({ reloadGame: 'none' }), { ok: true, config: null });

  const autoCfg = parseDeployGameReloadInput({ reloadGame: 'auto', reloadMarker: '[TEST] build=1', reloadTimeoutMs: 2500 });
  assert.deepEqual(autoCfg, { ok: true, config: { mode: 'auto', marker: '[TEST] build=1', timeoutMs: 2500 } });

  const defaultTimeout = parseDeployGameReloadInput({ reloadGame: 'ui' });
  assert.deepEqual(defaultTimeout, { ok: true, config: { mode: 'ui', marker: null, timeoutMs: 8000 } });

  assert.equal(parseDeployGameReloadInput({ reloadGame: 'invalid' }).ok, false);
  assert.equal(parseDeployGameReloadInput({ reloadMarker: 'm1' }).ok, false);
  assert.equal(parseDeployGameReloadInput({ reloadGame: 'none', reloadTimeoutMs: 500 }).ok, false);
  assert.equal(parseDeployGameReloadInput({ reloadGame: 'auto', reloadMarker: '   ' }).ok, false);
  assert.equal(parseDeployGameReloadInput({ reloadGame: 'auto', reloadMarker: 'line1\nline2' }).ok, false);
  assert.equal(parseDeployGameReloadInput({ reloadGame: 'auto', reloadTimeoutMs: 50 }).ok, false);
  assert.equal(parseDeployGameReloadInput({ reloadGame: 'auto', reloadTimeoutMs: 30_001 }).ok, false);
});

const baseCounts = { md: 0, lua: 0, uiXml: 0, aiScripts: 0, otherRuntime: 0, nonRuntime: 0 };

check('planDeployGameReload classifies (a)-(d), full_restart, refreshai, and unavailable', () => {
  const luaOnly: DeployReloadAdvisory = {
    status: 'classified', action: 'reloadui', commands: ['/reloadui'],
    needsSavegameLoad: false, needsExtraReloadUiAfterLoad: false, needsFullRestart: false, restartMayBeRequired: false,
    summary: 'Hot-reload with /reloadui.', reasons: [], changedCounts: { ...baseCounts, lua: 1 },
    cueParentRestructures: [], addedLuaRegistrations: [],
  };
  assert.deepEqual(planDeployGameReload('auto', luaOnly).commands, ['reloadui']);

  const mdOnly: DeployReloadAdvisory = {
    status: 'classified', action: 'refreshmd', commands: ['/refreshmd'],
    needsSavegameLoad: false, needsExtraReloadUiAfterLoad: false, needsFullRestart: false, restartMayBeRequired: false,
    summary: 'Hot-reload with /refreshmd.', reasons: [], changedCounts: { ...baseCounts, md: 1 },
    cueParentRestructures: [], addedLuaRegistrations: [],
  };
  assert.deepEqual(planDeployGameReload('auto', mdOnly).commands, ['refreshmd']);

  const newUiReg: DeployReloadAdvisory = {
    status: 'classified', action: 'reloadui_or_restart', commands: ['/reloadui'],
    needsSavegameLoad: false, needsExtraReloadUiAfterLoad: true, needsFullRestart: false, restartMayBeRequired: true,
    summary: 'Needs /reloadui.', reasons: [], changedCounts: { ...baseCounts, lua: 1, uiXml: 1 },
    cueParentRestructures: [], addedLuaRegistrations: ['ui/new_panel.lua'],
  };
  const newUiPlan = planDeployGameReload('auto', newUiReg);
  assert.equal(newUiPlan.outcome, 'execute');
  assert.deepEqual(newUiPlan.commands, ['reloadui']);
  assert.equal(newUiPlan.needsExtraReloadUiAfterLoad, true);

  const cueMoved: DeployReloadAdvisory = {
    status: 'classified', action: 'savegame_load', commands: [],
    needsSavegameLoad: true, needsExtraReloadUiAfterLoad: false, needsFullRestart: false, restartMayBeRequired: false,
    summary: 'Needs a savegame load.', reasons: ['Moved cue'], changedCounts: { ...baseCounts, md: 1 },
    cueParentRestructures: [{ filePath: 'md/test.xml', cueName: 'Worker', previousParent: 'A', nextParent: 'B' }],
    addedLuaRegistrations: [],
  };
  assert.equal(planDeployGameReload('auto', cueMoved).outcome, 'requires-savegame-load');
  assert.equal(planDeployGameReload('md', cueMoved).outcome, 'requires-savegame-load');
  assert.equal(planDeployGameReload('full', cueMoved).outcome, 'requires-savegame-load');

  const fullRestart: DeployReloadAdvisory = {
    status: 'classified', action: 'full_restart', commands: [],
    needsSavegameLoad: false, needsExtraReloadUiAfterLoad: false, needsFullRestart: true, restartMayBeRequired: true,
    summary: 'Full X4 restart required.', reasons: [], changedCounts: baseCounts,
    cueParentRestructures: [], addedLuaRegistrations: [],
  };
  assert.equal(planDeployGameReload('full', fullRestart).outcome, 'requires-full-restart');

  const refreshAiOnly: DeployReloadAdvisory = {
    status: 'classified', action: 'refreshai', commands: ['/refreshai'],
    needsSavegameLoad: false, needsExtraReloadUiAfterLoad: false, needsFullRestart: false, restartMayBeRequired: false,
    summary: 'Hot-reload with /refreshai.', reasons: [], changedCounts: { ...baseCounts, aiScripts: 1 },
    cueParentRestructures: [], addedLuaRegistrations: [],
  };
  assert.equal(planDeployGameReload('auto', refreshAiOnly).outcome, 'unsupported-command');

  const unavailable: DeployReloadAdvisory = { status: 'unavailable', detail: 'Mixed loose+cat target.' };
  assert.equal(planDeployGameReload('auto', unavailable).outcome, 'advisory-unavailable');
});

check('matchBuildMarkerInLogSlice tracks exact UTF-8 byte offsets and rejects mismatched builds', () => {
  const slice = 'preamble line αβ\r\n[=ERROR=] 12.3 [MYMOD] BUILD=abcdef123456\r\ntrailing\n';
  const hit = matchBuildMarkerInLogSlice(slice, 100, {
    modId: 'my_mod',
    reloadMarker: 'BUILD=abcdef123456',
    artifactHash: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
    deployedFingerprint: null,
  });
  assert.equal(hit.required, true);
  assert.equal(hit.status, 'matched');
  assert.equal(hit.matchedAtByte, 100 + Buffer.byteLength('preamble line αβ\r\n', 'utf8'));

  const structured = matchBuildMarkerInLogSlice(
    '[FORGE-BUILD-MARKER] mod=my_mod artifact=abcdef1234567890\n',
    20,
    { modId: 'my_mod', reloadMarker: null, artifactHash: 'abcdef1234567890', deployedFingerprint: null },
  );
  assert.equal(structured.required, false);
  assert.equal(structured.status, 'matched');

  const wrongHash = matchBuildMarkerInLogSlice(
    '[FORGE-BUILD-MARKER] mod=my_mod artifact=999999999999\n',
    0,
    { modId: 'my_mod', reloadMarker: null, artifactHash: 'abcdef1234567890', deployedFingerprint: null },
  );
  assert.equal(wrongHash.status, 'not-configured');
});

check('normalizeStartCheck and deriveDeployGameReloadOutcome enforce honest gates', () => {
  assert.equal(normalizeStartCheck(null).status, 'not-configured');

  const partial = normalizeStartCheck({
    status: 'complete',
    run: 'run1',
    registered: 2,
    tracked: 2,
    observed: 1,
    missing: 1,
    needsReloadUiAfterLoad: true,
    advisory: '1 of 2 registered Lua file(s) did not start — needs /reloadui after the load.',
    files: [
      { path: 'ui/a.lua', state: 'observed' },
      { path: 'ui/new.lua', state: 'missing' },
    ],
  });
  assert.equal(partial.status, 'partial-boot');
  assert.equal(partial.needsReloadUiAfterLoad, true);

  const executePlan = {
    outcome: 'execute' as const,
    commands: ['reloadui' as const],
    unsupportedCommands: [],
    needsSavegameLoad: false,
    needsExtraReloadUiAfterLoad: true,
    needsFullRestart: false,
    reason: 'Reload UI',
  };
  const okCmds = [{
    command: 'reloadui' as const,
    requestId: 'a'.repeat(32),
    status: 'invocation-observed' as const,
    detail: 'Acked',
  }];
  const matchedMarker = { required: true, status: 'matched' as const, expected: 'M1', matchedLine: 'M1', matchedAtByte: 10 };

  const partialVerdict = deriveDeployGameReloadOutcome({
    plan: executePlan,
    commands: okCmds,
    markerCheck: matchedMarker,
    startCheck: partial,
    runtimeErrors: { count: 0, samples: [] },
  });
  assert.equal(partialVerdict.loaded, false);
  assert.equal(partialVerdict.status, 'partial-boot');

  const fullBoot = normalizeStartCheck({
    status: 'complete',
    run: 'run2',
    registered: 2,
    tracked: 2,
    observed: 2,
    missing: 0,
    needsReloadUiAfterLoad: false,
    advisory: null,
    files: [
      { path: 'ui/a.lua', state: 'observed' },
      { path: 'ui/new.lua', state: 'observed' },
    ],
  });
  const greenVerdict = deriveDeployGameReloadOutcome({
    plan: executePlan,
    commands: okCmds,
    markerCheck: matchedMarker,
    startCheck: fullBoot,
    runtimeErrors: { count: 0, samples: [] },
  });
  assert.equal(greenVerdict.loaded, true);
  assert.equal(greenVerdict.status, 'loaded');

  const runtimeErrVerdict = deriveDeployGameReloadOutcome({
    plan: executePlan,
    commands: okCmds,
    markerCheck: matchedMarker,
    startCheck: emptyStartCheck(),
    runtimeErrors: { count: 1, samples: ['Widget error'] },
  });
  assert.equal(runtimeErrVerdict.loaded, false);
  assert.equal(runtimeErrVerdict.status, 'runtime-error');

  const mdPlan = {
    outcome: 'execute' as const,
    commands: ['refreshmd' as const],
    unsupportedCommands: [],
    needsSavegameLoad: false,
    needsExtraReloadUiAfterLoad: false,
    needsFullRestart: false,
    reason: 'Reload MD',
  };
  const okMdCmds = [{
    command: 'refreshmd' as const,
    requestId: 'c'.repeat(32),
    status: 'invocation-observed' as const,
    detail: 'Acked',
  }];
  const windowUnavailableStart = normalizeStartCheck({
    status: 'window-unavailable',
    run: null,
    registered: 2,
    tracked: 2,
    observed: 0,
    missing: null,
    needsReloadUiAfterLoad: false,
    advisory: null,
    files: [{ path: 'ui/a.lua', state: 'unconfirmed' }, { path: 'ui/new.lua', state: 'unconfirmed' }],
  });

  const mdWithBootManifest = deriveDeployGameReloadOutcome({
    plan: mdPlan,
    commands: okMdCmds,
    markerCheck: matchedMarker,
    startCheck: windowUnavailableStart,
    runtimeErrors: { count: 0, samples: [] },
  });
  assert.equal(mdWithBootManifest.loaded, true);
  assert.equal(mdWithBootManifest.status, 'loaded');
  assert.match(mdWithBootManifest.detail, /skipped \(no \/reloadui\)/i);

  const uiIncompleteStart = deriveDeployGameReloadOutcome({
    plan: executePlan,
    commands: okCmds,
    markerCheck: matchedMarker,
    startCheck: windowUnavailableStart,
    runtimeErrors: { count: 0, samples: [] },
  });
  assert.equal(uiIncompleteStart.loaded, false);
  assert.equal(uiIncompleteStart.status, 'start-check-incomplete');

  const invalidManifestStart = normalizeStartCheck({
    status: 'invalid-manifest',
    detail: 'Bad forge-lua-boot.json syntax.',
  });
  const mdInvalidManifest = deriveDeployGameReloadOutcome({
    plan: mdPlan,
    commands: okMdCmds,
    markerCheck: matchedMarker,
    startCheck: invalidManifestStart,
    runtimeErrors: { count: 0, samples: [] },
  });
  assert.equal(mdInvalidManifest.loaded, false);
  assert.equal(mdInvalidManifest.status, 'start-check-failed');
});

console.log(JSON.stringify({ pass: true, checks }));
