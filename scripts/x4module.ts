#!/usr/bin/env tsx
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Module scaffold & registry preflight CLI (`#165`).
 *
 * Modes:
 *   npm run module:scaffold -- "<mod-dir>" --preflight [--module <relPath> ...] [--json]
 *   npm run module:scaffold -- "<mod-dir>" --add <relPath> [--addon <name>] [--dry-run] [--run-gates] [--gates-parallel <1-8>] [--python <exe>] [--json]
 *   npm run module:scaffold -- "<mod-dir>" --register <relPath> [--addon <name>] [--dry-run] [--run-gates] [--gates-parallel <1-8>] [--python <exe>] [--json]
 *
 * Read-only `--preflight` inspects registries and declared hooks without writing to disk.
 * Mutating `--add` / `--register` halts in preflight if any declared hook is missing before
 * any project gate executes, runs file edits + Python hooks inside an isolated temp staging
 * folder, verifies post-hook registry consistency and optional isolated project gates, and
 * only commits changes back to `<mod-dir>` once everything passes.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  isSameOrDescendant,
} from '../src/lib/pathRoles';
import {
  MODULE_REGISTRIES_PATH,
  MODULE_SCAFFOLD_SCHEMA,
  matchesModuleGlob,
  normalizeScaffoldPath,
  parseModuleRegistriesManifest,
  planModuleScaffoldMutations,
  preflightModuleRegistries,
  type ModulePreflightResult,
  type PlannedFileWrite,
} from '../src/lib/moduleScaffold';
import { readContentManifestIdentity } from '../src/lib/validationEvidence';
import { inspectProjectCheckProposal, PROJECT_CHECKS_PATH } from '../src/server/projectCheckProposal';
import { loadProjectFromDisk } from '../src/server/projectValidation';
import {
  computeCliArtifactManifest,
  resolveCliPythonExecutable,
  runIsolatedCliProjectGates,
  type CliProjectGatesSummary,
} from './x4validate-gates';

const SKIP_DIRS = new Set([
  '.git', '.hg', '.svn', '.claude', '.kilo', '.forge', '.snapshots',
  '.worktrees', '.venv', '.pytest_cache', 'node_modules', '__pycache__',
]);
const MAX_TEXT_READ_BYTES = 4 * 1024 * 1024;
const MAX_COPY_BYTES = 64 * 1024 * 1024;

interface ParsedArgs {
  modDir: string;
  mode: 'preflight' | 'add' | 'register';
  modulePath?: string;
  preflightModules: string[];
  addonName?: string;
  dryRun: boolean;
  runGates: boolean;
  gatesParallel?: number;
  pythonExecutable?: string;
  json: boolean;
}

interface HookExecutionRecord {
  ruleId: string;
  registryId: string;
  registryFile: string;
  script: string;
  args: string[];
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  outputExcerpt?: string;
  error?: string;
}

function usage(): string {
  return [
    'Usage:',
    '  x4module.ts <mod-dir> --preflight [--module <relPath> ...] [--json]',
    '  x4module.ts <mod-dir> (--add <relPath> | --register <relPath>) [--addon <name>] [--dry-run] [--run-gates] [--gates-parallel <1-8>] [--python <exe>] [--json]',
  ].join('\n');
}

