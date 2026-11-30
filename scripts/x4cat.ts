/**
 * x4cat: read X4 catalogs in place (#154 v1). Read-only on the game install.
 *   npm run cat -- list <folder> [prefix]
 *   npm run cat -- read <folder> <virtual path> [--verify]       (writes to stdout)
 *   npm run cat -- materialize <game folder> <Forge-owned target> [--verify]
 *   npm run cat -- --selftest
 * `materialize` copies only the reference-corpus subset; point X4_REFERENCE_ROOT at the target.
 */
import { loadBaseCatalogs, readCatalogEntry, runCatReaderSelftest } from '../src/lib/catReader';
import { materializeCorpusFromCatalogs } from '../src/lib/installCorpus';

const [cmd, a, b] = process.argv.slice(2).filter(arg => !arg.startsWith('--'));
const verify = process.argv.includes('--verify');
try {
  if (process.argv.includes('--selftest')) {
    const result = runCatReaderSelftest();
    for (const check of result.checks.filter(c => !c.pass)) console.error(`FAIL ${check.name}`, JSON.stringify(check.detail)?.slice(0, 300));
    console.log(`cat-reader selftest: ${result.checks.filter(c => c.pass).length}/${result.checks.length}`);
    process.exit(result.pass ? 0 : 1);
  } else if (cmd === 'list' && a) {
    const { entries, report } = loadBaseCatalogs(a);
    const prefix = (b || '').toLowerCase();
    for (const [key, entry] of entries) if (key.startsWith(prefix)) console.log(`${entry.size}\t${entry.path}`);
    for (const s of report.skipped) console.error(`skipped ${s.catalog}: ${s.reason}`);
  } else if (cmd === 'read' && a && b) {
    const entry = loadBaseCatalogs(a).entries.get(b.toLowerCase());
    if (!entry) { console.error(`not found: ${b}`); process.exit(1); }
    process.stdout.write(readCatalogEntry(entry, { verify }));
  } else if (cmd === 'materialize' && a && b) {
    const result = materializeCorpusFromCatalogs(a, b, { verify });
    console.log(`wrote ${result.written} files (${result.bytes} bytes) to ${b}; skipped unreadable: ${result.skippedBad.length}`);
    for (const s of result.report.skipped) console.log(`not interpreted: ${s.catalog} (${s.reason})`);
  } else {
    console.error('usage: cat -- list|read|materialize ... | --selftest');
    process.exit(2);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
