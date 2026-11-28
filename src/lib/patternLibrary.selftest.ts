/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * UI-P8A selftests for `src/lib/patternLibrary.ts`.
 */

import assert from 'node:assert/strict';
import {
  PATTERN_SNAPSHOT_SCHEMA,
  buildBuiltinSeedPatterns,
  checkPatternPortability,
  evaluatePatternPromotion,
  matchDeprecatedPatterns,
  mergePatternSnapshots,
  type PatternRecord,
  type PatternSnapshotV1,
} from './patternLibrary';
import { LUA_SNIPPETS } from './luaSnippets';
import { MOD_PATTERNS } from './modPatterns';

function runPatternLibrarySelftest(): void {
  // 1. Seed consolidation across MOD_PATTERNS + LUA_SNIPPETS
  const seeds = buildBuiltinSeedPatterns();
  assert.equal(seeds.length, MOD_PATTERNS.length + LUA_SNIPPETS.length);
  assert(seeds.every(s => s.status === 'canonical' && s.snippetBody.trim().length > 0));
  assert(seeds.some(s => s.id === 'kill_capture_group' && s.domain === 'md'));
  assert(seeds.some(s => s.id === 'lua_md_to_lua_event' && s.domain === 'lua'));

  // 2. Portability scanning (positive + negative)
  assert.equal(checkPatternPortability('<add sel="/mdscript/cues/cue"/>').portable, true);
  assert.equal(checkPatternPortability('<debug_text text="C:\\Users\\ken\\mod.xml"/>').portable, false);
  assert.equal(checkPatternPortability('<debug_text text="/Users/ken/mod.xml"/>').portable, false);
  assert.equal(checkPatternPortability('<debug_text text="$AiLive_temp"/>', 'my_mod').portable, false);
  assert.equal(checkPatternPortability('<set_value name="$customModState"/>', 'customMod').portable, false);
  assert.equal(
    checkPatternPortability('<set_value name="$customModState"/>', 'customMod', ['customMod']).portable,
    true,
  );

  // 3. 3-tier promotion decisions + regression refusal
  const incumbent: PatternRecord = {
    id: 'incumbent_1',
    domain: 'md',
    title: 'Incumbent listener',
    intentSignature: 'md.custom.event',
    status: 'canonical',
    version: 1,
    supersededBy: null,
    snippetBody: '<cue name="Inc"/>',
    antiPatternBody: 'old_polling_pattern',
    rationale: 'Baseline canonical listener',
    provenance: {},
    createdBy: 'claude',
    updatedAt: '2026-11-28T00:00:00Z',
  };
  const candidate: PatternRecord = {
    id: 'candidate_2',
    domain: 'md',
    title: 'Better listener',
    intentSignature: 'md.custom.event',
    status: 'draft',
    version: 1,
    supersededBy: null,
    snippetBody: '<cue name="Cand"/>',
    antiPatternBody: '',
    rationale: 'Event-driven zero-poll replacement',
    provenance: {},
    createdBy: 'claude',
    updatedAt: '2026-11-28T01:00:00Z',
  };

  // Tier 1 only
  const t1 = evaluatePatternPromotion(
    candidate,
    { modId: 'm', sourceHash: 'h1', staticClean: true, gameSessionId: '', debugLogClean: false, portable: true },
    null,
    incumbent,
    null,
  );
  assert.equal(t1.nextStatus, 'verified_static');
  assert.equal(t1.supersedesIncumbent, false);

  // Leaky snippet fails Tier 2 even if caller claims portable=true
  const leakyCand: PatternRecord = { ...candidate, snippetBody: '<debug_text text="$AiLive_temp"/>' };
  const blockedLeak = evaluatePatternPromotion(
    leakyCand,
    { modId: 'm', sourceHash: 'h2', staticClean: true, gameSessionId: 's2', debugLogClean: true, portable: true },
    { pitfallCount: 0, pollingTimerCount: 0, runtimeCostMs: 0.1 },
    null,
    null,
  );
  assert.equal(blockedLeak.portability.portable, false);
  assert.equal(blockedLeak.nextStatus, 'verified_static');

  // Metric tie/regression stays proven_in_game
  const incMetric = { pitfallCount: 1, pollingTimerCount: 1, runtimeCostMs: 4.5 };
  const tied = evaluatePatternPromotion(
    candidate,
    { modId: 'm', sourceHash: 'h3', staticClean: true, gameSessionId: 's3', debugLogClean: true, portable: true },
    { pitfallCount: 1, pollingTimerCount: 1, runtimeCostMs: 4.5 },
    incumbent,
    incMetric,
  );
  assert.equal(tied.nextStatus, 'proven_in_game');
  assert.equal(tied.supersedesIncumbent, false);

  // Strict win promotes to canonical and supersedes incumbent
  const win = evaluatePatternPromotion(
    { ...candidate, status: 'proven_in_game' },
    { modId: 'm', sourceHash: 'h4', staticClean: true, gameSessionId: 's4', debugLogClean: true, portable: true },
    { pitfallCount: 0, pollingTimerCount: 0, runtimeCostMs: 1.2 },
    incumbent,
    incMetric,
  );
  assert.equal(win.nextStatus, 'canonical');
  assert.equal(win.supersedesIncumbent, true);

  // 4. Deprecated-pattern matcher finds superseded antiPatternBody + fallback snippetBody
  const supA: PatternRecord = { ...incumbent, status: 'superseded', supersededBy: candidate.id };
  const supB: PatternRecord = {
    ...incumbent,
    id: 'incumbent_snippet_only',
    status: 'superseded',
    supersededBy: candidate.id,
    antiPatternBody: '',
    snippetBody: 'deprecated_direct_call()',
  };
  const canonCand: PatternRecord = { ...candidate, status: 'canonical' };
  const depMatches = matchDeprecatedPatterns(
    'md',
    '<cue><actions>old_polling_pattern; deprecated_direct_call()</actions></cue>',
    [supA, supB, canonCand],
  );
  assert.equal(depMatches.length, 2);
  assert.equal(depMatches[0].matchedSource, 'antiPatternBody');
  assert.equal(depMatches[0].canonicalPatternId, candidate.id);
  assert.equal(depMatches[1].matchedSource, 'snippetBody');
  assert.equal(matchDeprecatedPatterns('lua', 'old_polling_pattern', [supA, canonCand]).length, 0);

  // 5. Conflict-free Git-JSON snapshot merge + corrupt rejection
  const snapA: PatternSnapshotV1 = {
    schemaVersion: PATTERN_SNAPSHOT_SCHEMA,
    exportedAt: '2026-11-28T01:00:00Z',
    patterns: [supA],
    revisions: [],
    receipts: [],
    metrics: [],
  };
  const snapB: PatternSnapshotV1 = {
    schemaVersion: PATTERN_SNAPSHOT_SCHEMA,
    exportedAt: '2026-11-28T02:00:00Z',
    patterns: [supA, canonCand],
    revisions: [],
    receipts: [],
    metrics: [],
  };
  const merged = mergePatternSnapshots(snapA, snapB);
  assert.equal(merged.mergedPatterns, 1);
  assert.equal(merged.skippedPatterns, 1);
  assert.equal(merged.snapshot.patterns.length, 2);

  const idempotent = mergePatternSnapshots(merged.snapshot, snapB);
  assert.equal(idempotent.mergedPatterns, 0);
  assert.equal(idempotent.skippedPatterns, 2);

  assert.throws(() => mergePatternSnapshots(snapA, { schemaVersion: 'bad', patterns: [] }));
  assert.throws(() => mergePatternSnapshots(snapA, {
    schemaVersion: PATTERN_SNAPSHOT_SCHEMA,
    patterns: [{ ...canonCand, domain: 'invalid' }],
  }));

  console.log(`pattern-library-selftest PASS | seeds=${seeds.length} | deprecation_matches=${depMatches.length}`);
}

runPatternLibrarySelftest();
