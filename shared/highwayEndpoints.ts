/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * highwayEndpoints.ts (#90, narrowed v1): advisory consistency check of highway endpoint references in galaxy
 * macro documents (clusters, sectors, zones, zonehighways, sechighways). It checks references between XML files only;
 * it does not claim a highway works in the game.
 *
 * What is checked, for every `<connection ref="sechighways|zonehighways">` that wraps a highway macro:
 *  - the highway macro exists in the supplied documents;
 *  - the highway macro declares both an `entrypoint` and an `exitpoint` connection;
 *  - each endpoint's `<macro path=... connection=...>` resolves: the sector/zone connection named by the path
 *    exists, the zone macro it holds exists (and matches an explicit `ref`), and the named connection exists in that zone.
 * Known limits: documents are used as given (a `<diff>` document is not applied and is counted, so a load order that
 * relies on patches is reported incomplete); a missing document can look like a missing endpoint, so findings are
 * advisory (warning, or info for the zone-connection rule) only.
 * Pure: callers pass XML text.
 */
import { DOMParser } from '@xmldom/xmldom';

export interface HighwayDocument { path: string; xml: string }
export type HighwayFindingCode =
  | 'galaxy.highway_macro_unknown'
  | 'galaxy.highway_endpoint_missing'
  | 'galaxy.highway_path_unresolved'
  | 'galaxy.highway_zone_macro_unknown'
  | 'galaxy.highway_zone_connection_unknown';
export interface HighwayFinding { code: HighwayFindingCode; severity: 'warning' | 'info'; file: string; line: number; message: string }
export interface HighwayReport {
  findings: HighwayFinding[];
  checkedHighways: number;
  documents: number;
  diffDocuments: number;
  unparsedDocuments: string[];
  complete: boolean;
}

interface MacroRecord { el: Element; file: string }

const kids = (parent: Node, name: string): Element[] => Array.from(parent.childNodes).filter(n => n.nodeName === name) as Element[];
const lineOf = (el: Element): number => (el as unknown as { lineNumber?: number }).lineNumber ?? 0;

function connectionsOf(macro: Element): Element[] {
  return kids(macro, 'connections').flatMap(group => kids(group, 'connection'));
}

export function checkHighwayEndpoints(documents: readonly HighwayDocument[]): HighwayReport {
  const macros = new Map<string, MacroRecord>();
  const unparsed: string[] = [];
  let diffDocuments = 0;
  const roots: Array<{ file: string; root: Element }> = [];
  for (const doc of documents) {
    let parsed: Document | null = null;
    try { parsed = new DOMParser({ onError: () => { /* tolerate */ } }).parseFromString(doc.xml, 'text/xml') as unknown as Document; } catch { parsed = null; }
    const root = parsed?.documentElement;
    if (!root) { unparsed.push(doc.path); continue; }
    if (root.nodeName === 'diff') { diffDocuments++; continue; }
    if (root.nodeName !== 'macros') continue;
    roots.push({ file: doc.path, root });
    for (const macro of kids(root, 'macro')) {
      const name = macro.getAttribute('name');
      if (name) macros.set(name.toLowerCase(), { el: macro, file: doc.path });
    }
  }

  const findings: HighwayFinding[] = [];
  // The zone-connection rule is informational: shipped maps contain such cases (one in the main universe sectors file and
  // several in DLC scenario maps), so it cannot be a warning without crying wolf. The other rules have zero hits on shipped data.
  const add = (code: HighwayFindingCode, file: string, el: Element, message: string) => findings.push({
    code, severity: code === 'galaxy.highway_zone_connection_unknown' ? 'info' : 'warning', file, line: lineOf(el), message,
  });
  // Names are matched case-insensitively: shipped maps rely on it (lower-case endpoint names against mixed-case definitions).
  const same = (a: string | null, b: string) => (a ?? '').toLowerCase() === b.toLowerCase();
  const hasConnection = (macro: Element, name: string) => connectionsOf(macro).some(c => same(c.getAttribute('ref'), name) || same(c.getAttribute('name'), name));
  let checked = 0;

  for (const { file, root } of roots) {
    for (const owner of kids(root, 'macro')) {
      for (const holder of connectionsOf(owner)) {
        const kind = holder.getAttribute('ref');
        if (kind !== 'sechighways' && kind !== 'zonehighways') continue;
        const wrapped = kids(holder, 'macro')[0];
        if (!wrapped) continue;
        checked++;
        const highwayName = wrapped.getAttribute('ref') || '';
        const highway = macros.get(highwayName.toLowerCase());
        if (!highway) {
          add('galaxy.highway_macro_unknown', file, wrapped, `Highway macro "${highwayName}" is not defined in the supplied ${kind} documents.`);
        } else {
          for (const endpoint of ['entrypoint', 'exitpoint']) {
            if (!hasConnection(highway.el, endpoint)) {
              add('galaxy.highway_endpoint_missing', highway.file, highway.el, `Highway macro "${highwayName}" has no ${endpoint} connection.`);
            }
          }
        }
        for (const group of kids(wrapped, 'connections')) {
          for (const endpoint of kids(group, 'connection')) {
            const role = endpoint.getAttribute('ref') || 'endpoint';
            const target = kids(endpoint, 'macro')[0];
            if (!target) continue;
            const where = `${highwayName} ${role}`;
            const segments = (target.getAttribute('path') || '').split('/').filter(part => part && part !== '..');
            const explicitZone = target.getAttribute('ref') || '';
            const connectionName = target.getAttribute('connection') || '';
            let zoneMacroName = '';
            // A one-segment path (zone highway) names a connection of the zone itself. With a sector hop (super highway)
            // the `connection` attribute names a connection of the gate object the zone holds, which lives outside the map files.
            const checkZoneConnection = segments.length === 1;
            if (segments.length === 1 || segments.length === 2) {
              const first = connectionsOf(owner).find(c => same(c.getAttribute('name'), segments[0]));
              if (!first) {
                add('galaxy.highway_path_unresolved', file, target, `${where}: connection "${segments[0]}" is not defined in "${owner.getAttribute('name')}".`);
                continue;
              }
              const heldRef = kids(first, 'macro')[0]?.getAttribute('ref') || '';
              if (segments.length === 1) {
                zoneMacroName = heldRef;
              } else {
                const sector = macros.get(heldRef.toLowerCase());
                if (!sector) {
                  add('galaxy.highway_path_unresolved', file, target, `${where}: macro "${heldRef}" (held by "${segments[0]}") is not defined.`);
                  continue;
                }
                const second = connectionsOf(sector.el).find(c => same(c.getAttribute('name'), segments[1]));
                if (!second) {
                  add('galaxy.highway_path_unresolved', file, target, `${where}: connection "${segments[1]}" is not defined in "${heldRef}".`);
                  continue;
                }
                zoneMacroName = kids(second, 'macro')[0]?.getAttribute('ref') || '';
              }
            } else if (segments.length === 0 && explicitZone) {
              zoneMacroName = explicitZone;
            } else {
              add('galaxy.highway_path_unresolved', file, target, `${where}: the endpoint path "${target.getAttribute('path') || ''}" is not a form this check understands.`);
              continue;
            }
            if (explicitZone && zoneMacroName && !same(explicitZone, zoneMacroName)) {
              add('galaxy.highway_zone_macro_unknown', file, target, `${where}: names zone macro "${explicitZone}" but the path holds "${zoneMacroName}".`);
              continue;
            }
            const zone = macros.get(zoneMacroName.toLowerCase());
            if (!zone) {
              add('galaxy.highway_zone_macro_unknown', file, target, `${where}: zone macro "${zoneMacroName}" is not defined in the supplied documents.`);
              continue;
            }
            if (checkZoneConnection && connectionName && !hasConnection(zone.el, connectionName)) {
              add('galaxy.highway_zone_connection_unknown', file, target, `${where}: zone macro "${zoneMacroName}" has no connection "${connectionName}".`);
            }
          }
        }
      }
    }
  }
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.code.localeCompare(b.code));
  return { findings, checkedHighways: checked, documents: documents.length, diffDocuments, unparsedDocuments: unparsed, complete: diffDocuments === 0 && unparsed.length === 0 };
}

