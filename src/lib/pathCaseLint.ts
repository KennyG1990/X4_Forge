/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Project-wide cross-platform case-sensitive path, filename, reference, and
 * catalog casing checks (#168). Pure: zero filesystem or network calls.
 *
 * Loose lowercase-directory filenames such as `t/0001-L044.xml` remain valid
 * when unpacked (#94); case mismatches are flagged when:
 *  - a root manifest (`Content.xml`, `UI.xml`) or standard X4 directory (`MD/`)
 *    contains uppercase letters (`manifest_case`),
 *  - an XML file reference (`ui.xml`, `index/macros.xml`, `index/components.xml`,
 *    `libraries/icons.xml`) resolves to a project file ONLY after case folding
 *    (`reference_mismatch`), or
 *  - packed catalog entries contain uppercase characters (`catalog_mixed_case`).
 */

import { DOMParser } from '@xmldom/xmldom';

export type PathCaseLintKind = 'manifest_case' | 'reference_mismatch' | 'catalog_mixed_case';

export interface PathCaseLintFinding {
  kind: PathCaseLintKind;
  filePath: string;
  sourceRef: string;
  line?: number;
  message: string;
}

export interface PathCaseLintResult {
  findings: PathCaseLintFinding[];
  summary: { checkedFiles: number; checkedRefs: number; findings: number };
}

export interface LintPathCaseInput {
  files: ReadonlyArray<{ path: string; content?: string }>;
  modId?: string;
  catalogPaths?: readonly string[];
}

const STANDARD_TOP_DIRS = new Set([
  'md', 'aiscripts', 'libraries', 't', 'ui', 'assets', 'index', 'maps', 'sfx', 'shadergl', 'voice', 'extensions', 'subst_lua',
]);
const ROOT_MANIFESTS = new Set(['content.xml', 'ui.xml']);

function normSlashes(p: string): string {
  return String(p || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '')
    .replace(/\/+/g, '/');
}

function parseXmlDoc(content: string | undefined): Document | null {
  if (!content || !content.trim()) return null;
  try {
    const cleaned = content.charCodeAt(0) === 0xFEFF ? content.slice(1) : content;
    const doc = new DOMParser({ onError: () => { /* tolerate lenient XML */ } }).parseFromString(cleaned, 'text/xml');
    return doc && doc.documentElement ? (doc as unknown as Document) : null;
  } catch {
    return null;
  }
}

function elementLine(node: Element): number | undefined {
  const ln = (node as unknown as { lineNumber?: number }).lineNumber;
  return typeof ln === 'number' && ln > 0 ? ln : undefined;
}

interface TargetMatch {
  matched: boolean;
  exactTarget?: string;
  mismatchTarget?: string;
  prefixMismatch?: boolean;
}

function matchProjectPath(
  rawRef: string,
  candidatesFromRel: (rel: string) => string[],
  exactPaths: Set<string>,
  foldedPaths: Map<string, string[]>,
  modId: string,
): TargetMatch {
  const normalized = normSlashes(rawRef);
  if (!normalized || /[$^{}]/.test(normalized) || /^[a-zA-Z]+:\/\//.test(normalized)) {
    return { matched: false };
  }
  const lower = normalized.toLowerCase();
  let rel = normalized;
  let prefixMismatch = false;

  if (lower.startsWith('extensions/')) {
    const restAfterExt = normalized.slice('extensions/'.length);
    const slashIdx = restAfterExt.indexOf('/');
    if (slashIdx <= 0) return { matched: false };
    const extSeg = restAfterExt.slice(0, slashIdx);
    rel = normSlashes(restAfterExt.slice(slashIdx + 1));
    if (!rel) return { matched: false };
    // Only validate self-references inside this extension; external mods are skipped cleanly.
    if (!modId || extSeg.toLowerCase() !== modId.toLowerCase()) {
      return { matched: false };
    }
    prefixMismatch = normalized.slice(0, 'extensions/'.length) !== 'extensions/' || extSeg !== modId;
  }

  const candidates = candidatesFromRel(rel);
  for (const cand of candidates) {
    if (exactPaths.has(cand)) {
      return { matched: true, exactTarget: cand, prefixMismatch };
    }
  }
  for (const cand of candidates) {
    const hits = foldedPaths.get(cand.toLowerCase());
    if (hits && hits.length > 0) {
      return { matched: true, mismatchTarget: hits[0], prefixMismatch };
    }
  }
  return { matched: false };
}

export function lintPathCase(input: LintPathCaseInput): PathCaseLintResult {
  const files = input?.files || [];
  const modId = String(input?.modId || '').trim();
  const findings: PathCaseLintFinding[] = [];
  const seen = new Set<string>();
  const push = (f: PathCaseLintFinding) => {
    const key = `${f.kind}|${f.filePath}|${f.line ?? ''}|${f.sourceRef}|${f.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(f);
  };

  const exactPaths = new Set<string>();
  const foldedPaths = new Map<string, string[]>();
  const normalizedFiles: Array<{ path: string; lower: string; content?: string }> = [];

  for (const file of files) {
    const p = normSlashes(file.path);
    if (!p) continue;
    const lower = p.toLowerCase();
    normalizedFiles.push({ path: p, lower, content: file.content });
    exactPaths.add(p);
    const list = foldedPaths.get(lower);
    if (list) {
      if (!list.includes(p)) list.push(p);
    } else {
      foldedPaths.set(lower, [p]);
    }

    if (ROOT_MANIFESTS.has(lower) && p !== lower) {
      push({
        kind: 'manifest_case',
        filePath: p,
        sourceRef: p,
        message: `Manifest filename "${p}" has uppercase characters; case-sensitive Linux/SteamOS X4 expects "${lower}".`,
      });
    } else if (p.includes('/')) {
      const topDir = p.split('/', 1)[0];
      const topLower = topDir.toLowerCase();
      if (STANDARD_TOP_DIRS.has(topLower) && topDir !== topLower) {
        push({
          kind: 'manifest_case',
          filePath: p,
          sourceRef: topDir,
          message: `Standard directory segment "${topDir}" in "${p}" contains uppercase characters; X4 on case-sensitive filesystems expects "${topLower}/".`,
        });
      }
    }
  }

  let checkedRefs = 0;

  for (const file of normalizedFiles) {
    if (typeof file.content !== 'string' || !file.content.trim()) continue;
    if (file.lower === 'ui.xml') {
      const doc = parseXmlDoc(file.content);
      if (!doc) continue;
      const elems = doc.getElementsByTagName('file');
      for (let i = 0; i < elems.length; i++) {
        const el = elems[i];
        const raw = el.getAttribute('name');
        if (!raw) continue;
        checkedRefs++;
        const match = matchProjectPath(raw, rel => [rel], exactPaths, foldedPaths, modId);
        if (match.matched && match.mismatchTarget) {
          push({
            kind: 'reference_mismatch',
            filePath: file.path,
            sourceRef: raw,
            line: elementLine(el),
            message: `ui.xml references "${raw}", which only exists in the project as "${match.mismatchTarget}". On case-sensitive Linux/SteamOS filesystems, this file will fail to load.`,
          });
        }
      }
      continue;
    }

    if (file.lower === 'index/macros.xml' || file.lower === 'index/components.xml') {
      const doc = parseXmlDoc(file.content);
      if (!doc) continue;
      const entries = doc.getElementsByTagName('entry');
      for (let i = 0; i < entries.length; i++) {
        const el = entries[i];
        const raw = el.getAttribute('value');
        if (!raw) continue;
        checkedRefs++;
        const match = matchProjectPath(
          raw,
          rel => (/\.xml$/i.test(rel) ? [rel] : [rel, `${rel}.xml`]),
          exactPaths,
          foldedPaths,
          modId,
        );
        if (match.matched) {
          const actual = match.mismatchTarget ?? match.exactTarget;
          if (actual && actual !== actual.toLowerCase()) {
            push({
              kind: 'reference_mismatch',
              filePath: file.path,
              sourceRef: raw,
              line: elementLine(el),
              message: `${file.path} references "${raw}", targeting "${actual}". X4's index loader resolves paths in lowercase ("${actual.toLowerCase()}"), so uppercase characters in the target filename fail on case-sensitive Linux/SteamOS filesystems.`,
            });
          }
        }
      }
      continue;
    }

    if (file.lower === 'libraries/icons.xml') {
      const doc = parseXmlDoc(file.content);
      if (!doc) continue;
      const icons = doc.getElementsByTagName('icon');
      for (let i = 0; i < icons.length; i++) {
        const el = icons[i];
        const raw = el.getAttribute('texture');
        if (!raw) continue;
        checkedRefs++;
        const match = matchProjectPath(
          raw,
          rel => [rel, `${rel}.dds`, `${rel}.tga`, `${rel}.gz`, `${rel}.dds.gz`],
          exactPaths,
          foldedPaths,
          modId,
        );
        if (match.matched && (match.mismatchTarget || match.prefixMismatch)) {
          const actual = match.mismatchTarget ?? match.exactTarget;
          push({
            kind: 'reference_mismatch',
            filePath: file.path,
            sourceRef: raw,
            line: elementLine(el),
            message: `libraries/icons.xml references texture "${raw}", which does not match exact casing for "${actual}". On case-sensitive filesystems, this texture lookup will fail.`,
          });
        }
      }
    }
  }

  for (const rawCatalog of input?.catalogPaths || []) {
    const norm = normSlashes(rawCatalog);
    if (!norm) continue;
    const lower = norm.toLowerCase();
    if (norm !== lower) {
      push({
        kind: 'catalog_mixed_case',
        filePath: norm,
        sourceRef: lower,
        message: `Catalog entry "${norm}" contains uppercase characters; X4 on Linux/SteamOS looks up catalog paths in lowercase ("${lower}").`,
      });
    }
  }

  return {
    findings,
    summary: { checkedFiles: normalizedFiles.length, checkedRefs, findings: findings.length },
  };
}

