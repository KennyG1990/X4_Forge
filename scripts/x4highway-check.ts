/**
 * x4highway-check: advisory galaxy cluster, sector, zone, jump-gate, and highway topology check
 * (#90, #157 gap #5). Read-only.
 *   npm run highway:check -- <folder> [<folder>...] [--json]
 *   npm run highway:check -- --selftest
 * Folders are searched for maps/**\/*.xml first, then extensions/<id>/maps/**\/*.xml ordered by
 * each extension's content.xml dependencies so <diff> patches compose in load order.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DOMParser } from '@xmldom/xmldom';
import {
  contentManifestIdentityFromRoot,
  orderExtensionDependencies,
  readExtensionDependencies,
} from '../shared/contentManifestIdentity';
import {
  checkHighwayEndpoints,
  runHighwayEndpointsSelftest,
  type HighwayDocument,
} from '../shared/highwayEndpoints';
import { resolveXsdConfig } from '../src/lib/xsdParser';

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

function orderedExtensionsInFolder(folder: string): string[] {
  const extensionsDir = path.join(folder, 'extensions');
  let dirs: fs.Dirent[] = [];
  try {
    dirs = fs.readdirSync(extensionsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const infos = dirs
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b))
    .map(name => {
      const manifestPath = path.join(extensionsDir, name, 'content.xml');
      let id = name.toLowerCase();
      let dependencies: string[] = [];
      try {
        if (fs.existsSync(manifestPath)) {
          const parsed = new DOMParser({ onError: () => { /* tolerate */ } })
            .parseFromString(fs.readFileSync(manifestPath, 'utf8'), 'text/xml') as unknown as Document;
          const root = parsed?.documentElement;
          const identity = contentManifestIdentityFromRoot(root);
          if (identity?.modId) id = identity.modId.toLowerCase();
          dependencies = readExtensionDependencies(root).dependencies;
        }
      } catch {
        // Fallback to folder name and empty dependency list on unreadable manifest.
      }
      return { id, folder: name, dependencies };
    });
  return orderExtensionDependencies(infos, false).map(info => info.folder);
}

function collectDocuments(folders: readonly string[]): HighwayDocument[] {
  const documents: HighwayDocument[] = [];
  for (const folder of folders) {
    const baseFiles: string[] = [];
    mapFiles(path.join(folder, 'maps'), baseFiles);
    for (const file of baseFiles.sort((a, b) => a.localeCompare(b))) {
      documents.push({
        path: path.relative(folder, file).split(path.sep).join('/'),
        xml: fs.readFileSync(file, 'utf8'),
      });
    }
    for (const extFolder of orderedExtensionsInFolder(folder)) {
      const extFiles: string[] = [];
      mapFiles(path.join(folder, 'extensions', extFolder, 'maps'), extFiles);
      for (const file of extFiles.sort((a, b) => a.localeCompare(b))) {
        documents.push({
          path: path.relative(folder, file).split(path.sep).join('/'),
          xml: fs.readFileSync(file, 'utf8'),
        });
      }
    }
  }
  return documents;
}

const args = process.argv.slice(2);
if (args.includes('--selftest')) {
  const result = runHighwayEndpointsSelftest();
  for (const check of result.checks.filter(c => !c.pass)) {
    console.error(`FAIL ${check.name}`, JSON.stringify(check.detail)?.slice(0, 300));
  }
  const passedCount = result.checks.filter(c => c.pass).length;
  let corpusNote = 'skipped (no local corpus)';
  if (result.pass) {
    const config = resolveXsdConfig();
    if (config.x4ReferenceExists && config.x4ReferenceRoot && fs.existsSync(path.join(config.x4ReferenceRoot, 'maps'))) {
      const docs = collectDocuments([config.x4ReferenceRoot]);
      const report = checkHighwayEndpoints(docs);
      const warningCount = report.findings.filter(f => f.severity === 'warning').length;
      assert.equal(warningCount, 0, `Expected 0 warnings on local X4 corpus, got ${warningCount}: ${JSON.stringify(report.findings.filter(f => f.severity === 'warning').slice(0, 5))}`);
      assert.equal(report.complete, true, 'Expected complete=true after applying official DLC map diffs');
      assert.ok(report.appliedDiffDocuments >= 9, `Expected >=9 applied diffs, got ${report.appliedDiffDocuments}`);
      assert.ok(report.checkedClusters > 100, `Expected >100 checked clusters, got ${report.checkedClusters}`);
      assert.ok(report.checkedSectors > 100, `Expected >100 checked sectors, got ${report.checkedSectors}`);
      assert.ok(report.checkedZones > 500, `Expected >500 checked zones, got ${report.checkedZones}`);
      assert.ok(report.checkedGates > 100, `Expected >100 checked gates, got ${report.checkedGates}`);
      assert.ok(report.checkedHighways > 100, `Expected >100 checked highways, got ${report.checkedHighways}`);
      corpusNote = `docs=${report.documents} diffs=${report.appliedDiffDocuments} clusters=${report.checkedClusters} sectors=${report.checkedSectors} zones=${report.checkedZones} gates=${report.checkedGates} highways=${report.checkedHighways} warnings=${warningCount} complete=${report.complete}`;
    }
  }
  console.log(`highway-endpoints selftest: ${passedCount}/${result.checks.length} (corpus=${corpusNote})`);
  process.exit(result.pass ? 0 : 1);
}

const folders = args.filter(arg => !arg.startsWith('--'));
if (!folders.length) {
  console.error('usage: highway:check -- <folder>... [--json] | --selftest');
  process.exit(2);
}

const documents = collectDocuments(folders);
const report = checkHighwayEndpoints(documents);
if (args.includes('--json')) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const warnings = report.findings.filter(f => f.severity === 'warning').length;
  const info = report.findings.filter(f => f.severity === 'info').length;
  console.log(
    `documents=${report.documents} appliedDiffs=${report.appliedDiffDocuments} clusters=${report.checkedClusters} sectors=${report.checkedSectors} zones=${report.checkedZones} gates=${report.checkedGates} highways=${report.checkedHighways} warnings=${warnings} info=${info} complete=${report.complete}`,
  );
  for (const f of report.findings) {
    console.log(`${f.severity} ${f.code} ${f.file}:${f.line} ${f.message}`);
  }
}
