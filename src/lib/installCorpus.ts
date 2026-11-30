/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * installCorpus.ts (#154): give a modder with NO unpacked corpus the full validator by reading the game's own
 * catalogs. The reference subset is copied once into a Forge-owned cache keyed by the catalogs' names, sizes and
 * modification times, and the existing corpus consumers read that cache like any unpacked folder. The game install
 * is only read. A configured or environment unpacked corpus always wins; this is the fallback.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dataPath } from './dataDir';
import { planCorpusFromCatalogs, readCatalogEntry, type CatalogSetReport } from './catReader';

const MARKER = '.install-corpus-complete';
const CORPUS_PROOF = path.join('libraries', 'scriptproperties.xml');

export type InstallCorpusResult =
  | { ok: true; root: string; reused: boolean; signature: string; files?: number }
  | { ok: false; reason: string };

function catalogEntries(folder: string): string[] {
  try {
    return fs.readdirSync(folder)
      .filter(name => /\.cat$/i.test(name) && !/_sig\.cat$/i.test(name))
      .sort();
  } catch { return []; }
}

/** Cheap signature over catalog names, sizes and mtimes (no content reads). */
export function installCatalogSignature(gameDir: string): string | null {
  const hash = crypto.createHash('sha256');
  let count = 0;
  const add = (folder: string, label: string) => {
    for (const name of catalogEntries(folder)) {
      try {
        const stat = fs.statSync(path.join(folder, name));
        hash.update(`${label}${name}:${stat.size}:${Math.floor(stat.mtimeMs)}\n`);
        count++;
      } catch { /* a vanished catalog changes the signature on the next call */ }
    }
  };
  add(gameDir, '');
  try {
    for (const entry of fs.readdirSync(path.join(gameDir, 'extensions'), { withFileTypes: true })) {
      if (entry.isDirectory()) add(path.join(gameDir, 'extensions', entry.name), `extensions/${entry.name}/`);
    }
  } catch { /* no extensions folder */ }
  return count > 0 ? hash.digest('hex').slice(0, 24) : null;
}

export interface MaterializeResult { written: number; bytes: number; report: CatalogSetReport; skippedBad: string[] }

/** Copy only the reference-corpus subset into a Forge-owned folder. Refuses any target inside the game folder. */
export function materializeCorpusFromCatalogs(gameDir: string, targetDir: string, options: { verify?: boolean } = {}): MaterializeResult {
  const game = fs.realpathSync(gameDir);
  const inside = (candidate: string) => {
    const rel = path.relative(game, candidate);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  };
  const refusal = 'Refused: the target folder is inside the game install. Choose a Forge-owned folder; the game install is never written.';
  // Check lexically BEFORE creating anything, then again after resolving links.
  if (inside(path.resolve(targetDir))) throw new Error(refusal);
  fs.mkdirSync(targetDir, { recursive: true });
  const target = fs.realpathSync(targetDir);
  if (inside(target)) throw new Error(refusal);
  const plan = planCorpusFromCatalogs(game);
  let written = 0;
  let bytes = 0;
  const skippedBad: string[] = [];
  for (const entry of plan.entries) {
    const out = path.join(target, ...entry.path.split('/'));
    if (path.relative(target, out).startsWith('..')) { skippedBad.push(entry.path); continue; }
    try {
      const data = readCatalogEntry(entry, options);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, data);
      written++;
      bytes += data.length;
    } catch { skippedBad.push(entry.path); }
  }
  return { written, bytes, report: plan.report, skippedBad };
}

export function installCorpusCacheRoot(): string {
  return dataPath('install-corpus');
}

