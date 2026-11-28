/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * UI-P8A — Pure TypeScript mirror contract & portability / 3-tier promotion /
 * deprecation-matcher / Git-JSON snapshot merge engine for the Shared SQLite WAL
 * Pattern & Optimization Library (`crates/x4-serve/src/patterns.rs`).
 *
 * Strictly browser-safe: zero `fs`, `path`, `child_process`, or `sqlite` calls.
 */

import { generateMDXML } from '../types';
import { LUA_SNIPPETS } from './luaSnippets';
import { MOD_PATTERNS, buildPatternWorkspace } from './modPatterns';

export const PATTERN_SNAPSHOT_SCHEMA = 'x4forge.pattern-library.v1' as const;

export const PATTERN_DOMAINS = [
  'md',
  'aiscript',
  'lua',
  'xmlpatch',
  'wares',
  'jobs',
] as const;
export type PatternDomain = (typeof PATTERN_DOMAINS)[number];

export const PATTERN_STATUSES = [
  'draft',
  'verified_static',
  'proven_in_game',
  'canonical',
  'superseded',
] as const;
export type PatternStatus = (typeof PATTERN_STATUSES)[number];

export interface PatternRecord {
  id: string;
  domain: PatternDomain;
  title: string;
  intentSignature: string;
  status: PatternStatus;
  version: number;
  supersededBy?: string | null;
  snippetBody: string;
  antiPatternBody: string;
  rationale: string;
  provenance: Record<string, unknown>;
  createdBy: string;
  updatedAt: string;
}

export interface PatternRevision {
  revisionId: string;
  patternId: string;
  diffSummary: string;
  previousStatus: PatternStatus | 'none';
  nextStatus: PatternStatus;
  previousSupersededBy?: string | null;
  nextSupersededBy?: string | null;
  actor: string;
  createdAt: string;
}

export interface PatternReceipt {
  receiptId: string;
  patternId: string;
  modId: string;
  sourceHash: string;
  staticClean: boolean;
  gameSessionId: string;
  debugLogClean: boolean;
  portable: boolean;
  verifiedAt: string;
}

export interface PatternMetric {
  metricId: string;
  patternId: string;
  pitfallCount: number;
  pollingTimerCount: number;
  runtimeCostMs: number;
  measuredAt: string;
}

export interface PatternSnapshotV1 {
  schemaVersion: typeof PATTERN_SNAPSHOT_SCHEMA;
  exportedAt: string;
  patterns: PatternRecord[];
  revisions: PatternRevision[];
  receipts: PatternReceipt[];
  metrics: PatternMetric[];
}

export interface PortabilityResult {
  portable: boolean;
  violations: string[];
}

export interface PromotionDecision {
  nextStatus: PatternStatus;
  promoted: boolean;
  supersedesIncumbent: boolean;
  blockedReasons: string[];
  portability: PortabilityResult;
}

export interface DeprecatedPatternMatch {
  supersededPatternId: string;
  supersededTitle: string;
  matchedText: string;
  matchedSource: 'antiPatternBody' | 'snippetBody';
  canonicalPatternId: string | null;
  canonicalTitle: string | null;
  rationale: string;
}

const VALID_DOMAIN_SET = new Set<string>(PATTERN_DOMAINS);
const VALID_STATUS_SET = new Set<string>(PATTERN_STATUSES);

const INTENT_BY_BUILTIN_MD_ID: Record<string, string> = {
  kill_capture_group: 'md.group.kill_listener',
  order_dispatch: 'md.ship.create_order',
  station_shortage_read: 'md.economy.station_shortage',
  relation_eligibility: 'md.diplomacy.relation_eligibility',
};

const ANTI_PATTERN_BY_BUILTIN_MD_ID: Record<string, string> = {
  kill_capture_group: 'check_all checking player.ship.exists with checkinterval polling',
};

export function isValidPatternId(id: string): boolean {
  return /^[A-Za-z0-9_.-]{1,128}$/.test(id);
}

export function isValidPatternDomain(domain: string): domain is PatternDomain {
  return VALID_DOMAIN_SET.has(domain);
}

