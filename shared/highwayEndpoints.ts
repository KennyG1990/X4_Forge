/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * highwayEndpoints.ts (#90, #157 gap #5): diff-aware advisory topology check across galaxy macro
 * documents (clusters, sectors, zones, jump gates, zonehighways, sechighways). It checks XML
 * declarations and references across supplied base + extension documents; it does not claim a
 * highway or gate works at runtime in X4.
 *
 * What is checked across effective (base + simulated `<diff>`) `<macros>` documents:
 *  - Load-order `<diff>` composition: each extension `<diff>` targeting an existing `maps/...`
 *    logical path is applied via `simulateXmlDiff`, attributing newly added macros/connections to
 *    their defining `<diff>` document and surfacing unmatched selectors cleanly (`info`).
 *  - Hierarchy containment: `<connection ref="clusters|sectors|zones">` resolves to a declared
 *    macro of the expected `cluster` / `sector` / `zone` class.
 *  - Jump gates (`<connection ref="destination">`): validates both source `path` and destination
 *    `<macro path=...>` across the 4-segment `ClusterConn/SectorConn/ZoneConn/GateConn` chain and
 *    verifies the referenced gate connection exists inside the target zone macro.
 *  - Highways (`<connection ref="sechighways|zonehighways">`): checks highway macro definition,
 *    `entrypoint` / `exitpoint`, endpoint path resolution, zone macro, and zone connection rule.
 * Pure: callers pass XML text (ordered base-first, extensions in dependency order).
 */
import { DOMParser } from '@xmldom/xmldom';
import { simulateXmlDiff } from './x4XmlDiff';

export interface HighwayDocument { path: string; xml: string }

export type HighwayFindingCode =
  | 'galaxy.highway_macro_unknown'
  | 'galaxy.highway_endpoint_missing'
  | 'galaxy.highway_path_unresolved'
  | 'galaxy.highway_zone_macro_unknown'
  | 'galaxy.highway_zone_connection_unknown'
  | 'galaxy.cluster_macro_unknown'
  | 'galaxy.sector_macro_unknown'
  | 'galaxy.zone_macro_unknown'
  | 'galaxy.macro_class_mismatch'
  | 'galaxy.gate_path_unresolved'
  | 'galaxy.gate_zone_macro_unknown'
  | 'galaxy.gate_connection_unknown'
  | 'galaxy.diff_apply_failed'
  | 'galaxy.diff_selector_unmatched';

export interface HighwayFinding {
  code: HighwayFindingCode;
  severity: 'warning' | 'info';
  file: string;
  line: number;
  message: string;
}

export interface HighwayReport {
  findings: HighwayFinding[];
  checkedHighways: number;
  checkedClusters: number;
  checkedSectors: number;
  checkedZones: number;
  checkedGates: number;
  documents: number;
  diffDocuments: number;
  appliedDiffDocuments: number;
  unappliedDiffDocuments: number;
  unparsedDocuments: string[];
  complete: boolean;
}

interface MacroRecord {
  el: Element;
  file: string;
  connectionOrigins: Map<string, string>;
}

interface EffectiveMapDocument {
  logicalKey: string;
  file: string;
  xml: string;
  macroOrigins: Map<string, string>;
  connectionOrigins: Map<string, string>;
}

const kids = (parent: Node, name: string): Element[] =>
  Array.from(parent.childNodes).filter(n => n.nodeName === name) as Element[];
const lineOf = (el: Element): number => (el as unknown as { lineNumber?: number }).lineNumber ?? 0;

function connectionsOf(macro: Element): Element[] {
  return kids(macro, 'connections').flatMap(group => kids(group, 'connection'));
}

function logicalMapPath(docPath: string): string {
  const normalized = docPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const match = normalized.match(/^extensions\/[^/]+\/(maps\/.+)$/i);
  return (match ? match[1] : normalized).toLowerCase();
}

function connectionKey(ownerName: string, conn: Element): string {
  const name = conn.getAttribute('name');
  const fallback = `${conn.getAttribute('ref') || ''}:${kids(conn, 'macro')[0]?.getAttribute('ref') || ''}`;
  return `${ownerName.toLowerCase()}::${(name || fallback).toLowerCase()}`;
}

function parseXmlRoot(xml: string): Element | null {
  try {
    const parsed = new DOMParser({ onError: () => { /* tolerate */ } }).parseFromString(xml, 'text/xml') as unknown as Document;
    return parsed?.documentElement ?? null;
  } catch {
    return null;
  }
}

export function checkHighwayEndpoints(documents: readonly HighwayDocument[]): HighwayReport {
  const unparsed: string[] = [];
  let diffDocuments = 0;
  let appliedDiffDocuments = 0;
  let unappliedDiffDocuments = 0;
  const effectiveByLogical = new Map<string, EffectiveMapDocument>();
  const findings: HighwayFinding[] = [];

  const pushFinding = (
    code: HighwayFindingCode,
    severity: 'warning' | 'info',
    file: string,
    line: number,
    message: string,
  ) => {
    findings.push({ code, severity, file, line, message });
  };

  for (const doc of documents) {
    const root = parseXmlRoot(doc.xml);
    if (!root) {
      unparsed.push(doc.path);
      continue;
    }
    const logicalKey = logicalMapPath(doc.path);
    if (root.nodeName === 'diff') {
      diffDocuments++;
      const current = effectiveByLogical.get(logicalKey);
      if (!current) {
        unappliedDiffDocuments++;
        continue;
      }
      const sim = simulateXmlDiff(current.xml, doc.xml);
      if (!sim.ok) {
        unappliedDiffDocuments++;
        pushFinding(
          'galaxy.diff_apply_failed',
          'warning',
          doc.path,
          sim.findings[0]?.line ?? 0,
          sim.findings.map(f => f.message).join('; ') || `Failed to apply diff patch "${doc.path}".`,
        );
        continue;
      }
      appliedDiffDocuments++;
      for (const simFinding of sim.findings) {
        if (simFinding.code === 'DIFF_SELECTOR_ZERO') {
          pushFinding(
            'galaxy.diff_selector_unmatched',
            'info',
            doc.path,
            simFinding.line ?? 0,
            simFinding.message,
          );
        }
      }
      const updatedRoot = parseXmlRoot(sim.content);
      if (updatedRoot && updatedRoot.nodeName === 'macros') {
        for (const macro of kids(updatedRoot, 'macro')) {
          const macroName = macro.getAttribute('name') || '';
          const mKey = macroName.toLowerCase();
          if (mKey && !current.macroOrigins.has(mKey)) current.macroOrigins.set(mKey, doc.path);
          for (const conn of connectionsOf(macro)) {
            const cKey = connectionKey(macroName, conn);
            if (!current.connectionOrigins.has(cKey)) current.connectionOrigins.set(cKey, doc.path);
          }
        }
      }
      current.xml = sim.content;
      continue;
    }
    if (root.nodeName !== 'macros') continue;
    const macroOrigins = new Map<string, string>();
    const connectionOrigins = new Map<string, string>();
    for (const macro of kids(root, 'macro')) {
      const macroName = macro.getAttribute('name') || '';
      if (macroName) macroOrigins.set(macroName.toLowerCase(), doc.path);
      for (const conn of connectionsOf(macro)) {
        connectionOrigins.set(connectionKey(macroName, conn), doc.path);
      }
    }
    effectiveByLogical.set(logicalKey, {
      logicalKey,
      file: doc.path,
      xml: doc.xml,
      macroOrigins,
      connectionOrigins,
    });
  }

  const macros = new Map<string, MacroRecord>();
  const roots: Array<{ doc: EffectiveMapDocument; root: Element }> = [];
  for (const effective of effectiveByLogical.values()) {
    const root = parseXmlRoot(effective.xml);
    if (!root || root.nodeName !== 'macros') {
      unparsed.push(effective.file);
      continue;
    }
    roots.push({ doc: effective, root });
    for (const macro of kids(root, 'macro')) {
      const name = macro.getAttribute('name');
      if (!name) continue;
      const key = name.toLowerCase();
      macros.set(key, {
        el: macro,
        file: effective.macroOrigins.get(key) ?? effective.file,
        connectionOrigins: effective.connectionOrigins,
      });
    }
  }

  // The zone-connection and unmatched-diff-selector rules are informational: shipped X4 data
  // contains both patterns, so marking them info preserves zero-warning signal on vanilla/DLCs.
  const add = (code: HighwayFindingCode, file: string, el: Element, message: string) => {
    const severity: 'warning' | 'info' =
      code === 'galaxy.highway_zone_connection_unknown' || code === 'galaxy.diff_selector_unmatched'
        ? 'info'
        : 'warning';
    pushFinding(code, severity, file, lineOf(el), message);
  };
  const same = (a: string | null, b: string) => (a ?? '').toLowerCase() === b.toLowerCase();
  const hasConnection = (macro: Element, name: string) =>
    connectionsOf(macro).some(c => same(c.getAttribute('ref'), name) || same(c.getAttribute('name'), name));

  let checkedHighways = 0;
  let checkedClusters = 0;
  let checkedSectors = 0;
  let checkedZones = 0;
  let checkedGates = 0;

  for (const { doc, root } of roots) {
    for (const owner of kids(root, 'macro')) {
      const ownerName = owner.getAttribute('name') || '';
      const ownerFile = (ownerName && doc.macroOrigins.get(ownerName.toLowerCase())) || doc.file;

      for (const holder of connectionsOf(owner)) {
        const kind = holder.getAttribute('ref');
        const connFile = doc.connectionOrigins.get(connectionKey(ownerName, holder)) ?? ownerFile;

        if (kind === 'clusters' || kind === 'sectors' || kind === 'zones') {
          const wrapped = kids(holder, 'macro')[0];
          const childRef = wrapped?.getAttribute('ref') || '';
          if (!wrapped || !childRef) continue;
          if (kind === 'clusters') checkedClusters++;
          else if (kind === 'sectors') checkedSectors++;
          else checkedZones++;

          const target = macros.get(childRef.toLowerCase());
          if (!target) {
            const code: HighwayFindingCode = kind === 'clusters'
              ? 'galaxy.cluster_macro_unknown'
              : kind === 'sectors'
                ? 'galaxy.sector_macro_unknown'
                : 'galaxy.zone_macro_unknown';
            add(code, connFile, wrapped, `Referenced ${kind.slice(0, -1)} macro "${childRef}" is not defined in the supplied map documents.`);
          } else {
            const expectedClass = kind.slice(0, -1);
            const actualClass = (target.el.getAttribute('class') || '').trim().toLowerCase();
            if (actualClass && actualClass !== expectedClass) {
              add(
                'galaxy.macro_class_mismatch',
                connFile,
                wrapped,
                `Connection "${holder.getAttribute('name') || childRef}" references macro "${childRef}" with class="${actualClass}", expected "${expectedClass}".`,
              );
            }
          }
          continue;
        }

        if (kind === 'destination') {
          checkedGates++;
          const gateName = holder.getAttribute('name') || 'jump_gate';
          const checkGateEndpoint = (pathAttr: string, el: Element, side: 'source' | 'destination') => {
            const label = `${gateName} ${side}`;
            const segments = pathAttr.split('/').filter(part => part && part !== '..');
            if (segments.length !== 4) {
              add('galaxy.gate_path_unresolved', connFile, el, `${label}: gate path "${pathAttr}" must contain 4 segments (cluster/sector/zone/gate).`);
              return;
            }
            const clusterConn = connectionsOf(owner).find(c => same(c.getAttribute('name'), segments[0]));
            if (!clusterConn) {
              add('galaxy.gate_path_unresolved', connFile, el, `${label}: cluster connection "${segments[0]}" is not defined in "${ownerName}".`);
              return;
            }
            const clusterRef = kids(clusterConn, 'macro')[0]?.getAttribute('ref') || '';
            const clusterMacro = macros.get(clusterRef.toLowerCase());
            if (!clusterMacro) {
              add('galaxy.gate_path_unresolved', connFile, el, `${label}: cluster macro "${clusterRef}" (for "${segments[0]}") is not defined.`);
              return;
            }
            const sectorConn = connectionsOf(clusterMacro.el).find(c => same(c.getAttribute('name'), segments[1]));
            if (!sectorConn) {
              add('galaxy.gate_path_unresolved', connFile, el, `${label}: sector connection "${segments[1]}" is not defined in "${clusterRef}".`);
              return;
            }
            const sectorRef = kids(sectorConn, 'macro')[0]?.getAttribute('ref') || '';
            const sectorMacro = macros.get(sectorRef.toLowerCase());
            if (!sectorMacro) {
              add('galaxy.gate_path_unresolved', connFile, el, `${label}: sector macro "${sectorRef}" (for "${segments[1]}") is not defined.`);
              return;
            }
            const zoneConn = connectionsOf(sectorMacro.el).find(c => same(c.getAttribute('name'), segments[2]));
            if (!zoneConn) {
              add('galaxy.gate_path_unresolved', connFile, el, `${label}: zone connection "${segments[2]}" is not defined in "${sectorRef}".`);
              return;
            }
            const zoneRef = kids(zoneConn, 'macro')[0]?.getAttribute('ref') || '';
            const zoneMacro = macros.get(zoneRef.toLowerCase());
            if (!zoneMacro) {
              add('galaxy.gate_zone_macro_unknown', connFile, el, `${label}: zone macro "${zoneRef}" is not defined in the supplied documents.`);
              return;
            }
            if (!hasConnection(zoneMacro.el, segments[3])) {
              add('galaxy.gate_connection_unknown', connFile, el, `${label}: zone macro "${zoneRef}" has no connection "${segments[3]}".`);
            }
          };

          checkGateEndpoint(holder.getAttribute('path') || '', holder, 'source');
          const destMacro = kids(holder, 'macro')[0];
          if (!destMacro) {
            add('galaxy.gate_path_unresolved', connFile, holder, `${gateName} destination: missing wrapped <macro path="..."> element.`);
          } else {
            checkGateEndpoint(destMacro.getAttribute('path') || '', destMacro, 'destination');
          }
          continue;
        }

        if (kind !== 'sechighways' && kind !== 'zonehighways') continue;
        const wrapped = kids(holder, 'macro')[0];
        if (!wrapped) continue;
        checkedHighways++;
        const highwayName = wrapped.getAttribute('ref') || '';
        const highway = macros.get(highwayName.toLowerCase());
        if (!highway) {
          add('galaxy.highway_macro_unknown', connFile, wrapped, `Highway macro "${highwayName}" is not defined in the supplied ${kind} documents.`);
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
            const checkZoneConnection = segments.length === 1;
            if (segments.length === 1 || segments.length === 2) {
              const first = connectionsOf(owner).find(c => same(c.getAttribute('name'), segments[0]));
              if (!first) {
                add('galaxy.highway_path_unresolved', connFile, target, `${where}: connection "${segments[0]}" is not defined in "${ownerName}".`);
                continue;
              }
              const heldRef = kids(first, 'macro')[0]?.getAttribute('ref') || '';
              if (segments.length === 1) {
                zoneMacroName = heldRef;
              } else {
                const sector = macros.get(heldRef.toLowerCase());
                if (!sector) {
                  add('galaxy.highway_path_unresolved', connFile, target, `${where}: macro "${heldRef}" (held by "${segments[0]}") is not defined.`);
                  continue;
                }
                const second = connectionsOf(sector.el).find(c => same(c.getAttribute('name'), segments[1]));
                if (!second) {
                  add('galaxy.highway_path_unresolved', connFile, target, `${where}: connection "${segments[1]}" is not defined in "${heldRef}".`);
                  continue;
                }
                zoneMacroName = kids(second, 'macro')[0]?.getAttribute('ref') || '';
              }
            } else if (segments.length === 0 && explicitZone) {
              zoneMacroName = explicitZone;
            } else {
              add('galaxy.highway_path_unresolved', connFile, target, `${where}: the endpoint path "${target.getAttribute('path') || ''}" is not a form this check understands.`);
              continue;
            }
            if (explicitZone && zoneMacroName && !same(explicitZone, zoneMacroName)) {
              add('galaxy.highway_zone_macro_unknown', connFile, target, `${where}: names zone macro "${explicitZone}" but the path holds "${zoneMacroName}".`);
              continue;
            }
            const zone = macros.get(zoneMacroName.toLowerCase());
            if (!zone) {
              add('galaxy.highway_zone_macro_unknown', connFile, target, `${where}: zone macro "${zoneMacroName}" is not defined in the supplied documents.`);
              continue;
            }
            if (checkZoneConnection && connectionName && !hasConnection(zone.el, connectionName)) {
              add('galaxy.highway_zone_connection_unknown', connFile, target, `${where}: zone macro "${zoneMacroName}" has no connection "${connectionName}".`);
            }
          }
        }
      }
    }
  }

  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.code.localeCompare(b.code));
  return {
    findings,
    checkedHighways,
    checkedClusters,
    checkedSectors,
    checkedZones,
    checkedGates,
    documents: documents.length,
    diffDocuments,
    appliedDiffDocuments,
    unappliedDiffDocuments,
    unparsedDocuments: unparsed,
    complete: unappliedDiffDocuments === 0 && unparsed.length === 0,
  };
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
  const run = (s: string, h = hw, z = zones) =>
    checkHighwayEndpoints([{ path: 'zonehighways.xml', xml: h }, { path: 'zones.xml', xml: z }, { path: 'sectors.xml', xml: s }]);

  // 1-9: existing highway checks preserved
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
    {
      path: 'clusters.xml',
      xml: `<macros><macro name="Cl_macro" class="cluster"><connections>
      <connection name="Sec_connection" ref="sectors"><macro ref="Sec_macro" connection="cluster"/></connection>
      <connection name="S1_connection" ref="sechighways"><macro ref="S1_macro" connection="cluster"><connections>
        <connection ref="entrypoint"><macro ref="ZoneA_macro" path="../../Sec_connection/Z_connection" connection="H1Connection01_gate"/></connection>
        <connection ref="exitpoint"><macro ref="ZoneA_macro" path="../../Sec_connection/Z_connection" connection="H1Connection01_gate"/></connection>
      </connections></macro></connection></connections></macro></macros>`,
    },
  ]);
  ok('a two-level cluster to sector to zone path resolves', twoLevel.findings.length === 0 && twoLevel.checkedHighways === 1, twoLevel.findings);
  const diffy = checkHighwayEndpoints([{ path: 'p.xml', xml: '<diff/>' }, { path: 'bad.xml', xml: '' }]);
  ok('diff and unreadable documents make the report incomplete', !diffy.complete && diffy.diffDocuments === 1 && diffy.unparsedDocuments.length === 1);
  ok(
    'commented-out highway connections are ignored',
    run(sectors().replace('<connection name="H1_connection"', '<!--<connection name="H1_connection"').replace('</macro></connection></connections></macro></macros>', '</macro></connection>--></connections></macro></macros>')).checkedHighways === 0,
  );

  // 10-16: clusters, sectors, zones, bidirectional jump gates, and <diff> overlay composition
  const baseGalaxy = `<macros><macro name="Test_Galaxy_macro" class="galaxy"><connections>
    <connection name="C01_conn" ref="clusters"><macro ref="C01_macro" connection="galaxy"/></connection>
    <connection name="C02_conn" ref="clusters"><macro ref="C02_macro" connection="galaxy"/></connection>
    <connection name="Gate01To02" ref="destination" path="../C01_conn/S01_conn/Z01_conn/conn_gate_01_02">
      <macro connection="destination" path="../../../../../C02_conn/S02_conn/Z02_conn/conn_gate_02_01"/>
    </connection>
    <connection name="Gate02To01" ref="destination" path="../C02_conn/S02_conn/Z02_conn/conn_gate_02_01">
      <macro connection="destination" path="../../../../../C01_conn/S01_conn/Z01_conn/conn_gate_01_02"/>
    </connection>
  </connections></macro></macros>`;
  const baseClusters = `<macros>
    <macro name="C01_macro" class="cluster"><connections><connection name="S01_conn" ref="sectors"><macro ref="S01_macro" connection="cluster"/></connection></connections></macro>
    <macro name="C02_macro" class="cluster"><connections><connection name="S02_conn" ref="sectors"><macro ref="S02_macro" connection="cluster"/></connection></connections></macro>
  </macros>`;
  const baseSectors = `<macros>
    <macro name="S01_macro" class="sector"><connections><connection name="Z01_conn" ref="zones"><macro ref="Z01_macro" connection="sector"/></connection></connections></macro>
    <macro name="S02_macro" class="sector"><connections><connection name="Z02_conn" ref="zones"><macro ref="Z02_macro" connection="sector"/></connection></connections></macro>
  </macros>`;
  const baseZones = `<macros>
    <macro name="Z01_macro" class="zone"><connections><connection name="conn_gate_01_02" ref="gates"/></connections></macro>
    <macro name="Z02_macro" class="zone"><connections><connection name="conn_gate_02_01" ref="gates"/></connections></macro>
  </macros>`;
  const fullTopology = checkHighwayEndpoints([
    { path: 'maps/u/galaxy.xml', xml: baseGalaxy },
    { path: 'maps/u/clusters.xml', xml: baseClusters },
    { path: 'maps/u/sectors.xml', xml: baseSectors },
    { path: 'maps/u/zones.xml', xml: baseZones },
  ]);
  ok(
    'consistent cluster sector zone and bidirectional jump gates pass',
    fullTopology.complete && fullTopology.findings.length === 0
      && fullTopology.checkedClusters === 2 && fullTopology.checkedSectors === 2
      && fullTopology.checkedZones === 2 && fullTopology.checkedGates === 2,
    fullTopology,
  );

  const missingMacros = checkHighwayEndpoints([
    { path: 'maps/u/galaxy.xml', xml: baseGalaxy.replace('ref="C02_macro"', 'ref="Missing_Cluster_macro"') },
    { path: 'maps/u/clusters.xml', xml: baseClusters.replace('ref="S02_macro"', 'ref="Missing_Sector_macro"') },
    { path: 'maps/u/sectors.xml', xml: baseSectors.replace('ref="Z02_macro"', 'ref="Missing_Zone_macro"') },
    { path: 'maps/u/zones.xml', xml: baseZones },
  ]);
  ok(
    'missing cluster sector and zone macros are flagged',
    missingMacros.findings.some(f => f.code === 'galaxy.cluster_macro_unknown')
      && missingMacros.findings.some(f => f.code === 'galaxy.sector_macro_unknown')
      && missingMacros.findings.some(f => f.code === 'galaxy.zone_macro_unknown'),
    missingMacros.findings,
  );

  const wrongClass = checkHighwayEndpoints([
    { path: 'maps/u/galaxy.xml', xml: baseGalaxy },
    { path: 'maps/u/clusters.xml', xml: baseClusters },
    { path: 'maps/u/sectors.xml', xml: baseSectors.replace('name="S02_macro" class="sector"', 'name="S02_macro" class="zone"') },
    { path: 'maps/u/zones.xml', xml: baseZones },
  ]);
  ok(
    'macro class mismatch is flagged',
    wrongClass.findings.some(f => f.code === 'galaxy.macro_class_mismatch'),
    wrongClass.findings,
  );

  const brokenGates = checkHighwayEndpoints([
    {
      path: 'maps/u/galaxy.xml',
      xml: `<macros><macro name="Test_Galaxy_macro" class="galaxy"><connections>
        <connection name="C01_conn" ref="clusters"><macro ref="C01_macro" connection="galaxy"/></connection>
        <connection name="C02_conn" ref="clusters"><macro ref="C02_macro" connection="galaxy"/></connection>
        <connection name="GateBadPath" ref="destination" path="../MissingCluster/S01_conn/Z01_conn/conn_gate_01_02">
          <macro connection="destination" path="../../../../../C02_conn/S02_conn/Z02_conn/conn_gate_missing"/>
        </connection>
        <connection name="GateMissingZoneMacro" ref="destination" path="../C01_conn/S01_conn/Z01_conn/conn_gate_01_02">
          <macro connection="destination" path="../../../../../C02_conn/S02_conn/Z02_Missing_conn/conn_gate_02_01"/>
        </connection>
      </connections></macro></macros>`,
    },
    { path: 'maps/u/clusters.xml', xml: baseClusters },
    {
      path: 'maps/u/sectors.xml',
      xml: baseSectors.replace(
        '<connection name="Z02_conn" ref="zones"><macro ref="Z02_macro" connection="sector"/></connection>',
        '<connection name="Z02_conn" ref="zones"><macro ref="Z02_macro" connection="sector"/></connection><connection name="Z02_Missing_conn" ref="zones"><macro ref="Z02_Undefined_macro" connection="sector"/></connection>',
      ),
    },
    { path: 'maps/u/zones.xml', xml: baseZones },
  ]);
  ok(
    'broken jump gate paths missing zone macro and missing gate connection are flagged',
    brokenGates.findings.some(f => f.code === 'galaxy.gate_path_unresolved')
      && brokenGates.findings.some(f => f.code === 'galaxy.gate_zone_macro_unknown')
      && brokenGates.findings.some(f => f.code === 'galaxy.gate_connection_unknown'),
    brokenGates.findings,
  );

  const diffOverlay = checkHighwayEndpoints([
    { path: 'maps/u/galaxy.xml', xml: baseGalaxy },
    { path: 'maps/u/clusters.xml', xml: baseClusters },
    { path: 'maps/u/sectors.xml', xml: baseSectors },
    { path: 'maps/u/zones.xml', xml: baseZones },
    {
      path: 'extensions/mod_a/maps/u/galaxy.xml',
      xml: `<diff><add sel="/macros/macro[@name='Test_Galaxy_macro']/connections"><connection name="C03_conn" ref="clusters"><macro ref="Missing_DLC_Cluster_macro" connection="galaxy"/></connection></add></diff>`,
    },
  ]);
  ok(
    'diff overlay composes in load order and blames diff file for added defects',
    diffOverlay.complete && diffOverlay.appliedDiffDocuments === 1 && diffOverlay.unappliedDiffDocuments === 0
      && diffOverlay.findings.some(f => f.code === 'galaxy.cluster_macro_unknown' && f.file === 'extensions/mod_a/maps/u/galaxy.xml'),
    diffOverlay,
  );

  const badDiff = checkHighwayEndpoints([
    { path: 'maps/u/galaxy.xml', xml: baseGalaxy },
    { path: 'extensions/mod_bad/maps/u/galaxy.xml', xml: '<diff><add sel="//*["/></diff>' },
  ]);
  ok(
    'malformed diff selector emits diff_apply_failed and marks incomplete',
    !badDiff.complete && badDiff.unappliedDiffDocuments === 1
      && badDiff.findings.some(f => f.code === 'galaxy.diff_apply_failed' && f.severity === 'warning' && f.file === 'extensions/mod_bad/maps/u/galaxy.xml'),
    badDiff,
  );

  const zeroSelectorDiff = checkHighwayEndpoints([
    { path: 'maps/u/galaxy.xml', xml: baseGalaxy },
    { path: 'maps/u/clusters.xml', xml: baseClusters },
    { path: 'maps/u/sectors.xml', xml: baseSectors },
    { path: 'maps/u/zones.xml', xml: baseZones },
    { path: 'extensions/ego_dlc_test/maps/u/galaxy.xml', xml: `<diff><replace sel="/macros/macro[@name='Nonexistent']/@name">x</replace></diff>` },
  ]);
  ok(
    'unmatched diff selector emits info finding with zero warnings and stays complete',
    zeroSelectorDiff.complete
      && zeroSelectorDiff.findings.some(f => f.code === 'galaxy.diff_selector_unmatched' && f.severity === 'info')
      && zeroSelectorDiff.findings.every(f => f.severity !== 'warning'),
    zeroSelectorDiff,
  );

  return { pass: checks.every(c => c.pass), checks };
}
