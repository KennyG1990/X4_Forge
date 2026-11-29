import assert from 'node:assert/strict';
import {
  createAiScriptWitnessLogFold,
  emptyAiScriptWitnessSummary,
  extractAiScriptWitnessDeclaration,
  findAiScriptAliasCollision,
  isAiScriptWitnessLogLine,
  normalizeAiScriptWitness,
  summarizeAiScriptWitness,
  type AiScriptWitnessDeclaration,
} from './aiScriptWitness';

let checks = 0;
function check(name: string, fn: () => void) {
  fn();
  checks += 1;
}

check('extractAiScriptWitnessDeclaration parses <aiscript> and <diff>, ignores comments, and enforces contract', () => {
  const aiscriptXml = `<?xml version="1.0"?>
<aiscript name="order.forge.escort" version="3">
  <!-- [FORGE-AI-SCRIPT] mod=wrong script=order.forge.escort hash=commented_out -->
  <init>
    <debug_text text="'[FORGE-AI-SCRIPT] mod=qa_mod script=order.forge.escort hash=AbCd1234Ef56'" chance="100"/>
  </init>
</aiscript>`;
  const decl = extractAiScriptWitnessDeclaration('aiscripts/order.forge.escort.xml', aiscriptXml, 'qa_mod');
  assert.equal(decl.status, 'declared');
  if (decl.status === 'declared') {
    assert.equal(decl.declaration.kind, 'hash');
    assert.equal(decl.declaration.token, 'abcd1234ef56');
    assert.equal(decl.declaration.scriptName, 'order.forge.escort');
    assert.equal(decl.declaration.xmlVersion, '3');
  }

  const diffXml = `<?xml version="1.0"?>
<diff>
  <add sel="/aiscript/init" pos="prepend">
    <debug_text text="'[FORGE-AI-SCRIPT] mod=qa_mod script=aiscripts/move.flee.xml sha256=deadbeef1234'" chance="100"/>
  </add>
</diff>`;
  const diffDecl = extractAiScriptWitnessDeclaration('aiscripts/move.flee.xml', diffXml, 'qa_mod');
  assert.equal(diffDecl.status, 'declared');
  if (diffDecl.status === 'declared') {
    assert.equal(diffDecl.declaration.kind, 'sha256');
    assert.equal(diffDecl.declaration.token, 'deadbeef1234');
  }

  const versionMatch = extractAiScriptWitnessDeclaration(
    'aiscripts/order.rev.xml',
    `<aiscript name="order.rev" version="7"><init><debug_text text="'[FORGE-AI-SCRIPT] mod=qa_mod script=order.rev version=7'"/></init></aiscript>`,
    'qa_mod',
  );
  assert.equal(versionMatch.status, 'declared');

  const plainXml = `<aiscript name="order.plain" version="1"><init><debug_text text="'hello'"/></init></aiscript>`;
  const uninst = extractAiScriptWitnessDeclaration('aiscripts/order.plain.xml', plainXml, 'qa_mod');
  assert.equal(uninst.status, 'uninstrumented');

  const versionMismatch = extractAiScriptWitnessDeclaration(
    'aiscripts/order.rev.xml',
    `<aiscript name="order.rev" version="8"><init><debug_text text="'[FORGE-AI-SCRIPT] mod=qa_mod script=order.rev version=7'"/></init></aiscript>`,
    'qa_mod',
  );
  assert.equal(versionMismatch.status, 'invalid');

  const wrongMod = extractAiScriptWitnessDeclaration(
    'aiscripts/order.other.xml',
    `<aiscript name="order.other" version="1"><init><debug_text text="'[FORGE-AI-SCRIPT] mod=other_mod script=order.other hash=1234'"/></init></aiscript>`,
    'qa_mod',
  );
  assert.equal(wrongMod.status, 'invalid');

  const wrongScript = extractAiScriptWitnessDeclaration(
    'aiscripts/order.mine.xml',
    `<aiscript name="order.mine" version="1"><init><debug_text text="'[FORGE-AI-SCRIPT] mod=qa_mod script=order.someone_else hash=1234'"/></init></aiscript>`,
    'qa_mod',
  );
  assert.equal(wrongScript.status, 'invalid');

  const dynamicMarker = extractAiScriptWitnessDeclaration(
    'aiscripts/order.dyn.xml',
    `<aiscript name="order.dyn" version="1"><init><debug_text text="'[FORGE-AI-SCRIPT] mod=qa_mod script=order.dyn hash=' + $h"/></init></aiscript>`,
    'qa_mod',
  );
  assert.equal(dynamicMarker.status, 'invalid');

  const conflictingDuplicates = extractAiScriptWitnessDeclaration(
    'aiscripts/order.dup.xml',
    `<aiscript name="order.dup" version="1"><init><debug_text text="'[FORGE-AI-SCRIPT] mod=qa_mod script=order.dup hash=aaaa1111'"/><debug_text text="'[FORGE-AI-SCRIPT] mod=qa_mod script=order.dup hash=bbbb2222'"/></init></aiscript>`,
    'qa_mod',
  );
  assert.equal(conflictingDuplicates.status, 'invalid');

  const identicalDuplicates = extractAiScriptWitnessDeclaration(
    'aiscripts/order.same.xml',
    `<aiscript name="order.same" version="1"><init><debug_text text="'[FORGE-AI-SCRIPT] mod=qa_mod script=order.same rev=r4'"/><actions><debug_text text="'[FORGE-AI-SCRIPT] mod=qa_mod script=order.same rev=r4'"/></actions></init></aiscript>`,
    'qa_mod',
  );
  assert.equal(identicalDuplicates.status, 'declared');
});