export function runHighwayEndpointsSelftest(): { pass: boolean; checks: Array<{ name: string; pass: boolean; detail?: unknown }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: unknown }> = [];
  const ok = (name: string, pass: boolean, detail?: unknown) => checks.push({ name, pass, detail });
  const hw = `<macros><macro name="H1_macro" class="highway"><connections><connection ref="entrypoint"/><connection ref="exitpoint"/></connections></macro></macros>`;
  const zones = `<macros><macro name="ZoneA_macro" class="zone"><connections><connection ref="H1Connection01_gate"/></connections></macro><macro name="ZoneB_macro" class="zone"><connections><connection ref="H1Connection02_gate"/></connections></macro></macros>`;
  const sectors = (extra = '') => `<macros><macro name="Sector1_macro" class="sector"><connections>
    <connection name="ZoneA_connection" ref="zones"><macro ref="ZoneA_macro" connection="sector"/></connection>
    <connection name="ZoneB_connection" ref="zones"><macro ref="ZoneB_macro" connection="sector"/></connection>
    <connection name="H1_connection" ref="zonehighways"><macro ref="H1_macro" connection="sector"><connections>
      <connection ref="entrypoint"><macro path="../../ZoneA_connection" connection="H1Connection01_gate"/></connection>
      <connection ref="exitpoint"><macro path="../../ZoneB_connection" connection="H1Connection02_gate"/></connection>${extra}
    </connections></macro></connection></connections></macro></macros>`;
  const run = (s: string, h = hw, z = zones) => checkHighwayEndpoints([{ path: 'zonehighways.xml', xml: h }, { path: 'zones.xml', xml: z }, { path: 'sectors.xml', xml: s }]);
  const clean = run(sectors());
  ok('a consistent highway has no findings', clean.findings.length === 0 && clean.checkedHighways === 1 && clean.complete, clean.findings);
  ok('unknown highway macro', run(sectors().replace('ref="H1_macro"', 'ref="Nope_macro"')).findings.some(f => f.code === 'galaxy.highway_macro_unknown'));
  ok('highway without an exit connection', run(sectors(), hw.replace('<connection ref="exitpoint"/>', '')).findings.some(f => f.code === 'galaxy.highway_endpoint_missing'));
  ok('endpoint path to a missing connection', run(sectors().replace('../../ZoneB_connection', '../../ZoneX_connection')).findings.some(f => f.code === 'galaxy.highway_path_unresolved'));
  ok('endpoint names a connection the zone lacks', run(sectors().replace('H1Connection02_gate"/></connection>', 'Wrong_gate"/></connection>')).findings.some(f => f.code === 'galaxy.highway_zone_connection_unknown'));
  ok('zone macro missing from the documents', run(sectors(), hw, zones.replace('ZoneB_macro', 'Other_macro')).findings.some(f => f.code === 'galaxy.highway_zone_macro_unknown'));
  const twoLevel = checkHighwayEndpoints([
    { path: 'sechighways.xml', xml: hw.replace('H1_macro', 'S1_macro') },
    { path: 'zones.xml', xml: zones },
    { path: 'sectors.xml', xml: `<macros><macro name="Sec_macro" class="sector"><connections><connection name="Z_connection" ref="zones"><macro ref="ZoneA_macro" connection="sector"/></connection></connections></macro></macros>` },
    { path: 'clusters.xml', xml: `<macros><macro name="Cl_macro" class="cluster"><connections>
      <connection name="Sec_connection" ref="sectors"><macro ref="Sec_macro" connection="cluster"/></connection>
      <connection name="S1_connection" ref="sechighways"><macro ref="S1_macro" connection="cluster"><connections>
        <connection ref="entrypoint"><macro ref="ZoneA_macro" path="../../Sec_connection/Z_connection" connection="H1Connection01_gate"/></connection>
        <connection ref="exitpoint"><macro ref="ZoneA_macro" path="../../Sec_connection/Z_connection" connection="H1Connection01_gate"/></connection>
      </connections></macro></connection></connections></macro></macros>` },
  ]);
  ok('a two-level cluster to sector to zone path resolves', twoLevel.findings.length === 0 && twoLevel.checkedHighways === 1, twoLevel.findings);
  const diffy = checkHighwayEndpoints([{ path: 'p.xml', xml: '<diff/>' }, { path: 'bad.xml', xml: '' }]);
  ok('diff and unreadable documents make the report incomplete', !diffy.complete && diffy.diffDocuments === 1 && diffy.unparsedDocuments.length === 1);
  ok('commented-out highway connections are ignored', run(sectors().replace('<connection name="H1_connection"', '<!--<connection name="H1_connection"').replace('</macro></connection></connections></macro></macros>', '</macro></connection>--></connections></macro></macros>')).checkedHighways === 0);
  return { pass: checks.every(c => c.pass), checks };
}
