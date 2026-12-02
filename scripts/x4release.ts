/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * x4release — deterministic manifest-driven X4 mod release pipeline (`#166`).
 * Stages: manifest -> strip-and-stamp -> validate -> project-gates ->
 * package-and-verify -> secret-scan -> targets.
 * Halts on the first failing stage, never mutates the source folder, never writes
 * archives or receipts inside the source tree, refuses planted secrets before any
 * artifact leaves memory, and emits a SHA-256 bound ReleaseVerdictReceipt.
 *
 * Exit codes: 0 = pass | 1 = stage failure | 2 = usage / unsafe path failure
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { readCanonicalMdProviderCatalog, type CanonicalMdCatalog } from '../src/lib/canonicalMdProviderCatalog';
import { classifyPath, type ExtensionProject, type ProjectFile } from '../src/lib/extensionProject';
import { learnJobsVocabulary, type JobsVocabulary } from '../src/lib/jobsContentLint';
import { buildPlayerReadme, buildZip, verifyZipArchive, type ZipEntry } from '../src/lib/modDistribution';
import { isSameOrDescendant } from '../src/lib/pathRoles';
import { inspectWorkshopPreview, validateReleaseManifest } from '../src/lib/platformRelease';
import { getReferenceCorpus } from '../src/lib/referenceCorpus';
import {
  BUILT_IN_RELEASE_STRIP_PATTERNS,
  createReleaseVerdictReceipt,
  matchesReleaseStripPattern,
  parseReleaseManifest,
  PROJECT_RELEASE_MANIFEST_PATH,
  scanReleaseSecrets,
  stampReleaseContentXml,
  stripReleaseDevBlocks,
  type ParsedReleaseManifest,
  type ReleaseSecretFinding,
  type ReleaseStageRecord,
  type ReleaseVerdictReceipt,
} from '../src/lib/releaseManifest';
import { COMMITTED_VANILLA_PROPERTY_PRECEDENT } from '../src/lib/vanillaPropertyPrecedent';
import { decodeValidationSourceText } from '../src/lib/validationEvidence';
import { learnWaresVocabulary, type WaresVocabulary } from '../src/lib/waresContentLint';
import { resolveXsdConfig } from '../src/lib/xsdParser';
import { inspectProjectCheckProposal, PROJECT_CHECKS_PATH } from '../src/server/projectCheckProposal';
import { flattenProjectValidation, runProjectValidation, type ProjectValidationReferences } from '../src/server/projectValidation';
import { assertReceiptOutOutsideSource, runIsolatedCliProjectGates, writeCliReceiptFile } from './x4validate-gates';
import { safeValidationLog, stringifyValidationJson } from './x4validate-report';

const LOADABLE_TEXT_RE = /^(content\.xml|ui\.xml|forge\.rules\.json|md\/[^/]+\.xml|aiscripts\/[^/]+\.xml|t\/[^/]+\.xml|libraries\/[^/]+\.xml|(?:ui|assets|maps|index)\/.+\.xml|(?:ui|lua|subst_lua)\/.+\.lua|[^/]+\.lua)$/i;
const SKIP_WALK_DIRS = new Set(['.git', '.hg', '.svn', '.claude', '.kilo', '.forge', '.snapshots', '.worktrees', '.venv', '.pytest_cache', 'node_modules', '__pycache__']);
const MAX_RELEASE_FILES = 2000;
const MAX_RELEASE_FILE_BYTES = 16 * 1024 * 1024;

function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function printUsage(): void {
  console.log([
    'x4release — manifest-driven X4 mod release command (#166).',
    '',
    'Usage:  npm run release:mod -- "<mod folder>" [--dry-run] [--out-dir "<dir>"] [--receipt-out "<file>"] [--json]',
    '        Options: [--manifest "<file>"] [--unpacked "<dir>"] [--game "<dir>"] [--python "<exe>"]',
    '                 [--gates-parallel <1-8>] [--skip-gates] [--publish-github]',
    '',
    'Exit codes: 0 = release verified | 1 = stage failed | 2 = usage/path error',
  ].join('\n'));
}