/** Ensure the cache for this install exists and return its root. Synchronous (a first run takes seconds). */
export function ensureInstallCorpus(gameDir: string, cacheParent: string = installCorpusCacheRoot()): InstallCorpusResult {
  if (!gameDir || !fs.existsSync(gameDir)) return { ok: false, reason: 'The X4 install folder is not set or does not exist.' };
  const signature = installCatalogSignature(gameDir);
  if (!signature) return { ok: false, reason: 'No game catalogs (.cat/.dat) were found in the X4 install folder.' };
  const root = path.join(cacheParent, signature);
  if (fs.existsSync(path.join(root, MARKER)) && fs.existsSync(path.join(root, CORPUS_PROOF))) {
    return { ok: true, root, reused: true, signature };
  }
  const staging = path.join(cacheParent, `${signature}.staging-${process.pid}`);
  try {
    fs.mkdirSync(cacheParent, { recursive: true });
    fs.rmSync(staging, { recursive: true, force: true });
    const result = materializeCorpusFromCatalogs(gameDir, staging, { verify: false });
    if (!fs.existsSync(path.join(staging, CORPUS_PROOF))) {
      fs.rmSync(staging, { recursive: true, force: true });
      return { ok: false, reason: 'The game catalogs did not contain libraries/scriptproperties.xml.' };
    }
    fs.writeFileSync(path.join(staging, MARKER), `${result.written} files\n`);
    fs.rmSync(root, { recursive: true, force: true });
    fs.renameSync(staging, root);
    // Keep only the current cache: other signatures belong to an older install state.
    for (const name of fs.readdirSync(cacheParent)) {
      if (name !== signature && /^[0-9a-f]{24}(\.staging-\d+)?$/.test(name)) fs.rmSync(path.join(cacheParent, name), { recursive: true, force: true });
    }
    return { ok: true, root, reused: false, signature, files: result.written };
  } catch (error) {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* best effort */ }
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

// ---------------------------------------------------------------------------
// Background mode (sidecar): never block a request and never build while a deploy runs.
// ---------------------------------------------------------------------------
export interface InstallCorpusStatus {
  state: 'idle' | 'building' | 'waiting-for-deploy' | 'ready' | 'failed';
  done: number;
  total: number;
  reason?: string;
}
export type InstallCorpusResolution = InstallCorpusResult | { ok: false; reason: string; pending: true };

let installCorpusMode: 'sync' | 'background' = 'sync';
let deployDepth = 0;
let buildStatus: InstallCorpusStatus = { state: 'idle', done: 0, total: 0 };
let buildRunning = false;
let lastFailedSignature: string | undefined;

/** The sidecar sets 'background'; the CLI and tests keep the synchronous default. */
export function setInstallCorpusMode(mode: 'sync' | 'background'): void { installCorpusMode = mode; }
export function noteInstallCorpusDeployStart(): void { deployDepth++; }
export function noteInstallCorpusDeployEnd(): void { deployDepth = Math.max(0, deployDepth - 1); }
export function getInstallCorpusStatus(): InstallCorpusStatus { return { ...buildStatus }; }
/** Test helper: forget in-memory build state. */
export function resetInstallCorpusState(): void { buildStatus = { state: 'idle', done: 0, total: 0 }; buildRunning = false; lastFailedSignature = undefined; deployDepth = 0; }

const yieldToLoop = () => new Promise<void>(resolve => setImmediate(resolve));
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function buildInstallCorpusInBackground(gameDir: string, cacheParent: string, signature: string): Promise<void> {
  buildRunning = true;
  const root = path.join(cacheParent, signature);
  const staging = path.join(cacheParent, `${signature}.staging-${process.pid}`);
  try {
    const plan = planCorpusFromCatalogs(gameDir);
    buildStatus = { state: 'building', done: 0, total: plan.entries.length };
    await fs.promises.mkdir(cacheParent, { recursive: true });
    await fs.promises.rm(staging, { recursive: true, force: true });
    await fs.promises.mkdir(staging, { recursive: true });
    let written = 0;
    for (const entry of plan.entries) {
      while (deployDepth > 0) { buildStatus = { ...buildStatus, state: 'waiting-for-deploy' }; await sleep(500); }
      buildStatus = { ...buildStatus, state: 'building' };
      const out = path.join(staging, ...entry.path.split('/'));
      if (path.relative(staging, out).startsWith('..')) continue;
      try {
        const data = readCatalogEntry(entry);
        await fs.promises.mkdir(path.dirname(out), { recursive: true });
        await fs.promises.writeFile(out, data);
        written++;
      } catch { /* an unreadable entry is skipped, as in the synchronous build */ }
      buildStatus = { ...buildStatus, done: buildStatus.done + 1 };
      if (buildStatus.done % 20 === 0) await yieldToLoop();
    }
    if (!fs.existsSync(path.join(staging, CORPUS_PROOF))) throw new Error('The game catalogs did not contain libraries/scriptproperties.xml.');
    await fs.promises.writeFile(path.join(staging, MARKER), `${written} files
`);
    await fs.promises.rm(root, { recursive: true, force: true });
    await fs.promises.rename(staging, root);
    for (const name of await fs.promises.readdir(cacheParent)) {
      if (name !== signature && /^[0-9a-f]{24}(\.staging-\d+)?$/.test(name)) await fs.promises.rm(path.join(cacheParent, name), { recursive: true, force: true });
    }
    buildStatus = { state: 'ready', done: written, total: plan.entries.length };
    lastFailedSignature = undefined;
  } catch (error) {
    try { await fs.promises.rm(staging, { recursive: true, force: true }); } catch { /* best effort */ }
    lastFailedSignature = signature;
    buildStatus = { state: 'failed', done: 0, total: 0, reason: error instanceof Error ? error.message : String(error) };
  } finally {
    buildRunning = false;
  }
}

/**
 * Resolve the install-catalog corpus. 'sync' (CLI, tests) builds inline. 'background' (sidecar) returns an existing
 * cache at once, otherwise starts an asynchronous build (never while a deploy runs) and reports `pending`.
 */
export function resolveInstallCorpus(gameDir: string, cacheParent: string = installCorpusCacheRoot()): InstallCorpusResolution {
  if (installCorpusMode === 'sync') return ensureInstallCorpus(gameDir, cacheParent);
  if (!gameDir || !fs.existsSync(gameDir)) return { ok: false, reason: 'The X4 install folder is not set or does not exist.' };
  const signature = installCatalogSignature(gameDir);
  if (!signature) return { ok: false, reason: 'No game catalogs (.cat/.dat) were found in the X4 install folder.' };
  const root = path.join(cacheParent, signature);
  if (fs.existsSync(path.join(root, MARKER)) && fs.existsSync(path.join(root, CORPUS_PROOF))) {
    return { ok: true, root, reused: true, signature };
  }
  if (lastFailedSignature === signature && buildStatus.state === 'failed') return { ok: false, reason: buildStatus.reason || 'The reference cache build failed.' };
  if (!buildRunning) {
    if (deployDepth > 0) {
      buildStatus = { state: 'waiting-for-deploy', done: 0, total: 0 };
    } else {
      void buildInstallCorpusInBackground(gameDir, cacheParent, signature);
    }
  }
  const text = buildStatus.state === 'waiting-for-deploy'
    ? 'Waiting for the running deploy to finish before reading the game install.'
    : `Reading references from the game install: ${buildStatus.done} of ${buildStatus.total || '?'} files.`;
  return { ok: false, reason: text, pending: true };
}

export function runInstallCorpusSelftest(): { pass: boolean; checks: Array<{ name: string; pass: boolean; detail?: unknown }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: unknown }> = [];
  const ok = (name: string, pass: boolean, detail?: unknown) => checks.push({ name, pass, detail });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-install-corpus-'));
  const md5 = (text: string) => crypto.createHash('md5').update(text).digest('hex');
  const writeCat = (folder: string, name: string, files: Array<[string, string]>) => {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, `${name}.cat`), `${files.map(([p, b]) => `${p} ${Buffer.byteLength(b)} 1600000000 ${b ? md5(b) : '0'.repeat(32)}`).join('\n')}\n`);
    fs.writeFileSync(path.join(folder, `${name}.dat`), files.map(f => f[1]).join(''));
  };
  try {
    const game = path.join(root, 'game');
    writeCat(game, '01', [['libraries/scriptproperties.xml', '<scriptproperties/>'], ['md/a.xml', '<mdscript/>'], ['assets/skip.bin', 'zz']]);
    const cache = path.join(root, 'cache');
    const first = ensureInstallCorpus(game, cache);
    ok('first call builds the cache from the catalogs', first.ok && !first.reused && fs.existsSync(path.join((first as { root: string }).root, 'md', 'a.xml')), first);
    ok('only the corpus subset is copied', first.ok && !fs.existsSync(path.join(first.root, 'assets')));
    const second = ensureInstallCorpus(game, cache);
    ok('second call with unchanged catalogs reuses it', second.ok && second.reused && first.ok && second.root === first.root);
    const before = fs.readFileSync(path.join(game, '01.dat'));
    writeCat(game, '02', [['md/a.xml', '<mdscript name="v2"/>']]);
    const third = ensureInstallCorpus(game, cache);
    ok('a changed catalog set rebuilds and prunes the old cache',
      third.ok && !third.reused && third.root !== (first as { root: string }).root && fs.readFileSync(path.join(third.root, 'md', 'a.xml'), 'utf8').includes('v2')
      && !fs.existsSync((first as { root: string }).root));
    ok('the install itself is never written (its catalogs and no new files)', fs.readFileSync(path.join(game, '01.dat')).equals(before)
      && fs.readdirSync(game).sort().join() === '01.cat,01.dat,02.cat,02.dat');
    const out = path.join(root, 'corpus');
    const mat = materializeCorpusFromCatalogs(game, out, { verify: true });
    ok('materialize copies only the corpus subset, with the later catalog winning',
      fs.readFileSync(path.join(out, 'md', 'a.xml'), 'utf8').includes('v2') && !fs.existsSync(path.join(out, 'assets')) && mat.written >= 2, mat);
    ok('materialize refuses a target inside the game install before creating anything', (() => {
      const insideGame = path.join(game, 'cache');
      try { materializeCorpusFromCatalogs(game, insideGame); return false; }
      catch (e) { return /inside the game install/.test(String(e)) && !fs.existsSync(insideGame); }
    })());
    ok('no catalogs gives a reason, not a crash', (() => { const r = ensureInstallCorpus(path.join(root, 'empty-' + Date.now()), cache); return !r.ok; })());
    fs.mkdirSync(path.join(root, 'nocat'));
    const none = ensureInstallCorpus(path.join(root, 'nocat'), cache);
    ok('an install folder without catalogs says so', !none.ok && /No game catalogs/.test((none as { reason: string }).reason));
    writeCat(path.join(root, 'nolib'), '01', [['md/x.xml', '<mdscript/>']]);
    const nolib = ensureInstallCorpus(path.join(root, 'nolib'), cache);
    ok('catalogs without scriptproperties.xml are refused and leave no half-built cache',
      !nolib.ok && fs.readdirSync(cache).every(name => !name.includes('staging')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  return { pass: checks.every(c => c.pass), checks };
}
