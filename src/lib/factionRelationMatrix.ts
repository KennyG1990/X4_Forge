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
 *
 * Honesty limits, reported in `coverage`:
 *  - these are STARTING values from the files supplied, not live or save-game relations;
 *  - `<diff>` documents are not applied (counted as `diffDocuments`), so a profile that depends on
 *    patches is incomplete, not wrong;
 *  - a missing cell is "not defined", never 0.
 * Pure: no filesystem access; callers pass the XML text.
 */
import { DOMParser } from '@xmldom/xmldom';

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
    unparsedDocuments: string[];
    startingValuesOnly: true;
    complete: boolean;
    note: string;
  };
}

const MAX_CELLS = 40000;

function lineOf(node: unknown): number {
  const line = (node as { lineNumber?: number }).lineNumber;
  return typeof line === 'number' ? line : 0;
}

function childElements(parent: Node, name: string): Element[] {
  return Array.from(parent.childNodes).filter(node => node.nodeName === name) as Element[];
}

export function buildFactionRelationMatrix(sources: readonly FactionMatrixSource[]): FactionRelationMatrix {
  const cellMap = new Map<string, FactionCell>();
  const defined = new Set<string>();
  const referenced = new Set<string>();
  const unparsed: string[] = [];
  let diffDocuments = 0;
  let cellCount = 0;

  for (const source of sources) {
    let doc: Document | null = null;
    try {
      doc = new DOMParser({ onError: () => { /* tolerate */ } }).parseFromString(source.xml, 'text/xml') as unknown as Document;
    } catch { doc = null; }
    const root = doc?.documentElement;
    if (!root) { unparsed.push(source.path); continue; }
    if (root.nodeName === 'diff') { diffDocuments++; continue; }
    for (const factionEl of childElements(root, 'faction')) {
      const from = (factionEl.getAttribute('id') || '').trim();
      if (!from) continue;
      defined.add(from);
      for (const relations of childElements(factionEl, 'relations')) {
        for (const rel of childElements(relations, 'relation')) {
          const to = (rel.getAttribute('faction') || '').trim();
          const value = Number(rel.getAttribute('relation'));
          if (!to || !Number.isFinite(value)) continue;
          if (++cellCount > MAX_CELLS) continue;
          referenced.add(to);
          const key = `${from}>${to}`;
          const here: FactionCellSource = { path: source.path, line: lineOf(rel) };
          const previous = cellMap.get(key);
          cellMap.set(key, {
            from, to, value, source: here,
            overridden: previous ? [...previous.overridden, { ...previous.source, value: previous.value }] : [],
          });
        }
      }
    }
  }

  const cells = [...cellMap.values()].sort((x, y) => x.from.localeCompare(y.from) || x.to.localeCompare(y.to));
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
  const complete = diffDocuments === 0 && unparsed.length === 0 && cellCount <= MAX_CELLS;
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
      unparsedDocuments: unparsed,
      startingValuesOnly: true,
      complete,
      note: complete
        ? 'Starting relations from the supplied files only; not live or save-game relations.'
        : 'Incomplete: some documents were diff patches or unreadable and were not applied. Starting relations only.',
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
  ok('diff and unreadable documents make coverage incomplete, never silently complete',
    patched.coverage.diffDocuments === 1 && patched.coverage.unparsedDocuments.join() === 'bad.xml' && patched.coverage.complete === false);
  const md = renderFactionMatrixMarkdown(m);
  ok('markdown renders directional cells and the not-defined marker', md.includes('| **argon** |') && md.includes('not 0'));
  return { pass: checks.every(c => c.pass), checks };
}
