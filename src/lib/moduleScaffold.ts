/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pure module scaffold & registry preflight helper (`#165`).
 *
 * Parses declarative project registry rules (`forge.registries.json`), runs read-only
 * preflight checks naming every required registry and missing hook before gates execute,
 * generates valid starter stubs, updates `ui.xml`, `content.xml`, and `forge.checks.json`
 * (`covers`), and plans ordered Python registry hook invocations.
 * Intentionally filesystem-free (`0` raw fs calls) so callers own all disk staging/I/O.
 */

import { buildContentXml } from './extensionProject';
import { readContentManifestIdentity } from './validationEvidence';
import {
  addX4UiSourceBundleRegistration,
  buildX4MenuLuaRuntimeInventory,
  buildX4UiSourceBundle,
  type X4UiSourceBundleRegistrationFile,
} from './x4UiSourceBundle';
import {
  inspectProjectCheckProposal,
  isProjectCheckRelativeFile,
  PROJECT_CHECKS_PATH,
} from '../server/projectCheckProposal';

export const MODULE_REGISTRIES_PATH = 'forge.registries.json' as const;
export const MODULE_SCAFFOLD_SCHEMA = 'forge.module-scaffold.v1' as const;
export const MODULE_REGISTRIES_MAX_BYTES = 256 * 1024;

export type RegistryMatchMode = 'path' | 'basename' | 'stem' | 'none';

export interface ModuleRegistryHookSpec {
  script: string;
  args: string[];
  timeoutSeconds: number;
}

export interface ModuleRegistrySpec {
  id: string;
  registryFile: string;
  description?: string;
  mustContain: RegistryMatchMode;
  hook?: ModuleRegistryHookSpec;
}

export interface ModuleRegistryRule {
  id: string;
  glob: string;
  exclude: string[];
  uiXml?: boolean;
  contentXml?: boolean;
  projectChecks: string[];
  registries: ModuleRegistrySpec[];
}

export interface ParsedModuleRegistriesManifest {
  version: 1;
  rules: ModuleRegistryRule[];
}

export type ModuleRegistriesParseResult =
  | { ok: true; manifest: ParsedModuleRegistriesManifest }
  | { ok: false; error: string };

export type PreflightRequirementKind =
  | 'content-xml'
  | 'ui-xml'
  | 'project-check-covers'
  | 'project-registry';

export type PreflightRequirementStatus =
  | 'satisfied'
  | 'missing-registry-file'
  | 'missing-entry'
  | 'invalid-registry'
  | 'missing-check-definition';

export interface PreflightRequirement {
  modulePath: string;
  ruleId: string | null;
  kind: PreflightRequirementKind;
  registryId: string;
  registryFile: string;
  status: PreflightRequirementStatus;
  description: string;
  expectedToken?: string;
  hookScript?: string;
}

export interface PreflightMissingHook {
  modulePath: string;
  ruleId: string | null;
  registryId: string;
  registryFile: string;
  reason: 'missing-hook' | 'missing-hook-script';
  hookScript?: string;
  detail: string;
}

export interface ModulePreflightResult {
  manifestStatus: 'none' | 'valid' | 'invalid';
  manifestError?: string;
  modulePaths: string[];
  consistent: boolean;
  requirements: PreflightRequirement[];
  missingHooks: PreflightMissingHook[];
}

export interface PlannedFileWrite {
  path: string;
  content: string;
  action: 'created' | 'updated';
  reason: string;
}

export interface PlannedRegistryHook {
  ruleId: string;
  registryId: string;
  registryFile: string;
  description?: string;
  script: string;
  args: string[];
  resolvedArgs: string[];
  timeoutSeconds: number;
}

export type ModuleScaffoldPlanResult =
  | {
      ok: true;
      modId: string;
      addonName: string;
      modulePath: string;
      adoptExisting: boolean;
      preflightBefore: ModulePreflightResult;
      fileWrites: PlannedFileWrite[];
      hooksToRun: PlannedRegistryHook[];
    }
  | {
      ok: false;
      stage: 'input' | 'manifest' | 'preflight' | 'file-plan';
      error: string;
      preflightBefore?: ModulePreflightResult;
      missingHooks: PreflightMissingHook[];
    };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertAllowedFields(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(value).filter(key => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new Error(`${label} has unknown field(s): ${unknown.join(', ')}.`);
  }
}

function safeLiteral(value: unknown, max: number): value is string {
  // eslint-disable-next-line no-control-regex -- Reject C0/DEL control characters in manifest literals.
  return typeof value === 'string' && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
}