export interface PathCaseLintSelftestCheck {
  name: string;
  pass: boolean;
  detail?: string;
}

export function runPathCaseLintSelftest(): { pass: boolean; checks: PathCaseLintSelftestCheck[] } {
  const checks: PathCaseLintSelftestCheck[] = [];
  const ok = (name: string, pass: boolean, detail?: string) => checks.push({ name, pass, detail });

  // 1. Positive: root manifest, top-level dir, ui.xml ref, index/macros self ref, icons ref, and catalogPaths
  const bad = lintPathCase({
    modId: 'my_mod',
    files: [
      { path: 'Content.xml', content: '<content id="my_mod"/>' },
      { path: 'MD/setup.xml', content: '<mdscript name="Setup"/>' },
      { path: 'ui.xml', content: '<addon name="m"><environment type="menus">\n<file name="ui/Main.lua"/>\n</environment></addon>' },
      { path: 'ui/main.lua', content: 'local x = 1' },
      { path: 'index/macros.xml', content: '<index>\n<entry name="ship_a" value="extensions/my_mod/assets/ship_a"/>\n<entry name="vanilla_map" value="maps\\XU_ep2_universe\\galaxy"/>\n<entry name="ext_ref" value="extensions/other_mod/assets/Other"/>\n<entry name="missing" value="assets/does_not_exist"/>\n</index>' },
      { path: 'assets/Ship_A.xml', content: '<macros/>' },
      { path: 'maps/xu_ep2_universe/galaxy.xml', content: '<macros/>' },
      { path: 'assets/Other.xml', content: '<macros/>' },
      { path: 'libraries/icons.xml', content: '<icons>\n<icon name="ico" texture="assets/fx/Icon_A"/>\n</icons>' },
      { path: 'assets/fx/icon_a.dds', content: '' },
    ],
    catalogPaths: ['t/0001-L044.xml', 'md/setup.xml'],
  });
  ok('flags_uppercase_root_manifest',
    bad.findings.some(f => f.kind === 'manifest_case' && f.filePath === 'Content.xml'));
  ok('flags_uppercase_standard_dir_segment',
    bad.findings.some(f => f.kind === 'manifest_case' && f.filePath === 'MD/setup.xml' && f.sourceRef === 'MD'));
  ok('flags_ui_xml_file_case_mismatch_with_exact_line',
    bad.findings.some(f => f.kind === 'reference_mismatch' && f.filePath === 'ui.xml' && f.line === 2 && f.sourceRef === 'ui/Main.lua'));
  ok('flags_macro_index_targeting_uppercase_project_file',
    bad.findings.some(f => f.kind === 'reference_mismatch' && f.filePath === 'index/macros.xml' && f.line === 2 && f.sourceRef === 'extensions/my_mod/assets/ship_a'));
  ok('allows_vanilla_mixed_case_macro_index_ref_targeting_lowercase_file',
    !bad.findings.some(f => f.sourceRef === 'maps\\XU_ep2_universe\\galaxy'));
  ok('skips_external_extension_macro_references',
    !bad.findings.some(f => f.sourceRef === 'extensions/other_mod/assets/Other'));
  ok('does_not_flag_missing_non_case_target',
    !bad.findings.some(f => f.sourceRef === 'assets/does_not_exist'));
  ok('flags_icons_xml_texture_case_mismatch',
    bad.findings.some(f => f.kind === 'reference_mismatch' && f.filePath === 'libraries/icons.xml' && f.line === 2 && f.sourceRef === 'assets/fx/Icon_A'));
  ok('flags_mixed_case_catalog_entry_only',
    bad.findings.filter(f => f.kind === 'catalog_mixed_case').length === 1
    && bad.findings.some(f => f.kind === 'catalog_mixed_case' && f.filePath === 't/0001-L044.xml'));

  // 2. Clean lowercase project + loose t/0001-L044.xml (#94 compatibility) -> 0 findings
  const clean = lintPathCase({
    modId: 'clean_mod',
    files: [
      { path: 'content.xml', content: '<content id="clean_mod"/>' },
      { path: 't/0001-L044.xml', content: '<language id="44"/>' },
      { path: 'ui.xml', content: '<addon name="c"><environment type="menus"><file name="ui/main.lua"/></environment></addon>' },
      { path: 'ui/main.lua', content: 'local ok = true' },
      { path: 'index/macros.xml', content: '<index><entry name="ship_b" value="extensions/clean_mod/assets/ship_b"/></index>' },
      { path: 'assets/ship_b.xml', content: '<macros/>' },
      { path: 'libraries/icons.xml', content: '<icons><icon name="ico" texture="assets/fx/icon_b"/></icons>' },
      { path: 'assets/fx/icon_b.dds.gz', content: '' },
    ],
  });
  ok('clean_lowercase_refs_and_loose_upper_L_translation_zero_findings', clean.findings.length === 0, JSON.stringify(clean.findings));

  return { pass: checks.every(c => c.pass), checks };
}