function parseCliArgs(argv: readonly string[]): ParsedArgs {
  let modDir: string | undefined;
  let mode: ParsedArgs['mode'] | undefined;
  let modulePath: string | undefined;
  const preflightModules: string[] = [];
  let addonName: string | undefined;
  let dryRun = false;
  let runGates = false;
  let gatesParallel: number | undefined;
  let pythonExecutable: string | undefined;
  let json = false;

  const setMode = (nextMode: ParsedArgs['mode']) => {
    if (mode && mode !== nextMode) {
      throw new Error(`Conflicting flags: --${mode} cannot be combined with --${nextMode}.`);
    }
    mode = nextMode;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      console.log(usage());
      process.exit(0);
    } else if (arg === '--preflight') {
      setMode('preflight');
    } else if (arg === '--add') {
      setMode('add');
      const val = argv[++i];
      if (!val || val.startsWith('-')) throw new Error('--add requires a relative module path.');
      if (modulePath !== undefined) throw new Error('Specify only one --add or --register path.');
      modulePath = val;
    } else if (arg === '--register') {
      setMode('register');
      const val = argv[++i];
      if (!val || val.startsWith('-')) throw new Error('--register requires a relative module path.');
      if (modulePath !== undefined) throw new Error('Specify only one --add or --register path.');
      modulePath = val;
    } else if (arg === '--module') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) throw new Error('--module requires a relative module path.');
      preflightModules.push(val);
    } else if (arg === '--addon') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) throw new Error('--addon requires a non-empty addon name.');
      addonName = val;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--run-gates') {
      runGates = true;
    } else if (arg === '--gates-parallel') {
      const val = argv[++i];
      const parsed = Number(val);
      if (!val || !Number.isInteger(parsed) || parsed < 1 || parsed > 8) {
        throw new Error('--gates-parallel must be an integer between 1 and 8.');
      }
      gatesParallel = parsed;
    } else if (arg === '--python') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) throw new Error('--python requires an executable path or command.');
      pythonExecutable = val;
    } else if (arg === '--json') {
      json = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!modDir) {
      modDir = arg;
    } else {
      throw new Error(`Unexpected extra argument: ${arg}`);
    }
  }

  if (!modDir) throw new Error('Missing <mod-dir> argument.');
  if (!mode) throw new Error('Specify one of --preflight, --add <path>, or --register <path>.');
  if (mode === 'preflight' && (dryRun || runGates || addonName !== undefined)) {
    throw new Error('--preflight is strictly read-only and cannot be combined with --dry-run, --run-gates, or --addon.');
  }
  if (mode !== 'preflight' && preflightModules.length > 0) {
    throw new Error('--module is only valid with --preflight.');
  }

  return {
    modDir,
    mode,
    ...(modulePath !== undefined ? { modulePath } : {}),
    preflightModules,
    ...(addonName !== undefined ? { addonName } : {}),
    dryRun,
    runGates,
    ...(gatesParallel !== undefined ? { gatesParallel } : {}),
    ...(pythonExecutable !== undefined ? { pythonExecutable } : {}),
    json,
  };
}

function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function readTreeUtf8Files(realRoot: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Refusing symbolic link inside mod directory: ${path.relative(realRoot, abs)}`);
      }
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile()) {
        const stat = fs.statSync(abs);
        if (stat.size > MAX_TEXT_READ_BYTES) continue;
        const rel = path.relative(realRoot, abs).split(path.sep).join('/');
        const buf = fs.readFileSync(abs);
        if (buf.includes(0)) continue;
        files.set(rel, buf.toString('utf8'));
      }
    }
  };
  walk(realRoot);
  return files;
}

function stageSourceDirectory(realSourceRoot: string, stageRoot: string): Map<string, string> {
  const initialHashes = new Map<string, string>();
  const walk = (srcDir: string, dstDir: string) => {
    fs.mkdirSync(dstDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const srcAbs = path.join(srcDir, entry.name);
      const dstAbs = path.join(dstDir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Refusing symbolic link inside mod directory: ${path.relative(realSourceRoot, srcAbs)}`);
      }
      if (entry.isDirectory()) {
        walk(srcAbs, dstAbs);
      } else if (entry.isFile()) {
        const stat = fs.lstatSync(srcAbs);
        if (stat.size > MAX_COPY_BYTES) {
          throw new Error(`File exceeds staging limit (${MAX_COPY_BYTES} bytes): ${path.relative(realSourceRoot, srcAbs)}`);
        }
        const bytes = fs.readFileSync(srcAbs);
        fs.writeFileSync(dstAbs, bytes);
        const rel = path.relative(realSourceRoot, srcAbs).split(path.sep).join('/');
        initialHashes.set(rel, sha256Hex(bytes));
      }
    }
  };
  walk(realSourceRoot, stageRoot);
  return initialHashes;
}

function resolveContainedRegularPath(realRoot: string, relPath: string): string {
  const norm = normalizeScaffoldPath(relPath);
  if (!norm || norm.split('/').some(seg => !seg || seg === '.' || seg === '..')) {
    throw new Error(`Unsafe relative path: ${relPath}`);
  }
  const candidate = path.resolve(realRoot, ...norm.split('/'));
  if (!isSameOrDescendant(candidate, realRoot) || candidate === realRoot) {
    throw new Error(`Path escapes root directory: ${relPath}`);
  }
  let probe = candidate;
  while (true) {
    const stat = fs.lstatSync(probe, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link along path: ${relPath}`);
    }
    if (probe === realRoot) break;
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return candidate;
}

function collectStagedBytes(stageRoot: string): Map<string, Buffer> {
  const realStage = fs.realpathSync.native(stageRoot);
  const out = new Map<string, Buffer>();
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Registry hook created a symbolic link inside staging: ${path.relative(realStage, abs)}`);
      }
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile()) {
        const rel = path.relative(realStage, abs).split(path.sep).join('/');
        out.set(rel, fs.readFileSync(abs));
      }
    }
  };
  walk(realStage);
  return out;
}

