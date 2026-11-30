// A transient unreadable config.json must never be merged into {} and saved (it would drop every saved directory).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-config-safety-'));
process.env.X4_CONFIG_DIR = dir;
const { readXsdConfig, readXsdConfigForWrite } = await import('../src/lib/xsdParser');
const file = path.join(dir, 'config.json');
try {
  assert.deepEqual(readXsdConfigForWrite(), {}, 'no file is a clean first run');

  fs.writeFileSync(file, JSON.stringify({ x4GamePath: 'C:/X4', modWorkspacePath: 'C:/Mods' }));
  assert.equal(readXsdConfigForWrite().x4GamePath, 'C:/X4');

  // Unreadable but present (a directory in place of the file reproduces a read error portably).
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.deepEqual(readXsdConfig(), {}, 'read-only callers keep the legacy degrade-to-empty behaviour');
  assert.throws(() => readXsdConfigForWrite(), /could not be read .*nothing was changed/,
    'a writer must refuse instead of merging into an empty config');
  fs.rmSync(file, { recursive: true });

  // Readable but corrupt: backed up before it can be replaced.
  fs.writeFileSync(file, '{"x4GamePath": "C:/X4", ');
  assert.deepEqual(readXsdConfigForWrite(), {});
  assert.equal(fs.readFileSync(`${file}.corrupt.bak`, 'utf8'), '{"x4GamePath": "C:/X4", ');
  console.log('config-read-safety selftest: ok');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
