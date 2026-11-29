/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Canonical loose/unpacked X4 reference corpus.
 *
 * This deliberately reads ONLY the configured unpacked reference root plus official
 * `extensions/ego_dlc_*` overlays. Mod workspaces and arbitrary extensions never teach
 * these sets. X4 diff payloads are treated as an ID union (base first, then sorted DLCs),
 * which is sufficient for existence checks and preserves first-definition provenance.
 */

import fs from 'fs';
import { createHash } from 'node:crypto';
import os from 'os';
import path from 'path';
import { DOMParser } from '@xmldom/xmldom';
import { parseScriptProperties, SCRIPT_PROPERTY_XSD_SOURCES, type ScriptPropertyIndex } from './scriptProperties';
import { parseLocalizationXml, resolveLocName, type LocalizationMap } from './x4ObjectIndex';
import { getCurrentReferenceManifestGeneration, listReferenceManifestFiles } from './referenceManifest';
import { directElementChildren, type ElementLike } from './xmlLite';

export type ReferenceSource = 'base' | `ego_dlc_${string}`;
export type FactionCategory = 'political' | 'player' | 'system' | 'hostile';

export interface FactionReference {
  id: string;
  name: string;
  source: ReferenceSource;
  category: FactionCategory;
  /** Derived authoring filter: true only for diplomacy-capable political factions. */
  isreal: boolean;
}

export interface WareReference {
  id: string;
  name: string;
  group: string;
  tags: string[];
  source: ReferenceSource;
}

export interface SectorReference {
  id: string;
  name: string;
  source: ReferenceSource;
}

export interface JobReference {
  id: string;
  name: string;
  source: ReferenceSource;
  path: string;
}

export interface TextPageReference {
  id: string;
  source: ReferenceSource;
  path: string;
}

export interface OverrideOrderCallSite {
  line: number;
  orderId: string;
  rawOrderExpr: string;
  targetObject: string | null;
  immediate: boolean;
  override: string;
}

export interface OverrideOrderIssuerReference extends OverrideOrderCallSite {
  scriptKind: 'aiscript' | 'md';
  scriptId: string;
  source: ReferenceSource;
  path: string;
}

export interface OverrideOrderIndexResult {
  generation: string;
  scannedAiScripts: number;
  scannedMdScripts: number;
  total: number;
  byOrderId: Record<string, number>;
  items: OverrideOrderIssuerReference[];
}

export interface AIScriptReference {
  id: string;
  name: string;
  source: ReferenceSource;
  path: string;
  order: AIScriptOrderReference | null;
  overrideOrders?: OverrideOrderCallSite[];
}

export interface AIScriptOrderReference {
  /** Authored order ID, separate from the owning script name. */
  id: string | null;
  category: string | null;
  /** Header flag. A parameter's infinite value may also make the order infinite. */
  infinite: boolean;
  params: Array<{
    name: string | null;
    type: string | null;
    default: string | null;
    required: boolean;
    infiniteValue: string | null;
  }>;
}

export type CanonicalSymbolKind = 'faction' | 'ware' | 'sector' | 'macro' | 'job' | 'aiscript';

export interface CanonicalSymbol {
  kind: CanonicalSymbolKind;
  id: string;
  name?: string;
  source: ReferenceSource | 'project';
  path: string;
  selector?: string;
  detail?: string;
}

export interface ScriptPropertyRecord {
  name: string;
  result: string;
  type: string;
}

export interface ScriptPropertyReference {
  kind: 'keyword' | 'datatype';
  name: string;
  parent?: string;
  pseudo?: boolean;
  dynamic: boolean;
  importedEnum?: boolean;
  dynamicResultType?: string;
  properties: ScriptPropertyRecord[];
  /** Function-like selector properties; X4 stores these as `<property>` records too. */
  functions: ScriptPropertyRecord[];
}

export interface ReferenceCorpus {
  root: string;
  generatedAt: string;
  signature: string;
  /** Complete all-file manifest generation used for discovery, when available. */
  manifestGeneration?: string;
  sourceFiles: string[];
  factions: FactionReference[];
  wares: WareReference[];
  jobs: JobReference[];
  aiScripts: AIScriptReference[];
  sectors: SectorReference[];
  textPages?: TextPageReference[];
  symbols: CanonicalSymbol[];
  scriptProperties: ScriptPropertyReference[];
  /** Exact ordered bytes consumed by the property parser; absent on older/manual corpus values. */
  scriptPropertySourceInputs?: ScriptPropertyIndex['sourceInputs'];
  references: {
    macros: Set<string>;
    wares: Set<string>;
    factions: Set<string>;
    sectors: Set<string>;
    jobs: Set<string>;
    aiScripts: Set<string>;
    textPages?: Set<string>;
  };
}

type ReferenceFileKind = 'factions' | 'wares' | 'jobs' | 'aiscript' | 'scriptproperties' | 'scriptproperties-xsd' | 'localization' | 'map' | 'macro-index';
interface ReferenceFile {
  absolute: string;
  relative: string;
  source: ReferenceSource;
  kind: ReferenceFileKind;
  stamp: fs.Stats;
}

interface CachedManifestSelection {
  generation: string;
  entries: Array<Omit<ReferenceFile, 'stamp'>>;
}

let cache: {
  root: string;
  signature: string;
  corpus: ReferenceCorpus;
  checkedAt: number;
  manifestSelection?: CachedManifestSelection;
} | null = null;
const REFERENCE_SIGNATURE_CHECK_MS = 1000;
const cacheStats = {
  manifestSelections: 0,
  manifestSelectionReuses: 0,
  physicalStatRechecks: 0,
  corpusRebuilds: 0,
};

export function getReferenceCorpusStats() { return { ...cacheStats }; }
export function resetReferenceCorpusStats(): void {
  cacheStats.manifestSelections = 0;
  cacheStats.manifestSelectionReuses = 0;
  cacheStats.physicalStatRechecks = 0;
  cacheStats.corpusRebuilds = 0;
}
export function expireReferenceCorpusCheckCache(): void {
  if (cache) cache.checkedAt = 0;
}

