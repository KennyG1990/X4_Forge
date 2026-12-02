/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pure Balance Table & Grid Editor engine (`#170`) over effective X4 XML corpus files
 * (`libraries/wares.xml`, `libraries/jobs.xml`, and ship/engine/shield/bullet macros).
 *
 * Produces standard `PatchBlock`s identical to manual attribute/element patches and
 * `synthesizePatch()`, validates row/value/scope/staleness constraints deterministically,
 * simulates resulting `<diff>` XML via `simulateXmlDiff`, and enforces workspace authority
 * before merging into the XML Patch Workbench.
 *
 * Strictly browser + Node compatible (`0` Node built-in imports).
 */

import {
  DOMParser,
  type Document as XmlDocument,
  type Element as XmlElement,
  type Node as XmlNode,
} from '@xmldom/xmldom';
import type { PatchBlock } from '../types';
import { simulateXmlDiff } from './diffSimulator';
import { compileDiffDocument } from './modCompiler';
import { fnvHash, stableStringify } from './workspaceIdentity';
import { selectorFor } from './xpathSynth';

export const BALANCE_TABLE_RULE_ID = 'balance_table' as const;

export type BalanceTableDomain = 'wares' | 'jobs' | 'macros';

export type MacroPresetId =
  | 'ships_s'
  | 'ships_m'
  | 'ships_l'
  | 'ships_xl'
  | 'engines'
  | 'shields'
  | 'bullets';

export interface MacroPresetDef {
  id: MacroPresetId;
  label: string;
  pathPrefix: string;
  filePrefix: string;
  classPrefix: string;
}

export const BALANCE_MACRO_PRESETS: readonly MacroPresetDef[] = Object.freeze([
  { id: 'ships_s', label: 'Ships (S)', pathPrefix: 'assets/units/size_s/macros', filePrefix: 'ship_', classPrefix: 'ship_s' },
  { id: 'ships_m', label: 'Ships (M)', pathPrefix: 'assets/units/size_m/macros', filePrefix: 'ship_', classPrefix: 'ship_m' },
  { id: 'ships_l', label: 'Ships (L)', pathPrefix: 'assets/units/size_l/macros', filePrefix: 'ship_', classPrefix: 'ship_l' },
  { id: 'ships_xl', label: 'Ships (XL)', pathPrefix: 'assets/units/size_xl/macros', filePrefix: 'ship_', classPrefix: 'ship_xl' },
  { id: 'engines', label: 'Engines', pathPrefix: 'assets/props/engines/macros', filePrefix: 'engine_', classPrefix: 'engine' },
  { id: 'shields', label: 'Shields', pathPrefix: 'assets/props/surfaceelements/macros', filePrefix: 'shield_', classPrefix: 'shieldgenerator' },
  { id: 'bullets', label: 'Weapon Bullets', pathPrefix: 'assets/fx/weaponfx/macros', filePrefix: 'bullet_', classPrefix: 'bullet' },
]);

export interface BalanceContextColumnDef {
  id: string;
  label: string;
}

export interface BalanceNumericColumnDef {
  id: string;
  label: string;
  shortLabel?: string;
  /** Relative child element path from entity element, e.g. `price` or `properties/hull` or `.` */
  relElementPath: string;
  attrName: string;
  integer?: boolean;
  minInclusive?: number;
  minExclusive?: number;
}

export interface BalanceSchemaDef {
  domain: BalanceTableDomain;
  macroPresetId?: MacroPresetId;
  contextColumns: readonly BalanceContextColumnDef[];
  numericColumns: readonly BalanceNumericColumnDef[];
}

export interface BalanceSourceDocument {
  targetFile: string;
  sourceSignature: string;
  xml: string;
}

export interface BalanceTableCellState {
  columnId: string;
  available: boolean;
  elementSelector?: string;
  attrName: string;
  hadAttrInBase: boolean;
  baseValue: string;
  effectiveSelector?: string;
  activePatchValue?: string;
}

export interface BalanceTableRow {
  rowKey: string;
  entityId: string;
  targetFile: string;
  sourceSignature: string;
  entitySelector: string;
  context: Record<string, string>;
  cells: Record<string, BalanceTableCellState>;
  hasActivePatch: boolean;
}

export interface BalanceCellEditInput {
  rowKey: string;
  targetFile: string;
  columnId: string;
  newValue: string;
  expectedSourceSignature: string;
  expectedBaseValue: string;
}

export interface BalanceWorkspaceAuthority {
  workspaceId: string;
  authorityEpoch: number;
  selectionRevision: number;
  pending?: boolean;
}

export interface BalancePlanFinding {
  severity: 'error' | 'warning';
  code:
    | 'BALANCE_NO_CHANGES'
    | 'BALANCE_TARGET_OUT_OF_SCOPE'
    | 'BALANCE_COLUMN_OUT_OF_SCOPE'
    | 'BALANCE_ELEMENT_MISSING'
    | 'BALANCE_SOURCE_STALE'
    | 'BALANCE_VALUE_INVALID'
    | 'BALANCE_PATCH_CONFLICT'
    | 'BALANCE_SIMULATION_FAILED';
  message: string;
  rowKey?: string;
  targetFile?: string;
  columnId?: string;
}

export interface BalancePreviewFileDiff {
  targetFile: string;
  sourceSignature: string;
  diffXml: string;
  simulationOk: boolean;
  patchCount: number;
  removedCount: number;
}

