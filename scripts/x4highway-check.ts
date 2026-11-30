/**
 * x4highway-check: advisory highway endpoint consistency (#90 narrowed v1). Read-only.
 *   npm run highway:check -- <folder> [<folder>...]     folders are searched for maps/**\/*.xml (and extensions/<id>/maps/** inside them)
 *   npm run highway:check -- --selftest
 * Pass the vanilla corpus first and the mod folder last. Findings are advisory warnings; exit 0 always unless usage is wrong.
 */
import fs from 'node:fs';
import path from 'node:path';
import { checkHighwayEndpoints, runHighwayEndpointsSelftest } from '../shared/highwayEndpoints';

const args = process.argv.slice(2);
if (args.includes('--selftest')) {
  const result = runHighwayEndpointsSelftest();
  for (const check of result.checks.filter(c => !c.pass)) console.error(`FAIL ${check.name}`, JSON.stringify(check.detail)?.slice(0, 300));
  console.log(`highway-endpoints selftest: ${result.checks.filter(c => c.pass).length}/${result.checks.length}`);
  process.exit(result.pass ? 0 : 1);
}
const folders = args.filter(arg => !arg.startsWith('--'));
if (!folders.length) { console.error('usage: highway:check -- <folder>... | --selftest'); process.exit(2); }

function mapFiles(dir: string, out: string[], depth = 0): void {
  if (depth > 6) return;
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) mapFiles(full, out, depth + 1);
    else if (/\.xml$/i.test(entry.name)) out.push(full);
  }
}
const documents: Array<{ path: string; xml: string }> = [];
for (const folder of folders) {
  const files: string[] = [];
  mapFiles(path.join(folder, 'maps'), files);
  try {
    for (const ext of fs.readdirSync(path.join(folder, 'extensions'), { withFileTypes: true })) {
      if (ext.isDirectory()) mapFiles(path.join(folder, 'extensions', ext.name, 'maps'), files);
    }
  } catch { /* no extensions folder */ }
  for (const file of files.sort()) documents.push({ path: path.relative(folder, file).split(path.sep).join('/'), xml: fs.readFileSync(file, 'utf8') });
}
const report = checkHighwayEndpoints(documents);
console.log(`documents=${report.documents} highways=${report.checkedHighways} warnings=${report.findings.filter(f => f.severity === 'warning').length} info=${report.findings.filter(f => f.severity === 'info').length} complete=${report.complete}`);
for (const f of report.findings) console.log(`${f.severity} ${f.code} ${f.file}:${f.line} ${f.message}`);
