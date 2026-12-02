/**
 * x4cat: read X4 catalogs in place (#154). Read-only on the game install.
 *   npm run cat -- list <folder> [prefix] [--tree] [--game-version N] [--include-subst]
 *   npm run cat -- read <folder> <virtual path> [--tree] [--game-version N] [--include-subst] [--verify] [--decode]
 *   npm run cat -- materialize <game folder> <Forge-owned target> [--verify]
 *   npm run cat -- --selftest
 * `materialize` copies only the vanilla reference-corpus subset (no subst layers); point X4_REFERENCE_ROOT at the target.
 */
import { openLazyCatalogSet, runCatReaderSelftest } from '../src/lib/catReader';
import { materializeCorpusFromCatalogs } from '../src/lib/installCorpus';

const rawArgs = process.argv.slice(2);
const verify = rawArgs.includes('--verify');
const decodeCompressed = rawArgs.includes('--decode');
const tree = rawArgs.includes('--tree');
const includeSubst = rawArgs.includes('--include-subst');
const selftest = rawArgs.includes('--selftest');

let gameVersion: number | undefined;
const positionals: string[] = [];
for (let i = 0; i < rawArgs.length; i += 1) {
  const arg = rawArgs[i];
  if (arg === '--game-version') {
    const next = rawArgs[++i];
    const parsed = Number(next);
    if (!next || !Number.isInteger(parsed) || parsed < 100 || parsed > 9999) {
      console.error('invalid --game-version: expected an integer game code (e.g. 900)');
      process.exit(2);
    }
    gameVersion = parsed;
    continue;
  }
  if (arg.startsWith('--game-version=')) {
    const val = arg.slice('--game-version='.length);
    const parsed = Number(val);
    if (!val || !Number.isInteger(parsed) || parsed < 100 || parsed > 9999) {
      console.error('invalid --game-version: expected an integer game code (e.g. 900)');
      process.exit(2);
    }
    gameVersion = parsed;
    continue;
  }
  if (arg.startsWith('--')) continue;
  positionals.push(arg);
}

const [cmd, a, b] = positionals;

try {
  if (selftest) {
    const result = runCatReaderSelftest();
    for (const check of result.checks.filter(c => !c.pass)) console.error(`FAIL ${check.name}`, JSON.stringify(check.detail)?.slice(0, 300));
    console.log(`cat-reader selftest: ${result.checks.filter(c => c.pass).length}/${result.checks.length}`);
    process.exit(result.pass ? 0 : 1);
  } else if (cmd === 'list' && a) {
    const lazy = openLazyCatalogSet(a, { tree, gameVersion, includeSubst });
    for (const entry of lazy.list(b || '')) console.log(`${entry.size}\t${entry.path}`);
    for (const s of lazy.report.skipped) console.error(`skipped ${s.catalog}: ${s.reason}`);
  } else if (cmd === 'read' && a && b) {
    const lazy = openLazyCatalogSet(a, { tree, gameVersion, includeSubst });
    if (decodeCompressed) {
      process.stdout.write(lazy.readText(b, { verify, decodeCompressed: true }));
    } else {
      process.stdout.write(lazy.readBytes(b, { verify }));
    }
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
