/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * catReader.ts (#154 v1): read X4 .cat/.dat catalogs in place. READ-ONLY on the game install.
 *
 * Format (Egosoft catalog tool documentation; verified on an installed 01.cat): the .cat is a text index with one
 * line per file, `<path> <size> <unix timestamp> <md5>`. The paired .dat concatenates the file bodies in index order,
 * so an entry's offset is the sum of the earlier sizes. Later-numbered base catalogs override earlier ones.
 * Not interpreted in v1 (reported as skipped): `subst_` and `ext_NN_diff_vNNN` layers; `*_sig.cat` are signatures.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CAT_MAX_ENTRY_BYTES = 256 * 1024 * 1024;
export const CAT_MAX_INDEX_BYTES = 64 * 1024 * 1024;
const ZERO_MD5 = '0'.repeat(32);

export interface CatEntry {
  /** Virtual path, lower-cased separators `/`. */
  path: string;
  size: number;
  timestamp: number;
  md5: string;
  offset: number;
  catalog: string;
  dat: string;
}

export function parseCatalogIndex(text: string, catalog: string, dat: string): CatEntry[] {
  const entries: CatEntry[] = [];
  let offset = 0;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line.trim()) continue;
    // Paths may contain spaces: take the last three space-separated fields from the right.
    const m = /^(.*) (\d+) (\d+) ([0-9a-fA-F]{32})$/.exec(line);
    if (!m) throw new Error(`Unreadable catalog line in ${path.basename(catalog)}: ${line.slice(0, 80)}`);
    const size = Number(m[2]);
    entries.push({ path: m[1].replace(/\\/g, '/'), size, timestamp: Number(m[3]), md5: m[4].toLowerCase(), offset, catalog, dat });
    offset += size;
  }
  return entries;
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

export interface CatalogSetOptions { /** Prefix applied to virtual paths, e.g. `extensions/ego_dlc_x/`. */ prefix?: string }
export interface CatalogSetReport { catalogs: string[]; skipped: Array<{ catalog: string; reason: string }> }

