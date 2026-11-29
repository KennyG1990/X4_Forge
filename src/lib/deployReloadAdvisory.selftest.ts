import assert from 'node:assert/strict';
import {
  classifyDeployReloadAdvisory,
  compareMdCueParents,
  extractMdCueParentMap,
} from './deployReloadAdvisory';

// (a) Lua-only change -> /reloadui
{
  const res = classifyDeployReloadAdvisory({
    firstInstall: false,
    catalogChanged: false,
    addedPaths: [],
    modifiedPaths: ['ui/panel.lua'],
    deletedPaths: [],
    luaRegistration: null,
    mdCueComparison: { status: 'checked', restructures: [] },
  });
  assert.equal(res.status, 'classified');
  if (res.status === 'classified') {
    assert.equal(res.action, 'reloadui');
    assert.deepEqual(res.commands, ['/reloadui']);
    assert.equal(res.needsSavegameLoad, false);
    assert.equal(res.needsExtraReloadUiAfterLoad, false);
  }
}

// (b) Existing MD cue edit with unchanged parent -> /refreshmd
{
  const prior = `<mdscript name="qa"><cues><cue name="Root"><cues><cue name="Worker"/></cues></cue></cues></mdscript>`;
  const next = `<mdscript name="qa"><cues><cue name="Root"><actions><debug_text text="'ok'"/></actions><cues><cue name="Worker"/></cues></cue></cues></mdscript>`;
  const mdCheck = compareMdCueParents('md/qa.xml', prior, next);
  assert.equal(mdCheck.status, 'checked');
  if (mdCheck.status === 'checked') assert.deepEqual(mdCheck.restructures, []);

  const res = classifyDeployReloadAdvisory({
    firstInstall: false,
    catalogChanged: false,
    addedPaths: [],
    modifiedPaths: ['md/qa.xml'],
    deletedPaths: [],
    luaRegistration: null,
    mdCueComparison: mdCheck,
  });
  assert.equal(res.status, 'classified');
  if (res.status === 'classified') {
    assert.equal(res.action, 'refreshmd');
    assert.deepEqual(res.commands, ['/refreshmd']);
    assert.equal(res.needsSavegameLoad, false);
  }
}

// (c) New ui.xml Lua registration added -> reloadui_or_restart + needsExtraReloadUiAfterLoad
{
  const res = classifyDeployReloadAdvisory({
    firstInstall: false,
    catalogChanged: false,
    addedPaths: ['ui/new_panel.lua'],
    modifiedPaths: ['ui.xml'],
    deletedPaths: [],
    luaRegistration: { status: 'added', addedCount: 1, addedPaths: ['ui/new_panel.lua'], restartMayBeRequired: true },
    mdCueComparison: { status: 'checked', restructures: [] },
  });
  assert.equal(res.status, 'classified');
  if (res.status === 'classified') {
    assert.equal(res.action, 'reloadui_or_restart');
    assert.deepEqual(res.commands, ['/reloadui']);
    assert.equal(res.needsSavegameLoad, false);
    assert.equal(res.needsExtraReloadUiAfterLoad, true);
    assert.equal(res.restartMayBeRequired, true);
    assert.deepEqual(res.addedLuaRegistrations, ['ui/new_panel.lua']);
  }
}

// (d) MD cue parent moved -> savegame_load ("Cannot change or remove parent cue")
{
  const prior = `<mdscript name="qa"><cues><cue name="ParentA"><cues><cue name="Child"/></cues></cue><cue name="ParentB"/></cues></mdscript>`;
  const next = `<mdscript name="qa"><cues><cue name="ParentA"/><cue name="ParentB"><cues><cue name="Child"/></cues></cue></cues></mdscript>`;
  const mdCheck = compareMdCueParents('md/qa.xml', prior, next);
  assert.equal(mdCheck.status, 'checked');
  if (mdCheck.status === 'checked') {
    assert.equal(mdCheck.restructures.length, 1);
    assert.equal(mdCheck.restructures[0]?.cueName, 'Child');
    assert.equal(mdCheck.restructures[0]?.previousParent, 'ParentA');
    assert.equal(mdCheck.restructures[0]?.nextParent, 'ParentB');
  }

  const res = classifyDeployReloadAdvisory({
    firstInstall: false,
    catalogChanged: false,
    addedPaths: [],
    modifiedPaths: ['md/qa.xml'],
    deletedPaths: [],
    luaRegistration: null,
    mdCueComparison: mdCheck,
  });
  assert.equal(res.status, 'classified');
  if (res.status === 'classified') {
    assert.equal(res.action, 'savegame_load');
    assert.equal(res.needsSavegameLoad, true);
    assert.equal(res.needsExtraReloadUiAfterLoad, false);
  }
}

// (c) + (d) Combined cue restructure AND new ui.xml Lua file -> savegame_load_then_reloadui
{
  const prior = `<mdscript name="qa"><cues><cue name="Child"/></cues></mdscript>`;
  const next = `<mdscript name="qa"><cues><cue name="Wrapper"><cues><cue name="Child"/></cues></cue></cues></mdscript>`;
  const mdCheck = compareMdCueParents('md/qa.xml', prior, next);
  const res = classifyDeployReloadAdvisory({
    firstInstall: false,
    catalogChanged: false,
    addedPaths: ['ui/new_panel.lua'],
    modifiedPaths: ['md/qa.xml', 'ui.xml'],
    deletedPaths: [],
    luaRegistration: { status: 'added', addedCount: 1, addedPaths: ['ui/new_panel.lua'], restartMayBeRequired: true },
    mdCueComparison: mdCheck,
  });
  assert.equal(res.status, 'classified');
  if (res.status === 'classified') {
    assert.equal(res.action, 'savegame_load_then_reloadui');
    assert.deepEqual(res.commands, ['/reloadui']);
    assert.equal(res.needsSavegameLoad, true);
    assert.equal(res.needsExtraReloadUiAfterLoad, true);
    assert.equal(res.cueParentRestructures[0]?.previousParent, null);
    assert.equal(res.cueParentRestructures[0]?.nextParent, 'Wrapper');
  }
}

