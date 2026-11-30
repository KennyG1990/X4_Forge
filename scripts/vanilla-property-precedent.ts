/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * VP-1 — build and exercise the vanilla property-precedent index.
 *
 *   X4_REFERENCE_ROOT=<unpacked X4 9.00> tsx scripts/vanilla-property-precedent.ts --write
 *   X4_REFERENCE_ROOT=<unpacked X4 9.00> tsx scripts/vanilla-property-precedent.ts --report [modDir ...]
 *
 * The index is derived only from vanilla X4 (base game + ego_dlc_* extensions) MD and AI
 * scripts; third-party extensions inside the corpus never teach precedent. `--report`
 * prints the vanilla self-check, a leave-one-file-out noise measure, and every warning the
 * committed index raises on the given mod folders.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildScriptPropertyIndex } from '../src/lib/scriptProperties';
import {
  collectVanillaFileReads,
  lintVanillaPropertyPrecedent,
  precedentFromReads,
  type VanillaFileReads,
  type VanillaPropertyPrecedent,
} from '../src/lib/vanillaPropertyPrecedent';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_PATH = path.join(ROOT, 'config', 'vanilla-property-precedent.json');
const CORPUS_LABEL = 'X4 9.00 base + ego_dlc_* md/ and aiscripts/';

function referenceRoot(): string {
  const root = process.env.X4_REFERENCE_ROOT?.trim();
  if (!root || !fs.existsSync(path.join(root, 'libraries', 'scriptproperties.xml'))) {
    console.error('[vanilla-precedent] X4_REFERENCE_ROOT must point at an unpacked X4 install with libraries/scriptproperties.xml.');
    process.exit(2);
  }
  return root;
}

function xmlFiles(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && /\.xml$/i.test(entry.name))
      .map(entry => path.join(dir, entry.name))
      .sort();
  } catch {
    return [];
  }
}

function vanillaScriptFiles(root: string): string[] {
  const sources = [root];
  try {
    for (const entry of fs.readdirSync(path.join(root, 'extensions'), { withFileTypes: true })) {
      if (entry.isDirectory() && /^ego_dlc_/i.test(entry.name)) sources.push(path.join(root, 'extensions', entry.name));
    }
  } catch { /* no DLC folder */ }
  return sources.flatMap(source => [...xmlFiles(path.join(source, 'md')), ...xmlFiles(path.join(source, 'aiscripts'))]);
}

function main(args: string[]): void {
  const root = referenceRoot();
  const index = buildScriptPropertyIndex(fs.readFileSync(path.join(root, 'libraries', 'scriptproperties.xml'), 'utf8'));
  const files = vanillaScriptFiles(root)
    .map(file => ({ path: file, content: fs.readFileSync(file, 'utf8') }))
    .filter(file => /<(?:mdscript|aiscript)\b/.test(file.content));
  const perFile: VanillaFileReads[] = files.map(file => collectVanillaFileReads(file.content, index));
  const precedent = precedentFromReads(perFile, CORPUS_LABEL);

  if (args[0] === '--write') {
    fs.writeFileSync(INDEX_PATH, `${JSON.stringify(precedent, null, 2)}\n`);
    console.log(`[vanilla-precedent] wrote ${path.relative(ROOT, INDEX_PATH)}: ${precedent.files} files, ${precedent.typedReads} typed reads, ${Object.keys(precedent.reads).length} datatypes`);
    return;
  }
  if (args[0] !== '--report') {
    console.error('usage: vanilla-property-precedent.ts --write | --report [modDir ...]');
    process.exit(2);
  }
  const committed = JSON.parse(fs.readFileSync(INDEX_PATH, 'utf8')) as VanillaPropertyPrecedent;
  const matches = JSON.stringify(committed.reads) === JSON.stringify(precedent.reads);
  console.log(`[vanilla-precedent] corpus: ${precedent.files} script files, ${precedent.typedReads} typed reads; committed index ${matches ? 'matches' : 'DIFFERS FROM'} the corpus`);
  let selfHits = 0;
  let looHits = 0;
  const looSamples: string[] = [];
  files.forEach((file, i) => {
    selfHits += lintVanillaPropertyPrecedent(file.content, index, committed, { filePath: file.path, reads: perFile[i].typed }).length;
    const without = precedentFromReads(perFile.filter((_, j) => j !== i), 'leave-one-out');
    const hits = lintVanillaPropertyPrecedent(file.content, index, without, { filePath: path.relative(root, file.path), reads: perFile[i].typed });
    looHits += hits.length;
    for (const hit of hits) if (looSamples.length < 12) looSamples.push(`${hit.filePath}:${hit.line} ${hit.chain} (${hit.datatype}.${hit.property})`);
  });
  console.log(`[vanilla-precedent] vanilla self-check: ${selfHits} warning(s) on ${files.length} files`);
  console.log(`[vanilla-precedent] leave-one-file-out: ${looHits} warning(s) (reads only one vanilla file makes)`);
  for (const sample of looSamples) console.log(`    ${sample}`);
  for (const modDir of args.slice(1)) {
    const modFiles = [...xmlFiles(path.join(modDir, 'md')), ...xmlFiles(path.join(modDir, 'aiscripts'))]
      .map(file => ({ path: file, content: fs.readFileSync(file, 'utf8') }));
    const hits = modFiles.flatMap(file => lintVanillaPropertyPrecedent(file.content, index, committed, {
      filePath: path.relative(modDir, file.path).replace(/\\/g, '/'),
    }));
    console.log(`[vanilla-precedent] ${path.basename(modDir)}: ${hits.length} warning(s) across ${modFiles.length} MD/AI script files`);
    for (const hit of hits) console.log(`  ${hit.filePath}:${hit.line}:${hit.column}  ${hit.chain.trim()}  [${hit.datatype}.${hit.property}]  ${hit.alternatives.length ? `alt: ${hit.alternatives.join(' / ')}` : ''}${hit.readOn.length ? `  read on: ${hit.readOn.join(', ')}` : ''}`);
  }
}

main(process.argv.slice(2));
