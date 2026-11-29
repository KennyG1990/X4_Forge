import assert from 'node:assert/strict';
import {
  DEFAULT_BUILTIN_OBJECT_COUNTS,
  buildObjectBrowserCategories,
  resolveObjectBrowserReferences,
  type ObjectBrowserIndexData,
} from './objectBrowserModel';
import { X4_FACTIONS, X4_SHIP_MACROS } from '../types';

function makeIndex(overrides: Partial<ObjectBrowserIndexData> = {}): ObjectBrowserIndexData {
  return {
    generatedAt: '2026-11-28T19:50:00.000Z',
    roots: ['G:/X4/extensions'],
    scannedFiles: 12,
    skippedFiles: 0,
    truncated: false,
    counts: {
      ship: 0,
      station: 0,
      ware: 0,
      faction: 0,
      sound: 0,
      job: 0,
      aiscript: 0,
      md_element: 0,
    },
    items: [],
    ...overrides,
  };
}

// 1. Unindexed server (`counts.ship === 0`) shows explicit built-in count, never "Ships (0)".
{
  const index = makeIndex();
  const categories = buildObjectBrowserCategories(index.counts, 0, DEFAULT_BUILTIN_OBJECT_COUNTS);
  const shipCat = categories.find(c => c.value === 'ship');
  const wareCat = categories.find(c => c.value === 'ware');
  assert.ok(shipCat);
  assert.ok(wareCat);
  assert.equal(shipCat.usingBuiltinFallback, true);
  assert.equal(shipCat.displayCount, X4_SHIP_MACROS.length);
  assert.equal(shipCat.optionLabel, `Ships (${X4_SHIP_MACROS.length} built-in)`);
  assert.equal(wareCat.usingBuiltinFallback, false);
  assert.equal(wareCat.optionLabel, 'Wares (0)');

  const resolved = resolveObjectBrowserReferences({
    refType: 'ship',
    refSearch: '',
    objectIndex: index,
    overrideOrderItems: [],
    overrideOrderTotal: 0,
  });
  assert.equal(resolved.usingBuiltinFallback, true);
  assert.equal(resolved.rows.length, X4_SHIP_MACROS.length);
  assert.match(resolved.statusBanner, /Showing \d+ built-in ships presets \(0 indexed across 12 XML files\)\./);

  const missingSearch = resolveObjectBrowserReferences({
    refType: 'ship',
    refSearch: 'zzz_nonexistent_ship',
    objectIndex: index,
    overrideOrderItems: [],
    overrideOrderTotal: 0,
  });
  assert.equal(missingSearch.usingBuiltinFallback, true);
  assert.equal(missingSearch.rows.length, 0);
}

// 2. Live index error still activates built-in presets consistently across dropdown and list.
{
  const categories = buildObjectBrowserCategories(undefined, 0, DEFAULT_BUILTIN_OBJECT_COUNTS);
  const factionCat = categories.find(c => c.value === 'faction');
  assert.ok(factionCat);
  assert.equal(factionCat.optionLabel, `Factions (${X4_FACTIONS.length} built-in)`);

  const resolved = resolveObjectBrowserReferences({
    refType: 'faction',
    refSearch: 'argon',
    objectIndex: null,
    objectIndexError: 'X4 game path not configured.',
    overrideOrderItems: [],
    overrideOrderTotal: 0,
  });
  assert.equal(resolved.usingBuiltinFallback, true);
  assert.equal(resolved.rows.length, 1);
  assert.equal(resolved.rows[0]?.id, 'faction.argon');
  assert.match(resolved.statusBanner, /X4 game path not configured\./);
}

// 3. Populated live index displays real count and live rows.
{
  const index = makeIndex({
    counts: { ship: 2, station: 0, ware: 1, faction: 1, sound: 0, job: 0, aiscript: 0, md_element: 0 },
    items: [
      { id: 'ship_mod_a_macro', name: 'Mod Corvette', kind: 'ship', sourceFile: 'assets/units/size_m/macros/ship_mod_a_macro.xml', detail: 'M Combat' },
      { id: 'ship_mod_b_macro', name: 'Mod Frigate', kind: 'ship', sourceFile: 'assets/units/size_m/macros/ship_mod_b_macro.xml' },
    ],
  });
  const categories = buildObjectBrowserCategories(index.counts, 3, DEFAULT_BUILTIN_OBJECT_COUNTS);
  const shipCat = categories.find(c => c.value === 'ship');
  const overrideCat = categories.find(c => c.value === 'override_order');
  assert.equal(shipCat?.usingBuiltinFallback, false);
  assert.equal(shipCat?.optionLabel, 'Ships (2)');
  assert.equal(overrideCat?.optionLabel, 'Override Orders (FF-28) (3)');

  const resolved = resolveObjectBrowserReferences({
    refType: 'ship',
    refSearch: '',
    objectIndex: index,
    overrideOrderItems: [],
    overrideOrderTotal: 3,
  });
  assert.equal(resolved.usingBuiltinFallback, false);
  assert.deepEqual(resolved.rows.map(r => r.id), ['ship_mod_a_macro', 'ship_mod_b_macro']);
}

// 4. Negative path: empty search on populated live index MUST NOT fall back to built-in ships.
{
  const index = makeIndex({
    counts: { ship: 2, station: 0, ware: 0, faction: 0, sound: 0, job: 0, aiscript: 0, md_element: 0 },
    items: [],
  });
  const resolved = resolveObjectBrowserReferences({
    refType: 'ship',
    refSearch: 'Behemoth',
    objectIndex: index,
    overrideOrderItems: [],
    overrideOrderTotal: 0,
  });
  assert.equal(resolved.usingBuiltinFallback, false);
  assert.equal(resolved.rows.length, 0);
}

// 5. Negative path: stale cross-category items cannot bleed into active category.
{
  const staleShipResponse = makeIndex({
    counts: { ship: 2, faction: 1, station: 0, ware: 0, sound: 0, job: 0, aiscript: 0, md_element: 0 },
    items: [
      { id: 'ship_mod_a_macro', name: 'Mod Corvette', kind: 'ship', sourceFile: 'ships.xml' },
    ],
  });
  const resolved = resolveObjectBrowserReferences({
    refType: 'faction',
    refSearch: '',
    objectIndex: staleShipResponse,
    overrideOrderItems: [],
    overrideOrderTotal: 0,
  });
  assert.equal(resolved.usingBuiltinFallback, false);
  assert.equal(resolved.rows.length, 0);
}

console.log('objectBrowserModel selftest PASS | checks=5/5');