// (0) No runtime changes & README-only edit -> action: none
{
  const res = classifyDeployReloadAdvisory({
    firstInstall: false,
    catalogChanged: false,
    addedPaths: [],
    modifiedPaths: ['README.md'],
    deletedPaths: [],
    luaRegistration: null,
    mdCueComparison: { status: 'checked', restructures: [] },
  });
  assert.equal(res.status, 'classified');
  if (res.status === 'classified') {
    assert.equal(res.action, 'none');
    assert.deepEqual(res.commands, []);
    assert.equal(res.changedCounts.nonRuntime, 1);
  }
}

// First install / catalog change -> full_restart; AI-only -> savegame_load; AI+Lua -> savegame_load_then_reloadui
{
  const first = classifyDeployReloadAdvisory({
    firstInstall: true,
    catalogChanged: false,
    addedPaths: ['content.xml', 'md/qa.xml'],
    modifiedPaths: [],
    deletedPaths: [],
    luaRegistration: null,
    mdCueComparison: { status: 'checked', restructures: [] },
  });
  assert.equal(first.status, 'classified');
  if (first.status === 'classified') assert.equal(first.action, 'full_restart');

  const aiOnly = classifyDeployReloadAdvisory({
    firstInstall: false,
    catalogChanged: false,
    addedPaths: [],
    modifiedPaths: ['aiscripts/order.patrol.xml'],
    deletedPaths: [],
    luaRegistration: null,
    mdCueComparison: { status: 'checked', restructures: [] },
    unchangedAiScriptWitnesses: ['aiscripts/order.patrol.xml'],
  });
  assert.equal(aiOnly.status, 'classified');
  if (aiOnly.status === 'classified') {
    assert.equal(aiOnly.action, 'savegame_load');
    assert.deepEqual(aiOnly.commands, []);
    assert.equal(aiOnly.needsSavegameLoad, true);
    assert.equal(aiOnly.needsExtraReloadUiAfterLoad, false);
    assert.deepEqual(aiOnly.changedAiScripts, ['aiscripts/order.patrol.xml']);
    assert.deepEqual(aiOnly.unchangedAiScriptWitnesses, ['aiscripts/order.patrol.xml']);
    assert.ok(aiOnly.reasons.some(r => /do not reload active AI scripts/i.test(r)));
    assert.ok(aiOnly.reasons.some(r => /unchanged \[FORGE-AI-SCRIPT\]/i.test(r)));
  }

  const aiAndLua = classifyDeployReloadAdvisory({
    firstInstall: false,
    catalogChanged: false,
    addedPaths: [],
    modifiedPaths: ['aiscripts/order.patrol.xml', 'ui/panel.lua'],
    deletedPaths: [],
    luaRegistration: null,
    mdCueComparison: { status: 'checked', restructures: [] },
  });
  assert.equal(aiAndLua.status, 'classified');
  if (aiAndLua.status === 'classified') {
    assert.equal(aiAndLua.action, 'savegame_load_then_reloadui');
    assert.deepEqual(aiAndLua.commands, ['/reloadui']);
    assert.equal(aiAndLua.needsSavegameLoad, true);
    assert.equal(aiAndLua.needsExtraReloadUiAfterLoad, true);
    assert.deepEqual(aiAndLua.changedAiScripts, ['aiscripts/order.patrol.xml']);
  }
}

// Negative fail-closed cases: malformed MD XML, <diff> MD patch, unavailable luaRegistration
{
  assert.equal(extractMdCueParentMap('<mdscript name="broken"><cues><cue name="A"></mdscript>'), null);
  assert.equal(extractMdCueParentMap('<diff><replace sel="/mdscript"/></diff>'), 'diff');

  const malformed = compareMdCueParents('md/qa.xml', '<mdscript name="ok"><cues/></mdscript>', '<cue name="broken"');
  assert.equal(malformed.status, 'unavailable');
  const classifiedMalformed = classifyDeployReloadAdvisory({
    firstInstall: false,
    catalogChanged: false,
    addedPaths: [],
    modifiedPaths: ['md/qa.xml'],
    deletedPaths: [],
    luaRegistration: null,
    mdCueComparison: malformed,
  });
  assert.equal(classifiedMalformed.status, 'unavailable');

  const diffMd = compareMdCueParents('md/qa.xml', '<diff/>', '<diff/>');
  assert.equal(diffMd.status, 'unavailable');

  const unavailableLua = classifyDeployReloadAdvisory({
    firstInstall: false,
    catalogChanged: false,
    addedPaths: [],
    modifiedPaths: ['ui.xml'],
    deletedPaths: [],
    luaRegistration: { status: 'unavailable', detail: 'Loose and packed conflict.' },
    mdCueComparison: { status: 'checked', restructures: [] },
  });
  assert.equal(unavailableLua.status, 'unavailable');
}

console.log('deployReloadAdvisory selftest PASS | checks=all');
