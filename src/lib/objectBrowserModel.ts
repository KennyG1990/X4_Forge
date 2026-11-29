/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pure view-model helpers for ObjectBrowser category counts, live-index vs
 * built-in fallback resolution, and cross-category isolation.
 * Zero `fs`, `fetch`, or `localStorage` side effects.
 */

import { X4_FACTIONS, X4_SHIP_MACROS, X4_SOUND_EFFECTS, X4_STATION_MACROS } from '../types';

export type ObjectBrowserCategoryKind =
  | 'ship'
  | 'station'
  | 'ware'
  | 'faction'
  | 'sound'
  | 'job'
  | 'aiscript'
  | 'md_element'
  | 'macro'
  | 'override_order';

export interface ObjectBrowserIndexedItem {
  id: string;
  name: string;
  kind: Exclude<ObjectBrowserCategoryKind, 'override_order'>;
  sourceFile: string;
  detail?: string;
}

export interface ObjectBrowserIndexData {
  generatedAt: string;
  roots: string[];
  scannedFiles: number;
  skippedFiles: number;
  truncated: boolean;
  counts: Record<string, number>;
  items: ObjectBrowserIndexedItem[];
}

export interface ObjectBrowserOverrideOrderItem {
  scriptKind: string;
  scriptId: string;
  source: string;
  path: string;
  line: number;
  orderId: string;
  targetObject: string | null;
  immediate: boolean;
  override: string;
}

export interface ObjectBrowserCategoryOption {
  value: Exclude<ObjectBrowserCategoryKind, 'macro'>;
  label: string;
  indexedCount: number;
  builtinCount: number;
  displayCount: number;
  usingBuiltinFallback: boolean;
  optionLabel: string;
}

export interface ObjectBrowserReferenceRow {
  id: string;
  name: string;
  desc?: string;
  sourceFile?: string;
}

export interface ObjectBrowserViewState {
  rows: ObjectBrowserReferenceRow[];
  usingBuiltinFallback: boolean;
  statusBanner: string;
}

export type BuiltinCountMap = Partial<Record<ObjectBrowserCategoryKind, number>>;

const CATEGORY_META: ReadonlyArray<{
  value: Exclude<ObjectBrowserCategoryKind, 'macro'>;
  label: string;
}> = [
  { value: 'ship', label: 'Ships' },
  { value: 'station', label: 'Stations' },
  { value: 'ware', label: 'Wares' },
  { value: 'faction', label: 'Factions' },
  { value: 'sound', label: 'Sounds' },
  { value: 'job', label: 'Jobs' },
  { value: 'aiscript', label: 'AI Scripts' },
  { value: 'md_element', label: 'MD Elements' },
  { value: 'override_order', label: 'Override Orders (FF-28)' },
];

const LABEL_BY_KIND: Record<ObjectBrowserCategoryKind, string> = {
  ship: 'Ships',
  station: 'Stations',
  ware: 'Wares',
  faction: 'Factions',
  sound: 'Sounds',
  job: 'Jobs',
  aiscript: 'AI Scripts',
  md_element: 'MD Elements',
  macro: 'Macros',
  override_order: 'Override Orders (FF-28)',
};

export const DEFAULT_BUILTIN_OBJECT_COUNTS: Readonly<BuiltinCountMap> = {
  ship: X4_SHIP_MACROS.length,
  station: X4_STATION_MACROS.length,
  faction: X4_FACTIONS.length,
  sound: X4_SOUND_EFFECTS.length,
};

function parseMacroPreset(entry: string, desc: string): ObjectBrowserReferenceRow {
  const parts = entry.split(' ');
  const id = parts[0];
  const name = parts.slice(1).join(' ').replace(/[()]/g, '') || entry;
  return { id, name, desc };
}

function getBuiltinPresetRows(kind: ObjectBrowserCategoryKind): ObjectBrowserReferenceRow[] {
  switch (kind) {
    case 'faction':
      return X4_FACTIONS.map(f => ({
        id: `faction.${f}`,
        name: f.toUpperCase(),
        desc: 'Faction Code Key',
      }));
    case 'ship':
      return X4_SHIP_MACROS.map(s => parseMacroPreset(s, 'Ship Component Design Macro'));
    case 'station':
      return X4_STATION_MACROS.map(st => parseMacroPreset(st, 'Modular Station Layout Macro'));
    case 'sound':
      return X4_SOUND_EFFECTS.map(sn => ({
        id: `sound.${sn}`,
        name: sn.replace(/_/g, ' ').toUpperCase(),
        desc: 'Engine Audio Loop Cue',
      }));
    default:
      return [];
  }
}

