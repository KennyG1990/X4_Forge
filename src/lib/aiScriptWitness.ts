/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pure deterministic AI-script execution witness parser and log fold (#143 Phase 2C).
 * Zero `node:*`, `fs`, `fetch`, or mutable global state so both server and browser share one contract.
 */

import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { MAX_PROJECT_XML_DEPTH, SAFE_XML_ENTITY_OPTIONS } from './xmlInputLimits';

export type AiScriptWitnessKind = 'hash' | 'sha256' | 'version' | 'rev';

export interface AiScriptWitnessDeclaration {
  path: string;
  scriptName: string;
  xmlVersion: string | null;
  modId: string;
  scriptId: string;
  kind: AiScriptWitnessKind;
  token: string;
}

export type AiScriptDeclarationParseResult =
  | { status: 'declared'; declaration: AiScriptWitnessDeclaration }
  | { status: 'uninstrumented'; path: string; scriptName: string; xmlVersion: string | null }
  | { status: 'invalid'; path: string; detail: string };

export interface AiScriptWitnessFileEntry {
  path: string;
  scriptId: string;
  kind: AiScriptWitnessKind;
  expectedToken: string;
  observedToken: string | null;
  observedKind?: AiScriptWitnessKind | null;
  state: 'observed' | 'stale' | 'unobserved';
  matchedAtByte: number | null;
}

export type AiScriptWitnessStatus =
  | 'complete'
  | 'stale-witness'
  | 'awaiting-execution'
  | 'window-unavailable'
  | 'invalid-witness'
  | 'not-configured';

export interface AiScriptWitnessSummary {
  configured: boolean;
  status: AiScriptWitnessStatus;
  installedScripts: number;
  tracked: number;
  observed: number;
  stale: number;
  unobserved: number;
  advisory: string | null;
  detail?: string;
  files: AiScriptWitnessFileEntry[];
}

export interface AiScriptWitnessObservation {
  kind: AiScriptWitnessKind;
  token: string;
  matchedAtByte: number;
}

export interface AiScriptWitnessLogState {
  observations: Map<string, AiScriptWitnessObservation>;
}

const ORDERED_AI_PARSER = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  allowBooleanAttributes: true,
  parseTagValue: false,
  trimValues: false,
  maxNestedTags: MAX_PROJECT_XML_DEPTH,
  processEntities: SAFE_XML_ENTITY_OPTIONS,
});

const STRICT_WITNESS_ATTR_RE =
  /^\[FORGE-AI-SCRIPT\][ \t]+mod=([a-z0-9_.-]{1,128})[ \t]+script=([a-z0-9_./-]{1,240})[ \t]+(hash|sha256|version|rev)=([a-z0-9_.-]{1,128})$/i;

const LOG_WITNESS_LINE_RE =
  /^[ \t]*(?:(?:\[(?:Scripts|General|=ERROR=|error)\][ \t]+)?(?:\d+(?::\d+)*(?:\.\d+)?[ \t]+)?(?:\*{3}[ \t]+(?:(?:ai|md)context<[^>\r\n]{1,120}>:[ \t]+)?)?)?\[FORGE-AI-SCRIPT\][ \t]+mod=([a-z0-9_.-]{1,128})[ \t]+script=([a-z0-9_./-]{1,240})[ \t]+(hash|sha256|version|rev)=([a-z0-9_.-]{1,128})[ \t]*\r?$/i;

export function isAiScriptWitnessLogLine(line: string): boolean {
  return LOG_WITNESS_LINE_RE.test(String(line ?? ''));
}

const VALID_KINDS = new Set<string>(['hash', 'sha256', 'version', 'rev']);

type OrderedXmlEntry = Record<string, unknown>;

