/**
 * x4faction-matrix: print the directional faction starting-relations matrix (#91) for factions.xml files.
 *   npm run faction:matrix -- <factions.xml> [<more factions.xml in load order>...] [--json]
 * Read-only. Starting values from the given files only; diff patches are reported, not applied.
 */
import fs from 'node:fs';
import { buildFactionRelationMatrix, renderFactionMatrixMarkdown, runFactionRelationMatrixSelftest } from '../src/lib/factionRelationMatrix';

const args = process.argv.slice(2);
if (args.includes('--selftest')) {
  const result = runFactionRelationMatrixSelftest();
  for (const check of result.checks.filter(c => !c.pass)) console.error(`FAIL ${check.name}`, JSON.stringify(check.detail)?.slice(0, 300));
  console.log(`faction-relation-matrix selftest: ${result.checks.filter(c => c.pass).length}/${result.checks.length}`);
  process.exit(result.pass ? 0 : 1);
}
const files = args.filter(arg => !arg.startsWith('--'));
if (!files.length) { console.error('usage: faction:matrix -- <factions.xml>... [--json] | --selftest'); process.exit(2); }
const sources = files.map(file => ({ path: file, xml: fs.readFileSync(file, 'utf8') }));
const matrix = buildFactionRelationMatrix(sources);
console.log(args.includes('--json') ? JSON.stringify(matrix, null, 2) : renderFactionMatrixMarkdown(matrix));