export interface BalancePlannedChange {
  rowKey: string;
  entityId: string;
  targetFile: string;
  columnId: string;
  oldValue: string;
  newValue: string;
  selector: string;
  action: 'replace' | 'add' | 'revert';
}

export interface BalancePatchPlan {
  ok: boolean;
  domain: BalanceTableDomain;
  macroPresetId?: MacroPresetId;
  planHash: string;
  authority: {
    workspaceId: string;
    authorityEpoch: number;
    selectionRevision: number;
  };
  findings: BalancePlanFinding[];
  changes: BalancePlannedChange[];
  upsertedPatches: PatchBlock[];
  removedPatchKeys: string[];
  fileDiffs: BalancePreviewFileDiff[];
}

export type BalanceMergeResult =
  | {
      ok: true;
      patches: PatchBlock[];
      upsertedCount: number;
      removedCount: number;
    }
  | {
      ok: false;
      code: 'BALANCE_PLAN_INVALID' | 'BALANCE_AUTHORITY_STALE';
      error: string;
    };

const WARES_SCHEMA: BalanceSchemaDef = {
  domain: 'wares',
  contextColumns: [
    { id: 'id', label: 'Ware ID' },
    { id: 'group', label: 'Group' },
    { id: 'transport', label: 'Transport' },
  ],
  numericColumns: [
    { id: 'volume', label: 'Volume', relElementPath: '.', attrName: 'volume', minExclusive: 0 },
    { id: 'priceMin', label: 'Min Price', relElementPath: 'price', attrName: 'min', minInclusive: 0 },
    { id: 'priceAverage', label: 'Avg Price', relElementPath: 'price', attrName: 'average', minInclusive: 0 },
    { id: 'priceMax', label: 'Max Price', relElementPath: 'price', attrName: 'max', minInclusive: 0 },
    { id: 'prodTime', label: 'Prod Time (s)', relElementPath: 'production', attrName: 'time', minExclusive: 0 },
    { id: 'prodAmount', label: 'Prod Amount', relElementPath: 'production', attrName: 'amount', integer: true, minExclusive: 0 },
  ],
};

const JOBS_SCHEMA: BalanceSchemaDef = {
  domain: 'jobs',
  contextColumns: [
    { id: 'id', label: 'Job ID' },
    { id: 'faction', label: 'Faction' },
    { id: 'size', label: 'Size' },
    { id: 'order', label: 'Order' },
    { id: 'startactive', label: 'Active' },
  ],
  numericColumns: [
    { id: 'quotaGalaxy', label: 'Quota Galaxy', relElementPath: 'quota', attrName: 'galaxy', integer: true, minInclusive: 0 },
    { id: 'quotaCluster', label: 'Quota Cluster', relElementPath: 'quota', attrName: 'cluster', integer: true, minInclusive: 0 },
    { id: 'quotaSector', label: 'Quota Sector', relElementPath: 'quota', attrName: 'sector', integer: true, minInclusive: 0 },
    { id: 'quotaWing', label: 'Quota Wing', relElementPath: 'quota', attrName: 'wing', integer: true, minInclusive: 0 },
    { id: 'expireMin', label: 'Expire Min (s)', relElementPath: 'expirationtime', attrName: 'min', minInclusive: 0 },
    { id: 'expireMax', label: 'Expire Max (s)', relElementPath: 'expirationtime', attrName: 'max', minInclusive: 0 },
  ],
};

const MACRO_SHIP_NUMERIC: readonly BalanceNumericColumnDef[] = [
  { id: 'hullMax', label: 'Hull Max', relElementPath: 'properties/hull', attrName: 'max', minExclusive: 0 },
  { id: 'peopleCap', label: 'Crew Cap', relElementPath: 'properties/people', attrName: 'capacity', integer: true, minInclusive: 0 },
  { id: 'missileCap', label: 'Missile Cap', relElementPath: 'properties/storage', attrName: 'missile', integer: true, minInclusive: 0 },
  { id: 'rotSpeedMax', label: 'Rot Speed', relElementPath: 'properties/rotationspeed', attrName: 'max', minExclusive: 0 },
];

const MACRO_ENGINE_NUMERIC: readonly BalanceNumericColumnDef[] = [
  { id: 'thrustForward', label: 'Thrust Fwd', relElementPath: 'properties/thrust', attrName: 'forward', minExclusive: 0 },
  { id: 'thrustReverse', label: 'Thrust Rev', relElementPath: 'properties/thrust', attrName: 'reverse', minInclusive: 0 },
  { id: 'travelThrust', label: 'Travel Thrust', relElementPath: 'properties/travel', attrName: 'thrust', minExclusive: 0 },
  { id: 'travelCharge', label: 'Travel Charge', relElementPath: 'properties/travel', attrName: 'charge', minInclusive: 0 },
  { id: 'boostThrust', label: 'Boost Thrust', relElementPath: 'properties/boost', attrName: 'thrust', minExclusive: 0 },
  { id: 'boostDuration', label: 'Boost Dur', relElementPath: 'properties/boost', attrName: 'duration', minInclusive: 0 },
  { id: 'hullMax', label: 'Hull Max', relElementPath: 'properties/hull', attrName: 'max', minExclusive: 0 },
];