function normalizeRelPath(value: string): string {
  return String(value ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function isNonElementKey(key: string): boolean {
  return key === ':@' || key === '#text' || key === '#comment' || key.startsWith('?');
}

function deriveScriptIdentity(normPath: string, aiscriptName: string | null): {
  fileName: string;
  fileStem: string;
  scriptName: string;
} {
  const parts = normPath.split('/').filter(Boolean);
  const fileName = parts[parts.length - 1] ?? normPath;
  const fileStem = fileName.replace(/\.xml$/i, '');
  return {
    fileName,
    fileStem,
    scriptName: aiscriptName || fileStem,
  };
}

function unwrapSingleQuotedWitness(rawAttr: string): string | null {
  const trimmed = rawAttr.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    const inner = trimmed.slice(1, -1);
    if (inner.includes("'")) return null;
    return inner.trim();
  }
  if (trimmed.includes("'")) return null;
  return trimmed;
}

function normalizeToken(kind: AiScriptWitnessKind, token: string): string {
  return kind === 'hash' || kind === 'sha256' ? token.toLowerCase() : token;
}

function tokensEqual(
  expectedKind: AiScriptWitnessKind,
  expectedToken: string,
  observedKind: AiScriptWitnessKind,
  observedToken: string,
): boolean {
  if (expectedKind !== observedKind) return false;
  return normalizeToken(expectedKind, expectedToken) === normalizeToken(observedKind, observedToken);
}

function aliasesForDeclaration(declaration: {
  path: string;
  scriptName: string;
  scriptId?: string;
}): string[] {
  const normPath = normalizeRelPath(declaration.path);
  const { fileName, fileStem, scriptName } = deriveScriptIdentity(normPath, declaration.scriptName);
  const candidates = [normPath, fileName, fileStem, scriptName];
  if (declaration.scriptId) candidates.push(normalizeRelPath(declaration.scriptId));
  return [...new Set(candidates.map(item => item.toLowerCase()).filter(Boolean))];
}

function collectWitnessDebugTexts(
  entries: readonly OrderedXmlEntry[],
  rawTexts: string[],
): void {
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const attrs = (entry[':@'] as Record<string, unknown> | undefined) ?? undefined;
    for (const key of Object.keys(entry)) {
      if (isNonElementKey(key)) continue;
      const children = entry[key];
      if (!Array.isArray(children)) continue;
      if (key.toLowerCase() === 'debug_text' && typeof attrs?.['@_text'] === 'string') {
        if (/\[FORGE-AI-SCRIPT\]/i.test(attrs['@_text'])) {
          rawTexts.push(attrs['@_text']);
        }
      }
      collectWitnessDebugTexts(children as OrderedXmlEntry[], rawTexts);
    }
  }
}

