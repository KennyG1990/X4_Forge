/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * P0 (Tier 1, KEYSTONE) — extension PROJECT model, deterministic core.
 *
 * Forge today models one workspace = one MD file (ModWorkspace = a single nodes/links
 * graph → one md/<id>.xml). Real extensions (the AI Influence exemplar: 9 MD scripts +
 * Lua + UI + content.xml with deps) are multi-file. This is the pure model for a
 * multi-file extension PROJECT: a collection of typed files, structural validation, and
 * — the part Forge has never had — a CROSS-FILE cue reference index (does a
 * `md.<script>.<cue>` reference in file A resolve to a cue actually defined in file B?).
 *
 * Composes existing pieces, doesn't replace them: each MD file's authoring/compile stays
 * the single-workspace path; this layer is the project = collection-of-files envelope and
 * the cross-file linkage the single-file model can't see. Reuses cueLineage for ref
 * extraction. Pure: no fs/network. House pattern: engine + oracle + public GET, then UI/API.
 */

import { classifyCueRef, mdReferencePoint, parseSignalCueRefs, resolveMdLibraryReference, type MdReferenceFact } from './cueLineage';
import { describeAuthoredMdReference, plainMdLibraryPurposeFacts, type EffectiveMdReferenceContext, type MdReferenceCoverageGap, type MdReferenceSourcePoint } from './mdEffectiveLibraryPurpose';
import { normPath, parseXmlLenient, walkElements } from './xmlLite';
import { parseModManifest, type ModDependency } from './modDependencyGraph';

import { classifyPath, type ProjectFileKind } from '../../shared/projectFileKind';
export { classifyPath, type ProjectFileKind };

export interface ProjectFile {
  /** relative path within the extension, e.g. "md/chat.xml", "ui/chat.lua", "content.xml" */
  path: string;
  kind: ProjectFileKind;
  /** raw file content (XML/Lua/etc.); optional so a project can model structure before content exists */
  content?: string;
}

export interface ExtensionProject {
  id: string;
  name: string;
  files: ProjectFile[];
}

export interface ProjectIssue {
  code: 'missing_content_xml' | 'duplicate_path' | 'case_collision_path' | 'invalid_path' | 'kind_path_mismatch';
  severity: 'error' | 'warning' | 'info';
  path?: string;
  detail: string;
}

export interface CueDef { name: string; file: string; script: string }
export interface CueRef {
  /** the raw reference string, e.g. "md.ChatScript.OnReply" or "this.LocalCue" */
  ref: string;
  /** file the reference appears in */
  file: string;
  /** classification of how it resolves */
  scope: 'local' | 'cross_file' | 'external';
  resolved: boolean;
  line?: number;
  column?: number;
  sourceRef?: string;
}
export interface CueReferenceIndex {
  defined: CueDef[];
  references: CueRef[];
  /** the actionable subset: in-project refs (local or cross_file) that resolve to nothing */
  unresolved: CueRef[];
  coverageGaps?: MdReferenceCoverageGap[];
}

/* ------------------------------------------------------------------ *
 * Path classification + file ops (pure; ops return a new project).
 * ------------------------------------------------------------------ */

// normPath: shared via xmlLite (audit R2).

export function createProject(id: string, name: string): ExtensionProject {
  return { id, name, files: [] };
}

export function addFile(project: ExtensionProject, file: ProjectFile): ExtensionProject {
  const path = normPath(file.path);
  const kind = file.kind || classifyPath(path);
  const files = project.files.filter(f => normPath(f.path) !== path); // replace if same path
  return { ...project, files: [...files, { ...file, path, kind }] };
}

export function removeFile(project: ExtensionProject, path: string): ExtensionProject {
  const target = normPath(path);
  return { ...project, files: project.files.filter(f => normPath(f.path) !== target) };
}

export function getFile(project: ExtensionProject, path: string): ProjectFile | undefined {
  const target = normPath(path);
  return project.files.find(f => normPath(f.path) === target);
}

/* ------------------------------------------------------------------ *
 * Structural validation.
 * ------------------------------------------------------------------ */