/** Base catalogs `NN.cat` of one folder, later numbers overriding earlier ones. */
export function loadBaseCatalogs(folder: string, options: CatalogSetOptions = {}): { entries: Map<string, CatEntry>; report: CatalogSetReport } {
  const entries = new Map<string, CatEntry>();
  const report: CatalogSetReport = { catalogs: [], skipped: [] };
  let names: string[] = [];
  try { names = fs.readdirSync(folder); } catch { return { entries, report }; }
  const prefix = options.prefix ?? '';
  const numbered = names.filter(n => /^\d+\.cat$/i.test(n) || /^ext_\d+\.cat$/i.test(n)).sort((a, b) => parseInt(a.replace(/\D/g, ''), 10) - parseInt(b.replace(/\D/g, ''), 10));
  for (const name of names) {
    if (/_sig\.cat$/i.test(name)) continue;
    if (/^subst_/i.test(name) && /\.cat$/i.test(name)) report.skipped.push({ catalog: name, reason: 'subst catalog layers are not interpreted in v1' });
    else if (/_diff_v\d+\.cat$/i.test(name)) report.skipped.push({ catalog: name, reason: 'diff catalog layers are not interpreted in v1' });
  }
  for (const name of numbered) {
    const catPath = path.join(folder, name);
    try {
      for (const entry of readCatalogIndex(catPath).entries) entries.set(`${prefix}${entry.path}`.toLowerCase(), { ...entry, path: `${prefix}${entry.path}` });
      report.catalogs.push(name);
    } catch (error) {
      report.skipped.push({ catalog: name, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { entries, report };
}

const CORPUS_PREFIXES = ['libraries/', 'md/', 'aiscripts/', 'index/', 't/'];
const wantedForCorpus = (virtualPath: string): boolean => {
  const p = virtualPath.toLowerCase();
  const inner = p.startsWith('extensions/') ? p.split('/').slice(2).join('/') : p;
  return CORPUS_PREFIXES.some(prefix => inner.startsWith(prefix)) || /(^|\/)content\.xml$/.test(p);
};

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
  const merged = new Map<string, CatEntry>();
  const report: CatalogSetReport = { catalogs: [], skipped: [] };
  const sources: Array<{ folder: string; prefix: string }> = [{ folder: game, prefix: '' }];
  const extensionsDir = path.join(game, 'extensions');
  try {
    for (const entry of fs.readdirSync(extensionsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) sources.push({ folder: path.join(extensionsDir, entry.name), prefix: `extensions/${entry.name}/` });
    }
  } catch { /* no extensions folder */ }
  for (const source of sources) {
    const loaded = loadBaseCatalogs(source.folder, { prefix: source.prefix });
    for (const [key, value] of loaded.entries) merged.set(key, value);
    report.catalogs.push(...loaded.report.catalogs.map(c => `${source.prefix}${c}`));
    report.skipped.push(...loaded.report.skipped.map(s => ({ ...s, catalog: `${source.prefix}${s.catalog}` })));
  }
  let written = 0;
  let bytes = 0;
  const skippedBad: string[] = [];
  for (const entry of merged.values()) {
    if (!wantedForCorpus(entry.path)) continue;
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
  return { written, bytes, report, skippedBad };
}

export function runCatReaderSelftest(): { pass: boolean; checks: Array<{ name: string; pass: boolean; detail?: unknown }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: unknown }> = [];
  const ok = (name: string, pass: boolean, detail?: unknown) => checks.push({ name, pass, detail });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-cat-'));
  const md5 = (b: Buffer | string) => crypto.createHash('md5').update(b).digest('hex');
  const writeCat = (folder: string, name: string, files: Array<[string, string]>) => {
    fs.mkdirSync(folder, { recursive: true });
    const lines = files.map(([p, body]) => `${p} ${Buffer.byteLength(body)} 1600000000 ${body.length ? md5(body) : ZERO_MD5}`);
    fs.writeFileSync(path.join(folder, `${name}.cat`), `${lines.join('\n')}\n`);
    fs.writeFileSync(path.join(folder, `${name}.dat`), files.map(f => f[1]).join(''));
  };
  try {
    const game = path.join(root, 'game');
    writeCat(game, '01', [['libraries/wares.xml', '<wares>v1</wares>'], ['md/my script.xml', '<mdscript/>'], ['libraries/empty.xml', ''], ['assets/big.bin', 'x'.repeat(50)]]);
    writeCat(game, '02', [['libraries/wares.xml', '<wares>v2</wares>']]);
    fs.writeFileSync(path.join(game, '01_sig.cat'), 'sig');
    writeCat(game, 'subst_01', [['libraries/wares.xml', 'subst']]);
    writeCat(path.join(game, 'extensions', 'ext_a'), 'ext_01', [['md/ext.xml', '<mdscript name="e"/>'], ['content.xml', '<content id="ext_a"/>']]);

    const { entries, report } = loadBaseCatalogs(game);
    ok('later numbered catalog overrides earlier', readCatalogEntry(entries.get('libraries/wares.xml')!, { verify: true }).toString() === '<wares>v2</wares>');
    ok('path with spaces parses and reads', readCatalogEntry(entries.get('md/my script.xml')!, { verify: true }).toString() === '<mdscript/>');
    ok('zero-size entry has the all-zero hash and verifies', readCatalogEntry(entries.get('libraries/empty.xml')!, { verify: true }).length === 0);
    ok('offset is the sum of earlier sizes (second entry of 01)', entries.get('md/my script.xml')!.offset === Buffer.byteLength('<wares>v1</wares>'));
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
    ok('an unreadable index line is refused', (() => { try { parseCatalogIndex('not a valid line\n', 'x.cat', 'x.dat'); return false; } catch { return true; } })());

    const out = path.join(root, 'corpus');
    const result = materializeCorpusFromCatalogs(game, out, { verify: true });
    ok('materialize copies only the corpus subset, with overrides and extension prefix',
      fs.readFileSync(path.join(out, 'libraries', 'wares.xml'), 'utf8') === '<wares>v2</wares>'
      && fs.existsSync(path.join(out, 'md', 'my script.xml')) && !fs.existsSync(path.join(out, 'assets'))
      && fs.existsSync(path.join(out, 'extensions', 'ext_a', 'md', 'ext.xml')) && fs.existsSync(path.join(out, 'extensions', 'ext_a', 'content.xml')),
      result);
    ok('materialize refuses a target inside the game install and writes nothing there', (() => {
      const inside = path.join(game, 'cache');
      try { materializeCorpusFromCatalogs(game, inside); return false; }
      catch (e) { return /inside the game install/.test(String(e)) && !fs.existsSync(inside); }
    })());
    ok('the game folder is unchanged',
      fs.readFileSync(datPath).equals(original));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  return { pass: checks.every(c => c.pass), checks };
}