export function extractAiScriptWitnessDeclaration(
  relativePath: string,
  xmlText: string,
  expectedModId?: string,
): AiScriptDeclarationParseResult {
  const normPath = normalizeRelPath(relativePath);
  if (typeof xmlText !== 'string' || !xmlText.trim()) {
    return { status: 'invalid', path: normPath, detail: `AI script ${normPath} is empty and cannot be verified.` };
  }
  if (XMLValidator.validate(xmlText) !== true) {
    return { status: 'invalid', path: normPath, detail: `AI script ${normPath} is not valid XML.` };
  }
  let parsed: unknown;
  try {
    parsed = ORDERED_AI_PARSER.parse(xmlText);
  } catch {
    return { status: 'invalid', path: normPath, detail: `Could not parse AI script XML in ${normPath}.` };
  }
  if (!Array.isArray(parsed)) {
    return { status: 'invalid', path: normPath, detail: `Unexpected XML structure in AI script ${normPath}.` };
  }

  let rootTag: string | null = null;
  let rootAttrs: Record<string, unknown> | undefined;
  for (const node of parsed as OrderedXmlEntry[]) {
    if (!node || typeof node !== 'object') continue;
    for (const key of Object.keys(node)) {
      if (isNonElementKey(key)) continue;
      rootTag = key.toLowerCase();
      rootAttrs = (node[':@'] as Record<string, unknown> | undefined) ?? undefined;
      break;
    }
    if (rootTag) break;
  }

  if (rootTag !== 'aiscript' && rootTag !== 'diff') {
    return {
      status: 'invalid',
      path: normPath,
      detail: `AI script ${normPath} must use an <aiscript> or <diff> root element.`,
    };
  }

  const rawScriptName = rootTag === 'aiscript' && typeof rootAttrs?.['@_name'] === 'string'
    ? rootAttrs['@_name'].trim()
    : '';
  const aiscriptName = rawScriptName || null;
  const rawXmlVersion = rootTag === 'aiscript' && typeof rootAttrs?.['@_version'] === 'string'
    ? rootAttrs['@_version'].trim()
    : '';
  const xmlVersion = rawXmlVersion || null;
  const { fileName, fileStem, scriptName } = deriveScriptIdentity(normPath, aiscriptName);

  const rawTexts: string[] = [];
  collectWitnessDebugTexts(parsed as OrderedXmlEntry[], rawTexts);
  if (rawTexts.length === 0) {
    return { status: 'uninstrumented', path: normPath, scriptName, xmlVersion };
  }

  const uniqueMarkers = new Map<string, {
    modId: string;
    scriptId: string;
    kind: AiScriptWitnessKind;
    token: string;
  }>();

  for (const rawText of rawTexts) {
    const unwrapped = unwrapSingleQuotedWitness(rawText);
    if (!unwrapped) {
      return {
        status: 'invalid',
        path: normPath,
        detail: `Dynamic or malformed [FORGE-AI-SCRIPT] declaration in ${normPath}; use a static literal attribute.`,
      };
    }
    const match = STRICT_WITNESS_ATTR_RE.exec(unwrapped);
    if (!match) {
      return {
        status: 'invalid',
        path: normPath,
        detail: `Malformed [FORGE-AI-SCRIPT] declaration in ${normPath}: "${unwrapped}".`,
      };
    }
    const [, modId, rawScriptId, rawKind, rawToken] = match;
    const scriptId = normalizeRelPath(rawScriptId);
    const kind = rawKind.toLowerCase() as AiScriptWitnessKind;
    const token = normalizeToken(kind, rawToken);
    const dedupKey = `${modId.toLowerCase()}\0${scriptId.toLowerCase()}\0${kind}\0${token}`;
    if (!uniqueMarkers.has(dedupKey)) {
      uniqueMarkers.set(dedupKey, { modId, scriptId, kind, token });
    }
  }

  if (uniqueMarkers.size > 1) {
    return {
      status: 'invalid',
      path: normPath,
      detail: `Conflicting [FORGE-AI-SCRIPT] declarations found in ${normPath}.`,
    };
  }

  const marker = [...uniqueMarkers.values()][0]!;
  if (expectedModId && marker.modId.toLowerCase() !== expectedModId.toLowerCase()) {
    return {
      status: 'invalid',
      path: normPath,
      detail: `AI script witness in ${normPath} declares mod="${marker.modId}" instead of expected "${expectedModId}".`,
    };
  }

  const acceptedIds = new Set([
    normPath.toLowerCase(),
    fileName.toLowerCase(),
    fileStem.toLowerCase(),
    scriptName.toLowerCase(),
  ]);
  if (!acceptedIds.has(marker.scriptId.toLowerCase())) {
    return {
      status: 'invalid',
      path: normPath,
      detail: `AI script witness in ${normPath} declares script="${marker.scriptId}", which does not match this script's path or name.`,
    };
  }

  if (marker.kind === 'version' && xmlVersion !== null && marker.token !== xmlVersion) {
    return {
      status: 'invalid',
      path: normPath,
      detail: `AI script witness in ${normPath} declares version=${marker.token} while <aiscript version="${xmlVersion}"> disagrees.`,
    };
  }

  return {
    status: 'declared',
    declaration: {
      path: normPath,
      scriptName,
      xmlVersion,
      modId: marker.modId,
      scriptId: marker.scriptId,
      kind: marker.kind,
      token: marker.token,
    },
  };
}

export function findAiScriptAliasCollision(declarations: readonly AiScriptWitnessDeclaration[]): string | null {
  const ownerByAlias = new Map<string, string>();
  for (const decl of declarations) {
    const canonical = decl.path.toLowerCase();
    for (const alias of aliasesForDeclaration(decl)) {
      const prior = ownerByAlias.get(alias);
      if (prior && prior !== canonical) {
        return `AI script witness alias "${alias}" collides between ${prior} and ${decl.path}.`;
      }
      ownerByAlias.set(alias, canonical);
    }
  }
  return null;
}

