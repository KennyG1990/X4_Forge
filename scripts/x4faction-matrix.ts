/**
 * x4faction-matrix: print the directional faction starting-relations matrix (#91) for factions.xml files or X4 folders.
 *   npm run faction:matrix -- <factions.xml | folder> [...] [--json]
 *   npm run faction:matrix -- --selftest
 * Read-only. Starting values from the given files/folders only; <diff> overlays compose in load order.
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
  buildFactionRelationMatrix,
  renderFactionMatrixMarkdown,
  runFactionRelationMatrixSelftest,
  type FactionMatrixSource,
} from '../src/lib/factionRelationMatrix';
import { resolveXsdConfig } from '../src/lib/xsdParser';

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

function collectSources(inputs: readonly string[]): FactionMatrixSource[] {
  const sources: FactionMatrixSource[] = [];
  for (const input of inputs) {
    const stat = fs.statSync(input);
    if (!stat.isDirectory()) {
      sources.push({ path: input, xml: fs.readFileSync(input, 'utf8') });
      continue;
    }
    const baseFile = path.join(input, 'libraries', 'factions.xml');
    if (fs.existsSync(baseFile)) {
      sources.push({
        path: 'libraries/factions.xml',
        xml: fs.readFileSync(baseFile, 'utf8'),
      });
    }
    for (const extFolder of orderedExtensionsInFolder(input)) {
      const extFile = path.join(input, 'extensions', extFolder, 'libraries', 'factions.xml');
      if (fs.existsSync(extFile)) {
        sources.push({
          path: `extensions/${extFolder}/libraries/factions.xml`,
          xml: fs.readFileSync(extFile, 'utf8'),
        });
      }
    }
  }
  return sources;
}

const args = process.argv.slice(2);
if (args.includes('--selftest')) {
  const result = runFactionRelationMatrixSelftest();
  for (const check of result.checks.filter(c => !c.pass)) console.error(`FAIL ${check.name}`, JSON.stringify(check.detail)?.slice(0, 300));
  console.log(`faction-relation-matrix selftest: ${result.checks.filter(c => c.pass).length}/${result.checks.length}`);
  if (!result.pass) process.exit(1);

  const resolved = resolveXsdConfig();
  const baseFactions = resolved.x4ReferenceRoot ? path.join(resolved.x4ReferenceRoot, 'libraries', 'factions.xml') : '';
  if (resolved.x4ReferenceExists && baseFactions && fs.existsSync(baseFactions)) {
    const sources = collectSources([resolved.x4ReferenceRoot]);
    const report = buildFactionRelationMatrix(sources);
    assert.equal(report.coverage.complete, true, `expected complete corpus matrix, got ${JSON.stringify(report.coverage)}`);
    assert.ok(report.coverage.appliedDiffDocuments >= 5, `expected >= 5 applied DLC diffs, got ${report.coverage.appliedDiffDocuments}`);
    assert.ok(
      report.defined.includes('boron') && report.defined.includes('terran') && report.defined.includes('split'),
      `expected DLC factions defined, got ${report.defined.join(', ')}`,
    );
    const argonToBoron = report.cells.find(cell => cell.from === 'argon' && cell.to === 'boron');
    assert.ok(
      argonToBoron && argonToBoron.source.path === 'extensions/ego_dlc_boron/libraries/factions.xml' && argonToBoron.source.line > 0,
      `expected argon->boron attributed to ego_dlc_boron, got ${JSON.stringify(argonToBoron)}`,
    );
    console.log(
      `faction-relation-matrix corpus: docs=${report.coverage.documents} diffs=${report.coverage.appliedDiffDocuments} defined=${report.defined.length} cells=${report.cells.length} asymmetric=${report.asymmetric.length}`,
    );
  } else {
    console.log('faction-relation-matrix corpus: skipped (no local X4 reference corpus configured)');
  }
  process.exit(0);
}

const inputs = args.filter(arg => !arg.startsWith('--'));
if (!inputs.length) {
  console.error('usage: faction:matrix -- <factions.xml | folder>... [--json] | --selftest');
  process.exit(2);
}
const sources = collectSources(inputs);
if (!sources.length) {
  console.error('no libraries/factions.xml documents found in supplied path(s)');
  process.exit(1);
}
const matrix = buildFactionRelationMatrix(sources);
console.log(args.includes('--json') ? JSON.stringify(matrix, null, 2) : renderFactionMatrixMarkdown(matrix));
