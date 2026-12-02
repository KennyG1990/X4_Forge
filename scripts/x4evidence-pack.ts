/**
 * x4evidence-pack: build a reviewed troubleshooting pack (#88 v1). Read-only; writes only the ZIP you name.
 *   npm run evidence:pack -- --out pack.zip [--receipt r.json] [--diagnostics d.json] [--log debuglog.txt]
 *        [--anchor "text in the deploy line"] [--repro steps.txt] [--forge-version 0.0.101] [--mod-id id]
 *        [--mod-version 5] [--x4-version 9.00] [--source-hash abc] [--preview]
 * --preview lists what would be included (sanitized sizes) and writes nothing.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { buildEvidencePack, runEvidencePackSelftest } from '../src/lib/evidencePack';

type LstatLike = (target: string) => Pick<fs.Stats, 'isSymbolicLink' | 'isFile'>;
type ReadFileUtf8Like = (target: string, encoding: BufferEncoding) => string;

export function readRegularFileUtf8(
  filePath: string | undefined,
  label: string,
  lstatFn: LstatLike = fs.lstatSync,
  readFileFn: ReadFileUtf8Like = fs.readFileSync,
): string | undefined {
  if (!filePath) return undefined;
  let stat: Pick<fs.Stats, 'isSymbolicLink' | 'isFile'>;
  try {
    stat = lstatFn(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Evidence pack refused: ${label} cannot be a symbolic link.`);
  }
  if (!stat.isFile()) {
    throw new Error(`Evidence pack refused: ${label} must be a regular file.`);
  }
  return readFileFn(filePath, 'utf8');
}

export function assertNonSymlinkOutput(
  outPath: string,
  lstatFn: LstatLike = fs.lstatSync,
): void {
  let stat: Pick<fs.Stats, 'isSymbolicLink' | 'isFile'>;
  try {
    stat = lstatFn(outPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new Error('Evidence pack refused: output path cannot be a symbolic link.');
  }
}

function runCliBoundarySelftests(): Array<{ name: string; pass: boolean; detail?: unknown }> {
  const extra: Array<{ name: string; pass: boolean; detail?: unknown }> = [];
  const symlinkStat: LstatLike = () => ({ isSymbolicLink: () => true, isFile: () => false });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'x4-evidence-cli-'));
  try {
    const targetLog = path.join(root, 'real-debug.log');
    fs.writeFileSync(targetLog, 'log line\n', 'utf8');

    let mockInputRefused = false;
    try {
      readRegularFileUtf8(targetLog, 'gameLog', symlinkStat);
    } catch (error) {
      mockInputRefused = /cannot be a symbolic link/.test(String(error));
    }

    let realInputRefused = true;
    const linkLog = path.join(root, 'link-debug.log');
    try {
      fs.symlinkSync(targetLog, linkLog);
      realInputRefused = false;
      try {
        readRegularFileUtf8(linkLog, 'gameLog');
      } catch (error) {
        realInputRefused = /cannot be a symbolic link/.test(String(error));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EPERM') realInputRefused = false;
    }
    extra.push({ name: 'symlinked log input is refused', pass: mockInputRefused && realInputRefused });

    let mockOutputRefused = false;
    try {
      assertNonSymlinkOutput(path.join(root, 'out.zip'), symlinkStat);
    } catch (error) {
      mockOutputRefused = /output path cannot be a symbolic link/.test(String(error));
    }

    let realOutputRefused = true;
    const linkOut = path.join(root, 'link-out.zip');
    try {
      fs.symlinkSync(targetLog, linkOut);
      realOutputRefused = false;
      try {
        assertNonSymlinkOutput(linkOut);
      } catch (error) {
        realOutputRefused = /output path cannot be a symbolic link/.test(String(error));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EPERM') realOutputRefused = false;
    }
    extra.push({ name: 'symlinked output target is refused', pass: mockOutputRefused && realOutputRefused });

    const missingResult = readRegularFileUtf8(path.join(root, 'missing-optional.log'), 'gameLog');
    extra.push({ name: 'missing optional input returns undefined cleanly', pass: missingResult === undefined });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  return extra;
}

const { values } = parseArgs({
  options: {
    out: { type: 'string' }, receipt: { type: 'string' }, diagnostics: { type: 'string' }, log: { type: 'string' },
    anchor: { type: 'string' }, repro: { type: 'string' }, 'forge-version': { type: 'string' }, 'mod-id': { type: 'string' },
    'mod-version': { type: 'string' }, 'x4-version': { type: 'string' }, 'source-hash': { type: 'string' },
    preview: { type: 'boolean' }, selftest: { type: 'boolean' },
  },
});

if (values.selftest) {
  const result = runEvidencePackSelftest();
  const extraChecks = runCliBoundarySelftests();
  const allChecks = [...result.checks, ...extraChecks];
  for (const check of allChecks.filter(c => !c.pass)) console.error(`FAIL ${check.name}`, JSON.stringify(check.detail)?.slice(0, 300));
  console.log(`evidence-pack selftest: ${allChecks.filter(c => c.pass).length}/${allChecks.length}`);
  process.exit(allChecks.every(c => c.pass) ? 0 : 1);
}

if (!values.preview && !values.out) { console.error('usage: evidence:pack -- --out pack.zip [options] | --preview | --selftest'); process.exit(2); }
try {
  const pack = buildEvidencePack({
    forgeVersion: values['forge-version'] || 'unknown',
    x4Version: values['x4-version'],
    modId: values['mod-id'],
    modVersion: values['mod-version'],
    sourceHash: values['source-hash'],
    deployReceiptJson: readRegularFileUtf8(values.receipt, 'deployReceiptJson'),
    diagnosticsJson: readRegularFileUtf8(values.diagnostics, 'diagnosticsJson'),
    gameLog: readRegularFileUtf8(values.log, 'gameLog'),
    logAnchor: values.anchor,
    reproSteps: readRegularFileUtf8(values.repro, 'reproSteps') ?? values.repro,
    osUserName: os.userInfo().username,
  });
  for (const file of pack.files) console.log(`${file.path}\t${Buffer.byteLength(file.content)} bytes`);
  for (const item of pack.unavailable) console.log(`unavailable: ${item.item} (${item.reason})`);
  if (values.preview) { console.log('preview only: nothing written'); process.exit(0); }
  const out = path.resolve(values.out!);
  assertNonSymlinkOutput(out);
  fs.writeFileSync(out, pack.zip);
  console.log(`wrote ${pack.zip.length} bytes to ${out}; review every file before sending`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
