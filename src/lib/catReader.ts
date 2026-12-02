/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * catReader.ts (#154): read X4 .cat/.dat catalogs in place. READ-ONLY on the game install.
 *
 * Format (Egosoft catalog tool documentation; verified on an installed 01.cat): the .cat is a text index with one
 * line per file, `<path> <size> <unix timestamp> <md5>`. The paired .dat concatenates the file bodies in index order,
 * so an entry's offset is the sum of the earlier sizes. Later-numbered base catalogs override earlier ones.
 * Supports lazy indexed single-entry reads without disk extraction (`openLazyCatalogSet`), `.pck` gzip/zlib decoding
 * after raw MD5 verification (`readCatalogText`), and explicit opt-in `gameVersion` (`ext_NN_diff_vNNN`, `ext_vNNN`,
 * `subst_vNNN`) and `includeSubst` (`subst_NN`) layer resolution via `shared/x4CatalogManifest.ts`. Default
 * `planCorpusFromCatalogs` keeps `includeSubst` false so the vanilla reference corpus excludes `subst_` overlays.
 * `*_sig.cat` files are signatures and are ignored.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  orderedExtensionCatalogPairs,
  orderedSubstitutionCatalogPairs,
  parseCatManifest,
  safeCatalogName,
  VERSIONED_EXTENSION_CATALOG_PART,
  VERSIONED_SUBSTITUTION_CATALOG_PART,
} from '../../shared/x4CatalogManifest';
import { decodeEntryBuffer } from './x4CatDat';

export const CAT_MAX_ENTRY_BYTES = 256 * 1024 * 1024;
export const CAT_MAX_INDEX_BYTES = 64 * 1024 * 1024;
const ZERO_MD5 = '0'.repeat(32);

export interface CatEntry {
  /** Virtual path, forward-slash separated. */
  path: string;
  size: number;
  timestamp: number;
  md5: string;
  offset: number;
  catalog: string;
  dat: string;
}

/** Uses the shared strict CAT parser (rejects malformed rows and unsafe paths such as `..` or drive letters). */
export function parseCatalogIndex(text: string, catalog: string, dat: string): CatEntry[] {
  return parseCatManifest(text, { strict: true, sourcePath: catalog }).map(row => ({
    path: row.name, size: row.size, timestamp: row.timestamp ?? 0, md5: (row.md5 ?? ZERO_MD5), offset: row.offset, catalog, dat,
  }));
}

export function readCatalogIndex(catPath: string): { entries: CatEntry[]; datSize: number } {
  const datPath = catPath.replace(/\.cat$/i, '.dat');
  const stat = fs.statSync(catPath);
  if (stat.size > CAT_MAX_INDEX_BYTES) throw new Error(`Catalog index too large: ${path.basename(catPath)}`);
  const datStat = fs.statSync(datPath);
  const entries = parseCatalogIndex(fs.readFileSync(catPath, 'utf8'), catPath, datPath);
  const total = entries.reduce((sum, e) => sum + e.size, 0);
  if (total > datStat.size) throw new Error(`Catalog ${path.basename(catPath)} lists ${total} bytes but its .dat has ${datStat.size}: truncated or mismatched pair.`);
  return { entries, datSize: datStat.size };
}

export function readCatalogEntry(entry: CatEntry, options: { verify?: boolean } = {}): Buffer {
  if (entry.size > CAT_MAX_ENTRY_BYTES) throw new Error(`Entry too large to read: ${entry.path} (${entry.size} bytes)`);
  const out = Buffer.alloc(entry.size);
  if (entry.size > 0) {
    const fd = fs.openSync(entry.dat, 'r');
    try {
      let read = 0;
      while (read < entry.size) {
        const n = fs.readSync(fd, out, read, entry.size - read, entry.offset + read);
        if (n <= 0) throw new Error(`Short read in ${path.basename(entry.dat)} for ${entry.path}`);
        read += n;
      }
    } finally { fs.closeSync(fd); }
  }
  if (options.verify) {
    const actual = entry.size === 0 ? ZERO_MD5 : crypto.createHash('md5').update(out).digest('hex');
    if (actual !== entry.md5) throw new Error(`Hash mismatch for ${entry.path}: catalog says ${entry.md5}, data hashes to ${actual}`);
  }
  return out;
}

