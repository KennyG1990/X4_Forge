/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Fast source validation of NAMED files (feature: validate-files).
 *
 * Runs the same shared validation engine the deploy verdict uses, but over only the files the
 * caller names, read from a source tree. No workspace import, no staging, no deploy. Findings
 * keep the deploy verdict's diagnostic codes. Honesty: checks that need the rest of the mod
 * (cross-file cue references, MD-to-Lua event coverage, project structure) cannot be judged on
 * a subset, so they are dropped and reported as `scope.skipped`, never as a pass.
 */
import fs from 'node:fs';
import path from 'node:path';
import { classifyPath, type ExtensionProject, type ProjectFile } from '../lib/extensionProject';
import { decodeValidationSourceText } from '../lib/validationEvidence';
import type { FlatProjectDiagnostic } from './projectValidation';

export const VALIDATE_FILES_MAX = 200;
export const VALIDATE_FILE_MAX_BYTES = 8 * 1024 * 1024;
const LOADABLE = /\.(xml|lua|json|xsd|txt)$/i;

export interface NamedFileRejection { path: string; reason: string }
export interface NamedFileLoad {
  project: ExtensionProject;
  /** Normalised relative paths, in request order. */
  loaded: string[];
  rejected: NamedFileRejection[];
}

/** Read named files (relative to `sourceRoot`, or absolute inside it) with containment checks. */
export function loadNamedFiles(sourceRoot: string, names: string[], id?: string): NamedFileLoad {
  const root = path.resolve(sourceRoot);
  let realRoot = root;
  try { realRoot = fs.realpathSync(root); } catch { throw new Error('Source root does not exist or is not readable.'); }
  if (!names.length) throw new Error('Name at least one file to validate.');
  if (names.length > VALIDATE_FILES_MAX) throw new Error(`Too many files (max ${VALIDATE_FILES_MAX}).`);
  const files: ProjectFile[] = [];
  const loaded: string[] = [];
  const rejected: NamedFileRejection[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (typeof name !== 'string' || !name.trim() || name.includes('\0')) { rejected.push({ path: String(name), reason: 'Not a valid path.' }); continue; }
    const abs = path.isAbsolute(name) ? path.resolve(name) : path.resolve(root, name);
    const rel = path.relative(root, abs).split(path.sep).join('/');
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) { rejected.push({ path: name, reason: 'Outside the source root.' }); continue; }
    if (seen.has(rel.toLowerCase())) continue;
    seen.add(rel.toLowerCase());
    if (!LOADABLE.test(rel)) { rejected.push({ path: rel, reason: 'Not a validated file type (xml, lua, json).' }); continue; }
    try {
      const real = fs.realpathSync(abs);
      const inside = path.relative(realRoot, real);
      if (inside.startsWith('..') || path.isAbsolute(inside)) { rejected.push({ path: rel, reason: 'Outside the source root.' }); continue; }
      const stat = fs.statSync(real);
      if (!stat.isFile()) { rejected.push({ path: rel, reason: 'Not a file.' }); continue; }
      if (stat.size > VALIDATE_FILE_MAX_BYTES) { rejected.push({ path: rel, reason: `File exceeds ${VALIDATE_FILE_MAX_BYTES} bytes.` }); continue; }
      const content = decodeValidationSourceText(fs.readFileSync(real));
      if (content === undefined) { rejected.push({ path: rel, reason: 'File is not readable text.' }); continue; }
      files.push({ path: rel, kind: classifyPath(rel), content });
      loaded.push(rel);
    } catch (error) {
      rejected.push({ path: rel, reason: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'File not found.' : 'File could not be read.' });
    }
  }
  const projectId = id || path.basename(root);
  return { project: { id: projectId, name: projectId, files }, loaded, rejected };
}

/** Whole-mod checks that are meaningless on a subset of files. */
function needsWholeMod(code: string | undefined): boolean {
  if (!code) return false;
  return /^project\./.test(code) && !/^project\.xml_not_wellformed$/.test(code)
    || /cross_?file|unresolved_cue|cue_ref|missing_register|missing_listener|md_lua|lua_md/i.test(code);
}

export interface NamedFileFindings {
  findings: FlatProjectDiagnostic[];
  /** Findings dropped because they need the whole mod; counted, never silently hidden. */
  skipped: { wholeModFindings: number; otherFiles: number };
}

/** Keep findings located in the named files; drop whole-mod findings and report the count. */
export function filterToNamedFiles(flat: FlatProjectDiagnostic[], loaded: string[]): NamedFileFindings {
  const named = new Set(loaded.map(file => file.toLowerCase()));
  const findings: FlatProjectDiagnostic[] = [];
  const skipped = { wholeModFindings: 0, otherFiles: 0 };
  for (const finding of flat) {
    const file = finding.filePath?.split(String.fromCharCode(92)).join('/').toLowerCase();
    if (!file || !named.has(file)) { skipped.otherFiles++; continue; }
    if (needsWholeMod(finding.code)) { skipped.wholeModFindings++; continue; }
    findings.push(finding);
  }
  return { findings, skipped };
}