export function buildObjectBrowserCategories(
  counts: Record<string, number> | null | undefined,
  overrideOrderTotal: number,
  builtinCounts: BuiltinCountMap = DEFAULT_BUILTIN_OBJECT_COUNTS,
): ObjectBrowserCategoryOption[] {
  return CATEGORY_META.map(({ value, label }) => {
    const rawIndexed = value === 'override_order' ? overrideOrderTotal : counts?.[value];
    const indexedCount = typeof rawIndexed === 'number' && Number.isFinite(rawIndexed) && rawIndexed > 0
      ? rawIndexed
      : 0;
    const rawBuiltin = builtinCounts[value];
    const builtinCount = typeof rawBuiltin === 'number' && Number.isFinite(rawBuiltin) && rawBuiltin > 0
      ? rawBuiltin
      : 0;
    const usingBuiltinFallback = value !== 'override_order' && indexedCount === 0 && builtinCount > 0;
    const displayCount = usingBuiltinFallback ? builtinCount : indexedCount;
    const optionLabel = usingBuiltinFallback
      ? `${label} (${builtinCount} built-in)`
      : `${label} (${indexedCount})`;
    return {
      value,
      label,
      indexedCount,
      builtinCount,
      displayCount,
      usingBuiltinFallback,
      optionLabel,
    };
  });
}

export interface ResolveObjectBrowserReferencesInput {
  refType: ObjectBrowserCategoryKind;
  refSearch: string;
  objectIndex: ObjectBrowserIndexData | null;
  objectIndexError?: string;
  overrideOrderItems: readonly ObjectBrowserOverrideOrderItem[];
  overrideOrderTotal: number;
}

export function resolveObjectBrowserReferences({
  refType,
  refSearch,
  objectIndex,
  objectIndexError = '',
  overrideOrderItems,
  overrideOrderTotal,
}: ResolveObjectBrowserReferencesInput): ObjectBrowserViewState {
  if (refType === 'override_order') {
    const total = typeof overrideOrderTotal === 'number' && Number.isFinite(overrideOrderTotal)
      ? overrideOrderTotal
      : overrideOrderItems.length;
    return {
      rows: overrideOrderItems.map(item => ({
        id: `${item.path}:${item.line}`,
        name: `${item.orderId} (${item.scriptKind}: ${item.scriptId})`,
        desc: `override=${item.override}${item.immediate ? ' · immediate' : ''}${item.targetObject ? ` · object=${item.targetObject}` : ''} · ${item.source}`,
        sourceFile: `${item.path}:${item.line}`,
      })),
      usingBuiltinFallback: false,
      statusBanner: objectIndexError || `Canonical X4 override-order issuers (${total} indexed).`,
    };
  }

  const rawLiveCount = objectIndex?.counts?.[refType];
  const liveCategoryCount = typeof rawLiveCount === 'number' && Number.isFinite(rawLiveCount) && rawLiveCount > 0
    ? rawLiveCount
    : 0;
  const label = LABEL_BY_KIND[refType] || refType;
  const rootSummary = objectIndex
    ? `${objectIndex.roots.length} root folder${objectIndex.roots.length === 1 ? '' : 's'}`
    : '';

  if (objectIndex && liveCategoryCount > 0) {
    // Filter strictly by active category so delayed/cached responses never bleed across categories,
    // and never fall back to static presets when a live index is populated.
    const rows = objectIndex.items
      .filter(item => item.kind === refType)
      .map(item => ({
        id: item.id,
        name: item.name,
        desc: `${item.kind}${item.detail ? ` - ${item.detail}` : ''}`,
        sourceFile: item.sourceFile,
      }));
    return {
      rows,
      usingBuiltinFallback: false,
      statusBanner: `Indexed ${objectIndex.scannedFiles} XML files from ${rootSummary}.`,
    };
  }

  const allBuiltins = getBuiltinPresetRows(refType);
  if (allBuiltins.length > 0) {
    const q = refSearch.trim().toLowerCase();
    const rows = q
      ? allBuiltins.filter(item =>
          item.id.toLowerCase().includes(q)
          || item.name.toLowerCase().includes(q)
          || Boolean(item.desc && item.desc.toLowerCase().includes(q)))
      : allBuiltins;
    const reason = objectIndex
      ? `0 indexed across ${objectIndex.scannedFiles} XML files`
      : objectIndexError || 'live index unavailable';
    return {
      rows,
      usingBuiltinFallback: true,
      statusBanner: `Showing ${allBuiltins.length} built-in ${label.toLowerCase()} presets (${reason}).`,
    };
  }

  return {
    rows: [],
    usingBuiltinFallback: false,
    statusBanner: objectIndex
      ? `Indexed ${objectIndex.scannedFiles} XML files from ${rootSummary}.`
      : objectIndexError || 'Scanning workspace for X4 indices...',
  };
}