export function isValidPatternStatus(status: string): status is PatternStatus {
  return VALID_STATUS_SET.has(status);
}

export function patternStatusRank(status: PatternStatus): number {
  switch (status) {
    case 'canonical':
      return 0;
    case 'proven_in_game':
      return 1;
    case 'verified_static':
      return 2;
    case 'draft':
      return 3;
    case 'superseded':
      return 4;
  }
}

/**
 * Consolidates existing hardcoded `MOD_PATTERNS` + `LUA_SNIPPETS` into canonical
 * `PatternRecord` seeds without duplicating source arrays.
 */
export function buildBuiltinSeedPatterns(): PatternRecord[] {
  const mdSeeds: PatternRecord[] = MOD_PATTERNS.map((p) => ({
    id: p.id,
    domain: 'md',
    title: p.title,
    intentSignature: INTENT_BY_BUILTIN_MD_ID[p.id] ?? `md.pattern.${p.id}`,
    status: 'canonical',
    version: 1,
    supersededBy: null,
    snippetBody: generateMDXML(buildPatternWorkspace(p.id)),
    antiPatternBody: ANTI_PATTERN_BY_BUILTIN_MD_ID[p.id] ?? '',
    rationale: p.blurb,
    provenance: {
      provenMod: p.provenance.provenMod,
      file: p.provenance.file,
      note: p.provenance.note,
    },
    createdBy: 'builtin',
    updatedAt: '2026-07-11T00:00:00Z',
  }));

  const luaSeeds: PatternRecord[] = LUA_SNIPPETS.map((s) => ({
    id: `lua_${s.id}`,
    domain: 'lua',
    title: s.title,
    intentSignature: `lua.${s.category}.${s.id}`,
    status: 'canonical',
    version: 1,
    supersededBy: null,
    snippetBody: s.lua,
    antiPatternBody: '',
    rationale: s.description,
    provenance: {
      category: s.category,
      placeholders: [...s.placeholders],
    },
    createdBy: 'builtin',
    updatedAt: '2026-07-11T00:00:00Z',
  }));

  return [...mdSeeds, ...luaSeeds];
}

function isIdentBoundaryChar(ch: string | undefined): boolean {
  if (!ch) return true;
  return !/[A-Za-z0-9_]/.test(ch);
}

function containsTokenPrefix(haystackLower: string, prefixLower: string): boolean {
  if (!prefixLower) return false;
  let start = 0;
  while (start < haystackLower.length) {
    const idx = haystackLower.indexOf(prefixLower, start);
    if (idx === -1) return false;
    const prev = idx > 0 ? haystackLower[idx - 1] : undefined;
    if (isIdentBoundaryChar(prev)) return true;
    start = idx + Math.max(1, prefixLower.length);
  }
  return false;
}

function normalizeAllowedToken(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower.startsWith('global.$')) return lower.slice('global.$'.length);
  if (lower.startsWith('md.')) return lower.slice('md.'.length);
  if (lower.startsWith('$')) return lower.slice(1);
  return lower;
}

