/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Project validation CORE — stage 2 of the server modularization, and stage 1 of
 * "the validation engine is the product" (2026-07-08 design review).
 *
 * One function, `runProjectValidation(project)`, owns the full validation layering
 * (structure → cue index → cross-file → XSD md/aiscript → aiscript order-param lint →
 * scriptproperty chains), so every consumer gets the SAME verdict:
 *   - POST /api/agent/project/validate (inline payload)     — server.ts route
 *   - POST /api/agent/project/validate { fromPath }         — server reads the mod
 *     folder itself (ROADMAP tool-improvement #6: no inline payload ceiling, no
 *     sandbox-mount staleness — host-disk truth)
 *   - scripts/x4validate.ts                                 — standalone CLI (CI-able)
 *
 * `loadProjectFromDisk` turns a real mod folder (workspace or LIVE extensions dir —
 * ROADMAP #5's "can't import the live mod" gap) into an ExtensionProject envelope.
 * Path containment (`isPathWithin`) is the security boundary for fromPath.
 */

import crypto from "crypto";
import fs from "fs";
import path from "path";
import { compareModCopies, type DriftReport, type FileFingerprint } from "../lib/modDrift";
import { resolveXsdConfig } from "../lib/xsdParser";
import { discoverSchemaRegistry, expandIncludeChain, schemaFilesSignature, type SchemaRegistry } from "../lib/schemaRegistry";
import { sniffRootElement, validateRoutedFiles, buildRouteIndex, routeProjectFile, CORPUS_PROVEN_DOMAINS, type RoutedFileResult } from "../lib/schemaRouting";
import { buildSchemaIndex, validateXmlAgainstSchema, type XsdDiagnostic } from "../lib/xsdValidate";
import { simulateXmlDiff, type DiffFinding } from "../lib/diffSimulator";
import { resolveEffectiveReferenceDocument, type OverlayFinding, type OverlaySource } from "../lib/referenceOverlay";
import {
  classifyPath,
  indexCueReferences,
  validateProjectStructure,
  type ExtensionProject,
  type ProjectFile,
} from "../lib/extensionProject";
import { validateProjectCrossFile } from "../lib/projectCrossFileValidation";
import { authoredMdSourceKey, authoredMdSourcePath, isAuthoredMdInventoryPath, withCanonicalMdReferences, type CanonicalMdValidationOptions } from './canonicalMdReferenceContext';
import {
  buildEffectiveMdReferenceContext, canonicalMdLibraryBaseline, diffMdLibraryPurposeFacts, plainMdLibraryPurposeFacts, evaluateEffectiveMdLibraryPurpose,
  EFFECTIVE_INCLUDE_PURPOSE_CODE, EFFECTIVE_INCLUDE_PURPOSE_CHECK,
  type EffectiveMdReferenceContext, type MdEffectiveLibraryInput, type MdLibraryBaseline,
} from '../lib/mdEffectiveLibraryPurpose';
import { buildScriptPropertyIndex, formatScriptPropertyFinding, lintScriptPropertyChains, type ScriptPropertyCorrection, type ScriptPropertyFinding, type ScriptPropertyIndex } from "../lib/scriptProperties";
import { lintVanillaPropertyPrecedent, type VanillaPropertyPrecedent } from "../lib/vanillaPropertyPrecedent";
import { checkXmlWellformed } from "../lib/xmlWellformed";
import { analyzeAiscript, lintAiscriptCalls, type AiscriptLintFinding } from "../lib/aiscriptLint";
import {
  buildMdVariableAvailabilityContext, EFFECTIVE_MD_DESTROYED_EVENT_CHECK, EFFECTIVE_MD_RETURN_CHECK, isScriptExpressionAttribute,
  lintEffectiveMdCueReturns, lintEffectiveMdDestroyedEvents, lintMdPitfalls,
  lintScriptExpressions, lintScriptExpressionValue, type MdPitfallFinding,
} from "../lib/mdPitfallLints";
import { lintJobsContent, type JobsVocabulary, type JobLintFinding } from "../lib/jobsContentLint";
import { lintMigration, type MigrationFinding } from "../lib/migrationLint";
import { lintWaresContent, type WaresVocabulary, type WareLintFinding } from "../lib/waresContentLint";
import {
  buildModTextIndex, lintDuplicateTextEntries, lintTextReferences, lintTranslationCoverage,
  type DuplicateTextFinding, type TextRefFinding, type TranslationCoverageFinding,
} from "../lib/tFileLint";
import { parseModManifest } from "../lib/modDependencyGraph";
import { parseCat, readEntryText } from "../lib/x4CatDat";
import { lintFactionRelations, type FactionLintFinding } from "../lib/factionsLint";
import { lintGodMacros, type GodLintFinding } from "../lib/godLint";
import { lintPathCase, type PathCaseLintFinding } from "../lib/pathCaseLint";
import { lintReferenceLiterals, type ReferenceLiteralFinding } from "../lib/referenceLint";
import { buildProjectSymbols, type ProjectVariableSymbol } from "../lib/projectSymbols";
import { analyzeLuaFiles, collectMdEventFieldDisplayProof, type LuaStaticAnalysisResult } from "../lib/luaStaticAnalysis";
import { buildX4MenuLuaRuntimeInventory, registeredX4MenuLuaPaths } from '../lib/x4UiSourceBundle';
import {
  applyProjectRuleSuppressions,
  evaluateProjectRuleContracts,
  parseProjectRules,
  PROJECT_RULES_MAX_BYTES,
  type ProjectRulesEvaluation,
} from "../lib/projectRules";
import {
  decodeProjectCheckManifest, inspectProjectCheckProposal, PROJECT_CHECKS_MAX_BYTES, PROJECT_CHECKS_PATH,
  type ProjectCheckInspection,
} from "./projectCheckProposal";
import { getAiOrderParamTypes, getAiSchemaIndex, getScriptPropertyIndex, scriptPropertyInputsAreCurrent } from "./validationRoutes";
import { buildValidationEvidence, decodeValidationSourceText, readContentManifestIdentity, VALIDATION_TEXT_ENCODING_UNAVAILABLE, type SkippedValidationFile, type PayloadWriterScope, type ValidationCoverageGap, type ValidationEvidence, type ValidationSourceLocation } from '../lib/validationEvidence';
import { createBoundedAnalysisCache } from '../lib/x4UiAnalysisCache';
import { X4_CORE_RULE_PACK_EXPECTED_SHA256, resolveCoreX4DiagnosticRule } from '../lib/x4RulePacks';
import {
  evaluateAdditiveOnlyGuard,
  type AdditiveGuardReport,
  type VanillaAdditiveIndex,
} from '../lib/additiveGuard';
import { loadVanillaAdditiveIndex } from './vanillaAdditiveIndex';

// Resource services replace their owned immutable indexes on a new generation. Weak keys do
// not retain old corpora. File facts additionally bind exact source and project reference sets.
const resourceGenerations = new WeakMap<object, number>();
let nextResourceGeneration = 0;
function resourceGeneration(resource: object | null | undefined): number {
  if (!resource) return 0;
  let generation = resourceGenerations.get(resource);
  if (!generation) { generation = ++nextResourceGeneration; resourceGenerations.set(resource, generation); }
  return generation;
}
type ProjectScriptPropertyFinding = Omit<ScriptPropertyFinding, 'correction'> & {
  correction?: ScriptPropertyCorrection & { sourceSha256: string };
};

interface ProjectScriptPropertyCorrectionAuthority {
  targetGameVersion: string;
  ruleId: string;
  ruleVersion: string;
  ruleHash: string;
  vocabularyHash: string;
}

const REVIEWED_PROPERTY_GAME_VERSION = '9.00';
const REVIEWED_PROPERTY_SOURCE_HASH = '1b641b638c8892284bbf5943f9ed283e0adf79f696341a2f00a2361f16485a8f';

function scriptPropertyCorrectionAuthority(
  index: ScriptPropertyIndex | null,
  findings: readonly ProjectScriptPropertyFinding[],
  verifyRequested: boolean,
  verifyInputs?: (index: ScriptPropertyIndex) => boolean,
): ProjectScriptPropertyCorrectionAuthority | undefined {
  const inputs = index?.sourceInputs;
  if (!index || !inputs?.length
    || (!verifyRequested && !findings.some(finding => finding.code === 'scriptproperty.unknown' && finding.correction))) return;
  const base = inputs.filter(input => input.source === 'base');
  if (base.length !== 1 || base[0].path !== 'libraries/scriptproperties.xml'
    || base[0].sha256 !== REVIEWED_PROPERTY_SOURCE_HASH) return;

  const rule = resolveCoreX4DiagnosticRule({
    code: 'scriptproperty.unknown',
    targetGameVersion: REVIEWED_PROPERTY_GAME_VERSION,
  });
  if (rule.kind !== 'matched' || rule.applicability !== 'applicable'
    || rule.packSha256 !== X4_CORE_RULE_PACK_EXPECTED_SHA256
    || rule.ruleId !== 'x4.scriptproperty.unknown' || rule.ruleVersion !== '1.0.0'
    || rule.evidence.grade !== 'corpus' || !rule.evidence.basis.includes(REVIEWED_PROPERTY_SOURCE_HASH)) return;

  try {
    if (verifyInputs && !verifyInputs(index)) return;
  } catch {
    // A failed freshness check removes edit authority while retaining diagnostics.
    return;
  }
  return {
    targetGameVersion: REVIEWED_PROPERTY_GAME_VERSION,
    ruleId: rule.ruleId,
    ruleVersion: rule.ruleVersion,
    ruleHash: rule.evidence.digestSha256,
    // Contributor order is part of the model's overlay semantics.
    vocabularyHash: crypto.createHash('sha256')
      .update(JSON.stringify(inputs.map(input => [input.path, input.source, input.sha256])))
      .digest('hex'),
  };
}

const LUA_FACT_BUDGET = 4 * 1024 * 1024;
const EFFECTIVE_SCHEMA_FACT_BUDGET = 4 * 1024 * 1024;
const EFFECTIVE_DIFF_FACT_BUDGET = 4 * 1024 * 1024;
type EffectiveDiffValidationFacts = {
  findings: DiffFinding[];
  postApplyFindings: XsdDiagnostic[];
  expressionFindings: MdPitfallFinding[];
  runtimeFindings: MdPitfallFinding[];
  coverageGaps: ValidationCoverageGap[];
  mdFacts?: MdEffectiveLibraryInput;
  reusable: boolean;
};
// A 500-file validation can use up to nine ordinary facts per file. Bound both
// entry overhead and retained payload while keeping that working set warm.
const validationFacts = createBoundedAnalysisCache<unknown>({
  maxEntries: 4_500, maxBytes: 24 * 1024 * 1024 - EFFECTIVE_DIFF_FACT_BUDGET,
});
const projectLuaFacts = createBoundedAnalysisCache<LuaStaticAnalysisResult>(
  { maxEntries: 4, maxBytes: LUA_FACT_BUDGET },
  result => !result.runtimeScope.truncated,
);
const effectiveSchemaFacts = createBoundedAnalysisCache<XsdDiagnostic[]>(
  { maxEntries: 512, maxBytes: EFFECTIVE_SCHEMA_FACT_BUDGET },
);
const effectiveDiffFacts = createBoundedAnalysisCache<EffectiveDiffValidationFacts>(
  { maxEntries: 128, maxBytes: EFFECTIVE_DIFF_FACT_BUDGET },
  result => result.reusable,
);
/** Internal deterministic observability; no additional HTTP surface or persistent state. */
export function clearProjectValidationCache() {
  validationFacts.clear();
  projectLuaFacts.clear();
  effectiveSchemaFacts.clear();
  effectiveDiffFacts.clear();
}
export function getProjectValidationCacheStats() {
  return {
    ...validationFacts.stats(), lua: projectLuaFacts.stats(), effectiveSchema: effectiveSchemaFacts.stats(),
    effectiveDiff: effectiveDiffFacts.stats(),
  };
}

/**
 * MD schema index (md.xsd + common.xsd from the configured schema dir).
 * B46P2: each root XSD is expanded through its transitive xs:include chain first —
 * the unpacked game's md/md.xsd is a zero-declaration include shim, and without the
 * expansion the whole real MD vocabulary (libraries/md.xsd) silently drops out.
 */
export function getSchemaIndex() {
  const resolved = resolveXsdConfig();
  const referenceLibraries = path.join(resolved.x4ReferenceRoot, "libraries");
  const referenceRoots = [path.join(referenceLibraries, "md.xsd"), path.join(referenceLibraries, "common.xsd")]
    .filter(p => fs.existsSync(p));
  const roots = (referenceRoots.length === 2 ? referenceRoots : [resolved.mdXsdPath, resolved.commonXsdPath])
    .filter((p): p is string => !!p);
  const expanded = Array.from(new Set(roots.flatMap(p => expandIncludeChain(p))));
  return buildSchemaIndex(expanded.length ? expanded : roots);
}

export interface ProjectValidationReferences {
  macros?: Set<string>;
  wares?: Set<string>;
  factions?: Set<string>;
  sectors?: Set<string>;
  aiScripts?: Set<string>;
  orders?: Set<string>;
}

type ProjectAiscriptFinding = AiscriptLintFinding & { filePath?: string };

export interface ProjectValidationResult {
  ok: boolean;
  /** Additive evidence; legacy ok is not a claim of complete coverage or runtime proof. */
  evidence?: ValidationEvidence;
  summary: {
    files: number;
    luaFiles: number;
    luaErrors: number;
    luaWarnings: number;
    x4UiFiles: number;
    x4UiErrors: number;
    x4UiWarnings: number;
    x4UiUnverified: number;
    x4UiTruncated: number;
    structuralErrors: number;
    definedCues: number;
    cueReferences: number;
    unresolvedCueRefs: number;
    crossFileErrors: number;
    mdLuaMissingRegisters: number;
    luaMdMissingListeners: number;
    schemaErrors: number;
    schemaWarnings: number;
    aiscriptErrors: number;
    aiRunScript?: { checked: number; skipped: number; caseUnresolved: number };
    scriptPropertyWarnings: number;
    mdPitfallErrors: number;
    mdPitfallWarnings: number;
    jobsContentWarnings: number;
    waresContentWarnings: number;
    migrationWarnings: number;
    tFileRefWarnings: number;
    tFileDuplicateWarnings: number;
    tFileCoverageWarnings: number;
    factionRelationWarnings: number;
    godMacroWarnings: number;
    pathCaseWarnings: number;
    referenceWarnings: number;
    diffErrors: number;
    diffWarnings: number;
    rulesErrors: number;
    additiveErrors: number;
    rawWarnings: number;
    suppressedWarnings: number;
    activeWarnings: number;
  };
  structure: ReturnType<typeof validateProjectStructure>;
  lua: LuaStaticAnalysisResult;
  cueIndex: ReturnType<typeof indexCueReferences>;
  crossFile: ReturnType<typeof validateProjectCrossFile>;
  schema: {
    mdAvailable: boolean;
    aiscriptAvailable: boolean;
    findings: XsdDiagnostic[];
    /** B46P2: which non-md/aiscripts files were routed to which game schema (honest reporting) */
    routed: Array<Pick<RoutedFileResult, "path" | "route" | "domainAvailable" | "severityCapped">>;
  };
  aiscript: { findings: ProjectAiscriptFinding[] };
  scriptProperties: {
    available: boolean;
    findings: ProjectScriptPropertyFinding[];
    correctionAuthority?: ProjectScriptPropertyCorrectionAuthority;
  };
  symbols: { available: boolean; variables: ProjectVariableSymbol[] };
  pitfalls: { findings: MdPitfallFinding[] };
  /** B61: corpus-grounded content lint for jobs.xml (the game ships no jobs XSD). available:false
   *  when no vocabulary was injected (CLI / schema-less instances) — never a claimed-but-unrun check. */
  jobsLint: { available: boolean; findings: JobLintFinding[] };
  /** B61 phase 3: corpus-grounded content lint for wares.xml. available:false when no vocabulary injected. */
  waresLint: { available: boolean; findings: WareLintFinding[] };
  /** B62c: version-migration/deprecation lint (embedded corpus-verified ruleset; always runs). */
  migration: { findings: MigrationFinding[] };
  /** B62b: t-file reference integrity (mod-owned-page dangling {page,id} refs; always runs). */
  tFileRefs: { findings: TextRefFinding[] };
  /** #169: duplicate `<t id="...">` entries within the same page and language. */
  tFileDuplicates: { findings: DuplicateTextFinding[] };
  /** B62b phase 2: per-language translation coverage gaps across the mod's own t-files. */
  tFileCoverage: { findings: TranslationCoverageFinding[] };
  /** B63/A1: factions.xml relation value-bounds + unknown-target-faction findings. */
  factionRelations: { findings: FactionLintFinding[] };
  /** B63/A2: god.xml unresolved macro= references (sector/zone/station macro that doesn't exist). */
  godMacros: { findings: GodLintFinding[] };
  /** #168: cross-platform case-sensitive path, filename, and reference checks (advisory warnings). */
  pathCase: { findings: PathCaseLintFinding[] };
  /** Canonical explicit-literal checks, including Lua Get*Data("literal", ...) calls. */
  references: { available: boolean; findings: ReferenceLiteralFinding[] };
  /** Mod-declared validation truth from exact root forge.rules.json. */
  rules: ProjectRulesEvaluation;
  projectChecks?: ProjectCheckInspection;
  /** Read-only application of each project <diff> against base + dependency-ordered official DLCs. */
  diffSimulation: {
    files: Array<{
      path: string;
      available: boolean;
      sources: OverlaySource[];
      overlayFindings: OverlayFinding[];
      referenceGaps: ValidationCoverageGap[];
      findings: DiffFinding[];
      postApplyFindings: XsdDiagnostic[];
    }>;
  };
  /** Project-level additive-only vanilla protection guard & diff hooks report (#142). */
  additiveGuard: AdditiveGuardReport;
}

/** Dedicated MD/AI schema validators own plain script documents, not <diff> patches. */
export function isDedicatedScriptFile(
  file: ProjectFile,
  kind: "md" | "aiscript",
): file is ProjectFile & { content: string } {
  return (file.kind === kind || classifyPath(file.path) === kind)
    && typeof file.content === "string"
    && sniffRootElement(file.content) !== "diff";
}

/** Copy canonical sets and admit definitions owned by this project. Never mutate shared cache sets. */
function referencesForProject(project: ExtensionProject, base?: ProjectValidationReferences): ProjectValidationReferences | undefined {
  const available = !!(base?.macros?.size || base?.wares?.size || base?.factions?.size || base?.sectors?.size
    || base?.aiScripts?.size || base?.orders?.size);
  if (!available) return undefined; // canonical corpus unavailable: do not validate against project-only partial sets
  const references: ProjectValidationReferences = {
    macros: new Set(base?.macros || []),
    wares: new Set(base?.wares || []),
    factions: new Set(base?.factions || []),
    sectors: new Set(base?.sectors || []),
    aiScripts: new Set([...(base?.aiScripts || [])].map(s => s.toLowerCase())),
    orders: new Set([...(base?.orders || [])].map(o => o.toLowerCase())),
  };
  for (const file of project.files) {
    if (typeof file.content !== 'string') continue;
    for (const m of file.content.matchAll(/<macro\b[^>]*\bname\s*=\s*["']([^"']+)["']/gi)) references.macros!.add(m[1].toLowerCase());
    for (const m of file.content.matchAll(/<macro\b[^>]*\bname\s*=\s*["']([^"']+)["'][^>]*\bclass\s*=\s*["']sector["']/gi)) references.sectors!.add(m[1].toLowerCase());
    for (const m of file.content.matchAll(/<ware\b[^>]*\bid\s*=\s*["']([^"']+)["']/gi)) references.wares!.add(m[1].toLowerCase());
    for (const m of file.content.matchAll(/<faction\b[^>]*\bid\s*=\s*["']([^"']+)["']/gi)) {
      const id = m[1].toLowerCase(); references.factions!.add(id); references.factions!.add(`faction.${id}`);
    }
    if (references.aiScripts!.size > 0) {
      for (const m of file.content.matchAll(/<aiscript\b[^>]*\bname\s*=\s*["']([^"']+)["']/gi)) references.aiScripts!.add(m[1].toLowerCase());
      const aiRel = /(?:^|\/)aiscripts\/([^/]+)\.xml$/i.exec(file.path.replace(/\\/g, '/'));
      if (aiRel) references.aiScripts!.add(aiRel[1].toLowerCase());
    }
    if (references.orders!.size > 0) {
      for (const m of file.content.matchAll(/<order\b[^>]*\bid\s*=\s*["']([^"']+)["']/gi)) references.orders!.add(m[1].toLowerCase());
    }
  }
  return references;
}

function isProjectMdDiff(file: ProjectFile): boolean {
  return typeof file.content === 'string' && (file.kind === 'md' || classifyPath(file.path) === 'md')
    && sniffRootElement(file.content) === 'diff';
}

function mayHaveCanonicalMdReference(project: ExtensionProject): boolean {
  // Numeric XML entities can encode the prefix. The decoded references decide whether to read the catalog.
  return project.files.some(file => (file.kind === 'md' || classifyPath(file.path) === 'md')
    && (file.content?.includes('md.') || file.content?.includes('&#')));
}

function validateCrossFileWithMdContext(project: ExtensionProject, opts: {
  hasMdDiffs: boolean;
  mdReferenceRoot?: string;
  canonicalMd?: CanonicalMdValidationOptions;
  readDiffFacts: (file: ProjectFile, relativePath: string) => MdEffectiveLibraryInput | undefined;
  readPlainFacts?: (file: ProjectFile, relativePath: string) => MdEffectiveLibraryInput;
}) {
  const { hasMdDiffs, mdReferenceRoot } = opts;
  const coverageGaps: ValidationCoverageGap[] = [];
  let effectiveContext: EffectiveMdReferenceContext | undefined;
  let canonicalOnlyContext: EffectiveMdReferenceContext | undefined;
  let effectivePurpose: ReturnType<typeof evaluateEffectiveMdLibraryPurpose> | undefined;
  if (hasMdDiffs || (opts.canonicalMd && mayHaveCanonicalMdReference(project))) {
    const mdInputs: MdEffectiveLibraryInput[] = [];
    for (const file of project.files) {
      if (file.kind !== 'md' && classifyPath(file.path) !== 'md') continue;
      const relativePath = file.path.replace(/\\/g, '/').replace(/^\.\//, '');
      if (typeof file.content !== 'string') {
        mdInputs.push({ file: relativePath, unavailable: 'Project MD source content is unavailable for include-target context.' });
        continue;
      }
      if (sniffRootElement(file.content) === 'diff') {
        mdInputs.push(opts.readDiffFacts(file, relativePath) ?? { file: relativePath,
          unavailable: 'Effective MD composition or element provenance was unavailable; include-target purpose was not checked.' });
        continue;
      }
      if (!hasMdDiffs) {
        mdInputs.push(opts.readPlainFacts?.(file, relativePath)
          ?? plainMdLibraryPurposeFacts(relativePath, file.content, { status: 'absent' }));
        continue;
      }
      let baseline: MdLibraryBaseline;
      try {
        if (!mdReferenceRoot) throw new Error('Reference configuration unavailable');
        const before = resolveEffectiveReferenceDocument(mdReferenceRoot, relativePath);
        baseline = before.available && before.complete && before.content !== undefined
          ? canonicalMdLibraryBaseline(before.content)
          : !before.available && before.sources.length === 0 && before.incompleteFindings.length === 0
            ? { status: 'absent' }
            : { status: 'unavailable', reason: 'Canonical-before MD composition is incomplete.' };
      } catch { baseline = { status: 'unavailable', reason: 'Canonical-before MD source could not be resolved.' }; }
      mdInputs.push(plainMdLibraryPurposeFacts(relativePath, file.content, baseline));
    }
    const context = buildEffectiveMdReferenceContext(mdInputs);
    const canonical = opts.canonicalMd && withCanonicalMdReferences(context,
      mdInputs.map(file => file.file), mdReferenceRoot ?? '', opts.canonicalMd, !hasMdDiffs);
    if (hasMdDiffs) {
      effectiveContext = canonical ?? context;
      coverageGaps.push(...effectiveContext.gaps);
      effectivePurpose = evaluateEffectiveMdLibraryPurpose(mdInputs, effectiveContext);
    } else if (canonical) {
      canonicalOnlyContext = canonical;
      coverageGaps.push(...canonical.gaps);
      effectivePurpose = evaluateEffectiveMdLibraryPurpose(canonical.documents, canonical);
    }
    for (const gap of effectivePurpose?.gaps ?? []) coverageGaps.push({ check: EFFECTIVE_INCLUDE_PURPOSE_CHECK, ...gap });
  }
  // Resolve authored calls once against trusted final declarations. The index's
  // public defined list stays authored for save-impact; canonical names are lookup-only.
  const cueIndex = indexCueReferences(project, { effectiveContext, canonicalIndex: canonicalOnlyContext?.canonicalIndex });
  const crossFile = validateProjectCrossFile(project, { cueIndex, effectiveContext, canonicalOnlyContext });
  coverageGaps.push(...(cueIndex.coverageGaps ?? []), ...(crossFile.coverageGaps ?? []));
  // The existing effective include pass additionally owns inherited calls affected
  // by provider changes. Other contracts never import untouched canonical callers.
  if (effectivePurpose && !effectivePurpose.incompleteInventory) {
    if (hasMdDiffs) crossFile.findings = crossFile.findings.filter(finding => finding.code !== EFFECTIVE_INCLUDE_PURPOSE_CODE);
    crossFile.findings.push(...effectivePurpose.findings);
    crossFile.summary.findings = crossFile.findings.length;
    crossFile.summary.errors = crossFile.findings.filter(finding => finding.severity === 'error').length;
    crossFile.ok = crossFile.summary.errors === 0;
  }
  return { crossFile, cueIndex, coverageGaps };
}

/** Narrow project routes reuse the MD context without running the full schema or rules gates. */
export function validateProjectCrossFileWithCorpus(project: ExtensionProject, canonicalMd: CanonicalMdValidationOptions) {
  const hasMdDiffs = project.files.some(isProjectMdDiff);
  if (!hasMdDiffs && !mayHaveCanonicalMdReference(project)) return validateProjectCrossFile(project);

  let mdReferenceRoot: string | undefined;
  try { mdReferenceRoot = resolveXsdConfig().x4ReferenceRoot; }
  catch { /* Without a corpus, external targets and effective patches remain unverified. */ }
  const { crossFile, coverageGaps } = validateCrossFileWithMdContext(project, {
    hasMdDiffs, mdReferenceRoot, canonicalMd,
    readDiffFacts(file, relativePath) {
      if (!mdReferenceRoot || file.content === undefined || file.kind === 'aiscript') return;
      try {
        const effective = resolveEffectiveReferenceDocument(mdReferenceRoot, relativePath);
        if (!effective.complete || effective.content === undefined) return;
        const simulation = simulateXmlDiff(effective.content, file.content, { elementProvenance: true });
        if (simulation.ok) return diffMdLibraryPurposeFacts(relativePath, simulation.elementProvenance);
      } catch { /* A failed composition cannot supply declaration or call authority. */ }
    },
  });
  if (!coverageGaps.length) return crossFile;
  crossFile.coverageGaps = [...new Map(coverageGaps.map(gap =>
    [JSON.stringify([gap.check, gap.filePath, gap.reason]), gap])).values()];
  return crossFile;
}

const MAX_TEXT_PAGE_CACHE = 64;
const MAX_EXT_DIR_CACHE = 16;
const INHERITED_TEXT_PAGE_CACHE = new Map<string, { stamp: string; pages: Map<string, string[]> }>();
const EXTENSION_ID_DIR_CACHE = new Map<string, { mtimeMs: number; byId: Map<string, string> }>();

function setBoundedMapEntry<K, V>(cache: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function extractPageEntriesMap(xmlContent: string): Map<string, string[]> {
  const idx = buildModTextIndex([{ path: "t/0001-l044.xml", content: xmlContent }]);
  const pages = new Map<string, string[]>();
  for (const [pid, ids] of idx.entries) pages.set(pid, [...ids]);
  return pages;
}

function cachedPageMapFromDiskFile(absPath: string, maxBytes = 48 * 1024 * 1024): Map<string, string[]> | null {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    const key = `file:${path.resolve(absPath).toLowerCase()}`;
    const stamp = `${st.size}:${st.mtimeMs}`;
    const hit = INHERITED_TEXT_PAGE_CACHE.get(key);
    if (hit && hit.stamp === stamp) return hit.pages;
    const pages = extractPageEntriesMap(fs.readFileSync(absPath, "utf8"));
    setBoundedMapEntry(INHERITED_TEXT_PAGE_CACHE, key, { stamp, pages }, MAX_TEXT_PAGE_CACHE);
    return pages;
  } catch {
    return null;
  }
}

function cachedPageMapFromCatArchive(
  catPath: string,
  datPath: string,
  entryMatcher: (lowerName: string) => boolean,
  maxBytes = 48 * 1024 * 1024,
): Map<string, string[]> | null {
  try {
    const catStat = fs.statSync(catPath);
    const datStat = fs.statSync(datPath);
    if (!catStat.isFile() || !datStat.isFile()) return null;
    const key = `cat:${path.resolve(catPath).toLowerCase()}`;
    const stamp = `${catStat.size}:${catStat.mtimeMs}:${datStat.size}:${datStat.mtimeMs}`;
    const hit = INHERITED_TEXT_PAGE_CACHE.get(key);
    if (hit && hit.stamp === stamp) return hit.pages;
    const pages = new Map<string, Set<string>>();
    for (const entry of parseCat(catPath)) {
      if (entry.size <= 0 || entry.size > maxBytes) continue;
      if (!entryMatcher(entry.name.toLowerCase())) continue;
      try {
        const entryPages = extractPageEntriesMap(readEntryText(datPath, entry));
        for (const [pid, ids] of entryPages) {
          let set = pages.get(pid);
          if (!set) { set = new Set<string>(); pages.set(pid, set); }
          for (const id of ids) set.add(id);
        }
      } catch { /* skip unreadable packed entry */ }
    }
    const out = new Map<string, string[]>();
    for (const [pid, ids] of pages) out.set(pid, [...ids]);
    setBoundedMapEntry(INHERITED_TEXT_PAGE_CACHE, key, { stamp, pages: out }, MAX_TEXT_PAGE_CACHE);
    return out;
  } catch {
    return null;
  }
}

function collectLooseTFiles(tDir: string, englishPreferred: boolean): string[] {
  try {
    const st = fs.statSync(tDir);
    if (!st.isDirectory()) return [];
    const all = fs.readdirSync(tDir)
      .filter(name => /\.xml$/i.test(name))
      .sort((a, b) => a.localeCompare(b));
    if (!englishPreferred) return all.map(name => path.join(tDir, name));
    const hasEnglish = all.some(name => /(?:l0*44|^0001)\.xml$/i.test(name));
    if (!hasEnglish) return all.map(name => path.join(tDir, name));
    return all
      .filter(name => /(?:l0*44|^0001)\.xml$/i.test(name) || !/l\d+\.xml$/i.test(name))
      .map(name => path.join(tDir, name));
  } catch {
    return [];
  }
}

function resolveExtensionDirById(parentDir: string, depIdLower: string): string | null {
  try {
    const parentStat = fs.statSync(parentDir);
    if (!parentStat.isDirectory()) return null;
    const direct = path.join(parentDir, depIdLower);
    if (fs.existsSync(path.join(direct, "content.xml"))) {
      try {
        const man = parseModManifest(depIdLower, fs.readFileSync(path.join(direct, "content.xml"), "utf8"));
        if ((man?.id ?? depIdLower).toLowerCase() === depIdLower) return direct;
      } catch {
        return direct;
      }
    }
    const cacheKey = path.resolve(parentDir).toLowerCase();
    let cached = EXTENSION_ID_DIR_CACHE.get(cacheKey);
    if (!cached || cached.mtimeMs !== parentStat.mtimeMs) {
      const byId = new Map<string, string>();
      for (const entry of fs.readdirSync(parentDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const absSubdir = path.join(parentDir, entry.name);
        const contentPath = path.join(absSubdir, "content.xml");
        if (!fs.existsSync(contentPath)) continue;
        try {
          const man = parseModManifest(entry.name, fs.readFileSync(contentPath, "utf8"));
          const idKey = (man?.id || entry.name).trim().toLowerCase();
          if (idKey && !byId.has(idKey)) byId.set(idKey, absSubdir);
        } catch { /* skip unreadable manifest */ }
      }
      cached = { mtimeMs: parentStat.mtimeMs, byId };
      setBoundedMapEntry(EXTENSION_ID_DIR_CACHE, cacheKey, cached, MAX_EXT_DIR_CACHE);
    }
    return cached.byId.get(depIdLower) ?? null;
  } catch {
    return null;
  }
}

function resolveInheritedDependencyTextFiles(params: {
  projectId: string;
  dependencies: Array<{ id: string }>;
  ownedPages: ReadonlySet<string>;
  sourceRoot?: string;
}): Array<{ path: string; content: string }> {
  if (params.ownedPages.size === 0) return [];
  let resolved: ReturnType<typeof resolveXsdConfig>;
  try {
    resolved = resolveXsdConfig();
  } catch {
    return [];
  }

  const pageMaps: Array<Map<string, string[]>> = [];

  // 1. Base-game vanilla text pages (unpacked reference t/, else top-level base numbered *.cat only).
  if (resolved.x4ReferenceExists && resolved.x4ReferenceRoot) {
    for (const filePath of collectLooseTFiles(path.join(resolved.x4ReferenceRoot, "t"), true)) {
      const m = cachedPageMapFromDiskFile(filePath);
      if (m) pageMaps.push(m);
    }
  } else if (resolved.x4GamePath) {
    try {
      if (fs.existsSync(resolved.x4GamePath) && fs.statSync(resolved.x4GamePath).isDirectory()) {
        const baseCats = fs.readdirSync(resolved.x4GamePath)
          .filter(name => /^\d+\.cat$/i.test(name))
          .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
        for (const catName of baseCats) {
          const catPath = path.join(resolved.x4GamePath, catName);
          const datPath = `${catPath.slice(0, -4)}.dat`;
          const m = cachedPageMapFromCatArchive(catPath, datPath, lower => /^t\/(?:[^/]*l0*44|0001)\.xml$/i.test(lower));
          if (m) pageMaps.push(m);
        }
      }
    } catch { /* unreadable game directory */ }
  }

  // 2. Declared <dependency id="..."/> extensions only (never undeclared siblings/installed mods).
  const candidateParents: string[] = [];
  const seenParents = new Set<string>();
  const addParentRoot = (dir?: string | null) => {
    const trimmed = String(dir || "").trim();
    if (!trimmed) return;
    const norm = path.resolve(trimmed);
    const key = norm.toLowerCase();
    if (seenParents.has(key)) return;
    seenParents.add(key);
    candidateParents.push(norm);
  };
  if (params.sourceRoot) addParentRoot(path.dirname(path.resolve(params.sourceRoot)));
  addParentRoot(resolved.modWorkspacePath);
  addParentRoot(resolved.filesystemPath);
  if (resolved.x4ReferenceExists && resolved.x4ReferenceRoot) addParentRoot(path.join(resolved.x4ReferenceRoot, "extensions"));
  if (resolved.x4GamePath) addParentRoot(path.join(resolved.x4GamePath, "extensions"));

  const selfId = (params.projectId || "").trim().toLowerCase();
  const sourceSelfPath = params.sourceRoot ? path.resolve(params.sourceRoot).toLowerCase() : "";
  const seenDepDirs = new Set<string>();
  const depIds = [...new Set(
    params.dependencies
      .map(dep => String(dep.id || "").trim().toLowerCase())
      .filter(id => id && id !== selfId),
  )];

  for (const depIdLower of depIds) {
    for (const parentRoot of candidateParents) {
      const depDir = resolveExtensionDirById(parentRoot, depIdLower);
      if (!depDir) continue;
      const depKey = path.resolve(depDir).toLowerCase();
      if (depKey === sourceSelfPath || seenDepDirs.has(depKey)) continue;
      seenDepDirs.add(depKey);

      for (const filePath of collectLooseTFiles(path.join(depDir, "t"), false)) {
        const m = cachedPageMapFromDiskFile(filePath);
        if (m) pageMaps.push(m);
      }
      try {
        const extCats = fs.readdirSync(depDir)
          .filter(name => /^ext_\d+\.cat$/i.test(name))
          .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
        for (const catName of extCats) {
          const catPath = path.join(depDir, catName);
          const datPath = `${catPath.slice(0, -4)}.dat`;
          const m = cachedPageMapFromCatArchive(catPath, datPath, lower => /^t\/[^/]+\.xml$/i.test(lower));
          if (m) pageMaps.push(m);
        }
      } catch { /* ignore unreadable extension archive dir */ }
    }
  }

  // Only emit entries belonging to pages actually defined by this mod.
  const merged = new Map<string, Set<string>>();
  for (const pageMap of pageMaps) {
    for (const pid of params.ownedPages) {
      const ids = pageMap.get(pid);
      if (!ids || ids.length === 0) continue;
      let target = merged.get(pid);
      if (!target) { target = new Set<string>(); merged.set(pid, target); }
      for (const id of ids) target.add(id);
    }
  }
  if (merged.size === 0) return [];
  const xmlPages = [...merged.entries()]
    .map(([pid, ids]) => `<page id="${escapeXmlAttr(pid)}">${[...ids].map(id => `<t id="${escapeXmlAttr(id)}"/>`).join("")}</page>`)
    .join("");
  return [{ path: "t/0001-l044.xml", content: `<language id="44">${xmlPages}</language>` }];
}

/**
 * The full validation layering. Each layer degrades honestly when its data source
 * is unavailable (`available:false`) — it never claims a check it didn't run.
 */
export function runProjectValidation(
  project: ExtensionProject,
  opts: { references?: ProjectValidationReferences; jobsVocabulary?: JobsVocabulary; waresVocabulary?: WaresVocabulary;
    /** Internal immutable resource override; never a caller-supplied HTTP field. Null means unavailable. */
    scriptPropertyIndex?: ScriptPropertyIndex | null;
    /** Native preview uses the loaded vocabulary. Exact recheck also works after the last finding. */
    scriptPropertyAuthority?: 'offer' | 'verify';
    incremental?: boolean; canonicalMd?: CanonicalMdValidationOptions;
    additiveOnly?: boolean; vanillaAdditiveIndex?: VanillaAdditiveIndex;
    /** Optional dependency/base t-files merged for mod-owned pages to suppress false dangling refs. */
    dependencyTextFiles?: Array<{ path: string; content: string }>;
    /** Optional on-disk source folder of the validated mod (used to resolve sibling <dependency> folders). */
    sourceRoot?: string;
    /** VP-1: vanilla property-read precedent. Production callers pass the committed index; absent means not run. */
    propertyPrecedent?: VanillaPropertyPrecedent | null } = {},
): ProjectValidationResult {
  const fileKeys = new Map<ProjectFile, string>();
  const fileIdentity = (file: ProjectFile): string => {
    let fileKey = fileKeys.get(file);
    if (!fileKey) {
      fileKey = crypto.createHash('sha256').update(JSON.stringify([file.path, file.kind, file.content])).digest('hex');
      fileKeys.set(file, fileKey);
    }
    return fileKey;
  };
  const fact = <T>(stage: string, file: ProjectFile, dependency: unknown, compute: () => T): T => {
    if (opts.incremental === false) return compute();
    const key = JSON.stringify([stage, fileIdentity(file), dependency]);
    return validationFacts.get(key, compute, 2 * (file.content?.length || 0)) as T;
  };
  const canonicalMdReadCache = new Map<string, ReturnType<CanonicalMdValidationOptions['read']>>();
  const canonicalMd: CanonicalMdValidationOptions | undefined = opts.canonicalMd
    ? {
        ...opts.canonicalMd,
        read(root: string) {
          if (canonicalMdReadCache.has(root)) return canonicalMdReadCache.get(root);
          const loaded = opts.canonicalMd!.read(root);
          canonicalMdReadCache.set(root, loaded);
          return loaded;
        },
      }
    : undefined;
  const coverageGaps: ValidationCoverageGap[] = [];
  const parsedRules = parseProjectRules(project);
  const projectChecks = inspectProjectCheckProposal(project.files);
  if (projectChecks?.status === 'proposed') {
    coverageGaps.push({ check: 'project-checks.execution', filePath: PROJECT_CHECKS_PATH,
      reason: 'Project checks were declared. No approved execution verdict is available.' });
  }
  const structure = validateProjectStructure(project);

  // B82 / B93.10 — XML WELL-FORMEDNESS RUNS FIRST, ALWAYS.
  //
  // This engine already existed and deploy-verify already used it; the SHARED validator did not.
  // The cost of that gap was measured: one `</do_else>` closing a `<do_elseif>` reported
  // structuralErrors: 0 while the entire diplomacy subsystem was dead in-game for weeks. X4 drops
  // a malformed MD file whole, with no log line, so nothing downstream ever notices.
  //
  // It is deliberately an ERROR and deliberately first: a file that does not parse cannot be
  // meaningfully schema-checked, and every later finding on it would be noise.
  for (const file of project.files) {
    if (typeof file.content !== "string") continue;
    if (!/\.xml$/i.test(file.path)) continue;
    const wellformed = fact('xml', file, null, () => checkXmlWellformed(file.content!));
    if (wellformed.ok) continue;
    // Report every position, not just the first: a mismatched tag often produces a cascade and
    // the LAST one is frequently the real edit site.
    for (const err of wellformed.errors) {
      structure.push({
        severity: "error",
        code: "xml_not_wellformed",
        path: file.path,
        detail: `Line ${err.line}, column ${err.col}: ${err.message}. X4 discards a malformed file entirely and logs nothing, so everything it defines silently stops existing.`,
      } as any);
    }
  }

  const canonicalModId = (() => {
    const manifests = project.files.filter(file => file.path.replace(/\\/g, '/').toLowerCase() === 'content.xml');
    return (manifests.length === 1 ? readContentManifestIdentity(manifests[0].content)?.modId : null) || project.id;
  })();

  const luaSources = project.files.filter(file => /\.lua$/i.test(file.path) && typeof file.content === "string");
  const uiManifests = project.files.filter(file => file.path.replace(/\\/g, '/').toLowerCase() === 'ui.xml');
  const uiManifest = uiManifests[0];
  const mdRaiseSources = luaSources.length > 0
    ? project.files.filter(file => typeof file.content === 'string' && (file.kind === 'md' || classifyPath(file.path) === 'md') && file.content.includes('<raise_lua_event'))
    : [];
  const mdEventFieldDisplayProof = mdRaiseSources.length > 0
    ? collectMdEventFieldDisplayProof(mdRaiseSources.map(file => file.content as string))
    : undefined;
  const mdDisplayProofSignature = mdEventFieldDisplayProof?.size
    ? [...mdEventFieldDisplayProof.entries()].sort((a, b) => a[0].localeCompare(b[0]))
        .map(([ev, fields]) => [ev, [...fields.entries()].sort((a, b) => a[0].localeCompare(b[0]))])
    : null;
  const analyzeProjectLua = () => {
    const luaFiles = luaSources.map(file => {
      const rel = file.path.replace(/\\/g, "/");
      return {
        rel,
        text: file.content as string,
        source: "loose" as const,
        sourcePath: rel,
      };
    });
    const runtimeInventory = buildX4MenuLuaRuntimeInventory({
      uiXml: uiManifests.length > 1 ? '' : uiManifest?.content,
      luaFiles,
    });
    const menuLuaPaths = new Set(runtimeInventory.registrations.flatMap(row => row.lookupKey ? [row.lookupKey] : []));
    const extension = { folder: canonicalModId, id: canonicalModId, menuLuaPaths, runtimeInventory };
    const manifestOnly = !luaFiles.length && uiManifest ? [{
      rel: uiManifest.path, source: 'loose' as const, sourcePath: uiManifest.path, extension,
    }] : [];
    return analyzeLuaFiles(luaFiles.map(file => ({ ...file, extension })), manifestOnly, { mdEventFieldDisplayProof });
  };
  const luaInputs = [...luaSources, ...uiManifests];
  const mdProofBytes = mdDisplayProofSignature ? 2 * JSON.stringify(mdDisplayProofSignature).length : 0;
  const luaInputBytes = 2 * luaInputs.reduce((total, file) => total + file.path.length + (file.content?.length ?? 0), canonicalModId.length) + mdProofBytes;
  // Inventory and reporting consume ordered inputs. Keep absent and duplicate manifests
  // distinct, and bind the raw paths plus MD event display-name proofs so cache hits stay exact.
  const lua = opts.incremental !== false && luaInputs.length > 0 && luaInputBytes <= LUA_FACT_BUDGET
    ? projectLuaFacts.get(JSON.stringify([canonicalModId, luaSources.map(fileIdentity), uiManifests.map(fileIdentity), mdDisplayProofSignature]),
      analyzeProjectLua, luaInputBytes)
    : analyzeProjectLua();
  const luaErrors = lua.findings.filter(finding => finding.severity === "error").length;
  const luaWarnings = lua.findings.filter(finding => finding.severity === "warning").length;
  const references = referencesForProject(project, opts.references);
  const referenceGeneration = crypto.createHash('sha256').update(JSON.stringify(
    references ? Object.entries(references).map(([kind, values]) => [kind, [...(values || [])]]) : null,
  )).digest('hex');
  const structuralErrors = structure.filter(i => i.severity === "error").length;

  const schemaFindings: XsdDiagnostic[] = [];
  let mdSchemaAvailable = false;
  let aiSchemaAvailable = false;
  let mdIndexRef: ReturnType<typeof getSchemaIndex> | null = null;
  let aiIndexRef: ReturnType<typeof getAiSchemaIndex> = null;
  try {
    const mdIndex = getSchemaIndex();
    mdIndexRef = mdIndex;
    mdSchemaAvailable = !!mdIndex.loaded && mdIndex.elements.size > 0;
    if (mdSchemaAvailable) {
      for (const f of project.files) {
        if (isDedicatedScriptFile(f, "md")) {
          schemaFindings.push(...fact('md-schema', f, [resourceGeneration(mdIndex), referenceGeneration], () => validateXmlAgainstSchema(f.content, mdIndex, {
            filePath: f.path, domain: "mission_director", reportUnknownElements: true, references, strictStructure: true,
          })));
        }
      }
    }
    aiIndexRef = getAiSchemaIndex();
    aiSchemaAvailable = !!aiIndexRef?.loaded;
    if (aiIndexRef && aiSchemaAvailable) {
      for (const f of project.files) {
        if (isDedicatedScriptFile(f, "aiscript")) {
          const aiIndex = aiIndexRef;
          schemaFindings.push(...fact('ai-schema', f, [resourceGeneration(aiIndex), referenceGeneration], () => validateXmlAgainstSchema(f.content, aiIndex, {
            filePath: f.path, domain: "ai_scripts", reportUnknownElements: true, references, strictStructure: true,
          })));
        }
      }
    }
  } catch { coverageGaps.push({ check: 'schema.execution', reason: 'The schema check failed internally before completing; not a mod defect.' }); }
  if (!mdSchemaAvailable && project.files.some(file => isDedicatedScriptFile(file, 'md'))) {
    coverageGaps.push({ check: 'schema.md', reason: 'Required md.xsd/common.xsd index unavailable; MD schema validation did not run.' });
  }
  if (!aiSchemaAvailable && project.files.some(file => isDedicatedScriptFile(file, 'aiscript'))) {
    coverageGaps.push({ check: 'schema.aiscript', reason: 'Required aiscripts.xsd index unavailable; AI-script schema validation did not run.' });
  }

  // B46P2: route the non-md/aiscripts subset (factions/gamestarts/wares/jobs/ui/t + diff
  // patches) to their real game schemas via the phase-1 registry. Degrades to an empty
  // route list on schema-less instances — never wrong-schema noise.
  let routed: RoutedFileResult[] = [];
  let schemaRegistryRef: SchemaRegistry | null = null;
  try {
    const resolved = resolveXsdConfig();
    const referenceLibraries = path.join(resolved.x4ReferenceRoot, "libraries");
    const referenceUiSchemas = path.join(resolved.x4ReferenceRoot, "ui", "core");
    const useReferenceSchemas = fs.existsSync(referenceLibraries);
    const registry = (useReferenceSchemas || resolved.schemaDir || resolved.x4GamePath)
      ? discoverSchemaRegistry(
          useReferenceSchemas ? referenceLibraries : resolved.schemaDir,
          useReferenceSchemas ? referenceUiSchemas : resolved.x4GamePath || undefined,
          useReferenceSchemas ? { signature: `${schemaFilesSignature(referenceLibraries)}|${schemaFilesSignature(referenceUiSchemas)}` } : undefined,
        )
      : null;
    schemaRegistryRef = registry;
    const domains = new Map(registry?.domains.map(domain => [domain.domain, domain]));
    routed = project.files.filter(f => typeof f.content === 'string').flatMap(file => {
      const route = routeProjectFile(file.path, file.content!);
      if (!route) return [];
      // Resolve the current index BEFORE a hit: changed includes/availability must invalidate.
      const index = buildRouteIndex(route, domains);
      return fact('routed-schema', file, [resourceGeneration(index), referenceGeneration, useReferenceSchemas, [...CORPUS_PROVEN_DOMAINS]],
        () => validateRoutedFiles([{ path: file.path, content: file.content! }], registry, { references, strictStructure: useReferenceSchemas }));
    });
    for (const r of routed) schemaFindings.push(...r.findings);
  } catch { coverageGaps.push({ check: 'schema.routing', reason: 'Schema routing failed internally before completing; not a mod defect.' }); }
  for (const route of routed.filter(route => !route.domainAvailable)) {
    coverageGaps.push({ check: `schema.${route.route.domain}`, filePath: route.path, reason: 'The governing game schema is unavailable; this schema check did not run.' });
  }

  // A loader manifest cannot be declared validated when its governing schema
  // was never loaded. Keep other domains' existing availability policy intact.
  for (const file of project.files.filter(f => f.path.replace(/\\/g, '/').toLowerCase() === 'ui.xml')) {
    if (!routed.some(r => r.path === file.path && r.domainAvailable)) {
      schemaFindings.push({ severity: 'error', domain: 'addon', filePath: file.path,
        code: 'UI_SCHEMA_UNAVAILABLE', message: 'ui.xml validation unavailable: the addon schema could not be loaded.' });
    }
  }

  // Apply mod-owned <diff> files to the effective official document in memory, then
  // validate the result. This catches selectors that are syntactically valid but dead,
  // broad selectors that unexpectedly hit many nodes, and structurally illegal outcomes.
  const diffSimulation: ProjectValidationResult['diffSimulation']['files'] = [];
  const diffExpressionFindings: MdPitfallFinding[] = [];
  const diffMdRuntimeFindings: MdPitfallFinding[] = [];
  const effectiveMdContextInspected = new Set<string>();
  const hasMdDiffs = project.files.some(isProjectMdDiff);
  const effectiveMdFacts = new Map<string, MdEffectiveLibraryInput>();
  let mdReferenceRoot: string | undefined;
  try {
    const resolved = resolveXsdConfig();
    mdReferenceRoot = resolved.x4ReferenceRoot;
    for (const file of project.files) {
      if (typeof file.content !== 'string' || sniffRootElement(file.content) !== 'diff') continue;
      const relativePath = file.path.replace(/\\/g, '/').replace(/^\.\//, '');
      try {
        const effective = resolveEffectiveReferenceDocument(resolved.x4ReferenceRoot, relativePath);
        const entry: ProjectValidationResult['diffSimulation']['files'][number] = {
          path: relativePath,
          available: effective.available,
          sources: effective.sources,
          overlayFindings: effective.findings,
          referenceGaps: [],
          findings: [],
          postApplyFindings: [],
        };
        if (effective.available && !effective.complete) {
          for (const finding of effective.incompleteFindings) {
            entry.referenceGaps.push({ check: 'diff.reference', filePath: relativePath,
              reason: `Effective reference composition is incomplete: ${finding.source} (${finding.path}) ${finding.code}`
                + `${finding.operation === undefined ? '' : ` operation ${finding.operation + 1}`}: ${finding.message.slice(0, 320)}` });
          }
          coverageGaps.push(...entry.referenceGaps);
        } else if (effective.available && effective.content !== undefined) {
          const kind = file.kind || classifyPath(relativePath);
          const scriptKind = file.kind === 'md' || file.kind === 'aiscript' ? file.kind : classifyPath(relativePath);
          const script = scriptKind === 'md' || scriptKind === 'aiscript';
          const index = scriptKind === 'md' ? mdIndexRef : aiIndexRef;
          const effectiveIndex = kind === 'md' ? mdIndexRef : kind === 'aiscript' ? aiIndexRef : null;
          const canonicalContent = effective.content;
          const authoredContent = file.content;
          const analyze = (): EffectiveDiffValidationFacts => {
            const expressionFindings: MdPitfallFinding[] = [];
            const runtimeFindings: MdPitfallFinding[] = [];
            const localGaps: ValidationCoverageGap[] = [];
            let postApplyFindings: XsdDiagnostic[] = [];
            let mdFacts: MdEffectiveLibraryInput | undefined;
            const needsPostApplyXml = Boolean(effectiveIndex?.loaded)
              || Boolean(schemaRegistryRef && routeProjectFile(relativePath, canonicalContent) !== null);
            const simulation = simulateXmlDiff(canonicalContent, authoredContent, {
              ...(script ? { attributeProvenance: true, ...(scriptKind === 'md' ? { elementProvenance: true } : {}) } : {}),
              skipSerialize: !needsPostApplyXml,
            });
            if (simulation.ok) {
              if (scriptKind === 'md') {
                mdFacts = diffMdLibraryPurposeFacts(relativePath, simulation.elementProvenance);
                // Consume one composed document while its actual identities are available;
                // only compact findings/coverage escape this pass.
                try {
                  const returns = lintEffectiveMdCueReturns(relativePath, simulation.elementProvenance);
                  runtimeFindings.push(...returns.findings);
                  for (const gap of returns.gaps) localGaps.push({ check: EFFECTIVE_MD_RETURN_CHECK, ...gap });
                } catch {
                  localGaps.push({ check: EFFECTIVE_MD_RETURN_CHECK, filePath: relativePath,
                    reason: 'Effective MD return ownership analysis failed internally; no result is claimed.' });
                }
                try {
                  const events = lintEffectiveMdDestroyedEvents(relativePath, simulation.elementProvenance);
                  runtimeFindings.push(...events.findings);
                  for (const gap of events.gaps) localGaps.push({ check: EFFECTIVE_MD_DESTROYED_EVENT_CHECK, ...gap });
                } catch {
                  localGaps.push({ check: EFFECTIVE_MD_DESTROYED_EVENT_CHECK, filePath: relativePath,
                    reason: 'Effective MD destruction event analysis failed internally. No event-source result is claimed.' });
                }
              }
              if (script) {
                const seen = new Set<string>();
                const gaps = new Set<string>();
                for (const gap of simulation.attributeAttributionGaps ?? []) {
                  if (isScriptExpressionAttribute(gap.elementName, gap.attributeName, index)) {
                    gaps.add(`Operation ${gap.operation + 1} ${gap.elementName}/@${gap.attributeName}: ${gap.reason}`);
                  }
                }
                for (const assignment of simulation.attributeAssignments ?? []) {
                  const findings = lintScriptExpressionValue({ ...assignment, schema: index, filePath: relativePath,
                    locate: offset => {
                      const position = assignment.payload.locate(offset);
                      if (!position) gaps.add(`Operation ${assignment.operation + 1} ${assignment.elementName}/@${assignment.attributeName}: authored token position unavailable.`);
                      return position;
                    },
                  });
                  for (const finding of findings) {
                    const key = JSON.stringify([assignment.operation, finding.code, finding.sourceRef, finding.line, finding.column, finding.detail]);
                    if (!seen.has(key)) { seen.add(key); expressionFindings.push(finding); }
                  }
                }
                for (const reason of gaps) localGaps.push({ check: 'diff.expressions', filePath: relativePath, reason });
              }
              const validateEffective = (content: string): XsdDiagnostic[] => {
                if (effectiveIndex?.loaded) {
                  const domain = kind === 'md' ? 'mission_director' : 'ai_scripts';
                  const validate = () => validateXmlAgainstSchema(content, effectiveIndex, {
                    filePath: relativePath, domain, reportUnknownElements: true,
                    references, strictStructure: true,
                  });
                  const sourceBytes = 2 * (relativePath.length + content.length);
                  if (opts.incremental === false || sourceBytes > EFFECTIVE_SCHEMA_FACT_BUDGET) return validate();
                  // The caller already resolved the current overlay and schema. Cache
                  // diagnostics for those exact inputs, without holding either XML tree.
                  const contentHash = crypto.createHash('sha256').update(content, 'utf16le').digest('hex');
                  const key = JSON.stringify([relativePath, domain, resourceGeneration(effectiveIndex), referenceGeneration, contentHash]);
                  return effectiveSchemaFacts.get(key, validate, sourceBytes);
                }
                if (schemaRegistryRef) {
                  return validateRoutedFiles([{ path: relativePath, content }], schemaRegistryRef, {
                    references, strictStructure: true,
                  }).flatMap(result => result.findings);
                }
                return [];
              };
              if (needsPostApplyXml) {
                const diagnosticKey = (finding: XsdDiagnostic) => [
                  finding.severity, finding.domain, finding.code, finding.sourceRef, finding.message,
                ].join('|');
                const baseline = new Set(validateEffective(canonicalContent).map(diagnosticKey));
                postApplyFindings = validateEffective(simulation.content)
                  .filter(finding => !baseline.has(diagnosticKey(finding)));
              }
            } else if (script) {
              localGaps.push({ check: 'diff.expressions', filePath: relativePath,
                reason: 'Patch simulation failed; effective expression values were not checked.' });
            }
            const mdComplete = !mdFacts || (!('unavailable' in mdFacts)
              && !mdFacts.referenceUnavailable && mdFacts.gaps.length === 0);
            return {
              findings: simulation.findings, postApplyFindings, expressionFindings, runtimeFindings,
              coverageGaps: localGaps, mdFacts,
              reusable: simulation.ok && mdComplete && localGaps.length === 0,
            };
          };
          const sourceBytes = 2 * (canonicalContent.length + authoredContent.length);
          // Effective resolution and its current lineage are deliberately outside the cache.
          // Routed registry identity alone cannot establish its current schema dependencies.
          // Cache only dedicated, loaded script analyses, without composed text or DOM provenance.
          const analysis = opts.incremental === false || !effectiveIndex?.loaded || sourceBytes > EFFECTIVE_DIFF_FACT_BUDGET
            ? analyze()
            : effectiveDiffFacts.get(JSON.stringify([
                fileIdentity(file), relativePath, resourceGeneration(index), resourceGeneration(effectiveIndex), referenceGeneration,
                crypto.createHash('sha256').update(canonicalContent, 'utf16le').digest('hex'),
              ]), analyze, sourceBytes);
          entry.findings = analysis.findings;
          entry.postApplyFindings = analysis.postApplyFindings;
          diffExpressionFindings.push(...analysis.expressionFindings);
          diffMdRuntimeFindings.push(...analysis.runtimeFindings);
          coverageGaps.push(...analysis.coverageGaps);
          if (analysis.mdFacts) {
            effectiveMdFacts.set(relativePath, analysis.mdFacts);
            effectiveMdContextInspected.add(relativePath);
          }
        } else {
          entry.findings.push({
            severity: 'warning', code: 'DIFF_SELECTOR_ZERO',
            message: `No canonical base document exists for ${relativePath}; selector application could not be proven.`,
          });
        }
        diffSimulation.push(entry);
      } catch {
        coverageGaps.push({ check: 'diff.simulation', filePath: relativePath,
          reason: 'Patch analysis failed internally before completing; effective validation is unavailable.' });
      }
    }
  } catch {
    if (project.files.some(file => typeof file.content === 'string' && sniffRootElement(file.content) === 'diff')) {
      coverageGaps.push({ check: 'diff.simulation', reason: 'Patch analysis could not initialize the canonical reference configuration.' });
    }
  }

  const referencesAnalysis = validateCrossFileWithMdContext(project, {
    hasMdDiffs, mdReferenceRoot, canonicalMd,
    readDiffFacts(_file, relativePath) {
      if (!effectiveMdContextInspected.has(relativePath)) {
        coverageGaps.push({ check: EFFECTIVE_MD_RETURN_CHECK, filePath: relativePath,
          reason: 'Effective MD composition or element provenance was unavailable; return ownership was not checked.' });
        coverageGaps.push({ check: EFFECTIVE_MD_DESTROYED_EVENT_CHECK, filePath: relativePath,
          reason: 'Effective MD composition or element provenance was unavailable. Destruction event sources were not checked.' });
      }
      return effectiveMdFacts.get(relativePath);
    },
    readPlainFacts(file, relativePath) {
      return fact('canonical-md-authored-facts', file, null,
        () => plainMdLibraryPurposeFacts(relativePath, file.content!, { status: 'absent' }));
    },
  });
  const { cueIndex, crossFile } = referencesAnalysis;
  coverageGaps.push(...referencesAnalysis.coverageGaps);

  // MD/AI files intentionally pass through the dedicated indexes and the general
  // registry router. Collapse identical diagnostics at this shared boundary so a
  // single schema violation is never reported twice to API/editor consumers.
  const seenSchemaFindings = new Set<string>();
  for (let index = schemaFindings.length - 1; index >= 0; index--) {
    const finding = schemaFindings[index];
    const key = [finding.severity, finding.filePath, finding.line, finding.code, finding.sourceRef, finding.message].join('|');
    if (seenSchemaFindings.has(key)) schemaFindings.splice(index, 1);
    else seenSchemaFindings.add(key);
  }

  const aiscriptLint: ProjectAiscriptFinding[] = [];
  let runScript: ProjectValidationResult['summary']['aiRunScript'];
  try {
    const legalTypes = getAiOrderParamTypes(aiIndexRef);
    const legalTypeKey = [...legalTypes];
    const analyses: Parameters<typeof lintAiscriptCalls>[0][number][] = [];
    for (const f of project.files) {
      if (f.kind !== "aiscript" && classifyPath(f.path) !== "aiscript") continue;
      const analysis = fact('aiscript-analysis', f, legalTypeKey, () => analyzeAiscript(f.content ?? '', legalTypes));
      analyses.push({ path: f.path, analysis });
      for (const finding of analysis.findings) {
        aiscriptLint.push({ ...finding, filePath: f.path });
      }
    }
    const { findings, ...coverage } = lintAiscriptCalls(analyses);
    for (const finding of findings) aiscriptLint.push(finding);
    if (coverage.checked || coverage.skipped) runScript = coverage;
  } catch { coverageGaps.push({ check: 'aiscript.lint', reason: 'AI-script analysis failed before completing.' }); }

  const scriptPropertyFindings: ProjectScriptPropertyFinding[] = [];
  const propertyResource = opts.scriptPropertyIndex === undefined ? getScriptPropertyIndex() : opts.scriptPropertyIndex;
  const spIndex = propertyResource?.loaded ? propertyResource : null;
  if (!spIndex && project.files.some(file => ['md', 'aiscript'].includes(classifyPath(file.path)))) {
    coverageGaps.push({ check: 'scriptproperties', reason: 'Required scriptproperties.xml index unavailable; property checks did not run.' });
  }
  const propertyGeneration = resourceGeneration(spIndex);
  // Keep the original whole-file-list implementation as the independent full-run oracle and
  // for duplicate paths, whose existing ordered merge semantics are not file-independent.
  const fullSymbols = opts.incremental === false || new Set(project.files.map(file => file.path)).size !== project.files.length;
  const symbolFacts = spIndex && !fullSymbols ? project.files.filter(f => typeof f.content === 'string').map(file =>
    fact('symbols', file, propertyGeneration, () => {
      const symbols = buildProjectSymbols([file], spIndex);
      return { path: file.path, variables: symbols.variables, types: symbols.variableTypesFor(file.path) };
    })) : [];
  const symbolTypes = new Map(symbolFacts.map(symbol => [symbol.path, symbol.types]));
  const projectSymbols = spIndex ? fullSymbols ? buildProjectSymbols(project.files, spIndex) : {
    variables: symbolFacts.flatMap(symbol => symbol.variables),
    variableTypesFor: (filePath: string) => symbolTypes.get(filePath) || {},
  } : null;
  if (spIndex) {
    for (const f of project.files) {
      const k = f.kind || classifyPath(f.path);
      if ((k === "md" || k === "aiscript") && typeof f.content === "string") {
        const variableTypes = projectSymbols?.variableTypesFor(f.path);
        const schema = k === 'md' ? mdIndexRef : aiIndexRef;
        const source = f.content;
        const root = k === 'md' ? 'mdscript' : 'aiscript';
        scriptPropertyFindings.push(...fact('properties', f, [propertyGeneration, variableTypes, resourceGeneration(schema)], () => {
          const canOfferCorrection = /\.xml$/i.test(f.path)
            && sniffRootElement(source) === root && fact('xml', f, null, () => checkXmlWellformed(source)).ok;
          const findings = lintScriptPropertyChains(source, spIndex, {
            filePath: f.path,
            variableTypes,
            correctionAttribute: canOfferCorrection
              ? (element, attribute) => isScriptExpressionAttribute(element, attribute, schema)
              : undefined,
          });
          const sourceSha256 = findings.some(finding => finding.correction)
            ? crypto.createHash('sha256').update(source).digest('hex')
            : undefined;
          return findings.map(({ correction, ...finding }) => correction && sourceSha256
            ? { ...finding, correction: { ...correction, sourceSha256 } }
            : finding);
        }));
        if (opts.propertyPrecedent) {
          const precedent = opts.propertyPrecedent;
          scriptPropertyFindings.push(...fact('vanilla-precedent', f, [propertyGeneration, precedent.typedReads, precedent.files], () =>
            lintVanillaPropertyPrecedent(source, spIndex, precedent, { filePath: f.path }).map((hit): ProjectScriptPropertyFinding => ({
              code: hit.code,
              severity: hit.severity,
              chain: hit.chain.trim(),
              segment: hit.property,
              filePath: f.path,
              line: hit.line,
              column: hit.column,
              typeContext: { datatype: hit.datatype, confidence: 'declared' },
              suggestions: hit.alternatives,
              detail: hit.detail,
            }))));
        }
      }
    }
  }

  // Normal validation never rereads the corpus for an editor action. An offer describes the
  // loaded vocabulary. The explicit review/apply recheck verifies the exact current contributors.
  const correctionAuthority = opts.scriptPropertyAuthority && scriptPropertyCorrectionAuthority(
    spIndex, scriptPropertyFindings, opts.scriptPropertyAuthority === 'verify',
    opts.scriptPropertyAuthority === 'verify' ? scriptPropertyInputsAreCurrent : undefined,
  );

  const referenceFindings: ReferenceLiteralFinding[] = [];
  if (references) {
    for (const f of project.files) {
      if (typeof f.content !== 'string') continue;
      const kind = f.kind || classifyPath(f.path);
      // The pure linter is quiet outside its explicit expression/attribute/API
      // shapes, so running it for every textual project file also covers generic
      // XML categories without inventing a non-existent `xml` classifier kind.
      referenceFindings.push(...fact('references', f, referenceGeneration, () => lintReferenceLiterals(f.content!, references, { filePath: f.path, kind })));
    }
  }

  // Corpus-grounded MD pitfall lints (dead UI listeners, offer-accept keyword refs,
  // param3 bare-key reads). Union-aware where the scriptproperty index is available.
  // A different MD file can supply a writer or invalidate namespace authority.
  // Bind both the project context and each consuming file fact to that complete input set.
  const variableFiles = project.files.filter(file => file.kind === 'md' || classifyPath(file.path) === 'md');
  const includedMd = new Set(variableFiles.map(file => authoredMdSourcePath(file.path)));
  const skippedMd = new Set<string>();
  for (const skipped of opts.canonicalMd?.skippedFiles ?? []) {
    const path = authoredMdSourcePath(skipped.path);
    if (isAuthoredMdInventoryPath(authoredMdSourceKey(path), skipped.directory) && !includedMd.has(path)) skippedMd.add(path);
  }
  const omittedMd = { paths: [...skippedMd].sort().slice(0, MAX_FILES), additionalCount: Math.max(0, skippedMd.size - MAX_FILES) };
  const omittedIdentity = skippedMd.size ? crypto.createHash('sha256').update(JSON.stringify(omittedMd)).digest('hex') : null;
  const variableDependency = [resourceGeneration(mdIndexRef), variableFiles.map(fileIdentity).sort(), omittedIdentity];
  const variableInputBytes = 2 * (variableFiles.reduce((total, file) => total + file.path.length + (file.content?.length ?? 0), 0)
    + omittedMd.paths.reduce((total, path) => total + path.length, 0));
  const buildVariableContext = () => buildMdVariableAvailabilityContext(variableFiles, mdIndexRef, omittedMd);
  const variableAvailability = opts.incremental === false ? buildVariableContext()
    : (validationFacts.get(JSON.stringify(['md-variable-context', variableDependency]), buildVariableContext, variableInputBytes) as ReturnType<typeof buildMdVariableAvailabilityContext>);
  const initialStateGaps: ValidationCoverageGap[] = [...variableAvailability.inputGaps];
  const pitfallFindings: MdPitfallFinding[] = [...diffExpressionFindings, ...diffMdRuntimeFindings];
  const projectWrittenVariables = (() => {
    if (skippedMd.size > 0) return undefined;
    const set = new Set<string>();
    for (const vf of variableFiles) {
      if (typeof vf.content !== 'string') continue;
      for (const m of vf.content.matchAll(/\b(?:name|result|groupname|valuename|counter|destination)\s*=\s*["']([^"']+)["']/gi)) {
        for (const vm of m[1].matchAll(/\$[A-Za-z_]\w*/g)) set.add(vm[0].toLowerCase());
      }
      for (const pm of vf.content.matchAll(/<param\b[^>]*\bname\s*=\s*["']([A-Za-z_]\w*)["']/gi)) {
        set.add(`$${pm[1].toLowerCase()}`);
      }
    }
    return set;
  })();
  const writtenVarsSignature = projectWrittenVariables
    ? crypto.createHash('sha256').update(JSON.stringify([...projectWrittenVariables].sort())).digest('hex')
    : null;
  for (const f of project.files) {
    if (typeof f.content !== "string") continue;
    const pathKind = classifyPath(f.path);
    if (f.kind === "md" || pathKind === "md") {
      const md = fact('pitfalls', f, [propertyGeneration, variableDependency, writtenVarsSignature], () => {
        const gaps: ValidationCoverageGap[] = [];
        const findings = lintMdPitfalls(f.content!, {
          propertyUnion: spIndex?.union, propertyIndex: spIndex || undefined, filePath: f.path,
          variableAvailability: variableAvailability.context, initialStateGaps: gaps,
          projectWrittenVariables,
        });
        return { findings, gaps };
      });
      pitfallFindings.push(...md.findings);
      initialStateGaps.push(...md.gaps);
    }
    const kind = f.kind === "md" || f.kind === "aiscript" ? f.kind : pathKind;
    if (kind === "md" || kind === "aiscript") {
      const index = kind === "md" ? mdIndexRef : aiIndexRef;
      const expressions = fact('script-expressions', f, resourceGeneration(index),
        () => lintScriptExpressions(f.content!, index, f.path));
      for (const finding of expressions) pitfallFindings.push(finding);
    }
  }

  // Advisory unknown-script check for md.<Script>.<Cue> when the official canonical MD catalog
  // is loaded, no MD files were skipped, and content.xml declares no external third-party mod dependencies.
  const rootManifestFile = project.files.find(f => typeof f.content === 'string' && f.path.replace(/\\/g, '/').toLowerCase() === 'content.xml');
  const hasSkippedMdInventory = Boolean(canonicalMd?.skippedFiles?.some(file => isAuthoredMdInventoryPath(authoredMdSourceKey(file.path), file.directory)));
  const mdReferenceContextIncomplete = referencesAnalysis.coverageGaps.some(gap => gap.check === 'md.reference_context');
  if (rootManifestFile?.content && canonicalMd && !hasSkippedMdInventory && !mdReferenceContextIncomplete && mdReferenceRoot) {
    const hasThirdPartyDep = [...rootManifestFile.content.matchAll(/<dependency\b[^>]*\bid\s*=\s*["']([^"']+)["']/gi)]
      .some(m => !/^ego_dlc_/i.test(m[1].trim()));
    if (!hasThirdPartyDep) {
      const knownProjectMdNames = new Set<string>();
      for (const vf of variableFiles) {
        if (typeof vf.content !== 'string') continue;
        const hm = /<mdscript\b[^>]*\bname\s*=\s*["']([^"']+)["']/i.exec(vf.content);
        if (hm) knownProjectMdNames.add(hm[1].trim().toLowerCase());
      }
      const externalQualifiedRefs = cueIndex.references.flatMap(ref => {
        const qm = /^md\.([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/.exec(ref.ref.trim());
        if (!qm) return [];
        const scriptKey = qm[1].toLowerCase();
        return knownProjectMdNames.has(scriptKey) ? [] : [{ ref, scriptName: qm[1], scriptKey }];
      });
      const readyCat = externalQualifiedRefs.length > 0 ? canonicalMd.read(mdReferenceRoot) : undefined;
      if (readyCat) {
        for (const { ref, scriptName, scriptKey } of externalQualifiedRefs) {
          if (readyCat.providers.has(scriptKey)) continue;
          pitfallFindings.push({
            code: 'md.unknown_script_reference',
            severity: 'warning',
            filePath: ref.file,
            line: ref.line,
            column: ref.column,
            sourceRef: ref.sourceRef || ref.ref,
            detail: `Mission Director reference "${ref.ref}" names script "${scriptName}", which does not exist in this project or the canonical X4 corpus (and content.xml declares no external mod dependency).`,
          });
        }
      }
    }
  }

  initialStateGaps.sort((a, b) => {
    const left = a.filePath ?? '', right = b.filePath ?? '';
    return left < right ? -1 : left > right ? 1 : (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0);
  });
  coverageGaps.push(...initialStateGaps);

  // B63 (registry refactor): the per-basename content lints (jobs/wares/factions) share ONE loop via a
  // small table — adding a domain is a spec entry, not a copy-pasted per-file loop (the recurring
  // duplication hazard, banked 3×). Each `run` returns null to disable the lint (honest degrade when no
  // vocabulary was injected). Behavior is byte-identical to the prior three separate loops (golden-verified:
  // each sink is filled in the same file order, and flatten reads them in the same order). The game ships
  // NO XSD for jobs/wares CONTENT; factions.xsd doesn't check relation bounds / target resolution. All
  // findings are advisory WARNING and never flip `ok` (see the flatten mapping + the `ok` computation).
  const jobsLintFindings: JobLintFinding[] = [];
  const waresLintFindings: WareLintFinding[] = [];
  const factionFindings: FactionLintFinding[] = [];
  const godFindings: GodLintFinding[] = [];
  const jobsVocab = opts.jobsVocabulary;
  const waresVocab = opts.waresVocabulary;
  // B63/A2: known macro set for god.xml resolution = the reference-set macros (now including maps/ sector
  // macros after B63) UNION the mod's OWN <macro name> defs (a mod adding a new sector must not cry wolf).
  // Undefined when the reference set is empty (object index not built) → the god lint skips (honest degrade).
  const knownMacros: Set<string> | undefined = (() => {
    if (!references?.macros || references.macros.size === 0) return undefined;
    const set = new Set<string>([...references.macros].map(m => m.toLowerCase()));
    for (const f of project.files) {
      if (typeof f.content !== "string") continue;
      for (const m of f.content.matchAll(/<macro\b[^>]*\bname\s*=\s*"([^"]+)"/gi)) set.add(m[1].toLowerCase());
    }
    return set;
  })();
  const basenameLints: Array<{ basename: string; sink: unknown[]; run: (content: string) => unknown[] | null }> = [
    { basename: "jobs.xml", sink: jobsLintFindings, run: c => jobsVocab ? lintJobsContent({ jobsXml: c, vocabulary: jobsVocab }).findings : null },
    { basename: "wares.xml", sink: waresLintFindings, run: c => waresVocab ? lintWaresContent({ waresXml: c, vocabulary: waresVocab }).findings : null },
    { basename: "factions.xml", sink: factionFindings, run: c => lintFactionRelations({ factionsXml: c, knownFactions: references?.factions }).findings },
    { basename: "god.xml", sink: godFindings, run: c => knownMacros ? lintGodMacros({ godXml: c, knownMacros }).findings : null },
  ];
  for (const f of project.files) {
    if (typeof f.content !== "string") continue;
    const base = f.path.replace(/\\/g, "/").split("/").pop() || "";
    for (const spec of basenameLints) {
      if (base !== spec.basename) continue;
      const r = spec.run(f.content);
      if (r) spec.sink.push(...r);
    }
  }

  // B62b: t-file (localization) reference integrity — flags a {page,id} text reference that targets a
  // page THIS MOD defines but whose entry id is missing (a typo in the modder's own text). Uses the
  // mod's OWN t-files (no vanilla index) → cry-wolf-safe; always runs. Advisory WARNING.
  const strFiles = project.files.filter(f => typeof f.content === "string").map(f => ({ path: f.path, content: f.content as string }));
  const modOnlyTextIndex = buildModTextIndex(strFiles);
  const effectiveDepTextFiles = modOnlyTextIndex.ownedPages.size === 0
    ? undefined
    : (opts.dependencyTextFiles ?? resolveInheritedDependencyTextFiles({
        projectId: crossFile.deps.manifest?.id || project.id,
        dependencies: crossFile.deps.dependencies,
        ownedPages: modOnlyTextIndex.ownedPages,
        sourceRoot: opts.sourceRoot,
      }));
  const tFileFindings: TextRefFinding[] = lintTextReferences({
    files: strFiles,
    index: effectiveDepTextFiles && effectiveDepTextFiles.length > 0
      ? buildModTextIndex(strFiles, effectiveDepTextFiles)
      : modOnlyTextIndex,
    registeredLuaPaths: registeredX4MenuLuaPaths(uiManifest?.content),
  }).findings;
  // #169: duplicate `<t id="...">` entries within the same page and language (advisory WARNING).
  const tDuplicateFindings: DuplicateTextFinding[] = lintDuplicateTextEntries({ tFiles: strFiles }).findings;
  // B62b phase 2: translation coverage across the mod's own language files (corpus-verified 0-gap-safe).
  const tCoverageFindings: TranslationCoverageFinding[] = lintTranslationCoverage({ tFiles: strFiles }).findings;

  // (factions.xml relations lint is handled by the basename-lint registry above — B63/A1.)

  // B62c: version-migration / deprecation lint — flags constructs a game update renamed/removed
  // (grounded in Egosoft's Breaking Changes wiki, corpus-verified: 399 vanilla 9.0 scripts lint clean).
  // No injected data — the ruleset is embedded. Advisory WARNING; never flips `ok` (see below + flatten).
  const migrationFindings: MigrationFinding[] = lintMigration({
    files: project.files.filter(f => typeof f.content === "string").map(f => ({ path: f.path, content: f.content as string })),
  }).findings;
  const pathCaseFindings: PathCaseLintFinding[] = lintPathCase({
    files: project.files,
    modId: canonicalModId || undefined,
  }).findings;

  const schemaErrors = schemaFindings.filter(d => d.severity === "error").length;
  const aiscriptErrors = aiscriptLint.filter(d => d.severity === "error").length;
  const mdPitfallErrors = pitfallFindings.filter(finding => finding.severity === "error").length;
  const diffErrors = diffSimulation.reduce((count, file) => count
    + file.findings.filter(finding => finding.severity === 'error').length
    + file.postApplyFindings.filter(finding => finding.severity === 'error').length, 0);
  const diffWarnings = diffSimulation.reduce((count, file) => count
    + file.findings.filter(finding => finding.severity === 'warning').length
    + file.postApplyFindings.filter(finding => finding.severity === 'warning').length, 0);
  let rules = evaluateProjectRuleContracts(parsedRules, {
    registered: crossFile.mdLua.registered,
    payloadReads: crossFile.mdLua.payload.reads,
    payloadWrites: crossFile.mdLua.payload.writes,
  });
  const additiveEnforced = opts.additiveOnly === true || (parsedRules.valid && parsedRules.config?.additiveOnly === true);
  let additiveVanillaIndex = opts.vanillaAdditiveIndex;
  if (!additiveVanillaIndex) {
    const resolvedRoot = mdReferenceRoot ?? (() => {
      try { return resolveXsdConfig().x4ReferenceRoot; } catch { return ''; }
    })();
    const canConsultCanonicalMd = Boolean(resolvedRoot && canonicalMd && !hasSkippedMdInventory);
    const catalog = canConsultCanonicalMd
      ? (additiveEnforced ? canonicalMd!.read(resolvedRoot) : canonicalMdReadCache.get(resolvedRoot))
      : undefined;
    additiveVanillaIndex = loadVanillaAdditiveIndex(resolvedRoot, {
      canonicalMdCatalog: catalog,
      allowSyncMdCatalog: additiveEnforced && !hasSkippedMdInventory,
    });
  }
  const additiveGuard = evaluateAdditiveOnlyGuard({
    project,
    enforced: additiveEnforced,
    vanillaIndex: additiveVanillaIndex,
  });
  const additiveErrors = additiveGuard.findings.length;
  coverageGaps.push(...additiveGuard.coverageGaps);
  const result: ProjectValidationResult = {
    ok: structuralErrors === 0 && cueIndex.unresolved.length === 0 && crossFile.ok
      && schemaErrors === 0 && aiscriptErrors === 0 && mdPitfallErrors === 0 && diffErrors === 0 && rules.valid
      && additiveErrors === 0 && luaErrors === 0 && projectChecks?.status !== 'invalid',
    summary: {
      files: project.files.length,
      luaFiles: lua.filesScanned,
      luaErrors,
      luaWarnings,
      x4UiFiles: lua.x4UiSummary.filesAnalyzed,
      x4UiErrors: lua.x4UiSummary.errorCount,
      x4UiWarnings: lua.x4UiSummary.warningCount,
      x4UiUnverified: lua.x4UiSummary.unverifiedCount,
      x4UiTruncated: lua.x4UiSummary.truncatedCount,
      structuralErrors,
      definedCues: cueIndex.defined.length,
      cueReferences: crossFile.summary.cueReferences,
      unresolvedCueRefs: crossFile.summary.unresolvedCueRefs,
      crossFileErrors: crossFile.summary.errors,
      mdLuaMissingRegisters: crossFile.summary.mdLuaMissingRegisters,
      luaMdMissingListeners: crossFile.summary.luaMdMissingListeners,
      schemaErrors,
      schemaWarnings: schemaFindings.filter(d => d.severity === "warning").length,
      aiscriptErrors,
      ...(runScript ? { aiRunScript: runScript } : {}),
      scriptPropertyWarnings: scriptPropertyFindings.filter(finding => finding.severity === 'warning').length,
      mdPitfallErrors,
      mdPitfallWarnings: pitfallFindings.filter(finding => finding.severity === "warning").length,
      jobsContentWarnings: jobsLintFindings.length,
      waresContentWarnings: waresLintFindings.length,
      migrationWarnings: migrationFindings.length,
      tFileRefWarnings: tFileFindings.length,
      tFileDuplicateWarnings: tDuplicateFindings.length,
      tFileCoverageWarnings: tCoverageFindings.length,
      factionRelationWarnings: factionFindings.length,
      godMacroWarnings: godFindings.length,
      pathCaseWarnings: pathCaseFindings.length,
      referenceWarnings: referenceFindings.length,
      diffErrors,
      diffWarnings,
      rulesErrors: rules.findings.length,
      additiveErrors,
      rawWarnings: 0,
      suppressedWarnings: 0,
      activeWarnings: 0,
    },
    structure,
    lua,
    cueIndex,
    crossFile,
    schema: {
      mdAvailable: mdSchemaAvailable,
      aiscriptAvailable: aiSchemaAvailable,
      findings: schemaFindings,
      routed: routed.map(({ path: p, route, domainAvailable, severityCapped }) => ({ path: p, route, domainAvailable, severityCapped })),
    },
    aiscript: { findings: aiscriptLint },
    scriptProperties: { available: !!spIndex, findings: scriptPropertyFindings,
      ...(correctionAuthority ? { correctionAuthority } : {}) },
    symbols: { available: !!projectSymbols, variables: projectSymbols?.variables || [] },
    pitfalls: { findings: pitfallFindings },
    jobsLint: { available: !!jobsVocab, findings: jobsLintFindings },
    waresLint: { available: !!waresVocab, findings: waresLintFindings },
    migration: { findings: migrationFindings },
    tFileRefs: { findings: tFileFindings },
    tFileDuplicates: { findings: tDuplicateFindings },
    tFileCoverage: { findings: tCoverageFindings },
    factionRelations: { findings: factionFindings },
    godMacros: { findings: godFindings },
    pathCase: { findings: pathCaseFindings },
    references: { available: !!references, findings: referenceFindings },
    rules,
    additiveGuard,
    ...(projectChecks ? { projectChecks } : {}),
    diffSimulation: { files: diffSimulation },
  };
  const appliedRules = applyProjectRuleSuppressions(rules, flattenProjectValidationRaw(result));
  rules = appliedRules.evaluation;
  result.rules = rules;
  result.summary.rawWarnings = rules.rawWarnings;
  result.summary.suppressedWarnings = rules.suppressed.length;
  result.summary.activeWarnings = rules.activeWarnings;
  if (!references && project.files.some(file => ['md', 'aiscript', 'lua', 'library', 'ui'].includes(classifyPath(file.path)))) {
    coverageGaps.push({ check: 'references', reason: 'Canonical game reference vocabulary unavailable; literal-reference checks did not run.' });
  }
  for (const [filePath, available, check] of [
    ['libraries/jobs.xml', !!jobsVocab, 'jobs.vocabulary'],
    ['libraries/wares.xml', !!waresVocab, 'wares.vocabulary'],
  ] as const) {
    if (!available && project.files.some(file => file.path.replace(/\\/g, '/').toLowerCase() === filePath)) {
      coverageGaps.push({ check, filePath, reason: 'The required game vocabulary is unavailable; this content check did not run.' });
    }
  }
  for (const file of diffSimulation.filter(file => !file.available)) {
    coverageGaps.push({ check: 'diff.simulation', filePath: file.path, reason: 'The effective base document was unavailable; patch application could not be verified.' });
  }
  // A warning suppression cannot convert a check that did not run into checked coverage.
  const rawEvidence = buildValidationEvidence(project, flattenProjectValidationRaw(result), coverageGaps);
  result.evidence = buildValidationEvidence(project, appliedRules.active, rawEvidence.coverage.gaps);
  return result;
}

/* ------------------------------------------------------------------ *
 * B55P1: flatten the layered result into one diagnostic currency for the
 * validation-driven repair loop (src/lib/agentLoop.ts). Every layer keeps
 * its native shape in the result; this is a VIEW, not a replacement.
 * ------------------------------------------------------------------ */

export interface FlatProjectDiagnostic {
  severity: "error" | "warning" | "info";
  message: string;
  code?: string;
  filePath?: string;
  sourceRef?: string;
  line?: number;
  column?: number;
  target?: ValidationSourceLocation;
  payloadWriterScope?: PayloadWriterScope;
  findingId?: string;
  category?: 'mod-finding' | 'check-unavailable';
}

function flattenProjectValidationRaw(result: ProjectValidationResult): FlatProjectDiagnostic[] {
  const out: FlatProjectDiagnostic[] = [];
  for (const i of result.structure) {
    out.push({ severity: i.severity, code: `project.${i.code}`, filePath: i.path, message: i.detail });
  }
  for (const finding of result.lua.findings) {
    const flatFinding: FlatProjectDiagnostic = {
      severity: finding.severity,
      code: finding.code,
      filePath: finding.rel,
      line: finding.line,
      column: finding.column,
      message: finding.message,
    };
    if (finding.symbol) flatFinding.sourceRef = finding.symbol;
    out.push(flatFinding);
  }
  // The cross-file layer wraps this same index. Keep the established project
  // diagnostic/identity and consume only its exact generated alias, once per fact.
  const sharedCueIndex = result.crossFile.cueIndex === result.cueIndex;
  const cueAliases = new Map<string, number>();
  for (const r of result.cueIndex.unresolved) {
    out.push({ severity: "error", code: "project.unresolved_cue_ref", filePath: r.file, sourceRef: r.sourceRef ?? r.ref,
      line: r.line, column: r.column, message: `Cue reference "${r.ref}" resolves to nothing in this project.` });
    if (sharedCueIndex) {
      const key = JSON.stringify([r.file, r.line, r.column, r.sourceRef, `Unresolved cue reference "${r.ref}".`]);
      cueAliases.set(key, (cueAliases.get(key) ?? 0) + 1);
    }
  }
  for (const f of result.crossFile.findings) {
    if (sharedCueIndex && f.code === 'cue.unresolved' && f.severity === 'error'
      && f.target === undefined && f.event === undefined && f.dependencyId === undefined) {
      const key = JSON.stringify([f.file, f.line, f.column, f.sourceRef, f.detail]);
      const remaining = cueAliases.get(key) ?? 0;
      if (remaining > 0) {
        cueAliases.set(key, remaining - 1);
        continue;
      }
    }
    const sourceRef = f.sourceRef ?? (f.event || f.dependencyId);
    out.push({ severity: f.severity, code: f.code, filePath: f.file, sourceRef,
      line: f.line, column: f.column, target: f.target, message: f.detail,
      ...(f.payloadWriterScope ? { payloadWriterScope: f.payloadWriterScope } : {}) });
  }
  for (const d of result.schema.findings) {
    out.push({ severity: d.severity, code: d.code, filePath: d.filePath, sourceRef: d.sourceRef, line: d.line,
      ...(d.column !== undefined ? { column: d.column } : {}), message: d.message });
  }
  for (const f of result.aiscript.findings) {
    out.push({ severity: f.severity, code: f.code, filePath: f.filePath, line: f.line, column: f.column,
      ...(f.target ? { target: f.target } : {}),
      sourceRef: f.sourceRef ?? (f.order ? `${f.order}${f.param ? `@${f.param}` : ""}` : f.param), message: f.detail });
  }
  for (const f of result.scriptProperties.findings) {
    out.push({ severity: f.severity, code: f.code, filePath: f.filePath, sourceRef: f.chain, line: f.line,
      column: f.column, message: formatScriptPropertyFinding(f) });
  }
  for (const f of result.pitfalls.findings) {
    out.push({ severity: f.severity, code: f.code, filePath: f.filePath, sourceRef: f.sourceRef ?? f.cue, line: f.line, column: f.column, message: f.detail });
  }
  // B61: jobs content lint — advisory only (WARNING never flips `ok`), one currency with every other layer.
  for (const f of result.jobsLint.findings) {
    out.push({ severity: "warning", code: `jobs.${f.kind}`, filePath: "libraries/jobs.xml", sourceRef: f.jobId, message: f.message });
  }
  // B61 phase 3: wares content lint — advisory WARNING (never flips `ok`).
  for (const f of result.waresLint.findings) {
    out.push({ severity: "warning", code: `wares.${f.kind}`, filePath: "libraries/wares.xml", sourceRef: f.wareId, message: f.message });
  }
  // B62c: version-migration/deprecation lint — advisory WARNING (never flips `ok`).
  for (const f of result.migration.findings) {
    out.push({ severity: "warning", code: `migration.${f.kind}`, filePath: f.filePath, sourceRef: `${f.version}:${f.match}`, message: f.message });
  }
  // B62b: t-file reference integrity — advisory WARNING (never flips `ok`).
  for (const f of result.tFileRefs.findings) {
    out.push({ severity: "warning", code: `tfile.${f.kind}`, filePath: f.filePath, sourceRef: `{${f.page},${f.id}}`,
      line: f.line, column: f.column, message: f.message });
  }
  // #169: duplicate `<t id="...">` entries — advisory WARNING (never flips `ok`).
  for (const f of result.tFileDuplicates.findings) {
    out.push({
      severity: "warning",
      code: `tfile.${f.kind}`,
      filePath: f.filePath,
      sourceRef: `{${f.page},${f.id}}`,
      ...(f.line !== undefined ? { line: f.line } : {}),
      ...(f.column !== undefined ? { column: f.column } : {}),
      ...(f.firstDefinedAt?.filePath ? {
        target: {
          file: f.firstDefinedAt.filePath,
          line: f.firstDefinedAt.line ?? 1,
          ...(f.firstDefinedAt.column !== undefined ? { column: f.firstDefinedAt.column } : {}),
        },
      } : {}),
      message: f.message,
    });
  }
  // B62b phase 2: translation coverage — advisory WARNING.
  for (const f of result.tFileCoverage.findings) {
    out.push({
      severity: "warning",
      code: `tfile.${f.kind}`,
      filePath: `t/ (language ${f.language})`,
      sourceRef: `page ${f.page}`,
      ...(f.line !== undefined ? { line: f.line } : {}),
      ...(f.column !== undefined ? { column: f.column } : {}),
      ...(f.targetFilePath ? {
        target: {
          file: f.targetFilePath,
          line: f.line ?? 1,
          ...(f.column !== undefined ? { column: f.column } : {}),
        },
      } : {}),
      message: f.message,
    });
  }
  // B63/A1: factions.xml relations — advisory WARNING (never flips `ok`).
  for (const f of result.factionRelations.findings) {
    out.push({ severity: "warning", code: `factions.${f.kind}`, filePath: "libraries/factions.xml", sourceRef: `${f.faction}→${f.target}`, message: f.message });
  }
  // B63/A2: god.xml unresolved macros — advisory WARNING (never flips `ok`).
  for (const f of result.godMacros.findings) {
    out.push({ severity: "warning", code: `god.${f.kind}`, filePath: "libraries/god.xml", sourceRef: `${f.station}:${f.macro}`, message: f.message });
  }
  // #168: cross-platform case-sensitive path, filename, and reference checks — advisory WARNING.
  for (const f of result.pathCase.findings) {
    out.push({
      severity: "warning",
      code: `path_case.${f.kind}`,
      filePath: f.filePath,
      sourceRef: f.sourceRef,
      ...(f.line !== undefined ? { line: f.line } : {}),
      message: f.message,
    });
  }
  for (const f of result.references.findings) {
    out.push({ severity: f.severity, code: f.code, filePath: f.filePath, sourceRef: f.id,
      line: f.line, column: f.column, message: f.message });
  }
  for (const file of result.diffSimulation.files) {
    for (const gap of file.referenceGaps) {
      out.push({ severity: 'warning', code: gap.check, filePath: gap.filePath, message: gap.reason });
    }
    for (const finding of file.findings) {
      out.push({ severity: finding.severity, code: finding.code, filePath: file.path, sourceRef: finding.selector, line: finding.line, message: finding.message });
    }
    for (const finding of file.postApplyFindings) {
      out.push({ severity: finding.severity, code: `post-apply.${finding.code}`, filePath: file.path, sourceRef: finding.sourceRef, line: finding.line,
        ...(finding.column !== undefined ? { column: finding.column } : {}), message: `Post-apply: ${finding.message}` });
    }
  }
  for (const finding of result.rules.findings) {
    out.push({ severity: finding.severity, code: finding.code, filePath: finding.filePath, sourceRef: finding.sourceRef, message: finding.message });
  }
  for (const finding of result.additiveGuard.findings) {
    out.push({
      severity: finding.severity,
      code: finding.code,
      filePath: finding.filePath,
      sourceRef: finding.sourceRef,
      line: finding.line,
      message: finding.message,
    });
  }
  if (result.projectChecks?.status === 'invalid') {
    out.push({ severity: 'error', code: 'project-checks.invalid', filePath: PROJECT_CHECKS_PATH, message: result.projectChecks.error });
  }
  // De-dupe identical findings that reach the flat view via two layers (the cross-file
  // validator re-reports unpositioned structure issues under its own code).
  // Positioned semantic findings retain the actual rule and source role: one
  // authored diff token can legitimately assign multiple different attributes.
  const seen = new Set<string>();
  return out.filter(f => {
    const cueOccurrence = f.code === 'project.unresolved_cue_ref' || f.code === 'cue.unresolved';
    const key = JSON.stringify([f.severity, f.filePath || "", f.message,
      f.column === undefined && !cueOccurrence ? null : [f.line, f.column, f.code || '', f.sourceRef || '']]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Active diagnostic view after exact, warning-only project rules are applied. */
export function flattenProjectValidation(result: ProjectValidationResult): FlatProjectDiagnostic[] {
  return result.evidence?.findings || applyProjectRuleSuppressions(result.rules, flattenProjectValidationRaw(result)).active;
}

/** Focused B119 proof: shared validation consumes the real Lua analyzer and flat view. */
export function runProjectValidationSelftest(): { pass: boolean; checks: { name: string; pass: boolean; detail?: string }[] } {
  const contentXml = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<content id="b119-project-validation-selftest" name="B119 project validation selftest" description="Deterministic selftest" author="OpenAI" version="1.0" date="2026-08-10" />',
    '',
  ].join("\n");
  const cleanLua = [
    "local menu = { name = 'B119' }",
    "local frame = Helper.createFrameHandle(menu, {})",
    "local table = frame:addTable(12)",
    "OpenMenu('B119', nil, nil, true)",
    '',
  ].join("\n");
  const dynamicLua = [
    "local menu = { name = 'B119' }",
    "local frame = Helper.createFrameHandle(menu, {})",
    "local count = getCount()",
    "local table = frame:addTable(count)",
    "OpenMenu('B119', nil, nil, true)",
    '',
  ].join("\n");
  const warningLua = [
    "local menu = { name = 'B119' }",
    "local frame = Helper.createFrameHandle(menu, {})",
    "local table = frame:addTable(2)",
    "table:setColWidthPercent(1, 40)",
    "table:setColWidthPercent(2, 40)",
    "OpenMenu('B119', nil, nil, true)",
    '',
  ].join("\n");
  const warningColumnsLua = [
    "local menu = { name = 'B119' }",
    "local frame = Helper.createFrameHandle(menu, {})",
    "local table = frame:addTable(13)",
    "OpenMenu('B119', nil, nil, true)",
    '',
  ].join("\n");
  const fatalColumnsLua = [
    "local menu = { name = 'B119' }",
    "local frame = Helper.createFrameHandle(menu, {})",
    "local table = frame:addTable(24)",
    "OpenMenu('B119', nil, nil, true)",
    '',
  ].join("\n");
  const projectFor = (luaPath: string, luaText: string): ExtensionProject => ({
    id: "b119-project-validation-selftest",
    name: "B119 project validation selftest",
    files: [
      { path: "content.xml", kind: classifyPath("content.xml"), content: contentXml },
      { path: luaPath, kind: classifyPath(luaPath), content: luaText },
    ],
  });
  const mdProjectFor = (mdPath: string, mdText: string): ExtensionProject => ({
    id: "b119-project-validation-md-selftest",
    name: "B119 project validation MD selftest",
    files: [
      { path: "content.xml", kind: classifyPath("content.xml"), content: contentXml },
      { path: mdPath, kind: "md", content: mdText },
    ],
  });
  const cancelMissingXml = [
    '<mdscript name="CancelSemantic">',
    '  <cues>',
    '    <cue name="A">',
    '      <actions>',
    '        <cancel_conversation force="true"/>',
    '      </actions>',
    '    </cue>',
    '  </cues>',
    '</mdscript>',
  ].join("\n");
  const cancelActorXml = cancelMissingXml.replace(' force="true"', ' force="true" actor="$Guide"');
  const cancelTemplateXml = cancelMissingXml.replace(' force="true"', ' force="true" template="$Guide" context="$Context"');
  const clean = runProjectValidation(projectFor("ui/clean12.lua", cleanLua));
  const columnWarning = runProjectValidation(projectFor("ui/warning_columns.lua", warningColumnsLua));
  const fatal = runProjectValidation(projectFor("ui/too_many_columns.lua", fatalColumnsLua));
  const dynamic = runProjectValidation(projectFor("ui/dynamic_count.lua", dynamicLua));
  const percentageWarning = runProjectValidation(projectFor("ui/partial_columns.lua", warningLua));
  const cleanFlat = flattenProjectValidation(clean);
  const columnWarningFlat = flattenProjectValidation(columnWarning);
  const fatalFlat = flattenProjectValidation(fatal);
  const dynamicFlat = flattenProjectValidation(dynamic);
  const cancelMissing = runProjectValidation(mdProjectFor("md/cancel-missing.xml", cancelMissingXml));
  const cancelActor = runProjectValidation(mdProjectFor("md/cancel-actor.xml", cancelActorXml));
  const cancelTemplate = runProjectValidation(mdProjectFor("md/cancel-template.xml", cancelTemplateXml));
  const cancelMissingFlat = flattenProjectValidation(cancelMissing);
  const cancelMissingFindings = cancelMissingFlat.filter(finding =>
    finding.code === "md_pitfall.cancel_conversation_actor_or_template"
  );
  const cancelMissingFinding = cancelMissingFindings[0];
  const columnWarningFindings = columnWarningFlat.filter(finding =>
    finding.code === "x4-ui.add-table-column-limit" && finding.filePath === "ui/warning_columns.lua"
  );
  const columnWarningFinding = columnWarningFindings[0];
  const fatalFindings = fatalFlat.filter(finding =>
    finding.code === "x4-ui.add-table-column-limit" && finding.filePath === "ui/too_many_columns.lua"
  );
  const fatalFinding = fatalFindings[0];
  const percentageWarningFlat = flattenProjectValidation(percentageWarning);
  const expressionProbe: MdPitfallFinding = {
    code: 'md.unmatched_else', severity: 'error', filePath: 'md/projection.xml',
    line: 1, column: 65, detail: 'The same authored expression token.',
  };
  const projectExpressionProjection = (findings: MdPitfallFinding[]) => flattenProjectValidation({
    ...clean, evidence: undefined, pitfalls: { findings },
  }).filter(finding => finding.filePath === expressionProbe.filePath);
  const differentExpressionRoles = projectExpressionProjection([
    { ...expressionProbe, sourceRef: 'set_value/@exact' },
    { ...expressionProbe, sourceRef: 'debug_text/@text' },
  ]);
  const differentExpressionRules = projectExpressionProjection([
    { ...expressionProbe, sourceRef: 'set_value/@exact' },
    { ...expressionProbe, sourceRef: 'set_value/@exact', code: 'expression-null-safe-exists' },
  ]);
  type CueRef = ProjectValidationResult['cueIndex']['unresolved'][number];
  type CueFinding = ProjectValidationResult['crossFile']['findings'][number];
  const missingCue: CueRef = {
    ref: 'this.Missing', file: 'md/cue-projection.xml', scope: 'local', resolved: false,
    line: 4, column: 17, sourceRef: 'signal_cue/@cue',
  };
  const cueAlias = (ref: CueRef): CueFinding => ({
    code: 'cue.unresolved', severity: 'error', file: ref.file,
    line: ref.line, column: ref.column, sourceRef: ref.sourceRef,
    detail: `Unresolved cue reference "${ref.ref}".`,
  });
  const cueProjection = (refs: CueRef[], aliases = refs.map(cueAlias), sameIndex = true) => {
    const cueIndex = { defined: [], references: refs, unresolved: refs };
    return flattenProjectValidation({
      ...clean, evidence: undefined, cueIndex,
      crossFile: { ...clean.crossFile, cueIndex: sameIndex ? cueIndex : { ...cueIndex }, findings: aliases },
    }).filter(finding => finding.code === 'project.unresolved_cue_ref'
      || aliases.some(alias => alias.code === finding.code && alias.detail === finding.message));
  };
  const preservedCueDifferences: Array<{ name: string; change: Partial<CueFinding> }> = [
    { name: 'file', change: { file: 'md/other.xml' } },
    { name: 'line', change: { line: 5 } },
    { name: 'column', change: { column: 18 } },
    { name: 'source_role', change: { sourceRef: 'event_cue_signalled/@cue' } },
    { name: 'message', change: { detail: 'Independent cue-resolution evidence.' } },
    { name: 'severity', change: { severity: 'warning' } },
    { name: 'rule', change: { code: 'project.structure' } },
    { name: 'target', change: { target: { file: 'md/target.xml', line: 2, column: 3 } } },
    { name: 'event', change: { event: 'OtherEvent' } },
    { name: 'dependency', change: { dependencyId: 'other_extension' } },
  ];
  const cueProject = mdProjectFor('md/cue-projection.xml', [
    '<mdscript name="CueProjection"><cues><cue name="Caller"><actions>',
    '<signal_cue cue="this.Missing"/>',
    '</actions></cue></cues></mdscript>',
  ].join('\n'));
  const cueResult = runProjectValidation(cueProject);
  const cueFlat = flattenProjectValidation(cueResult);
  const cueErrors = cueFlat.filter(finding => finding.code === 'project.unresolved_cue_ref'
    || finding.code === 'cue.unresolved');
  const canonicalCue = cueErrors.find(finding => finding.code === 'project.unresolved_cue_ref');
  const sourceCue = cueResult.cueIndex.unresolved[0];
  const expectedCueId = sourceCue && buildValidationEvidence(cueProject, [{
    severity: 'error', code: 'project.unresolved_cue_ref', filePath: sourceCue.file,
    sourceRef: sourceCue.sourceRef ?? sourceCue.ref, line: sourceCue.line, column: sourceCue.column,
    message: `Cue reference "${sourceCue.ref}" resolves to nothing in this project.`,
  }]).findings[0].findingId;
  const multipleCueResult = runProjectValidation(mdProjectFor('md/multiple-cues.xml', [
    '<mdscript name="MultipleCues"><cues><cue name="Caller"><actions>',
    '<signal_cue cue="this.Missing"/>',
    '<cancel_cue cue="this.Missing"/>',
    '</actions></cue></cues></mdscript>',
  ].join('\n')));
  const multipleCueErrors = flattenProjectValidation(multipleCueResult)
    .filter(finding => finding.code === 'project.unresolved_cue_ref' || finding.code === 'cue.unresolved');
  const unavailableCueResult = runProjectValidation(mdProjectFor('md/reference-fragment.xml',
    '<actions><signal_cue cue="this.Missing"/><cancel_cue cue="this.Missing"/></actions>'));
  const unavailableCueErrors = flattenProjectValidation(unavailableCueResult)
    .filter(finding => finding.code === 'project.unresolved_cue_ref' || finding.code === 'cue.unresolved');
  const cuePropertyData = '<scriptproperties><keyword name="md"><property name="&lt;script&gt;.&lt;cue&gt;" type="cue"/></keyword>'
    + '<datatype name="cue"><property name="parent" type="cue"/></datatype></scriptproperties>';
  const cuePropertyIndex = buildScriptPropertyIndex(cuePropertyData);
  const cuePropertyProject = mdProjectFor('md/cue-properties.xml', '<mdscript name="Probe"><cues>'
    + '<cue name="Parent"><cues><cue name="Child"/></cues></cue><cue name="Caller"><actions>\n'
    + '<signal_cue cue="md.Probe.Parent.Child"/>\n</actions></cue></cues></mdscript>');
  const cuePropertyResult = runProjectValidation(cuePropertyProject, { scriptPropertyIndex: cuePropertyIndex });
  const cuePropertyFindings = flattenProjectValidation(cuePropertyResult).filter(finding => finding.code === 'scriptproperty.unknown');
  const changedCuePropertyIndex = buildScriptPropertyIndex(cuePropertyData.replace('</datatype>',
    '<property name="Child" type="cue"/></datatype>'));
  const changedCuePropertyResult = runProjectValidation(cuePropertyProject, { scriptPropertyIndex: changedCuePropertyIndex });
  const unavailableCueProperties = runProjectValidation(cuePropertyProject, { scriptPropertyIndex: null });
  const unloadedCueProperties = ['', '<unrelated/>'].map(xml => runProjectValidation(cuePropertyProject, {
    scriptPropertyIndex: buildScriptPropertyIndex(xml),
  }));
  const correctedCueProperties = runProjectValidation({ ...cuePropertyProject, files: cuePropertyProject.files.map(file => ({
    ...file, content: file.content?.replace('md.Probe.Parent.Child', 'md.Probe.Child'),
  })) }, { scriptPropertyIndex: cuePropertyIndex });
  const fullCueProperties = runProjectValidation(cuePropertyProject, { scriptPropertyIndex: cuePropertyIndex, incremental: false });

  const shipPropertyData = '<scriptproperties><keyword name="player"><property name="ship" type="ship"/></keyword>'
    + '<datatype name="ship" type="destructible"/><datatype name="destructible"><property name="hull" type="integer"/></datatype>'
    + '</scriptproperties>';
  const shipPropertyIndex = buildScriptPropertyIndex(shipPropertyData);
  const typoSource = '<mdscript name="PropertyFix"><cues><cue name="Start"><actions>'
    + '<!--🚀--><debug_text text="player.ship.hulll + player.ship.hulll"/>'
    + '</actions></cue></cues></mdscript>';
  const propertyProject = (source: string, index = shipPropertyIndex, incremental = true) =>
    runProjectValidation(mdProjectFor('md/property-fix.xml', source), { scriptPropertyIndex: index, incremental });
  const propertyCandidates = (result: ProjectValidationResult) =>
    result.scriptProperties.findings.flatMap(finding => finding.correction ? [finding.correction] : []);
  const propertyBefore = propertyProject(typoSource);
  const correctionCandidates = propertyCandidates(propertyBefore);
  const reviewedBase = { path: 'libraries/scriptproperties.xml', source: 'base', sha256: REVIEWED_PROPERTY_SOURCE_HASH };
  const dlcPropertyInput = (id: string, sha256: string) => ({
    path: `extensions/${id}/libraries/scriptproperties.xml`, source: id, sha256,
  });
  const dlcA = dlcPropertyInput('ego_dlc_a', 'a'.repeat(64));
  const dlcB = dlcPropertyInput('ego_dlc_b', 'b'.repeat(64));
  const reviewedAuthority = (
    sourceInputs: ScriptPropertyIndex['sourceInputs'],
    findings = propertyBefore.scriptProperties.findings,
    verifyInputs = () => true,
    verifyRequested = false,
  ) => scriptPropertyCorrectionAuthority({ ...shipPropertyIndex, sourceInputs }, findings, verifyRequested, verifyInputs);
  const exactPropertyAuthority = reviewedAuthority([reviewedBase, dlcA, dlcB]);
  const differentPropertyAuthorities = [
    reviewedAuthority([reviewedBase, dlcB, dlcA]),
    reviewedAuthority([reviewedBase, dlcA]),
    reviewedAuthority([reviewedBase, dlcA, { ...dlcB, sha256: 'c'.repeat(64) }]),
  ];
  const first = correctionCandidates[0];
  const correctedSource = first ? typoSource.slice(0, first.start) + first.replacement + typoSource.slice(first.end) : typoSource;
  const propertyAfter = propertyProject(correctedSource);
  const propertyRefusals = [
    typoSource.replaceAll('player.ship.hulll', '$Ship.hulll').replace('<debug_text', '<create_ship name="$Ship"/><debug_text'),
    typoSource.replaceAll('player.ship.hulll', 'player.ship.hu&#108;ll'),
    typoSource.replaceAll('player.ship.hulll', 'player.ship.hulll.more'),
    typoSource.replace('<debug_text text=', '<debug_text comment='),
    typoSource.replace('<debug_text text=', '<debug_text text="player.ship.hulll" text='),
    typoSource.replace('</mdscript>', ''),
    typoSource.replace('<mdscript name="PropertyFix">', '<diff>').replace('</mdscript>', '</diff>'),
    typoSource.replaceAll('player.ship.hulll', "'player.ship.hulll'"),
  ];
  const ambiguousShipIndex = buildScriptPropertyIndex(shipPropertyData.replace('</datatype>',
    '<property name="hully" type="integer"/></datatype>'));
  const incompleteShipIndex = buildScriptPropertyIndex(shipPropertyData.replace('name="hull"', 'name="hull.value"'));

  const initialVariableCode = 'md_pitfall.variable_read_before_initialization';
  const initialReader = '<mdscript name="AvailabilityA"><cues><cue name="Read"><actions>\n'
    + '<debug_text text="$Value"/>\n</actions></cue><cue name="Other"/></cues></mdscript>';
  const initialProject = mdProjectFor('md/availability-reader.xml', initialReader);
  const writerProject = (target: string): ExtensionProject => ({ ...initialProject, files: [...initialProject.files, {
    path: 'md/availability-writer.xml', kind: 'md', content: '<mdscript name="AvailabilityB"><cues><cue name="Writer"><actions>'
      + `<set_value name="md.AvailabilityA.${target}.$Value" exact="1"/>`
      + '</actions></cue></cues></mdscript>',
  }] });
  const initialRows = (result: ProjectValidationResult) => flattenProjectValidation(result)
    .filter(finding => finding.code === initialVariableCode && finding.filePath === 'md/availability-reader.xml');
  const withoutWriter = runProjectValidation(initialProject);
  const beforeInitialWarm = getProjectValidationCacheStats();
  const warmWithoutWriter = runProjectValidation(initialProject);
  const afterInitialWarm = getProjectValidationCacheStats();
  const withRemoteWriter = runProjectValidation(writerProject('Read'));
  const withRetargetedWriter = runProjectValidation(writerProject('Other'));
  const withRemovedWriter = runProjectValidation(initialProject);
  const initialParity = [initialProject, writerProject('Read'), writerProject('Other')].every(project => {
    const incremental = runProjectValidation(project);
    const full = runProjectValidation(project, { incremental: false });
    return JSON.stringify(incremental.pitfalls.findings) === JSON.stringify(full.pitfalls.findings)
      && JSON.stringify(incremental.evidence?.coverage.gaps) === JSON.stringify(full.evidence?.coverage.gaps);
  });
  const correctedInitialProject: ExtensionProject = { ...initialProject, files: initialProject.files.map(file =>
    file.path === 'md/availability-reader.xml' ? { ...file, content: file.content?.replace('<debug_text',
      '<set_value name="$Value" exact="1"/><debug_text') } : file) };
  const correctedInitial = runProjectValidation(correctedInitialProject);
  const missingWriterInput: ExtensionProject = { ...initialProject, files: [...initialProject.files,
    { path: 'md/unavailable-writer.xml', kind: 'md' }] };
  const unavailableInitial = runProjectValidation(missingWriterInput);
  const reorderedInitialProject: ExtensionProject = { ...missingWriterInput, files: [...missingWriterInput.files,
    { path: 'md/another-unavailable-writer.xml', kind: 'md' }] };
  const orderedInitial = runProjectValidation(reorderedInitialProject);
  const reversedInitialProject = { ...reorderedInitialProject, files: [...reorderedInitialProject.files].reverse() };
  const reversedInitial = runProjectValidation(reversedInitialProject);
  const fullReversedInitial = runProjectValidation(reversedInitialProject, { incremental: false });
  const unavailableAuthoredInputs = (...paths: string[]) => ({
    read: () => undefined,
    skippedFiles: paths.map(file => ({ path: file })),
  });
  const withOmittedMd = runProjectValidation(initialProject, { canonicalMd: unavailableAuthoredInputs('md/omitted-writer.xml') });
  const fullOmittedMd = runProjectValidation(initialProject, { canonicalMd: unavailableAuthoredInputs('md/omitted-writer.xml'), incremental: false });
  const initialGaps = (result: ProjectValidationResult) => result.evidence?.coverage.gaps
    .filter(gap => gap.check === 'md.variable_initial_state') ?? [];
  const stillOmittedMd = runProjectValidation(initialProject, { canonicalMd: unavailableAuthoredInputs(
    './md/omitted-writer.xml', 'md\\omitted-writer.xml') });
  const rootOmitted = runProjectValidation(initialProject, { canonicalMd: unavailableAuthoredInputs('.') });
  const mdDirectoryOmitted = runProjectValidation(initialProject, { canonicalMd: unavailableAuthoredInputs('md') });
  const nestedOmitted = runProjectValidation(initialProject, { canonicalMd: {
    read: () => undefined, skippedFiles: [{ path: 'md/nested', directory: true }],
  } });
  const unrelatedDirectory = runProjectValidation(initialProject, { canonicalMd: {
    read: () => undefined, skippedFiles: [{ path: 'ui/nested', directory: true }],
  } });
  const unrelatedOmitted = runProjectValidation(initialProject, { canonicalMd: unavailableAuthoredInputs('ui/unavailable.lua') });
  const redundantOmission = runProjectValidation(initialProject, { canonicalMd: unavailableAuthoredInputs('md/availability-reader.xml') });
  const caseDistinctOmission = runProjectValidation(initialProject, { canonicalMd: unavailableAuthoredInputs('md/Availability-reader.xml') });
  const largeOmittedInventory = runProjectValidation(initialProject, { canonicalMd: unavailableAuthoredInputs(
    ...Array.from({ length: MAX_FILES + 3 }, (_, i) => `md/skipped_${String(i).padStart(4, '0')}.xml`)) });
  const withoutOmissionAgain = runProjectValidation(initialProject);
  const provenRemovalProject: ExtensionProject = { ...initialProject, files: initialProject.files.map(file =>
    file.path === 'md/availability-reader.xml' ? { ...file, content: file.content?.replace('<debug_text',
      '<do_if value="not $Absent?"><debug_text text="$Absent"/></do_if>'
      + '<remove_value name="$Value"/><debug_text') } : file) };
  const provenRemovalWithOmittedMd = runProjectValidation(provenRemovalProject,
    { canonicalMd: unavailableAuthoredInputs('md/omitted-writer.xml') });
  const cacheContext = buildMdVariableAvailabilityContext(initialProject.files.filter(file => file.kind === 'md'), null);
  const plainContext = (value: unknown): boolean => {
    if (value === null || value === undefined || ['string', 'number', 'boolean'].includes(typeof value)) return true;
    if (Array.isArray(value)) return value.every(plainContext);
    return typeof value === 'object' && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
      && Object.values(value as Record<string, unknown>).every(plainContext);
  };
  const contextCharge = 2 * ('a'.length + JSON.stringify(cacheContext).length);
  let contextComputations = 0;
  const computeCacheContext = () => { contextComputations++; return structuredClone(cacheContext); };
  const tinyContextCache = createBoundedAnalysisCache<typeof cacheContext>({ maxEntries: 4, maxBytes: contextCharge - 1 });
  const tinyContextFirst = tinyContextCache.get('a', computeCacheContext, 0);
  tinyContextCache.get('a', computeCacheContext, 0);
  const retainedContextCache = createBoundedAnalysisCache<typeof cacheContext>({ maxEntries: 4, maxBytes: contextCharge });
  const returnedContext = retainedContextCache.get('a', computeCacheContext, 0);
  const retainedContextStats = retainedContextCache.stats();
  (returnedContext.context.scope as { eligibleCues: number }).eligibleCues = -1;
  const contextCopyIsolated = retainedContextCache.get('a', computeCacheContext, 0).context.scope.eligibleCues
    === cacheContext.context.scope.eligibleCues;
  retainedContextCache.get('b', computeCacheContext, 0);
  const checks = [
    {
      name: 'initial_variable_advisory_has_authored_position_and_explicit_project_scope',
      pass: initialRows(withoutWriter).length === 1 && initialRows(withoutWriter)[0].severity === 'warning'
        && initialRows(withoutWriter)[0].line === 2 && initialRows(withoutWriter)[0].column === 19
        && initialRows(withoutWriter)[0].sourceRef === 'debug_text/@text'
        && /sav|external/i.test(initialRows(withoutWriter)[0].message),
    },
    {
      name: 'unchanged_initial_variable_inputs_reuse_cache_without_changing_findings',
      pass: afterInitialWarm.hits > beforeInitialWarm.hits
        && JSON.stringify(initialRows(warmWithoutWriter)) === JSON.stringify(initialRows(withoutWriter)),
    },
    {
      name: 'another_file_writer_add_retarget_remove_invalidates_initial_variable_facts',
      pass: initialRows(withRemoteWriter).length === 0 && initialRows(withRetargetedWriter).length === 1
        && initialRows(withRemovedWriter).length === 1 && initialReader === initialProject.files[1].content,
    },
    {
      name: 'initial_variable_incremental_and_full_results_and_gaps_agree',
      pass: initialParity,
    },
    {
      name: 'unsaved_prior_initialization_clears_the_shared_initial_variable_advisory',
      pass: initialRows(correctedInitial).length === 0 && initialRows(withoutWriter).length === 1,
    },
    {
      name: 'unavailable_writer_file_is_a_coverage_gap_instead_of_an_unset_assertion',
      pass: initialRows(unavailableInitial).length === 0 && !!unavailableInitial.evidence?.coverage.gaps.some(gap =>
        gap.check === 'md.variable_initial_state' && gap.filePath === 'md/availability-reader.xml' && (gap.line ?? 0) > 0)
        && initialGaps(unavailableInitial).some(gap => gap.filePath === 'md/unavailable-writer.xml' && gap.line === undefined),
    },
    {
      name: 'omitted_md_input_never_becomes_a_no_writer_advisory_and_cache_recovers_after_removal',
      pass: initialRows(withoutWriter).length === 1 && initialRows(withOmittedMd).length === 0
        && initialRows(fullOmittedMd).length === 0 && initialRows(withoutOmissionAgain).length === 1
        && initialGaps(withOmittedMd).some(gap => gap.filePath === 'md/omitted-writer.xml'
          && gap.mdInitialState?.causes.some(cause => cause.code === 'omitted_input'))
        && JSON.stringify(initialGaps(withOmittedMd)) === JSON.stringify(initialGaps(fullOmittedMd))
        && JSON.stringify(initialGaps(withOmittedMd)) === JSON.stringify(initialGaps(stillOmittedMd)),
    },
    {
      name: 'missing_root_and_md_inventory_are_separate_from_unrelated_or_loaded_files',
      pass: initialRows(rootOmitted).length === 0 && initialGaps(rootOmitted).some(gap => gap.filePath === '.')
        && initialRows(mdDirectoryOmitted).length === 0 && initialGaps(mdDirectoryOmitted).some(gap => gap.filePath === 'md')
        && initialRows(nestedOmitted).length === 0 && initialGaps(nestedOmitted).some(gap => gap.filePath === 'md/nested')
        && initialRows(unrelatedDirectory).length === 1 && initialGaps(unrelatedDirectory).length === 0
        && initialRows(unrelatedOmitted).length === 1 && initialGaps(unrelatedOmitted).length === 0
        && initialRows(redundantOmission).length === 1 && initialGaps(redundantOmission).length === 0
        && initialRows(caseDistinctOmission).length === 0
        && initialGaps(caseDistinctOmission).some(gap => gap.filePath === 'md/Availability-reader.xml')
        && ['md_pitfall.variable_read_after_removal', 'md_pitfall.variable_read_when_absent'].every(code =>
          flattenProjectValidation(provenRemovalWithOmittedMd).some(finding => finding.code === code)),
    },
    {
      name: 'omitted_md_path_summary_is_bounded_without_losing_the_additional_input_count',
      pass: initialRows(largeOmittedInventory).length === 0
        && initialGaps(largeOmittedInventory).filter(gap => gap.line === undefined).length === MAX_FILES + 1
        && initialGaps(largeOmittedInventory).filter(gap => gap.line !== undefined).length === 1
        && initialGaps(largeOmittedInventory).some(gap => gap.filePath === '.' && gap.mdInitialState?.causes.some(cause =>
          cause.code === 'omitted_paths_unlisted' && cause.count === 3 && cause.samples.length === 0)),
    },
    {
      name: 'initial_variable_context_and_gap_order_are_independent_of_project_file_order',
      pass: JSON.stringify(orderedInitial.pitfalls.findings) === JSON.stringify(reversedInitial.pitfalls.findings)
        && JSON.stringify(reversedInitial.pitfalls.findings) === JSON.stringify(fullReversedInitial.pitfalls.findings)
        && JSON.stringify(reversedInitial.evidence?.coverage.gaps.filter(gap => gap.check === 'md.variable_initial_state'))
          === JSON.stringify(fullReversedInitial.evidence?.coverage.gaps.filter(gap => gap.check === 'md.variable_initial_state')),
    },
    {
      name: 'initial_variable_cached_context_has_no_json_hidden_map_set_or_closure_payload',
      pass: plainContext(cacheContext),
    },
    {
      name: 'initial_variable_cache_accounts_retained_result_and_bypasses_oversize_without_source_gate',
      pass: JSON.stringify(tinyContextFirst) === JSON.stringify(cacheContext)
        && tinyContextCache.stats().entries === 0 && tinyContextCache.stats().bypasses === 2
        && retainedContextStats.accountedBytes === contextCharge && retainedContextStats.entries === 1,
    },
    {
      name: 'initial_variable_cache_clones_context_and_evicts_at_its_actual_result_budget',
      pass: contextCopyIsolated && retainedContextCache.stats().evictions === 1
        && retainedContextCache.stats().entries === 1 && contextComputations === 4,
    },
    {
      name: 'shared_core_consumes_declared_cue_lookup_and_preserves_warning_policy',
      pass: cuePropertyResult.scriptProperties.available && cuePropertyResult.summary.scriptPropertyWarnings === 1
        && cuePropertyFindings.length === 1 && cuePropertyFindings[0].severity === 'warning'
        && cuePropertyFindings[0].filePath === 'md/cue-properties.xml' && cuePropertyFindings[0].line === 2
        && cuePropertyFindings[0].sourceRef === 'md.Probe.Parent.Child' && cuePropertyResult.ok === true,
    },
    {
      name: 'shared_cue_property_finding_reaches_source_bound_evidence',
      pass: !!cuePropertyFindings[0]?.findingId && cuePropertyResult.evidence?.findings.some(finding =>
        finding.findingId === cuePropertyFindings[0].findingId && finding.code === 'scriptproperty.unknown'),
    },
    {
      name: 'changed_property_resource_cannot_reuse_previous_generation_findings',
      pass: changedCuePropertyResult.scriptProperties.available
        && !flattenProjectValidation(changedCuePropertyResult).some(finding => finding.code === 'scriptproperty.unknown'),
    },
    {
      name: 'explicit_unavailable_property_resource_retains_coverage_gap',
      pass: !unavailableCueProperties.scriptProperties.available
        && unavailableCueProperties.evidence?.coverage.gaps.some(gap => gap.check === 'scriptproperties'),
    },
    {
      name: 'unloaded_internal_property_resource_cannot_report_checked_availability',
      pass: unloadedCueProperties.every(result => !result.scriptProperties.available
        && result.evidence?.coverage.gaps.some(gap => gap.check === 'scriptproperties')),
    },
    {
      name: 'correct_flat_cue_name_stays_clean_in_shared_core',
      pass: correctedCueProperties.scriptProperties.available && correctedCueProperties.cueIndex.unresolved.length === 0
        && !flattenProjectValidation(correctedCueProperties).some(finding => finding.code === 'scriptproperty.unknown'),
    },
    {
      name: 'property_correction_retains_distinct_exact_source_spans_and_inherited_authority',
      pass: correctionCandidates.length === 2
        && correctionCandidates[0].start !== correctionCandidates[1].start
        && correctionCandidates.every(candidate => typoSource.slice(candidate.start, candidate.end) === 'hulll'
          && candidate.expectedText === 'hulll' && candidate.replacement === 'hull'
          && candidate.datatype === 'ship' && candidate.declarationOwner === 'destructible'
          && candidate.sourceSha256 === crypto.createHash('sha256').update(typoSource).digest('hex')),
    },
    {
      name: 'property_correction_authority_binds_exact_reviewed_rule_and_full_ordered_vocabulary',
      pass: exactPropertyAuthority?.targetGameVersion === '9.00'
        && exactPropertyAuthority.ruleId === 'x4.scriptproperty.unknown' && exactPropertyAuthority.ruleVersion === '1.0.0'
        && exactPropertyAuthority.ruleHash === '58f878efc06bd66752c4c66fd57cc168fa19e5b9136ee712a450ca84eaf76ff8'
        && exactPropertyAuthority.vocabularyHash === crypto.createHash('sha256').update(JSON.stringify([
          ['libraries/scriptproperties.xml', 'base', REVIEWED_PROPERTY_SOURCE_HASH],
          ['extensions/ego_dlc_a/libraries/scriptproperties.xml', 'ego_dlc_a', 'a'.repeat(64)],
          ['extensions/ego_dlc_b/libraries/scriptproperties.xml', 'ego_dlc_b', 'b'.repeat(64)],
        ])).digest('hex')
        && differentPropertyAuthorities.every(authority => authority
          && authority.vocabularyHash !== exactPropertyAuthority.vocabularyHash),
    },
    {
      name: 'property_correction_refuses_unreviewed_or_unverified_vocabulary_without_hiding_diagnostics',
      pass: propertyBefore.scriptProperties.correctionAuthority === undefined && correctionCandidates.length === 2
        && reviewedAuthority(undefined) === undefined
        && reviewedAuthority([dlcA]) === undefined
        && reviewedAuthority([reviewedBase, reviewedBase]) === undefined
        && reviewedAuthority([{ ...reviewedBase, sha256: 'f'.repeat(64) }, dlcA]) === undefined
        && reviewedAuthority([reviewedBase, dlcA], []) === undefined
        && reviewedAuthority([reviewedBase, dlcA], undefined, () => false) === undefined,
    },
    {
      name: 'property_correction_can_explicitly_recheck_authority_after_the_last_finding',
      pass: !!exactPropertyAuthority
        && reviewedAuthority([reviewedBase, dlcA, dlcB], [], () => true, true)?.vocabularyHash === exactPropertyAuthority.vocabularyHash
        && reviewedAuthority([reviewedBase, dlcA, dlcB], [], () => false, true) === undefined,
    },
    {
      name: 'applying_one_property_candidate_clears_only_its_original_finding',
      pass: correctedSource === typoSource.replace('player.ship.hulll', 'player.ship.hull')
        && propertyAfter.scriptProperties.findings.filter(finding => finding.code === 'scriptproperty.unknown').length === 1
        && propertyCandidates(propertyAfter)[0]?.start === correctionCandidates[1]?.start - 1
        && propertyCandidates(propertyAfter)[0]?.sourceSha256 !== first?.sourceSha256,
    },
    {
      name: 'property_correction_refuses_unproved_or_ambiguous_source',
      pass: propertyRefusals.every(source => !propertyCandidates(propertyProject(source)).length)
        && !propertyCandidates(propertyProject(typoSource, ambiguousShipIndex)).length
        && !propertyCandidates(propertyProject(typoSource, incompleteShipIndex)).length,
    },
    {
      name: 'incremental_and_full_property_corrections_agree',
      pass: JSON.stringify(propertyCandidates(propertyProject(typoSource, shipPropertyIndex, false)))
        === JSON.stringify(correctionCandidates),
    },
    {
      name: 'full_and_incremental_cue_property_findings_agree',
      pass: JSON.stringify(fullCueProperties.scriptProperties.findings) === JSON.stringify(cuePropertyResult.scriptProperties.findings)
        && fullCueProperties.summary.scriptPropertyWarnings === 1,
    },
    {
      name: 'real_plain_md_repeated_calls_preserve_positions_roles_and_two_evidence_errors',
      pass: multipleCueResult.cueIndex.unresolved.length === 2
        && multipleCueResult.crossFile.findings.filter(finding => finding.code === 'cue.unresolved').length === 2
        && multipleCueResult.ok === false && multipleCueResult.evidence?.modErrorCount === 2
        && multipleCueErrors.length === 2
        && multipleCueErrors[0].line === 2 && multipleCueErrors[0].column === 1
        && multipleCueErrors[1].line === 3 && multipleCueErrors[1].column === 1
        && multipleCueErrors[0].sourceRef?.includes('signal_cue')
        && multipleCueErrors[1].sourceRef?.includes('cancel_cue')
        && new Set(multipleCueErrors.map(finding => finding.findingId)).size === 2,
    },
    {
      name: 'unavailable_plain_reference_positions_preserve_occurrences_and_explicit_gap',
      pass: unavailableCueResult.cueIndex.unresolved.length === 2 && unavailableCueResult.ok === false
        && unavailableCueErrors.length === 2
        && unavailableCueErrors.every(finding => finding.line === undefined && finding.column === undefined)
        && new Set(unavailableCueErrors.map(finding => finding.findingId)).size === 2
        && unavailableCueResult.evidence?.coverage.gaps.some(gap => gap.check === 'md.reference_context'),
    },
    {
      name: 'unpositioned_cue_semantics_preserve_distinct_observed_occurrence_identities',
      pass: cueProjection([
        { ...missingCue, line: undefined, column: undefined },
        { ...missingCue, line: undefined, column: undefined, sourceRef: 'other-observed-occurrence' },
      ]).length === 2,
    },
    {
      name: 'shared_cue_index_reports_one_canonical_flat_occurrence',
      pass: cueProjection([missingCue]).length === 1
        && cueProjection([missingCue])[0]?.code === 'project.unresolved_cue_ref',
    },
    {
      name: 'same_target_at_distinct_positions_remains_two_cue_errors',
      pass: cueProjection([missingCue, { ...missingCue, line: 5, column: 21 }]).length === 2,
    },
    {
      name: 'same_position_with_distinct_source_roles_remains_two_cue_errors',
      pass: cueProjection([missingCue, { ...missingCue, sourceRef: 'event_cue_signalled/@cue' }]).length === 2,
    },
    {
      name: 'cue_index_only_finding_is_retained',
      pass: cueProjection([missingCue], []).length === 1,
    },
    {
      name: 'cross_file_only_finding_is_retained',
      pass: cueProjection([], [cueAlias(missingCue)]).length === 1,
    },
    {
      name: 'foreign_cue_index_cannot_authorize_alias_coalescing',
      pass: cueProjection([missingCue], [cueAlias(missingCue)], false).length === 2,
    },
    ...preservedCueDifferences.map(({ name, change }) => ({
      name: `cue_alias_with_distinct_${name}_is_retained`,
      pass: cueProjection([missingCue], [{ ...cueAlias(missingCue), ...change }]).length === 2,
    })),
    {
      name: 'cue_alias_matching_cannot_consume_more_records_than_its_source_index',
      pass: cueProjection([missingCue], [cueAlias(missingCue), cueAlias(missingCue)]).length === 2,
    },
    {
      name: 'real_unresolved_call_has_one_flat_and_evidence_error',
      pass: cueErrors.length === 1 && cueResult.evidence?.modErrorCount === 1
        && cueResult.evidence.findings.filter(finding => finding.severity === 'error').length === 1,
    },
    {
      name: 'canonical_cue_finding_identity_is_preserved',
      pass: !!expectedCueId && canonicalCue?.findingId === expectedCueId,
    },
    {
      name: 'canonical_projection_preserves_raw_cue_layers_and_invalid_verdict',
      pass: cueResult.cueIndex.unresolved.length === 1
        && cueResult.crossFile.cueIndex === cueResult.cueIndex
        && cueResult.crossFile.findings.filter(finding => finding.code === 'cue.unresolved').length === 1
        && cueResult.ok === false,
    },
    {
      name: 'same_authored_token_preserves_distinct_positioned_expression_roles',
      pass: differentExpressionRoles.length === 2
        && differentExpressionRoles[0].sourceRef === 'set_value/@exact'
        && differentExpressionRoles[1].sourceRef === 'debug_text/@text',
    },
    {
      name: 'same_position_and_message_preserve_distinct_expression_rule_codes',
      pass: differentExpressionRules.length === 2,
    },
    {
      name: 'identical_positioned_findings_still_coalesce',
      pass: projectExpressionProjection([expressionProbe, { ...expressionProbe }]).length === 1,
    },
    {
      name: 'missing_and_empty_positioned_source_roles_share_evidence_identity',
      pass: projectExpressionProjection([expressionProbe, { ...expressionProbe, sourceRef: '' }]).length === 1,
    },
    {
      name: 'legacy_unpositioned_cross_layer_coalescing_remains_compatible',
      pass: projectExpressionProjection([
        { ...expressionProbe, column: undefined, sourceRef: 'first' },
        { ...expressionProbe, column: undefined, sourceRef: 'second', code: 'expression-null-safe-exists' },
      ]).length === 1,
    },
    {
      name: "clean_12_columns_remains_ok",
      pass: clean.ok
        && clean.summary.luaFiles === 1
        && clean.summary.luaErrors === 0
        && clean.summary.x4UiErrors === 0
        && clean.summary.x4UiWarnings === 0
        && !cleanFlat.some(finding => finding.filePath === "ui/clean12.lua" && (finding.severity === "error" || finding.severity === "warning")),
    },
    {
      name: "literal_13_columns_is_warning_and_source_located",
      pass: columnWarning.ok
        && columnWarning.summary.luaErrors === 0
        && columnWarning.summary.x4UiWarnings === 1
        && columnWarning.summary.x4UiErrors === 0
        && columnWarningFindings.length === 1
        && columnWarningFinding?.severity === "warning"
        && columnWarningFinding.line === 3
        && columnWarningFinding.message.includes("unbisected 13-23 range")
        && columnWarningFinding.message.includes("official X4 9.00 sources contain valid 13-column tables")
        && !columnWarningFinding.message.includes("ENTIRE frame"),
      detail: JSON.stringify({ summary: columnWarning.summary, finding: columnWarningFinding }),
    },
    {
      name: "literal_24_columns_is_fatal_and_source_located",
      pass: !fatal.ok
        && fatal.summary.luaErrors > 0
        && fatal.summary.x4UiErrors === 1
        && fatalFindings.length === 1
        && fatalFinding?.severity === "error"
        && fatalFinding.line === 3
        && fatalFinding.message.includes("ENTIRE frame")
        && fatalFinding.message.includes("Failure mode:"),
      detail: JSON.stringify({ summary: fatal.summary, finding: fatalFinding }),
    },
    {
      name: "dynamic_columns_are_one_unverified_info_summary",
      pass: dynamic.ok
        && dynamic.summary.luaErrors === 0
        && dynamic.summary.x4UiUnverified === 1
        && dynamic.summary.x4UiTruncated === 0
        && dynamicFlat.filter(finding => finding.code === "x4-ui.verification-gap").length === 1
        && dynamicFlat.filter(finding => finding.code === "x4-ui.verification-gap")[0]?.severity === "info"
        && !dynamicFlat.some(finding => finding.filePath === "ui/dynamic_count.lua" && finding.severity === "error"),
    },
    {
      name: "x4_ui_warning_does_not_fail_validation",
      pass: percentageWarning.ok
        && percentageWarning.summary.luaErrors === 0
        && percentageWarning.summary.x4UiWarnings > 0
        && percentageWarning.summary.x4UiErrors === 0
        && percentageWarningFlat.some(finding =>
          finding.code === "x4-ui.column-percentage-total"
            && finding.filePath === "ui/partial_columns.lua"
            && finding.severity === "warning"
        ),
    },
    {
      name: "cancel_conversation_missing_actor_or_template_is_blocking_and_located",
      pass: !cancelMissing.ok
        && cancelMissing.summary.mdPitfallErrors === 1
        && cancelMissing.summary.mdPitfallWarnings === 0
        && cancelMissingFindings.length === 1
        && cancelMissingFinding?.severity === "error"
        && cancelMissingFinding.filePath === "md/cancel-missing.xml"
        && cancelMissingFinding.line === 5
        && cancelMissingFinding.message.includes("Neither of the attributes")
        && cancelMissingFinding.message.includes("at startup/load")
        && cancelMissingFinding.message.includes("does not establish whole-file or whole-frame failure")
        && !/\b(?:rejects|rejected)\b/i.test(cancelMissingFinding.message)
        && cancelMissingFinding.message.includes("<cancel_conversation actor=\"$Guide\"/>")
        && cancelMissingFinding.message.includes("<cancel_conversation template=\"$Guide\" context=\"$Context\"/>")
        && cancelMissing.pitfalls.findings.filter(finding => finding.severity === "warning").length === cancelMissing.summary.mdPitfallWarnings,
      detail: JSON.stringify({ summary: cancelMissing.summary, finding: cancelMissingFinding }),
    },
    {
      name: "cancel_conversation_actor_and_template_forms_pass_validation",
      pass: cancelActor.ok
        && cancelActor.summary.mdPitfallErrors === 0
        && cancelActor.pitfalls.findings.every(finding => finding.code !== "md_pitfall.cancel_conversation_actor_or_template")
        && cancelTemplate.ok
        && cancelTemplate.summary.mdPitfallErrors === 0
        && cancelTemplate.pitfalls.findings.every(finding => finding.code !== "md_pitfall.cancel_conversation_actor_or_template"),
      detail: JSON.stringify({
        actor: { ok: cancelActor.ok, summary: cancelActor.summary },
        template: { ok: cancelTemplate.ok, summary: cancelTemplate.summary },
      }),
    },
  ];
  const destroyedSelector = '/mdscript/cues/cue/conditions/event_object_destroyed';
  const destroyedPatch = (base: string, operations: string) => lintEffectiveMdDestroyedEvents('md/destroy.xml',
    simulateXmlDiff(`<mdscript name="Destroy"><cues><cue name="Watch"><conditions>${base}</conditions></cue></cues></mdscript>`,
      `<diff>\n${operations}\n</diff>`, { elementProvenance: true }).elementProvenance);
  const objectEvent = '<event_object_destroyed object="$Ship"/>';
  const bareEvent = '<event_object_destroyed/>';
  const removeObject = `<remove sel="${destroyedSelector}/@object"/>`;
  const authoredBare = destroyedPatch('<event_game_started/>',
    `  <add sel="/mdscript/cues/cue/conditions">\n    ${bareEvent}\n  </add>`);
  const replacedBare = destroyedPatch(objectEvent,
    `  <replace sel="${destroyedSelector}">\n    ${bareEvent}\n  </replace>`);
  const finalMissing = destroyedPatch(objectEvent, `  ${removeObject}`);
  const removedBoth = destroyedPatch('<event_object_destroyed object="$Ship" group="$Watched"/>',
    `  ${removeObject}\n    <remove sel="${destroyedSelector}/@group"/>`);
  const authoredLocations: Array<[ReturnType<typeof destroyedPatch>, number, number]> =
    [[authoredBare, 3, 5], [replacedBare, 3, 5], [finalMissing, 2, 3], [removedBoth, 3, 5]];
  checks.push({ name: 'destruction_event_patch_attributes_or_payload_are_attributed_to_the_authored_cause',
    pass: authoredLocations.every(([result, line, column]) =>
      result.gaps.length === 0 && result.findings.length === 1 && result.findings[0].severity === 'error'
      && result.findings[0].line === line && result.findings[0].column === column) });
  const retainedSource = destroyedPatch('<event_object_destroyed object="$Ship" group="$Watched"/>', removeObject);
  const restoredSource = destroyedPatch(objectEvent, `${removeObject}\n<add sel="${destroyedSelector}" type="@group">$Watched</add>`);
  const unchanged = destroyedPatch(bareEvent, '<replace sel="/mdscript/cues/cue/@name">Other</replace>');
  const unproven = lintEffectiveMdDestroyedEvents('md/destroy.xml', undefined);
  const foreign = destroyedPatch(objectEvent, `${removeObject}\n<add sel="/mdscript/cues/cue/conditions" type="@xmlns">urn:foreign</add>`);
  checks.push({ name: 'destruction_event_patch_preserves_valid_or_unchanged_sources_and_reports_unproven_coverage',
    pass: [retainedSource, restoredSource, unchanged].every(result => !result.findings.length && !result.gaps.length)
      && !unproven.findings.length && unproven.gaps.length === 1 && !foreign.findings.length
      && foreign.gaps.some(gap => gap.reason.includes('namespace')) });

  const aiCaller = `<aiscript name="forge.qa.caller"><actions>
    <run_script name="'forge.qa.target'"><param name="Supplied" value="1"/></run_script><run_script name="'forge.qa.target'"><param name="Supplied" value="2"/></run_script>
    <run_script name="$Chosen"><param name="Supplied" value="1"/></run_script>
  </actions></aiscript>`;
  const aiProject = (input: string): ExtensionProject => ({
    id: "forge-ai-arguments",
    name: "Forge AI arguments",
    files: [
      { path: "content.xml", kind: "content", content: contentXml },
      { path: "aiscripts/forge.qa.caller.xml", kind: "aiscript", content: aiCaller },
      { path: "aiscripts/forge.qa.target.xml", kind: "aiscript",
        content: `<aiscript name="forge.qa.target"><params><param name="${input}"/><param name="Optional" default="null"/></params></aiscript>` },
    ],
  });
  const aiBad = runProjectValidation(aiProject("Required"));
  const aiEvidence = aiBad.evidence?.findings.filter(f => f.code?.startsWith("aiscript.run_script_")) ?? [];
  const aiWarnings = aiEvidence.filter(f => f.severity === "warning");
  const aiRequired = aiEvidence.filter(f => f.severity === "info");
  checks.push({ name: 'ai_script_call_advisories_share_source_and_target_evidence_without_blocking',
    pass: aiBad.ok && aiBad.summary.aiscriptErrors === 0
      && aiBad.summary.aiRunScript?.checked === 2 && aiBad.summary.aiRunScript.skipped === 1
      && aiWarnings.length === 2 && aiRequired.length === 2
      && new Set(aiWarnings.map(f => f.sourceRef)).size === 2
      && new Set(aiEvidence.map(f => f.findingId)).size === 4
      && aiEvidence.every(f => f.filePath === "aiscripts/forge.qa.caller.xml" && f.line === 2
        && !!f.column && f.target?.file === "aiscripts/forge.qa.target.xml" && f.target.line === 1)
      && flattenProjectValidation(aiBad).filter(f => f.code?.startsWith("aiscript.run_script_")).length === 4 });
  const aiFixed = runProjectValidation(aiProject("Supplied"));
  const aiFixedFull = runProjectValidation(aiProject("Supplied"), { incremental: false });
  const aiBadFull = runProjectValidation(aiProject("Required"), { incremental: false });
  checks.push({ name: 'changing_only_the_ai_callee_rechecks_cached_callers',
    pass: aiFixed.ok && aiFixed.aiscript.findings.length === 0 && aiFixed.summary.aiRunScript?.checked === 2
      && JSON.stringify(aiFixed.aiscript) === JSON.stringify(aiFixedFull.aiscript)
      && JSON.stringify(aiBad.aiscript) === JSON.stringify(aiBadFull.aiscript)
      && JSON.stringify(aiFixed.summary.aiRunScript) === JSON.stringify(aiFixedFull.summary.aiRunScript)
      && JSON.stringify(aiBad.evidence?.findings) === JSON.stringify(aiBadFull.evidence?.findings) });
  const rawIdBridgeProject = (facExpr: string): ExtensionProject => ({
    id: 'rawid-bridge-selftest',
    name: 'RawId bridge selftest',
    files: [
      { path: 'content.xml', kind: classifyPath('content.xml'), content: contentXml },
      { path: 'md/aid.xml', kind: 'md', content: `<mdscript name="Aid"><cues><cue name="Call"><actions><raise_lua_event name="'Aid.call'" param="'fac=' + ${facExpr}"/></actions></cue></cues></mdscript>` },
      { path: 'ui/aid.lua', kind: classifyPath('ui/aid.lua'), content: 'RegisterEvent("Aid.call", function() end)\nlocal t = { title = "DISTRESS - " .. tostring(p.fac or "") }\n' },
    ],
  });
  const rawIdProven = runProjectValidation(rawIdBridgeProject('$ship.owner.name'));
  const rawIdLapsed = runProjectValidation(rawIdBridgeProject('$ship.owner.id'));
  const rawIdLapsedFull = runProjectValidation(rawIdBridgeProject('$ship.owner.id'), { incremental: false });
  checks.push({
    name: 'md_display_name_proof_invalidates_cached_lua_player_text_findings_when_md_changes',
    pass: !flattenProjectValidation(rawIdProven).some(f => f.code === 'lua.raw_engine_id_in_player_text')
      && flattenProjectValidation(rawIdLapsed).some(f => f.code === 'lua.raw_engine_id_in_player_text' && f.filePath === 'ui/aid.lua')
      && JSON.stringify(rawIdLapsed.lua.findings) === JSON.stringify(rawIdLapsedFull.lua.findings),
  });
  const additiveVanillaFixture: VanillaAdditiveIndex = {
    filesAvailable: true,
    files: new Map([['md/setup.xml', { path: 'md/setup.xml', sources: ['base'] }]]),
    aiScriptsAvailable: true,
    aiScripts: new Map(),
    mdScriptsAvailable: true,
    mdScripts: new Map([['setup', { name: 'Setup', path: 'md/setup.xml', source: 'base' }]]),
    pageIdsAvailable: true,
    pageIds: new Map([['1001', { id: '1001', path: 't/0001-l044.xml', source: 'base' }]]),
  };
  const futureReview = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
  const additiveProject: ExtensionProject = {
    id: 'additive-selftest',
    name: 'additive-selftest',
    files: [
      { path: 'content.xml', kind: 'content', content: contentXml },
      {
        path: 'forge.rules.json',
        kind: 'other',
        content: JSON.stringify({
          version: 1,
          additiveOnly: true,
          suppressions: [{
            id: 'attempt-suppress-additive',
            owner: 'qa',
            reason: 'Verify additive errors cannot be suppressed.',
            reviewBy: futureReview,
            code: 'additive.diff_replace_forbidden',
            file: 'md/setup.xml',
          }],
        }),
      },
      { path: 'md/setup.xml', kind: 'md', content: '<diff>\n  <replace sel="/mdscript/cues/cue/@name">X</replace>\n</diff>' },
    ],
  };
  const additiveResult = runProjectValidation(additiveProject, { vanillaAdditiveIndex: additiveVanillaFixture });
  const additiveFlat = flattenProjectValidation(additiveResult);
  checks.push({
    name: 'additive_only_guard_enforced_from_rules_and_unsuppressible',
    pass: !additiveResult.ok
      && additiveResult.summary.additiveErrors === 1
      && additiveResult.additiveGuard.enabled === true
      && additiveFlat.some(f => f.code === 'additive.diff_replace_forbidden' && f.severity === 'error' && f.filePath === 'md/setup.xml'),
  });
  return { pass: checks.every(check => check.pass), checks };
}

/* ------------------------------------------------------------------ *
 * Disk loading (fromPath / CLI).
 * ------------------------------------------------------------------ */

// B46P2: ui/**/*.xml added — ui addon documents now route to addon/coreaddon.xsd.
const LOADABLE_RE = /^(content\.xml|ui\.xml|forge\.rules\.json|md\/[^/]+\.xml|aiscripts\/[^/]+\.xml|t\/[^/]+\.xml|libraries\/[^/]+\.xml|(?:ui|assets|maps|index)\/.+\.xml|(?:ui|lua|subst_lua)\/.+\.lua|[^/]+\.lua)$/i;
const MAX_FILES = 500;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const LOAD_SKIP_DIRS = new Set(['.git', '.hg', '.svn', '.claude', '.kilo', '.forge', '.snapshots', '.worktrees', '.venv', '.pytest_cache', 'node_modules', '__pycache__']);

export interface DiskProjectLoad {
  project: ExtensionProject;
  root: string;
  loaded: string[];
  skipped: SkippedValidationFile[];
}

/** Build an ExtensionProject from a real mod folder (workspace or live extensions dir). */
export function loadProjectFromDisk(rootDir: string, id?: string): DiskProjectLoad {
  const root = path.resolve(rootDir);
  const loaded: string[] = [];
  const skipped: DiskProjectLoad['skipped'] = [];
  const files: ProjectFile[] = [];
  const toolsRoots: string[] = [];
  const registeredTools = new Set<string>();
  const registeredToolParents = new Set<string>();

  const walk = (dir: string) => {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { skipped.push({ path: path.relative(root, dir).replace(/\\/g, '/') || '.', reason: 'Directory could not be enumerated; validation inventory is incomplete.', directory: true }); return; }
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      if (dir === root && e.name.toLowerCase() === PROJECT_CHECKS_PATH) {
        let content: string | undefined;
        if (e.isFile()) {
          try {
            const fd = fs.openSync(abs, 'r');
            try {
              const before = fs.fstatSync(fd);
              if (before.isFile() && before.size <= PROJECT_CHECKS_MAX_BYTES) {
                const bytes = Buffer.alloc(before.size + 1);
                let length = 0;
                while (length < bytes.length) {
                  const count = fs.readSync(fd, bytes, length, bytes.length - length, null);
                  if (!count) break;
                  length += count;
                }
                const after = fs.fstatSync(fd);
                if (length === before.size && after.size === before.size && after.mtimeMs === before.mtimeMs) {
                  content = decodeProjectCheckManifest(bytes.subarray(0, length));
                }
              }
            } finally { fs.closeSync(fd); }
          } catch { /* Preserve the declaration as present but invalid. */ }
        }
        files.push({ path: e.name, kind: 'other', content });
        loaded.push(e.name);
        continue;
      }
      const rel = path.relative(root, abs).replace(/\\/g, "/");
      const relKey = rel.toLowerCase();
      if (e.isDirectory()) {
        if (LOAD_SKIP_DIRS.has(e.name.toLowerCase())) continue;
        if (relKey === 'tools') { toolsRoots.push(abs); continue; }
        if (relKey.startsWith('tools/') && !registeredToolParents.has(rel)) continue;
        walk(abs);
        continue;
      }
      if (!e.isFile()) continue;
      if (!LOADABLE_RE.test(rel) && !registeredTools.has(rel)) continue;
      if (files.length >= MAX_FILES) { skipped.push({ path: rel, reason: `Validation file limit (${MAX_FILES}) reached; file was not checked.` }); continue; }
      let statSize = 0;
      try { statSize = fs.statSync(abs).size; }
      catch { skipped.push({ path: rel, reason: 'File metadata could not be read; file was not checked.' }); continue; }
      if (rel.toLowerCase() === 'forge.rules.json' && statSize > PROJECT_RULES_MAX_BYTES) {
        // Preserve the file's existence in the project envelope so the shared rules
        // parser emits a BLOCKING file_too_large finding. Treating it as a generic
        // skipped file would silently turn an invalid rules file into "not present".
        files.push({ path: rel, kind: classifyPath(rel), content: ' '.repeat(PROJECT_RULES_MAX_BYTES + 1) });
        loaded.push(rel);
        skipped.push({ path: rel, reason: `rules file exceeds ${PROJECT_RULES_MAX_BYTES} bytes` });
        continue;
      }
      if (statSize > MAX_FILE_BYTES) { skipped.push({ path: rel, reason: `file exceeds ${MAX_FILE_BYTES} bytes` }); continue; }
      try {
        const bytes = fs.readFileSync(abs);
        const content = decodeValidationSourceText(bytes);
        if (content === undefined) {
          // Preserve presence without passing replacement text to validators.
          files.push({ path: rel, kind: classifyPath(rel) });
          skipped.push({ path: rel, reason: VALIDATION_TEXT_ENCODING_UNAVAILABLE,
            sourceSha256: crypto.createHash('sha256').update(bytes).digest('hex') });
          continue;
        }
        files.push({ path: rel, kind: classifyPath(rel), content });
        loaded.push(rel);
      } catch (err) {
        skipped.push({ path: rel, reason: String(err instanceof Error ? err.message : err) });
      }
    }
  };
  walk(root);
  for (const key of registeredX4MenuLuaPaths(files.find(file => file.path.toLowerCase() === 'ui.xml')?.content)) {
    if (!key.toLowerCase().startsWith('tools/')) continue;
    registeredTools.add(key);
    for (let parent = path.posix.dirname(key); parent !== '.'; parent = path.posix.dirname(parent)) {
      registeredToolParents.add(parent);
    }
  }
  for (const dir of toolsRoots) {
    const relative = path.relative(root, dir);
    if (!registeredToolParents.has(relative)) continue;
    try {
      // The first walk collected this directory before the manifest was available.
      const stat = fs.lstatSync(dir);
      const resolved = path.relative(fs.realpathSync(root), fs.realpathSync(dir));
      if (!stat.isDirectory() || stat.isSymbolicLink() || resolved !== relative) throw new Error('Invalid tools directory');
    } catch {
      skipped.push({ path: relative, reason: 'Registered tools directory changed or could not be verified.' });
      continue;
    }
    walk(dir);
  }

  const manifests = files.filter(file => file.path.replace(/\\/g, '/').toLowerCase() === 'content.xml');
  const manifestModId = manifests.length === 1 ? readContentManifestIdentity(manifests[0].content)?.modId : null;
  const projectId = id || manifestModId || path.basename(root);
  return { project: { id: projectId, name: projectId, files }, root, loaded, skipped };
}

// NOTE: fromPath → folder resolution reuses server.ts's existing `resolveModFolder`
// (modWorkspacePath + filesystemPath roots, containment-guarded) — no duplicate here.

/* ------------------------------------------------------------------ *
 * Drift detection (workspace copy vs deployed copy) — first-class state.
 * ------------------------------------------------------------------ */

const DRIFT_SKIP_DIRS = new Set([".git", ".snapshots", "node_modules", "__pycache__", ".forgekeep"]);
const DRIFT_MAX_FILES = 800;
const DRIFT_MAX_FILE_BYTES = 8 * 1024 * 1024;

/** sha1-fingerprint every regular file in a mod folder (bounded; skips VCS/cache dirs). */
export function fingerprintModFolder(rootDir: string): FileFingerprint[] {
  const root = path.resolve(rootDir);
  const out: FileFingerprint[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6 || out.length >= DRIFT_MAX_FILES) return;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= DRIFT_MAX_FILES) return;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!DRIFT_SKIP_DIRS.has(e.name.toLowerCase())) walk(abs, depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      try {
        const stat = fs.statSync(abs);
        if (stat.size > DRIFT_MAX_FILE_BYTES) continue;
        const hash = crypto.createHash("sha1").update(fs.readFileSync(abs)).digest("hex");
        out.push({ path: path.relative(root, abs).replace(/\\/g, "/"), hash, mtimeMs: stat.mtimeMs, size: stat.size });
      } catch { /* unreadable file — skip */ }
    }
  };
  walk(root, 0);
  return out;
}

/**
 * Compare the workspace and deployed copies of a mod folder. Returns null when the mod
 * doesn't exist in BOTH roots (nothing to compare — that's not drift, that's absence).
 */
export function computeModDrift(modFolderName: string): DriftReport | null {
  const name = String(modFolderName || "").trim();
  if (!name || name.includes("/") || name.includes("\\") || name.includes("..")) return null;
  const resolved = resolveXsdConfig();
  const wsRoot = resolved.modWorkspacePath;
  const depRoot = resolved.filesystemPath;
  if (!wsRoot || !depRoot || path.resolve(wsRoot) === path.resolve(depRoot)) return null;
  const isDir = (p: string) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
  const a = path.join(wsRoot, name);
  const b = path.join(depRoot, name);
  if (!isDir(a) || !isDir(b)) return null;
  return compareModCopies(fingerprintModFolder(a), fingerprintModFolder(b), "workspace", "deployed");
}
