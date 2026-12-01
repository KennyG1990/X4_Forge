/**
 * tFileLint.ts — B62b (2026-07-17): t-file (localization) reference integrity.
 *
 * X4 text lives in t/*.xml under `<page id><t id>…</t></page>` and is referenced elsewhere (MD, wares,
 * jobs, content.xml, factions…) as `{pageId,textId}`, and in Lua as ReadText(pageId,textId). Nothing at author-time checks a reference resolves
 * to a real entry — a typo silently shows blank/garbage in-game (research round 3, F2). The existing
 * `lintTFileStructure` only checks a t-file's own shape (root, page/t ids); it does NOT resolve refs.
 *
 * SCOPE (deliberately cry-wolf-safe, no vanilla index): only flag `{page,id}` references where the mod
 * OWNS the page (defines it in one of its own t-files) but the entry id is missing. References to pages
 * the mod does NOT define resolve to vanilla or another mod — none of our business, never flagged. This
 * catches the modder's OWN typos (the common, high-value case) with zero false positives on legit
 * vanilla-text reuse. DOM-parsed t-files, comment-stripped XML and scope-parsed literal Lua calls.
 *
 * Pure — the caller supplies the mod's files. Advisory WARNING.
 */

import { DOMParser, type Document as XmlDocument, type Element as XmlElement } from "@xmldom/xmldom";
import { parseX4Lua as parseLua } from "./x4LuaParser";
import { createSourcePositionLocator, createXmlNodePositionLocator } from "./xmlSourceSpans";
import { maskXmlOpaqueMarkup, scanXmlTagTokens } from "../../shared/xmlMarkup";
import { normalizeX4UiSourcePath } from "./x4UiSourceBundle";

export interface ModTextIndex {
  /** page ids this mod defines across all its t-files */
  ownedPages: Set<string>;
  /** pageId -> set of entry (t) ids defined for it, merged across the mod's language files */
  entries: Map<string, Set<string>>;
}

export interface TextRefFinding {
  filePath: string;
  page: string;
  id: string;
  kind: "dangling_text_ref";
  message: string;
  line?: number;
  column?: number;
}

export interface TFileLintResult {
  findings: TextRefFinding[];
  summary: { refsChecked: number; ownedPages: number; findings: number };
}

function parse(content: string | null): XmlDocument | null {
  if (!content || !content.trim()) return null;
  try {
    const normalized = content.replace(/^\uFEFF/, "").replace(/[\u0085\u2028\u2029]/g, " ");
    const doc = new DOMParser({
      normalizeLineEndings: s => s.replace(/\r\n?/g, "\n"),
      onError: () => { /* tolerate */ },
    }).parseFromString(normalized, "text/xml");
    return doc && doc.documentElement ? doc : null;
  } catch { return null; }
}

function isTFile(path: string): boolean {
  return /(^|\/)t\/[^/]+\.xml$/i.test(path.replace(/\\/g, "/"));
}

/** XML files that can contain {page,id}, <text page line>, or readtext.{page}.{id} references, excluding t-files. */
function referencesText(path: string): boolean {
  const p = path.replace(/\\/g, "/").toLowerCase();
  if (isTFile(path)) return false;
  return /(^|\/)(md|aiscripts|libraries|assets|maps)\/.+\.xml$/.test(p)
    || p === "content.xml" || p.endsWith("/content.xml");
}

function directElementChildren(parent: XmlElement, tagName?: string): XmlElement[] {
  const out: XmlElement[] = [];
  for (let child = parent.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 1 && (!tagName || (child as XmlElement).tagName === tagName)) out.push(child as XmlElement);
  }
  return out;
}

/** Build the mod's owned-text index from its t-files (any/all languages merged), optionally merging inherited dependency entries for owned pages. */
export function buildModTextIndex(
  tFiles: Array<{ path: string; content: string }>,
  dependencyTFiles?: Array<{ path: string; content: string }>,
): ModTextIndex {
  const ownedPages = new Set<string>();
  const entries = new Map<string, Set<string>>();
  for (const f of tFiles) {
    if (!isTFile(f.path) || typeof f.content !== "string") continue;
    const doc = parse(f.content);
    if (!doc) continue;
    const pages = doc.getElementsByTagName("page");
    for (let i = 0; i < pages.length; i++) {
      const pid = pages[i].getAttribute("id");
      if (!pid) continue;
      ownedPages.add(pid);
      let set = entries.get(pid);
      if (!set) { set = new Set(); entries.set(pid, set); }
      const ts = pages[i].getElementsByTagName("t");
      for (let j = 0; j < ts.length; j++) {
        const tid = ts[j].getAttribute("id");
        if (tid) set.add(tid);
      }
    }
  }
  if (dependencyTFiles && ownedPages.size > 0) {
    for (const f of dependencyTFiles) {
      if (!isTFile(f.path) || typeof f.content !== "string") continue;
      const doc = parse(f.content);
      if (!doc) continue;
      const pages = doc.getElementsByTagName("page");
      for (let i = 0; i < pages.length; i++) {
        const pid = pages[i].getAttribute("id");
        if (!pid || !ownedPages.has(pid)) continue;
        let set = entries.get(pid);
        if (!set) { set = new Set(); entries.set(pid, set); }
        const ts = pages[i].getElementsByTagName("t");
        for (let j = 0; j < ts.length; j++) {
          const tid = ts[j].getAttribute("id");
          if (tid) set.add(tid);
        }
      }
    }
  }
  return { ownedPages, entries };
}

const TEXT_REF_RE = /\{\s*(\d+)\s*,\s*(\d+)\s*\}/g;
const READTEXT_EXPR_RE = /\breadtext\.\{\s*(\d+)\s*\}\.\{\s*(\d+)\s*\}/gi;
const TEXT_TAG_RE = /<(?:text|speak|add_npc_line|set_object_name|set_object_description|set_world_name|set_world_population|set_world_settlements)\b([^>]*?)\/?>/gi;
const MAX_REFS = 20000;

/**
 * Blank out comments, CDATA blocks, and X4's `comment="…"` / `comment='…'` developer-note attributes
 * with same-length spaces while preserving newlines so original UTF-16 source coordinates remain exact.
 */