const MACRO_SHIELD_NUMERIC: readonly BalanceNumericColumnDef[] = [
  { id: 'shieldMax', label: 'Shield Max', relElementPath: 'properties/recharge', attrName: 'max', minExclusive: 0 },
  { id: 'shieldRate', label: 'Recharge Rate', relElementPath: 'properties/recharge', attrName: 'rate', minInclusive: 0 },
  { id: 'shieldDelay', label: 'Recharge Delay', relElementPath: 'properties/recharge', attrName: 'delay', minInclusive: 0 },
  { id: 'hullMax', label: 'Hull Max', relElementPath: 'properties/hull', attrName: 'max', minExclusive: 0 },
];

const MACRO_BULLET_NUMERIC: readonly BalanceNumericColumnDef[] = [
  { id: 'damage', label: 'Damage', relElementPath: 'properties/damage', attrName: 'value', minInclusive: 0 },
  { id: 'bulletSpeed', label: 'Speed', relElementPath: 'properties/bullet', attrName: 'speed', minExclusive: 0 },
  { id: 'bulletLifetime', label: 'Lifetime', relElementPath: 'properties/bullet', attrName: 'lifetime', minExclusive: 0 },
  { id: 'reloadRate', label: 'Reload Rate', relElementPath: 'properties/reload', attrName: 'rate', minExclusive: 0 },
  { id: 'heat', label: 'Heat', relElementPath: 'properties/heat', attrName: 'value', minInclusive: 0 },
];

export function getMacroPreset(presetId?: MacroPresetId): MacroPresetDef {
  return BALANCE_MACRO_PRESETS.find(p => p.id === presetId) ?? BALANCE_MACRO_PRESETS[0];
}

export function getBalanceSchema(domain: BalanceTableDomain, macroPresetId?: MacroPresetId): BalanceSchemaDef {
  if (domain === 'wares') return WARES_SCHEMA;
  if (domain === 'jobs') return JOBS_SCHEMA;
  const preset = getMacroPreset(macroPresetId);
  if (preset.id === 'engines') {
    return {
      domain: 'macros',
      macroPresetId: preset.id,
      contextColumns: [
        { id: 'id', label: 'Engine Macro' },
        { id: 'race', label: 'Race' },
        { id: 'mk', label: 'Mk' },
      ],
      numericColumns: MACRO_ENGINE_NUMERIC,
    };
  }
  if (preset.id === 'shields') {
    return {
      domain: 'macros',
      macroPresetId: preset.id,
      contextColumns: [
        { id: 'id', label: 'Shield Macro' },
        { id: 'race', label: 'Race' },
        { id: 'mk', label: 'Mk' },
      ],
      numericColumns: MACRO_SHIELD_NUMERIC,
    };
  }
  if (preset.id === 'bullets') {
    return {
      domain: 'macros',
      macroPresetId: preset.id,
      contextColumns: [
        { id: 'id', label: 'Bullet Macro' },
        { id: 'weaponSystem', label: 'System' },
      ],
      numericColumns: MACRO_BULLET_NUMERIC,
    };
  }
  return {
    domain: 'macros',
    macroPresetId: preset.id,
    contextColumns: [
      { id: 'id', label: 'Ship Macro' },
      { id: 'class', label: 'Class' },
      { id: 'race', label: 'Race' },
      { id: 'purpose', label: 'Purpose' },
    ],
    numericColumns: MACRO_SHIP_NUMERIC,
  };
}

export function normalizeTargetPath(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/{2,}/g, '/');
}

export function isBalanceTargetInScope(
  domain: BalanceTableDomain,
  rawTargetFile: string,
  macroPresetId?: MacroPresetId,
): boolean {
  const target = normalizeTargetPath(rawTargetFile);
  if (!target || target.startsWith('/') || /^[A-Za-z]:/.test(target) || target.split('/').includes('..')) {
    return false;
  }
  const lower = target.toLowerCase();
  if (domain === 'wares') return lower === 'libraries/wares.xml';
  if (domain === 'jobs') return lower === 'libraries/jobs.xml';
  const preset = getMacroPreset(macroPresetId);
  const prefix = `${preset.pathPrefix.toLowerCase()}/`;
  if (!lower.startsWith(prefix) || !lower.endsWith('.xml')) return false;
  const baseName = lower.slice(lower.lastIndexOf('/') + 1);
  return baseName.startsWith(preset.filePrefix.toLowerCase());
}

export function balancePatchTargetKey(targetFile: string, sel: string): string {
  return `${normalizeTargetPath(targetFile).toLowerCase()}\n${sel.trim()}`;
}

export function balanceAttributePatchSelector(
  elementSelector: string,
  attrName: string,
  hadAttrInBase: boolean,
): string {
  return hadAttrInBase ? `${elementSelector}/@${attrName}` : elementSelector;
}

function patchMatchesCell(
  patch: PatchBlock,
  targetFile: string,
  cell: Pick<BalanceTableCellState, 'elementSelector' | 'attrName' | 'hadAttrInBase'>,
): boolean {
  if (!cell.elementSelector) return false;
  if (normalizeTargetPath(patch.targetFile || '').toLowerCase() !== normalizeTargetPath(targetFile).toLowerCase()) {
    return false;
  }
  if (cell.hadAttrInBase) {
    return patch.action === 'replace' && patch.sel.trim() === `${cell.elementSelector}/@${cell.attrName}`;
  }
  return (
    (patch.action === 'add'
      && patch.sel.trim() === cell.elementSelector
      && patch.attrType === `@${cell.attrName}`)
    || (patch.action === 'replace' && patch.sel.trim() === `${cell.elementSelector}/@${cell.attrName}`)
  );
}