export function validateProjectStructure(project: ExtensionProject): ProjectIssue[] {
  const issues: ProjectIssue[] = [];
  const files = project?.files || [];

  if (!files.some(f => normPath(f.path) === 'content.xml')) {
    issues.push({ code: 'missing_content_xml', severity: 'error',
      detail: 'Extension has no content.xml — X4 will not discover it.' });
  }

  const seen = new Map<string, number>();
  const foldedVariants = new Map<string, Set<string>>();
  for (const f of files) {
    const p = normPath(f.path);
    seen.set(p, (seen.get(p) || 0) + 1);
    if (p) {
      const folded = p.toLowerCase();
      let set = foldedVariants.get(folded);
      if (!set) { set = new Set(); foldedVariants.set(folded, set); }
      set.add(p);
    }
    if (p.includes(':') || p.split('/').includes('..') || p === '') {
      issues.push({ code: 'invalid_path', severity: 'error', path: f.path,
        detail: `Invalid extension-relative path "${f.path}".` });
    }
    const expected = classifyPath(p);
    if (f.kind !== expected && expected !== 'other' && f.kind !== 'other') {
      issues.push({ code: 'kind_path_mismatch', severity: 'info', path: f.path,
        detail: `File "${f.path}" is declared kind "${f.kind}" but its path looks like "${expected}".` });
    }
  }
  for (const [p, n] of seen) {
    if (n > 1) issues.push({ code: 'duplicate_path', severity: 'error', path: p,
      detail: `Path "${p}" is claimed by ${n} files; X4 packages one file per path.` });
  }
  for (const variants of foldedVariants.values()) {
    if (variants.size > 1) {
      const sorted = [...variants].sort();
      issues.push({
        code: 'case_collision_path',
        severity: 'error',
        path: sorted[0],
        detail: `Paths collide on case-insensitive filesystems: ${sorted.join(', ')}. Rename or remove conflicting case variants.`,
      });
    }
  }
  return issues;
}

/* ------------------------------------------------------------------ *
 * content.xml authoring WITH dependencies (modCompiler.generateContentXML
 * emits no <dependency> children; this does). Deterministic; pure string build.
 * ------------------------------------------------------------------ */

export interface ContentMeta {
  id: string;
  name: string;
  version?: string;
  author?: string;
  description?: string;
  /** X4 content.xml save-compat flag; default "0". */
  save?: string;
  deps?: ModDependency[];
}

function escapeXmlAttr(v: string): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** X4 wants an integer-ish version; "1.2.0" → "120", bare ints pass through, else "100". */
export function toContentVersion(version?: string): string {
  if (!version) return '100';
  const digits = String(version).replace(/[^0-9]/g, '');
  return digits.length ? String(parseInt(digits, 10)) : '100';
}