/** Read an entry lazily as UTF-8 text; when `verify: true`, checks MD5 on raw `.dat` bytes before `.pck` decompression. */
export function readCatalogText(entry: CatEntry, options: { verify?: boolean; decodeCompressed?: boolean } = {}): string {
  const raw = readCatalogEntry(entry, { verify: options.verify });
  return options.decodeCompressed === false ? raw.toString('utf8') : decodeEntryBuffer(raw).text;
}

export interface CatalogSetOptions {
  /** Prefix applied to virtual paths, e.g. `extensions/ego_dlc_x/`. */
  prefix?: string;
  /** True for an extension folder: `ext_NN.cat` layers ordered by the shared catalog rules. */
  extension?: boolean;
  /** Optional numeric game version (e.g. `900`) enabling versioned `ext_*_vNNN` / `subst_vNNN` layers. */
  gameVersion?: number;
  /** Include opt-in `subst_NN` / `subst_vNNN` replacement layers (off by default to protect vanilla corpus). */
  includeSubst?: boolean;
  /** Internal: defer merging `substEntries` into `entries` so `loadCatalogTree` can apply all `subst_` layers last. */
  deferSubstOverlay?: boolean;
}

export interface CatalogSetReport { catalogs: string[]; skipped: Array<{ catalog: string; reason: string }> }

export interface CatalogFolderLoadResult {
  entries: Map<string, CatEntry>;
  substEntries: Map<string, CatEntry>;
  report: CatalogSetReport;
}

