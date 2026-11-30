// #154: references from the game's own catalogs, as a setting. Read-only on the (fixture) install.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-install-setting-'));
const saved = { cfg: process.env.X4_CONFIG_DIR, data: process.env.X4_DATA_DIR, ref: process.env.X4_REFERENCE_ROOT, game: process.env.X4_GAME_PATH };
process.env.X4_CONFIG_DIR = path.join(tmp, 'config');
process.env.X4_DATA_DIR = path.join(tmp, 'data');
delete process.env.X4_REFERENCE_ROOT;
delete process.env.X4_GAME_PATH;
fs.mkdirSync(process.env.X4_CONFIG_DIR, { recursive: true });
fs.mkdirSync(process.env.X4_DATA_DIR, { recursive: true });

const ic = await import('../src/lib/installCorpus');
const { runInstallCorpusSelftest } = ic;
const { resolveXsdConfig } = await import('../src/lib/xsdParser');
const { planDirectoryConfigurationChange } = await import('../src/server/directoryConfiguration');

try {
  const unit = runInstallCorpusSelftest();
  assert.ok(unit.pass, JSON.stringify(unit.checks.filter(c => !c.pass)));

  // A synthetic install with catalogs only (no unpacked corpus anywhere).
  const game = path.join(tmp, 'game');
  fs.mkdirSync(game);
  fs.writeFileSync(path.join(game, 'X4.exe'), '');
  const body = '<scriptproperties/>';
  fs.writeFileSync(path.join(game, '01.cat'), `libraries/scriptproperties.xml ${body.length} 1600000000 ${crypto.createHash('md5').update(body).digest('hex')}\n`);
  fs.writeFileSync(path.join(game, '01.dat'), body);
  const writeConfig = (extra: Record<string, unknown>) => fs.writeFileSync(path.join(process.env.X4_CONFIG_DIR!, 'config.json'),
    JSON.stringify({ x4GamePath: game, x4ReferenceRoot: path.join(tmp, 'missing-corpus'), ...extra }));

  writeConfig({});
  const on = resolveXsdConfig();
  assert.equal(on.referenceSource, 'install-catalogs', 'default: falls back to the install catalogs when no corpus exists');
  assert.ok(on.x4ReferenceRoot.startsWith(path.join(tmp, 'data')) && fs.existsSync(path.join(on.x4ReferenceRoot, 'libraries', 'scriptproperties.xml')));
  assert.ok(on.x4ReferenceExists);

  writeConfig({ readReferencesFromInstall: false });
  const off = resolveXsdConfig();
  assert.equal(off.referenceSource, 'configured', 'OFF: never reads the catalogs');
  assert.ok(!off.x4ReferenceExists);

  // A real unpacked corpus always wins over the fallback.
  const corpus = path.join(tmp, 'unpacked');
  fs.mkdirSync(path.join(corpus, 'libraries'), { recursive: true });
  fs.writeFileSync(path.join(corpus, 'libraries', 'scriptproperties.xml'), '<scriptproperties/>');
  writeConfig({ x4ReferenceRoot: corpus });
  const configured = resolveXsdConfig();
  assert.equal(configured.referenceSource, 'configured');
  assert.equal(path.resolve(configured.x4ReferenceRoot), path.resolve(corpus));

  // No catalogs: stays configured, with a reason, never a crash.
  writeConfig({ x4GamePath: path.join(tmp, 'no-such-game') });
  const none = resolveXsdConfig();
  assert.equal(none.referenceSource, 'configured');

  // The setting is a strict boolean and persists through the planner; omission preserves it.
  writeConfig({});
  const bad = planDirectoryConfigurationChange({ readReferencesFromInstall: 'yes' }, false);
  assert.equal(bad.ok, false);
  if (bad.ok === false) assert.equal(bad.body.code, 'INVALID_READ_REFERENCES_FROM_INSTALL');
  const turnedOff = planDirectoryConfigurationChange({ readReferencesFromInstall: false }, false);
  assert.ok(turnedOff.ok && turnedOff.nextConfig.readReferencesFromInstall === false, JSON.stringify(turnedOff).slice(0, 400));
  writeConfig({ readReferencesFromInstall: false });
  const preserved = planDirectoryConfigurationChange({ deploySnapshots: true }, false);
  assert.ok(preserved.ok && preserved.nextConfig.readReferencesFromInstall === false, 'omission preserves the saved choice');

  // Background mode (sidecar): a request never waits for the build, and a running deploy pauses it.
  ic.resetInstallCorpusState();
  ic.setInstallCorpusMode('background');
  writeConfig({});
  fs.rmSync(path.join(tmp, 'data', 'install-corpus'), { recursive: true, force: true });
  ic.noteInstallCorpusDeployStart();
  const started = Date.now();
  const whileDeploying = resolveXsdConfig();
  assert.ok(Date.now() - started < 500, 'resolving never blocks on the build');
  assert.equal(whileDeploying.referenceSource, 'configured');
  assert.equal(ic.getInstallCorpusStatus().state, 'waiting-for-deploy', 'no build starts while a deploy is running');
  assert.ok(/deploy/i.test(whileDeploying.referenceNote || ''), whileDeploying.referenceNote);
  assert.ok(!fs.existsSync(path.join(tmp, 'data', 'install-corpus')), 'nothing was written during the deploy');
  ic.noteInstallCorpusDeployEnd();
  const pending = resolveXsdConfig();
  assert.equal(pending.referenceSource, 'configured', 'the first request after the deploy only starts the build');
  assert.ok(['building', 'ready'].includes(ic.getInstallCorpusStatus().state));
  assert.ok(pending.referenceBuild === undefined || pending.referenceBuild.total >= 0);
  let ready = resolveXsdConfig();
  for (let i = 0; i < 100 && ready.referenceSource !== 'install-catalogs'; i++) { await new Promise(r => setTimeout(r, 50)); ready = resolveXsdConfig(); }
  assert.equal(ready.referenceSource, 'install-catalogs', 'the background build finishes and is then used');
  assert.equal(ic.getInstallCorpusStatus().state, 'ready');
  ic.setInstallCorpusMode('sync');

  assert.deepEqual(fs.readdirSync(game).sort(), ['01.cat', '01.dat', 'X4.exe'], 'the install is untouched');
  console.log('install-corpus selftest: ok');
} finally {
  for (const [key, value] of [['X4_CONFIG_DIR', saved.cfg], ['X4_DATA_DIR', saved.data], ['X4_REFERENCE_ROOT', saved.ref], ['X4_GAME_PATH', saved.game]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}