export function checkPatternPortability(
  snippetBody: string,
  modId = '',
  allowedModGlobals: readonly string[] = [],
): PortabilityResult {
  const violations: string[] = [];

  for (let i = 0; i < snippetBody.length - 2; i++) {
    const ch = snippetBody[i];
    if (
      /[A-Za-z]/.test(ch)
      && snippetBody[i + 1] === ':'
      && (snippetBody[i + 2] === '\\' || snippetBody[i + 2] === '/')
      && isIdentBoundaryChar(i > 0 ? snippetBody[i - 1] : undefined)
    ) {
      violations.push('snippet contains an absolute local filesystem path');
      break;
    }
  }
  if (!violations.length) {
    for (const prefix of ['/Users/', '/home/']) {
      let idx = snippetBody.indexOf(prefix);
      while (idx !== -1) {
        if (isIdentBoundaryChar(idx > 0 ? snippetBody[idx - 1] : undefined)) {
          violations.push('snippet contains an absolute local filesystem path');
          break;
        }
        idx = snippetBody.indexOf(prefix, idx + prefix.length);
      }
      if (violations.length) break;
    }
  }

  const allowedNorm = allowedModGlobals
    .map(normalizeAllowedToken)
    .filter(Boolean);
  const lower = snippetBody.toLowerCase();
  const stems = ['ailive'];
  const modStem = normalizeAllowedToken(modId);
  if (modStem && modStem !== 'ailive') {
    stems.push(modStem);
  }

  for (const stem of stems) {
    if (allowedNorm.some(a => a === stem || a.startsWith(stem))) {
      continue;
    }
    const forms = [`$${stem}`, `md.${stem}`, `global.$${stem}`];
    if (forms.some(f => containsTokenPrefix(lower, f))) {
      violations.push(
        `snippet references mod-private global/namespace '${stem}' not declared in allowedModGlobals`,
      );
    }
  }

  return {
    portable: violations.length === 0,
    violations,
  };
}

export function isStrictMetricWin(
  candidate: Pick<PatternMetric, 'pitfallCount' | 'pollingTimerCount' | 'runtimeCostMs'>,
  incumbent: Pick<PatternMetric, 'pitfallCount' | 'pollingTimerCount' | 'runtimeCostMs'>,
): boolean {
  const noRegression = candidate.pitfallCount <= incumbent.pitfallCount
    && candidate.pollingTimerCount <= incumbent.pollingTimerCount
    && candidate.runtimeCostMs <= incumbent.runtimeCostMs + 1e-9;
  const strictImprovement = candidate.pitfallCount < incumbent.pitfallCount
    || candidate.pollingTimerCount < incumbent.pollingTimerCount
    || candidate.runtimeCostMs + 1e-9 < incumbent.runtimeCostMs;
  return noRegression && strictImprovement;
}

export function evaluatePatternPromotion(
  candidate: PatternRecord,
  receipt: Pick<PatternReceipt, 'modId' | 'sourceHash' | 'staticClean' | 'gameSessionId' | 'debugLogClean' | 'portable'>,
  metric: Pick<PatternMetric, 'pitfallCount' | 'pollingTimerCount' | 'runtimeCostMs'> | null | undefined,
  incumbent: PatternRecord | null | undefined,
  incumbentMetric: Pick<PatternMetric, 'pitfallCount' | 'pollingTimerCount' | 'runtimeCostMs'> | null | undefined,
  allowedModGlobals: readonly string[] = [],
): PromotionDecision {
  const portability = checkPatternPortability(
    candidate.snippetBody,
    receipt.modId,
    allowedModGlobals,
  );
  const effectivePortable = Boolean(receipt.portable) && portability.portable;
  const blockedReasons: string[] = [];

  if (!receipt.staticClean) blockedReasons.push('staticClean is false');
  if (!receipt.gameSessionId.trim()) blockedReasons.push('gameSessionId is empty');
  if (!receipt.sourceHash.trim()) blockedReasons.push('sourceHash is empty');
  if (!receipt.debugLogClean) blockedReasons.push('debugLogClean is false');
  if (!receipt.portable) blockedReasons.push('caller flagged receipt portable=false');
  blockedReasons.push(...portability.violations);

  const tier1Ok = Boolean(receipt.staticClean);
  const tier2Ok = tier1Ok
    && receipt.gameSessionId.trim().length > 0
    && receipt.sourceHash.trim().length > 0
    && Boolean(receipt.debugLogClean)
    && effectivePortable;

  let nextStatus: PatternStatus = candidate.status;
  let supersedesIncumbent = false;

  if (candidate.status === 'superseded') {
    blockedReasons.push('pattern is superseded; revert before re-promoting');
    return {
      nextStatus,
      promoted: false,
      supersedesIncumbent: false,
      blockedReasons,
      portability,
    };
  }

  if (tier2Ok) {
    if (candidate.status === 'canonical') {
      nextStatus = 'canonical';
    } else if (!incumbent || incumbent.id === candidate.id) {
      nextStatus = 'canonical';
    } else if (!metric) {
      blockedReasons.push('metrics required to supersede existing canonical incumbent');
      if (patternStatusRank('proven_in_game') < patternStatusRank(candidate.status)) {
        nextStatus = 'proven_in_game';
      }
    } else if (incumbentMetric) {
      if (isStrictMetricWin(metric, incumbentMetric)) {
        nextStatus = 'canonical';
        supersedesIncumbent = true;
      } else {
        blockedReasons.push(
          `metrics did not strictly improve over canonical incumbent '${incumbent.id}' without regression`,
        );
        if (patternStatusRank('proven_in_game') < patternStatusRank(candidate.status)) {
          nextStatus = 'proven_in_game';
        }
      }
    } else if (metric.pitfallCount === 0) {
      nextStatus = 'canonical';
      supersedesIncumbent = true;
    } else {
      blockedReasons.push(
        `candidate pitfallCount (${metric.pitfallCount}) > 0 cannot supersede baseline incumbent '${incumbent.id}'`,
      );
      if (patternStatusRank('proven_in_game') < patternStatusRank(candidate.status)) {
        nextStatus = 'proven_in_game';
      }
    }
  } else if (tier1Ok && patternStatusRank('verified_static') < patternStatusRank(candidate.status)) {
    nextStatus = 'verified_static';
  }

  return {
    nextStatus,
    promoted: nextStatus !== candidate.status,
    supersedesIncumbent,
    blockedReasons,
    portability,
  };
}