function assertOutsideSource(candidatePath: string, realSourceRoot: string, flagName: string): string {
  const trimmed = String(candidatePath || '').trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error(`${flagName} must be a non-empty path outside the mod folder.`);
  }
  const absCandidate = path.resolve(trimmed);
  if (isSameOrDescendant(absCandidate, realSourceRoot) || isSameOrDescendant(realSourceRoot, absCandidate)) {
    throw new Error(`${flagName} must be outside the mod folder so release artifacts never dirty the source tree.`);
  }
  let probeDir = path.dirname(absCandidate);
  while (probeDir && !fs.existsSync(probeDir)) {
    const parent = path.dirname(probeDir);
    if (parent === probeDir) break;
    probeDir = parent;
  }
  if (probeDir && fs.existsSync(probeDir)) {
    const realParent = fs.realpathSync.native(probeDir);
    const suffix = path.relative(probeDir, absCandidate);
    const resolvedCandidate = suffix ? path.resolve(realParent, suffix) : realParent;
    if (isSameOrDescendant(resolvedCandidate, realSourceRoot)) {
      throw new Error(`${flagName} must not resolve inside the mod folder.`);
    }
  }
  return absCandidate;
}

interface WalkedSourceFile {
  relPath: string;
  absPath: string;
  bytes: Buffer;
}

function walkModSourceFiles(realSourceRoot: string): WalkedSourceFile[] {
  const out: WalkedSourceFile[] = [];
  const walk = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'));
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const rel = path.relative(realSourceRoot, abs).split(path.sep).join('/');
      if (entry.isSymbolicLink()) {
        throw new Error(`Refusing symbolic link in release source tree: ${rel}`);
      }
      if (entry.isDirectory()) {
        if (SKIP_WALK_DIRS.has(entry.name.toLowerCase())) continue;
        walk(abs);
      } else if (entry.isFile()) {
        if (out.length >= MAX_RELEASE_FILES) {
          throw new Error(`Release source tree exceeds ${MAX_RELEASE_FILES} files.`);
        }
        const st = fs.lstatSync(abs);
        if (st.nlink !== 1 || st.size > MAX_RELEASE_FILE_BYTES) {
          throw new Error(`Release file exceeds size or link constraint: ${rel}`);
        }
        const real = fs.realpathSync.native(abs);
        if (!isSameOrDescendant(real, realSourceRoot)) {
          throw new Error(`Release file resolves outside mod folder: ${rel}`);
        }
        out.push({ relPath: rel, absPath: abs, bytes: fs.readFileSync(abs) });
      }
    }
  };
  walk(realSourceRoot);
  return out;
}

function loadReleaseCorpus(refRoot: string): {
  catalog?: Extract<CanonicalMdCatalog, { status: 'ready' }>;
  references?: ProjectValidationReferences;
  jobsVocabulary?: JobsVocabulary;
  waresVocabulary?: WaresVocabulary;
} {
  if (!refRoot || !fs.existsSync(refRoot)) return {};
  const resolvedRoot = path.resolve(refRoot);
  const catRes = readCanonicalMdProviderCatalog(resolvedRoot);
  const catalog = catRes.status === 'ready' ? catRes : undefined;
  let references: ProjectValidationReferences | undefined;
  let jobsVocabulary: JobsVocabulary | undefined;
  let waresVocabulary: WaresVocabulary | undefined;
  try {
    const corpus = getReferenceCorpus(resolvedRoot);
    const orders = new Set<string>();
    for (const s of corpus.aiScripts) {
      if (s.order?.id) orders.add(s.order.id.toLowerCase());
    }
    references = {
      macros: corpus.references.macros,
      wares: corpus.references.wares,
      factions: corpus.references.factions,
      sectors: corpus.references.sectors,
      aiScripts: corpus.references.aiScripts,
      orders,
    };
    const jobsPath = path.join(resolvedRoot, 'libraries', 'jobs.xml');
    if (fs.existsSync(jobsPath)) {
      jobsVocabulary = learnJobsVocabulary(fs.readFileSync(jobsPath, 'utf8'), corpus.references.factions);
    }
    const waresPath = path.join(resolvedRoot, 'libraries', 'wares.xml');
    if (fs.existsSync(waresPath)) {
      waresVocabulary = learnWaresVocabulary(fs.readFileSync(waresPath, 'utf8'));
    }
  } catch { /* partial corpus degrades gracefully */ }
  return { catalog, references, jobsVocabulary, waresVocabulary };
}