/** Build a content.xml string including <dependency> children. */
export function buildContentXml(meta: ContentMeta): string {
  const id = escapeXmlAttr(meta.id || 'my_extension');
  const name = escapeXmlAttr(meta.name || meta.id || 'My Extension');
  const desc = escapeXmlAttr(meta.description || '');
  const author = escapeXmlAttr(meta.author || '');
  const version = toContentVersion(meta.version);
  const save = escapeXmlAttr(meta.save || '0');
  const deps = (meta.deps || []).filter(d => d && d.id);
  const depLines = deps.map(d => {
    const attrs = [`id="${escapeXmlAttr(d.id)}"`];
    if (d.version) attrs.push(`version="${escapeXmlAttr(d.version)}"`);
    if (d.optional) attrs.push(`optional="true"`);
    if (d.name) attrs.push(`name="${escapeXmlAttr(d.name)}"`);
    return `  <dependency ${attrs.join(' ')} />`;
  });
  return [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<content id="${id}" name="${name}" description="${desc}" author="${author}" version="${version}" save="${save}" enabled="1">`,
    `  <text language="44" name="${name}" description="${desc}" author="${author}" />`,
    ...depLines,
    `</content>`,
    ``,
  ].join('\n');
}

/* ------------------------------------------------------------------ *
 * Cross-file cue reference index — the linkage the single-file model can't see.
 * ------------------------------------------------------------------ */

/** Parse the `<mdscript name="...">` name from one MD file (empty if none).
 * B6: DOM-first (a commented-out mdscript header can't win); regex degrade on parse failure. */
function mdScriptName(content: string): string {
  const root = parseXmlLenient(content);
  if (root) {
    if (root.nodeName === 'mdscript') return root.getAttribute('name') || '';
    const nested = root.getElementsByTagName('mdscript');
    if (nested.length > 0) return nested[0].getAttribute('name') || '';
    return '';
  }
  return content.replace(/<!--[\s\S]*?-->/g, '').match(/<mdscript\b[^>]*\bname\s*=\s*"([^"]+)"/i)?.[1] || '';
}

/** All `<cue name="...">` and `<library name="...">` entries defined in one MD file.
 * B6: DOM-first — a commented-out `<cue name="X">` is not a definition (the same
 * regex-sees-comments class as the doc-comment ref FP); regex degrade on parse failure. */
function definedCueNames(content: string): string[] {
  const out: string[] = [];
  const root = parseXmlLenient(content);
  if (root) {
    walkElements(root, el => {
      if (el.nodeName === 'cue' || el.nodeName === 'library') {
        const name = el.getAttribute('name');
        if (name) out.push(name);
      }
    });
    return out;
  }
  const text = content.replace(/<!--[\s\S]*?-->/g, '');
  const re = /<(?:cue|library)\b[^>]*\bname\s*=\s*"([^"]+)"/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) out.push(m[1]);
  return out;
}

/**
 * Build the project-wide cue index: every defined cue (by file + owning mdscript) and
 * every signalling reference (signal_cue / reset_cue / cancel_cue), classified as
 * local (same file), cross_file (`md.<script>.<cue>` to another file), or external
 * (qualified ref to a script not in this project — never flagged). `unresolved` is the
 * actionable subset: in-project refs that resolve to no defined cue.
 */
function canonicalCueResolution(index: EffectiveMdReferenceContext['index'], ref: string): boolean | undefined {
  if (!/^md\.[A-Za-z_][\w]*\.[A-Za-z_][\w]*$/.test(ref)) return;
  const target = resolveMdLibraryReference(index, '', ref, { cueReference: true });
  if (!target || (target.declared && target.declaration?.name !== target.targetName)) return;
  return target.declared;
}

export function indexCueReferences(project: ExtensionProject, options: {
  effectiveContext?: EffectiveMdReferenceContext;
  canonicalIndex?: EffectiveMdReferenceContext['index'];
} = {}): CueReferenceIndex {
  const mdFiles = (project?.files || []).filter(f => f.kind === 'md' && typeof f.content === 'string');

  const defined: CueDef[] = [];
  // script name -> set of cue names defined in it
  const cuesByScript = new Map<string, Set<string>>();
  // file path -> its mdscript name
  const scriptByFile = new Map<string, string>();

  for (const f of mdFiles) {
    const script = mdScriptName(f.content!);
    scriptByFile.set(normPath(f.path), script);
    const set = cuesByScript.get(script) || new Set<string>();
    for (const name of definedCueNames(f.content!)) {
      defined.push({ name, file: f.path, script });
      set.add(name);
    }
    cuesByScript.set(script, set);
  }

  const knownScripts = new Set([...cuesByScript.keys()].filter(Boolean));
  let references: CueRef[] = [];
  const context = options.effectiveContext;
  const fileKey = (file: string) => normPath(file).replace(/^\.\//, '');
  const coverageGaps: MdReferenceCoverageGap[] = [];

  for (const f of mdFiles) {
    const ownScript = scriptByFile.get(normPath(f.path)) || '';
    const ownCues = cuesByScript.get(ownScript) || new Set<string>();
    const rawReferences = parseSignalCueRefs(f.content!);
    const effectiveOwnsFile = context?.complete && context.referencesByFile.has(fileKey(f.path));
    let sourceCalls: MdReferenceFact<MdReferenceSourcePoint>[] | undefined;
    if (rawReferences.length && !effectiveOwnsFile) {
      try {
        const facts = plainMdLibraryPurposeFacts(f.path, f.content!, {
          status: 'unavailable', reason: 'Canonical comparison is not requested for authored reference positions.',
        });
        if (!('unavailable' in facts) && !facts.referenceUnavailable) {
          const calls = facts.references.filter(call => call.role !== 'cue' && call.ref.length > 0);
          if (calls.length === rawReferences.length && calls.every((call, index) => call.ref === rawReferences[index])) {
            sourceCalls = calls;
          }
        }
      } catch { /* Position enrichment cannot erase the legacy reference inventory. */ }
      if (!sourceCalls || sourceCalls.some(call => {
        const point = mdReferencePoint(call);
        return !Number.isInteger(point?.line) || !Number.isInteger(point?.column)
          || (point?.line ?? 0) < 1 || (point?.column ?? 0) < 1;
      })) {
        coverageGaps.push({ check: 'md.reference_context', filePath: f.path,
          reason: 'Some authored cue-reference positions were unavailable; legacy references and occurrence identities were retained.' });
      }
    }
    for (const [ordinal, raw] of rawReferences.entries()) {
      const ref = raw.trim();
      let scope: CueRef['scope'];
      let resolved: boolean;

      // ONE classifier for all resolvers (audit A2): keywords are always-resolved,
      // md.<script>.<cue> resolves cross-file when the script is ours, bare/this.X
      // resolves against this file's cues, everything else is external (never flagged).
      const c = classifyCueRef(ref);
      if (c.kind === 'keyword') {
        scope = 'external'; resolved = true;
      } else if (c.kind === 'cross') {
        if (knownScripts.has(c.script)) {
          scope = 'cross_file';
          resolved = (cuesByScript.get(c.script) || new Set()).has(c.cue);
        } else {
          const canonical = options.canonicalIndex && canonicalCueResolution(options.canonicalIndex, ref);
          scope = canonical === undefined ? 'external' : 'cross_file';
          resolved = canonical ?? true;
        }
      } else if (c.kind === 'local') {
        scope = 'local';
        resolved = ownCues.has(c.cue);
      } else {
        scope = 'external'; resolved = true;
      }
      const call = sourceCalls?.[ordinal];
      const point = call && mdReferencePoint(call);
      const positioned = Number.isInteger(point?.line) && Number.isInteger(point?.column)
        && (point?.line ?? 0) > 0 && (point?.column ?? 0) > 0;
      references.push({ ref, file: f.path, scope, resolved,
        ...(!effectiveOwnsFile ? {
          ...(positioned ? { line: point?.line, column: point?.column } : {}),
          sourceRef: call ? `md.reference:${JSON.stringify([fileKey(f.path), call.id, call.role])}`
            : `md.reference_unpositioned:${JSON.stringify([fileKey(f.path), ordinal])}`,
        } : {}),
      });
    }
  }

  if (context?.complete) {
    const rawReferences = references;
    const rawByReference = new Map(rawReferences.map(reference => [JSON.stringify([fileKey(reference.file), reference.ref]), reference]));
    references = references.filter(reference => !context.referencesByFile.has(fileKey(reference.file)));
    for (const [file, calls] of context.referencesByFile) for (const call of calls) {
      if (call.role === 'cue') continue; // Cue instances have their existing separate contract/counter.
      const ref = call.ref.trim();
      const classified = classifyCueRef(ref);
      let scope: CueRef['scope'] = 'external';
      let resolved = true;
      if (classified.kind === 'local' || classified.kind === 'cross') {
        const script = classified.kind === 'local' ? context.callerByFile.get(file) || '' : classified.script;
        const entry = context.index.get(script.toLowerCase());
        scope = classified.kind === 'local' ? 'local' : entry === undefined ? 'external' : 'cross_file';
        if (classified.kind === 'cross' && context.canonicalIndex?.has(script.toLowerCase())) {
          const canonical = canonicalCueResolution(context.canonicalIndex, ref);
          scope = canonical === undefined ? 'external' : 'cross_file';
          resolved = canonical ?? true;
        } else if (entry === null || !script) {
          const fallback = rawByReference.get(JSON.stringify([file, ref]));
          resolved = fallback?.resolved ?? false;
          coverageGaps.push({ check: 'md.reference_context', filePath: file,
            reason: `${describeAuthoredMdReference(call)} has an ambiguous or unavailable final script identity.` });
        } else if (entry !== undefined) {
          const target = resolveMdLibraryReference(context.index, context.callerByFile.get(file) || '', ref, { cueReference: true });
          resolved = !!target?.declaration && target.script.name === script && target.declaration.name === classified.cue;
          if (target?.declared && !target.declaration) coverageGaps.push({ check: 'md.reference_context', filePath: file,
            reason: `${describeAuthoredMdReference(call)} has an ambiguous final declaration.` });
        }
      }
      const point = mdReferencePoint(call);
      const positioned = point && !point.reason && Number.isInteger(point.line) && Number.isInteger(point.column)
        && (point.line ?? 0) > 0 && (point.column ?? 0) > 0;
      references.push({ ref, file, scope, resolved,
        ...(positioned ? { line: point.line, column: point.column } : {}),
        sourceRef: `md.reference:${JSON.stringify([file, call.id, call.role])}` });
    }
  }
  const unresolved = references.filter(r => !r.resolved && r.scope !== 'external');
  return { defined, references, unresolved, ...(coverageGaps.length ? { coverageGaps } : {}) };
}

/* ------------------------------------------------------------------ *
 * Deterministic oracle. House shape: { allPassed, pass, passed, total, checks[] }.
 * ------------------------------------------------------------------ */
export function runExtensionProjectSelftest(): {
  allPassed: boolean; pass: boolean; passed: number; total: number;
  checks: { name: string; pass: boolean; detail?: string }[];
} {
  const checks: { name: string; pass: boolean; detail?: string }[] = [];
  const ok = (name: string, cond: boolean, detail?: string) => checks.push({ name, pass: !!cond, detail });

  // --- path classification ---
  ok('classify content.xml', classifyPath('content.xml') === 'content');
  ok('classify md file', classifyPath('md/chat.xml') === 'md');
  ok('classify lua file', classifyPath('ui/chat.lua') === 'lua');
  ok('classify t file', classifyPath('t/0001-L044.xml') === 't');
  ok('classify library file', classifyPath('libraries/wares.xml') === 'library');

  // --- file ops (immutable) ---
  let proj = createProject('my_ext', 'My Extension');
  proj = addFile(proj, { path: 'content.xml', kind: 'content', content: '<content id="my_ext"/>' });
  proj = addFile(proj, { path: 'md/a.xml', kind: 'md', content: '<mdscript name="A"><cues><cue name="Start"/></cues></mdscript>' });
  ok('addFile adds files', proj.files.length === 2);
  ok('getFile finds by path', getFile(proj, 'md/a.xml')?.kind === 'md');
  const afterDup = addFile(proj, { path: 'md/a.xml', kind: 'md', content: '<mdscript name="A2"/>' });
  ok('addFile replaces same path (no dup)', afterDup.files.filter(f => f.path === 'md/a.xml').length === 1);
  ok('removeFile removes', removeFile(proj, 'md/a.xml').files.length === 1);

  // --- structural validation ---
  ok('clean project: no structural errors',
    validateProjectStructure(proj).filter(i => i.severity === 'error').length === 0,
    JSON.stringify(validateProjectStructure(proj)));
  ok('missing content.xml flagged',
    validateProjectStructure({ id: 'x', name: 'x', files: [{ path: 'md/a.xml', kind: 'md' }] })
      .some(i => i.code === 'missing_content_xml'));
  ok('path traversal flagged',
    validateProjectStructure({ id: 'x', name: 'x', files: [{ path: '../evil.xml', kind: 'other' }, { path: 'content.xml', kind: 'content' }] })
      .some(i => i.code === 'invalid_path'));

  // --- cross-file cue index ---
  const fileA = `<mdscript name="ChatScript"><cues>
    <cue name="OnPlayerInput"><actions><signal_cue cue="md.WorkerScript.DoFetch"/></actions></cue>
  </cues></mdscript>`;
  const fileB = `<mdscript name="WorkerScript"><cues>
    <cue name="DoFetch"><actions><signal_cue cue="this.Broken"/><signal_cue cue="md.ChatScript.OnPlayerInput"/></actions></cue>
    <cue name="Broken"><actions><signal_cue cue="md.WorkerScript.NoSuchCue"/></actions></cue>
  </cues></mdscript>`;
  let p2 = createProject('p2', 'P2');
  p2 = addFile(p2, { path: 'content.xml', kind: 'content', content: '<content id="p2"/>' });
  p2 = addFile(p2, { path: 'md/chat.xml', kind: 'md', content: fileA });
  p2 = addFile(p2, { path: 'md/worker.xml', kind: 'md', content: fileB });
  const idx = indexCueReferences(p2);

  ok('indexes all defined cues across files', idx.defined.length === 3, JSON.stringify(idx.defined.map(d => `${d.script}.${d.name}`)));
  ok('cross-file ref to existing cue resolves',
    idx.references.some(r => r.ref === 'md.WorkerScript.DoFetch' && r.scope === 'cross_file' && r.resolved));
  ok('local this. ref resolves within same file',
    idx.references.some(r => r.ref === 'this.Broken' && r.scope === 'local' && r.resolved));
  ok('this. ref is scoped to its OWN script (not resolved by another file\'s cue)',
    indexCueReferences({ id: 'z', name: 'z', files: [
      { path: 'content.xml', kind: 'content', content: '<content/>' },
      { path: 'md/x.xml', kind: 'md', content: '<mdscript name="X"><cues><cue name="Local"/></cues></mdscript>' },
      { path: 'md/y.xml', kind: 'md', content: '<mdscript name="Y"><cues><cue name="Q"><actions><signal_cue cue="this.Local"/></actions></cue></cues></mdscript>' },
    ] }).unresolved.some(r => r.ref === 'this.Local'));
  ok('cross-file ref back to chat resolves',
    idx.references.some(r => r.ref === 'md.ChatScript.OnPlayerInput' && r.scope === 'cross_file' && r.resolved));
  ok('cross-file ref to NON-existent cue is unresolved',
    idx.unresolved.some(r => r.ref === 'md.WorkerScript.NoSuchCue'), JSON.stringify(idx.unresolved));
  ok('only one unresolved ref total', idx.unresolved.length === 1, JSON.stringify(idx.unresolved.map(r => r.ref)));

  // MD engine cue KEYWORDS (parent/this/static/namespace) are always-resolved keyword
  // forms — the resolver must NOT flag them (ROADMAP #8: cried wolf on shipping code).
  {
    const kwFile = `<mdscript name="KW"><cues>
      <cue name="Cleanup"><actions>
        <cancel_cue cue="parent"/><reset_cue cue="this"/>
        <signal_cue cue="static"/><cancel_cue cue="namespace"/>
      </actions></cue>
    </cues></mdscript>`;
    let pk = createProject('pk', 'PK');
    pk = addFile(pk, { path: 'content.xml', kind: 'content', content: '<content id="pk"/>' });
    pk = addFile(pk, { path: 'md/kw.xml', kind: 'md', content: kwFile });
    const kidx = indexCueReferences(pk);
    ok('cue keywords (parent/this/static/namespace) are never unresolved',
      kidx.unresolved.length === 0, JSON.stringify(kidx.unresolved.map(r => r.ref)));
    ok('cue keywords classified external+resolved',
      kidx.references.filter(r => ['parent', 'this', 'static', 'namespace'].includes(r.ref))
        .every(r => r.resolved && r.scope === 'external'),
      JSON.stringify(kidx.references));
  }

  // external ref to a script NOT in the project is never flagged
  let p3 = createProject('p3', 'P3');
  p3 = addFile(p3, { path: 'content.xml', kind: 'content', content: '<content id="p3"/>' });
  p3 = addFile(p3, { path: 'md/a.xml', kind: 'md', content: '<mdscript name="A"><cues><cue name="C"><actions><signal_cue cue="md.SomeOtherMod.Thing"/></actions></cue></cues></mdscript>' });
  ok('ref to script outside project is external, not unresolved',
    indexCueReferences(p3).unresolved.length === 0
    && indexCueReferences(p3).references.some(r => r.scope === 'external'));

  // --- content.xml authoring WITH deps (build → parse-back idempotence) ---
  const cx = buildContentXml({
    id: 'ai_influence', name: 'AI Influence', version: '1.2.0', author: 'Ken', description: 'Talk to NPCs',
    deps: [
      { id: 'ego_dlc_split', optional: false },
      { id: 'djfhe_http', version: '100', optional: true },
    ],
  });
  ok('content.xml version normalized 1.2.0→120', cx.includes('version="120"'), cx.match(/version="[^"]*"/)?.[0]);
  ok('content.xml emits required + optional dependencies',
    cx.includes('<dependency id="ego_dlc_split" />') && cx.includes('optional="true"'), cx);
  // parse the built content.xml back through modDependencyGraph — must round-trip
  const back = parseModManifest('ai_influence', cx)!;
  ok('built content.xml parses back to same id', back.id === 'ai_influence');
  ok('built content.xml round-trips 2 dependencies', back.deps.length === 2, JSON.stringify(back.deps));
  ok('round-trip preserves optional flag',
    back.deps.find(d => d.id === 'djfhe_http')?.optional === true
    && back.deps.find(d => d.id === 'ego_dlc_split')?.optional === false);
  ok('content.xml escapes special chars',
    buildContentXml({ id: 'x', name: 'A & B "C"' }).includes('A &amp; B &quot;C&quot;'));

  // degrades safely
  ok('empty project degrades', indexCueReferences(createProject('e', 'E')).defined.length === 0
    && validateProjectStructure(createProject('e', 'E')).some(i => i.code === 'missing_content_xml'));

  // case-folding duplicate path collisions (#168)
  const caseCollisionIssues = validateProjectStructure({
    id: 'cc',
    name: 'CC',
    files: [
      { path: 'content.xml', kind: 'content', content: '<content id="cc"/>' },
      { path: 'md/Main.xml', kind: 'md', content: '<mdscript name="Main"/>' },
      { path: 'md/main.xml', kind: 'md', content: '<mdscript name="Main"/>' },
    ],
  });
  ok('validateProjectStructure flags distinct case variants collapsing under case folding',
    caseCollisionIssues.some(i => i.code === 'case_collision_path' && i.severity === 'error'));
  const exactDupIssues = validateProjectStructure({
    id: 'ed',
    name: 'ED',
    files: [
      { path: 'content.xml', kind: 'content', content: '<content id="ed"/>' },
      { path: 'md/main.xml', kind: 'md', content: '<mdscript name="Main"/>' },
      { path: 'md/main.xml', kind: 'md', content: '<mdscript name="Main"/>' },
    ],
  });
  ok('exact duplicate path reports duplicate_path without false case_collision_path',
    exactDupIssues.some(i => i.code === 'duplicate_path') && !exactDupIssues.some(i => i.code === 'case_collision_path'));

  // B6: commented-out definitions are NOT definitions (DOM-first scan)
  {
    let pb6 = createProject('b6', 'B6');
    pb6 = addFile(pb6, {
      path: 'md/b6.xml', kind: 'md',
      content: `<mdscript name="B6S"><cues>
        <!-- <cue name="GhostCue"><conditions><event_game_started/></conditions></cue> -->
        <cue name="RealCue"><actions><signal_cue cue="this.RealCue"/></actions></cue>
      </cues></mdscript>`,
    });
    const idx6 = indexCueReferences(pb6);
    ok('b6_commented_cue_not_defined', !idx6.defined.some(d => d.name === 'GhostCue') && idx6.defined.some(d => d.name === 'RealCue'),
      JSON.stringify(idx6.defined.map(d => d.name)));
    ok('b6_script_name_from_dom', idx6.defined.find(d => d.name === 'RealCue')?.script === 'B6S');
  }

  const passed = checks.filter(c => c.pass).length;
  const allPassed = passed === checks.length;
  return { allPassed, pass: allPassed, passed, total: checks.length, checks };
}