export function matchDeprecatedPatterns(
  domain: PatternDomain,
  sourceText: string,
  patterns: readonly PatternRecord[],
): DeprecatedPatternMatch[] {
  if (!sourceText.trim()) return [];
  const byId = new Map<string, PatternRecord>();
  for (const p of patterns) {
    byId.set(p.id, p);
  }

  const matches: DeprecatedPatternMatch[] = [];
  for (const pat of patterns) {
    if (pat.domain !== domain || pat.status !== 'superseded') continue;
    const anti = pat.antiPatternBody.trim();
    const fallbackSnippet = pat.snippetBody.trim();
    let matchedSource: 'antiPatternBody' | 'snippetBody' | null = null;
    let matchedText = '';
    if (anti && sourceText.includes(anti)) {
      matchedSource = 'antiPatternBody';
      matchedText = anti;
    } else if (fallbackSnippet && sourceText.includes(fallbackSnippet)) {
      matchedSource = 'snippetBody';
      matchedText = fallbackSnippet;
    }
    if (!matchedSource) continue;

    const replacement = pat.supersededBy ? byId.get(pat.supersededBy) ?? null : null;
    matches.push({
      supersededPatternId: pat.id,
      supersededTitle: pat.title,
      matchedText,
      matchedSource,
      canonicalPatternId: replacement?.id ?? pat.supersededBy ?? null,
      canonicalTitle: replacement?.title ?? null,
      rationale: replacement?.rationale || pat.rationale,
    });
  }
  return matches;
}

function validateSnapshot(raw: unknown): asserts raw is PatternSnapshotV1 {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Pattern snapshot must be an object.');
  }
  const snap = raw as Record<string, unknown>;
  if (snap.schemaVersion !== PATTERN_SNAPSHOT_SCHEMA) {
    throw new Error(`Unsupported pattern snapshot schemaVersion '${String(snap.schemaVersion ?? '')}'.`);
  }
  if (!Array.isArray(snap.patterns)) {
    throw new Error('Pattern snapshot must contain a patterns array.');
  }
  for (const item of snap.patterns) {
    if (!item || typeof item !== 'object') {
      throw new Error('Invalid pattern entry in snapshot.');
    }
    const p = item as Partial<PatternRecord>;
    if (
      typeof p.id !== 'string'
      || !isValidPatternId(p.id)
      || typeof p.domain !== 'string'
      || !isValidPatternDomain(p.domain)
      || typeof p.status !== 'string'
      || !isValidPatternStatus(p.status)
      || typeof p.title !== 'string'
      || !p.title.trim()
      || typeof p.intentSignature !== 'string'
      || !p.intentSignature.trim()
      || typeof p.snippetBody !== 'string'
      || !p.snippetBody.trim()
      || typeof p.version !== 'number'
      || p.version < 1
    ) {
      throw new Error(`Invalid pattern entry '${String(p.id ?? '')}' in snapshot.`);
    }
  }
  if (snap.revisions !== undefined && !Array.isArray(snap.revisions)) {
    throw new Error('Pattern snapshot revisions must be an array.');
  }
  if (snap.receipts !== undefined && !Array.isArray(snap.receipts)) {
    throw new Error('Pattern snapshot receipts must be an array.');
  }
  if (snap.metrics !== undefined && !Array.isArray(snap.metrics)) {
    throw new Error('Pattern snapshot metrics must be an array.');
  }
}

