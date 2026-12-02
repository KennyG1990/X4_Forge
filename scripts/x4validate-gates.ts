/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Isolated parallel runner for root `forge.checks.json` project gates invoked by
 * `x4validate --run-gates`. Materializes an immutable artifact copy plus per-check
 * staging folders under `os.tmpdir()`, runs checks in bounded parallel workers,
 * verifies neither the staged artifact nor the source tree mutated, cleans up all
 * scratch files in `finally`, and emits deterministic SHA-256 bound gate metadata.
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalJson, redactReceiptText } from '../shared/actionReceipt';
import type { ExtensionProject } from '../src/lib/extensionProject';
import { isSameOrDescendant, pathsOverlap } from '../src/lib/pathRoles';
import type { ProjectCheckVerification } from '../src/lib/validationEvidence';
import {
  isProjectCheckRelativeFile,
  PROJECT_CHECKS_PATH,
  type ProjectCheckInspection,
} from '../src/server/projectCheckProposal';
import { PROJECT_CHECK_MAX_PARALLEL } from '../src/server/sharedSourceCoordinator';

const MAX_SETUP_FILE_BYTES = 64 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const RETAINED_TAIL_BYTES = 64 * 1024;

export interface CliArtifactEntry {
  path: string;
  size: number;
  sha256: string;
  bytes: Buffer;
}

export interface CliArtifactManifest {
  entries: Array<{ path: string; size: number; sha256: string }>;
  byPath: Map<string, CliArtifactEntry>;
  artifactHash: string;
}

export type CliProjectGateStatus = 'passed' | 'failed' | 'timed-out' | 'output-limit' | 'error';

export interface CliProjectGateCheckResult {
  id: string;
  script: string;
  status: CliProjectGateStatus;
  ok: boolean;
  code: string;
  exitCode: number | null;
  durationMs: number;
  outputBytes: number;
  outputTailSha256: string;
  receiptId: string;
  receiptHash: string;
  coveredFiles: Array<{ path: string; size: number; sha256: string }>;
  coveredChecks?: string[];
  coveredFacts?: string[];
  message?: string;
}

export interface CliProjectGatesSummary {
  status: 'none' | 'passed' | 'failed' | 'invalid';
  ok: boolean;
  isolatedTempDirUsed: boolean;
  artifactHash: string;
  sourceHash: string;
  manifestHash: string | null;
  suiteId: string | null;
  suiteHash: string | null;
  maxParallel: number;
  plannedCount: number;
  passedCount: number;
  failedCount: number;
  error?: string;
  checks: CliProjectGateCheckResult[];
}

export interface CliProjectGatesRunResult {
  ok: boolean;
  artifactHash: string;
  suiteId: string | null;
  suiteHash: string | null;
  summary: CliProjectGatesSummary;
  verification?: ProjectCheckVerification;
}

function sha256Hex(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}