function isDirectory(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function referenceFileStat(filePath: string): fs.Stats | undefined {
  try {
    const stamp = fs.statSync(filePath);
    if (stamp.isFile()) return stamp;
  } catch { /* An unavailable entry is omitted from discovery. */ }
}

function forward(p: string): string { return p.replace(/\\/g, '/'); }

function labelFromId(id: string): string {
  return id.replace(/_macro$/i, '').replace(/[_-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

function attrs(el: any, name: string): string {
  return String(el?.getAttribute?.(name) || '');
}

function parseXml(xml: string): any | null {
  try {
    // Several canonical index files begin with a UTF-8 BOM. xmldom otherwise
    // treats the following XML declaration as position 1 and rejects the file.
    const normalized = xml.replace(/^\uFEFF/, '');
    const doc = new DOMParser({ onError: () => { /* tolerate recoverable corpus noise */ } }).parseFromString(normalized, 'text/xml');
    return doc?.documentElement ? doc : null;
  } catch { return null; }
}

function walkXml(dir: string, out: string[]): void {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkXml(full, out);
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.xml')) out.push(full);
  }
}

function referenceKind(relativeInput: string): ReferenceFileKind | null {
  const relative = forward(relativeInput).toLowerCase();
  const parts = relative.split('/');
  const inner = parts[0] === 'extensions' && parts.length > 2 ? parts.slice(2).join('/') : relative;
  if (inner === 'libraries/factions.xml') return 'factions';
  if (inner === 'libraries/wares.xml') return 'wares';
  if (inner === 'libraries/jobs.xml') return 'jobs';
  if (inner === 'libraries/scriptproperties.xml') return 'scriptproperties';
  if (inner === 'libraries/aiscripts.xsd' || inner === 'libraries/common.xsd' || inner === 'libraries/md.xsd') return 'scriptproperties-xsd';
  if (inner === 'index/macros.xml') return 'macro-index';
  if (inner.startsWith('aiscripts/') && inner.endsWith('.xml')) return 'aiscript';
  if (inner.startsWith('t/') && /-l044\.xml$/i.test(inner)) return 'localization';
  if (inner.startsWith('maps/') && inner.endsWith('.xml')) return 'map';
  return null;
}

function discoverReferenceFiles(
  rootInput: string,
  previousSelection?: CachedManifestSelection,
): { files: ReferenceFile[]; manifestGeneration?: string; manifestSelection?: CachedManifestSelection } {
  const root = path.resolve(rootInput);
  if (!isDirectory(root)) return { files: [] };
  if (previousSelection) {
    const currentGeneration = getCurrentReferenceManifestGeneration(root);
    if (currentGeneration && currentGeneration === previousSelection.generation) {
      cacheStats.manifestSelectionReuses++;
      const files: ReferenceFile[] = [];
      for (const entry of previousSelection.entries) {
        cacheStats.physicalStatRechecks++;
        const stamp = referenceFileStat(entry.absolute);
        if (!stamp) continue;
        files.push({ ...entry, stamp });
      }
      if (files.length) {
        return { files, manifestGeneration: currentGeneration, manifestSelection: previousSelection };
      }
    }
  }
  // Query by both consumer and intrinsic location. Older persisted manifest generations
  // predate jobs/AI-script classification; intrinsic queries keep corpus loading correct
  // until the background refresh atomically replaces that generation.
  cacheStats.manifestSelections++;
  const manifests = [
    listReferenceManifestFiles(root, { consumer: 'reference-corpus' }, 20_000),
    listReferenceManifestFiles(root, { q: 'libraries/jobs.xml' }, 1_000),
    listReferenceManifestFiles(root, { domain: 'aiscripts', extension: '.xml' }, 20_000),
    listReferenceManifestFiles(root, { domain: 'libraries', extension: '.xsd' }, 1_000),
  ].filter((value): value is NonNullable<typeof value> => Boolean(value));
  if (manifests.length) {
    const records = new Map<string, (typeof manifests)[number]['files'][number]>();
    for (const manifest of manifests) for (const record of manifest.files) records.set(record.path.toLowerCase(), record);
    const files = [...records.values()]
      .map(record => {
        const kind = referenceKind(record.path);
        if (!kind || (record.source !== 'base' && !/^ego_dlc_/i.test(record.source))) return null;
        const absolute = path.join(root, ...record.path.split('/'));
        const stamp = referenceFileStat(absolute);
        if (!stamp) return null;
        return { absolute, relative: record.path, source: record.source as ReferenceSource, kind, stamp } satisfies ReferenceFile;
      })
      .filter((file): file is ReferenceFile => Boolean(file))
      .sort((a, b) => (Number(a.source !== 'base') - Number(b.source !== 'base')) || a.source.localeCompare(b.source) || a.relative.localeCompare(b.relative));
    if (files.length) {
      const manifestGeneration = manifests[0].generation;
      const manifestSelection: CachedManifestSelection = {
        generation: manifestGeneration,
        entries: files.map(({ absolute, relative, source, kind }) => ({ absolute, relative, source, kind })),
      };
      return { files, manifestGeneration, manifestSelection };
    }
  }
  const files: ReferenceFile[] = [];
  const seen = new Set<string>();
  const add = (absolute: string, source: ReferenceSource, kind: ReferenceFileKind) => {
    const key = absolute.toLowerCase();
    if (seen.has(key)) return;
    const stamp = referenceFileStat(absolute);
    if (!stamp) return;
    seen.add(key);
    files.push({ absolute, relative: forward(path.relative(root, absolute)), source, kind, stamp });
  };
  const addTree = (dir: string, source: ReferenceSource, kind: ReferenceFileKind, filter?: (p: string) => boolean) => {
    const found: string[] = [];
    if (isDirectory(dir)) walkXml(dir, found);
    found.sort((a, b) => a.localeCompare(b));
    for (const f of found) if (!filter || filter(f)) add(f, source, kind);
  };
  const addSource = (base: string, source: ReferenceSource) => {
    add(path.join(base, 'libraries', 'factions.xml'), source, 'factions');
    add(path.join(base, 'libraries', 'wares.xml'), source, 'wares');
    add(path.join(base, 'libraries', 'jobs.xml'), source, 'jobs');
    add(path.join(base, 'libraries', 'scriptproperties.xml'), source, 'scriptproperties');
    for (const xsd of SCRIPT_PROPERTY_XSD_SOURCES) add(path.join(base, 'libraries', xsd), source, 'scriptproperties-xsd');
    add(path.join(base, 'index', 'macros.xml'), source, 'macro-index');
    addTree(path.join(base, 't'), source, 'localization', p => /-l044\.xml$/i.test(p));
    addTree(path.join(base, 'maps'), source, 'map');
    addTree(path.join(base, 'aiscripts'), source, 'aiscript');
  };

  addSource(root, 'base');
  const extRoot = path.join(root, 'extensions');
  let extensions: fs.Dirent[] = [];
  try { extensions = fs.readdirSync(extRoot, { withFileTypes: true }); } catch { /* no DLC folder */ }
  for (const ext of extensions.filter(e => e.isDirectory() && /^ego_dlc_/i.test(e.name)).sort((a, b) => a.name.localeCompare(b.name))) {
    addSource(path.join(extRoot, ext.name), ext.name.toLowerCase() as ReferenceSource);
  }
  return { files };
}

function signatureFor(files: ReferenceFile[]): string {
  return files.map(({ relative, stamp }) =>
    `${relative.toLowerCase()}|${stamp.size}|${Math.floor(stamp.mtimeMs)}|${Math.floor(stamp.ctimeMs)}`,
  ).join('\n');
}

function factionCategory(id: string, tags: string[]): FactionCategory {
  const tagSet = new Set(tags.map(t => t.toLowerCase()));
  if (id.toLowerCase() === 'player') return 'player';
  if (tagSet.has('hidden')) return 'system';
  if (tagSet.has('nodiplomacyselection') || tagSet.has('aggressive')) return 'hostile';
  return 'political';
}

function parseFactions(files: ReferenceFile[], loc: LocalizationMap): FactionReference[] {
  const found = new Map<string, FactionReference>();
  for (const file of files.filter(f => f.kind === 'factions')) {
    const doc = parseXml(fs.readFileSync(file.absolute, 'utf8'));
    if (!doc) continue;
    const nodes = doc.getElementsByTagName('faction');
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      const id = attrs(el, 'id').trim().toLowerCase();
      if (!id || found.has(id)) continue; // base/first introducing DLC owns provenance
      const tags = attrs(el, 'tags').split(/\s+/).filter(Boolean);
      const category = factionCategory(id, tags);
      const rawName = attrs(el, 'name');
      found.set(id, {
        id,
        name: resolveLocName(rawName, loc) || (rawName && !/^\{\s*\d+\s*,/.test(rawName) ? rawName : labelFromId(id)),
        source: file.source,
        category,
        isreal: category === 'political',
      });
    }
  }
  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function parseWares(files: ReferenceFile[], loc: LocalizationMap): WareReference[] {
  const found = new Map<string, WareReference>();
  for (const file of files.filter(f => f.kind === 'wares')) {
    const doc = parseXml(fs.readFileSync(file.absolute, 'utf8'));
    if (!doc) continue;
    const nodes = doc.getElementsByTagName('ware');
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      const id = attrs(el, 'id').trim().toLowerCase();
      if (!id || found.has(id)) continue;
      const rawName = attrs(el, 'name');
      found.set(id, {
        id,
        name: resolveLocName(rawName, loc) || (rawName && !/^\{\s*\d+\s*,/.test(rawName) ? rawName : labelFromId(id)),
        group: attrs(el, 'group'),
        tags: attrs(el, 'tags').split(/\s+/).filter(Boolean),
        source: file.source,
      });
    }
  }
  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function parseJobs(files: ReferenceFile[], loc: LocalizationMap): JobReference[] {
  const found = new Map<string, JobReference>();
  for (const file of files.filter(f => f.kind === 'jobs')) {
    const doc = parseXml(fs.readFileSync(file.absolute, 'utf8'));
    if (!doc) continue;
    const nodes = doc.getElementsByTagName('job');
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      const id = attrs(el, 'id').trim().toLowerCase();
      if (!id || found.has(id)) continue;
      const rawName = attrs(el, 'name');
      found.set(id, {
        id,
        name: resolveLocName(rawName, loc) || (rawName && !/^\{\s*\d+\s*,/.test(rawName) ? rawName : labelFromId(id)),
        source: file.source,
        path: file.relative,
      });
    }
  }
  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function parseAIScriptOrder(root: ElementLike): AIScriptOrderReference | null {
  const [order] = directElementChildren(root, 'order');
  if (!order) return null;
  const [params] = directElementChildren(order, 'params');
  const enabled = (value: string | null) => /^(true|1)$/.test(value?.trim() ?? '');
  return {
    id: order.getAttribute('id'),
    category: order.getAttribute('category'),
    infinite: enabled(order.getAttribute('infinite')),
    params: (params ? directElementChildren(params, 'param') : []).map(param => {
      const defaultValue = param.getAttribute('default');
      const required = param.getAttribute('required');
      return {
        name: param.getAttribute('name'),
        type: param.getAttribute('type'),
        default: defaultValue,
        required: required === null ? defaultValue === null : enabled(required),
        infiniteValue: param.getAttribute('infinitevalue'),
      };
    }),
  };
}


/** Read an unambiguous authored order header from a complete workspace AI document. */
export function readAIScriptOrderId(content: string): string | null {
  const root: ElementLike | undefined = parseXml(content)?.documentElement;
  if (root?.nodeName !== 'aiscript') return null;
  const orders = directElementChildren(root, 'order');
  return orders.length === 1 ? orders[0].getAttribute('id') : null;
}

function extractOverrideOrderCallSites(doc: any): OverrideOrderCallSite[] {
  const out: OverrideOrderCallSite[] = [];
  const nodes = doc?.getElementsByTagName?.('create_order');
  if (!nodes) return out;
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    if (el?.namespaceURI) continue;
    const overrideVal = attrs(el, 'override').trim();
    if (!overrideVal || /^(false|0)$/i.test(overrideVal)) continue;
    const rawOrderExpr = attrs(el, 'id').trim();
    const unquoted = rawOrderExpr.match(/^'([^']*)'$/)?.[1] ?? rawOrderExpr;
    const targetObject = attrs(el, 'object').trim() || null;
    const immediate = /^(true|1)$/i.test(attrs(el, 'immediate').trim());
    out.push({
      line: typeof el.lineNumber === 'number' && el.lineNumber > 0 ? el.lineNumber : 1,
      orderId: unquoted || '(dynamic)',
      rawOrderExpr: rawOrderExpr || '(unset)',
      targetObject,
      immediate,
      override: overrideVal,
    });
  }
  return out;
}

function parseAIScripts(files: ReferenceFile[]): AIScriptReference[] {
  const found = new Map<string, AIScriptReference>();
  for (const file of files.filter(f => f.kind === 'aiscript')) {
    const raw = fs.readFileSync(file.absolute, 'utf8');
    const doc = parseXml(raw);
    if (!doc) continue;
    const root = doc.documentElement;
    if (String(root?.tagName || '').toLowerCase() !== 'aiscript') continue;
    const id = attrs(root, 'name').trim().toLowerCase();
    if (!id || found.has(id)) continue;
    const overrideOrders = /\bcreate_order\b/.test(raw) && /\boverride\s*=/.test(raw)
      ? extractOverrideOrderCallSites(doc)
      : [];
    found.set(id, {
      id,
      name: labelFromId(id),
      source: file.source,
      path: file.relative,
      order: parseAIScriptOrder(root),
      ...(overrideOrders.length > 0 ? { overrideOrders } : {}),
    });
  }
  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function parseSectorsAndMacros(files: ReferenceFile[], loc: LocalizationMap): {
  sectors: SectorReference[];
  macros: Set<string>;
  macroDefinitions: Map<string, { source: ReferenceSource; path: string }>;
} {
  const sectors = new Map<string, SectorReference>();
  const macroDefinitions = new Map<string, { source: ReferenceSource; path: string }>();
  const addMacro = (id: string, file: ReferenceFile) => {
    if (id && !macroDefinitions.has(id)) macroDefinitions.set(id, { source: file.source, path: file.relative });
  };
  for (const file of files.filter(f => f.kind === 'macro-index' || f.kind === 'map')) {
    const doc = parseXml(fs.readFileSync(file.absolute, 'utf8'));
    if (!doc) continue;
    if (file.kind === 'macro-index') {
      const entries = doc.getElementsByTagName('entry');
      for (let i = 0; i < entries.length; i++) {
        const id = attrs(entries[i], 'name').trim().toLowerCase();
        addMacro(id, file);
      }
    }
    const nodes = doc.getElementsByTagName('macro');
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      const id = attrs(el, 'name').trim().toLowerCase();
      if (!id) continue;
      addMacro(id, file);
      if (attrs(el, 'class').toLowerCase() !== 'sector' || sectors.has(id)) continue;
      const identifications = el.getElementsByTagName('identification');
      const rawName = identifications.length ? attrs(identifications[0], 'name') : '';
      sectors.set(id, {
        id,
        name: resolveLocName(rawName, loc) || labelFromId(id),
        source: file.source,
      });
    }
  }
  return {
    sectors: [...sectors.values()].sort((a, b) => a.id.localeCompare(b.id)),
    macros: new Set(macroDefinitions.keys()),
    macroDefinitions,
  };
}

function parsePropertyReferences(files: ReferenceFile[]): {
  properties: ScriptPropertyReference[]; sourceInputs: NonNullable<ScriptPropertyIndex['sourceInputs']>;
} {
  const sourceInputs: { path: string; source: string; sha256: string }[] = [];
  const found = new Map<string, ScriptPropertyReference>();
  const merge = (
    kind: ScriptPropertyReference['kind'],
    nameInput: string,
    propertiesInput: ScriptPropertyRecord[],
    parent?: string,
    dynamic = false,
    dynamicResultType?: string,
    pseudo?: boolean,
    importedEnum?: boolean,
  ) => {
    const name = nameInput.trim().toLowerCase();
    if (!name) return;
    const key = `${kind}:${name}`;
    const existing = found.get(key);
    const propertyMap = new Map((existing?.properties || []).map(property => [property.name, property]));
    for (const property of propertiesInput) propertyMap.set(property.name, { ...property });
    const properties = [...propertyMap.values()];
    found.set(key, existing ? {
      ...existing,
      parent: parent || existing.parent,
      pseudo: pseudo ?? existing.pseudo,
      dynamic: existing.dynamic || dynamic,
      importedEnum: importedEnum ?? existing.importedEnum,
      dynamicResultType: dynamicResultType || existing.dynamicResultType,
      properties,
      functions: properties.filter(property => /[.<{]/.test(property.name)),
    } : {
      kind,
      name,
      parent,
      pseudo,
      dynamic,
      importedEnum,
      dynamicResultType,
      properties,
      functions: properties.filter(property => /[.<{]/.test(property.name)),
    });
  };
  for (const file of files.filter(f => f.kind === 'scriptproperties')) {
    const bytes = fs.readFileSync(file.absolute);
    const xml = bytes.toString('utf8');
    sourceInputs.push(Object.freeze({
      path: file.relative, source: file.source, sha256: createHash('sha256').update(bytes).digest('hex'),
    }));
    const dirAbs = path.dirname(file.absolute);
    const dirRel = path.posix.dirname(forward(file.relative));
    const xsdSources: Record<string, string> = {};
    for (const xsdName of SCRIPT_PROPERTY_XSD_SOURCES) {
      const xsdAbs = path.join(dirAbs, xsdName);
      if (!referenceFileStat(xsdAbs)) continue;
      const xsdBytes = fs.readFileSync(xsdAbs);
      xsdSources[xsdName] = xsdBytes.toString('utf8');
      sourceInputs.push(Object.freeze({
        path: `${dirRel}/${xsdName}`,
        source: file.source,
        sha256: createHash('sha256').update(xsdBytes).digest('hex'),
      }));
    }
    const model = parseScriptProperties(xml, Object.keys(xsdSources).length ? { xsdSources } : undefined);
    for (const entry of [...model.keywords.values(), ...model.datatypes.values()]) {
      merge(entry.kind, entry.name, entry.properties, entry.parent, entry.dynamic, entry.dynamicResultType, entry.pseudo, entry.importedEnum);
    }
    // DLC diffs commonly add properties directly to an existing datatype/keyword,
    // with the owner present only in the selector rather than as a payload element.
    const document = parseXml(xml);
    if (!document) continue;
    for (const patchTag of ['add', 'replace']) {
      const patches = document.getElementsByTagName(patchTag);
      for (let i = 0; i < patches.length; i++) {
        const selector = attrs(patches[i], 'sel');
        const owner = selector.match(/(?:^|\/)(datatype|keyword)\s*\[\s*@name\s*=\s*(['"])([^'"]+)\2\s*\]/i);
        if (!owner) continue;
        const propertyNodes = patches[i].getElementsByTagName('property');
        const properties: ScriptPropertyRecord[] = [];
        for (let j = 0; j < propertyNodes.length; j++) {
          const name = attrs(propertyNodes[j], 'name').trim();
          if (name) properties.push({ name, result: attrs(propertyNodes[j], 'result'), type: attrs(propertyNodes[j], 'type') });
        }
        if (properties.length) merge(owner[1].toLowerCase() as ScriptPropertyReference['kind'], owner[3], properties);
      }
    }
  }
  return {
    properties: [...found.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name)),
    sourceInputs: Object.freeze(sourceInputs),
  };
}

function buildCorpus(root: string, files: ReferenceFile[], signature: string, manifestGeneration?: string): ReferenceCorpus {
  const loc: LocalizationMap = new Map();
  const textPageMap = new Map<string, TextPageReference>();
  for (const file of files.filter(f => f.kind === 'localization')) {
    try {
      const raw = fs.readFileSync(file.absolute, 'utf8');
      parseLocalizationXml(raw, loc);
      const unmasked = raw.replace(/<!--[\s\S]*?-->/g, ' ');
      for (const pageMatch of unmasked.matchAll(/<page\b[^>]*\bid\s*=\s*["'](\d+)["']/gi)) {
        const numericId = String(Number(pageMatch[1]));
        if (!textPageMap.has(numericId)) {
          textPageMap.set(numericId, { id: numericId, source: file.source, path: file.relative });
        }
      }
    } catch { /* one bad language file cannot erase IDs */ }
  }
  const textPages = [...textPageMap.values()].sort((a, b) => Number(a.id) - Number(b.id) || a.id.localeCompare(b.id));
  const factions = parseFactions(files, loc);
  const wares = parseWares(files, loc);
  const jobs = parseJobs(files, loc);
  const aiScripts = parseAIScripts(files);
  const { sectors, macros, macroDefinitions } = parseSectorsAndMacros(files, loc);
  const scriptProperties = parsePropertyReferences(files);
  const factionIds = new Set<string>();
  for (const f of factions) { factionIds.add(f.id); factionIds.add(`faction.${f.id}`); }
  const symbols: CanonicalSymbol[] = [
    ...factions.map(value => ({ kind: 'faction' as const, id: value.id, name: value.name, source: value.source, path: 'libraries/factions.xml', selector: `/factions/faction[@id='${value.id}']`, detail: `${value.category}${value.isreal ? ' · political' : ''}` })),
    ...wares.map(value => ({ kind: 'ware' as const, id: value.id, name: value.name, source: value.source, path: 'libraries/wares.xml', selector: `/wares/ware[@id='${value.id}']`, detail: [value.group, ...value.tags].filter(Boolean).join(' · ') })),
    ...jobs.map(value => ({ kind: 'job' as const, id: value.id, name: value.name, source: value.source, path: value.path, selector: `/jobs/job[@id='${value.id}']` })),
    ...aiScripts.map(value => ({ kind: 'aiscript' as const, id: value.id, name: value.name, source: value.source, path: value.path })),
    ...sectors.map(value => ({ kind: 'sector' as const, id: value.id, name: value.name, source: value.source, path: 'maps', selector: `//macro[@name='${value.id}']` })),
    ...[...macroDefinitions].map(([id, provenance]) => ({ kind: 'macro' as const, id, source: provenance.source, path: provenance.path })),
  ].sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
  return {
    root,
    generatedAt: new Date().toISOString(),
    signature,
    ...(manifestGeneration ? { manifestGeneration } : {}),
    sourceFiles: files.map(f => f.relative),
    factions,
    wares,
    jobs,
    aiScripts,
    sectors,
    textPages,
    symbols,
    scriptProperties: scriptProperties.properties,
    scriptPropertySourceInputs: scriptProperties.sourceInputs,
    references: {
      macros,
      wares: new Set(wares.map(w => w.id)),
      factions: factionIds,
      sectors: new Set(sectors.map(s => s.id)),
      jobs: new Set(jobs.map(job => job.id)),
      aiScripts: new Set(aiScripts.map(script => script.id)),
      textPages: new Set(textPages.map(page => page.id)),
    },
  };
}

export function assertReferenceRootDirectory(rootInput: string): string {
  const root = path.resolve(String(rootInput || '').trim());
  if (!isDirectory(root)) throw new Error(`X4 unpacked reference root does not exist or is not a directory: ${root}`);
  return root;
}

export function peekReferenceCorpus(rootInput: string): ReferenceCorpus | null {
  const root = path.resolve(String(rootInput || '').trim());
  if (cache && cache.root.toLowerCase() === root.toLowerCase()) return cache.corpus;
  return null;
}

let overrideOrderCache: {
  root: string;
  signature: string;
  result: OverrideOrderIndexResult;
  checkedAt: number;
} | null = null;

export function clearReferenceCorpusCache(): void {
  cache = null;
  overrideOrderCache = null;
}

function discoverOfficialMdFiles(root: string): Array<{ absolute: string; relative: string; source: ReferenceSource; stamp: fs.Stats }> {
  const manifest = listReferenceManifestFiles(root, { domain: 'md', extension: '.xml' }, 20_000);
  if (manifest?.files.length) {
    const fromManifest = manifest.files
      .map(record => {
        if (record.source !== 'base' && !/^ego_dlc_/i.test(record.source)) return null;
        const inner = record.path.toLowerCase().startsWith('extensions/')
          ? record.path.split('/').slice(2).join('/').toLowerCase()
          : record.path.toLowerCase();
        if (!inner.startsWith('md/') || !inner.endsWith('.xml')) return null;
        const absolute = path.join(root, ...record.path.split('/'));
        const stamp = referenceFileStat(absolute);
        if (!stamp) return null;
        return { absolute, relative: record.path, source: record.source as ReferenceSource, stamp };
      })
      .filter((row): row is NonNullable<typeof row> => Boolean(row))
      .sort((a, b) => (Number(a.source !== 'base') - Number(b.source !== 'base')) || a.source.localeCompare(b.source) || a.relative.localeCompare(b.relative));
    if (fromManifest.length) return fromManifest;
  }

  const out: Array<{ absolute: string; relative: string; source: ReferenceSource; stamp: fs.Stats }> = [];
  const seen = new Set<string>();
  const collectDir = (baseDir: string, source: ReferenceSource) => {
    const mdDir = path.join(baseDir, 'md');
    if (!isDirectory(mdDir)) return;
    const found: string[] = [];
    walkXml(mdDir, found);
    found.sort((a, b) => a.localeCompare(b));
    for (const file of found) {
      const key = file.toLowerCase();
      if (seen.has(key)) continue;
      const stamp = referenceFileStat(file);
      if (!stamp) continue;
      seen.add(key);
      out.push({ absolute: file, relative: forward(path.relative(root, file)), source, stamp });
    }
  };
  collectDir(root, 'base');
  const extRoot = path.join(root, 'extensions');
  let extensions: fs.Dirent[] = [];
  try { extensions = fs.readdirSync(extRoot, { withFileTypes: true }); } catch { /* no DLC folder */ }
  for (const ext of extensions.filter(e => e.isDirectory() && /^ego_dlc_/i.test(e.name)).sort((a, b) => a.name.localeCompare(b.name))) {
    collectDir(path.join(extRoot, ext.name), ext.name.toLowerCase() as ReferenceSource);
  }
  return out;
}

/**
 * Enumerate every `<create_order ... override="...">` (`override !== 'false'`) across canonical
 * base + official-DLC `aiscripts/` and `md/` without perturbing `corpus.sourceFiles` startup scope.
 */
export function listOverrideOrderIssuers(rootInput: string, force = false): OverrideOrderIndexResult {
  const corpus = getReferenceCorpus(rootInput, force);
  const now = Date.now();
  if (
    !force
    && overrideOrderCache
    && overrideOrderCache.root.toLowerCase() === corpus.root.toLowerCase()
    && now - overrideOrderCache.checkedAt < REFERENCE_SIGNATURE_CHECK_MS
  ) {
    return overrideOrderCache.result;
  }
  const mdFiles = discoverOfficialMdFiles(corpus.root);
  const mdSig = mdFiles
    .map(({ relative, stamp }) => `${relative.toLowerCase()}|${stamp.size}|${Math.floor(stamp.mtimeMs)}|${Math.floor(stamp.ctimeMs)}`)
    .join('\n');
  const combinedSignature = createHash('sha256').update(`${corpus.signature}\n--md--\n${mdSig}`).digest('hex');
  if (
    !force
    && overrideOrderCache
    && overrideOrderCache.root.toLowerCase() === corpus.root.toLowerCase()
    && overrideOrderCache.signature === combinedSignature
  ) {
    overrideOrderCache.checkedAt = Date.now();
    return overrideOrderCache.result;
  }

  const items: OverrideOrderIssuerReference[] = [];
  // Also scan DLC <diff> patches under aiscripts/ in addition to canonical first-definition aiScripts.
  const aiDiscovery = discoverReferenceFiles(corpus.root);
  const aiFiles = aiDiscovery.files.filter(f => f.kind === 'aiscript');
  for (const file of aiFiles) {
    const raw = fs.readFileSync(file.absolute, 'utf8');
    if (!/\bcreate_order\b/.test(raw) || !/\boverride\s*=/.test(raw)) continue;
    const doc = parseXml(raw);
    if (!doc) continue;
    const rootTag = String(doc.documentElement?.tagName || '').toLowerCase();
    if (rootTag !== 'aiscript' && rootTag !== 'diff') continue;
    const scriptId = (attrs(doc.documentElement, 'name').trim() || path.basename(file.relative, '.xml')).toLowerCase();
    for (const site of extractOverrideOrderCallSites(doc)) {
      items.push({
        scriptKind: 'aiscript',
        scriptId,
        source: file.source,
        path: file.relative,
        ...site,
      });
    }
  }

  for (const file of mdFiles) {
    const raw = fs.readFileSync(file.absolute, 'utf8');
    if (!/\bcreate_order\b/.test(raw) || !/\boverride\s*=/.test(raw)) continue;
    const doc = parseXml(raw);
    if (!doc) continue;
    const rootTag = String(doc.documentElement?.tagName || '').toLowerCase();
    if (rootTag !== 'mdscript' && rootTag !== 'diff') continue;
    const scriptId = attrs(doc.documentElement, 'name').trim() || path.basename(file.relative, '.xml');
    for (const site of extractOverrideOrderCallSites(doc)) {
      items.push({
        scriptKind: 'md',
        scriptId,
        source: file.source,
        path: file.relative,
        ...site,
      });
    }
  }

  items.sort((a, b) =>
    (Number(a.source !== 'base') - Number(b.source !== 'base'))
    || a.source.localeCompare(b.source)
    || a.path.localeCompare(b.path)
    || (a.line - b.line),
  );

  const byOrderId: Record<string, number> = {};
  for (const item of items) {
    byOrderId[item.orderId] = (byOrderId[item.orderId] || 0) + 1;
  }

  const result: OverrideOrderIndexResult = {
    generation: corpus.manifestGeneration || combinedSignature,
    scannedAiScripts: aiFiles.length,
    scannedMdScripts: mdFiles.length,
    total: items.length,
    byOrderId,
    items,
  };
  overrideOrderCache = {
    root: corpus.root,
    signature: combinedSignature,
    result,
    checkedAt: Date.now(),
  };
  return result;
}

export function getReferenceCorpus(rootInput: string, force = false): ReferenceCorpus {
  const root = assertReferenceRootDirectory(rootInput);
  const now = Date.now();
  if (!force && cache && cache.root.toLowerCase() === root.toLowerCase() && now - cache.checkedAt < REFERENCE_SIGNATURE_CHECK_MS) {
    return cache.corpus;
  }
  const previousSelection = !force && cache && cache.root.toLowerCase() === root.toLowerCase()
    ? cache.manifestSelection
    : undefined;
  const discovery = discoverReferenceFiles(root, previousSelection);
  const files = discovery.files;
  const signature = signatureFor(files);
  if (!force && cache && cache.root.toLowerCase() === root.toLowerCase() && cache.signature === signature
    && cache.corpus.manifestGeneration === discovery.manifestGeneration) {
    cache.checkedAt = Date.now();
    cache.manifestSelection = discovery.manifestSelection;
    return cache.corpus;
  }
  cacheStats.corpusRebuilds++;
  const corpus = buildCorpus(root, files, signature, discovery.manifestGeneration);
  cache = { root, signature, corpus, checkedAt: Date.now(), manifestSelection: discovery.manifestSelection };
  return corpus;
}

/** Bounds apply only to an explicit native-correction freshness check, never to ordinary discovery. */
export const SCRIPT_PROPERTY_INPUT_LIMITS = Object.freeze({
  files: 128, fileBytes: 8 * 1024 * 1024, totalBytes: 32 * 1024 * 1024, extensionEntries: 512,
});

function samePropertyInputStamp(before: fs.BigIntStats, after: fs.BigIntStats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.mode === after.mode
    && before.nlink === after.nlink && before.size === after.size
    && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

/** Re-read only direct base/official-DLC property inputs, without the manifest or any corpus reindex. */
export function readCurrentScriptPropertySourceInputs(
  rootInput: string,
): NonNullable<ScriptPropertyIndex['sourceInputs']> | undefined {
  const root = path.resolve(rootInput);
  const key = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
  const directories: { file: string; stamp: fs.BigIntStats }[] = [];
  const files: { file: string; stamp: fs.BigIntStats }[] = [];
  const inputs: { path: string; source: string; sha256: string }[] = [];
  let remaining = SCRIPT_PROPERTY_INPUT_LIMITS.totalBytes;
  const observed = (file: string): fs.BigIntStats | undefined => {
    try { return fs.lstatSync(file, { bigint: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  };
  const physicalDirectory = (file: string) => {
    const stamp = observed(file);
    if (!stamp) return false;
    if (!stamp.isDirectory() || stamp.isSymbolicLink() || key(fs.realpathSync.native(file)) !== key(file)) {
      throw new Error('Property input directory is not physical.');
    }
    directories.push({ file, stamp });
    return true;
  };
  const includeFile = (file: string, source: string): boolean => {
    const stamp = observed(file);
    if (!stamp) return false;
    if (!stamp.isFile() || stamp.isSymbolicLink() || stamp.nlink !== 1n
      || key(fs.realpathSync.native(file)) !== key(file)
      || inputs.length >= SCRIPT_PROPERTY_INPUT_LIMITS.files
      || stamp.size > BigInt(SCRIPT_PROPERTY_INPUT_LIMITS.fileBytes) || stamp.size > BigInt(remaining)) {
      throw new Error('Property input is unavailable or exceeds its bounds.');
    }
    const size = Number(stamp.size);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (process.platform === 'win32' ? 0 : fs.constants.O_NOFOLLOW));
    try {
      if (!samePropertyInputStamp(stamp, fs.fstatSync(fd, { bigint: true }))) throw new Error('Property input changed.');
      const bytes = Buffer.allocUnsafe(size + 1);
      let read = 0;
      while (read < bytes.length) {
        const count = fs.readSync(fd, bytes, read, bytes.length - read, read);
        if (!count) break;
        read += count;
      }
      if (read !== size || !samePropertyInputStamp(stamp, fs.fstatSync(fd, { bigint: true }))
        || !samePropertyInputStamp(stamp, fs.lstatSync(file, { bigint: true }))) throw new Error('Property input changed.');
      inputs.push(Object.freeze({
        path: forward(path.relative(root, file)), source,
        sha256: createHash('sha256').update(bytes.subarray(0, read)).digest('hex'),
      }));
      files.push({ file, stamp });
      remaining -= read;
      return true;
    } finally { fs.closeSync(fd); }
  };
  const include = (sourceRoot: string, source: string) => {
    const directory = path.join(sourceRoot, 'libraries');
    if (!physicalDirectory(directory)) return;
    if (!includeFile(path.join(directory, 'scriptproperties.xml'), source)) return;
    for (const xsdName of SCRIPT_PROPERTY_XSD_SOURCES) {
      includeFile(path.join(directory, xsdName), source);
    }
  };
  try {
    if (!physicalDirectory(root)) return;
    include(root, 'base');
    const extensions = path.join(root, 'extensions');
    if (physicalDirectory(extensions)) {
      const directory = fs.opendirSync(extensions);
      const official: string[] = [];
      try {
        let seen = 0;
        for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
          if (++seen > SCRIPT_PROPERTY_INPUT_LIMITS.extensionEntries) return;
          if (!/^ego_dlc_/i.test(entry.name)) continue;
          if (!entry.isDirectory() || entry.isSymbolicLink()) return;
          official.push(entry.name);
        }
      } finally { directory.closeSync(); }
      for (const name of official.sort((a, b) => a.localeCompare(b))) {
        const sourceRoot = path.join(extensions, name);
        if (!physicalDirectory(sourceRoot)) return;
        include(sourceRoot, name.toLowerCase());
      }
    }
    for (const { file, stamp } of [...directories, ...files]) {
      if (!samePropertyInputStamp(stamp, fs.lstatSync(file, { bigint: true }))
        || key(fs.realpathSync.native(file)) !== key(file)) return;
    }
    return Object.freeze(inputs);
  } catch { return; }
}

/** Resolve one reference-root-relative file with traversal, absolute-path and symlink containment checks. */
export function resolveReferenceFile(rootInput: string, relativeInput: string): string {
  const root = path.resolve(String(rootInput || '').trim());
  const relative = String(relativeInput || '').trim().replace(/\\/g, '/');
  if (!relative) throw new Error('Missing path parameter.');
  if (path.isAbsolute(relative) || /^[A-Za-z]:/.test(relative) || relative.split('/').includes('..')) {
    throw new Error('Forbidden: Directory traversal detected.');
  }
  if (!isDirectory(root)) throw new Error('X4 unpacked reference root is unavailable.');
  const candidate = path.resolve(root, ...relative.split('/'));
  if (!referenceFileStat(candidate)) throw new Error('File not found.');
  const realRoot = fs.realpathSync(root);
  const realCandidate = fs.realpathSync(candidate);
  const rel = path.relative(realRoot, realCandidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Forbidden: Directory traversal detected.');
  return realCandidate;
}

/** Synthetic deterministic oracle: no dependency on Ken's installed/unpacked corpus. */
export function runReferenceCorpusSelftest(): {
  allPassed: boolean; pass: boolean; passed: number; total: number;
  checks: Array<{ name: string; pass: boolean; detail?: string }>;
} {
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  const ok = (name: string, pass: boolean, detail?: string) => checks.push({ name, pass: !!pass, detail });
  const tmp = path.join(os.tmpdir(), `x4-reference-corpus-${process.pid}-${Date.now()}`);
  const write = (rel: string, content: string) => {
    const p = path.join(tmp, ...rel.split('/')); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content, 'utf8');
  };
  try {
    write('t/0001-l044.xml', '<language id="44"><page id="1"><t id="1">Argon Federation</t><t id="2">Energy Cells</t><t id="3">Test Sector</t></page></language>');
    write('libraries/factions.xml', '<factions><faction id="argon" name="{1,1}" tags="claimspace economic"/><faction id="ownerless" tags="hidden"/></factions>');
    write('libraries/wares.xml', '<wares><ware id="energycells" name="{1,2}" group="energy" tags="economy container"/></wares>');
    write('libraries/jobs.xml', '<jobs><job id="argon_patrol" name="Argon Patrol"/></jobs>');
    write('aiscripts/patrol.xml', `<aiscript name="order.patrol">
      <order id="Patrol" category="Navigation" infinite=" 1 ">
        <params>
          <param name="target" type="object"/>
          <param name="duration" type="time" default="0s" required=" true " infinitevalue="0s"/>
          <param name="label" default=""/>
          <param name="enabled" type="bool" default="false" required="0"/>
        </params>
      </order>
    </aiscript>`);
    write('aiscripts/subroutine.xml', '<aiscript name="subroutine"><!-- <order id="Comment"/> --><actions><order id="Nested"/></actions></aiscript>');
    write('aiscripts/z.interrupt.attacked.xml', `<aiscript name="z.interrupt.attacked"><actions>
      <!-- <create_order object="event.object" id="'Decoy'" override="true"/> -->
      <create_order object="event.object" id="'Attack'" immediate="true" override="true"/>
      <create_order object="event.object" id="'Patrol'" override="false"/>
    </actions></aiscript>`);
    write('md/conversations.xml', `<mdscript name="Conversations"><cues><cue name="OnFlee"><actions>
      <create_order object="$Ship" id="'Flee'" immediate="true" override="true"/>
    </actions></cue></cues></mdscript>`);
    write('libraries/scriptproperties.xml', '<scriptproperties><datatype name="faction" type="dbdata"><property name="id" result="ID" type="string"/><property name="name" result="Name" type="string"/></datatype></scriptproperties>');
    write('index/macros.xml', '\uFEFF<?xml version="1.0" encoding="utf-8"?><index><entry name="ship_test_macro" value="assets/ship_test"/></index>');
    write('maps/test/sectors.xml', '<macros><macro name="Cluster_Test_Sector001_macro" class="sector"><properties><identification name="{1,3}"/></properties></macro></macros>');
    clearReferenceCorpusCache();
    const first = getReferenceCorpus(tmp);
    const second = getReferenceCorpus(tmp);
    ok('cache reused while signature unchanged', first === second);
    const propertyPath = path.join(tmp, 'libraries', 'scriptproperties.xml');
    const originalPropertyBytes = fs.readFileSync(propertyPath);
    const originalPropertyHash = createHash('sha256').update(originalPropertyBytes).digest('hex');
    ok('property provenance hashes the exact base bytes and retains their source',
      JSON.stringify(first.scriptPropertySourceInputs) === JSON.stringify([
        { path: 'libraries/scriptproperties.xml', source: 'base', sha256: originalPropertyHash },
      ]));
    ok('bounded property snapshot agrees with the exact consumed base inputs',
      JSON.stringify(readCurrentScriptPropertySourceInputs(tmp)) === JSON.stringify(first.scriptPropertySourceInputs));
    ok('property provenance array and records are immutable',
      Object.isFrozen(first.scriptPropertySourceInputs) && first.scriptPropertySourceInputs?.every(Object.isFrozen) === true);
    const changedPropertyBytes = Buffer.concat([originalPropertyBytes, Buffer.from('\n')]);
    fs.writeFileSync(propertyPath, changedPropertyBytes);
    const changedPropertyHash = createHash('sha256').update(changedPropertyBytes).digest('hex');
    ok('bounded property snapshot observes changed bytes before the corpus cache rebuilds',
      readCurrentScriptPropertySourceInputs(tmp)?.[0].sha256 === changedPropertyHash
        && first.scriptPropertySourceInputs?.[0].sha256 === originalPropertyHash);
    ok('retained corpus evidence does not follow later disk bytes',
      first.scriptPropertySourceInputs?.[0].sha256 === originalPropertyHash && originalPropertyHash !== changedPropertyHash);
    const changedProperties = getReferenceCorpus(tmp, true);
    ok('forced corpus rebuild binds newly consumed property bytes without changing vocabulary',
      changedProperties.scriptPropertySourceInputs?.[0].sha256 === changedPropertyHash
        && JSON.stringify(changedProperties.scriptProperties) === JSON.stringify(first.scriptProperties));
    ok('base faction + derived category', first.factions.find(f => f.id === 'argon')?.isreal === true && first.factions.find(f => f.id === 'ownerless')?.category === 'system');
    ok('localized ware + sector', first.wares[0]?.name === 'Energy Cells' && first.sectors[0]?.name === 'Test Sector');
    ok('job IDs indexed with provenance', first.jobs[0]?.id === 'argon_patrol' && first.jobs[0]?.source === 'base');
    ok('text page IDs indexed with provenance',
      first.textPages?.some(page => page.id === '1' && page.source === 'base' && page.path === 't/0001-l044.xml') === true
        && first.references.textPages?.has('1') === true);
    ok('AI script names indexed', first.aiScripts[0]?.id === 'order.patrol' && first.references.aiScripts.has('order.patrol'));
    const patrol = first.aiScripts[0]?.order;
    ok('AI order retains authored ID, category and infinite flag', patrol?.id === 'Patrol' && patrol.category === 'Navigation' && patrol.infinite === true);
    ok('AI order parameters retain ordered input contract', JSON.stringify(patrol?.params) === JSON.stringify([
      { name: 'target', type: 'object', default: null, required: true, infiniteValue: null },
      { name: 'duration', type: 'time', default: '0s', required: true, infiniteValue: '0s' },
      { name: 'label', type: null, default: '', required: false, infiniteValue: null },
      { name: 'enabled', type: 'bool', default: 'false', required: false, infiniteValue: null },
    ]));
    ok('comments and nested nodes are not AI order headers', first.aiScripts.find(script => script.id === 'subroutine')?.order === null);
    ok('normalized symbol index built', first.symbols.some(symbol => symbol.kind === 'ware' && symbol.id === 'energycells' && symbol.selector === "/wares/ware[@id='energycells']"));
    const overrideIndex = listOverrideOrderIssuers(tmp);
    ok('override order issuers index aiscript and md call sites without counting md toward corpus.sourceFiles (#67)',
      overrideIndex.total === 2
        && overrideIndex.scannedMdScripts === 1
        && overrideIndex.byOrderId.Attack === 1
        && overrideIndex.byOrderId.Flee === 1
        && overrideIndex.items.some(i => i.scriptKind === 'aiscript' && i.scriptId === 'z.interrupt.attacked' && i.orderId === 'Attack' && i.immediate === true)
        && overrideIndex.items.some(i => i.scriptKind === 'md' && i.scriptId === 'Conversations' && i.orderId === 'Flee' && i.targetObject === '$Ship')
        && !first.sourceFiles.some(p => p.startsWith('md/')),
      JSON.stringify(overrideIndex));
    ok('macro catalog indexed', first.references.macros.has('ship_test_macro'));
    ok('faction datatype exposes id', first.scriptProperties.find(p => p.kind === 'datatype' && p.name === 'faction')?.properties.some(p => p.name === 'id' && p.type === 'string') === true);
    write('extensions/ego_dlc_test/libraries/factions.xml', '<diff><add sel="/factions"><faction id="dlcfaction" name="DLC" tags="economic"/></add></diff>');
    write('extensions/ego_dlc_test/libraries/jobs.xml', '<diff><add sel="/jobs"><job id="dlc_patrol" name="DLC Patrol"/></add></diff>');
    write('extensions/ego_dlc_test/aiscripts/dlc.xml', '<aiscript name="order.dlc"><order id="Dlc"><params><param name="optional" type="number" default="0"/></params></order></aiscript>');
    write('extensions/ego_dlc_test/aiscripts/patrol-duplicate.xml', '<aiscript name="order.patrol"><order id="Duplicate"/></aiscript>');
    write('extensions/ego_dlc_test/aiscripts/patrol.xml', '<diff><replace sel="/aiscript/order/@id">Patched</replace></diff>');
    write('extensions/ego_dlc_test/libraries/scriptproperties.xml', '<diff><add sel="/scriptproperties/datatype[@name=\'faction\']"><property name="dlcproperty" result="DLC value" type="string"/></add></diff>');
    write('extensions/ego_dlc_test/index/macros.xml', '<diff><add sel="/index"><entry name="ship_dlc_macro" value="extensions/ego_dlc_test/assets/ship_dlc"/></add></diff>');
    const freshAddedInputs = readCurrentScriptPropertySourceInputs(tmp);
    ok('bounded property snapshot observes an added official input missing from the retained index',
      freshAddedInputs?.length === 2 && first.scriptPropertySourceInputs?.length === 1);
    const added = getReferenceCorpus(tmp, true);
    const dlcPropertyBytes = fs.readFileSync(path.join(tmp, 'extensions', 'ego_dlc_test', 'libraries', 'scriptproperties.xml'));
    ok('property provenance retains ordered base and DLC inputs used by the merge',
      JSON.stringify(added.scriptPropertySourceInputs) === JSON.stringify([
        { path: 'libraries/scriptproperties.xml', source: 'base', sha256: changedPropertyHash },
        { path: 'extensions/ego_dlc_test/libraries/scriptproperties.xml', source: 'ego_dlc_test',
          sha256: createHash('sha256').update(dlcPropertyBytes).digest('hex') },
      ]));
    ok('DLC add appears after cache refresh', added !== second && added.factions.some(f => f.id === 'dlcfaction' && f.source === 'ego_dlc_test'));
    ok('DLC jobs and scripts appear after refresh', added.jobs.some(job => job.id === 'dlc_patrol' && job.source === 'ego_dlc_test') && added.aiScripts.some(script => script.id === 'order.dlc' && script.source === 'ego_dlc_test'));
    const dlcOrder = added.aiScripts.find(script => script.id === 'order.dlc')?.order;
    ok('DLC order keeps optional defaults after refresh', dlcOrder?.id === 'Dlc'
      && dlcOrder.category === null && dlcOrder.infinite === false && dlcOrder.params[0]?.required === false);
    ok('order metadata keeps base first definition over DLC duplicates and diffs',
      added.aiScripts.filter(script => script.id === 'order.patrol').length === 1
      && added.aiScripts.find(script => script.id === 'order.patrol')?.order?.id === 'Patrol');
    ok('DLC macro symbol preserves provenance', added.symbols.some(symbol => symbol.kind === 'macro' && symbol.id === 'ship_dlc_macro' && symbol.source === 'ego_dlc_test' && /extensions\/ego_dlc_test\/index\/macros\.xml/i.test(symbol.path)));
    ok('DLC scriptproperty overlays base datatype', added.scriptProperties.find(p => p.kind === 'datatype' && p.name === 'faction')?.properties.some(p => p.name === 'dlcproperty' && p.type === 'string') === true);
    fs.rmSync(path.join(tmp, 'extensions', 'ego_dlc_test'), { recursive: true, force: true });
    const removed = getReferenceCorpus(tmp, true);
    ok('bounded property snapshot observes removed official inputs without a reindex',
      JSON.stringify(readCurrentScriptPropertySourceInputs(tmp)) === JSON.stringify(removed.scriptPropertySourceInputs));
    const linkedSource = path.join(tmp, 'extensions', 'ego_dlc_linked');
    const linkedTarget = path.join(tmp, 'property-link-target');
    fs.mkdirSync(linkedTarget);
    fs.symlinkSync(linkedTarget, linkedSource, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      ok('bounded property snapshot refuses a linked official source', readCurrentScriptPropertySourceInputs(tmp) === undefined);
    } finally { fs.unlinkSync(linkedSource); }
    ok('removed DLC cannot remain in refreshed property provenance',
      removed.scriptPropertySourceInputs?.length === 1
        && removed.scriptPropertySourceInputs[0].source === 'base'
        && removed.scriptPropertySourceInputs[0].sha256 === changedPropertyHash);
    ok('DLC removal appears after cache refresh', removed !== added && !removed.factions.some(f => f.id === 'dlcfaction'));
    ok('safe file resolves', resolveReferenceFile(tmp, 'libraries/factions.xml').endsWith(path.join('libraries', 'factions.xml')));
    let traversal = false; try { resolveReferenceFile(tmp, '../outside.xml'); } catch (e) { traversal = /traversal/i.test(String(e)); }
    ok('traversal rejected', traversal);
    let missingRoot = false; try { getReferenceCorpus(path.join(tmp, 'missing-root'), true); } catch (e) { missingRoot = /does not exist/i.test(String(e)); }
    ok('missing reference root fails explicitly', missingRoot);

    // XSD-imported keyword enum resolution + freshness tracking (#80)
    write('libraries/scriptproperties.xml', `<scriptproperties>
      <keyword name="commandaction">
        <import source="common.xsd" select="/xs:schema/xs:simpleType[@name='commandactionlookup']//xs:enumeration">
          <property name="@value" result="xs:annotation/xs:documentation/text()" type="commandaction" ignoreprefix="true" />
        </import>
      </keyword>
      <datatype name="commandaction"><property name="name" type="string" /></datatype>
      <datatype name="string" />
    </scriptproperties>`);
    write('libraries/common.xsd', `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">
      <xs:simpleType name="commandactionlookup">
        <xs:restriction base="xs:string">
          <xs:enumeration value="commandaction.flying"><xs:annotation><xs:documentation>Flying</xs:documentation></xs:annotation></xs:enumeration>
          <xs:enumeration value="commandaction.attacking" />
        </xs:restriction>
      </xs:simpleType>
    </xs:schema>`);
    const xsdCorpus = getReferenceCorpus(tmp, true);
    const cmdKw = xsdCorpus.scriptProperties.find(p => p.kind === 'keyword' && p.name === 'commandaction');
    ok('reference corpus resolves XSD-imported keyword enum into closed keyword properties (#80)',
      cmdKw?.dynamic === false && cmdKw?.importedEnum === true
      && cmdKw.properties.some(p => p.name === 'flying' && p.type === 'commandaction' && p.result === 'Flying'),
      JSON.stringify(cmdKw));
    const xsdSnapshot = readCurrentScriptPropertySourceInputs(tmp);
    ok('property provenance includes scriptproperties.xml and sibling XSD in sync with snapshot (#80)',
      xsdCorpus.scriptPropertySourceInputs?.length === 2
      && xsdCorpus.scriptPropertySourceInputs[0].path === 'libraries/scriptproperties.xml'
      && xsdCorpus.scriptPropertySourceInputs[1].path === 'libraries/common.xsd'
      && JSON.stringify(xsdSnapshot) === JSON.stringify(xsdCorpus.scriptPropertySourceInputs),
      JSON.stringify({ sourceInputs: xsdCorpus.scriptPropertySourceInputs, xsdSnapshot }));
    write('libraries/common.xsd', `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">
      <xs:simpleType name="commandactionlookup">
        <xs:restriction base="xs:string">
          <xs:enumeration value="commandaction.flying" />
          <xs:enumeration value="commandaction.docking" />
        </xs:restriction>
      </xs:simpleType>
    </xs:schema>`);
    const updatedXsdSnapshot = readCurrentScriptPropertySourceInputs(tmp);
    ok('bounded property snapshot detects edited sibling XSD before rebuild (#80)',
      updatedXsdSnapshot?.length === 2
      && updatedXsdSnapshot[1].sha256 !== xsdCorpus.scriptPropertySourceInputs?.[1].sha256);
    expireReferenceCorpusCheckCache();
    const rebuiltXsdCorpus = getReferenceCorpus(tmp);
    ok('corpus automatically rebuilds when sibling XSD changes (#80)',
      rebuiltXsdCorpus !== xsdCorpus
      && rebuiltXsdCorpus.scriptProperties.find(p => p.kind === 'keyword' && p.name === 'commandaction')?.properties.some(p => p.name === 'docking') === true);
  } finally {
    clearReferenceCorpusCache();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* temp cleanup only */ }
  }
  const passed = checks.filter(c => c.pass).length;
  return { allPassed: passed === checks.length, pass: passed === checks.length, passed, total: checks.length, checks };
}