check('createAiScriptWitnessLogFold tracks stale-to-complete transitions, regressions, channels, and gaps', () => {
  const declarations: AiScriptWitnessDeclaration[] = [
    {
      path: 'aiscripts/order.alpha.xml',
      scriptName: 'order.alpha',
      xmlVersion: '2',
      modId: 'qa_mod',
      scriptId: 'order.alpha',
      kind: 'hash',
      token: '222222222222',
    },
    {
      path: 'aiscripts/order.beta.xml',
      scriptName: 'order.beta',
      xmlVersion: '1',
      modId: 'qa_mod',
      scriptId: 'aiscripts/order.beta.xml',
      kind: 'version',
      token: 'v5',
    },
  ];
  assert.equal(findAiScriptAliasCollision(declarations), null);

  const collision = findAiScriptAliasCollision([
    ...declarations,
    {
      path: 'aiscripts/sub/order.alpha.xml',
      scriptName: 'order.alpha',
      xmlVersion: null,
      modId: 'qa_mod',
      scriptId: 'order.alpha',
      kind: 'hash',
      token: '333333333333',
    },
  ]);
  assert.ok(collision && /collides/i.test(collision));

  const fold = createAiScriptWitnessLogFold('qa_mod', declarations);
  let state = fold.initial();

  assert.equal(summarizeAiScriptWitness(2, declarations, state).status, 'awaiting-execution');

  // Negative: real engine errors quoting [FORGE-AI-SCRIPT] must NOT pass isAiScriptWitnessLogLine or forge observation
  const errorQuotingWitness = "[=ERROR=] 50.0 Error in AI script 'order.alpha': [FORGE-AI-SCRIPT] mod=qa_mod script=order.alpha hash=222222222222";
  assert.equal(isAiScriptWitnessLogLine(errorQuotingWitness), false);
  assert.equal(isAiScriptWitnessLogLine('[Scripts] 12.3 *** aicontext<0xabc>: [FORGE-AI-SCRIPT] mod=qa_mod script=order.alpha hash=111111111111'), true);
  assert.equal(isAiScriptWitnessLogLine('[General] 45.0 [FORGE-AI-SCRIPT] mod=qa_mod script=order.alpha.xml hash=222222222222'), true);
  assert.equal(isAiScriptWitnessLogLine('[=ERROR=] 45.1 [FORGE-AI-SCRIPT] mod=qa_mod script=aiscripts/order.beta.xml version=v5'), true);
  assert.equal(isAiScriptWitnessLogLine('[FORGE-AI-SCRIPT] mod=qa_mod script=order.beta version=v4'), true);

  // Unowned mod line & error-wrapped witness ignored
  fold.line(state, errorQuotingWitness, 0);
  fold.line(state, '[Scripts] 10.0 *** aicontext<0x1>: [FORGE-AI-SCRIPT] mod=someone_else script=order.alpha hash=111111111111', 0);
  assert.equal(summarizeAiScriptWitness(2, declarations, state).status, 'awaiting-execution');

  // Resident old AI script emits old hash after /refreshmd+/reloadui -> stale-witness
  fold.line(state, '[Scripts] 12.3 *** aicontext<0xabc>: [FORGE-AI-SCRIPT] mod=qa_mod script=order.alpha hash=111111111111', 120);
  const stale = summarizeAiScriptWitness(2, declarations, state);
  assert.equal(stale.status, 'stale-witness');
  assert.equal(stale.stale, 1);
  assert.equal(stale.unobserved, 1);
  assert.equal(stale.files[0]?.observedToken, '111111111111');
  assert.equal(stale.files[0]?.state, 'stale');

  // Savegame load runs new scripts on [General] and [=ERROR=] channels -> complete
  fold.line(state, '[General] 45.0 [FORGE-AI-SCRIPT] mod=qa_mod script=order.alpha.xml hash=222222222222', 260);
  fold.line(state, '[=ERROR=] 45.1 [FORGE-AI-SCRIPT] mod=qa_mod script=aiscripts/order.beta.xml version=v5', 380);
  const complete = summarizeAiScriptWitness(2, declarations, state);
  assert.equal(complete.status, 'complete');
  assert.equal(complete.observed, 2);
  assert.equal(complete.stale, 0);
  assert.equal(complete.unobserved, 0);

  // Subsequent stale log line overrides back to stale-witness (latest witness wins)
  fold.line(state, '[FORGE-AI-SCRIPT] mod=qa_mod script=order.beta version=v4', 500);
  assert.equal(summarizeAiScriptWitness(2, declarations, state).status, 'stale-witness');

  // Gap resets observations cleanly
  state = fold.gap(state);
  const afterGap = summarizeAiScriptWitness(2, declarations, state);
  assert.equal(afterGap.status, 'awaiting-execution');
  assert.equal(afterGap.observed, 0);
});

check('normalizeAiScriptWitness handles invalid, unavailable, empty, and valid payloads', () => {
  assert.equal(normalizeAiScriptWitness(null).status, 'not-configured');
  assert.deepEqual(emptyAiScriptWitnessSummary().files, []);
  const invalid = normalizeAiScriptWitness({ status: 'invalid-witness', detail: 'Bad declaration.' });
  assert.equal(invalid.status, 'invalid-witness');
  assert.equal(invalid.configured, true);

  const stale = normalizeAiScriptWitness({
    configured: true,
    status: 'stale-witness',
    installedScripts: 3,
    tracked: 1,
    observed: 0,
    stale: 1,
    unobserved: 0,
    advisory: 'Savegame load needed.',
    files: [{
      path: 'aiscripts/order.alpha.xml',
      scriptId: 'order.alpha',
      kind: 'hash',
      expectedToken: '2222',
      observedToken: '1111',
      observedKind: 'hash',
      state: 'stale',
      matchedAtByte: 42,
    }],
  });
  assert.equal(stale.status, 'stale-witness');
  assert.equal(stale.files[0]?.observedToken, '1111');
});

console.log(JSON.stringify({ pass: true, checks }));