function buildHookEnv(tempDir: string, modulePath: string, modId: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'PATH', 'Path', 'PATHEXT', 'COMSPEC', 'ComSpec', 'VIRTUAL_ENV', 'PYTHONPATH', 'PYTHONHOME', 'LANG', 'LC_ALL']) {
    const val = process.env[key];
    if (typeof val === 'string' && val.length > 0) env[key] = val;
  }
  env.PYTHONDONTWRITEBYTECODE = '1';
  env.PYTHONUTF8 = '1';
  env.PYTHONIOENCODING = 'utf-8';
  env.TEMP = tempDir;
  env.TMP = tempDir;
  env.TMPDIR = tempDir;
  env.FORGE_MODULE_PATH = modulePath;
  env.FORGE_MOD_ID = modId;
  return env;
}

function resolveModId(files: ReadonlyMap<string, string>, realModRoot: string): string {
  for (const [p, content] of files.entries()) {
    if (p.toLowerCase() === 'content.xml') {
      const identity = readContentManifestIdentity(content);
      if (identity?.modId) return identity.modId;
    }
  }
  const base = path.basename(realModRoot).replace(/[^A-Za-z0-9._-]+/g, '_');
  return base || 'custom_x4_mod';
}

function discoverPreflightModules(realModRoot: string, files: ReadonlyMap<string, string>): string[] {
  const gitCandidates = new Set<string>();
  const gitCheck = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: realModRoot,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 4000,
  });
  if (!gitCheck.error && gitCheck.status === 0 && gitCheck.stdout.trim() === 'true') {
    const status = spawnSync('git', ['status', '--porcelain', '-z'], {
      cwd: realModRoot,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 4000,
    });
    if (!status.error && status.status === 0 && status.stdout) {
      const entries = status.stdout.split('\0').filter(Boolean);
      for (const entry of entries) {
        if (entry.length < 4) continue;
        const code = entry.slice(0, 2);
        if (code.includes('D')) continue;
        const rawPath = normalizeScaffoldPath(entry.slice(3));
        if (rawPath && /\.(?:lua|xml)$/i.test(rawPath)
          && rawPath.toLowerCase() !== 'content.xml'
          && rawPath.toLowerCase() !== 'ui.xml') {
          gitCandidates.add(rawPath);
        }
      }
    }
  }

  const manifestRaw = files.get(MODULE_REGISTRIES_PATH)
    ?? [...files.entries()].find(([k]) => k.toLowerCase() === MODULE_REGISTRIES_PATH)?.[1];
  const parsedManifest = manifestRaw ? parseModuleRegistriesManifest(manifestRaw) : undefined;

  const matchesAnyModulePattern = (rel: string) => {
    if (parsedManifest?.ok) {
      return parsedManifest.manifest.rules.some(rule =>
        matchesModuleGlob(rel, rule.glob) && !rule.exclude.some(ex => matchesModuleGlob(rel, ex)),
      );
    }
    return /^(?:ui|lua|subst_lua)\/.+\.lua$/i.test(rel)
      || /^md\/[^/]+\.xml$/i.test(rel)
      || /^aiscripts\/[^/]+\.xml$/i.test(rel);
  };

  if (gitCandidates.size > 0) {
    const filtered = [...gitCandidates].filter(p => matchesAnyModulePattern(p)).sort();
    if (filtered.length > 0) return filtered;
  }

  return [...files.keys()].filter(p => matchesAnyModulePattern(p)).sort();
}

function summarizeOutputExcerpt(stdout: string, stderr: string): string | undefined {
  const combined = [stderr.trim(), stdout.trim()].filter(Boolean).join(' | ').replace(/\s+/g, ' ').trim();
  if (!combined) return undefined;
  return combined.length <= 512 ? combined : `...${combined.slice(-509)}`;
}

