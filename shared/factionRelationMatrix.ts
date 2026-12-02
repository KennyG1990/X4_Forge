/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * factionRelationMatrix.ts (#91): a read-only, DIRECTIONAL matrix of faction starting relations.
 *
 * `<faction id="A"><relations><relation faction="B" relation="0.1"/>` defines A -> B only. B -> A is a
 * separate cell, defined (or not) by B's own block, so asymmetry is legal and never an error here.
 * Every defined cell keeps its source file and line. Documents are applied in the order given (load
 * order): a later definition of the same cell wins and the earlier ones are listed as overridden.
 * `<diff>` documents are applied against the running `<factions>` XML via `simulateXmlDiff` with
 * element/attribute provenance so each modified or added relation keeps its patch file and line.
 *
 * Honesty limits, reported in `coverage`:
 *  - these are STARTING values from the files supplied, not live or save-game relations;
 *  - `<diff>` documents without a base or with failing selectors/operations keep coverage incomplete;
 *  - a missing cell is "not defined", never 0.
 * Pure: no filesystem access; callers pass the XML text.
 */
import {
  DOMParser,
  XMLSerializer,
  type Document as XmlDocument,
  type Element as XmlElement,
  type Node as XmlNode,
} from '@xmldom/xmldom';
import { simulateXmlDiff } from './x4XmlDiff';

export interface FactionMatrixSource { path: string; xml: string }
export interface FactionCellSource { path: string; line: number }
export interface FactionCell {
  from: string;
  to: string;
  value: number;
  source: FactionCellSource;
  /** Earlier definitions of the same cell that a later document replaced, oldest first. */
  overridden: Array<FactionCellSource & { value: number }>;
}
export interface FactionDiffFinding {
  code: string;
  severity: 'error' | 'warning' | 'info';
  file: string;
  line: number;
  message: string;
}
export interface FactionRelationMatrix {
  /** Every faction id that is defined or referenced, sorted. */
  factions: string[];
  /** Factions with their own `<faction id>` block in the supplied documents. */
  defined: string[];
  /** Referenced as a relation target but never defined in the supplied documents. */
  referencedOnly: string[];
  cells: FactionCell[];
  /** Pairs where both directions are defined and differ; informational, not an error. */
  asymmetric: Array<{ a: string; b: string; ab: number; ba: number }>;
  /** Cells whose reverse direction is not defined. */
  oneSided: Array<{ from: string; to: string; value: number }>;
  coverage: {
    documents: number;
    diffDocuments: number;
    appliedDiffDocuments: number;
    unappliedDiffDocuments: number;
    diffFindings: FactionDiffFinding[];
    unparsedDocuments: string[];
    startingValuesOnly: true;
    complete: boolean;
    note: string;
  };
}

const MAX_CELLS = 40000;
const serializer = new XMLSerializer();

function lineOf(node: unknown): number {
  const line = (node as { lineNumber?: number }).lineNumber;
  return typeof line === 'number' ? line : 0;
}

function childElements(parent: XmlNode, name: string): XmlElement[] {
  return Array.from(parent.childNodes).filter(node => node.nodeName === name) as XmlElement[];
}

function parseXmlDocument(xml: string): XmlDocument | null {
  try {
    const doc = new DOMParser({ onError: () => { /* tolerate */ } }).parseFromString(xml.replace(/^\uFEFF/, ''), 'text/xml') as unknown as XmlDocument;
    return doc?.documentElement ? doc : null;
  } catch {
    return null;
  }
}

function extractEntriesFromRoot(root: XmlElement, maxCells: number): {
  definedIds: Set<string>;
  entries: Map<string, { from: string; to: string; value: number; el: XmlElement }>;
  overflowed: boolean;
} {
  const definedIds = new Set<string>();
  const entries = new Map<string, { from: string; to: string; value: number; el: XmlElement }>();
  let count = 0;
  let overflowed = false;

  for (const factionEl of childElements(root, 'faction')) {
    const from = (factionEl.getAttribute('id') || '').trim();
    if (!from) continue;
    definedIds.add(from);
    for (const relations of childElements(factionEl, 'relations')) {
      for (const rel of childElements(relations, 'relation')) {
        const to = (rel.getAttribute('faction') || '').trim();
        const value = Number(rel.getAttribute('relation'));
        if (!to || !Number.isFinite(value)) continue;
        if (++count > maxCells) {
          overflowed = true;
          continue;
        }
        entries.set(`${from}>${to}`, { from, to, value, el: rel });
      }
    }
  }

  return { definedIds, entries, overflowed };
}

function mergeFullDocumentIntoEffectiveXml(effectiveXml: string, fullRoot: XmlElement): string {
  const effDoc = parseXmlDocument(effectiveXml);
  const effRoot = effDoc?.documentElement;
  if (!effDoc || !effRoot) return effectiveXml;

  const factionById = new Map<string, XmlElement>();
  for (const factionEl of childElements(effRoot, 'faction')) {
    const id = (factionEl.getAttribute('id') || '').trim();
    if (id) factionById.set(id, factionEl);
  }

  for (const srcFaction of childElements(fullRoot, 'faction')) {
    const id = (srcFaction.getAttribute('id') || '').trim();
    if (!id) continue;
    let targetFaction = factionById.get(id);
    if (!targetFaction) {
      targetFaction = effDoc.createElement('faction');
      targetFaction.setAttribute('id', id);
      effRoot.appendChild(targetFaction);
      factionById.set(id, targetFaction);
    }

    const srcRelations = childElements(srcFaction, 'relations');
    if (srcRelations.length === 0) continue;

    let targetRelations = childElements(targetFaction, 'relations')[0];
    if (!targetRelations) {
      targetRelations = effDoc.createElement('relations');
      targetFaction.appendChild(targetRelations);
    }

    const relByTarget = new Map<string, XmlElement>();
    for (const group of childElements(targetFaction, 'relations')) {
      for (const rel of childElements(group, 'relation')) {
        const to = (rel.getAttribute('faction') || '').trim();
        if (to) relByTarget.set(to, rel);
      }
    }

    for (const srcGroup of srcRelations) {
      for (const srcRel of childElements(srcGroup, 'relation')) {
        const to = (srcRel.getAttribute('faction') || '').trim();
        const valueStr = (srcRel.getAttribute('relation') || '').trim();
        if (!to || !Number.isFinite(Number(valueStr))) continue;
        const existing = relByTarget.get(to);
        if (existing) {
          existing.setAttribute('relation', valueStr);
        } else {
          const added = effDoc.createElement('relation');
          added.setAttribute('faction', to);
          added.setAttribute('relation', valueStr);
          targetRelations.appendChild(added);
          relByTarget.set(to, added);
        }
      }
    }
  }

  return serializer.serializeToString(effDoc);
}

export function buildFactionRelationMatrix(sources: readonly FactionMatrixSource[]): FactionRelationMatrix {
  const cellMap = new Map<string, FactionCell>();
  const defined = new Set<string>();
  const unparsed: string[] = [];
  const diffFindings: FactionDiffFinding[] = [];
  let diffDocuments = 0;
  let appliedDiffDocuments = 0;
  let unappliedDiffDocuments = 0;
  let incompleteDiffCount = 0;
  let cellCount = 0;
  let overflowed = false;
  let effectiveXml: string | null = null;

  for (const source of sources) {
    const doc = parseXmlDocument(source.xml);
    const root = doc?.documentElement;
    if (!root) {
      unparsed.push(source.path);
      continue;
    }

    if (root.nodeName === 'diff') {
      diffDocuments++;
      if (effectiveXml === null) {
        unappliedDiffDocuments++;
        diffFindings.push({
          code: 'DIFF_BASE_MISSING',
          severity: 'warning',
          file: source.path,
          line: 1,
          message: 'Diff patch requires an earlier <factions> base document in load order.',
        });
        continue;
      }

      const sim = simulateXmlDiff(effectiveXml, source.xml, { elementProvenance: true });
      for (const finding of sim.findings) {
        diffFindings.push({
          code: finding.code,
          severity: finding.severity,
          file: source.path,
          line: finding.line ?? 0,
          message: finding.message,
        });
      }

      if (!sim.ok) {
        unappliedDiffDocuments++;
        continue;
      }

      appliedDiffDocuments++;
      if (sim.findings.some(f => f.severity === 'error' || f.severity === 'warning')) {
        incompleteDiffCount++;
      }

      const prov = sim.elementProvenance;
      const postRoot = prov?.document?.documentElement ?? parseXmlDocument(sim.content)?.documentElement;
      if (postRoot) {
        const extracted = extractEntriesFromRoot(postRoot, MAX_CELLS);
        if (extracted.overflowed) overflowed = true;

        defined.clear();
        for (const id of extracted.definedIds) defined.add(id);

        for (const existingKey of [...cellMap.keys()]) {
          if (!extracted.entries.has(existingKey)) {
            cellMap.delete(existingKey);
          }
        }

        for (const [key, next] of extracted.entries) {
          const attrPoint = prov?.attributes.get(next.el)?.get('relation') ?? prov?.attributes.get(next.el)?.get('faction');
          const elPoint = prov?.elements.get(next.el)
            ?? (next.el.parentNode ? prov?.elements.get(next.el.parentNode as XmlElement) : undefined)
            ?? (next.el.parentNode?.parentNode ? prov?.elements.get(next.el.parentNode.parentNode as XmlElement) : undefined);
          const point = attrPoint ?? elPoint;
          const diffLine = point?.line ?? (point !== undefined ? sim.operations[point.operation]?.line : undefined) ?? 0;

          const previous = cellMap.get(key);
          if (!previous) {
            cellMap.set(key, {
              from: next.from,
              to: next.to,
              value: next.value,
              source: { path: source.path, line: diffLine },
              overridden: [],
            });
          } else if (previous.value !== next.value || point !== undefined) {
            cellMap.set(key, {
              from: next.from,
              to: next.to,
              value: next.value,
              source: { path: source.path, line: diffLine },
              overridden: [...previous.overridden, { ...previous.source, value: previous.value }],
            });
          }
        }
        cellCount = Math.max(cellCount, cellMap.size);
      }

      effectiveXml = sim.content;
      continue;
    }

    const factionEls = childElements(root, 'faction');
    for (const factionEl of factionEls) {
      const from = (factionEl.getAttribute('id') || '').trim();
      if (!from) continue;
      defined.add(from);
      for (const relations of childElements(factionEl, 'relations')) {
        for (const rel of childElements(relations, 'relation')) {
          const to = (rel.getAttribute('faction') || '').trim();
          const value = Number(rel.getAttribute('relation'));
          if (!to || !Number.isFinite(value)) continue;
          if (++cellCount > MAX_CELLS) {
            overflowed = true;
            continue;
          }
          const key = `${from}>${to}`;
          const here: FactionCellSource = { path: source.path, line: lineOf(rel) };
          const previous = cellMap.get(key);
          cellMap.set(key, {
            from,
            to,
            value,
            source: here,
            overridden: previous ? [...previous.overridden, { ...previous.source, value: previous.value }] : [],
          });
        }
      }
    }

    if (effectiveXml === null && root.nodeName === 'factions') {
      effectiveXml = source.xml;
    } else if (effectiveXml !== null && factionEls.length > 0) {
      effectiveXml = mergeFullDocumentIntoEffectiveXml(effectiveXml, root);
    }
  }

  const cells = [...cellMap.values()].sort((x, y) => x.from.localeCompare(y.from) || x.to.localeCompare(y.to));
  const referenced = new Set<string>(cells.map(c => c.to));
  const all = new Set<string>([...defined, ...referenced]);
  const asymmetric: FactionRelationMatrix['asymmetric'] = [];
  const oneSided: FactionRelationMatrix['oneSided'] = [];
  for (const cell of cells) {
    const reverse = cellMap.get(`${cell.to}>${cell.from}`);
    if (!reverse) { oneSided.push({ from: cell.from, to: cell.to, value: cell.value }); continue; }
    if (cell.from < cell.to && reverse.value !== cell.value) {
      asymmetric.push({ a: cell.from, b: cell.to, ab: cell.value, ba: reverse.value });
    }
  }
  const referencedOnly = [...referenced].filter(id => !defined.has(id)).sort();
  const complete = unappliedDiffDocuments === 0 && incompleteDiffCount === 0 && unparsed.length === 0 && !overflowed;
  const note = complete
    ? appliedDiffDocuments > 0
      ? `Starting relations from the supplied files and ${appliedDiffDocuments} applied diff patch(es); not live or save-game relations.`
      : 'Starting relations from the supplied files only; not live or save-game relations.'
    : 'Incomplete: some documents failed diff application, had unmatched non-silent selectors, or were unreadable. Starting relations only.';

  return {
    factions: [...all].sort(),
    defined: [...defined].sort(),
    referencedOnly,
    cells,
    asymmetric,
    oneSided,
    coverage: {
      documents: sources.length,
      diffDocuments,
      appliedDiffDocuments,
      unappliedDiffDocuments,
      diffFindings,
      unparsedDocuments: unparsed,
      startingValuesOnly: true,
      complete,
      note,
    },
  };
}

export function renderFactionMatrixMarkdown(matrix: FactionRelationMatrix): string {
  const lines: string[] = ['# Faction starting relations (directional: row to column)', '', `> ${matrix.coverage.note}`, ''];
  const ids = matrix.defined.length ? matrix.defined : matrix.factions;
  const lookup = new Map(matrix.cells.map(cell => [`${cell.from}>${cell.to}`, cell]));
  lines.push(`| from / to | ${ids.join(' | ')} |`, `| --- |${ids.map(() => ' --- |').join('')}`);
  for (const from of ids) {
    lines.push(`| **${from}** | ${ids.map(to => (from === to ? '' : lookup.get(`${from}>${to}`)?.value.toString() ?? '-')).join(' | ')} |`);
  }
  lines.push('', '`-` means not defined by the supplied files (not 0).');
  if (matrix.asymmetric.length) {
    lines.push('', '## Asymmetric pairs (legal)', ...matrix.asymmetric.map(p => `- ${p.a} to ${p.b} ${p.ab}, ${p.b} to ${p.a} ${p.ba}`));
  }
  if (matrix.referencedOnly.length) lines.push('', `## Referenced but not defined here: ${matrix.referencedOnly.join(', ')}`);
  const overridden = matrix.cells.filter(c => c.overridden.length);
  if (overridden.length) {
    lines.push('', '## Overridden cells', ...overridden.map(c => `- ${c.from} to ${c.to} = ${c.value} (${c.source.path}:${c.source.line}); replaced ${c.overridden.map(o => `${o.value} at ${o.path}:${o.line}`).join(', ')}`));
  }
  const notableFindings = matrix.coverage.diffFindings.filter(f => f.severity === 'error' || f.severity === 'warning');
  if (notableFindings.length) {
    lines.push('', '## Diff findings', ...notableFindings.map(f => `- [${f.severity.toUpperCase()}] ${f.file}:${f.line} (${f.code}): ${f.message}`));
  }
  return `${lines.join('\n')}\n`;
}

export function runFactionRelationMatrixSelftest(): { pass: boolean; checks: Array<{ name: string; pass: boolean; detail?: unknown }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: unknown }> = [];
  const ok = (name: string, pass: boolean, detail?: unknown) => checks.push({ name, pass, detail });
  const base = `<factions>
  <faction id="argon"><relations><relation faction="paranid" relation="-0.5"/><relation faction="teladi" relation="0.2"/></relations></faction>
  <faction id="paranid"><relations><relation faction="argon" relation="-0.25"/></relations></faction>
  <faction id="teladi"/>
</factions>`;
  const mod = `<factions><faction id="argon"><relations><relation faction="paranid" relation="-0.9"/><relation faction="ghost" relation="0.1"/></relations></faction></factions>`;
  const m = buildFactionRelationMatrix([{ path: 'libraries/factions.xml', xml: base }, { path: 'mod/libraries/factions.xml', xml: mod }]);
  const cell = (a: string, b: string) => m.cells.find(c => c.from === a && c.to === b);
  ok('directional: A->B and B->A are separate cells', cell('argon', 'paranid')?.value === -0.9 && cell('paranid', 'argon')?.value === -0.25, m.cells);
  ok('asymmetric pair is reported, not an error', m.asymmetric.length === 1 && m.asymmetric[0].a === 'argon' && m.asymmetric[0].b === 'paranid');
  ok('later document wins and the earlier value is kept as overridden',
    cell('argon', 'paranid')?.source.path === 'mod/libraries/factions.xml' && cell('argon', 'paranid')?.overridden[0]?.value === -0.5
    && cell('argon', 'paranid')?.overridden[0]?.path === 'libraries/factions.xml');
  ok('source line is recorded', (cell('argon', 'teladi')?.source.line ?? 0) > 0);
  ok('one-sided cell is listed; a missing cell is not defined (not 0)',
    m.oneSided.some(c => c.from === 'argon' && c.to === 'teladi') && cell('teladi', 'argon') === undefined);
  ok('undefined target is referenced-only', m.referencedOnly.join() === 'ghost' && m.factions.includes('ghost'));
  const patched = buildFactionRelationMatrix([{ path: 'a.xml', xml: base }, { path: 'p.xml', xml: '<diff><replace sel="x">1</replace></diff>' }, { path: 'bad.xml', xml: '' }]);
  ok('unmatched non-silent diff and unreadable documents make coverage incomplete',
    patched.coverage.diffDocuments === 1 && patched.coverage.unparsedDocuments.join() === 'bad.xml' && patched.coverage.complete === false);
  const md = renderFactionMatrixMarkdown(m);
  ok('markdown renders directional cells and the not-defined marker', md.includes('| **argon** |') && md.includes('not 0'));

  const dlcAddPatch = `<diff>
  <add sel="/factions"><faction id="boron"><relations><relation faction="argon" relation="0.5"/></relations></faction></add>
  <add sel="/factions/faction[@id='argon']/relations"><relation faction="boron" relation="0.5"/></add>
  <add sel="/factions/faction[@id='missing']/relations" silent="1"><relation faction="boron" relation="0.1"/></add>
</diff>`;
  const modReplacePatch = `<diff>
  <replace sel="/factions/faction[@id='argon']/relations/relation[@faction='paranid']/@relation">-0.9</replace>
</diff>`;
  const modRemovePatch = `<diff>
  <remove sel="/factions/faction[@id='argon']/relations/relation[@faction='teladi']"/>
</diff>`;
  const diffChain = buildFactionRelationMatrix([
    { path: 'libraries/factions.xml', xml: base },
    { path: 'extensions/dlc_boron/libraries/factions.xml', xml: dlcAddPatch },
    { path: 'extensions/mod_rebalance/libraries/factions.xml', xml: modReplacePatch },
    { path: 'extensions/mod_cleanup/libraries/factions.xml', xml: modRemovePatch },
  ]);
  const cellOf = (matrix: FactionRelationMatrix, a: string, b: string) => matrix.cells.find(c => c.from === a && c.to === b);
  ok('diff add defines new faction and attributes relations to the diff patch line',
    diffChain.coverage.complete === true
    && diffChain.coverage.appliedDiffDocuments === 3
    && diffChain.defined.includes('boron')
    && cellOf(diffChain, 'argon', 'boron')?.source.path === 'extensions/dlc_boron/libraries/factions.xml'
    && (cellOf(diffChain, 'argon', 'boron')?.source.line ?? 0) === 3);
  ok('diff replace updates cell value and retains earlier definition as overridden',
    cellOf(diffChain, 'argon', 'paranid')?.value === -0.9
    && cellOf(diffChain, 'argon', 'paranid')?.source.path === 'extensions/mod_rebalance/libraries/factions.xml'
    && (cellOf(diffChain, 'argon', 'paranid')?.source.line ?? 0) === 2
    && cellOf(diffChain, 'argon', 'paranid')?.overridden[0]?.value === -0.5);
  ok('diff remove deletes relation cleanly without leaving stale cell',
    cellOf(diffChain, 'argon', 'teladi') === undefined);
  const removedReferencedOnly = buildFactionRelationMatrix([
    { path: 'libraries/factions.xml', xml: base },
    { path: 'mod/libraries/factions.xml', xml: mod },
    { path: 'mod/remove_ghost.xml', xml: `<diff><remove sel="/factions/faction[@id='argon']/relations/relation[@faction='ghost']"/></diff>` },
  ]);
  ok('diff remove clears referencedOnly when the sole reference is removed',
    removedReferencedOnly.coverage.complete === true && removedReferencedOnly.referencedOnly.length === 0);
  const diffWithoutBase = buildFactionRelationMatrix([
    { path: 'orphan.xml', xml: dlcAddPatch },
  ]);
  ok('diff without a base document is refused as unapplied and incomplete',
    diffWithoutBase.coverage.complete === false
    && diffWithoutBase.coverage.unappliedDiffDocuments === 1
    && diffWithoutBase.coverage.diffFindings.some(f => f.code === 'DIFF_BASE_MISSING'));

  return { pass: checks.every(c => c.pass), checks };
}
