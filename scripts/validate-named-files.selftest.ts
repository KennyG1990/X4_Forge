// Fast named-file validation (validate-files): containment, rejection, and diagnostic parity with the deploy verdict.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { flattenProjectValidation, runProjectValidation } from '../src/server/projectValidation';
import { filterToNamedFiles, loadNamedFiles } from '../src/server/validateNamedFiles';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-named-files-'));
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-named-outside-'));
const write = (base: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
  fs.writeFileSync(path.join(base, rel), text);
};
const planted = `<?xml version="1.0" encoding="utf-8"?>
<aiscript name="order.planted" xsi:noNamespaceSchemaLocation="aiscripts.xsd" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <params/>
  <attention min="unknown"><actions>
    <do_if value="true"><label name="inner"/></do_if>
    <resume label="nowhere"/>
  </actions></attention>
</aiscript>`;
try {
  write(root, 'aiscripts/order.planted.xml', planted);
  write(root, 'aiscripts/other.xml', '<aiscript name="other"/>');
  write(outside, 'secret.xml', '<x/>');

  // containment + rejection reasons
  const load = loadNamedFiles(root, ['aiscripts/order.planted.xml', ['aiscripts','order.planted.xml'].join(String.fromCharCode(92)), '../' + path.basename(outside) + '/secret.xml',
    path.join(outside, 'secret.xml'), 'aiscripts/missing.xml', 'notes.exe', 'aiscripts']);
  assert.deepEqual(load.loaded, ['aiscripts/order.planted.xml'], 'only the in-root file loads once (case/separator duplicates collapse)');
  assert.equal(load.rejected.length, 5, JSON.stringify(load.rejected));
  assert.ok(load.rejected.filter(r => r.reason === 'Outside the source root.').length === 2, 'both outside paths refused');
  assert.ok(load.rejected.some(r => r.reason === 'File not found.'));
  assert.throws(() => loadNamedFiles(root, []), /at least one/);

  // same codes as the deploy verdict, for the named file only (other.xml is never read)
  const result = runProjectValidation(load.project, { incremental: false });
  const view = filterToNamedFiles(flattenProjectValidation(result), load.loaded);
  const codes = view.findings.map(f => f.code);
  assert.ok(codes.includes('XSD_ILLEGAL_CHILD'), `XSD_ILLEGAL_CHILD expected, got ${codes.join(',')}`);
  assert.ok(codes.includes('aiscript.resume_label_unresolved'), 'aiscript.resume_label_unresolved expected');
  assert.ok(view.findings.every(f => f.filePath === 'aiscripts/order.planted.xml'));

  // a clean file reports no errors
  write(root, 'aiscripts/clean.xml', '<?xml version="1.0" encoding="utf-8"?><aiscript name="order.clean" xsi:noNamespaceSchemaLocation="aiscripts.xsd" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><params/><attention min="unknown"><actions/></attention></aiscript>');
  const clean = loadNamedFiles(root, ['aiscripts/clean.xml']);
  const cleanView = filterToNamedFiles(flattenProjectValidation(runProjectValidation(clean.project, { incremental: false })), clean.loaded);
  assert.equal(cleanView.findings.filter(f => f.severity === 'error').length, 0, JSON.stringify(cleanView.findings));

  // whole-mod findings are dropped and counted, never hidden
  const dropped = filterToNamedFiles([
    { severity: 'error', code: 'project.missing_content', filePath: 'aiscripts/order.planted.xml', message: 'x' },
    { severity: 'error', code: 'XSD_ILLEGAL_CHILD', filePath: 'aiscripts/other.xml', message: 'y' },
    { severity: 'error', code: 'XSD_ILLEGAL_CHILD', filePath: 'aiscripts/order.planted.xml', message: 'z' },
  ], ['aiscripts/order.planted.xml']);
  assert.equal(dropped.findings.length, 1);
  assert.deepEqual(dropped.skipped, { wholeModFindings: 1, otherFiles: 1 });
  console.log('validate-named-files selftest: ok');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
}
