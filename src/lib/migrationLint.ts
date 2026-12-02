/**
 * migrationLint.ts — B62c (2026-07-17) + #157 gap #3: version-migration / deprecation linter.
 *
 * Every major X4 update renames or removes constructs; a mod written against the old game silently
 * breaks and the modder hand-hunts what changed. This scans a mod for deprecated, renamed,
 * restructured, or removed constructs using grounded citations against Egosoft's Breaking Changes
 * documentation and the verified X4 9.00 schema/corpus tree — advisory only.
 *
 * Pure browser + Node module (zero Node built-in imports). DOM-parses stripped of UTF-8 BOMs so
 * commented-out remnants never match and live XML nodes yield exact line/column locations.
 */

import { DOMParser } from "@xmldom/xmldom";

export type MigrationChangeClass =
  | "mechanical_rename"
  | "semantic_replacement"
  | "removed_construct"
  | "schema_restructure";

export type MigrationKind =
  | "deprecated_element"
  | "deprecated_property"
  | "deprecated_structure";

export interface MigrationRule {
  /** Stable rule identifier for reports and refusal ledgers. */
  id: string;
  /** Game version that introduced the break. */
  version: string;
  /** 'element' = removed/renamed tag; 'property' = `.<name>` property access; 'structure' = structural schema shift. */
  kind: "element" | "property" | "structure";
  /** Identifier or structural key matched by the detector. */
  match: string;
  /** Mechanical 1-to-1 renames can be previewed/repaired deterministically; other classes require human/semantic review. */
  changeClass: MigrationChangeClass;
  /** Authoritative basis citation for every reported finding. */
  citation: string;
  /** Proven 1-to-1 replacement suffix for `mechanical_rename` properties (without leading dot). */
  replacement?: string;
  /** What changed + guidance shown to the modder. */
  message: string;
}

const WIKI_90_CITATION = "Egosoft X4 Breaking Changes Wiki (Modding Support) & X4 9.00 schema/corpus audit";
const WIKI_75_CITATION = "Egosoft X4 Breaking Changes Wiki (7.50 Holomap Radar <mode> restructure) & X4 9.00 libraries/parameters.xml";
const WIKI_70_CITATION = "Egosoft X4 Breaking Changes Wiki (7.00 scriptproperties audit) & X4 9.00 corpus check";