function printPreflightHuman(modRoot: string, result: ModulePreflightResult): void {
  console.log(`Module Registry Preflight: ${modRoot}`);
  console.log(`Status: ${result.consistent ? 'CONSISTENT' : 'INCONSISTENT'} (manifest: ${result.manifestStatus})`);
  if (result.manifestError) console.log(`Manifest error: ${result.manifestError}`);
  if (result.modulePaths.length === 0) {
    console.log('No matching module files to inspect.');
    return;
  }
  console.log(`Modules checked (${result.modulePaths.length}): ${result.modulePaths.join(', ')}`);
  console.log('');
  console.log('Required registries:');
  for (const req of result.requirements) {
    const hookLabel = req.hookScript ? ` [hook: ${req.hookScript}]` : '';
    console.log(`  - [${req.status}] ${req.modulePath} -> ${req.registryId} (${req.registryFile})${hookLabel}`);
  }
  if (result.missingHooks.length > 0) {
    console.log('');
    console.log('Missing hooks (named before gates):');
    for (const missing of result.missingHooks) {
      console.log(`  - [${missing.reason}] ${missing.modulePath} -> ${missing.registryId} (${missing.registryFile}): ${missing.detail}`);
    }
  }
}

function formatWriteSummary(writes: readonly PlannedFileWrite[]): string[] {
  return writes.map(w => `${w.action}: ${w.path} (${w.reason})`);
}