export function emptyAiScriptWitnessSummary(): AiScriptWitnessSummary {
  return {
    configured: false,
    status: 'not-configured',
    installedScripts: 0,
    tracked: 0,
    observed: 0,
    stale: 0,
    unobserved: 0,
    advisory: null,
    files: [],
  };
}

export function createAiScriptWitnessLogFold(
  modId: string,
  declarations: readonly AiScriptWitnessDeclaration[],
) {
  const owner = modId.toLowerCase();
  const aliasToPath = new Map<string, string | null>();
  for (const decl of declarations) {
    const canonical = decl.path.toLowerCase();
    for (const alias of aliasesForDeclaration(decl)) {
      const existing = aliasToPath.get(alias);
      if (existing !== undefined && existing !== canonical) {
        aliasToPath.set(alias, null);
      } else {
        aliasToPath.set(alias, canonical);
      }
    }
  }

  const initial = (): AiScriptWitnessLogState => ({ observations: new Map() });
  return {
    initial,
    copy: (state: AiScriptWitnessLogState): AiScriptWitnessLogState => ({
      observations: new Map(state.observations),
    }),
    line(state: AiScriptWitnessLogState, line: string, offset: number): undefined {
      const match = LOG_WITNESS_LINE_RE.exec(line);
      if (!match || match[1].toLowerCase() !== owner) return;
      const [, , rawScriptId, rawKind, rawToken] = match;
      const canonical = aliasToPath.get(normalizeRelPath(rawScriptId).toLowerCase());
      if (!canonical) return;
      const kind = rawKind.toLowerCase() as AiScriptWitnessKind;
      state.observations.set(canonical, {
        kind,
        token: normalizeToken(kind, rawToken),
        matchedAtByte: offset,
      });
    },
    gap: (_state: AiScriptWitnessLogState): AiScriptWitnessLogState => initial(),
  };
}

export function summarizeAiScriptWitness(
  installedScripts: number,
  declarations: readonly AiScriptWitnessDeclaration[],
  state: AiScriptWitnessLogState,
): AiScriptWitnessSummary {
  if (declarations.length === 0) {
    return {
      ...emptyAiScriptWitnessSummary(),
      installedScripts,
    };
  }

  let observed = 0;
  let stale = 0;
  let unobserved = 0;
  const files: AiScriptWitnessFileEntry[] = declarations.map(decl => {
    const obs = state.observations.get(decl.path.toLowerCase());
    if (!obs) {
      unobserved += 1;
      return {
        path: decl.path,
        scriptId: decl.scriptId,
        kind: decl.kind,
        expectedToken: decl.token,
        observedToken: null,
        observedKind: null,
        state: 'unobserved',
        matchedAtByte: null,
      };
    }
    if (tokensEqual(decl.kind, decl.token, obs.kind, obs.token)) {
      observed += 1;
      return {
        path: decl.path,
        scriptId: decl.scriptId,
        kind: decl.kind,
        expectedToken: decl.token,
        observedToken: obs.token,
        observedKind: obs.kind,
        state: 'observed',
        matchedAtByte: obs.matchedAtByte,
      };
    }
    stale += 1;
    return {
      path: decl.path,
      scriptId: decl.scriptId,
      kind: decl.kind,
      expectedToken: decl.token,
      observedToken: obs.token,
      observedKind: obs.kind,
      state: 'stale',
      matchedAtByte: obs.matchedAtByte,
    };
  });

  const status: AiScriptWitnessStatus =
    stale > 0
      ? 'stale-witness'
      : observed === declarations.length
        ? 'complete'
        : 'awaiting-execution';

  const advisory =
    status === 'stale-witness'
      ? `${stale} AI script(s) emitted a stale [FORGE-AI-SCRIPT] witness after deploy; save and load that save (then run /reloadui if UI Lua is present) so X4 loads the deployed aiscripts/.`
      : status === 'awaiting-execution'
        ? `${observed}/${declarations.length} instrumented AI script(s) observed after deploy; awaiting <init> witness on remaining ${unobserved} script(s).`
        : null;

  return {
    configured: true,
    status,
    installedScripts,
    tracked: declarations.length,
    observed,
    stale,
    unobserved,
    advisory,
    files,
  };
}

