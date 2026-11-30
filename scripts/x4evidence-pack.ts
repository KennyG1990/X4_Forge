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
  for (const check of result.checks.filter(c => !c.pass)) console.error(`FAIL ${check.name}`, JSON.stringify(check.detail)?.slice(0, 300));
  console.log(`evidence-pack selftest: ${result.checks.filter(c => c.pass).length}/${result.checks.length}`);
  process.exit(result.pass ? 0 : 1);
}

const read = (file?: string): string | undefined => {
  if (!file) return undefined;
  try { return fs.readFileSync(file, 'utf8'); } catch { return undefined; }
};
if (!values.preview && !values.out) { console.error('usage: evidence:pack -- --out pack.zip [options] | --preview | --selftest'); process.exit(2); }
try {
  const pack = buildEvidencePack({
    forgeVersion: values['forge-version'] || 'unknown',
    x4Version: values['x4-version'], modId: values['mod-id'], modVersion: values['mod-version'], sourceHash: values['source-hash'],
    deployReceiptJson: read(values.receipt), diagnosticsJson: read(values.diagnostics), gameLog: read(values.log),
    logAnchor: values.anchor, reproSteps: read(values.repro) ?? values.repro, osUserName: os.userInfo().username,
  });
  for (const file of pack.files) console.log(`${file.path}\t${Buffer.byteLength(file.content)} bytes`);
  for (const item of pack.unavailable) console.log(`unavailable: ${item.item} (${item.reason})`);
  if (values.preview) { console.log('preview only: nothing written'); process.exit(0); }
  const out = path.resolve(values.out!);
  fs.writeFileSync(out, pack.zip);
  console.log(`wrote ${pack.zip.length} bytes to ${out}; review every file before sending`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