export async function runModuleScaffoldCli(argv: readonly string[]): Promise<number> {
  let args: ParsedArgs;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    console.error(`Usage error: ${error instanceof Error ? error.message : String(error)}`);
    console.error(usage());
    return 2;
  }

  const absModDir = path.resolve(args.modDir);
  const rootStat = fs.lstatSync(absModDir, { throwIfNoEntry: false });
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    console.error(`Usage error: <mod-dir> must be an existing non-symlink directory: ${args.modDir}`);
    return 2;
  }
  const realModRoot = fs.realpathSync.native(absModDir);

  let initialFiles: Map<string, string>;
  try {
    initialFiles = readTreeUtf8Files(realModRoot);
  } catch (error) {
    console.error(`Failed reading mod directory: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  const modId = resolveModId(initialFiles, realModRoot);

  if (args.mode === 'preflight') {
    const targetModules = args.preflightModules.length > 0
      ? args.preflightModules.map(normalizeScaffoldPath)
      : discoverPreflightModules(realModRoot, initialFiles);
    const result = preflightModuleRegistries({
      modId,
      modulePaths: targetModules,
      files: initialFiles,
    });
    if (args.json) {
      console.log(JSON.stringify({
        schemaVersion: MODULE_SCAFFOLD_SCHEMA,
        mode: 'preflight',
        modId,
        ...result,
      }, null, 2));
    } else {
      printPreflightHuman(realModRoot, result);
    }
    return result.consistent ? 0 : 1;
  }

  const adoptExisting = args.mode === 'register';
  const plan = planModuleScaffoldMutations({
    modId,
    ...(args.addonName ? { addonName: args.addonName } : {}),
    modulePath: args.modulePath!,
    adoptExisting,
    files: initialFiles,
  });

  if (plan.ok === false) {
    const payload = {
      schemaVersion: MODULE_SCAFFOLD_SCHEMA,
      mode: args.mode,
      modId,
      ok: false,
      stage: plan.stage,
      error: plan.error,
      ...(plan.preflightBefore ? { preflightBefore: plan.preflightBefore } : {}),
      missingHooks: plan.missingHooks,
      committedFiles: [] as string[],
    };
    if (args.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.error(`Module scaffold halted at stage "${plan.stage}": ${plan.error}`);
      for (const missing of plan.missingHooks) {
        console.error(`  - [${missing.reason}] ${missing.registryId} (${missing.registryFile}): ${missing.detail}`);
      }
    }
    return 1;
  }

  if (args.dryRun) {
    const payload = {
      schemaVersion: MODULE_SCAFFOLD_SCHEMA,
      mode: args.mode,
      dryRun: true,
      modId,
      addonName: plan.addonName,
      modulePath: plan.modulePath,
      ok: true,
      preflightBefore: plan.preflightBefore,
      plannedWrites: plan.fileWrites.map(w => ({ path: w.path, action: w.action, reason: w.reason })),
      plannedHooks: plan.hooksToRun,
      missingHooks: [],
      committedFiles: [] as string[],
    };
    if (args.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`Module Scaffold Dry Run (${args.mode}): ${plan.modulePath}`);
      console.log('Planned writes:');
      for (const line of formatWriteSummary(plan.fileWrites)) console.log(`  - ${line}`);
      console.log(`Planned hooks (${plan.hooksToRun.length}):`);
      for (const hook of plan.hooksToRun) {
        console.log(`  - ${hook.registryId} -> ${hook.script} ${hook.resolvedArgs.join(' ')}`);
      }
    }
    return 0;
  }

  let pythonExe: string | undefined;
  if (plan.hooksToRun.length > 0) {
    pythonExe = resolveCliPythonExecutable(args.pythonExecutable);
    if (!pythonExe) {
      const msg = 'No runnable Python executable found for declared forge.registries.json hooks (pass --python <exe> or set X4_FORGE_PYTHON).';
      if (args.json) {
        console.log(JSON.stringify({
          schemaVersion: MODULE_SCAFFOLD_SCHEMA,
          mode: args.mode,
          modId,
          ok: false,
          stage: 'python-env',
          error: msg,
          missingHooks: [],
          committedFiles: [],
        }, null, 2));
      } else {
        console.error(msg);
      }
      return 1;
    }
  }

  const stageParent = fs.mkdtempSync(path.join(os.tmpdir(), 'x4forge-module-stage-'));
  const stageRoot = path.join(stageParent, 'mod');
  const stageTemp = path.join(stageParent, 'tmp');
  fs.mkdirSync(stageRoot, { recursive: true });
  fs.mkdirSync(stageTemp, { recursive: true });

  const hookResults: HookExecutionRecord[] = [];
  let preflightAfter: ModulePreflightResult | undefined;
  let gatesSummary: CliProjectGatesSummary | undefined;

  try {
    const initialStageHashes = stageSourceDirectory(realModRoot, stageRoot);
    const realStageRoot = fs.realpathSync.native(stageRoot);

    for (const write of plan.fileWrites) {
      const target = resolveContainedRegularPath(realStageRoot, write.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, write.content, 'utf8');
    }

    const hookEnv = buildHookEnv(stageTemp, plan.modulePath, modId);
    for (const hook of plan.hooksToRun) {
      const started = Date.now();
      let absScript: string;
      try {
        absScript = resolveContainedRegularPath(realStageRoot, hook.script);
        const realScript = fs.realpathSync.native(absScript);
        if (!isSameOrDescendant(realScript, realStageRoot)) {
          throw new Error(`Hook script resolves outside staged mod root: ${hook.script}`);
        }
      } catch (error) {
        hookResults.push({
          ruleId: hook.ruleId,
          registryId: hook.registryId,
          registryFile: hook.registryFile,
          script: hook.script,
          args: hook.resolvedArgs,
          ok: false,
          exitCode: null,
          timedOut: false,
          durationMs: Date.now() - started,
          error: error instanceof Error ? error.message : String(error),
        });
        break;
      }

      const proc = spawnSync(pythonExe!, [absScript, ...hook.resolvedArgs], {
        cwd: realStageRoot,
        env: hookEnv,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: hook.timeoutSeconds * 1000,
      });
      const timedOut = Boolean(proc.error && (proc.error as NodeJS.ErrnoException).code === 'ETIMEDOUT');
      const ok = !proc.error && proc.status === 0;
      const excerpt = summarizeOutputExcerpt(proc.stdout || '', proc.stderr || '');
      hookResults.push({
        ruleId: hook.ruleId,
        registryId: hook.registryId,
        registryFile: hook.registryFile,
        script: hook.script,
        args: hook.resolvedArgs,
        ok,
        exitCode: typeof proc.status === 'number' ? proc.status : null,
        timedOut,
        durationMs: Date.now() - started,
        ...(excerpt ? { outputExcerpt: excerpt } : {}),
        ...(proc.error ? { error: proc.error.message } : {}),
      });
      if (!ok) {
        break;
      }
    }

    if (hookResults.some(h => !h.ok)) {
      const failed = hookResults.find(h => !h.ok)!;
      const payload = {
        schemaVersion: MODULE_SCAFFOLD_SCHEMA,
        mode: args.mode,
        modId,
        modulePath: plan.modulePath,
        ok: false,
        stage: 'hook',
        error: `Registry hook "${failed.registryId}" (${failed.script}) failed (exit ${failed.exitCode ?? 'error'}). No files were modified in the real mod folder.`,
        hookResults,
        missingHooks: [],
        committedFiles: [] as string[],
      };
      if (args.json) console.log(JSON.stringify(payload, null, 2));
      else console.error(payload.error);
      return 1;
    }

    const afterStageFiles = readTreeUtf8Files(realStageRoot);
    preflightAfter = preflightModuleRegistries({
      modId,
      modulePaths: [plan.modulePath],
      files: afterStageFiles,
    });

    if (!preflightAfter.consistent) {
      const payload = {
        schemaVersion: MODULE_SCAFFOLD_SCHEMA,
        mode: args.mode,
        modId,
        modulePath: plan.modulePath,
        ok: false,
        stage: 'post-preflight',
        error: 'Post-hook preflight found unresolved registry entries. No files were modified in the real mod folder.',
        hookResults,
        preflightBefore: plan.preflightBefore,
        preflightAfter,
        missingHooks: preflightAfter.missingHooks,
        committedFiles: [] as string[],
      };
      if (args.json) console.log(JSON.stringify(payload, null, 2));
      else {
        console.error(payload.error);
        printPreflightHuman(realModRoot, preflightAfter);
      }
      return 1;
    }

    if (args.runGates) {
      const diskLoad = loadProjectFromDisk(realStageRoot);
      const artifactManifest = computeCliArtifactManifest(diskLoad.project);
      const checksFile = diskLoad.project.files.filter(f => f.path.toLowerCase() === PROJECT_CHECKS_PATH);
      const proposal = checksFile.length ? inspectProjectCheckProposal(diskLoad.project.files) : undefined;
      const gatesRun = await runIsolatedCliProjectGates({
        sourceRoot: realStageRoot,
        sourceHash: artifactManifest.artifactHash,
        project: diskLoad.project,
        proposal,
        ...(args.gatesParallel !== undefined ? { maxParallelOverride: args.gatesParallel } : {}),
        ...(args.pythonExecutable ? { pythonExecutable: args.pythonExecutable } : {}),
      });
      gatesSummary = gatesRun.summary;
      if (!gatesRun.ok) {
        const payload = {
          schemaVersion: MODULE_SCAFFOLD_SCHEMA,
          mode: args.mode,
          modId,
          modulePath: plan.modulePath,
          ok: false,
          stage: 'gates',
          error: gatesRun.summary.error || 'Isolated project gates failed after registry updates. No files were modified in the real mod folder.',
          hookResults,
          preflightBefore: plan.preflightBefore,
          preflightAfter,
          gates: gatesSummary,
          missingHooks: [],
          committedFiles: [] as string[],
        };
        if (args.json) console.log(JSON.stringify(payload, null, 2));
        else console.error(payload.error);
        return 1;
      }
    }

    // All mutations, hooks, post-preflight, and optional gates passed in staging:
    // commit only created or changed regular files back into the real mod folder.
    const stagedBytes = collectStagedBytes(realStageRoot);
    const committedFiles: Array<{ path: string; action: 'created' | 'updated'; sha256: string }> = [];
    for (const [rel, buf] of [...stagedBytes.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const nextSha = sha256Hex(buf);
      const prevSha = initialStageHashes.get(rel);
      if (prevSha === nextSha) continue;
      const target = resolveContainedRegularPath(realModRoot, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buf);
      committedFiles.push({
        path: rel,
        action: prevSha === undefined ? 'created' : 'updated',
        sha256: nextSha,
      });
    }

    const payload = {
      schemaVersion: MODULE_SCAFFOLD_SCHEMA,
      mode: args.mode,
      dryRun: false,
      modId,
      addonName: plan.addonName,
      modulePath: plan.modulePath,
      ok: true,
      preflightBefore: plan.preflightBefore,
      hookResults,
      preflightAfter,
      ...(gatesSummary ? { gates: gatesSummary } : {}),
      committedFiles,
    };

    if (args.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`Module Scaffold Complete (${args.mode}): ${plan.modulePath}`);
      console.log(`Hooks executed: ${hookResults.length}, Committed files: ${committedFiles.length}`);
      for (const file of committedFiles) {
        console.log(`  - ${file.action}: ${file.path}`);
      }
      if (gatesSummary) {
        console.log(`Project gates: ${gatesSummary.status} (${gatesSummary.passedCount}/${gatesSummary.plannedCount} passed)`);
      }
    }
    return 0;
  } finally {
    fs.rmSync(stageParent, { recursive: true, force: true });
  }
}

const isEntrypoint = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  runModuleScaffoldCli(process.argv.slice(2))
    .then(code => {
      process.exitCode = code;
    })
    .catch(error => {
      console.error(error instanceof Error ? error.stack || error.message : String(error));
      process.exitCode = 1;
    });
}