function stripComments(xml: string): string {
  const masked = maskXmlOpaqueMarkup(String(xml || ""));
  return masked.replace(/\bcomment\s*=\s*(?:"[^"]*"|'[^']*')/gi, m => m.replace(/[^\n]/g, " "));
}

export interface LintTextRefsInput {
  files: Array<{ path: string; content: string }>;
  index: ModTextIndex;
  registeredLuaPaths?: ReadonlySet<string>;
}

interface LuaTextNode {
  type: string;
  name?: string;
  isLocal?: boolean;
  value?: unknown;
  range?: [number, number];
  base?: LuaTextNode;
  identifier?: LuaTextNode;
  index?: LuaTextNode;
  arguments?: LuaTextNode[];
  variables?: LuaTextNode[];
  init?: LuaTextNode[];
  body?: LuaTextNode[];
}

interface EditorTextArgument {
  name: string;
  start: number;
  end: number;
}

type LuaTextReference = {
  page: string;
  id: string;
  offset: number;
  start: number;
  end: number;
  localArguments?: EditorTextArgument[];
};

function numericLuaTextArgument(node?: LuaTextNode): number | undefined {
  return node?.type === "NumericLiteral" && typeof node.value === "number"
    && Number.isSafeInteger(node.value) && node.value >= 0 ? node.value : undefined;
}

function readLocalLuaTextArgument(node: LuaTextNode, statements: LuaTextNode[], containing: LuaTextNode,
  writes: ReadonlySet<string>): { value: number; source?: EditorTextArgument } | undefined {
  const number = numericLuaTextArgument(node);
  if (number !== undefined) return { value: number };
  const { name } = node;
  if (node.type !== "Identifier" || node.isLocal !== true || !name || writes.has(name)) return undefined;
  const stop = statements.indexOf(containing);
  for (let i = stop - 1; i >= 0; i--) {
    const declaration = statements[i];
    if (declaration.type !== "LocalStatement") continue;
    const index = declaration.variables?.findIndex(variable => variable.name === name) ?? -1;
    if (index < 0) continue;
    const variable = declaration.variables![index];
    const value = numericLuaTextArgument(declaration.init?.[index]);
    if (declaration.init?.length !== declaration.variables?.length || value === undefined || !variable.range) return undefined;
    return { value, source: { name, start: variable.range[0], end: variable.range[1] } };
  }
  return undefined;
}

function localLuaTextReference(call: LuaTextNode, scopes: LuaTextNode[][], writes: ReadonlySet<string>): LuaTextReference | undefined {
  const [page, id] = call.arguments ?? [];
  if (!page || !id?.range || !call.range || !call.base?.range) return undefined;
  const start = call.base.range[1];
  const end = call.range[1];
  let owner: { body: LuaTextNode[]; statement: LuaTextNode; width: number } | undefined;
  for (const body of scopes) for (const statement of body) {
    const range = statement.range;
    if (!range || range[0] > start || range[1] < end) continue;
    const width = range[1] - range[0];
    if (!owner || width < owner.width) owner = { body, statement, width };
  }
  if (!owner) return undefined;
  const pageValue = readLocalLuaTextArgument(page, owner.body, owner.statement, writes);
  const idValue = readLocalLuaTextArgument(id, owner.body, owner.statement, writes);
  if (!pageValue || !idValue) return undefined;
  const localArguments = [pageValue.source, idValue.source].filter((item): item is EditorTextArgument => item !== undefined);
  return { page: String(pageValue.value), id: String(idValue.value), offset: id.range[0], start, end,
    ...(localArguments.length ? { localArguments } : {}) };
}

function luaTextReferences(content: string, limit: number, hoverOffset?: number): LuaTextReference[] {
  if (!content.includes("ReadText") || limit <= 0) return [];
  const references: LuaTextReference[] = [];
  const hoverScopes: LuaTextNode[][] = [];
  const hoverWrites = new Set<string>();
  let hoverCall: LuaTextNode | undefined;
  const observeLocalWrite = (node?: LuaTextNode) => {
    if (hoverOffset !== undefined && node?.type === "Identifier" && node.name) hoverWrites.add(node.name);
  };
  let rebound = false;
  const globalName = (node?: LuaTextNode) => node?.type === "Identifier" && node.isLocal === false ? node.name : undefined;
  const environment = (node?: LuaTextNode) => ["_G", "_ENV"].includes(globalName(node) ?? "");
  const writeKey = (node?: LuaTextNode): unknown => {
    if (node?.type === "StringLiteral" || node?.type === "NumericLiteral") return node.value;
    return "_ENV"; // A computed environment key may replace the engine binding.
  };
  const writeName = (node?: LuaTextNode): unknown => {
    if (node?.type === "MemberExpression" && environment(node.base)) return node.identifier?.name;
    if (node?.type === "IndexExpression" && environment(node.base)) return writeKey(node.index);
    return globalName(node);
  };
  const markWrite = (name: unknown) => {
    if (name === "ReadText" || name === "_ENV" || name === "_G") rebound = true;
  };
  try {
    // Keep original UTF-16 offsets while accepting non-ASCII prose in Lua strings.
    parseLua(content.replace(/^\uFEFF/, " ").replace(/[\u0100-\uffff]/g, "?"), {
      comments: false, ranges: true, scope: true, encodingMode: "pseudo-latin1",
      onLocalDeclaration(name: string) {
        if (name === "_ENV") rebound = true;
      },
      onCreateNode(node: LuaTextNode) {
        if (hoverOffset !== undefined && Array.isArray(node.body)) hoverScopes.push(node.body);
        if (node.type === "AssignmentStatement" || node.type === "LocalStatement") {
          if (node.init?.some(environment)) rebound = true;
          if (node.type === "AssignmentStatement") {
            for (const variable of node.variables ?? []) {
              markWrite(writeName(variable));
              observeLocalWrite(variable);
            }
          }
        } else if (node.type === "FunctionDeclaration") {
          markWrite(writeName(node.identifier));
          observeLocalWrite(node.identifier);
        } else if (node.type === "CallExpression") {
          const callee = globalName(node.base);
          if (callee === "rawset" && environment(node.arguments?.[0])) markWrite(writeKey(node.arguments?.[1]));
          if (callee !== "ReadText" || references.length >= limit) return;
          if (hoverOffset !== undefined) {
            const rangeStart = node.base?.range?.[1];
            if (node.range && rangeStart !== undefined && rangeStart <= hoverOffset && hoverOffset < node.range[1]
              && rangeStart > (hoverCall?.base?.range?.[1] ?? -1)) hoverCall = node;
            return;
          }
          const [page, id] = node.arguments ?? [];
          if (page?.type !== "NumericLiteral" || id?.type !== "NumericLiteral" || !id.range
            || typeof page.value !== "number" || typeof id.value !== "number"
            || !Number.isSafeInteger(page.value) || !Number.isSafeInteger(id.value)
            || page.value < 0 || id.value < 0) return;
          references.push({ page: String(page.value), id: String(id.value), offset: id.range[0],
            start: node.base?.range?.[1] ?? id.range[0], end: node.range?.[1] ?? id.range[1] });
        }
      },
    });
  } catch { return []; }
  if (rebound) return [];
  if (hoverOffset === undefined) return references;
  const hover = hoverCall && localLuaTextReference(hoverCall, hoverScopes, hoverWrites);
  return hover ? [hover] : [];
}


interface EditorTextReference {
  page: number;
  id: number;
  start: number;
  end: number;
  localArguments?: EditorTextArgument[];
}

function editorReference(pageText: string, idText: string, start: number, end: number): EditorTextReference | null {
  const page = Number(pageText);
  const id = Number(idText);
  return Number.isSafeInteger(page) && Number.isSafeInteger(id) && page >= 0 && id >= 0
    ? { page, id, start, end } : null;
}

function xmlBraceReference(content: string, offset: number, start: number, end: number): EditorTextReference | null {
  const braces = new RegExp(TEXT_REF_RE.source, "g");
  const value = content.slice(start, end);
  for (let match = braces.exec(value); match; match = braces.exec(value)) {
    const from = start + match.index;
    if (from > offset) return null;
    const to = from + match[0].length;
    if (offset < to) return editorReference(match[1], match[2], from, to);
  }
  return null;
}

function xmlEditorReference(content: string, offset: number): EditorTextReference | null {
  const active = maskXmlOpaqueMarkup(content);
  if (/<!DOCTYPE\b/i.test(active)) return null;
  let afterPreviousTag = 0;
  for (const { start, end, token, complete } of scanXmlTagTokens(active)) {
    if (offset < start) return xmlBraceReference(active, offset, afterPreviousTag, start);
    if (offset < end) return complete ? xmlTagEditorReference(token, active, start, offset) : null;
    afterPreviousTag = end;
  }
  return xmlBraceReference(active, offset, afterPreviousTag, active.length);
}

function xmlTagEditorReference(tag: string, content: string, start: number, offset: number): EditorTextReference | null {
  const tagName = /^<([A-Za-z_][\w.:-]*)/.exec(tag);
  if (!tagName) return null;
  const attributes = new Map<string, { nameStart: number; start: number; end: number; value: string }>();
  const attr = /\s+([A-Za-z_][\w.:-]*)\s*=\s*(["'])([\s\S]*?)\2/y;
  let cursor = tagName[0].length;
  attr.lastIndex = cursor;
  for (let match = attr.exec(tag); match; match = attr.exec(tag)) {
    const [, name, , value] = match;
    if (attributes.has(name)) return null;
    const valueEnd = start + attr.lastIndex - 1;
    const nameStart = start + match.index + match[0].search(/\S/);
    attributes.set(name, { nameStart, start: valueEnd - value.length, end: valueEnd, value });
    cursor = attr.lastIndex;
  }
  if (!/^\s*\/?>$/.test(tag.slice(cursor))) return null;
  for (const [name, value] of attributes) {
    if (offset < value.start || offset >= value.end) continue;
    if (name.toLowerCase() === "comment") return null;
    const braces = xmlBraceReference(content, offset, value.start, value.end);
    if (braces) return braces;
    if (tagName[1] !== "text" || (name !== "page" && name !== "line")) return null;
    const page = attributes.get("page");
    const line = attributes.get("line");
    if (!page || !line || !/^\s*\d+\s*$/.test(page.value) || !/^\s*\d+\s*$/.test(line.value)) return null;
    return editorReference(page.value, line.value, Math.min(page.nameStart, line.nameStart), Math.max(page.end, line.end) + 1);
  }
  return null;
}

/** Find a direct X4 text reference under the cursor without resolving an input authority. */
export function literalEditorTextReference(content: string, sourceType: "xml" | "lua", offset: number): EditorTextReference | null {
  if (!Number.isInteger(offset) || offset < 0 || offset >= content.length) return null;
  if (sourceType === "xml") return xmlEditorReference(content, offset);
  const [match] = luaTextReferences(content, 1, offset);
  return match ? { page: Number(match.page), id: Number(match.id), start: match.start, end: match.end,
    ...(match.localArguments ? { localArguments: match.localArguments } : {}) } : null;
}

export function lintTextReferences(input: LintTextRefsInput): TFileLintResult {
  const { files, index } = input;
  const findings: TextRefFinding[] = [];
  let refsChecked = 0;
  // De-dupe identical (file,page,id) so a repeated bad ref reports once per file.
  const seen = new Set<string>();
  const addReference = (filePath: string, page: string, id: string, position?: { line: number; column: number }) => {
    refsChecked++;
    if (!index.ownedPages.has(page) || index.entries.get(page)?.has(id)) return;
    const key = `${filePath}|${page}|${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({
      filePath, page, id, kind: "dangling_text_ref", ...position,
      message: `Text reference {${page},${id}} targets page ${page}, which this mod defines, but entry ${id} is not defined there — likely a typo or a missing <t id="${id}"> entry.`,
    });
  };
  for (const f of files) {
    if (typeof f.content !== "string") continue;
    if (/\.lua$/i.test(f.path)) {
      const key = normalizeX4UiSourcePath(f.path).key;
      if (!key || (key.toLowerCase().startsWith("tools/") && !input.registeredLuaPaths?.has(key))) continue;
      if (!index.ownedPages.size) continue;
      const locate = createSourcePositionLocator(f.content);
      for (const reference of luaTextReferences(f.content, MAX_REFS - refsChecked)) {
        addReference(f.path, reference.page, reference.id, locate(reference.offset));
      }
      continue;
    }
    if (!referencesText(f.path)) continue;
    const text = stripComments(f.content);
    const locate = createSourcePositionLocator(f.content);
    let m: RegExpExecArray | null;
    TEXT_REF_RE.lastIndex = 0;
    while ((m = TEXT_REF_RE.exec(text)) !== null && refsChecked < MAX_REFS) {
      addReference(f.path, m[1], m[2], locate(m.index));
    }
    READTEXT_EXPR_RE.lastIndex = 0;
    while ((m = READTEXT_EXPR_RE.exec(text)) !== null && refsChecked < MAX_REFS) {
      addReference(f.path, m[1], m[2], locate(m.index));
    }
    TEXT_TAG_RE.lastIndex = 0;
    while ((m = TEXT_TAG_RE.exec(text)) !== null && refsChecked < MAX_REFS) {
      const attrs = m[1];
      const pm = /(?:^|\s)page\s*=\s*(?:"\s*(\d+)\s*"|'\s*(\d+)\s*')/i.exec(attrs);
      const lm = /(?:^|\s)line\s*=\s*(?:"\s*(\d+)\s*"|'\s*(\d+)\s*')/i.exec(attrs);
      if (pm && lm) {
        addReference(f.path, pm[1] ?? pm[2], lm[1] ?? lm[2], locate(m.index));
      }
    }
  }
  return { findings, summary: { refsChecked, ownedPages: index.ownedPages.size, findings: findings.length } };
}

export interface DuplicateTextFinding {
  filePath: string;
  language: string;
  page: string;
  id: string;
  scope: "same_file" | "cross_file";
  kind: "duplicate_text_entry";
  line?: number;
  column?: number;
  firstDefinedAt?: { filePath: string; line?: number; column?: number };
  message: string;
}

/** Detect duplicate `<t id="...">` entries within the same page and language (same file or across t-files). */
export function lintDuplicateTextEntries(input: {
  tFiles: Array<{ path: string; content: string }>;
}): { findings: DuplicateTextFinding[]; summary: { checkedEntries: number; findings: number } } {
  const sorted = [...input.tFiles]
    .filter(f => isTFile(f.path) && typeof f.content === "string")
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const findings: DuplicateTextFinding[] = [];
  // langKey -> `${pageId}\0${tId}` -> first location
  const seenByLang = new Map<string, Map<string, { filePath: string; line?: number; column?: number }>>();
  let checkedEntries = 0;

  for (const f of sorted) {
    const doc = parse(f.content);
    if (!doc?.documentElement) continue;
    const rootTag = doc.documentElement.tagName?.toLowerCase();
    if (rootTag === "diff" || rootTag !== "language") continue;
    const langKey = languageOf(f.path, f.content) ?? "default";
    let seen = seenByLang.get(langKey);
    if (!seen) { seen = new Map(); seenByLang.set(langKey, seen); }

    const locator = createXmlNodePositionLocator(f.content.replace(/[\u0085\u2028\u2029]/g, " "));
    const pageEls = directElementChildren(doc.documentElement, "page");
    for (const pageEl of pageEls) {
      const pid = pageEl.getAttribute?.("id");
      if (!pid) continue;
      for (const tEl of directElementChildren(pageEl, "t")) {
        const tid = tEl.getAttribute?.("id");
        if (!tid) continue;
        checkedEntries++;
        const offset = locator.offset(tEl);
        const pos = offset !== undefined ? locator.locateRaw(offset) : undefined;
        const entryKey = `${pid}\u0000${tid}`;
        const prev = seen.get(entryKey);
        if (!prev) {
          seen.set(entryKey, { filePath: f.path, ...(pos ? { line: pos.line, column: pos.column } : {}) });
          continue;
        }
        const scope = prev.filePath === f.path ? "same_file" : "cross_file";
        const firstRef = prev.line ? `${prev.filePath}:${prev.line}` : prev.filePath;
        findings.push({
          filePath: f.path,
          language: langKey,
          page: pid,
          id: tid,
          scope,
          kind: "duplicate_text_entry",
          ...(pos ? { line: pos.line, column: pos.column } : {}),
          firstDefinedAt: prev,
          message: scope === "same_file"
            ? `Page ${pid} (language ${langKey}): duplicate text entry <t id="${tid}"> in ${f.path} (first defined at ${firstRef}); later entries silently overwrite earlier ones.`
            : `Page ${pid} (language ${langKey}): duplicate text entry <t id="${tid}"> in ${f.path} collides with ${firstRef}.`,
        });
      }
    }
  }
  return { findings, summary: { checkedEntries, findings: findings.length } };
}

/* ------------------------------------------------------------------ *
 * B62b phase 2 + #169 — per-language translation coverage (symmetric union + missing pages).
 * Corpus-verified cry-wolf-safe: vanilla's 477 multi-language pages across 16 languages
 * have 0 union gaps and 0 missing pages, so any gap in a multi-language mod is real.
 * ------------------------------------------------------------------ */

export interface TranslationCoverageFinding {
  page: string;
  language: string;
  have: number;
  max: number;
  missing: number;
  missingIds?: string[];
  targetFilePath?: string;
  line?: number;
  column?: number;
  kind: "incomplete_translation";
  message: string;
}

/**
 * Derive the language id of a t-file: from the filename suffix (…l044.xml → 44), else <language id>.
 * NORMALIZED (leading zeros stripped) so the filename form "007" and the attribute form "7" — X4 uses
 * both — are treated as the SAME language, never a false coverage gap.
 */
function languageOf(path: string, content: string): string | null {
  const m = path.replace(/\\/g, "/").toLowerCase().match(/l(\d+)\.xml$/);
  if (m) return String(parseInt(m[1], 10));
  const lm = String(content || "").match(/<language\s+id\s*=\s*"(\d+)"/i);
  return lm ? String(parseInt(lm[1], 10)) : null;
}

interface LanguagePageCoverage {
  ids: Set<string>;
  filePath: string;
  line?: number;
  column?: number;
}

/** page id -> language id -> set of entry (t) ids defined for that page in that language. */
export function buildLanguageCoverage(tFiles: Array<{ path: string; content: string }>): Map<string, Map<string, Set<string>>> {
  return buildDetailedLanguageCoverage(tFiles).byPage;
}

function buildDetailedLanguageCoverage(tFiles: Array<{ path: string; content: string }>): {
  languages: string[];
  firstFileByLanguage: Map<string, string>;
  byPage: Map<string, Map<string, Set<string>>>;
  pageMeta: Map<string, Map<string, LanguagePageCoverage>>;
} {
  const sorted = [...tFiles]
    .filter(f => isTFile(f.path) && typeof f.content === "string")
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const cov = new Map<string, Map<string, Set<string>>>();
  const pageMeta = new Map<string, Map<string, LanguagePageCoverage>>();
  const firstFileByLanguage = new Map<string, string>();
  const languageSet = new Set<string>();

  for (const f of sorted) {
    const lang = languageOf(f.path, f.content);
    if (!lang) continue;
    const doc = parse(f.content);
    if (!doc?.documentElement) continue;
    if (doc.documentElement.tagName?.toLowerCase() === "diff") continue;
    languageSet.add(lang);
    if (!firstFileByLanguage.has(lang)) firstFileByLanguage.set(lang, f.path);

    const locator = createXmlNodePositionLocator(f.content.replace(/[\u0085\u2028\u2029]/g, " "));
    const pageEls = directElementChildren(doc.documentElement, "page");
    for (const pageEl of pageEls) {
      const pid = pageEl.getAttribute?.("id");
      if (!pid) continue;
      let byLang = cov.get(pid);
      if (!byLang) { byLang = new Map(); cov.set(pid, byLang); }
      let set = byLang.get(lang);
      if (!set) { set = new Set(); byLang.set(lang, set); }

      let metaByLang = pageMeta.get(pid);
      if (!metaByLang) { metaByLang = new Map(); pageMeta.set(pid, metaByLang); }
      let meta = metaByLang.get(lang);
      if (!meta) {
        const offset = locator.offset(pageEl);
        const pos = offset !== undefined ? locator.locateRaw(offset) : undefined;
        meta = { ids: set, filePath: f.path, ...(pos ? { line: pos.line, column: pos.column } : {}) };
        metaByLang.set(lang, meta);
      }

      for (const tEl of directElementChildren(pageEl, "t")) {
        const tid = tEl.getAttribute?.("id");
        if (tid) set.add(tid);
      }
    }
  }
  const languages = [...languageSet].sort((a, b) => Number(a) - Number(b) || a.localeCompare(b));
  return { languages, firstFileByLanguage, byPage: cov, pageMeta };
}

export function lintTranslationCoverage(input: { tFiles: Array<{ path: string; content: string }> }): { findings: TranslationCoverageFinding[]; summary: { multiLangPages: number; findings: number } } {
  const { languages, firstFileByLanguage, byPage, pageMeta } = buildDetailedLanguageCoverage(input.tFiles);
  const findings: TranslationCoverageFinding[] = [];
  if (languages.length < 2) {
    return { findings, summary: { multiLangPages: 0, findings: 0 } };
  }
  let multiLangPages = 0;
  const pageIds = [...byPage.keys()].sort((a, b) => Number(a) - Number(b) || a.localeCompare(b));
  for (const page of pageIds) {
    const byLang = byPage.get(page)!;
    const unionIds = new Set<string>();
    for (const set of byLang.values()) for (const id of set) unionIds.add(id);
    if (unionIds.size === 0) continue;
    multiLangPages++;
    const sortedUnion = [...unionIds].sort((a, b) => Number(a) - Number(b) || a.localeCompare(b));
    const metaByLang = pageMeta.get(page);
    for (const lang of languages) {
      const haveSet = byLang.get(lang);
      const haveCount = haveSet?.size ?? 0;
      const missingList = sortedUnion.filter(id => !haveSet?.has(id));
      if (missingList.length === 0) continue;
      const pageInfo = metaByLang?.get(lang);
      const targetFilePath = pageInfo?.filePath ?? firstFileByLanguage.get(lang);
      const line = pageInfo?.line ?? 1;
      const column = pageInfo?.column ?? 1;
      const preview = missingList.slice(0, 5).map(id => `<t id="${id}">`).join(", ")
        + (missingList.length > 5 ? `, +${missingList.length - 5} more` : "");
      findings.push({
        page,
        language: lang,
        have: haveCount,
        max: sortedUnion.length,
        missing: missingList.length,
        missingIds: missingList.slice(0, 10),
        ...(targetFilePath ? { targetFilePath } : {}),
        line,
        column,
        kind: "incomplete_translation",
        message: haveCount === 0
          ? `Page ${page}: language ${lang} is missing this page entirely (${missingList.length} entry id(s) defined in other language file(s): ${preview}).`
          : `Page ${page}: language ${lang} has ${haveCount} of ${sortedUnion.length} text entries across project languages — missing ${missingList.length}: ${preview}.`,
      });
    }
  }
  return { findings, summary: { multiLangPages, findings: findings.length } };
}

export interface LocalisationInventory {
  languages: string[];
  ownedPages: string[];
  definedEntriesCount: number;
  refsChecked: number;
  danglingRefs: TextRefFinding[];
  duplicateEntries: DuplicateTextFinding[];
  incompleteTranslations: TranslationCoverageFinding[];
}

/** Build a unified project-wide localisation inventory across missing refs, duplicates, and cross-language gaps. */
export function buildLocalisationInventory(input: {
  files: Array<{ path: string; content: string }>;
  dependencyTFiles?: Array<{ path: string; content: string }>;
  registeredLuaPaths?: ReadonlySet<string>;
}): LocalisationInventory {
  const index = buildModTextIndex(input.files, input.dependencyTFiles);
  let definedEntriesCount = 0;
  for (const entries of index.entries.values()) definedEntriesCount += entries.size;
  const { languages } = buildDetailedLanguageCoverage(input.files);
  const refs = lintTextReferences({
    files: input.files,
    index,
    registeredLuaPaths: input.registeredLuaPaths,
  });
  const dups = lintDuplicateTextEntries({ tFiles: input.files });
  const cov = lintTranslationCoverage({ tFiles: input.files });
  return {
    languages,
    ownedPages: [...index.ownedPages].sort((a, b) => Number(a) - Number(b) || a.localeCompare(b)),
    definedEntriesCount,
    refsChecked: refs.summary.refsChecked,
    danglingRefs: refs.findings,
    duplicateEntries: dups.findings,
    incompleteTranslations: cov.findings,
  };
}

/* ------------------------------------------------------------------ *
 * Oracle — synthetic fixtures; pure, no corpus needed.
 * ------------------------------------------------------------------ */

export function runTFileLintSelftest() {
  const checks: { name: string; pass: boolean; detail?: string }[] = [];
  const ok = (name: string, pass: boolean, detail?: string) => checks.push({ name, pass, ...(detail ? { detail } : {}) });

  const tfile = { path: "t/0001-L044.xml", content: `<?xml version="1.0"?><language id="44">
    <page id="20201" title="MyMod"><t id="1">Hello</t><t id="2">World</t></page>
  </language>` };
  const idx = buildModTextIndex([tfile]);
  ok("owned_page_indexed", idx.ownedPages.has("20201"));
  ok("entries_indexed", !!idx.entries.get("20201")?.has("1") && !!idx.entries.get("20201")?.has("2"));

  // MD references a good entry (1) and a bad one (99) on the OWNED page → only the bad one flags.
  const md = { path: "md/mymod.xml", content: `<?xml version="1.0"?><mdscript name="M"><cues><cue name="C"><actions>
    <set_objective text="{20201,1}"/>
    <set_objective text="{20201,99}"/>
  </actions></cue></cues></mdscript>` };
  const r = lintTextReferences({ files: [md], index: idx });
  ok("dangling_flagged", r.findings.length === 1 && r.findings[0].id === "99", JSON.stringify(r.findings.map(f => f.id)));
  ok("valid_ref_not_flagged", !r.findings.some(f => f.id === "1"));

  // A reference to a page the mod does NOT own (vanilla text reuse) → NEVER flagged.
  const vanillaRef = { path: "libraries/wares.xml", content: `<wares><ware id="x" name="{20111,401}"/></wares>` };
  const r2 = lintTextReferences({ files: [vanillaRef], index: idx });
  ok("foreign_page_not_flagged", r2.findings.length === 0, JSON.stringify(r2.findings));

  // Comment safety: a bad ref inside an XML comment is NOT flagged.
  const commented = { path: "md/c.xml", content: `<mdscript><!-- old: {20201,99} --><cue name="C"/></mdscript>` };
  const r3 = lintTextReferences({ files: [commented], index: idx });
  ok("commented_ref_not_flagged", r3.findings.length === 0, JSON.stringify(r3.findings));

  // comment="…" attribute safety: X4's dev-note attribute often contains example {page,id} text that is
  // NOT a live reference — must never be flagged (this was a real vanilla false-positive source, 3 hits).
  const commentAttr = { path: "md/tut.xml", content: `<a><show_help line="1" comment="purchase '{20201,99}' here"/><b text="{20201,1}"/></a>` };
  const rc = lintTextReferences({ files: [commentAttr], index: idx });
  ok("comment_attribute_not_flagged", !rc.findings.some(f => f.id === "99") && rc.findings.length === 0, JSON.stringify(rc.findings));

  // t-files themselves are not scanned for references (they DEFINE text).
  const r4 = lintTextReferences({ files: [tfile], index: idx });
  ok("tfiles_not_scanned_for_refs", r4.summary.refsChecked === 0);

  // Multi-language merge: the same page defined in two language files unions the entries.
  const de = { path: "t/0001-L049.xml", content: `<language id="49"><page id="20201"><t id="3">Hallo</t></page></language>` };
  const merged = buildModTextIndex([tfile, de]);
  ok("multilang_merged", !!merged.entries.get("20201")?.has("3") && !!merged.entries.get("20201")?.has("1"));
  // Now {20201,3} resolves (defined in the German file) → not flagged.
  const r5 = lintTextReferences({ files: [{ path: "md/x.xml", content: `<a b="{20201,3}"/>` }], index: merged });
  ok("cross_language_entry_resolves", r5.findings.length === 0);

  // Robustness.
  ok("empty_safe", lintTextReferences({ files: [], index: idx }).findings.length === 0);
  ok("no_tfiles_no_owned_pages", buildModTextIndex([]).ownedPages.size === 0);
  ok("malformed_tfile_safe", buildModTextIndex([{ path: "t/x.xml", content: "<language><page id=" }]).ownedPages.size === 0);

  const luaRefs = (content: string, path = "lua/text.lua", registeredLuaPaths?: ReadonlySet<string>) =>
    lintTextReferences({ files: [{ path, content }], index: idx, registeredLuaPaths });
  const missingLua = luaRefs("return ReadText(20201, 99)");
  ok("lua_owned_missing_entry", missingLua.findings.length === 1 && missingLua.findings[0].id === "99");
  ok("lua_missing_id_position", missingLua.findings[0]?.line === 1 && missingLua.findings[0]?.column === 24);
  ok("lua_known_entry_clean", luaRefs("return ReadText(20201, 1)").findings.length === 0);
  ok("lua_unowned_page_clean", luaRefs("return ReadText(1001, 999)").findings.length === 0);
  ok("lua_computed_ids_unresolved", luaRefs("return ReadText(page, 99), ReadText(20201, id)").findings.length === 0);
  ok("lua_comments_and_strings_ignored", luaRefs('-- ReadText(20201,99)\nlocal s = "ReadText(20201,99)"\n--[=[ ReadText(20201,99) ]=]').findings.length === 0);
  ok("lua_local_function_shadow_clean", luaRefs("local function ReadText(p, i) return i end; return ReadText(20201,99)").findings.length === 0);
  ok("lua_parameter_shadow_clean", luaRefs("local function f(ReadText) return ReadText(20201,99) end").findings.length === 0);
  ok("lua_global_outside_local_scope_checked", luaRefs("do local ReadText = function() end end; return ReadText(20201,99)").findings.length === 1);
  ok("lua_object_method_ignored", luaRefs("return api.ReadText(20201,99), api:ReadText(20201,99)").findings.length === 0);
  for (const content of [
    "ReadText = function() end; return ReadText(20201,99)",
    "function ReadText() end; return ReadText(20201,99)",
    "_G.ReadText = custom; return ReadText(20201,99)",
    '_ENV["ReadText"] = custom; return ReadText(20201,99)',
    'rawset(_G, "ReadText", custom); return ReadText(20201,99)',
    'local key = "ReadText"; _ENV[key] = custom; return ReadText(20201,99)',
    'local key = "ReadText"; rawset(_G, key, custom); return ReadText(20201,99)',
    'local env = _G; env.ReadText = custom; return ReadText(20201,99)',
    "local _ENV = {}; return ReadText(20201,99)",
    "_ENV = custom; return ReadText(20201,99)",
  ]) ok("lua_rebound_engine_call_ignored " + content, luaRefs(content).findings.length === 0);
  ok("lua_unrelated_literal_environment_write_preserves_binding", luaRefs('_G.other = 1; rawset(_ENV,"other",2); return ReadText(20201,99)').findings.length === 1);
  ok("lua_partial_parse_ignored", luaRefs("ReadText(20201,99); function(").findings.length === 0);
  ok("lua_noninteger_ids_unresolved", luaRefs("return ReadText(20201,99.5), ReadText(20201,-99)").findings.length === 0);
  const positionedLua = luaRefs('\uFEFFlocal s = "é😀"\r\nreturn ReadText(20201,99)');
  ok("lua_original_bom_unicode_crlf_positions", positionedLua.findings[0]?.line === 2 && positionedLua.findings[0]?.column === 23);
  ok("lua_duplicate_refs_retain_existing_dedupe", luaRefs("ReadText(20201,99); ReadText(20201,99)").findings.length === 1);
  ok("lua_standalone_host_tools_excluded", luaRefs("return ReadText(20201,99)", "tools/check.lua").summary.refsChecked === 0);
  ok("lua_registered_tool_checked", luaRefs("return ReadText(20201,99)", "tools/check.lua", new Set(["tools/check.lua"])).findings.length === 1);
  ok("lua_reference_budget_bounded", luaRefs("ReadText(20201,99)\n".repeat(MAX_REFS + 1)).summary.refsChecked === MAX_REFS);

  const findEditor = (content: string, sourceType: "xml" | "lua", phrase: string, delta = 1) =>
    literalEditorTextReference(content, sourceType, content.lastIndexOf(phrase) + delta);
  const localText = 'local p, id = 20201, 2\r\nreturn ReadText(p,id)';
  const localHover = findEditor(localText, "lua", "(p,id)");
  ok("editor_lua_local_literals_with_declarations", localHover?.page === 20201 && localHover.id === 2
    && localHover.localArguments?.map(argument => localText.slice(argument.start, argument.end)).join(",") === "p,id");
  ok("editor_lua_saved_buffer_binding_respects_local_scope",
    findEditor('local p=100; do local p=20201; return ReadText(p,2) end', "lua", "(p,2)")?.page === 20201);
  for (const [name, content] of [
    ['branch_write', 'local p=20201; if q then p=126 end; return ReadText(p,2)'],
    ['closure_write', 'local p=20201; local f=function() p=55 end; f(); return ReadText(p,2)'],
    ['captured_outer', 'local p=20201; local f=function() return ReadText(p,2) end'],
    ['function_result', 'local p,id=some(); return ReadText(p,id)'],
    ['computed', 'local p=20200+1; return ReadText(p,2)'],
    ['local_shadow', 'local p=20201; local function ReadText(a,b) return b end; return ReadText(p,2)'],
    ['malformed', 'local p=20201; return ReadText(p,2), function('],
  ]) ok("editor_lua_refuses_" + name, findEditor(content, "lua", "(p,") === null);
  ok("editor_inner_text_reference_retains_its_range",
    findEditor('return ReadText(1, ReadText(20201,2))', "lua", "(20201,2)")?.page === 20201);
  ok("editor_xml_quoted_greater_than_keeps_exact_pair",
    findEditor('<text note=">" line="2" page="20201"/>', "xml", 'line="2"', 6)?.page === 20201);
  ok("editor_xml_inactive_markup_and_comment_attributes_are_opaque",
    findEditor('<a><![CDATA[ <!-- {20201,2} ]]></a>', "xml", "{20201,2}") === null
    && findEditor("<a comment='{20201,2}'/>", "xml", "{20201,2}") === null);

  // --- B62b phase 2: translation coverage ---
  const covEn = { path: "t/0001-L044.xml", content: `<language id="44"><page id="20201"><t id="1">a</t><t id="2">b</t><t id="3">c</t></page></language>` };
  const covDe = { path: "t/0001-L049.xml", content: `<language id="49"><page id="20201"><t id="1">a</t><t id="2">b</t></page></language>` }; // missing 3
  const covGap = lintTranslationCoverage({ tFiles: [covEn, covDe] });
  ok("coverage_gap_flagged", covGap.findings.length === 1 && covGap.findings[0].language === "49" && covGap.findings[0].missing === 1, JSON.stringify(covGap.findings));
  ok("coverage_summary_not_per_entry", covGap.findings.length === 1); // one summary per page-language, not per missing entry

  // Complete coverage → no findings (mirrors vanilla: 477 multi-lang pages, 0 gaps).
  const covDeFull = { path: "t/0001-L049.xml", content: `<language id="49"><page id="20201"><t id="1">a</t><t id="2">b</t><t id="3">c</t></page></language>` };
  ok("complete_coverage_clean", lintTranslationCoverage({ tFiles: [covEn, covDeFull] }).findings.length === 0);

  // Single-language mod → nothing to compare → no findings (never nags a mono-language mod).
  ok("single_language_no_findings", lintTranslationCoverage({ tFiles: [covEn] }).findings.length === 0);

  // Language derived from filename even without a <language id> attribute.
  const covNoAttr = { path: "t/0002-l007.xml", content: `<language><page id="20201"><t id="1">x</t></page></language>` };
  ok("language_from_filename", lintTranslationCoverage({ tFiles: [covEn, covNoAttr] }).findings.some(f => f.language === "7"));

  // --- #169: project-wide positioned refs, dependency inheritance, duplicates, symmetric coverage ---
  const extSubXml = {
    path: "md/sub/nested.xml",
    content: `<mdscript name="Nested">\n  <cues>\n    <cue name="C">\n      <actions>\n        <set_value name="$s" exact="readtext.{20201}.{88}" comment='{20201,77}'/>\n        <text line="91" page="20201"/>\n        <speak page="20201" line="92"/>\n      </actions>\n    </cue>\n  </cues>\n</mdscript>`,
  };
  const assetXml = { path: "assets/props/sign.xml", content: `<macros><macro name="sign" description="{20201,79}"/></macros>` };
  const mapXml = { path: "maps/sec.xml", content: `<sectors><sector name="{20201,76}"/><![CDATA[{20201,75}]]></sectors>` };
  const posRefs = lintTextReferences({ files: [extSubXml, assetXml, mapXml], index: idx });
  ok("positioned_xml_readtext_texttag_assets_maps",
    posRefs.findings.length === 5
    && posRefs.findings.some(f => f.id === "88" && f.line === 5 && (f.column ?? 0) > 1)
    && posRefs.findings.some(f => f.id === "91" && f.line === 6 && (f.column ?? 0) > 1)
    && posRefs.findings.some(f => f.id === "92" && f.line === 7 && (f.column ?? 0) > 1)
    && posRefs.findings.some(f => f.filePath === "assets/props/sign.xml" && f.id === "79" && f.line === 1)
    && posRefs.findings.some(f => f.filePath === "maps/sec.xml" && f.id === "76" && f.line === 1)
    && !posRefs.findings.some(f => f.id === "77" || f.id === "75"),
    JSON.stringify(posRefs.findings));

  const inheritedIdx = buildModTextIndex([tfile], [{
    path: "t/0001-l044.xml",
    content: `<language id="44"><page id="20201"><t id="50">Dep</t></page></language>`,
  }]);
  ok("dependency_tfile_inheritance_for_owned_page",
    lintTextReferences({ files: [{ path: "md/m.xml", content: `<a b="{20201,50}" c="{20201,51}"/>` }], index: inheritedIdx })
      .findings.map(f => f.id).join(",") === "51");

  const dupSame = { path: "t/0001-L044.xml", content: `<language id="44">\n  <page id="20201">\n    <t id="1">A</t>\n    <t id="1">B</t>\n  </page>\n</language>` };
  const dupOther = { path: "t/0002-l044.xml", content: `<language id="44">\n  <page id="20201">\n    <t id="1">C</t>\n  </page>\n</language>` };
  const dupDe = { path: "t/0001-L049.xml", content: `<language id="49">\n  <page id="20201">\n    <t id="1">D</t>\n  </page>\n</language>` };
  const dupDiff = { path: "t/0001-l044.xml", content: `<diff><add sel="/language/page[@id='20201']"><t id="1">P</t></add></diff>` };
  const dupRes = lintDuplicateTextEntries({ tFiles: [dupSame, dupOther, dupDe, dupDiff] });
  ok("duplicate_text_entries_same_and_cross_file_language_scoped",
    dupRes.findings.length === 2
    && dupRes.findings.some(f => f.scope === "same_file" && f.line === 4 && f.firstDefinedAt?.line === 3)
    && dupRes.findings.some(f => f.scope === "cross_file" && f.filePath === "t/0002-l044.xml" && f.firstDefinedAt?.filePath === "t/0001-L044.xml"),
    JSON.stringify(dupRes.findings));

  const symEn = { path: "t/0001-L044.xml", content: `<language id="44">\n  <page id="20201"><t id="1">a</t><t id="2">b</t></page>\n  <page id="20202"><t id="10">x</t></page>\n</language>` };
  const symDe = { path: "t/0001-L049.xml", content: `<language id="49">\n  <page id="20201"><t id="1">a</t><t id="3">c</t></page>\n</language>` };
  const symCov = lintTranslationCoverage({ tFiles: [symEn, symDe] });
  ok("symmetric_diff_and_missing_page_coverage",
    symCov.findings.length === 3
    && symCov.findings.some(f => f.page === "20201" && f.language === "44" && f.missing === 1 && f.missingIds?.[0] === "3" && f.targetFilePath === "t/0001-L044.xml" && f.line === 2)
    && symCov.findings.some(f => f.page === "20201" && f.language === "49" && f.missing === 1 && f.missingIds?.[0] === "2" && f.targetFilePath === "t/0001-L049.xml" && f.line === 2)
    && symCov.findings.some(f => f.page === "20202" && f.language === "49" && f.have === 0 && f.missing === 1 && f.targetFilePath === "t/0001-L049.xml"),
    JSON.stringify(symCov.findings));

  const inv = buildLocalisationInventory({ files: [symEn, symDe, dupOther, extSubXml] });
  ok("localisation_inventory_aggregates_all_signals",
    inv.languages.join(",") === "44,49" && inv.ownedPages.includes("20201")
    && inv.danglingRefs.length >= 2 && inv.duplicateEntries.length >= 1 && inv.incompleteTranslations.length >= 2,
    JSON.stringify(inv));

  const passed = checks.filter(c => c.pass).length;
  return { allPassed: passed === checks.length, passed, total: checks.length, checks };
}