function isElement(node: XmlNode | null | undefined): node is XmlElement {
  return Boolean(node && node.nodeType === 1);
}

function directChildren(el: XmlElement, tagName?: string): XmlElement[] {
  const out: XmlElement[] = [];
  for (let i = 0; i < el.childNodes.length; i += 1) {
    const child = el.childNodes[i];
    if (isElement(child) && (!tagName || child.nodeName === tagName)) {
      out.push(child);
    }
  }
  return out;
}

function firstChildPath(root: XmlElement, relPath: string): XmlElement | null {
  if (relPath === '.') return root;
  const segments = relPath.split('/').filter(Boolean);
  let cur: XmlElement = root;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const matches = directChildren(cur, seg);
    if (matches.length === 0) return null;
    if (seg === 'production' && matches.length > 1) {
      const def = matches.filter(m => (m.getAttribute('method') || '') === 'default');
      if (def.length !== 1) return null;
      cur = def[0];
      continue;
    }
    if (matches.length > 1) {
      return null;
    }
    cur = matches[0];
  }
  return cur;
}

function parseXmlDocument(xml: string): XmlDocument | null {
  try {
    let fatal = false;
    const doc = new DOMParser({
      onError: level => { if (level === 'fatalError') fatal = true; },
    }).parseFromString(xml.replace(/^\uFEFF/, ''), 'text/xml');
    if (fatal || !doc || !doc.documentElement) return null;
    return doc;
  } catch {
    return null;
  }
}

export function extractBalanceTableRows(input: {
  domain: BalanceTableDomain;
  macroPresetId?: MacroPresetId;
  documents: readonly BalanceSourceDocument[];
  existingPatches?: readonly PatchBlock[];
}): BalanceTableRow[] {
  const schema = getBalanceSchema(input.domain, input.macroPresetId);
  const existingPatches = input.existingPatches || [];
  const rows: BalanceTableRow[] = [];

  for (const docInput of input.documents) {
    const targetFile = normalizeTargetPath(docInput.targetFile);
    if (!isBalanceTargetInScope(input.domain, targetFile, input.macroPresetId)) continue;
    const doc = parseXmlDocument(docInput.xml);
    if (!doc) continue;
    const root = doc.documentElement;
    if (!root) continue;

    let entities: XmlElement[] = [];
    if (input.domain === 'wares' && root.nodeName === 'wares') {
      entities = directChildren(root, 'ware').filter(el => Boolean(el.getAttribute('id')?.trim()));
    } else if (input.domain === 'jobs' && root.nodeName === 'jobs') {
      entities = directChildren(root, 'job').filter(el => Boolean(el.getAttribute('id')?.trim()));
    } else if (input.domain === 'macros' && root.nodeName === 'macros') {
      const preset = getMacroPreset(input.macroPresetId);
      entities = directChildren(root, 'macro').filter(el => {
        const name = el.getAttribute('name')?.trim();
        const cls = el.getAttribute('class')?.trim() || '';
        return Boolean(name) && cls.startsWith(preset.classPrefix);
      });
    }

    for (const entityEl of entities) {
      const entityId = input.domain === 'macros'
        ? (entityEl.getAttribute('name') || '').trim()
        : (entityEl.getAttribute('id') || '').trim();
      if (!entityId) continue;

      const entitySelector = selectorFor(entityEl);
      const context: Record<string, string> = { id: entityId };
      if (input.domain === 'wares') {
        context.group = entityEl.getAttribute('group') || '';
        context.transport = entityEl.getAttribute('transport') || '';
      } else if (input.domain === 'jobs') {
        const shipEl = directChildren(entityEl, 'ship')[0];
        const selectEl = shipEl ? directChildren(shipEl, 'select')[0] : undefined;
        const ownerEl = shipEl ? directChildren(shipEl, 'owner')[0] : undefined;
        const ordersEl = directChildren(entityEl, 'orders')[0];
        const orderEls = ordersEl ? directChildren(ordersEl, 'order') : [];
        const defaultOrder = orderEls.find(o => o.getAttribute('default') === 'true') ?? orderEls[0];
        const taskEl = directChildren(entityEl, 'task')[0];
        context.faction = selectEl?.getAttribute('faction') || ownerEl?.getAttribute('exact') || '';
        context.size = selectEl?.getAttribute('size') || '';
        context.order = defaultOrder?.getAttribute('order') || taskEl?.getAttribute('task') || '';
        context.startactive = entityEl.getAttribute('startactive') || 'true';
      } else {
        const identEl = firstChildPath(entityEl, 'properties/identification');
        context.class = entityEl.getAttribute('class') || '';
        context.race = identEl?.getAttribute('makerrace') || '';
        context.mk = identEl?.getAttribute('mk') || '';
        context.purpose = firstChildPath(entityEl, 'properties/purpose')?.getAttribute('primary') || '';
        context.weaponSystem = firstChildPath(entityEl, 'properties/weapon')?.getAttribute('system') || '';
      }

      const cells: Record<string, BalanceTableCellState> = {};
      let hasActivePatch = false;
      for (const col of schema.numericColumns) {
        const targetEl = firstChildPath(entityEl, col.relElementPath);
        if (!targetEl) {
          cells[col.id] = {
            columnId: col.id,
            available: false,
            attrName: col.attrName,
            hadAttrInBase: false,
            baseValue: '',
          };
          continue;
        }
        const elementSelector = col.relElementPath === '.' ? entitySelector : selectorFor(targetEl);
        const hadAttrInBase = targetEl.hasAttribute(col.attrName);
        const baseValue = hadAttrInBase ? String(targetEl.getAttribute(col.attrName) ?? '').trim() : '';
        const effectiveSelector = balanceAttributePatchSelector(elementSelector, col.attrName, hadAttrInBase);
        const cellMeta = { elementSelector, attrName: col.attrName, hadAttrInBase };
        const ownedPatches = existingPatches.filter(
          p => p.generatedRuleId === BALANCE_TABLE_RULE_ID && patchMatchesCell(p, targetFile, cellMeta),
        );
        const activePatch = ownedPatches[ownedPatches.length - 1];
        if (activePatch) hasActivePatch = true;
        cells[col.id] = {
          columnId: col.id,
          available: true,
          elementSelector,
          attrName: col.attrName,
          hadAttrInBase,
          baseValue,
          effectiveSelector,
          ...(activePatch ? { activePatchValue: activePatch.content.trim() } : {}),
        };
      }

      rows.push({
        rowKey: `${targetFile}#${entityId}`,
        entityId,
        targetFile,
        sourceSignature: docInput.sourceSignature,
        entitySelector,
        context,
        cells,
        hasActivePatch,
      });
    }
  }

  return rows;
}