export function normalizeAiScriptWitness(rawValue: unknown): AiScriptWitnessSummary {
  if (!rawValue || typeof rawValue !== 'object') {
    return emptyAiScriptWitnessSummary();
  }
  const raw = rawValue as Record<string, unknown>;
  const installedScripts = typeof raw.installedScripts === 'number' && Number.isSafeInteger(raw.installedScripts) && raw.installedScripts >= 0
    ? raw.installedScripts
    : 0;
  const advisory = typeof raw.advisory === 'string' ? raw.advisory : null;
  const detail = typeof raw.detail === 'string' ? raw.detail : undefined;

  if (raw.status === 'invalid-witness') {
    return {
      configured: raw.configured !== false,
      status: 'invalid-witness',
      installedScripts,
      tracked: typeof raw.tracked === 'number' ? raw.tracked : 0,
      observed: 0,
      stale: 0,
      unobserved: typeof raw.tracked === 'number' ? raw.tracked : 0,
      advisory,
      detail: detail || 'Invalid AI script execution witness declaration.',
      files: [],
    };
  }

  if (raw.status === 'window-unavailable') {
    return {
      configured: raw.configured !== false,
      status: 'window-unavailable',
      installedScripts,
      tracked: typeof raw.tracked === 'number' ? raw.tracked : 0,
      observed: typeof raw.observed === 'number' ? raw.observed : 0,
      stale: typeof raw.stale === 'number' ? raw.stale : 0,
      unobserved: typeof raw.unobserved === 'number' ? raw.unobserved : 0,
      advisory,
      ...(detail ? { detail } : {}),
      files: [],
    };
  }

  const files: AiScriptWitnessFileEntry[] = Array.isArray(raw.files)
    ? raw.files
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item): AiScriptWitnessFileEntry => {
          const state: AiScriptWitnessFileEntry['state'] =
            item.state === 'observed' || item.state === 'stale' || item.state === 'unobserved'
              ? item.state
              : 'unobserved';
          const kind: AiScriptWitnessKind =
            typeof item.kind === 'string' && VALID_KINDS.has(item.kind)
              ? (item.kind as AiScriptWitnessKind)
              : 'hash';
          const observedKind: AiScriptWitnessKind | null =
            typeof item.observedKind === 'string' && VALID_KINDS.has(item.observedKind)
              ? (item.observedKind as AiScriptWitnessKind)
              : null;
          return {
            path: typeof item.path === 'string' ? item.path : '',
            scriptId: typeof item.scriptId === 'string' ? item.scriptId : '',
            kind,
            expectedToken: typeof item.expectedToken === 'string' ? item.expectedToken : '',
            observedToken: typeof item.observedToken === 'string' ? item.observedToken : null,
            observedKind,
            state,
            matchedAtByte: typeof item.matchedAtByte === 'number' ? item.matchedAtByte : null,
          };
        })
        .filter(item => item.path.length > 0)
    : [];

  if (raw.status === 'complete' || raw.status === 'stale-witness' || raw.status === 'awaiting-execution') {
    const tracked = typeof raw.tracked === 'number' ? raw.tracked : files.length;
    const observed = typeof raw.observed === 'number' ? raw.observed : files.filter(f => f.state === 'observed').length;
    const stale = typeof raw.stale === 'number' ? raw.stale : files.filter(f => f.state === 'stale').length;
    const unobserved = typeof raw.unobserved === 'number' ? raw.unobserved : files.filter(f => f.state === 'unobserved').length;
    const derivedStatus: AiScriptWitnessStatus =
      tracked === 0
        ? 'not-configured'
        : stale > 0
          ? 'stale-witness'
          : observed === tracked
            ? 'complete'
            : 'awaiting-execution';
    return {
      configured: tracked > 0,
      status: derivedStatus,
      installedScripts,
      tracked,
      observed,
      stale,
      unobserved,
      advisory,
      ...(detail ? { detail } : {}),
      files,
    };
  }

  return emptyAiScriptWitnessSummary();
}