function escapeXmlAttr(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function normalizeScaffoldPath(rawPath: string): string {
  return String(rawPath ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/{2,}/g, '/');
}

export function isSafeModuleGlob(value: unknown): value is string {
  if (!safeLiteral(value, 256)) return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value) return false;
  if (trimmed.startsWith('/') || trimmed.endsWith('/') || /^[A-Za-z]:/.test(trimmed)) return false;
  if (/[\\<>|":]/.test(trimmed)) return false;
  const segments = trimmed.split('/');
  return segments.every(seg => Boolean(seg) && seg !== '.' && seg !== '..' && !/[ .]$/.test(seg));
}

function globToRegex(pattern: string): RegExp {
  const normalized = normalizeScaffoldPath(pattern);
  const hasSlash = normalized.includes('/');
  let re = hasSlash ? '^' : '^(?:.*/)?';
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          re += '(?:.+/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  re += '$';
  return new RegExp(re, 'i');
}

export function matchesModuleGlob(relPath: string, pattern: string): boolean {
  const normPath = normalizeScaffoldPath(relPath);
  if (!normPath) return false;
  return globToRegex(pattern).test(normPath);
}

function getFileTextCaseInsensitive(files: ReadonlyMap<string, string>, relPath: string): { path: string; content: string } | undefined {
  const exact = files.get(relPath);
  if (exact !== undefined) return { path: relPath, content: exact };
  const targetLower = relPath.toLowerCase();
  for (const [k, v] of files.entries()) {
    if (k.toLowerCase() === targetLower) return { path: k, content: v };
  }
  return undefined;
}

export function parseModuleRegistriesManifest(rawText: string): ModuleRegistriesParseResult {
  try {
    if (typeof rawText !== 'string' || !rawText.trim() || Buffer.byteLength(rawText, 'utf8') > MODULE_REGISTRIES_MAX_BYTES) {
      return { ok: false, error: 'forge.registries.json must be a readable JSON file within 256 KiB.' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
    } catch {
      return { ok: false, error: 'forge.registries.json is not valid JSON.' };
    }
    if (!isPlainObject(parsed)) {
      return { ok: false, error: 'forge.registries.json root must be a JSON object.' };
    }
    assertAllowedFields(parsed, ['version', 'rules'], MODULE_REGISTRIES_PATH);
    if (parsed.version !== 1 || !Array.isArray(parsed.rules) || parsed.rules.length < 1 || parsed.rules.length > 64) {
      throw new Error('forge.registries.json requires version: 1 and between 1 and 64 rules.');
    }

    const ruleIds = new Set<string>();
    const rules: ModuleRegistryRule[] = parsed.rules.map((rawRule, rIdx) => {
      const rLabel = `rules[${rIdx}]`;
      if (!isPlainObject(rawRule)) throw new Error(`${rLabel} must be an object.`);
      assertAllowedFields(rawRule, ['id', 'glob', 'exclude', 'uiXml', 'contentXml', 'projectChecks', 'registries'], rLabel);

      if (typeof rawRule.id !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(rawRule.id) || ruleIds.has(rawRule.id)) {
        throw new Error(`${rLabel}.id must be unique and use a lowercase identifier.`);
      }
      ruleIds.add(rawRule.id);

      if (!isSafeModuleGlob(rawRule.glob)) {
        throw new Error(`${rLabel}.glob must be a safe relative module glob.`);
      }

      const exclude: string[] = [];
      if (rawRule.exclude !== undefined) {
        if (!Array.isArray(rawRule.exclude) || rawRule.exclude.length > 64 || !rawRule.exclude.every(isSafeModuleGlob)) {
          throw new Error(`${rLabel}.exclude must be an array of at most 64 safe relative globs.`);
        }
        exclude.push(...rawRule.exclude);
      }

      let uiXml: boolean | undefined;
      if (rawRule.uiXml !== undefined) {
        if (typeof rawRule.uiXml !== 'boolean') {
          throw new Error(`${rLabel}.uiXml must be a boolean.`);
        }
        uiXml = rawRule.uiXml;
      }
      let contentXml: boolean | undefined;
      if (rawRule.contentXml !== undefined) {
        if (typeof rawRule.contentXml !== 'boolean') {
          throw new Error(`${rLabel}.contentXml must be a boolean.`);
        }
        contentXml = rawRule.contentXml;
      }

      const projectChecks: string[] = [];
      if (rawRule.projectChecks !== undefined) {
        if (!Array.isArray(rawRule.projectChecks) || rawRule.projectChecks.length > 32) {
          throw new Error(`${rLabel}.projectChecks must be an array of at most 32 check IDs.`);
        }
        const seenChecks = new Set<string>();
        for (const item of rawRule.projectChecks) {
          if (typeof item !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(item) || seenChecks.has(item)) {
            throw new Error(`${rLabel}.projectChecks entries must be unique lowercase check identifiers.`);
          }
          seenChecks.add(item);
          projectChecks.push(item);
        }
      }

      const registries: ModuleRegistrySpec[] = [];
      if (rawRule.registries !== undefined) {
        if (!Array.isArray(rawRule.registries) || rawRule.registries.length > 32) {
          throw new Error(`${rLabel}.registries must be an array of at most 32 entries.`);
        }
        const regIds = new Set<string>();
        for (let gIdx = 0; gIdx < rawRule.registries.length; gIdx += 1) {
          const rawReg = rawRule.registries[gIdx];
          const gLabel = `${rLabel}.registries[${gIdx}]`;
          if (!isPlainObject(rawReg)) throw new Error(`${gLabel} must be an object.`);
          assertAllowedFields(rawReg, ['id', 'registryFile', 'description', 'mustContain', 'hook'], gLabel);
          if (typeof rawReg.id !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(rawReg.id) || regIds.has(rawReg.id)) {
            throw new Error(`${gLabel}.id must be unique within the rule and use a lowercase identifier.`);
          }
          regIds.add(rawReg.id);

          if (!isProjectCheckRelativeFile(rawReg.registryFile)) {
            throw new Error(`${gLabel}.registryFile must be a safe relative file path.`);
          }
          let description: string | undefined;
          if (rawReg.description !== undefined) {
            if (!safeLiteral(rawReg.description, 512)) {
              throw new Error(`${gLabel}.description must be a safe single-line string within 512 chars.`);
            }
            description = rawReg.description;
          }

          let mustContain: RegistryMatchMode = 'path';
          if (rawReg.mustContain !== undefined) {
            if (rawReg.mustContain !== 'path' && rawReg.mustContain !== 'basename' && rawReg.mustContain !== 'stem' && rawReg.mustContain !== 'none') {
              throw new Error(`${gLabel}.mustContain must be one of: path, basename, stem, none.`);
            }
            mustContain = rawReg.mustContain;
          }

          let hook: ModuleRegistryHookSpec | undefined;
          if (rawReg.hook !== undefined) {
            const hLabel = `${gLabel}.hook`;
            if (!isPlainObject(rawReg.hook)) throw new Error(`${hLabel} must be an object.`);
            assertAllowedFields(rawReg.hook, ['script', 'args', 'timeoutSeconds'], hLabel);
            if (!isProjectCheckRelativeFile(rawReg.hook.script) || !/\.py$/i.test(rawReg.hook.script)) {
              throw new Error(`${hLabel}.script must be a safe relative Python (.py) file path.`);
            }
            let args: string[] = ['--module', '{module}'];
            if (rawReg.hook.args !== undefined) {
              if (!Array.isArray(rawReg.hook.args) || rawReg.hook.args.length > 64 || !rawReg.hook.args.every(a => safeLiteral(a, 1024))) {
                throw new Error(`${hLabel}.args must be an array of at most 64 safe literal strings.`);
              }
              args = [...rawReg.hook.args];
            }
            let timeoutSeconds = 60;
            if (rawReg.hook.timeoutSeconds !== undefined) {
              if (typeof rawReg.hook.timeoutSeconds !== 'number' || !Number.isInteger(rawReg.hook.timeoutSeconds) || rawReg.hook.timeoutSeconds < 1 || rawReg.hook.timeoutSeconds > 300) {
                throw new Error(`${hLabel}.timeoutSeconds must be an integer from 1 to 300.`);
              }
              timeoutSeconds = rawReg.hook.timeoutSeconds;
            }
            hook = { script: rawReg.hook.script, args, timeoutSeconds };
          }

          registries.push({
            id: rawReg.id,
            registryFile: rawReg.registryFile,
            ...(description !== undefined ? { description } : {}),
            mustContain,
            ...(hook ? { hook } : {}),
          });
        }
      }

      return {
        id: rawRule.id,
        glob: rawRule.glob,
        exclude,
        ...(uiXml !== undefined ? { uiXml } : {}),
        ...(contentXml !== undefined ? { contentXml } : {}),
        projectChecks,
        registries,
      };
    });

    return { ok: true, manifest: { version: 1, rules } };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function ruleMatchesModule(rule: ModuleRegistryRule, modulePath: string): boolean {
  if (!matchesModuleGlob(modulePath, rule.glob)) return false;
  return !rule.exclude.some(ex => matchesModuleGlob(modulePath, ex));
}

export function moduleTokens(modulePath: string, modId: string, registryFile = ''): {
  module: string;
  basename: string;
  stem: string;
  modId: string;
  registryFile: string;
} {
  const norm = normalizeScaffoldPath(modulePath);
  const slash = norm.lastIndexOf('/');
  const basename = slash >= 0 ? norm.slice(slash + 1) : norm;
  const dot = basename.lastIndexOf('.');
  const stem = dot > 0 ? basename.slice(0, dot) : basename;
  return { module: norm, basename, stem, modId, registryFile };
}

export function expandHookArgs(args: readonly string[], modulePath: string, modId: string, registryFile: string): string[] {
  const tokens = moduleTokens(modulePath, modId, registryFile);
  return args.map(arg =>
    arg
      .replace(/\{module\}/g, tokens.module)
      .replace(/\{basename\}/g, tokens.basename)
      .replace(/\{stem\}/g, tokens.stem)
      .replace(/\{modId\}/g, tokens.modId)
      .replace(/\{registryFile\}/g, tokens.registryFile),
  );
}

function safeXmlIdentifier(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[^A-Za-z_]+/, '');
  return cleaned || fallback;
}

export function defaultModuleStarterStub(modulePath: string, _modId: string): { ok: true; content: string } | { ok: false; error: string } {
  const norm = normalizeScaffoldPath(modulePath);
  const { basename, stem } = moduleTokens(norm, _modId);
  if (/\.lua$/i.test(norm)) {
    return {
      ok: true,
      content: [
        `local mod = {}`,
        ``,
        `function mod.init()`,
        `end`,
        ``,
        `return mod`,
        ``,
      ].join('\n'),
    };
  }
  if (/^md\/[^/]+\.xml$/i.test(norm)) {
    const scriptName = safeXmlIdentifier(stem, 'new_md_module');
    return {
      ok: true,
      content: [
        `<?xml version="1.0" encoding="utf-8"?>`,
        `<mdscript name="${escapeXmlAttr(scriptName)}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="md.xsd">`,
        `  <cues>`,
        `    <cue name="${escapeXmlAttr(`${scriptName}_Root`)}" instantiate="false" namespace="this">`,
        `      <conditions>`,
        `        <event_game_started />`,
        `      </conditions>`,
        `      <actions>`,
        `        <debug_text text="'Loaded ${escapeXmlAttr(basename)}'" chance="0" />`,
        `      </actions>`,
        `    </cue>`,
        `  </cues>`,
        `</mdscript>`,
        ``,
      ].join('\n'),
    };
  }
  if (/^aiscripts\/[^/]+\.xml$/i.test(norm)) {
    const scriptName = safeXmlIdentifier(stem, 'new.ai.module');
    return {
      ok: true,
      content: [
        `<?xml version="1.0" encoding="utf-8"?>`,
        `<aiscript name="${escapeXmlAttr(scriptName)}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="aiscripts.xsd">`,
        `  <params />`,
        `  <attention min="unknown">`,
        `    <actions>`,
        `      <wait exact="1ms" />`,
        `    </actions>`,
        `  </attention>`,
        `</aiscript>`,
        ``,
      ].join('\n'),
    };
  }
  if (/\.xml$/i.test(norm)) {
    return {
      ok: true,
      content: [
        `<?xml version="1.0" encoding="utf-8"?>`,
        `<diff />`,
        ``,
      ].join('\n'),
    };
  }
  return {
    ok: false,
    error: `Cannot generate starter stub for "${norm}": only .lua and .xml modules are supported with --add (use --register for an existing file).`,
  };
}

function isSubdirLuaModule(modulePath: string): boolean {
  const norm = normalizeScaffoldPath(modulePath);
  return /^[^/]+\/.+\.lua$/i.test(norm) && !norm.toLowerCase().startsWith('tools/') && !norm.toLowerCase().startsWith('tests/');
}

function tokenForMustContain(mode: RegistryMatchMode, modulePath: string, modId: string): string | undefined {
  const tokens = moduleTokens(modulePath, modId);
  switch (mode) {
    case 'path': return tokens.module;
    case 'basename': return tokens.basename;
    case 'stem': return tokens.stem;
    case 'none': return undefined;
  }
}

export function preflightModuleRegistries(input: {
  modId: string;
  modulePaths: readonly string[];
  files: ReadonlyMap<string, string>;
}): ModulePreflightResult {
  const modulePaths = input.modulePaths.map(normalizeScaffoldPath).filter(Boolean);
  const manifestEntry = getFileTextCaseInsensitive(input.files, MODULE_REGISTRIES_PATH);
  let manifestStatus: 'none' | 'valid' | 'invalid' = 'none';
  let manifestError: string | undefined;
  let parsedManifest: ParsedModuleRegistriesManifest | undefined;

  if (manifestEntry) {
    const parsed = parseModuleRegistriesManifest(manifestEntry.content);
    if (parsed.ok === true) {
      manifestStatus = 'valid';
      parsedManifest = parsed.manifest;
    } else {
      manifestStatus = 'invalid';
      manifestError = parsed.error;
    }
  }

  const requirements: PreflightRequirement[] = [];
  const missingHooks: PreflightMissingHook[] = [];

  if (manifestStatus === 'invalid') {
    return {
      manifestStatus,
      manifestError,
      modulePaths,
      consistent: false,
      requirements,
      missingHooks,
    };
  }

  const contentEntry = getFileTextCaseInsensitive(input.files, 'content.xml');
  const contentIdentity = contentEntry ? readContentManifestIdentity(contentEntry.content) : null;
  const uiEntry = getFileTextCaseInsensitive(input.files, 'ui.xml');
  const checksEntry = getFileTextCaseInsensitive(input.files, PROJECT_CHECKS_PATH);
  const luaInputs: X4UiSourceBundleRegistrationFile[] = [];
  for (const [p, content] of input.files.entries()) {
    if (/\.lua$/i.test(p)) luaInputs.push({ path: p, text: content });
  }
  const uiInventory = uiEntry
    ? buildX4MenuLuaRuntimeInventory({ uiXml: uiEntry.content, luaFiles: luaInputs })
    : undefined;
  const checksInspection = checksEntry
    ? inspectProjectCheckProposal([{ path: PROJECT_CHECKS_PATH, kind: 'other', content: checksEntry.content }])
    : undefined;

  for (const modulePath of modulePaths) {
    const matchedRules = parsedManifest
      ? parsedManifest.rules.filter(rule => ruleMatchesModule(rule, modulePath))
      : [];

    const requiresContentXml = matchedRules.length > 0
      ? matchedRules.some(rule => rule.contentXml !== false)
      : true;
    const requiresUiXml = matchedRules.length > 0
      ? matchedRules.some(rule => (rule.uiXml ?? isSubdirLuaModule(modulePath)))
      : isSubdirLuaModule(modulePath);

    if (requiresContentXml) {
      let status: PreflightRequirementStatus = 'satisfied';
      if (!contentEntry) status = 'missing-registry-file';
      else if (!contentIdentity) status = 'invalid-registry';
      requirements.push({
        modulePath,
        ruleId: matchedRules[0]?.id ?? null,
        kind: 'content-xml',
        registryId: 'content.xml',
        registryFile: 'content.xml',
        status,
        description: 'Valid root content.xml extension manifest',
      });
    }

    if (requiresUiXml) {
      let status: PreflightRequirementStatus = 'missing-entry';
      if (!uiEntry) {
        status = 'missing-registry-file';
      } else if (uiInventory) {
        if (uiInventory.manifestStatus === 'invalid') {
          status = 'invalid-registry';
        } else {
          const targetKey = normalizeScaffoldPath(modulePath).toLowerCase();
          const hit = uiInventory.registrations.find(reg => (reg.lookupKey || '').toLowerCase() === targetKey);
          status = hit && (hit.resolution === 'resolved' || hit.resolution === 'missing-file')
            ? 'satisfied'
            : 'missing-entry';
        }
      }
      requirements.push({
        modulePath,
        ruleId: matchedRules.find(r => (r.uiXml ?? isSubdirLuaModule(modulePath)))?.id ?? null,
        kind: 'ui-xml',
        registryId: 'ui.xml',
        registryFile: 'ui.xml',
        status,
        description: 'ui.xml <environment type="menus"><file name="..." /></environment> registration',
        expectedToken: modulePath,
      });
    }

    const checkSeen = new Set<string>();
    for (const rule of matchedRules) {
      for (const checkId of rule.projectChecks) {
        if (checkSeen.has(checkId)) continue;
        checkSeen.add(checkId);
        let status: PreflightRequirementStatus = 'satisfied';
        let checkScript: string | undefined;
        if (!checksEntry) {
          status = 'missing-registry-file';
        } else if (!checksInspection || checksInspection.status === 'invalid') {
          status = 'invalid-registry';
        } else {
          const check = checksInspection.checks.find(c => c.id === checkId);
          if (!check) {
            status = 'missing-check-definition';
            missingHooks.push({
              modulePath,
              ruleId: rule.id,
              registryId: checkId,
              registryFile: PROJECT_CHECKS_PATH,
              reason: 'missing-hook',
              detail: `forge.registries.json rule "${rule.id}" references forge.checks.json check "${checkId}", which is not defined.`,
            });
          } else {
            checkScript = check.script;
            if (!getFileTextCaseInsensitive(input.files, check.script)) {
              missingHooks.push({
                modulePath,
                ruleId: rule.id,
                registryId: checkId,
                registryFile: PROJECT_CHECKS_PATH,
                reason: 'missing-hook-script',
                hookScript: check.script,
                detail: `forge.checks.json check "${checkId}" references missing script "${check.script}".`,
              });
            }
            const coversHas = check.covers.some(c => normalizeScaffoldPath(c).toLowerCase() === modulePath.toLowerCase());
            if (!coversHas) status = 'missing-entry';
          }
        }

        requirements.push({
          modulePath,
          ruleId: rule.id,
          kind: 'project-check-covers',
          registryId: `forge.checks:${checkId}`,
          registryFile: PROJECT_CHECKS_PATH,
          status,
          description: `forge.checks.json "${checkId}" covers list`,
          expectedToken: modulePath,
          ...(checkScript ? { hookScript: checkScript } : {}),
        });
      }

      for (const reg of rule.registries) {
        const regEntry = getFileTextCaseInsensitive(input.files, reg.registryFile);
        const token = tokenForMustContain(reg.mustContain, modulePath, input.modId);
        let status: PreflightRequirementStatus = 'satisfied';
        if (!regEntry) {
          status = 'missing-registry-file';
        } else if (token !== undefined && !regEntry.content.includes(token)) {
          status = 'missing-entry';
        }

        if (reg.hook) {
          if (!getFileTextCaseInsensitive(input.files, reg.hook.script)) {
            missingHooks.push({
              modulePath,
              ruleId: rule.id,
              registryId: reg.id,
              registryFile: reg.registryFile,
              reason: 'missing-hook-script',
              hookScript: reg.hook.script,
              detail: `Registry "${reg.id}" (${reg.registryFile}) in rule "${rule.id}" points to missing hook script "${reg.hook.script}".`,
            });
          }
        } else if (status !== 'satisfied') {
          missingHooks.push({
            modulePath,
            ruleId: rule.id,
            registryId: reg.id,
            registryFile: reg.registryFile,
            reason: 'missing-hook',
            detail: `Registry "${reg.id}" (${reg.registryFile}) in rule "${rule.id}" is ${status} and declares no hook to update it.`,
          });
        }

        requirements.push({
          modulePath,
          ruleId: rule.id,
          kind: 'project-registry',
          registryId: reg.id,
          registryFile: reg.registryFile,
          status,
          description: reg.description || `${reg.id} (${reg.registryFile})`,
          ...(token !== undefined ? { expectedToken: token } : {}),
          ...(reg.hook ? { hookScript: reg.hook.script } : {}),
        });
      }
    }
  }

  const consistent = missingHooks.length === 0
    && requirements.every(req => req.status === 'satisfied');

  return {
    manifestStatus,
    modulePaths,
    consistent,
    requirements,
    missingHooks,
  };
}

export function ensureProjectCheckCoverageEntry(
  rawChecksJson: string,
  modulePath: string,
  requiredCheckIds: readonly string[],
): { ok: true; content: string; changed: boolean } | { ok: false; error: string } {
  const inspection = inspectProjectCheckProposal([{ path: PROJECT_CHECKS_PATH, kind: 'other', content: rawChecksJson }]);
  if (!inspection) {
    return { ok: false, error: 'forge.checks.json is missing.' };
  }
  if (inspection.status === 'invalid') {
    return { ok: false, error: inspection.error };
  }
  const parsed = JSON.parse(rawChecksJson.replace(/^\uFEFF/, '')) as {
    version: number;
    maxParallelChecks?: number;
    checks: Array<Record<string, unknown>>;
  };
  const normModule = normalizeScaffoldPath(modulePath);
  let changed = false;

  for (const checkId of requiredCheckIds) {
    const entry = parsed.checks.find(c => c.id === checkId);
    if (!entry) {
      return { ok: false, error: `forge.checks.json does not define declared check "${checkId}".` };
    }
    const existingCovers = Array.isArray(entry.covers) ? [...entry.covers.map(String)] : [];
    const alreadyCovered = existingCovers.some(c => normalizeScaffoldPath(c).toLowerCase() === normModule.toLowerCase());
    if (!alreadyCovered) {
      existingCovers.push(normModule);
      entry.covers = existingCovers;
      changed = true;
    }
  }

  if (!changed) {
    return { ok: true, content: rawChecksJson, changed: false };
  }
  const nextJson = JSON.stringify(parsed, null, 2) + '\n';
  const recheck = inspectProjectCheckProposal([{ path: PROJECT_CHECKS_PATH, kind: 'other', content: nextJson }]);
  if (!recheck || recheck.status !== 'proposed') {
    return {
      ok: false,
      error: recheck?.status === 'invalid' ? recheck.error : 'Updated forge.checks.json failed schema validation.',
    };
  }
  return { ok: true, content: nextJson, changed: true };
}

export function registerLuaInUiXml(input: {
  existingUiXml?: string;
  existingFiles: ReadonlyMap<string, string>;
  modulePath: string;
  moduleText: string;
  addonName: string;
}): { ok: true; content: string; action: 'created' | 'updated' | 'unchanged' } | { ok: false; error: string } {
  const normModule = normalizeScaffoldPath(input.modulePath);
  if (input.existingUiXml === undefined) {
    const createdXml = [
      `<?xml version="1.0" encoding="utf-8"?>`,
      `<addon name="${escapeXmlAttr(input.addonName)}">`,
      `  <environment type="menus">`,
      `    <file name="${escapeXmlAttr(normModule)}" />`,
      `  </environment>`,
      `</addon>`,
      ``,
    ].join('\n');
    const bundle = buildX4UiSourceBundle({
      uiXml: createdXml,
      luaFiles: [{ path: normModule, text: input.moduleText }],
    });
    if (!bundle.xml.parsed) {
      return { ok: false, error: 'Generated ui.xml failed XML validation.' };
    }
    return { ok: true, content: createdXml, action: 'created' };
  }

  const allLua: X4UiSourceBundleRegistrationFile[] = [];
  const otherLua: X4UiSourceBundleRegistrationFile[] = [];
  for (const [p, content] of input.existingFiles.entries()) {
    if (!/\.lua$/i.test(p)) continue;
    allLua.push({ path: p, text: content });
    if (normalizeScaffoldPath(p).toLowerCase() !== normModule.toLowerCase()) {
      otherLua.push({ path: p, text: content });
    }
  }
  if (!allLua.some(f => normalizeScaffoldPath(f.path).toLowerCase() === normModule.toLowerCase())) {
    allLua.push({ path: normModule, text: input.moduleText });
  }

  const inventory = buildX4MenuLuaRuntimeInventory({ uiXml: input.existingUiXml, luaFiles: allLua });
  if (inventory.manifestStatus === 'invalid') {
    return { ok: false, error: 'Existing ui.xml is invalid and cannot be safely edited.' };
  }
  const existingReg = inventory.registrations.find(
    r => (r.lookupKey || '').toLowerCase() === normModule.toLowerCase(),
  );
  if (existingReg && existingReg.resolution === 'resolved') {
    return { ok: true, content: input.existingUiXml, action: 'unchanged' };
  }

  const bundle = buildX4UiSourceBundle({ uiXml: input.existingUiXml, luaFiles: otherLua });
  const result = addX4UiSourceBundleRegistration(bundle, { path: normModule, text: input.moduleText });
  if (!result.accepted) {
    return { ok: false, error: `ui.xml registration refused (${result.reason}): ${result.detail}` };
  }
  return { ok: true, content: result.bundle.uiXml, action: 'updated' };
}

export function planModuleScaffoldMutations(input: {
  modId: string;
  addonName?: string;
  modulePath: string;
  adoptExisting?: boolean;
  files: ReadonlyMap<string, string>;
}): ModuleScaffoldPlanResult {
  const adoptExisting = Boolean(input.adoptExisting);
  const rawModulePath = normalizeScaffoldPath(input.modulePath);
  if (!rawModulePath || !isProjectCheckRelativeFile(rawModulePath)) {
    return {
      ok: false,
      stage: 'input',
      error: `Invalid module path "${input.modulePath}": must be a safe relative path without traversal or backslashes.`,
      missingHooks: [],
    };
  }

  const existingModule = getFileTextCaseInsensitive(input.files, rawModulePath);
  if (!adoptExisting && existingModule) {
    return {
      ok: false,
      stage: 'input',
      error: `Module "${rawModulePath}" already exists on disk. Use --register to adopt an existing module without overwriting it.`,
      missingHooks: [],
    };
  }
  if (adoptExisting && !existingModule) {
    return {
      ok: false,
      stage: 'input',
      error: `Module "${rawModulePath}" does not exist on disk. Use --add to create a new module stub and register it.`,
      missingHooks: [],
    };
  }

  let moduleText: string;
  if (existingModule) {
    moduleText = existingModule.content;
  } else {
    const stub = defaultModuleStarterStub(rawModulePath, input.modId);
    if (stub.ok === false) {
      return { ok: false, stage: 'input', error: stub.error, missingHooks: [] };
    }
    moduleText = stub.content;
  }

  const simulatedFiles = new Map(input.files);
  simulatedFiles.set(rawModulePath, moduleText);

  const preflightBefore = preflightModuleRegistries({
    modId: input.modId,
    modulePaths: [rawModulePath],
    files: simulatedFiles,
  });

  if (preflightBefore.manifestStatus === 'invalid') {
    return {
      ok: false,
      stage: 'manifest',
      error: preflightBefore.manifestError || 'forge.registries.json is invalid.',
      preflightBefore,
      missingHooks: [],
    };
  }

  // Name every missing hook before any write or project gate executes (#165).
  if (preflightBefore.missingHooks.length > 0) {
    const summary = preflightBefore.missingHooks
      .map(h => `${h.registryId}${h.hookScript ? ` (${h.hookScript})` : ''}: ${h.detail}`)
      .join('; ');
    return {
      ok: false,
      stage: 'preflight',
      error: `Preflight halted before gates — missing registry hook(s): ${summary}`,
      preflightBefore,
      missingHooks: preflightBefore.missingHooks,
    };
  }

  const manifestEntry = getFileTextCaseInsensitive(input.files, MODULE_REGISTRIES_PATH);
  const parsedManifest = manifestEntry ? parseModuleRegistriesManifest(manifestEntry.content) : undefined;
  const matchedRules = parsedManifest && parsedManifest.ok
    ? parsedManifest.manifest.rules.filter(rule => ruleMatchesModule(rule, rawModulePath))
    : [];

  const fileWrites: PlannedFileWrite[] = [];
  if (!adoptExisting) {
    fileWrites.push({
      path: rawModulePath,
      content: moduleText,
      action: 'created',
      reason: 'Create starter module source',
    });
  }

  const needsContentXml = matchedRules.length > 0
    ? matchedRules.some(rule => rule.contentXml !== false)
    : true;
  if (needsContentXml) {
    const contentEntry = getFileTextCaseInsensitive(input.files, 'content.xml');
    if (!contentEntry) {
      fileWrites.push({
        path: 'content.xml',
        content: buildContentXml({ id: input.modId, name: input.modId }),
        action: 'created',
        reason: 'Create missing root content.xml extension manifest',
      });
    } else if (!readContentManifestIdentity(contentEntry.content)) {
      return {
        ok: false,
        stage: 'file-plan',
        error: 'Existing content.xml is malformed or missing an extension id.',
        preflightBefore,
        missingHooks: [],
      };
    }
  }

  const addonName = input.addonName?.trim() || input.modId;
  const needsUiXml = matchedRules.length > 0
    ? matchedRules.some(rule => (rule.uiXml ?? isSubdirLuaModule(rawModulePath)))
    : isSubdirLuaModule(rawModulePath);
  if (needsUiXml) {
    const uiEntry = getFileTextCaseInsensitive(input.files, 'ui.xml');
    const uiUpdate = registerLuaInUiXml({
      existingUiXml: uiEntry?.content,
      existingFiles: input.files,
      modulePath: rawModulePath,
      moduleText,
      addonName,
    });
    if (uiUpdate.ok === false) {
      return {
        ok: false,
        stage: 'file-plan',
        error: uiUpdate.error,
        preflightBefore,
        missingHooks: [],
      };
    }
    if (uiUpdate.action !== 'unchanged') {
      fileWrites.push({
        path: uiEntry?.path ?? 'ui.xml',
        content: uiUpdate.content,
        action: uiUpdate.action,
        reason: 'Register Lua menu file in ui.xml',
      });
    }
  }

  const requiredChecks = [...new Set(matchedRules.flatMap(r => r.projectChecks))];
  if (requiredChecks.length > 0) {
    const checksEntry = getFileTextCaseInsensitive(input.files, PROJECT_CHECKS_PATH);
    if (!checksEntry) {
      return {
        ok: false,
        stage: 'file-plan',
        error: `Declared projectChecks (${requiredChecks.join(', ')}) require root forge.checks.json, which is missing.`,
        preflightBefore,
        missingHooks: [],
      };
    }
    const checkUpdate = ensureProjectCheckCoverageEntry(checksEntry.content, rawModulePath, requiredChecks);
    if (checkUpdate.ok === false) {
      return {
        ok: false,
        stage: 'file-plan',
        error: checkUpdate.error,
        preflightBefore,
        missingHooks: [],
      };
    }
    if (checkUpdate.changed) {
      fileWrites.push({
        path: checksEntry.path,
        content: checkUpdate.content,
        action: 'updated',
        reason: `Add ${rawModulePath} to forge.checks.json covers list(s): ${requiredChecks.join(', ')}`,
      });
    }
  }

  const hooksToRun: PlannedRegistryHook[] = [];
  const seenHookKeys = new Set<string>();
  for (const rule of matchedRules) {
    for (const reg of rule.registries) {
      if (!reg.hook) continue;
      const resolvedArgs = expandHookArgs(reg.hook.args, rawModulePath, input.modId, reg.registryFile);
      const dedupeKey = `${reg.hook.script}\0${reg.registryFile}\0${resolvedArgs.join('\0')}`;
      if (seenHookKeys.has(dedupeKey)) continue;
      seenHookKeys.add(dedupeKey);
      hooksToRun.push({
        ruleId: rule.id,
        registryId: reg.id,
        registryFile: reg.registryFile,
        ...(reg.description ? { description: reg.description } : {}),
        script: reg.hook.script,
        args: reg.hook.args,
        resolvedArgs,
        timeoutSeconds: reg.hook.timeoutSeconds,
      });
    }
  }

  return {
    ok: true,
    modId: input.modId,
    addonName,
    modulePath: rawModulePath,
    adoptExisting,
    preflightBefore,
    fileWrites,
    hooksToRun,
  };
}