function digestCanonical(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

function sanitizeGateExcerpt(rawTail: Buffer, privatePaths: readonly string[]): string | undefined {
  if (!rawTail.length) return undefined;
  let text = rawTail
    .toString('utf8')
    // eslint-disable-next-line no-control-regex -- Strip ANSI escape sequences before scrubbing paths/secrets.
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    // eslint-disable-next-line no-control-regex -- Strip control/bidi characters from excerpts.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '');
  text = redactReceiptText(text);
  for (const privatePath of [...privatePaths].filter(Boolean).sort((a, b) => b.length - a.length)) {
    const pattern = privatePath.split(/[\\/]/).filter(Boolean).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\\\/]');
    if (pattern) text = text.replace(new RegExp(pattern, 'gi'), '[private-path]');
  }
  text = text
    .replace(/(["'])(?:[a-z]:[\\/]|\\\\)[^\r\n]*?\1/gi, '[private-path]')
    .replace(/(?:[a-z]:[\\/]|\\\\)[^\s"'<>|]*/gi, '[private-path]')
    .replace(/\/(?:tmp|var|home|Users|mnt|opt|private)\/[^\s"'<>|]*/g, '[private-path]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return undefined;
  return text.length <= 512 ? text : `…${text.slice(-511)}`;
}

export function computeCliArtifactManifest(project: ExtensionProject): CliArtifactManifest {
  const byPath = new Map<string, CliArtifactEntry>();
  for (const file of project.files) {
    const rel = file.path.replace(/\\/g, '/');
    if (typeof file.content !== 'string' || rel.toLowerCase() === PROJECT_CHECKS_PATH) continue;
    const bytes = Buffer.from(file.content, 'utf8');
    const entry: CliArtifactEntry = {
      path: rel,
      size: bytes.length,
      sha256: sha256Hex(bytes),
      bytes,
    };
    byPath.set(rel, entry);
  }
  const entries = [...byPath.values()]
    .map(({ path: filePath, size, sha256 }) => ({ path: filePath, size, sha256 }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const artifactHash = digestCanonical({ version: 1, entries });
  return { entries, byPath, artifactHash };
}

interface CapturedSetupFile {
  relative: string;
  absPath: string;
  bytes: Buffer;
  size: number;
  sha256: string;
  mtimeMs: number;
}

function readCheckedSetupFile(realSourceRoot: string, relative: string): CapturedSetupFile {
  if (!isProjectCheckRelativeFile(relative)) {
    throw new Error(`Unsafe project-check relative path: ${relative}`);
  }
  const candidate = path.resolve(realSourceRoot, ...relative.split('/'));
  const lstat = fs.lstatSync(candidate);
  if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.nlink !== 1) {
    throw new Error(`Project-check setup file must be a regular non-aliased file: ${relative}`);
  }
  if (lstat.size > MAX_SETUP_FILE_BYTES) {
    throw new Error(`Project-check setup file exceeds limit (${MAX_SETUP_FILE_BYTES} bytes): ${relative}`);
  }
  const realFile = fs.realpathSync.native(candidate);
  if (!isSameOrDescendant(realFile, realSourceRoot) || realFile.toLowerCase() !== candidate.toLowerCase()) {
    throw new Error(`Project-check setup file resolves outside source root: ${relative}`);
  }
  const bytes = fs.readFileSync(realFile);
  const after = fs.lstatSync(realFile);
  if (!after.isFile() || after.size !== lstat.size || after.mtimeMs !== lstat.mtimeMs) {
    throw new Error(`Project-check setup file changed while reading: ${relative}`);
  }
  return {
    relative,
    absPath: realFile,
    bytes,
    size: bytes.length,
    sha256: sha256Hex(bytes),
    mtimeMs: after.mtimeMs,
  };
}

export function resolveCliPythonExecutable(explicit?: string): string | undefined {
  const candidates = explicit?.trim()
    ? [explicit.trim()]
    : process.env.X4_FORGE_PYTHON?.trim()
      ? [process.env.X4_FORGE_PYTHON.trim()]
      : ['python', 'python3'];
  for (const candidate of candidates) {
    try {
      const probe = spawnSync(candidate, ['--version'], {
        shell: false,
        windowsHide: true,
        timeout: 5000,
        stdio: 'ignore',
      });
      if (!probe.error && probe.status === 0) {
        return candidate;
      }
    } catch {
      /* try next candidate */
    }
  }
  return undefined;
}

function buildIsolatedGateEnv(artifactRoot: string, checkTempRoot: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'PATH', 'Path', 'PATHEXT', 'COMSPEC', 'ComSpec', 'VIRTUAL_ENV', 'PYTHONPATH', 'PYTHONHOME', 'LANG', 'LC_ALL']) {
    const val = process.env[key];
    if (typeof val === 'string' && val.length > 0) env[key] = val;
  }
  env.FORGE_ARTIFACT_ROOT = artifactRoot;
  env.PYTHONDONTWRITEBYTECODE = '1';
  env.PYTHONUTF8 = '1';
  env.PYTHONIOENCODING = 'utf-8';
  env.TEMP = checkTempRoot;
  env.TMP = checkTempRoot;
  env.TMPDIR = checkTempRoot;
  return env;
}

function materializeFile(baseRoot: string, relative: string, bytes: Buffer): void {
  const target = path.join(baseRoot, ...relative.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes);
}

function verifyArtifactRootUnmodified(artifactRoot: string, expectedByPath: Map<string, CliArtifactEntry>): string | undefined {
  const observedPaths = new Set<string>();
  const walk = (dir: string): string | undefined => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) return `Symlink appeared in isolated artifact root: ${entry.name}`;
      if (entry.isDirectory()) {
        const nested = walk(abs);
        if (nested) return nested;
      } else if (entry.isFile()) {
        const rel = path.relative(artifactRoot, abs).split(path.sep).join('/');
        observedPaths.add(rel);
        const expected = expectedByPath.get(rel);
        if (!expected) return `Unexpected file written into isolated artifact root: ${rel}`;
        const bytes = fs.readFileSync(abs);
        if (bytes.length !== expected.size || sha256Hex(bytes) !== expected.sha256) {
          return `Isolated artifact file mutated during gate run: ${rel}`;
        }
      }
    }
    return undefined;
  };
  const err = walk(artifactRoot);
  if (err) return err;
  for (const expectedPath of expectedByPath.keys()) {
    if (!observedPaths.has(expectedPath)) return `Isolated artifact file removed during gate run: ${expectedPath}`;
  }
  return undefined;
}

function appendRetainedTail(current: Buffer, chunk: Buffer, limit: number): Buffer {
  const combined = current.length === 0 ? chunk : Buffer.concat([current, chunk]);
  return combined.length <= limit ? combined : combined.subarray(combined.length - limit);
}

interface WorkerExecOutcome {
  status: CliProjectGateStatus;
  exitCode: number | null;
  durationMs: number;
  outputBytes: number;
  outputTailSha256: string;
  message?: string;
}

async function runSingleIsolatedPythonCheck(options: {
  pythonExe: string;
  scriptAbs: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutSeconds: number;
  privatePaths: readonly string[];
}): Promise<WorkerExecOutcome> {
  const startedAt = performance.now();
  return new Promise<WorkerExecOutcome>(resolve => {
    let settled = false;
    let timedOut = false;
    let outputLimitExceeded = false;
    let outputBytes = 0;
    let tail = Buffer.alloc(0);

    const child = spawn(options.pythonExe, ['-B', options.scriptAbs, ...options.args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const killChild = () => {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      } catch { /* ignore termination races */ }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, options.timeoutSeconds * 1000);

    const onChunk = (chunk: Buffer) => {
      if (outputLimitExceeded) return;
      const nextBytes = outputBytes + chunk.length;
      if (nextBytes > MAX_OUTPUT_BYTES) {
        const remaining = MAX_OUTPUT_BYTES - outputBytes;
        if (remaining > 0) tail = appendRetainedTail(tail, chunk.subarray(0, remaining), RETAINED_TAIL_BYTES);
        outputBytes = MAX_OUTPUT_BYTES + 1;
        outputLimitExceeded = true;
        killChild();
        return;
      }
      outputBytes = nextBytes;
      tail = appendRetainedTail(tail, chunk, RETAINED_TAIL_BYTES);
    };

    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);

    const finish = (status: CliProjectGateStatus, exitCode: number | null, extraMessage?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
      const excerpt = extraMessage ?? sanitizeGateExcerpt(tail, options.privatePaths);
      resolve({
        status,
        exitCode,
        durationMs,
        outputBytes,
        outputTailSha256: sha256Hex(tail),
        ...(excerpt ? { message: excerpt } : {}),
      });
    };

    child.once('error', error => {
      finish('error', null, error.message);
    });

    child.once('close', code => {
      if (outputLimitExceeded) {
        finish('output-limit', null);
      } else if (timedOut) {
        finish('timed-out', null);
      } else if (code === 0) {
        finish('passed', 0);
      } else {
        finish('failed', typeof code === 'number' ? code : 1);
      }
    });
  });
}

function makeGateReceiptId(subjectKey: string): string {
  return `ar_${sha256Hex(subjectKey)}`;
}

export async function runIsolatedCliProjectGates(options: {
  sourceRoot: string;
  sourceHash: string;
  project: ExtensionProject;
  proposal: ProjectCheckInspection | undefined;
  maxParallelOverride?: number;
  pythonExecutable?: string;
}): Promise<CliProjectGatesRunResult> {
  const manifest = computeCliArtifactManifest(options.project);
  const { artifactHash } = manifest;

  if (!options.proposal) {
    const summary: CliProjectGatesSummary = {
      status: 'none',
      ok: true,
      isolatedTempDirUsed: false,
      artifactHash,
      sourceHash: options.sourceHash,
      manifestHash: null,
      suiteId: null,
      suiteHash: null,
      maxParallel: 0,
      plannedCount: 0,
      passedCount: 0,
      failedCount: 0,
      checks: [],
    };
    return { ok: true, artifactHash, suiteId: null, suiteHash: null, summary };
  }

  if (options.proposal.status === 'invalid') {
    const summary: CliProjectGatesSummary = {
      status: 'invalid',
      ok: false,
      isolatedTempDirUsed: false,
      artifactHash,
      sourceHash: options.sourceHash,
      manifestHash: null,
      suiteId: null,
      suiteHash: null,
      maxParallel: 0,
      plannedCount: 0,
      passedCount: 0,
      failedCount: 1,
      error: options.proposal.error,
      checks: [],
    };
    return { ok: false, artifactHash, suiteId: null, suiteHash: null, summary };
  }

  const proposal = options.proposal;
  const realSourceRoot = fs.realpathSync.native(path.resolve(options.sourceRoot));
  if (!fs.lstatSync(realSourceRoot).isDirectory()) {
    throw new Error('Project gate validation source must be an existing directory.');
  }

  const setupPaths = [...new Set([
    PROJECT_CHECKS_PATH,
    ...proposal.checks.flatMap(check => [check.script, ...check.dependencies]),
  ])].sort();
  const capturedSetup = new Map<string, CapturedSetupFile>();
  for (const rel of setupPaths) {
    capturedSetup.set(rel, readCheckedSetupFile(realSourceRoot, rel));
  }

  const preflightFailures: CliProjectGateCheckResult[] = [];
  for (const check of proposal.checks) {
    const missingCover = check.covers.find(rel => !manifest.byPath.has(rel));
    if (missingCover) {
      const checkHash = digestCanonical({ modSourceHash: options.sourceHash, artifactHash, checkId: check.id, code: 'PROJECT_CHECK_MISSING_COVERED_FILE', missingCover });
      preflightFailures.push({
        id: check.id,
        script: check.script,
        status: 'error',
        ok: false,
        code: 'PROJECT_CHECK_MISSING_COVERED_FILE',
        exitCode: null,
        durationMs: 0,
        outputBytes: 0,
        outputTailSha256: sha256Hex(''),
        receiptId: makeGateReceiptId(`cli-check:${options.sourceHash}:${check.id}`),
        receiptHash: checkHash,
        coveredFiles: [],
        ...(check.coversChecks ? { coveredChecks: check.coversChecks } : {}),
        ...(check.coversFacts ? { coveredFacts: check.coversFacts } : {}),
        message: `Declared covered file is absent from validation project: ${missingCover}`,
      });
    }
  }
  if (preflightFailures.length > 0) {
    const suiteHash = digestCanonical({ version: 1, sourceHash: options.sourceHash, artifactHash, checks: preflightFailures });
    const suiteId = makeGateReceiptId(`cli-suite:${suiteHash}`);
    const summary: CliProjectGatesSummary = {
      status: 'failed',
      ok: false,
      isolatedTempDirUsed: false,
      artifactHash,
      sourceHash: options.sourceHash,
      manifestHash: proposal.manifestHash,
      suiteId,
      suiteHash,
      maxParallel: 0,
      plannedCount: proposal.checks.length,
      passedCount: 0,
      failedCount: preflightFailures.length,
      error: preflightFailures[0].message,
      checks: preflightFailures,
    };
    return { ok: false, artifactHash, suiteId, suiteHash, summary };
  }

  const pythonExe = resolveCliPythonExecutable(options.pythonExecutable);
  if (!pythonExe) {
    const err = 'Python executable is unavailable for --run-gates (pass --python <exe> or set X4_FORGE_PYTHON).';
    const checkHash = digestCanonical({ version: 1, sourceHash: options.sourceHash, artifactHash, code: 'PROJECT_CHECK_PYTHON_UNAVAILABLE' });
    const summary: CliProjectGatesSummary = {
      status: 'failed',
      ok: false,
      isolatedTempDirUsed: false,
      artifactHash,
      sourceHash: options.sourceHash,
      manifestHash: proposal.manifestHash,
      suiteId: makeGateReceiptId(`cli-suite:${checkHash}`),
      suiteHash: checkHash,
      maxParallel: 0,
      plannedCount: proposal.checks.length,
      passedCount: 0,
      failedCount: proposal.checks.length,
      error: err,
      checks: [],
    };
    return { ok: false, artifactHash, suiteId: summary.suiteId, suiteHash: checkHash, summary };
  }

  const tempParent = fs.realpathSync.native(os.tmpdir());
  const stageRoot = fs.mkdtempSync(path.join(tempParent, 'x4forge-validate-gates-'));
  if (pathsOverlap(stageRoot, realSourceRoot)) {
    fs.rmSync(stageRoot, { recursive: true, force: true });
    throw new Error('Isolated gate staging directory overlaps the validated source directory.');
  }

  const checkResults = new Array<CliProjectGateCheckResult>(proposal.checks.length);
  let integrityError: string | undefined;
  const maxParallel = Math.min(
    proposal.checks.length,
    Math.max(1, Math.min(PROJECT_CHECK_MAX_PARALLEL, options.maxParallelOverride ?? proposal.maxParallelChecks ?? 4)),
  );

  try {
    const artifactRoot = path.join(stageRoot, 'artifact');
    fs.mkdirSync(artifactRoot, { recursive: true });
    for (const entry of manifest.byPath.values()) {
      materializeFile(artifactRoot, entry.path, entry.bytes);
    }

    let nextIndex = 0;
    const worker = async () => {
      while (nextIndex < proposal.checks.length) {
        const index = nextIndex++;
        const check = proposal.checks[index];
        const checkRoot = path.join(stageRoot, 'checks', String(index).padStart(2, '0'));
        const checkProjectRoot = path.join(checkRoot, 'project');
        const checkTempRoot = path.join(checkRoot, 'tmp');
        fs.mkdirSync(checkProjectRoot, { recursive: true });
        fs.mkdirSync(checkTempRoot, { recursive: true });

        const filesForCheck = [PROJECT_CHECKS_PATH, check.script, ...check.dependencies];
        for (const rel of filesForCheck) {
          const setupFile = capturedSetup.get(rel);
          if (setupFile) materializeFile(checkProjectRoot, rel, setupFile.bytes);
        }

        const coveredFiles = check.covers.map(rel => {
          const entry = manifest.byPath.get(rel)!;
          return { path: entry.path, size: entry.size, sha256: entry.sha256 };
        });

        const execOutcome = await runSingleIsolatedPythonCheck({
          pythonExe,
          scriptAbs: path.join(checkProjectRoot, ...check.script.split('/')),
          args: check.args,
          cwd: checkProjectRoot,
          env: buildIsolatedGateEnv(artifactRoot, checkTempRoot),
          timeoutSeconds: check.timeoutSeconds,
          privatePaths: [stageRoot, realSourceRoot, checkProjectRoot, artifactRoot],
        });

        const code = execOutcome.status === 'passed'
          ? 'PROJECT_CHECK_PASSED'
          : execOutcome.status === 'timed-out'
            ? 'PROJECT_CHECK_TIMED_OUT'
            : execOutcome.status === 'output-limit'
              ? 'PROJECT_CHECK_OUTPUT_LIMIT'
              : execOutcome.status === 'failed'
                ? 'PROJECT_CHECK_EXIT_NONZERO'
                : 'PROJECT_CHECK_INFRASTRUCTURE_FAILED';

        const checkReceiptId = makeGateReceiptId(`cli-check:${options.sourceHash}:${artifactHash}:${proposal.manifestHash}:${check.id}`);
        const checkReceiptHash = digestCanonical({
          version: 1,
          sourceHash: options.sourceHash,
          artifactHash,
          manifestHash: proposal.manifestHash,
          checkId: check.id,
          script: check.script,
          status: execOutcome.status,
          code,
          exitCode: execOutcome.exitCode,
          outputBytes: execOutcome.outputBytes,
          outputTailSha256: execOutcome.outputTailSha256,
          coveredFiles,
          ...(check.coversChecks ? { coveredChecks: check.coversChecks } : {}),
          ...(check.coversFacts ? { coveredFacts: check.coversFacts } : {}),
        });

        checkResults[index] = {
          id: check.id,
          script: check.script,
          status: execOutcome.status,
          ok: execOutcome.status === 'passed',
          code,
          exitCode: execOutcome.exitCode,
          durationMs: execOutcome.durationMs,
          outputBytes: execOutcome.outputBytes,
          outputTailSha256: execOutcome.outputTailSha256,
          receiptId: checkReceiptId,
          receiptHash: checkReceiptHash,
          coveredFiles,
          ...(check.coversChecks ? { coveredChecks: check.coversChecks } : {}),
          ...(check.coversFacts ? { coveredFacts: check.coversFacts } : {}),
          ...(execOutcome.message ? { message: execOutcome.message } : {}),
        };
      }
    };

    await Promise.all(Array.from({ length: maxParallel }, worker));

    integrityError = verifyArtifactRootUnmodified(artifactRoot, manifest.byPath);
    if (!integrityError) {
      for (const captured of capturedSetup.values()) {
        const after = fs.lstatSync(captured.absPath);
        const currentBytes = fs.readFileSync(captured.absPath);
        if (!after.isFile() || after.size !== captured.size || after.mtimeMs !== captured.mtimeMs
          || sha256Hex(currentBytes) !== captured.sha256) {
          integrityError = `Source setup file changed during isolated gate run: ${captured.relative}`;
          break;
        }
      }
    }
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }

  const passedCount = checkResults.filter(c => c.ok).length;
  const failedCount = checkResults.length - passedCount;
  const ok = !integrityError && failedCount === 0;
  const suiteBasis = {
    version: 1,
    sourceHash: options.sourceHash,
    artifactHash,
    manifestHash: proposal.manifestHash,
    ok,
    integrityCode: integrityError
      ? (integrityError.startsWith('Source setup file changed') ? 'PROJECT_CHECK_SOURCE_CHANGED' : 'PROJECT_CHECK_ARTIFACT_MUTATED')
      : null,
    checks: checkResults.map(c => [c.id, c.receiptId, c.receiptHash, c.ok, c.code]),
  };
  const suiteHash = digestCanonical(suiteBasis);
  const suiteId = makeGateReceiptId(`cli-suite:${suiteHash}`);

  const summary: CliProjectGatesSummary = {
    status: ok ? 'passed' : 'failed',
    ok,
    isolatedTempDirUsed: true,
    artifactHash,
    sourceHash: options.sourceHash,
    manifestHash: proposal.manifestHash,
    suiteId,
    suiteHash,
    maxParallel,
    plannedCount: proposal.checks.length,
    passedCount: integrityError ? 0 : passedCount,
    failedCount: integrityError ? Math.max(1, failedCount) : failedCount,
    ...(integrityError ? {
      error: `${integrityError.startsWith('Source setup file changed') ? 'PROJECT_CHECK_SOURCE_CHANGED' : 'PROJECT_CHECK_ARTIFACT_MUTATED'}: ${integrityError}`,
    } : {}),
    checks: checkResults,
  };

  const verification: ProjectCheckVerification | undefined = ok
    ? {
        suite: { id: suiteId, hash: suiteHash },
        artifactHash,
        checks: checkResults.map(check => ({
          id: check.id,
          receiptId: check.receiptId,
          receiptHash: check.receiptHash,
          durationMs: check.durationMs,
          outputBytes: check.outputBytes,
          outputTailSha256: check.outputTailSha256,
          coveredFiles: check.coveredFiles,
          ...(check.coveredChecks ? { coveredChecks: check.coveredChecks } : {}),
          ...(check.coveredFacts ? { coveredFacts: check.coveredFacts } : {}),
          ...(check.message ? { message: check.message } : {}),
        })),
      }
    : undefined;

  return { ok, artifactHash, suiteId, suiteHash, summary, ...(verification ? { verification } : {}) };
}

export function assertReceiptOutOutsideSource(receiptOutPath: string, sourceRoot: string): string {
  const trimmed = String(receiptOutPath || '').trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error('--receipt-out must be a non-empty file path outside the validated source directory.');
  }
  const absOut = path.resolve(trimmed);
  const absSource = path.resolve(sourceRoot);
  const realSource = fs.existsSync(absSource) ? fs.realpathSync.native(absSource) : absSource;
  if (isSameOrDescendant(absOut, absSource) || isSameOrDescendant(absOut, realSource)
    || isSameOrDescendant(absSource, absOut) || isSameOrDescendant(realSource, absOut)) {
    throw new Error('--receipt-out must be outside the validated source directory so the tree stays untouched.');
  }
  let probeDir = path.dirname(absOut);
  while (probeDir && !fs.existsSync(probeDir)) {
    const parent = path.dirname(probeDir);
    if (parent === probeDir) break;
    probeDir = parent;
  }
  if (probeDir && fs.existsSync(probeDir)) {
    const realParent = fs.realpathSync.native(probeDir);
    const suffix = path.relative(probeDir, absOut);
    const resolvedCandidate = suffix ? path.resolve(realParent, suffix) : realParent;
    if (isSameOrDescendant(resolvedCandidate, absSource) || isSameOrDescendant(resolvedCandidate, realSource)) {
      throw new Error('--receipt-out must not resolve inside the validated source directory.');
    }
  }
  if (fs.lstatSync(absOut, { throwIfNoEntry: false })) {
    const stat = fs.lstatSync(absOut);
    if (stat.isSymbolicLink() || stat.isDirectory()) {
      throw new Error('--receipt-out must target a regular file path outside the validated source directory.');
    }
  }
  return absOut;
}

export function writeCliReceiptFile(receiptOutPath: string, sourceRoot: string, payload: unknown): string {
  const absOut = assertReceiptOutOutsideSource(receiptOutPath, sourceRoot);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  const tmpFile = `${absOut}.${process.pid}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpFile, absOut);
  return absOut;
}