export function queryBalanceTableRows(input: {
  rows: readonly BalanceTableRow[];
  searchQuery?: string;
  modifiedOnly?: boolean;
  dirtyRowKeys?: ReadonlySet<string>;
  sortColumnId?: string;
  sortDirection?: 'asc' | 'desc';
}): BalanceTableRow[] {
  const terms = String(input.searchQuery ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  let filtered = input.rows.filter(row => {
    if (input.modifiedOnly && !row.hasActivePatch && !input.dirtyRowKeys?.has(row.rowKey)) {
      return false;
    }
    if (!terms.length) return true;
    const haystack = [
      row.entityId,
      row.targetFile,
      ...Object.values(row.context),
    ]
      .join(' ')
      .toLowerCase();
    return terms.every(term => haystack.includes(term));
  });

  const sortCol = input.sortColumnId || 'id';
  const dir = input.sortDirection === 'desc' ? -1 : 1;

  filtered = [...filtered].sort((a, b) => {
    const aCell = a.cells[sortCol];
    const bCell = b.cells[sortCol];
    if (aCell || bCell) {
      const aRaw = aCell?.activePatchValue ?? aCell?.baseValue ?? '';
      const bRaw = bCell?.activePatchValue ?? bCell?.baseValue ?? '';
      const aNum = aRaw !== '' ? Number(aRaw) : Number.NaN;
      const bNum = bRaw !== '' ? Number(bRaw) : Number.NaN;
      const aValid = Number.isFinite(aNum);
      const bValid = Number.isFinite(bNum);
      if (aValid && bValid && aNum !== bNum) return (aNum - bNum) * dir;
      if (aValid !== bValid) return aValid ? -1 : 1;
    } else {
      const aCtx = (sortCol === 'id' ? a.entityId : a.context[sortCol] ?? '').toLowerCase();
      const bCtx = (sortCol === 'id' ? b.entityId : b.context[sortCol] ?? '').toLowerCase();
      const cmp = aCtx.localeCompare(bCtx);
      if (cmp !== 0) return cmp * dir;
    }
    return a.entityId.localeCompare(b.entityId) * dir;
  });

  return filtered;
}

function validateNumericEdit(rawValue: string, col: BalanceNumericColumnDef): { ok: true; normalized: string; num: number } | { ok: false; error: string } {
  const trimmed = String(rawValue ?? '').trim();
  if (!trimmed || !/^-?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
    return { ok: false, error: `${col.label} requires a finite number.` };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    return { ok: false, error: `${col.label} is not finite.` };
  }
  if (col.integer && !Number.isInteger(num)) {
    return { ok: false, error: `${col.label} must be an integer.` };
  }
  if (col.minExclusive !== undefined && num <= col.minExclusive) {
    return { ok: false, error: `${col.label} must be > ${col.minExclusive}.` };
  }
  if (col.minInclusive !== undefined && num < col.minInclusive) {
    return { ok: false, error: `${col.label} must be >= ${col.minInclusive}.` };
  }
  return { ok: true, normalized: String(num), num };
}

export function buildBalanceTablePatchPlan(input: {
  domain: BalanceTableDomain;
  macroPresetId?: MacroPresetId;
  documents: readonly BalanceSourceDocument[];
  existingPatches: readonly PatchBlock[];
  edits: readonly BalanceCellEditInput[];
  authority: BalanceWorkspaceAuthority;
}): BalancePatchPlan {
  const schema = getBalanceSchema(input.domain, input.macroPresetId);
  const columnMap = new Map(schema.numericColumns.map(c => [c.id, c]));
  const docMap = new Map(input.documents.map(d => [normalizeTargetPath(d.targetFile).toLowerCase(), d]));
  const liveRows = extractBalanceTableRows({
    domain: input.domain,
    macroPresetId: input.macroPresetId,
    documents: input.documents,
    existingPatches: input.existingPatches,
  });
  const rowMap = new Map(liveRows.map(r => [r.rowKey, r]));

  const findings: BalancePlanFinding[] = [];
  const changes: BalancePlannedChange[] = [];
  const upsertedPatches: PatchBlock[] = [];
  const removedPatchKeys: string[] = [];

  if (!input.edits.length) {
    findings.push({
      severity: 'error',
      code: 'BALANCE_NO_CHANGES',
      message: 'No pending table edits to preview or apply.',
    });
  }

  const dedupedEdits = new Map<string, BalanceCellEditInput>();
  for (const edit of input.edits) {
    const key = `${edit.rowKey}\0${edit.columnId}`;
    dedupedEdits.set(key, edit);
  }

  const normalizedByRow = new Map<string, Map<string, number>>();
  const pendingPatchesByFile = new Map<string, { upserts: Map<string, PatchBlock>; removes: Set<string> }>();
  const touchFile = (targetFile: string) => {
    const key = normalizeTargetPath(targetFile).toLowerCase();
    let bucket = pendingPatchesByFile.get(key);
    if (!bucket) {
      bucket = { upserts: new Map(), removes: new Set() };
      pendingPatchesByFile.set(key, bucket);
    }
    return bucket;
  };

  for (const edit of dedupedEdits.values()) {
    const normTarget = normalizeTargetPath(edit.targetFile);
    if (!isBalanceTargetInScope(input.domain, normTarget, input.macroPresetId)) {
      findings.push({
        severity: 'error',
        code: 'BALANCE_TARGET_OUT_OF_SCOPE',
        message: `Target "${edit.targetFile}" is outside the active ${input.domain} table scope.`,
        rowKey: edit.rowKey,
        targetFile: edit.targetFile,
        columnId: edit.columnId,
      });
      continue;
    }

    const col = columnMap.get(edit.columnId);
    if (!col) {
      findings.push({
        severity: 'error',
        code: 'BALANCE_COLUMN_OUT_OF_SCOPE',
        message: `Column "${edit.columnId}" is not part of the active ${input.domain} schema.`,
        rowKey: edit.rowKey,
        targetFile: normTarget,
        columnId: edit.columnId,
      });
      continue;
    }

    const sourceDoc = docMap.get(normTarget.toLowerCase());
    if (!sourceDoc || sourceDoc.sourceSignature !== edit.expectedSourceSignature) {
      findings.push({
        severity: 'error',
        code: 'BALANCE_SOURCE_STALE',
        message: `Effective source signature changed for "${normTarget}". Reload the table before applying.`,
        rowKey: edit.rowKey,
        targetFile: normTarget,
        columnId: edit.columnId,
      });
      continue;
    }

    const row = rowMap.get(edit.rowKey);
    if (!row) {
      findings.push({
        severity: 'error',
        code: 'BALANCE_ELEMENT_MISSING',
        message: `Entity "${edit.rowKey}" is no longer present in "${normTarget}".`,
        rowKey: edit.rowKey,
        targetFile: normTarget,
        columnId: edit.columnId,
      });
      continue;
    }

    const cell = row.cells[col.id];
    if (!cell || !cell.available || !cell.elementSelector || !cell.effectiveSelector) {
      findings.push({
        severity: 'error',
        code: 'BALANCE_ELEMENT_MISSING',
        message: `${row.entityId}: XML element "${col.relElementPath}" is absent for ${col.label}.`,
        rowKey: edit.rowKey,
        targetFile: normTarget,
        columnId: col.id,
      });
      continue;
    }

    if (cell.baseValue !== edit.expectedBaseValue.trim()) {
      findings.push({
        severity: 'error',
        code: 'BALANCE_SOURCE_STALE',
        message: `${row.entityId} (${col.label}) base value changed from "${edit.expectedBaseValue}" to "${cell.baseValue}".`,
        rowKey: edit.rowKey,
        targetFile: normTarget,
        columnId: col.id,
      });
      continue;
    }

    const valCheck = validateNumericEdit(edit.newValue, col);
    if (valCheck.ok === false) {
      findings.push({
        severity: 'error',
        code: 'BALANCE_VALUE_INVALID',
        message: `${row.entityId}: ${valCheck.error}`,
        rowKey: edit.rowKey,
        targetFile: normTarget,
        columnId: col.id,
      });
      continue;
    }

    let rowNums = normalizedByRow.get(row.rowKey);
    if (!rowNums) {
      rowNums = new Map();
      normalizedByRow.set(row.rowKey, rowNums);
    }
    rowNums.set(col.id, valCheck.num);

    const conflictingPatch = input.existingPatches.find(
      p => p.generatedRuleId !== BALANCE_TABLE_RULE_ID && patchMatchesCell(p, normTarget, cell),
    );
    if (conflictingPatch) {
      findings.push({
        severity: 'error',
        code: 'BALANCE_PATCH_CONFLICT',
        message: `${row.entityId} (${col.label}) conflicts with manual/external patch "${conflictingPatch.id}" on ${cell.effectiveSelector}.`,
        rowKey: edit.rowKey,
        targetFile: normTarget,
        columnId: col.id,
      });
      continue;
    }

    const attrSel = `${cell.elementSelector}/@${col.attrName}`;
    const patchKey = balancePatchTargetKey(normTarget, cell.hadAttrInBase ? attrSel : cell.elementSelector);
    const bucket = touchFile(normTarget);

    if (cell.hadAttrInBase && valCheck.normalized === cell.baseValue) {
      if (cell.activePatchValue !== undefined) {
        removedPatchKeys.push(patchKey);
        bucket.removes.add(patchKey);
        changes.push({
          rowKey: row.rowKey,
          entityId: row.entityId,
          targetFile: normTarget,
          columnId: col.id,
          oldValue: cell.activePatchValue,
          newValue: valCheck.normalized,
          selector: attrSel,
          action: 'revert',
        });
      }
      continue;
    }

    const existingOwned = input.existingPatches.find(
      p => p.generatedRuleId === BALANCE_TABLE_RULE_ID && patchMatchesCell(p, normTarget, cell),
    );
    const patch: PatchBlock = cell.hadAttrInBase
      ? {
          id: existingOwned?.id || `bt_${fnvHash(`${normTarget}\n${attrSel}`).slice(0, 10)}`,
          sel: attrSel,
          action: 'replace',
          content: valCheck.normalized,
          note: existingOwned?.note || '',
          targetFile: normTarget,
          includeInBuild: true,
          generatedRuleId: BALANCE_TABLE_RULE_ID,
          sourceSignature: sourceDoc.sourceSignature,
        }
      : {
          id: existingOwned?.id || `bt_${fnvHash(`${normTarget}\n${cell.elementSelector}\n@${col.attrName}`).slice(0, 10)}`,
          sel: cell.elementSelector,
          action: 'add',
          attrType: `@${col.attrName}`,
          content: valCheck.normalized,
          note: existingOwned?.note || '',
          targetFile: normTarget,
          includeInBuild: true,
          generatedRuleId: BALANCE_TABLE_RULE_ID,
          sourceSignature: sourceDoc.sourceSignature,
        };

    upsertedPatches.push(patch);
    bucket.upserts.set(balancePatchTargetKey(normTarget, patch.sel) + `\0${patch.attrType || ''}`, patch);
    changes.push({
      rowKey: row.rowKey,
      entityId: row.entityId,
      targetFile: normTarget,
      columnId: col.id,
      oldValue: cell.activePatchValue ?? (cell.hadAttrInBase ? cell.baseValue : '(absent)'),
      newValue: valCheck.normalized,
      selector: cell.hadAttrInBase ? attrSel : `${cell.elementSelector} (@${col.attrName})`,
      action: cell.hadAttrInBase ? 'replace' : 'add',
    });
  }

  // Row-level semantic ordering checks (ware min<=avg<=max, job expire min<=max)
  for (const [rowKey, editedNums] of normalizedByRow.entries()) {
    const row = rowMap.get(rowKey);
    if (!row) continue;
    const effectiveNumber = (colId: string): number | undefined => {
      if (editedNums.has(colId)) return editedNums.get(colId);
      const cell = row.cells[colId];
      if (!cell?.available) return undefined;
      const raw = cell.activePatchValue ?? cell.baseValue;
      if (!raw) return undefined;
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : undefined;
    };

    if (input.domain === 'wares') {
      const pMin = effectiveNumber('priceMin');
      const pAvg = effectiveNumber('priceAverage');
      const pMax = effectiveNumber('priceMax');
      if (pMin !== undefined && pAvg !== undefined && pMin > pAvg) {
        findings.push({
          severity: 'error',
          code: 'BALANCE_VALUE_INVALID',
          message: `${row.entityId}: Min Price (${pMin}) cannot exceed Avg Price (${pAvg}).`,
          rowKey,
          targetFile: row.targetFile,
          columnId: 'priceMin',
        });
      }
      if (pAvg !== undefined && pMax !== undefined && pAvg > pMax) {
        findings.push({
          severity: 'error',
          code: 'BALANCE_VALUE_INVALID',
          message: `${row.entityId}: Avg Price (${pAvg}) cannot exceed Max Price (${pMax}).`,
          rowKey,
          targetFile: row.targetFile,
          columnId: 'priceAverage',
        });
      }
    } else if (input.domain === 'jobs') {
      const eMin = effectiveNumber('expireMin');
      const eMax = effectiveNumber('expireMax');
      if (eMin !== undefined && eMax !== undefined && eMin > eMax) {
        findings.push({
          severity: 'error',
          code: 'BALANCE_VALUE_INVALID',
          message: `${row.entityId}: Expire Min (${eMin}) cannot exceed Expire Max (${eMax}).`,
          rowKey,
          targetFile: row.targetFile,
          columnId: 'expireMin',
        });
      }
    }
  }

  const touchedFiles = [...pendingPatchesByFile.keys()].sort();
  const fileDiffs: BalancePreviewFileDiff[] = [];
  for (const fileLower of touchedFiles) {
    const doc = docMap.get(fileLower);
    const bucket = pendingPatchesByFile.get(fileLower)!;
    if (!doc) continue;

    const existingForFile = input.existingPatches.filter(
      p => normalizeTargetPath(p.targetFile || '').toLowerCase() === fileLower,
    );
    const mergedForFile: PatchBlock[] = [];
    const seenKeys = new Set<string>();
    for (const patch of existingForFile) {
      const patchKey = balancePatchTargetKey(doc.targetFile, patch.sel);
      if (patch.generatedRuleId === BALANCE_TABLE_RULE_ID && bucket.removes.has(patchKey)) {
        continue;
      }
      const upsertKey = patchKey + `\0${patch.attrType || ''}`;
      const replacement = bucket.upserts.get(upsertKey);
      if (replacement && patch.generatedRuleId === BALANCE_TABLE_RULE_ID) {
        mergedForFile.push(replacement);
        seenKeys.add(upsertKey);
      } else {
        mergedForFile.push(patch);
      }
    }
    for (const [upsertKey, patch] of bucket.upserts.entries()) {
      if (!seenKeys.has(upsertKey)) mergedForFile.push(patch);
    }

    const diffXml = compileDiffDocument(mergedForFile, doc.targetFile);
    const simulation = simulateXmlDiff(doc.xml, diffXml);
    if (!simulation.ok) {
      for (const simFinding of simulation.findings.filter(f => f.severity === 'error')) {
        findings.push({
          severity: 'error',
          code: 'BALANCE_SIMULATION_FAILED',
          message: `${doc.targetFile}: ${simFinding.message}`,
          targetFile: doc.targetFile,
        });
      }
    }
    fileDiffs.push({
      targetFile: doc.targetFile,
      sourceSignature: doc.sourceSignature,
      diffXml,
      simulationOk: simulation.ok,
      patchCount: bucket.upserts.size,
      removedCount: bucket.removes.size,
    });
  }

  const planHash = fnvHash(stableStringify({
    domain: input.domain,
    macroPresetId: input.macroPresetId || null,
    authority: {
      workspaceId: input.authority.workspaceId,
      authorityEpoch: input.authority.authorityEpoch,
      selectionRevision: input.authority.selectionRevision,
    },
    upserts: upsertedPatches.map(p => [p.targetFile, p.action, p.sel, p.attrType || '', p.content, p.sourceSignature]),
    removes: removedPatchKeys,
    diffs: fileDiffs.map(d => [d.targetFile, d.sourceSignature, d.diffXml]),
  }));

  for (const patch of upsertedPatches) {
    patch.generatedPlanHash = planHash;
  }

  const ok = findings.every(f => f.severity !== 'error')
    && changes.length > 0
    && fileDiffs.every(d => d.simulationOk);

  return {
    ok,
    domain: input.domain,
    ...(input.macroPresetId ? { macroPresetId: input.macroPresetId } : {}),
    planHash,
    authority: {
      workspaceId: input.authority.workspaceId,
      authorityEpoch: input.authority.authorityEpoch,
      selectionRevision: input.authority.selectionRevision,
    },
    findings,
    changes,
    upsertedPatches,
    removedPatchKeys,
    fileDiffs,
  };
}

export function mergeBalanceTablePatches(input: {
  existingPatches: readonly PatchBlock[];
  plan: BalancePatchPlan;
  currentAuthority: BalanceWorkspaceAuthority;
}): BalanceMergeResult {
  if (!input.plan.ok) {
    return {
      ok: false,
      code: 'BALANCE_PLAN_INVALID',
      error: input.plan.findings[0]?.message || 'Balance table plan is blocked by validation findings.',
    };
  }
  const { authority: expected } = input.plan;
  const { currentAuthority: current } = input;
  if (
    current.pending
    || current.workspaceId !== expected.workspaceId
    || current.authorityEpoch !== expected.authorityEpoch
    || current.selectionRevision !== expected.selectionRevision
  ) {
    return {
      ok: false,
      code: 'BALANCE_AUTHORITY_STALE',
      error: 'The workspace revision changed after preview. Re-preview the table edits before applying.',
    };
  }

  const removeSet = new Set(input.plan.removedPatchKeys);
  const upsertByIdentity = new Map<string, PatchBlock>();
  for (const patch of input.plan.upsertedPatches) {
    const key = `${balancePatchTargetKey(patch.targetFile || '', patch.sel)}\0${patch.attrType || ''}`;
    upsertByIdentity.set(key, { ...patch });
  }

  const nextPatches: PatchBlock[] = [];
  const appliedKeys = new Set<string>();
  let removedCount = 0;

  for (const existing of input.existingPatches) {
    const baseKey = balancePatchTargetKey(existing.targetFile || '', existing.sel);
    if (existing.generatedRuleId === BALANCE_TABLE_RULE_ID && removeSet.has(baseKey)) {
      removedCount += 1;
      continue;
    }
    const idKey = `${baseKey}\0${existing.attrType || ''}`;
    const replacement = upsertByIdentity.get(idKey);
    if (replacement && existing.generatedRuleId === BALANCE_TABLE_RULE_ID) {
      nextPatches.push(replacement);
      appliedKeys.add(idKey);
    } else {
      nextPatches.push(existing);
    }
  }

  for (const [idKey, patch] of upsertByIdentity.entries()) {
    if (!appliedKeys.has(idKey)) {
      nextPatches.push(patch);
    }
  }

  return {
    ok: true,
    patches: nextPatches,
    upsertedCount: input.plan.upsertedPatches.length,
    removedCount,
  };
}