export function mergePatternSnapshots(
  base: PatternSnapshotV1,
  incoming: unknown,
): {
  snapshot: PatternSnapshotV1;
  mergedPatterns: number;
  skippedPatterns: number;
} {
  validateSnapshot(base);
  validateSnapshot(incoming);

  const patMap = new Map<string, PatternRecord>(base.patterns.map(p => [p.id, p]));
  let mergedPatterns = 0;
  let skippedPatterns = 0;

  for (const p of incoming.patterns) {
    const existing = patMap.get(p.id);
    const shouldWrite = !existing
      || p.version > existing.version
      || (p.version === existing.version && p.updatedAt > existing.updatedAt);
    if (shouldWrite) {
      patMap.set(p.id, { ...p, provenance: { ...p.provenance } });
      mergedPatterns += 1;
    } else {
      skippedPatterns += 1;
    }
  }

  const knownIds = new Set(patMap.keys());
  for (const p of patMap.values()) {
    if (p.supersededBy && !knownIds.has(p.supersededBy)) {
      throw new Error(`Pattern '${p.id}' references unknown supersededBy '${p.supersededBy}'.`);
    }
  }

  const revMap = new Map<string, PatternRevision>(
    (base.revisions || []).map(r => [r.revisionId, r]),
  );
  for (const r of incoming.revisions || []) {
    if (!knownIds.has(r.patternId)) {
      throw new Error(`Revision '${r.revisionId}' references unknown pattern '${r.patternId}'.`);
    }
    if (!revMap.has(r.revisionId)) revMap.set(r.revisionId, r);
  }

  const recMap = new Map<string, PatternReceipt>(
    (base.receipts || []).map(r => [r.receiptId, r]),
  );
  for (const r of incoming.receipts || []) {
    if (!knownIds.has(r.patternId)) {
      throw new Error(`Receipt '${r.receiptId}' references unknown pattern '${r.patternId}'.`);
    }
    if (!recMap.has(r.receiptId)) recMap.set(r.receiptId, r);
  }

  const metMap = new Map<string, PatternMetric>(
    (base.metrics || []).map(m => [m.metricId, m]),
  );
  for (const m of incoming.metrics || []) {
    if (!knownIds.has(m.patternId)) {
      throw new Error(`Metric '${m.metricId}' references unknown pattern '${m.patternId}'.`);
    }
    if (!metMap.has(m.metricId)) metMap.set(m.metricId, m);
  }

  return {
    snapshot: {
      schemaVersion: PATTERN_SNAPSHOT_SCHEMA,
      exportedAt: incoming.exportedAt > base.exportedAt ? incoming.exportedAt : base.exportedAt,
      patterns: Array.from(patMap.values()).sort((a, b) => a.id.localeCompare(b.id)),
      revisions: Array.from(revMap.values()).sort((a, b) => a.revisionId.localeCompare(b.revisionId)),
      receipts: Array.from(recMap.values()).sort((a, b) => a.receiptId.localeCompare(b.receiptId)),
      metrics: Array.from(metMap.values()).sort((a, b) => a.metricId.localeCompare(b.metricId)),
    },
    mergedPatterns,
    skippedPatterns,
  };
}