const LEGACY_RADAR_CHILDREN = new Set([
  "camera",
  "sector",
  "axislabels",
  "radarrange",
  "icon",
  "softtarget",
  "selection",
  "geometries",
  "text",
  "distancecurve",
]);
const RADAR_DIFF_SELECTOR_RE =
  /\/holomap\/radar\/(camera|sector|axislabels|radarrange|icon|softtarget|selection|geometries|text|distancecurve)(?:\/|\[|@|$)/i;

/**
 * CORPUS-VERIFIED ruleset: every rule is cited and verified to emit 0 findings across all
 * vanilla base + official DLC X4 9.00 md/, aiscripts/, and libraries/ files.
 */
export const MIGRATION_RULES: MigrationRule[] = [
  // --- 9.00 ---
  {
    id: "x4-9.00-missiletags",
    version: "9.00",
    kind: "element",
    match: "missiletags",
    changeClass: "semantic_replacement",
    citation: WIKI_90_CITATION,
    message: "`<missiletags>` was replaced in 9.0 by a `<missile>` element with a `<tags>` subnode (and a new `<proximitytrigger>`).",
  },
  {
    id: "x4-9.00-get_highest_resource_yield",
    version: "9.00",
    kind: "element",
    match: "get_highest_resource_yield",
    changeClass: "semantic_replacement",
    citation: WIKI_90_CITATION,
    message: "The `<get_highest_resource_yield>` action was removed in 9.0. Use `$sector.bestyieldrating.{$ware}` instead (see libraries/regionyields.xml).",
  },
  {
    id: "x4-9.00-find_asteroid_in_cluster",
    version: "9.00",
    kind: "element",
    match: "find_asteroid_in_cluster",
    changeClass: "semantic_replacement",
    citation: WIKI_90_CITATION,
    message: "`<find_asteroid_in_cluster>` was removed in 9.0. Use the sector-scoped resource-finding variant.",
  },
  {
    id: "x4-9.00-find_recyclable_in_cluster",
    version: "9.00",
    kind: "element",
    match: "find_recyclable_in_cluster",
    changeClass: "semantic_replacement",
    citation: WIKI_90_CITATION,
    message: "`<find_recyclable_in_cluster>` was removed in 9.0. Use the sector-scoped variant.",
  },
  {
    id: "x4-9.00-isexceedingmadscore",
    version: "9.00",
    kind: "property",
    match: "isexceedingmadscore",
    changeClass: "mechanical_rename",
    replacement: "madscore.isexceedingmax",
    citation: WIKI_90_CITATION,
    message: "The property `ship.isexceedingmadscore` was renamed in 9.0 to `ship.madscore.isexceedingmax`.",
  },
  {
    id: "x4-9.00-efficiencyupgrades",
    version: "9.00",
    kind: "property",
    match: "efficiencyupgrades",
    changeClass: "removed_construct",
    citation: WIKI_90_CITATION,
    message: "`$object.efficiencyupgrades.*` was removed in 9.0 (efficiency upgrades no longer exist).",
  },
  {
    id: "x4-9.00-currentbestyield",
    version: "9.00",
    kind: "property",
    match: "currentbestyield",
    changeClass: "mechanical_rename",
    replacement: "bestyieldrating",
    citation: WIKI_90_CITATION,
    message: "`$resourceprobe.currentbestyield` was renamed in 9.0. Use `$resourceprobe.bestyieldrating`.",
  },
  {
    id: "x4-9.00-averagemaxyield",
    version: "9.00",
    kind: "property",
    match: "averagemaxyield",
    changeClass: "semantic_replacement",
    citation: WIKI_90_CITATION,
    message: "`$sector.averagemaxyield` was removed in 9.0. Use `$sector.yieldrating.{$ware}`.",
  },
  {
    id: "x4-9.00-yieldthresholds",
    version: "9.00",
    kind: "property",
    match: "yieldthresholds",
    changeClass: "removed_construct",
    citation: WIKI_90_CITATION,
    message: "`$galaxy.yieldthresholds` was removed in 9.0.",
  },
  // --- 7.50 ---
  {
    id: "x4-7.50-holomap-radar-mode",
    version: "7.50",
    kind: "structure",
    match: "holomap/radar",
    changeClass: "schema_restructure",
    citation: WIKI_75_CITATION,
    message: "In 7.50, `<holomap><radar>` moved its child parameters (`<camera>`, `<sector>`, `<radarrange>`, `<icon>`, etc.) inside `<mode>` subnodes. Wrap radar parameters or `<diff>` selectors under `<mode>`.",
  },
  // --- 7.00 ---
  {
    id: "x4-7.00-purposemacro",
    version: "7.00",
    kind: "property",
    match: "purposemacro",
    changeClass: "removed_construct",
    citation: WIKI_70_CITATION,
    message: "`macro.purposemacro` was removed in 7.0.",
  },
  {
    id: "x4-7.00-purposename",
    version: "7.00",
    kind: "property",
    match: "purposename",
    changeClass: "removed_construct",
    citation: WIKI_70_CITATION,
    message: "`macro.purposename` was removed in 7.0.",
  },
];

export interface MigrationOccurrence {
  line: number;
  column: number;
}

export interface MigrationFinding {
  ruleId: string;
  filePath: string;
  version: string;
  kind: MigrationKind;
  match: string;
  changeClass: MigrationChangeClass;
  citation: string;
  replacement?: string;
  message: string;
  /** How many live occurrences in this file (capped). */
  count: number;
  occurrences: MigrationOccurrence[];
}

export interface MigrationResult {
  findings: MigrationFinding[];
  summary: { files: number; findings: number };
}

const MAX_PER_RULE = 200;

function parseDoc(content: string | null): Document | null {
  if (!content || !content.trim()) return null;
  const normalized = content.replace(/^\uFEFF/, "");
  try {
    const doc = new DOMParser({ onError: () => { /* tolerate recoverable parse noise */ } })
      .parseFromString(normalized, "text/xml");
    // @xmldom drops comment TEXT from element traversal, so commented-out remnants never match.
    return doc && doc.documentElement ? (doc as unknown as Document) : null;
  } catch {
    return null;
  }
}

function positionOf(node: unknown): MigrationOccurrence {
  const located = node as { lineNumber?: number; columnNumber?: number } | null | undefined;
  return {
    line: typeof located?.lineNumber === "number" && located.lineNumber > 0 ? located.lineNumber : 1,
    column: typeof located?.columnNumber === "number" && located.columnNumber > 0 ? located.columnNumber : 1,
  };
}

/** True when `value` contains at least one `.<match>` property token not preceded by `.` or followed by `[A-Za-z0-9_]`. */
export function hasPropertyAccessToken(value: string, match: string): boolean {
  const lowerValue = value.toLowerCase();
  const needle = `.${match.toLowerCase()}`;
  let idx = lowerValue.indexOf(needle);
  while (idx !== -1) {
    const prev = idx > 0 ? lowerValue[idx - 1] : "";
    const afterIdx = idx + needle.length;
    const next = afterIdx < lowerValue.length ? lowerValue[afterIdx] : "";
    const validBoundary = prev !== "." && !/[a-z0-9_]/.test(next);
    if (validBoundary) return true;
    idx = lowerValue.indexOf(needle, idx + 1);
  }
  return false;
}

function isLibraryPath(filePath: string): boolean {
  const p = filePath.replace(/\\/g, "/").toLowerCase();
  return /(^|\/)libraries\/[^/]+\.xml$/.test(p);
}

function collectRadarStructureOccurrences(doc: Document): MigrationOccurrence[] {
  const out: MigrationOccurrence[] = [];
  const radars = doc.getElementsByTagName("radar");
  for (let i = 0; i < radars.length && out.length < MAX_PER_RULE; i++) {
    const radar = radars[i];
    if (radar.parentNode?.nodeName?.toLowerCase() !== "holomap") continue;
    const childTags = Array.from(radar.childNodes)
      .filter(node => node.nodeType === 1)
      .map(node => node.nodeName.toLowerCase());
    if (!childTags.includes("mode") && childTags.some(tag => LEGACY_RADAR_CHILDREN.has(tag))) {
      out.push(positionOf(radar));
    }
  }
  const all = doc.getElementsByTagName("*");
  for (let i = 0; i < all.length && out.length < MAX_PER_RULE; i++) {
    const sel = all[i].getAttribute("sel");
    if (sel && RADAR_DIFF_SELECTOR_RE.test(sel)) {
      out.push(positionOf(all[i]));
    }
  }
  return out;
}

/** Lint one file's content against the ruleset. Returns per-rule findings (deduped by rule). */
function lintOne(filePath: string, content: string, rules: readonly MigrationRule[]): MigrationFinding[] {
  const out: MigrationFinding[] = [];
  const doc = parseDoc(content);
  if (!doc) return out;
  const isLib = isLibraryPath(filePath);

  for (const rule of rules) {
    if (rule.kind === "element") {
      const els = doc.getElementsByTagName(rule.match);
      const n = Math.min(els.length, MAX_PER_RULE);
      if (n > 0) {
        const occurrences: MigrationOccurrence[] = [];
        for (let i = 0; i < n; i++) occurrences.push(positionOf(els[i]));
        out.push({
          ruleId: rule.id,
          filePath,
          version: rule.version,
          kind: "deprecated_element",
          match: rule.match,
          changeClass: rule.changeClass,
          citation: rule.citation,
          ...(rule.replacement ? { replacement: rule.replacement } : {}),
          message: rule.message,
          count: n,
          occurrences,
        });
      }
    } else if (rule.kind === "property") {
      const all = doc.getElementsByTagName("*");
      const occurrences: MigrationOccurrence[] = [];
      for (let i = 0; i < all.length && occurrences.length < MAX_PER_RULE; i++) {
        const attrs = all[i].attributes;
        if (!attrs) continue;
        for (let a = 0; a < attrs.length; a++) {
          const v = attrs[a].value;
          if (v && hasPropertyAccessToken(v, rule.match)) {
            occurrences.push(positionOf(all[i]));
            break;
          }
        }
      }
      if (occurrences.length > 0) {
        out.push({
          ruleId: rule.id,
          filePath,
          version: rule.version,
          kind: "deprecated_property",
          match: rule.match,
          changeClass: rule.changeClass,
          citation: rule.citation,
          ...(rule.replacement ? { replacement: rule.replacement } : {}),
          message: rule.message,
          count: occurrences.length,
          occurrences,
        });
      }
    } else if (rule.kind === "structure" && rule.match === "holomap/radar" && isLib) {
      const occurrences = collectRadarStructureOccurrences(doc);
      if (occurrences.length > 0) {
        out.push({
          ruleId: rule.id,
          filePath,
          version: rule.version,
          kind: "deprecated_structure",
          match: rule.match,
          changeClass: rule.changeClass,
          citation: rule.citation,
          message: rule.message,
          count: occurrences.length,
          occurrences,
        });
      }
    }
  }
  return out;
}

export interface LintMigrationInput {
  files: ReadonlyArray<{ path: string; content: string }>;
  /** Default: all rules. Only MD / AI-script / libraries XML is worth scanning. */
  rules?: readonly MigrationRule[];
}

/** Only these file kinds can contain the deprecated constructs — skip everything else cheaply. */
function isScannable(filePath: string): boolean {
  const p = filePath.replace(/\\/g, "/").toLowerCase();
  return /(^|\/)(md|aiscripts|libraries)\/[^/]+\.xml$/.test(p);
}

export function lintMigration(input: LintMigrationInput): MigrationResult {
  const rules = input.rules || MIGRATION_RULES;
  const findings: MigrationFinding[] = [];
  let scanned = 0;
  for (const f of input.files) {
    if (typeof f.content !== "string" || !isScannable(f.path)) continue;
    scanned++;
    findings.push(...lintOne(f.path, f.content, rules));
  }
  return { findings, summary: { files: scanned, findings: findings.length } };
}

/* ------------------------------------------------------------------ *
 * Oracle — synthetic fixtures using REAL deprecated identifiers,
 * BOM handling, 7.50 holomap/radar structure checks, plus comment guard.
 * ------------------------------------------------------------------ */

export function runMigrationLintSelftest() {
  const checks: { name: string; pass: boolean; detail?: string }[] = [];
  const ok = (name: string, pass: boolean, detail?: string) => checks.push({ name, pass, ...(detail ? { detail } : {}) });

  // 1-4: Real removed/renamed 9.00 constructs LIVE -> flagged with metadata + citations.
  const badMd = `<?xml version="1.0"?><mdscript name="M"><cues><cue name="C"><actions>
    <get_highest_resource_yield result="$y" sector="$s" ware="$w"/>
    <do_if value="$ship.isexceedingmadscore"><debug_text text="'x'"/></do_if>
    <set_value name="$e" exact="$object.efficiencyupgrades.speed"/>
  </actions></cue></cues></mdscript>`;
  const bad = lintMigration({ files: [{ path: "md/mymod.xml", content: badMd }] });
  ok("removed_action_flagged", bad.findings.some(f => f.match === "get_highest_resource_yield" && f.kind === "deprecated_element" && f.changeClass === "semantic_replacement"));
  ok("renamed_property_flagged", bad.findings.some(f => f.match === "isexceedingmadscore" && f.kind === "deprecated_property" && f.changeClass === "mechanical_rename" && f.replacement === "madscore.isexceedingmax"));
  ok("removed_property_flagged", bad.findings.some(f => f.match === "efficiencyupgrades" && f.changeClass === "removed_construct"));
  ok("all_tagged_9_00", bad.findings.length === 3 && bad.findings.every(f => f.version === "9.00" && f.citation.length > 0 && f.occurrences.length > 0));

  // 5: UTF-8 BOM-prefixed XML must still parse and flag live breaks instead of silently skipping.
  const bomMd = `\uFEFF<?xml version="1.0"?><mdscript name="M"><cues><cue name="C"><actions><do_if value="$ship.isexceedingmadscore"/></actions></cue></cues></mdscript>`;
  const bomRes = lintMigration({ files: [{ path: "md/bom.xml", content: bomMd }] });
  ok("utf8_bom_xml_parsed_and_flagged", bomRes.findings.some(f => f.match === "isexceedingmadscore"));

  // 6: COMMENT SAFETY (the cry-wolf guard): commented-out constructs -> ZERO findings.
  const commentedMd = `<?xml version="1.0"?><mdscript name="M"><cues><cue name="C"><actions>
    <!--get_highest_resource_yield result="$y" sector="$s" ware="$w"/-->
    <!-- <do_if value="$ship.isexceedingmadscore"/> -->
    <debug_text text="'nothing deprecated here'"/>
  </actions></cue></cues></mdscript>`;
  const commented = lintMigration({ files: [{ path: "md/mymod.xml", content: commentedMd }] });
  ok("comments_never_flagged", commented.findings.length === 0, JSON.stringify(commented.findings.map(f => f.match)));

  // 7: Token boundary guard: bare word or extended identifier suffix must not match.
  const looksSimilar = `<?xml version="1.0"?><mdscript name="M"><cues><cue name="C"><actions>
    <set_value name="$my_purposename_note" exact="1"/>
    <do_if value="$ship.isexceedingmadscore_custom"/>
    <debug_text text="'purposename as a bare word, not a .property'"/>
  </actions></cue></cues></mdscript>`;
  const similar = lintMigration({ files: [{ path: "md/mymod.xml", content: looksSimilar }] });
  ok("bare_token_and_suffix_not_flagged", similar.findings.length === 0, JSON.stringify(similar.findings));

  // 8-9: Scannable filter and clean modern script.
  const skip = lintMigration({ files: [{ path: "content.xml", content: `<content><get_highest_resource_yield/></content>` }] });
  ok("non_scannable_skipped", skip.summary.files === 0 && skip.findings.length === 0);
  const clean = lintMigration({ files: [{ path: "aiscripts/ok.xml", content: `<?xml version="1.0"?><aiscript name="A"><attention min="unknown"><actions><debug_text text="'fine'"/></actions></attention></aiscript>` }] });
  ok("clean_mod_zero", clean.findings.length === 0);

  // 10-12: 9.00 missiletags + 7.50 <holomap><radar> structure rules + modern <mode> clean control.
  const lib = lintMigration({ files: [{ path: "libraries/weapons.xml", content: `<?xml version="1.0"?><macros><macro><missiletags tags="x"/></macro></macros>` }] });
  ok("missiletags_element_flagged", lib.findings.some(f => f.match === "missiletags"));

  const legacyRadar = lintMigration({
    files: [
      { path: "libraries/parameters.xml", content: `<?xml version="1.0"?><parameters><holomap><radar><camera fov="20"/></radar></holomap></parameters>` },
      { path: "extensions/mod/libraries/parameters.xml", content: `<?xml version="1.0"?><diff><replace sel="/parameters/holomap/radar/camera/@fov">30</replace></diff>` },
    ],
  });
  ok(
    "holomap_radar_750_flagged",
    legacyRadar.findings.length === 2 && legacyRadar.findings.every(f => f.kind === "deprecated_structure" && f.version === "7.50" && f.changeClass === "schema_restructure"),
    JSON.stringify(legacyRadar.findings),
  );

  const modernRadar = lintMigration({
    files: [
      { path: "libraries/parameters.xml", content: `<?xml version="1.0"?><parameters><holomap><component><radar color="x"/></component><radar><mode><camera fov="20"/></mode></radar></holomap></parameters>` },
    ],
  });
  ok("holomap_radar_mode_clean", modernRadar.findings.length === 0, JSON.stringify(modernRadar.findings));

  // 13-14: Unique IDs & citations + robustness.
  const ids = MIGRATION_RULES.map(r => r.id);
  ok("rules_unique_ids_and_citations", new Set(ids).size === ids.length && MIGRATION_RULES.every(r => Boolean(r.id && r.citation)));
  ok("empty_and_malformed_safe", lintMigration({ files: [] }).findings.length === 0 && lintMigration({ files: [{ path: "md/x.xml", content: "<mdscript><cue" }] }).summary.files === 1);

  const passed = checks.filter(c => c.pass).length;
  return { allPassed: passed === checks.length, passed, total: checks.length, checks };
}
