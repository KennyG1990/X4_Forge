/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pure deterministic deploy reload classifier (#143 Phase 1).
 * Inspects exact path-level deltas, Mission Director cue parent hierarchies,
 * and ui.xml Lua registrations to name the exact game reload required.
 * Zero `fs`, `fetch`, or mutable state side effects.
 */

import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { MAX_PROJECT_XML_DEPTH, SAFE_XML_ENTITY_OPTIONS } from './xmlInputLimits';

export type DeployReloadAction =
  | 'none'
  | 'reloadui'
  | 'refreshmd'
  | 'refreshai'
  | 'refreshmd_and_reloadui'
  | 'reloadui_or_restart'
  | 'savegame_load'
  | 'savegame_load_then_reloadui'
  | 'full_restart';

export type DeployReloadCommand = '/refreshmd' | '/reloadui' | '/refreshai';

export interface MdCueParentRestructure {
  filePath: string;
  cueName: string;
  previousParent: string | null;
  nextParent: string | null;
}

export interface DeployReloadChangedCounts {
  md: number;
  lua: number;
  uiXml: number;
  aiScripts: number;
  otherRuntime: number;
  nonRuntime: number;
}

export type DeployLuaRegistrationSummary =
  | { status: 'added'; addedCount: number; addedPaths: string[]; restartMayBeRequired: true }
  | { status: 'unavailable'; detail: string }
  | null;

export type MdCueComparisonResult =
  | { status: 'checked'; restructures: MdCueParentRestructure[] }
  | { status: 'unavailable'; detail: string };

export type DeployReloadAdvisory =
  | {
      status: 'classified';
      action: DeployReloadAction;
      commands: DeployReloadCommand[];
      needsSavegameLoad: boolean;
      needsExtraReloadUiAfterLoad: boolean;
      needsFullRestart: boolean;
      restartMayBeRequired: boolean;
      summary: string;
      reasons: string[];
      changedCounts: DeployReloadChangedCounts;
      cueParentRestructures: MdCueParentRestructure[];
      addedLuaRegistrations: string[];
      changedAiScripts: string[];
      unchangedAiScriptWitnesses: string[];
    }
  | {
      status: 'unavailable';
      detail: string;
    };

const ORDERED_MD_PARSER = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  allowBooleanAttributes: true,
  parseTagValue: false,
  trimValues: false,
  maxNestedTags: MAX_PROJECT_XML_DEPTH,
  processEntities: SAFE_XML_ENTITY_OPTIONS,
});

const NON_RUNTIME_EXACT = new Set([
  'readme.md',
  'changelog.md',
  'license',
  'license.md',
  'forge-lua-boot.json',
  'forge.rules.json',
  'forge.checks.json',
]);

type OrderedXmlEntry = Record<string, unknown>;

function isNonElementKey(key: string): boolean {
  return key === ':@' || key === '#text' || key === '#comment' || key.startsWith('?');
}

function walkOrderedMdNodes(
  entries: readonly OrderedXmlEntry[],
  parentContext: string | null,
  cueParents: Map<string, Set<string | null>>,
): void {
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const attrs = (entry[':@'] as Record<string, unknown> | undefined) ?? undefined;
    for (const key of Object.keys(entry)) {
      if (isNonElementKey(key)) continue;
      const children = entry[key];
      if (!Array.isArray(children)) continue;
      const tag = key.toLowerCase();
      let nextParent = parentContext;
      if (tag === 'cue') {
        const rawName = attrs?.['@_name'];
        const cueName = typeof rawName === 'string' ? rawName.trim() : '';
        if (cueName) {
          let parents = cueParents.get(cueName);
          if (!parents) {
            parents = new Set<string | null>();
            cueParents.set(cueName, parents);
          }
          parents.add(parentContext);
          nextParent = cueName;
        }
      } else if (tag === 'library') {
        const rawName = attrs?.['@_name'];
        const libName = typeof rawName === 'string' ? rawName.trim() : '';
        if (libName) {
          nextParent = `library:${libName}`;
        }
      }
      walkOrderedMdNodes(children as OrderedXmlEntry[], nextParent, cueParents);
    }
  }
}