/** Base or extension catalogs of one folder, later layers overriding earlier ones. */
export function loadBaseCatalogs(folder: string, options: CatalogSetOptions = {}): CatalogFolderLoadResult {
  const entries = new Map<string, CatEntry>();
  const substEntries = new Map<string, CatEntry>();
  const report: CatalogSetReport = { catalogs: [], skipped: [] };
  let names: string[] = [];
  try { names = fs.readdirSync(folder); } catch { return { entries, substEntries, report }; }
  const prefix = options.prefix ?? '';

  let numbered: string[];
  if (options.extension) {
    try {
      const candidateNames = options.gameVersion === undefined
        ? names.filter(n => !VERSIONED_EXTENSION_CATALOG_PART.test(n))
        : names;
      const selectedPairs = orderedExtensionCatalogPairs(candidateNames, options.gameVersion);
      numbered = selectedPairs.map(pair => pair.cat);
      const selectedCats = new Set(numbered.map(n => n.toLowerCase()));
      for (const name of names) {
        if (!VERSIONED_EXTENSION_CATALOG_PART.test(name) || !/\.cat$/i.test(name)) continue;
        if (!selectedCats.has(name.toLowerCase())) {
          report.skipped.push({
            catalog: name,
            reason: options.gameVersion === undefined
              ? 'versioned catalog layers require an explicit gameVersion'
              : `versioned catalog layer skipped for gameVersion ${options.gameVersion}`,
          });
        }
      }
    } catch (error) {
      report.skipped.push({ catalog: folder, reason: error instanceof Error ? error.message : String(error) });
      numbered = [];
    }
  } else {
    numbered = names.filter(n => /^\d+\.cat$/i.test(n)).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    for (const name of names) {
      if (VERSIONED_EXTENSION_CATALOG_PART.test(name) && /\.cat$/i.test(name)) {
        report.skipped.push({ catalog: name, reason: 'versioned extension catalog ignored outside extension mode' });
      }
    }
  }

  let substCatalogs: string[] = [];
  if (options.includeSubst) {
    try {
      const candidateSubstNames = options.gameVersion === undefined
        ? names.filter(n => !VERSIONED_SUBSTITUTION_CATALOG_PART.test(n))
        : names;
      substCatalogs = orderedSubstitutionCatalogPairs(candidateSubstNames, options.gameVersion).map(pair => pair.cat);
      const selectedSubst = new Set(substCatalogs.map(n => n.toLowerCase()));
      for (const name of names) {
        if (!VERSIONED_SUBSTITUTION_CATALOG_PART.test(name) || !/\.cat$/i.test(name)) continue;
        if (!selectedSubst.has(name.toLowerCase())) {
          report.skipped.push({
            catalog: name,
            reason: options.gameVersion === undefined
              ? 'versioned subst layers require an explicit gameVersion'
              : `versioned subst layer skipped for gameVersion ${options.gameVersion}`,
          });
        }
      }
    } catch (error) {
      report.skipped.push({ catalog: folder, reason: error instanceof Error ? error.message : String(error) });
      substCatalogs = [];
    }
  } else {
    for (const name of names) {
      if (/_sig\.cat$/i.test(name)) continue;
      if (/^subst_/i.test(name) && /\.cat$/i.test(name)) {
        report.skipped.push({ catalog: name, reason: 'subst catalog layers are not interpreted in v1' });
      }
    }
  }

  for (const name of numbered) {
    const catPath = path.join(folder, name);
    try {
      for (const entry of readCatalogIndex(catPath).entries) {
        entries.set(`${prefix}${entry.path}`.toLowerCase(), { ...entry, path: `${prefix}${entry.path}` });
      }
      report.catalogs.push(name);
    } catch (error) {
      report.skipped.push({ catalog: name, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  for (const name of substCatalogs) {
    const catPath = path.join(folder, name);
    try {
      for (const entry of readCatalogIndex(catPath).entries) {
        // Egosoft substitution catalogs always replace root-relative virtual paths without extensions/<id>/.
        substEntries.set(entry.path.toLowerCase(), { ...entry });
        if (!options.deferSubstOverlay && !prefix) {
          entries.set(entry.path.toLowerCase(), { ...entry });
        }
      }
      report.catalogs.push(name);
    } catch (error) {
      report.skipped.push({ catalog: name, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  return { entries, substEntries, report };
}

/** Load base catalogs plus all `extensions/<id>/` catalogs (with opt-in `gameVersion` & `includeSubst` layers). */
export function loadCatalogTree(
  gameDir: string,
  options: { gameVersion?: number; includeSubst?: boolean } = {},
): { entries: Map<string, CatEntry>; report: CatalogSetReport } {
  const game = fs.realpathSync(gameDir);
  const merged = new Map<string, CatEntry>();
  const deferredSubst = new Map<string, CatEntry>();
  const report: CatalogSetReport = { catalogs: [], skipped: [] };
  const sources: Array<{ folder: string; prefix: string }> = [{ folder: game, prefix: '' }];
  try {
    const extDirs = fs.readdirSync(path.join(game, 'extensions'), { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort((a, b) => a.localeCompare(b));
    for (const name of extDirs) {
      sources.push({ folder: path.join(game, 'extensions', name), prefix: `extensions/${name}/` });
    }
  } catch { /* no extensions folder */ }

  for (const source of sources) {
    const loaded = loadBaseCatalogs(source.folder, {
      prefix: source.prefix,
      extension: source.prefix !== '',
      gameVersion: options.gameVersion,
      includeSubst: options.includeSubst,
      deferSubstOverlay: true,
    });
    for (const [key, value] of loaded.entries) merged.set(key, value);
    for (const [key, value] of loaded.substEntries) deferredSubst.set(key, value);
    report.catalogs.push(...loaded.report.catalogs.map(c => `${source.prefix}${c}`));
    report.skipped.push(...loaded.report.skipped.map(s => ({ ...s, catalog: `${source.prefix}${s.catalog}` })));
  }

  if (options.includeSubst) {
    for (const [key, value] of deferredSubst) merged.set(key, value);
  }

  return { entries: merged, report };
}

const CORPUS_PREFIXES = ['libraries/', 'md/', 'aiscripts/', 'index/', 't/'];
const wantedForCorpus = (virtualPath: string): boolean => {
  const p = virtualPath.toLowerCase();
  const inner = p.startsWith('extensions/') ? p.split('/').slice(2).join('/') : p;
  return CORPUS_PREFIXES.some(prefix => inner.startsWith(prefix)) || /(^|\/)content\.xml$/.test(p);
};

export interface CorpusPlan { entries: CatEntry[]; report: CatalogSetReport }

/** Read-only: the reference-corpus entries of a game folder (base catalogs, then each extension folder). Never enables `subst_`. */
export function planCorpusFromCatalogs(gameDir: string, options: { gameVersion?: number } = {}): CorpusPlan {
  const tree = loadCatalogTree(gameDir, { gameVersion: options.gameVersion, includeSubst: false });
  return { entries: [...tree.entries.values()].filter(entry => wantedForCorpus(entry.path)), report: tree.report };
}

export interface LazyCatalogSetOptions {
  /** True to mount base game catalogs plus all `extensions/<id>/` catalogs; otherwise read a single folder. */
  tree?: boolean;
  /** Explicit extension flag for single-folder mode; auto-detected from filenames when omitted. */
  extension?: boolean;
  gameVersion?: number;
  includeSubst?: boolean;
}

export interface LazyCatalogSet {
  readonly root: string;
  readonly report: CatalogSetReport;
  readonly entryCount: number;
  list(prefix?: string): CatEntry[];
  stat(virtualPath: string): CatEntry | undefined;
  has(virtualPath: string): boolean;
  readBytes(virtualPath: string, options?: { verify?: boolean }): Buffer;
  readText(virtualPath: string, options?: { verify?: boolean; decodeCompressed?: boolean }): string;
  resolveCorpusEntries(): CatEntry[];
}

function normalizeSafeVirtualPath(virtualPath: string): string {
  const candidate = String(virtualPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const safe = safeCatalogName(candidate);
  if (!safe) throw new Error(`Invalid unsafe catalog virtual path: ${virtualPath}`);
  return safe.toLowerCase();
}

/**
 * Lazy indexed catalog handle: reads only `.cat` index metadata on open (zero `.dat` reads and zero files written),
 * then extracts exact requested byte slices from paired `.dat` volumes on demand.
 */
export function openLazyCatalogSet(rootDir: string, options: LazyCatalogSetOptions = {}): LazyCatalogSet {
  const root = fs.realpathSync(rootDir);
  let loaded: { entries: Map<string, CatEntry>; report: CatalogSetReport };
  if (options.tree) {
    loaded = loadCatalogTree(root, {
      gameVersion: options.gameVersion,
      includeSubst: options.includeSubst,
    });
  } else {
    let extension = options.extension;
    if (extension === undefined) {
      try {
        const names = fs.readdirSync(root);
        extension = names.some(n => /^ext_/i.test(n) && /\.cat$/i.test(n)) && !names.some(n => /^\d+\.cat$/i.test(n));
      } catch {
        extension = false;
      }
    }
    const res = loadBaseCatalogs(root, {
      extension,
      gameVersion: options.gameVersion,
      includeSubst: options.includeSubst,
    });
    loaded = { entries: res.entries, report: res.report };
  }

  const { entries, report } = loaded;
  const stat = (virtualPath: string): CatEntry | undefined => entries.get(normalizeSafeVirtualPath(virtualPath));
  return {
    root,
    report,
    get entryCount() { return entries.size; },
    list(prefix = '') {
      const normalized = String(prefix || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
      return [...entries.values()]
        .filter(entry => !normalized || entry.path.toLowerCase().startsWith(normalized))
        .sort((a, b) => a.path.localeCompare(b.path));
    },
    stat,
    has(virtualPath: string) {
      return stat(virtualPath) !== undefined;
    },
    readBytes(virtualPath: string, readOptions?: { verify?: boolean }) {
      const entry = stat(virtualPath);
      if (!entry) throw new Error(`Catalog entry not found: ${virtualPath}`);
      return readCatalogEntry(entry, readOptions);
    },
    readText(virtualPath: string, readOptions?: { verify?: boolean; decodeCompressed?: boolean }) {
      const entry = stat(virtualPath);
      if (!entry) throw new Error(`Catalog entry not found: ${virtualPath}`);
      return readCatalogText(entry, readOptions);
    },
    resolveCorpusEntries() {
      return [...entries.values()].filter(entry => wantedForCorpus(entry.path));
    },
  };
}

export function runCatReaderSelftest(): { pass: boolean; checks: Array<{ name: string; pass: boolean; detail?: unknown }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: unknown }> = [];
  const ok = (name: string, pass: boolean, detail?: unknown) => checks.push({ name, pass, detail });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-cat-'));
  const md5 = (b: Buffer | string) => crypto.createHash('md5').update(b).digest('hex');
  const writeCat = (folder: string, name: string, files: Array<[string, Buffer | string]>) => {
    fs.mkdirSync(folder, { recursive: true });
    const buffers = files.map(([, body]) => (Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')));
    const lines = files.map(([p], idx) => `${p} ${buffers[idx].length} 1600000000 ${buffers[idx].length ? md5(buffers[idx]) : ZERO_MD5}`);
    fs.writeFileSync(path.join(folder, `${name}.cat`), `${lines.join('\n')}\n`);
    fs.writeFileSync(path.join(folder, `${name}.dat`), Buffer.concat(buffers));
  };
  try {
    const game = path.join(root, 'game');
    const gzipXml = zlib.gzipSync(Buffer.from('<wares><ware id="compressed_cell"/></wares>', 'utf8'));
    writeCat(game, '01', [
      ['libraries/wares.xml', '<wares>v1</wares>'],
      ['libraries/wares.xml.pck', gzipXml],
      ['md/my script.xml', '<mdscript/>'],
      ['libraries/empty.xml', ''],
      ['assets/big.bin', 'x'.repeat(50)],
    ]);
    writeCat(game, '02', [['libraries/wares.xml', '<wares>v2</wares>']]);
    fs.writeFileSync(path.join(game, '01_sig.cat'), 'sig');
    writeCat(game, 'subst_01', [['libraries/wares.xml', '<wares>root-subst</wares>']]);
    writeCat(path.join(game, 'extensions', 'ext_a'), 'ext_01', [
      ['md/ext.xml', '<mdscript name="e"/>'],
      ['content.xml', '<content id="ext_a"/>'],
    ]);
    writeCat(path.join(game, 'extensions', 'ext_a'), 'ext_01_diff_v900', [
      ['md/ext.xml', '<mdscript name="e-900"/>'],
    ]);
    writeCat(path.join(game, 'extensions', 'ext_a'), 'ext_01_diff_v950', [
      ['md/ext.xml', '<mdscript name="e-950"/>'],
    ]);
    writeCat(path.join(game, 'extensions', 'ext_a'), 'subst_01', [
      ['libraries/wares.xml', '<wares>ext-subst</wares>'],
    ]);

    const { entries, report } = loadBaseCatalogs(game);
    ok('later numbered catalog overrides earlier', readCatalogEntry(entries.get('libraries/wares.xml')!, { verify: true }).toString() === '<wares>v2</wares>');
    ok('path with spaces parses and reads', readCatalogEntry(entries.get('md/my script.xml')!, { verify: true }).toString() === '<mdscript/>');
    ok('zero-size entry has the all-zero hash and verifies', readCatalogEntry(entries.get('libraries/empty.xml')!, { verify: true }).length === 0);
    ok('offset is the sum of earlier sizes (second entry of 01)', entries.get('libraries/wares.xml.pck')!.offset === Buffer.byteLength('<wares>v1</wares>'));
    ok('signature catalogs are ignored and subst layers are reported, not interpreted',
      !report.catalogs.includes('01_sig.cat') && report.skipped.some(s => s.catalog === 'subst_01.cat' && /not interpreted/.test(s.reason)));

    const datPath = path.join(game, '01.dat');
    const original = fs.readFileSync(datPath);
    fs.writeFileSync(datPath, Buffer.concat([original.subarray(0, 3), Buffer.from('Z'), original.subarray(4)]));
    let mismatch = '';
    try { readCatalogEntry(entries.get('md/my script.xml')!, { verify: true }); readCatalogEntry(loadBaseCatalogs(game).entries.get('assets/big.bin')!, { verify: true }); } catch (e) { mismatch = String(e); }
    const corrupted = readCatalogEntry(parseCatalogIndex(fs.readFileSync(path.join(game, '01.cat'), 'utf8'), path.join(game, '01.cat'), datPath)[0], { verify: false });
    let hashError = '';
    try { readCatalogEntry(parseCatalogIndex(fs.readFileSync(path.join(game, '01.cat'), 'utf8'), path.join(game, '01.cat'), datPath)[0], { verify: true }); } catch (e) { hashError = String(e); }
    ok('md5 mismatch is refused when verifying', /Hash mismatch/.test(hashError) && corrupted.toString().includes('Z'), mismatch);
    fs.writeFileSync(datPath, original.subarray(0, original.length - 10));
    let truncated = '';
    try { readCatalogIndex(path.join(game, '01.cat')); } catch (e) { truncated = String(e); }
    ok('a truncated .dat is refused', /truncated or mismatched/.test(truncated), truncated);
    fs.writeFileSync(datPath, original);

    ok('an oversize entry is refused', (() => { try { readCatalogEntry({ ...entries.get('assets/big.bin')!, size: CAT_MAX_ENTRY_BYTES + 1 }); return false; } catch { return true; } })());
    ok('an unsafe entry path is refused by the shared strict parser', (() => { try { parseCatalogIndex(`../evil.xml 1 1 ${'a'.repeat(32)}\n`, 'x.cat', 'x.dat'); return false; } catch { return true; } })());
    ok('an unreadable index line is refused', (() => { try { parseCatalogIndex('not a valid line\n', 'x.cat', 'x.dat'); return false; } catch { return true; } })());

    const plan = planCorpusFromCatalogs(game);
    ok('the corpus plan keeps only corpus paths, with overrides and the extension prefix',
      plan.entries.some(e => e.path === 'libraries/wares.xml') && plan.entries.some(e => e.path === 'extensions/ext_a/md/ext.xml')
      && plan.entries.some(e => e.path === 'extensions/ext_a/content.xml') && !plan.entries.some(e => e.path.startsWith('assets/')), plan.entries.map(e => e.path));

    // v2 lazy indexed handle, decompression, versioned layers, opt-in subst, and traversal refusal.
    const rootSnapshotBefore = fs.readdirSync(root);
    const lazyDefault = openLazyCatalogSet(game, { tree: true });
    ok('lazy reader opens tree without materializing any cache files on disk',
      lazyDefault.has('libraries/wares.xml')
      && lazyDefault.readText('libraries/wares.xml', { verify: true }) === '<wares>v2</wares>'
      && lazyDefault.readText('extensions/ext_a/md/ext.xml', { verify: true }) === '<mdscript name="e"/>'
      && fs.readdirSync(root).length === rootSnapshotBefore.length);

    ok('lazy reader verifies raw MD5 before gzip decompression on .pck entries',
      lazyDefault.readText('libraries/wares.xml.pck', { verify: true, decodeCompressed: true }).includes('compressed_cell'));

    ok('lazy reader refuses traversal virtual paths', (() => {
      try { lazyDefault.readBytes('../etc/passwd'); return false; }
      catch (error) { return /unsafe catalog virtual path/i.test(String(error)); }
    })());

    const lazy900 = openLazyCatalogSet(game, { tree: true, gameVersion: 900, includeSubst: false });
    ok('explicit gameVersion applies eligible versioned diff layers and ignores future versions',
      lazy900.readText('extensions/ext_a/md/ext.xml', { verify: true }) === '<mdscript name="e-900"/>'
      && lazy900.report.skipped.some(s => s.catalog === 'extensions/ext_a/ext_01_diff_v950.cat'));

    const lazyWithSubst = openLazyCatalogSet(game, { tree: true, gameVersion: 900, includeSubst: true });
    ok('opt-in includeSubst layers subst catalogs at root-relative paths while default corpus plan isolates them',
      lazyWithSubst.readText('libraries/wares.xml', { verify: true }) === '<wares>ext-subst</wares>'
      && readCatalogText(plan.entries.find(e => e.path === 'libraries/wares.xml')!, { verify: true }) === '<wares>v2</wares>');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  return { pass: checks.every(c => c.pass), checks };
}