function resolveCandidateFilePath(realRoot: string, relPath: string): string {
  const abs = path.resolve(realRoot, ...relPath.split('/'));
  if (!fs.existsSync(abs)) {
    throw new Error(`Declared file not found inside mod folder: ${relPath}`);
  }
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    throw new Error(`Declared file must be a regular non-aliased file: ${relPath}`);
  }
  const real = fs.realpathSync.native(abs);
  if (!isSameOrDescendant(real, realRoot)) {
    throw new Error(`Declared file resolves outside mod folder: ${relPath}`);
  }
  return real;
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      manifest: { type: 'string' },
      'dry-run': { type: 'boolean' },
      'out-dir': { type: 'string' },
      'receipt-out': { type: 'string' },
      unpacked: { type: 'string' },
      game: { type: 'string' },
      python: { type: 'string' },
      'gates-parallel': { type: 'string' },
      'skip-gates': { type: 'boolean' },
      'publish-github': { type: 'boolean' },
      json: { type: 'boolean' },
    },
  });

  if (values.help) {
    printUsage();
    return 0;
  }
  if (positionals.length !== 1) {
    if (!positionals.length) { printUsage(); return 2; }
    throw new Error('Specify exactly one mod folder path.');
  }

  const dryRun = Boolean(values['dry-run']);
  const publishGithub = Boolean(values['publish-github']);
  const skipGates = Boolean(values['skip-gates']);
  if (dryRun && publishGithub) {
    throw new Error('--publish-github cannot be combined with --dry-run.');
  }
  let gatesParallel: number | undefined;
  if (values['gates-parallel'] !== undefined) {
    if (skipGates) throw new Error('--gates-parallel cannot be combined with --skip-gates.');
    if (!/^[1-9]\d*$/.test(values['gates-parallel'])) {
      throw new Error('--gates-parallel must be an integer from 1 to 8.');
    }
    gatesParallel = Number(values['gates-parallel']);
    if (!Number.isInteger(gatesParallel) || gatesParallel < 1 || gatesParallel > 8) {
      throw new Error('--gates-parallel must be an integer from 1 to 8.');
    }
  }

  const rawSource = path.resolve(positionals[0]);
  if (!fs.existsSync(rawSource) || !fs.lstatSync(rawSource).isDirectory()) {
    throw new Error(`Mod folder does not exist or is not a directory: ${safeValidationLog(rawSource)}`);
  }
  const realSourceRoot = fs.realpathSync.native(rawSource);

  if (values['receipt-out'] !== undefined) {
    assertReceiptOutOutsideSource(values['receipt-out'], realSourceRoot);
  }
  let explicitOutDir: string | undefined;
  if (values['out-dir'] !== undefined) {
    explicitOutDir = assertOutsideSource(values['out-dir'], realSourceRoot, '--out-dir');
  }

  if (values.unpacked) process.env.X4_REFERENCE_ROOT = path.resolve(values.unpacked);
  if (values.game) process.env.X4_GAME_PATH = path.resolve(values.game);

  const stages: ReleaseStageRecord[] = [];
  let stoppedAtStage: string | null = null;
  let modId: string | null = null;
  let manifestHash: string | null = null;
  let parsedManifest: ParsedReleaseManifest | undefined;
  let releaseVersion: string | null = null;
  let contentVersion: string | null = null;
  let sourceHash: string | null = null;
  let candidateSourceHash: string | null = null;
  let gateSuiteId: string | null = null;
  let gateSuiteHash: string | null = null;
  let zipFileName: string | null = null;
  let zipSha256: string | null = null;
  let zipSizeBytes: number | null = null;
  let zipEntryCount: number | null = null;
  let diskVerified = false;
  let releaseUrl: string | null = null;
  let published = false;
  let secretScanClean = true;
  let secretFindings: ReleaseSecretFinding[] = [];
  let strippedFiles: string[] = [];
  let removedBlockCount = 0;

  const emitAndExit = (verdict: 'pass' | 'fail'): number => {
    const receipt: ReleaseVerdictReceipt = createReleaseVerdictReceipt({
      schemaVersion: 'forge.release-receipt.v1',
      modId,
      verdict,
      dryRun,
      stoppedAtStage,
      manifestHash,
      releaseVersion,
      contentVersion,
      sourceHash,
      candidateSourceHash,
      gateSuiteId,
      gateSuiteHash,
      zip: {
        fileName: zipFileName,
        sha256: zipSha256,
        sizeBytes: zipSizeBytes,
        entryCount: zipEntryCount,
        diskVerified,
      },
      secretScan: {
        clean: secretScanClean,
        findings: secretFindings,
      },
      releaseUrl,
      published,
      storeVersions: {
        contentXml: contentVersion,
        release: releaseVersion,
        nexus: parsedManifest?.targets.nexus?.storeVersion ?? releaseVersion,
        steam: parsedManifest?.targets.steam?.storeVersion ?? releaseVersion,
      },
      strippedFiles,
      removedBlockCount,
      stages,
      createdAt: new Date().toISOString(),
    });
    if (values['receipt-out'] !== undefined) {
      writeCliReceiptFile(values['receipt-out'], realSourceRoot, receipt);
    }
    if (values.json) {
      console.log(stringifyValidationJson(receipt, 2));
    } else {
      console.log(`X4 Forge release ${verdict.toUpperCase()} (${dryRun ? 'dry-run' : 'live'})${modId ? ` — ${modId}` : ''}`);
      for (const stage of stages) {
        console.log(`  [${stage.status.toUpperCase()}] ${stage.id}: ${safeValidationLog(stage.detail)}`);
      }
      if (zipSha256) console.log(`  zip: ${zipFileName} (${zipSizeBytes} bytes, sha256=${zipSha256}, diskVerified=${diskVerified})`);
      if (releaseUrl) console.log(`  releaseUrl: ${releaseUrl} (published=${published})`);
      console.log(`  receiptHash: ${receipt.receiptHash}`);
    }
    return verdict === 'pass' ? 0 : 1;
  };

  const failStage = (id: string, detail: string): number => {
    stoppedAtStage = id;
    stages.push({ id, status: 'failed', detail });
    return emitAndExit('fail');
  };

  // Stage 1: manifest + notesFile
  const manifestPath = values.manifest
    ? path.resolve(values.manifest)
    : path.join(realSourceRoot, PROJECT_RELEASE_MANIFEST_PATH);
  if (!fs.existsSync(manifestPath) || !fs.lstatSync(manifestPath).isFile()) {
    return failStage('manifest', `Release manifest not found: ${safeValidationLog(path.basename(manifestPath))}`);
  }
  const parsedRes = parseReleaseManifest(fs.readFileSync(manifestPath, 'utf8'));
  if (parsedRes.ok === false) {
    return failStage('manifest', parsedRes.error);
  }
  parsedManifest = parsedRes.manifest;
  manifestHash = parsedRes.manifestHash;
  releaseVersion = parsedManifest.releaseVersion;
  contentVersion = parsedManifest.contentVersion;
  releaseUrl = parsedManifest.targets.github
    ? `https://github.com/${parsedManifest.targets.github.repo}/releases/tag/${parsedManifest.targets.github.tag || `v${parsedManifest.releaseVersion}`}`
    : null;

  let resolvedOutDir = explicitOutDir;
  if (!resolvedOutDir && parsedManifest.targets.zip?.outDir) {
    const rawZipOut = parsedManifest.targets.zip.outDir;
    const candidateOut = path.isAbsolute(rawZipOut) ? rawZipOut : path.resolve(realSourceRoot, rawZipOut);
    resolvedOutDir = assertOutsideSource(candidateOut, realSourceRoot, 'targets.zip.outDir');
  }
  if (!dryRun && !resolvedOutDir) {
    throw new Error('--out-dir (or targets.zip.outDir) outside the mod folder is required when --dry-run is not set.');
  }

  let notesAbsPath: string;
  let notesBytes: Buffer;
  try {
    notesAbsPath = resolveCandidateFilePath(realSourceRoot, parsedManifest.notesFile);
    notesBytes = fs.readFileSync(notesAbsPath);
    if (!decodeValidationSourceText(notesBytes)?.trim()) {
      return failStage('manifest', `Release notes file must be non-empty UTF-8 text: ${parsedManifest.notesFile}`);
    }
  } catch (error) {
    return failStage('manifest', error instanceof Error ? error.message : String(error));
  }
  if (publishGithub) {
    if (!parsedManifest.targets.github) {
      return failStage('manifest', '--publish-github requires targets.github in forge.release.json.');
    }
    const ghProbe = spawnSync('gh', ['--version'], { shell: false, windowsHide: true, timeout: 5000, stdio: 'ignore' });
    if (ghProbe.error || ghProbe.status !== 0) {
      return failStage('manifest', 'GitHub CLI (`gh`) is required for --publish-github.');
    }
  }
  stages.push({ id: 'manifest', status: 'passed', detail: `manifest=${manifestHash.slice(0, 12)}, release=${releaseVersion}, x4Version=${contentVersion}` });

  // Stage 2: strip-and-stamp
  let walkedFiles: WalkedSourceFile[];
  try {
    walkedFiles = walkModSourceFiles(realSourceRoot);
  } catch (error) {
    return failStage('strip-and-stamp', error instanceof Error ? error.message : String(error));
  }

  const allStripPatterns = [...BUILT_IN_RELEASE_STRIP_PATTERNS, ...parsedManifest.strip];
  const candidateBinaryEntries: Array<{ relPath: string; bytes: Buffer }> = [];
  const candidateProjectFiles: ProjectFile[] = [];
  const sourceValidationFiles: ProjectFile[] = [];
  let rawProjectChecksText: string | undefined;

  for (const file of walkedFiles) {
    const rel = file.relPath;
    const relLower = rel.toLowerCase();
    const text = decodeValidationSourceText(file.bytes);
    if (relLower === PROJECT_CHECKS_PATH && text !== undefined) {
      rawProjectChecksText = text;
    }
    if (text !== undefined && LOADABLE_TEXT_RE.test(rel)) {
      sourceValidationFiles.push({ path: rel, kind: classifyPath(rel), content: text });
    }
    if (matchesReleaseStripPattern(rel, allStripPatterns)) {
      strippedFiles.push(rel);
      continue;
    }

    let finalBytes = file.bytes;
    if (text !== undefined) {
      let nextText = text;
      if (parsedManifest.stripBlocks.length > 0 && !file.bytes.includes(0)) {
        const strippedRes = stripReleaseDevBlocks(nextText, parsedManifest.stripBlocks, rel);
        if (strippedRes.ok === false) {
          return failStage('strip-and-stamp', strippedRes.error);
        }
        removedBlockCount += strippedRes.removedBlocks;
        nextText = strippedRes.content;
      }
      if (relLower === 'content.xml') {
        const stamped = stampReleaseContentXml(nextText, parsedManifest.contentVersion, parsedManifest.releaseDate);
        if (stamped.ok === false) {
          return failStage('strip-and-stamp', stamped.error);
        }
        nextText = stamped.xml;
      }
      if (nextText !== text) {
        finalBytes = Buffer.from(nextText, 'utf8');
      }
      if (LOADABLE_TEXT_RE.test(rel)) {
        candidateProjectFiles.push({ path: rel, kind: classifyPath(rel), content: nextText });
      }
    }
    candidateBinaryEntries.push({ relPath: rel, bytes: finalBytes });
  }
  strippedFiles = strippedFiles.sort();

  const contentCandidate = candidateBinaryEntries.find(e => e.relPath.toLowerCase() === 'content.xml');
  if (!contentCandidate) {
    return failStage('strip-and-stamp', 'Root content.xml is missing or was matched by a strip pattern.');
  }
  const metaCheck = validateReleaseManifest(contentCandidate.bytes.toString('utf8'));
  if (!metaCheck.ok || !metaCheck.meta) {
    return failStage('strip-and-stamp', metaCheck.errors.join(' ') || 'Invalid content.xml release metadata.');
  }
  modId = metaCheck.meta.id;
  sourceHash = sha256Hex(sourceValidationFiles.map(f => `${f.path}:${sha256Hex(f.content || '')}`).sort().join('\n'));
  const candidateProject: ExtensionProject = {
    id: modId,
    name: metaCheck.meta.name || modId,
    files: candidateProjectFiles,
  };
  stages.push({
    id: 'strip-and-stamp',
    status: 'passed',
    detail: `kept=${candidateBinaryEntries.length}, stripped=${strippedFiles.length}, removedBlocks=${removedBlockCount}`,
  });

  // Stage 3: validate stripped & stamped candidate
  const resolvedCfg = resolveXsdConfig();
  const corpus = loadReleaseCorpus(resolvedCfg.x4ReferenceRoot);
  const valResult = runProjectValidation(candidateProject, {
    sourceRoot: realSourceRoot,
    propertyPrecedent: COMMITTED_VANILLA_PROPERTY_PRECEDENT,
    references: corpus.references,
    jobsVocabulary: corpus.jobsVocabulary,
    waresVocabulary: corpus.waresVocabulary,
    canonicalMd: {
      read(root) {
        if (corpus.catalog && path.resolve(root).toLowerCase() === path.resolve(corpus.catalog.root).toLowerCase()) {
          return corpus.catalog;
        }
        const cat = readCanonicalMdProviderCatalog(root);
        return cat.status === 'ready' ? cat : undefined;
      },
    },
  });
  candidateSourceHash = valResult.evidence?.sourceHash ?? null;
  const flatFindings = flattenProjectValidation(valResult);
  const blockingErrors = flatFindings.filter(f => f.severity === 'error');
  if (!valResult.ok || blockingErrors.length > 0) {
    const first = blockingErrors[0];
    const summary = first
      ? `${blockingErrors.length} validation error(s): [${first.code || 'validation'}] ${first.filePath ? `${first.filePath}: ` : ''}${first.message}`
      : 'Candidate release validation failed.';
    return failStage('validate', summary);
  }
  stages.push({
    id: 'validate',
    status: 'passed',
    detail: `0 error(s), ${flatFindings.filter(f => f.severity === 'warning').length} warning(s)`,
  });

  // Stage 4: isolated project gates (if present and enabled)
  if (!skipGates && parsedManifest.runGates && rawProjectChecksText !== undefined) {
    const proposal = inspectProjectCheckProposal([{ path: PROJECT_CHECKS_PATH, kind: 'other', content: rawProjectChecksText }]);
    const gateRun = await runIsolatedCliProjectGates({
      sourceRoot: realSourceRoot,
      sourceHash: candidateSourceHash || sourceHash || sha256Hex(''),
      project: candidateProject,
      proposal,
      maxParallelOverride: gatesParallel,
      pythonExecutable: values.python,
    });
    gateSuiteId = gateRun.suiteId;
    gateSuiteHash = gateRun.suiteHash;
    if (!gateRun.ok) {
      return failStage('project-gates', gateRun.summary.error || `Project gates failed (${gateRun.summary.failedCount}/${gateRun.summary.plannedCount}).`);
    }
    stages.push({
      id: 'project-gates',
      status: 'passed',
      detail: `${gateRun.summary.passedCount}/${gateRun.summary.plannedCount} gate(s) passed in isolated staging`,
    });
  } else {
    stages.push({
      id: 'project-gates',
      status: 'skipped',
      detail: rawProjectChecksText === undefined ? 'no forge.checks.json declared' : 'skipped by manifest or --skip-gates',
    });
  }

  // Stage 5: package-and-verify in memory before any secret scan / disk output
  const safeRootFolder = modId.replace(/[^\w.-]+/g, '_');
  const hasInstallReadme = candidateBinaryEntries.some(e => e.relPath.toLowerCase() === 'readme_install.md');
  const zipEntries: ZipEntry[] = candidateBinaryEntries.map(e => ({
    path: `${safeRootFolder}/${e.relPath}`,
    data: e.bytes,
  }));
  if (!hasInstallReadme) {
    const readme = buildPlayerReadme({
      modId: safeRootFolder,
      name: metaCheck.meta.name,
      version: parsedManifest.contentVersion,
      author: metaCheck.meta.author,
      description: metaCheck.meta.description,
    });
    zipEntries.push({ path: `${safeRootFolder}/README_INSTALL.md`, data: Buffer.from(readme, 'utf8') });
  }
  zipEntries.sort((a, b) => a.path.localeCompare(b.path, 'en'));

  let zipBuffer: Buffer;
  try {
    zipBuffer = buildZip(zipEntries);
    const verified = verifyZipArchive(zipBuffer, zipEntries);
    if (!verified.ok) {
      return failStage('package-and-verify', `ZIP verification failed: ${verified.errors.join('; ')}`);
    }
    zipEntryCount = verified.entries.length;
  } catch (error) {
    return failStage('package-and-verify', error instanceof Error ? error.message : String(error));
  }
  zipFileName = parsedManifest.targets.zip?.fileName || `${safeRootFolder}_v${parsedManifest.releaseVersion.replace(/[^\w.-]+/g, '_')}.zip`;
  zipSha256 = sha256Hex(zipBuffer);
  zipSizeBytes = zipBuffer.length;
  stages.push({
    id: 'package-and-verify',
    status: 'passed',
    detail: `zip=${zipFileName}, entries=${zipEntryCount}, sha256=${zipSha256.slice(0, 12)}`,
  });

  // Stage 6: secret-scan across packaged ZIP entries AND release notes before writing/publishing anything
  const scanInputs = [
    ...zipEntries.map(e => ({ path: e.path, bytes: e.data })),
    { path: parsedManifest.notesFile, bytes: notesBytes },
  ];
  const scan = scanReleaseSecrets(scanInputs);
  secretScanClean = scan.clean;
  secretFindings = scan.findings;
  if (!scan.clean) {
    const first = scan.findings[0];
    return failStage('secret-scan', `${scan.findings.length} potential secret finding(s); first at ${first.path}:${first.line} [${first.ruleId}]`);
  }
  stages.push({ id: 'secret-scan', status: 'passed', detail: `0 secret findings across ${scanInputs.length} file(s)` });

  // Stage 7: targets (Steam preview check, atomic disk write + verify, optional GitHub release upload)
  if (parsedManifest.targets.steam?.previewFile) {
    let previewAbs: string;
    try {
      previewAbs = resolveCandidateFilePath(realSourceRoot, parsedManifest.targets.steam.previewFile);
    } catch (error) {
      return failStage('targets', error instanceof Error ? error.message : String(error));
    }
    const preview = inspectWorkshopPreview(previewAbs);
    if (!preview.ok) {
      return failStage('targets', preview.errors.join(' '));
    }
  }

  if (!dryRun) {
    const targetZipPath = path.join(resolvedOutDir!, zipFileName);
    fs.mkdirSync(resolvedOutDir!, { recursive: true });
    const tmpZipPath = `${targetZipPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpZipPath, zipBuffer);
    fs.renameSync(tmpZipPath, targetZipPath);
    const diskBytes = fs.readFileSync(targetZipPath);
    const reopenedDisk = verifyZipArchive(diskBytes, zipEntries);
    if (!reopenedDisk.ok || sha256Hex(diskBytes) !== zipSha256) {
      return failStage('targets', `Disk ZIP verification failed after write: ${targetZipPath}`);
    }
    diskVerified = true;

    if (publishGithub && parsedManifest.targets.github) {
      const ghTarget = parsedManifest.targets.github;
      const tag = ghTarget.tag || `v${parsedManifest.releaseVersion}`;
      const ghArgs = [
        'release', 'create', tag, targetZipPath,
        '--repo', ghTarget.repo,
        '--title', `${metaCheck.meta.name || modId} v${parsedManifest.releaseVersion}`,
        '--notes-file', notesAbsPath,
      ];
      if (ghTarget.prerelease) ghArgs.push('--prerelease');
      if (ghTarget.draft) ghArgs.push('--draft');
      const createRes = spawnSync('gh', ghArgs, { encoding: 'utf8', windowsHide: true });
      if (createRes.status !== 0) {
        return failStage('targets', `gh release create failed: ${(createRes.stderr || createRes.stdout || '').trim()}`);
      }
      const verifyTmp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'x4release-gh-verify-'));
      try {
        const dlRes = spawnSync('gh', ['release', 'download', tag, '--repo', ghTarget.repo, '--pattern', zipFileName, '--dir', verifyTmp], {
          encoding: 'utf8',
          windowsHide: true,
        });
        const downloaded = path.join(verifyTmp, zipFileName);
        if (dlRes.status !== 0 || !fs.existsSync(downloaded) || sha256Hex(fs.readFileSync(downloaded)) !== zipSha256) {
          return failStage('targets', 'GitHub release asset re-download checksum verification failed.');
        }
      } finally {
        fs.rmSync(verifyTmp, { recursive: true, force: true });
      }
      published = true;
    }
  }
  stages.push({
    id: 'targets',
    status: 'passed',
    detail: dryRun ? 'dry-run targets validated' : `diskVerified=${diskVerified}, published=${published}`,
  });

  return emitAndExit('pass');
}

main().then(
  code => { process.exitCode = code; },
  error => {
    console.error(`x4release: ${safeValidationLog(error instanceof Error ? error.message : String(error))}`);
    process.exitCode = 2;
  },
);
