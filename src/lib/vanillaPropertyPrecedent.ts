/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * VP-1 — vanilla-precedent property lint ("does vanilla ever read this property, this
 * way, on this kind of object?").
 *
 * scriptproperties.xml declares what the engine documents, not how it can be used. The
 * motivating defect: an MD loop iterated `$rs.resources` on a sector bound by find_sector.
 * scriptproperties.xml lists `resources` (a pseudo warelist) under the sector datatype, so
 * XSD validation and every property gate passed, yet the game failed on every sector
 * ("Property lookup failed: $rs.resources", "Evaluated value 'null' is not a list").
 * Vanilla does read sector resources, but never bare: always `.resources.list`,
 * `.resources.count` or `.resources.{$ware}`; and it reads sector yields as
 * `yieldrating.{$ware}` / `bestyieldrating.{$ware}`.
 *
 * The index records, for every receiver the Forge can type in vanilla MD and AI scripts
 * (find_* / create_* producers, typed params, resolvable property chains, plus variable-name
 * hints such as `$Sector` that only widen precedent), which property heads vanilla reads on
 * which datatypes and what follows each read (bare value, existence check, selector, or the
 * next property). A mod read on a proven receiver becomes a reviewable WARNING when
 *   (a) the head is declared on the receiver's own datatype and vanilla never reads it on
 *       that datatype or a related one, or
 *   (b) vanilla reads the head on that datatype repeatedly but never uses the bare value,
 *       while the mod does.
 * Each finding names what vanilla reads instead.
 *
 * Deliberately conservative: unproven receivers, inherited properties and datatypes that
 * vanilla rarely types are never flagged.
 */

import { parseExpressionChains } from './expressionAst';
import { buildScriptPropertyIndex, collectTypedPropertyReads, maskNonExpressionSpans, propertyHead, type ScriptPropertyIndex, type TypedPropertyRead } from './scriptProperties';
import committedVanillaPropertyPrecedent from '../../config/vanilla-property-precedent.json' with { type: 'json' };

export const VANILLA_PROPERTY_PRECEDENT_SCHEMA = 'forge.vanilla-property-precedent.v1' as const;
export const VANILLA_PRECEDENT_CODE = 'scriptproperty.no_vanilla_precedent' as const;
/** A datatype needs this many distinct vanilla-read heads before absence means anything. */
export const MIN_VANILLA_HEADS_PER_DATATYPE = 3;
/** Vanilla reads of a head on a datatype needed before a never-bare form is meaningful. */
export const MIN_VANILLA_READS_FOR_FORM = 3;

export interface VanillaPropertyPrecedent {
  schema: typeof VANILLA_PROPERTY_PRECEDENT_SCHEMA;
  corpus: string;
  files: number;
  typedReads: number;
  /** datatype -> property head -> vanilla read count (proven receivers only) */
  reads: Record<string, Record<string, number>>;
  /** property head -> vanilla read count on any receiver (used only to name alternatives) */
  anyReceiver: Record<string, number>;
  /** datatype -> head -> what vanilla reads after it ('' bare, '?', '{}', or a property) -> count */
  continuations: Record<string, Record<string, Record<string, number>>>;
}

export interface VanillaFileReads {
  typed: TypedPropertyRead[];
  heads: string[];
}

/** Every property segment head read in this script's expressions, on any receiver. */
export function collectPropertyHeads(xml: string): string[] {
  const heads: string[] = [];
  for (const chain of parseExpressionChains(maskNonExpressionSpans(xml))) {
    if (!chain.root.raw.startsWith('$') && !/^[a-z]/.test(chain.root.raw)) continue;
    for (const segment of chain.segments) {
      if (segment.kind === 'property') heads.push(segment.name.toLowerCase());
    }
  }
  return heads;
}

export function collectVanillaFileReads(xml: string, index: ScriptPropertyIndex): VanillaFileReads {
  return { typed: collectTypedPropertyReads(xml, index, { nameHints: true }), heads: collectPropertyHeads(xml) };
}

/** The committed vanilla X4 9.00 index (regenerate with scripts/vanilla-property-precedent.ts --write). */
export const COMMITTED_VANILLA_PROPERTY_PRECEDENT = committedVanillaPropertyPrecedent as VanillaPropertyPrecedent;

export interface VanillaPrecedentFinding {
  code: typeof VANILLA_PRECEDENT_CODE;
  severity: 'warning';
  filePath?: string;
  line: number;
  column: number;
  chain: string;
  datatype: string;
  property: string;
  readOn: string[];
  alternatives: string[];
  detail: string;
}

export function buildVanillaPropertyPrecedent(
  files: Iterable<{ path: string; content: string }>,
  index: ScriptPropertyIndex,
  corpus: string,
): VanillaPropertyPrecedent {
  const perFile: VanillaFileReads[] = [];
  for (const file of files) perFile.push(collectVanillaFileReads(file.content, index));
  return precedentFromReads(perFile, corpus);
}

/** Aggregate per-file typed reads (already collected) into a deterministic index. */
export function precedentFromReads(perFile: readonly VanillaFileReads[], corpus: string): VanillaPropertyPrecedent {
  const reads: Record<string, Record<string, number>> = {};
  const anyReceiver: Record<string, number> = {};
  const continuations: Record<string, Record<string, Record<string, number>>> = {};
  let typedReads = 0;
  for (const fileReads of perFile) {
    for (const head of fileReads.heads) anyReceiver[head] = (anyReceiver[head] || 0) + 1;
    for (const read of fileReads.typed) {
      const byHead = reads[read.datatype] || (reads[read.datatype] = {});
      byHead[read.head] = (byHead[read.head] || 0) + 1;
      const byNext = ((continuations[read.datatype] ||= {})[read.head] ||= {});
      byNext[read.next] = (byNext[read.next] || 0) + 1;
      typedReads++;
    }
  }
  const sorted: Record<string, Record<string, number>> = {};
  for (const datatype of Object.keys(reads).sort()) {
    sorted[datatype] = Object.fromEntries(Object.entries(reads[datatype]).sort(([a], [b]) => a.localeCompare(b)));
  }
  const sortedAny = Object.fromEntries(Object.entries(anyReceiver).sort(([a], [b]) => a.localeCompare(b)));
  const sortedNext: Record<string, Record<string, Record<string, number>>> = {};
  for (const datatype of Object.keys(continuations).sort()) {
    sortedNext[datatype] = {};
    for (const head of Object.keys(continuations[datatype]).sort()) {
      sortedNext[datatype][head] = Object.fromEntries(Object.entries(continuations[datatype][head]).sort(([a], [b]) => a.localeCompare(b)));
    }
  }
  return {
    schema: VANILLA_PROPERTY_PRECEDENT_SCHEMA, corpus, files: perFile.length, typedReads,
    reads: sorted, anyReceiver: sortedAny, continuations: sortedNext,
  };
}

function relatedDatatypes(index: ScriptPropertyIndex, datatype: string): Set<string> {
  const model = index.model;
  const related = new Set<string>([datatype]);
  // ancestors
  let current = model.datatypes.get(datatype)?.parent;
  const seen = new Set<string>([datatype]);
  while (current && !seen.has(current)) {
    seen.add(current);
    related.add(current);
    current = model.datatypes.get(current)?.parent;
  }
  // descendants
  let grew = true;
  while (grew) {
    grew = false;
    for (const [name, entry] of model.datatypes) {
      if (!related.has(name) && entry.parent && related.has(entry.parent) && isDescendant(index, name, datatype)) {
        related.add(name);
        grew = true;
      }
    }
  }
  return related;
}

function isDescendant(index: ScriptPropertyIndex, name: string, ancestor: string): boolean {
  let current: string | undefined = name;
  const seen = new Set<string>();
  while (current && !seen.has(current)) {
    if (current === ancestor) return true;
    seen.add(current);
    current = index.model.datatypes.get(current)?.parent;
  }
  return false;
}

const STOP_WORDS = new Set(['this', 'that', 'with', 'from', 'than', 'their', 'there', 'which', 'when', 'will', 'into', 'have', 'been', 'only', 'also', 'current', 'list', 'value', 'true', 'false', 'number', 'given', 'region', 'whether', 'amount', 'specified']);

function docWords(doc: string | undefined, datatypes?: ReadonlyMap<string, unknown>): Set<string> {
  const words = new Set<string>();
  for (const raw of String(doc || '').toLowerCase().match(/[a-z]{4,}/g) || []) {
    const word = raw.replace(/(?:ies)$/, 'y').replace(/s$/, '');
    // Datatype names (sector, faction, object...) appear in every description; they relate nothing.
    if (word.length >= 4 && !STOP_WORDS.has(word) && !datatypes?.has(word) && !datatypes?.has(raw)) words.add(word);
  }
  return words;
}

/** Lint one MD / AI script file against the vanilla precedent index. */
function continuationLabel(head: string, next: string, authoredName?: string): string {
  if (next === '{}') return authoredName && authoredName.includes('{') ? authoredName : `${head}.{…}`;
  if (next === '?') return `${head}?`;
  return next ? `${head}.${next}` : head;
}

/** Lint one MD / AI script file against the vanilla precedent index. */
export function lintVanillaPropertyPrecedent(
  xml: string,
  index: ScriptPropertyIndex,
  precedent: VanillaPropertyPrecedent | null | undefined,
  opts: { filePath?: string; reads?: TypedPropertyRead[] } = {},
): VanillaPrecedentFinding[] {
  if (!precedent || precedent.schema !== VANILLA_PROPERTY_PRECEDENT_SCHEMA || !index.loaded) return [];
  const out: VanillaPrecedentFinding[] = [];
  const seen = new Set<string>();
  for (const read of opts.reads ?? collectTypedPropertyReads(xml, index)) {
    const entry = index.model.datatypes.get(read.datatype);
    if (!entry) continue;
    const vanillaOnType = precedent.reads[read.datatype] || {};
    if (Object.keys(vanillaOnType).length < MIN_VANILLA_HEADS_PER_DATATYPE) continue;
    const related = [...relatedDatatypes(index, read.datatype)];
    const relatedCount = related.reduce((sum, datatype) => sum + (precedent.reads[datatype]?.[read.head] || 0), 0);
    const own = entry.properties.filter(property => propertyHead(property.name).toLowerCase() === read.head);

    let kind: 'unread' | 'bare' | undefined;
    let insteadOnType: string[] = [];
    if (relatedCount === 0) {
      if (own.length) kind = 'unread'; // inherited or undeclared heads belong to other lints
    } else if (read.next === '') {
      const forms: Record<string, number> = {};
      for (const datatype of related) {
        for (const [next, count] of Object.entries(precedent.continuations?.[datatype]?.[read.head] || {})) {
          forms[next] = (forms[next] || 0) + count;
        }
      }
      const formsTotal = Object.values(forms).reduce((sum, count) => sum + count, 0);
      if (formsTotal >= MIN_VANILLA_READS_FOR_FORM && !(forms[''] > 0)) {
        kind = 'bare';
        insteadOnType = Object.entries(forms)
          .filter(([next]) => next !== '?')
          .sort(([, a], [, b]) => b - a)
          .slice(0, 3)
          .map(([next]) => continuationLabel(read.head, next, own.find(property => property.name.includes('{'))?.name));
      }
    }
    if (!kind) continue;
    const key = `${read.line}:${read.column}:${read.datatype}:${read.head}:${kind}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const readOn = Object.entries(precedent.reads)
      .filter(([, heads]) => (heads[read.head] || 0) > 0)
      .sort(([, a], [, b]) => (b[read.head] || 0) - (a[read.head] || 0))
      .slice(0, 4)
      .map(([datatype]) => datatype);
    const usage = (name: string) => {
      const head = propertyHead(name).toLowerCase();
      return (vanillaOnType[head] || 0) * 1000 + (precedent.anyReceiver?.[head] || 0);
    };
    const flaggedWords = new Set(own.flatMap(property => [...docWords(property.result, index.model.datatypes)]));
    flaggedWords.add(read.head.replace(/s$/, ''));
    // `warelist` / `wareamountlist` -> `ware`: properties keyed by the same element relate.
    const elements = new Set(own.map(property => property.type.trim().toLowerCase().replace(/(?:amount)?list$/, ''))
      .filter(element => element && index.model.datatypes.has(element)));
    const related_ = entry.properties
      .filter(property => {
        const head = propertyHead(property.name).toLowerCase();
        if (head === read.head || !((vanillaOnType[head] || 0) + (precedent.anyReceiver?.[head] || 0) > 0)) return false;
        const type = property.type.trim().toLowerCase();
        const lowerName = property.name.toLowerCase();
        if ([...elements].some(element => lowerName.includes('{$' + element + '}')
          || type === element + 'list' || type === element + 'amountlist')) return true;
        const words = docWords(property.result, index.model.datatypes);
        words.add(head);
        return [...words].some(word => flaggedWords.has(word) || [...flaggedWords].some(flagged => word.includes(flagged) || flagged.includes(word)));
      })
      .sort((a, b) => usage(b.name) - usage(a.name))
      .slice(0, 3)
      .map(property => property.name);
    const alternatives = [...insteadOnType, ...related_.filter(name => !insteadOnType.includes(name))].slice(0, 5);
    const parts = kind === 'unread'
      ? [
        `Vanilla X4 never reads .${read.head} on a ${read.datatype}: scriptproperties.xml declares it, but no vanilla MD or AI script uses it on this datatype, and declared-but-unused properties have failed at runtime.`,
        alternatives.length ? `${read.datatype}: vanilla reads ${alternatives.join(' / ')}.` : '',
        readOn.length ? `Vanilla reads .${read.head} on: ${readOn.join(', ')}.` : '',
      ]
      : [
        `Vanilla X4 reads .${read.head} on a ${read.datatype} only through a continuation, never as a bare value; using it bare (for example as a list or in a comparison) has failed at runtime ("Evaluated value 'null' is not a list").`,
        insteadOnType.length ? `${read.datatype}: vanilla reads ${insteadOnType.join(' / ')}.` : '',
        related_.length ? `Related vanilla reads on ${read.datatype}: ${related_.join(' / ')}.` : '',
      ];
    out.push({
      code: VANILLA_PRECEDENT_CODE,
      severity: 'warning',
      filePath: opts.filePath,
      line: read.line,
      column: read.column,
      chain: read.chain,
      datatype: read.datatype,
      property: read.head,
      readOn,
      alternatives,
      detail: [...parts, 'Verify in game before relying on it.'].filter(Boolean).join(' '),
    });
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Oracle — synthetic scriptproperties shaped like X4 9.00, plus the
 * committed vanilla index for the owner's exact fixture.
 * ------------------------------------------------------------------ */

const SELFTEST_SCRIPT_PROPERTIES = `<scriptproperties>
  <datatype name="component"><property name="exists" result="true if the component exists" type="boolean"/><property name="knownname" result="Known name" type="string"/><property name="owner" result="Owner faction" type="faction"/></datatype>
  <datatype name="ware"><property name="id" result="Ware ID" type="string"/></datatype>
  <datatype name="warelist" pseudo="true"><property name="count" result="Number of wares" type="integer"/><property name="list" result="Wares as a list" type="list"/></datatype>
  <datatype name="faction"><property name="id" result="Faction ID" type="string"/><property name="money" result="Faction money" type="money"/></datatype>
  <datatype name="space" type="component"><property name="sector" result="Sector" type="sector"/></datatype>
  <datatype name="sector" type="space">
    <property name="resources" result="All region resource wares" type="warelist"/>
    <property name="yieldrating.{$ware}" result="The sector's current yield rating for this ware (0 to 15)" type="integer"/>
    <property name="bestyieldrating.{$ware}" result="The sector's best yield rating for this ware (0 to 15)" type="integer"/>
    <property name="coresize" result="Core size" type="largefloat"/>
    <property name="hazard" result="Hazard level" type="integer"/>
  </datatype>
  <datatype name="container" type="component"><property name="resources" result="Resource wares this container needs" type="warelist"/><property name="cargo" result="Cargo" type="warelist"/></datatype>
  <datatype name="station" type="container"><property name="sector" result="Sector" type="sector"/></datatype>
</scriptproperties>`;

const SELFTEST_PRECEDENT: VanillaPropertyPrecedent = {
  schema: VANILLA_PROPERTY_PRECEDENT_SCHEMA,
  corpus: 'selftest',
  files: 3,
  typedReads: 40,
  reads: {
    sector: { exists: 6, knownname: 9, owner: 5, coresize: 2, resources: 4, yieldrating: 3, bestyieldrating: 2 },
    station: { exists: 4, knownname: 3, resources: 6, sector: 7 },
    faction: { id: 1 },
  },
  anyReceiver: { yieldrating: 9, bestyieldrating: 10, resources: 30, money: 20 },
  continuations: {
    sector: {
      exists: { '': 6 }, knownname: { '': 9 }, owner: { '': 5 }, coresize: { '': 2 },
      resources: { list: 2, count: 2 }, yieldrating: { '{}': 3 }, bestyieldrating: { '{}': 2 },
    },
    station: { exists: { '': 4 }, knownname: { '': 3 }, resources: { list: 5, '{}': 1 }, sector: { '': 7 } },
    faction: { id: { '': 1 } },
  },
};

export function runVanillaPropertyPrecedentSelftest(): { pass: boolean; checks: Array<{ name: string; pass: boolean; detail?: unknown }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: unknown }> = [];
  const ok = (name: string, pass: boolean, detail?: unknown) => checks.push({ name, pass, ...(pass ? {} : { detail }) });
  const index = buildScriptPropertyIndex(SELFTEST_SCRIPT_PROPERTIES);
  const md = (body: string) => `<mdscript name="VpFixture"><cues><cue name="Scan"><actions>${body}</actions></cue></cues></mdscript>`;
  const ownerCase = md(`
    <find_sector name="$rs" macro="macro.cluster_01_sector001_macro"/>
    <do_for_each name="$rw" in="$rs.resources"><debug_text text="$rw"/></do_for_each>`);
  const quiet = md(`
    <find_station name="$station" space="player.galaxy"/>
    <do_for_each name="$rw" in="$station.resources.list"><debug_text text="$rw"/></do_for_each>
    <find_sector name="$s2" macro="macro.cluster_01_sector001_macro"/>
    <set_value name="$y" exact="$s2.yieldrating.{ware.ore}"/>
    <do_if value="$s2.resources.count gt 0 and $s2.knownname"><debug_text text="$s2.resources.list"/></do_if>
    <set_value name="$owner" exact="$station.owner"/>`);

  // The owner's exact defect, against the committed vanilla X4 9.00 index.
  const committed = COMMITTED_VANILLA_PROPERTY_PRECEDENT;
  const ownerHits = lintVanillaPropertyPrecedent(ownerCase, index, committed, { filePath: 'md/fixture.xml' });
  ok('committed_index_flags_bare_sector_resources_from_find_sector',
    ownerHits.length === 1 && ownerHits[0].chain.trim() === '$rs.resources' && ownerHits[0].datatype === 'sector'
      && ownerHits[0].severity === 'warning' && ownerHits[0].code === VANILLA_PRECEDENT_CODE,
    ownerHits);
  ok('owner_case_names_what_vanilla_reads_instead',
    Boolean(ownerHits[0]?.detail.includes('resources.list') && ownerHits[0]?.detail.includes('yieldrating.{$ware}')),
    ownerHits[0]?.detail);
  const quietHits = lintVanillaPropertyPrecedent(quiet, index, committed, { filePath: 'md/quiet.xml' });
  ok('committed_index_is_quiet_on_station_resources_list_and_sector_continuations', quietHits.length === 0, quietHits);

  // Rule (a): a head declared on the receiver's own datatype that vanilla never reads there.
  const unread = lintVanillaPropertyPrecedent(md(`
    <find_sector name="$sec" macro="macro.x"/><set_value name="$h" exact="$sec.hazard"/>`), index, SELFTEST_PRECEDENT);
  ok('declared_but_never_read_head_is_a_warning', unread.length === 1 && unread[0].property === 'hazard', unread);
  // Rule (b) on the synthetic index too.
  const bare = lintVanillaPropertyPrecedent(ownerCase, index, SELFTEST_PRECEDENT);
  ok('bare_value_never_read_by_vanilla_is_a_warning', bare.length === 1 && bare[0].alternatives.includes('resources.list'), bare);
  ok('station_resources_list_has_precedent', lintVanillaPropertyPrecedent(quiet, index, SELFTEST_PRECEDENT).length === 0);

  // Conservative edges.
  ok('inherited_heads_are_not_this_lints_business', lintVanillaPropertyPrecedent(md(`
    <find_sector name="$sec" macro="macro.x"/><set_value name="$n" exact="$sec.exists"/>`), index,
    { ...SELFTEST_PRECEDENT, reads: { ...SELFTEST_PRECEDENT.reads, sector: { knownname: 1, owner: 1, coresize: 1 } } }).length === 0);
  ok('unproven_receivers_are_never_flagged', lintVanillaPropertyPrecedent(md(`
    <set_value name="$Sector" exact="event.param"/><set_value name="$h" exact="$Sector.hazard"/>`), index, SELFTEST_PRECEDENT).length === 0);
  ok('rarely_typed_datatypes_are_never_flagged', lintVanillaPropertyPrecedent(md(`
    <set_value name="$f" exact="$station.owner"/><find_station name="$station" space="player.galaxy"/><set_value name="$m" exact="$f.money"/>`), index, SELFTEST_PRECEDENT).length === 0);
  ok('missing_or_foreign_index_means_not_run',
    lintVanillaPropertyPrecedent(ownerCase, index, null).length === 0
    && lintVanillaPropertyPrecedent(ownerCase, index, { ...SELFTEST_PRECEDENT, schema: 'other' as never }).length === 0);

  // Index building: name hints widen precedent only; continuations are recorded.
  const built = buildVanillaPropertyPrecedent([{ path: 'md/v.xml', content: md(`
    <do_for_each name="$Sector" in="$Sectors"><debug_text text="$Sector.resources.list"/></do_for_each>
    <find_station name="$Station" space="player.galaxy"/><set_value name="$c" exact="$Station.resources.count"/>`) }], index, 'selftest');
  ok('vanilla_index_uses_name_hints_and_records_continuations',
    built.reads.sector?.resources === 1 && built.continuations.sector?.resources?.list === 1
      && built.reads.station?.resources === 1 && built.continuations.station?.resources?.count === 1,
    built);
  ok('mod_lint_never_uses_name_hints', collectTypedPropertyReads(md(`<set_value name="$x" exact="$Sector.hazard"/>`), index).length === 0);
  ok('committed_index_shape', committed.schema === VANILLA_PROPERTY_PRECEDENT_SCHEMA && committed.files > 200
    && Boolean(committed.continuations.sector?.resources) && !(committed.continuations.sector.resources[''] > 0));

  return { pass: checks.every(check => check.pass), checks };
}