export function extractMdCueParentMap(xmlText: string): Map<string, Set<string | null>> | 'diff' | null {
  if (typeof xmlText !== 'string' || !xmlText.trim()) return null;
  if (XMLValidator.validate(xmlText) !== true) return null;
  let parsed: unknown;
  try {
    parsed = ORDERED_MD_PARSER.parse(xmlText);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  for (const node of parsed as OrderedXmlEntry[]) {
    if (!node || typeof node !== 'object') continue;
    for (const key of Object.keys(node)) {
      if (isNonElementKey(key)) continue;
      if (key.toLowerCase() === 'diff') return 'diff';
    }
  }
  const cueParents = new Map<string, Set<string | null>>();
  walkOrderedMdNodes(parsed as OrderedXmlEntry[], null, cueParents);
  return cueParents;
}

function formatParentSignature(parents: ReadonlySet<string | null>): string {
  return [...parents]
    .map(p => (p === null ? '\0<root>' : p))
    .sort()
    .join('\x01');
}

function firstSortedParent(parents: ReadonlySet<string | null>): string | null {
  const sorted = [...parents].sort((a, b) => {
    if (a === b) return 0;
    if (a === null) return -1;
    if (b === null) return 1;
    return a.localeCompare(b);
  });
  return sorted[0] ?? null;
}

export function compareMdCueParents(
  filePath: string,
  priorXml: string,
  nextXml: string,
): MdCueComparisonResult {
  const priorMap = extractMdCueParentMap(priorXml);
  const nextMap = extractMdCueParentMap(nextXml);
  if (priorMap === null || nextMap === null) {
    return {
      status: 'unavailable',
      detail: `Could not parse MD XML in ${filePath} to verify cue hierarchy.`,
    };
  }
  if (priorMap === 'diff' || nextMap === 'diff') {
    return {
      status: 'unavailable',
      detail: `MD XML diff patch in ${filePath} cannot be verified for cue-parent stability without vanilla base.`,
    };
  }
  const restructures: MdCueParentRestructure[] = [];
  for (const [cueName, priorParents] of priorMap.entries()) {
    const nextParents = nextMap.get(cueName);
    if (!nextParents) continue;
    if (formatParentSignature(priorParents) !== formatParentSignature(nextParents)) {
      restructures.push({
        filePath,
        cueName,
        previousParent: firstSortedParent(priorParents),
        nextParent: firstSortedParent(nextParents),
      });
    }
  }
  restructures.sort((a, b) => a.cueName.localeCompare(b.cueName));
  return { status: 'checked', restructures };
}

function classifyPathRole(relativePath: string): keyof DeployReloadChangedCounts {
  const norm = relativePath.replace(/\\/g, '/').toLowerCase();
  if (NON_RUNTIME_EXACT.has(norm) || norm.startsWith('docs/')) {
    return 'nonRuntime';
  }
  if (norm === 'ui.xml') return 'uiXml';
  if (norm.endsWith('.lua')) return 'lua';
  if (/^md\/.+\.xml$/i.test(norm)) return 'md';
  if (/^aiscripts\/.+\.xml$/i.test(norm)) return 'aiScripts';
  return 'otherRuntime';
}

export interface ClassifyDeployReloadInput {
  firstInstall: boolean;
  catalogChanged: boolean;
  addedPaths: readonly string[];
  modifiedPaths: readonly string[];
  deletedPaths: readonly string[];
  luaRegistration: DeployLuaRegistrationSummary;
  mdCueComparison: MdCueComparisonResult;
  comparisonError?: string;
  unchangedAiScriptWitnesses?: readonly string[];
}

export function classifyDeployReloadAdvisory({
  firstInstall,
  catalogChanged,
  addedPaths,
  modifiedPaths,
  deletedPaths,
  luaRegistration,
  mdCueComparison,
  comparisonError,
  unchangedAiScriptWitnesses = [],
}: ClassifyDeployReloadInput): DeployReloadAdvisory {
  if (comparisonError) {
    return { status: 'unavailable', detail: comparisonError };
  }
  if (luaRegistration?.status === 'unavailable') {
    return { status: 'unavailable', detail: luaRegistration.detail };
  }
  if (mdCueComparison.status === 'unavailable') {
    return { status: 'unavailable', detail: mdCueComparison.detail };
  }

  const changedCounts: DeployReloadChangedCounts = {
    md: 0,
    lua: 0,
    uiXml: 0,
    aiScripts: 0,
    otherRuntime: 0,
    nonRuntime: 0,
  };
  let mdAddedOrDeleted = false;
  const changedAiScriptSet = new Set<string>();

  const tally = (paths: readonly string[], isAddOrDelete: boolean) => {
    for (const rel of paths) {
      const norm = rel.replace(/\\/g, '/');
      const role = classifyPathRole(norm);
      changedCounts[role] += 1;
      if (role === 'md' && isAddOrDelete) mdAddedOrDeleted = true;
      if (role === 'aiScripts') changedAiScriptSet.add(norm);
    }
  };
  tally(addedPaths, true);
  tally(modifiedPaths, false);
  tally(deletedPaths, true);

  const changedAiScripts = [...changedAiScriptSet].sort((a, b) => a.localeCompare(b));
  const unchangedWitnesses = [...new Set(unchangedAiScriptWitnesses.map(p => p.replace(/\\/g, '/')))]
    .sort((a, b) => a.localeCompare(b));
  const addedLuaRegistrations = luaRegistration?.status === 'added' ? [...luaRegistration.addedPaths] : [];
  const hasAddedLuaReg = addedLuaRegistrations.length > 0;
  const restructures = mdCueComparison.restructures;
  const reasons: string[] = [];

  if (firstInstall || catalogChanged) {
    reasons.push(
      firstInstall
        ? 'Extension is newly installed at target; X4 discovers new extension folders on a fresh game launch.'
        : 'Packed .cat/.dat catalog files changed; X4 requires a full restart to reload packed catalogs.',
    );
    return {
      status: 'classified',
      action: 'full_restart',
      commands: [],
      needsSavegameLoad: false,
      needsExtraReloadUiAfterLoad: false,
      needsFullRestart: true,
      restartMayBeRequired: true,
      summary: 'Full X4 restart required.',
      reasons,
      changedCounts,
      cueParentRestructures: restructures,
      addedLuaRegistrations,
      changedAiScripts,
      unchangedAiScriptWitnesses: unchangedWitnesses,
    };
  }

  const totalRuntime = changedCounts.md
    + changedCounts.lua
    + changedCounts.uiXml
    + changedCounts.aiScripts
    + changedCounts.otherRuntime;

  if (totalRuntime === 0) {
    reasons.push(
      changedCounts.nonRuntime > 0
        ? `Only non-runtime documentation/metadata files changed (${changedCounts.nonRuntime}); running X4 reload not required.`
        : 'Deployed bytes match the prior installed files; running X4 reload not required.',
    );
    return {
      status: 'classified',
      action: 'none',
      commands: [],
      needsSavegameLoad: false,
      needsExtraReloadUiAfterLoad: false,
      needsFullRestart: false,
      restartMayBeRequired: false,
      summary: 'No X4 reload needed (no runtime file changes).',
      reasons,
      changedCounts,
      cueParentRestructures: [],
      addedLuaRegistrations,
      changedAiScripts,
      unchangedAiScriptWitnesses: unchangedWitnesses,
    };
  }

  for (const r of restructures) {
    const prevLabel = r.previousParent ?? '<root>';
    const nextLabel = r.nextParent ?? '<root>';
    reasons.push(
      `Cue "${r.cueName}" moved parent (${prevLabel} -> ${nextLabel}) in ${r.filePath}; /refreshmd fails with "Cannot change or remove parent cue".`,
    );
  }
  if (mdAddedOrDeleted) {
    reasons.push('MD file added or removed; X4 discovers new/removed MD scripts on savegame load or restart.');
  }
  if (changedCounts.aiScripts > 0) {
    reasons.push(
      `AI script(s) changed (${changedAiScripts.join(', ')}): /refreshmd and /reloadui do not reload active AI scripts; save and load that save (then run /reloadui if this mod loads UI Lua files).`,
    );
  }
  if (unchangedWitnesses.length > 0) {
    reasons.push(
      `Modified AI script(s) kept an unchanged [FORGE-AI-SCRIPT] witness token (${unchangedWitnesses.join(', ')}); bump its hash/version/rev token so log verification can distinguish new vs stale bytes.`,
    );
  }
  if (changedCounts.otherRuntime > 0) {
    reasons.push(`Other XML/runtime files changed (${changedCounts.otherRuntime}: content/libraries/t/etc.); requires savegame load or restart.`);
  }
  if (hasAddedLuaReg) {
    reasons.push(
      `New ui.xml registration (${addedLuaRegistrations.join(', ')}): run /reloadui (a savegame load alone reuses the cached ui.xml list, so newly registered Lua files need /reloadui after loading or a full restart).`,
    );
  } else if (changedCounts.lua > 0 || changedCounts.uiXml > 0) {
    reasons.push(`UI/Lua files changed (${changedCounts.lua} .lua, ${changedCounts.uiXml} ui.xml); run /reloadui.`);
  }
  if (changedCounts.md > 0 && restructures.length === 0 && !mdAddedOrDeleted) {
    reasons.push(`Existing MD cue script(s) modified (${changedCounts.md}) with unchanged cue parents; run /refreshmd.`);
  }

  const needsSavegameLoad =
    restructures.length > 0
    || mdAddedOrDeleted
    || changedCounts.aiScripts > 0
    || changedCounts.otherRuntime > 0;
  if (needsSavegameLoad) {
    const hasUiWork = hasAddedLuaReg || changedCounts.lua > 0 || changedCounts.uiXml > 0;
    if (hasUiWork) {
      return {
        status: 'classified',
        action: 'savegame_load_then_reloadui',
        commands: ['/reloadui'],
        needsSavegameLoad: true,
        needsExtraReloadUiAfterLoad: true,
        needsFullRestart: false,
        restartMayBeRequired: hasAddedLuaReg,
        summary: 'Needs a savegame load + /reloadui after loading (MD/AI/non-MD changes require loading a savegame, and UI Lua entries do not hot-reload AI scripts or new ui.xml registrations).',
        reasons,
        changedCounts,
        cueParentRestructures: restructures,
        addedLuaRegistrations,
        changedAiScripts,
        unchangedAiScriptWitnesses: unchangedWitnesses,
      };
    }
    return {
      status: 'classified',
      action: 'savegame_load',
      commands: [],
      needsSavegameLoad: true,
      needsExtraReloadUiAfterLoad: false,
      needsFullRestart: false,
      restartMayBeRequired: false,
      summary: changedCounts.aiScripts > 0 && restructures.length === 0 && !mdAddedOrDeleted && changedCounts.otherRuntime === 0
        ? 'Needs a savegame load (/refreshmd and /reloadui do not reload active AI scripts).'
        : 'Needs a savegame load (/refreshmd cannot apply structural, AI-script, or non-MD XML changes).',
      reasons,
      changedCounts,
      cueParentRestructures: restructures,
      addedLuaRegistrations,
      changedAiScripts,
      unchangedAiScriptWitnesses: unchangedWitnesses,
    };
  }

  const commands: DeployReloadCommand[] = [];
  if (changedCounts.md > 0) commands.push('/refreshmd');
  if (hasAddedLuaReg || changedCounts.lua > 0 || changedCounts.uiXml > 0) commands.push('/reloadui');

  if (hasAddedLuaReg) {
    return {
      status: 'classified',
      action: 'reloadui_or_restart',
      commands,
      needsSavegameLoad: false,
      needsExtraReloadUiAfterLoad: true,
      needsFullRestart: false,
      restartMayBeRequired: true,
      summary: `Needs ${commands.join(' + ')} (new ui.xml Lua file added; after any savegame load run /reloadui again, or full restart if menu fails to appear).`,
      reasons,
      changedCounts,
      cueParentRestructures: restructures,
      addedLuaRegistrations,
      changedAiScripts,
      unchangedAiScriptWitnesses: unchangedWitnesses,
    };
  }

  if (changedCounts.md > 0 && (changedCounts.lua > 0 || changedCounts.uiXml > 0)) {
    return {
      status: 'classified',
      action: 'refreshmd_and_reloadui',
      commands,
      needsSavegameLoad: false,
      needsExtraReloadUiAfterLoad: false,
      needsFullRestart: false,
      restartMayBeRequired: false,
      summary: `Hot-reload with ${commands.join(' + ')}.`,
      reasons,
      changedCounts,
      cueParentRestructures: restructures,
      addedLuaRegistrations,
      changedAiScripts,
      unchangedAiScriptWitnesses: unchangedWitnesses,
    };
  }

  if (changedCounts.md > 0) {
    return {
      status: 'classified',
      action: 'refreshmd',
      commands,
      needsSavegameLoad: false,
      needsExtraReloadUiAfterLoad: false,
      needsFullRestart: false,
      restartMayBeRequired: false,
      summary: `Hot-reload with ${commands.join(' + ')}.`,
      reasons,
      changedCounts,
      cueParentRestructures: restructures,
      addedLuaRegistrations,
      changedAiScripts,
      unchangedAiScriptWitnesses: unchangedWitnesses,
    };
  }

  return {
    status: 'classified',
    action: 'reloadui',
    commands,
    needsSavegameLoad: false,
    needsExtraReloadUiAfterLoad: false,
    needsFullRestart: false,
    restartMayBeRequired: false,
    summary: `Hot-reload with ${commands.join(' + ')}.`,
    reasons,
    changedCounts,
    cueParentRestructures: restructures,
    addedLuaRegistrations,
    changedAiScripts,
    unchangedAiScriptWitnesses: unchangedWitnesses,
  };
}
