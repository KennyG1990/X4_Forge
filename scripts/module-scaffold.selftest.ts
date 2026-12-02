#!/usr/bin/env tsx
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Proves module scaffold & registry preflight (`#165`):
 *   1. `--add` creates a new Lua menu module, updates `ui.xml` cleanly (preserving comments
 *      and `<dependency>`), updates `forge.checks.json` `covers`, runs 3 declared Python
 *      registry hooks (gate list, call-site count map, rank table), verifies post-hook
 *      registry consistency, and passes isolated `--run-gates`.
 *   2. Missing hook (`missing-hook-script` AND `missing-hook`) is named in `missingHooks`
 *      during preflight BEFORE any project gate runs (`0` gate executions, `0` source writes).
 *   3. Mid-pipeline hook failure (hook 1 edits staging, hook 2 exits 1) rolls back staging and
 *      leaves the real mod directory byte-for-byte unchanged (`0` partial edits).
 *   4. `--register` adopts an already-authored Lua file without overwriting it, while `--add`
 *      on an existing file refuses cleanly.
 *   5. Read-only `--preflight` detects an unregistered Lua module on disk, names every required
 *      registry and missing hook, and leaves file hashes and mtimes completely untouched.
 *   6. Zero leftover `x4forge-module-stage-*` or `x4forge-validate-gates-*` directories remain
 *      in `os.tmpdir()`.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function writeFile(root: string, rel: string, content: string): void {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function snapshotTree(root: string): Record<string, { size: number; sha256: string; mtimeMs: number }> {
  const out: Record<string, { size: number; sha256: string; mtimeMs: number }> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = path.relative(root, abs).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile()) {
        const bytes = fs.readFileSync(abs);
        const stat = fs.statSync(abs);
        out[rel] = { size: bytes.length, sha256: sha256(bytes), mtimeMs: stat.mtimeMs };
      }
    }
  };
  walk(root);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

function runModuleCli(args: string[], tempDir: string) {
  const tsxBin = path.resolve(process.cwd(), 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
  const script = path.resolve(process.cwd(), 'scripts', 'x4module.ts');
  const env = {
    ...process.env,
    TEMP: tempDir,
    TMP: tempDir,
    TMPDIR: tempDir,
    X4_REFERENCE_ROOT: '',
    X4_XSD_PATH: '',
    X4_FORGE_E2E_MODE: '',
  };
  const cmd = process.platform === 'win32' ? `"${tsxBin}" "${script}" ${args.map(a => `"${a}"`).join(' ')}` : tsxBin;
  return process.platform === 'win32'
    ? spawnSync(cmd, { cwd: process.cwd(), env, encoding: 'utf8', shell: true, windowsHide: true })
    : spawnSync(cmd, [script, ...args], { cwd: process.cwd(), env, encoding: 'utf8', shell: false, windowsHide: true });
}

const CONTENT_XML = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<content id="module_fixture_mod" name="Module Fixture Mod" description="Module scaffold selftest" author="ForgeQA" version="100" date="2026-12-01" save="0" enabled="1" />',
  '',
].join('\n');

const UI_XML = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<addon name="module_fixture_mod">',
  '  <environment type="menus">',
  '    <dependency name="ego_detailmonitor" />',
  '    <!-- keep this ui.xml comment -->',
  '    <file name="ui/addons/module_fixture_mod/core_menu.lua" />',
  '  </environment>',
  '</addon>',
  '',
].join('\n');

const CORE_LUA = [
  'local mod = {}',
  'function mod.init()',
  'end',
  'return mod',
  '',
].join('\n');

const REGISTRIES_MANIFEST = JSON.stringify({
  version: 1,
  rules: [
    {
      id: 'lua-menu-modules',
      glob: 'ui/addons/**/*.lua',
      exclude: ['**/*_test.lua'],
      uiXml: true,
      contentXml: true,
      projectChecks: ['registry-consistency-gate'],
      registries: [
        {
          id: 'gate-list',
          registryFile: 'tools/gate_list.json',
          description: 'Registered Lua module list for project gates',
          mustContain: 'path',
          hook: {
            script: 'tools/register_gate_list.py',
            args: ['--module', '{module}', '--registry', '{registryFile}'],
            timeoutSeconds: 30,
          },
        },
        {
          id: 'call-site-map',
          registryFile: 'tools/call_sites.json',
          description: 'Call-site module count registry',
          mustContain: 'basename',
          hook: {
            script: 'tools/register_call_sites.py',
            args: ['--module', '{module}', '--registry', '{registryFile}'],
            timeoutSeconds: 30,
          },
        },
        {
          id: 'rank-table',
          registryFile: 'tools/rank_table.json',
          description: 'Rank-change table registry',
          mustContain: 'stem',
          hook: {
            script: 'tools/register_rank_table.py',
            args: ['--stem', '{stem}', '--registry', '{registryFile}'],
            timeoutSeconds: 30,
          },
        },
      ],
    },
  ],
}, null, 2) + '\n';

const CHECKS_MANIFEST = JSON.stringify({
  version: 1,
  checks: [
    {
      id: 'registry-consistency-gate',
      script: 'tools/check_registries.py',
      args: [],
      dependencies: [
        'tools/gate_list.json',
        'tools/call_sites.json',
        'tools/rank_table.json',
      ],
      covers: [
        'ui/addons/module_fixture_mod/core_menu.lua',
      ],
      timeoutSeconds: 30,
    },
  ],
}, null, 2) + '\n';

const PY_HOOK_GATE_LIST = [
  'import argparse, json, pathlib',
  'p = argparse.ArgumentParser()',
  'p.add_argument("--module", required=True)',
  'p.add_argument("--registry", required=True)',
  'args = p.parse_args()',
  'reg_path = pathlib.Path(args.registry)',
  'data = json.loads(reg_path.read_text(encoding="utf-8"))',
  'mods = list(data.get("modules", []))',
  'if args.module not in mods:',
  '    mods.append(args.module)',
  'data["modules"] = mods',
  'reg_path.write_text(json.dumps(data, indent=2) + "\\n", encoding="utf-8")',
  '',
].join('\n');

const PY_HOOK_CALL_SITES = [
  'import argparse, json, pathlib',
  'p = argparse.ArgumentParser()',
  'p.add_argument("--module", required=True)',
  'p.add_argument("--registry", required=True)',
  'args = p.parse_args()',
  'base = pathlib.Path(args.module).name',
  'reg_path = pathlib.Path(args.registry)',
  'data = json.loads(reg_path.read_text(encoding="utf-8"))',
  'counts = dict(data.get("counts", {}))',
  'counts[base] = counts.get(base, 0)',
  'data["counts"] = counts',
  'reg_path.write_text(json.dumps(data, indent=2) + "\\n", encoding="utf-8")',
  '',
].join('\n');

const PY_HOOK_RANK_TABLE = [
  'import argparse, json, pathlib',
  'p = argparse.ArgumentParser()',
  'p.add_argument("--stem", required=True)',
  'p.add_argument("--registry", required=True)',
  'args = p.parse_args()',
  'reg_path = pathlib.Path(args.registry)',
  'data = json.loads(reg_path.read_text(encoding="utf-8"))',
  'ranks = list(data.get("entries", []))',
  'if args.stem not in ranks:',
  '    ranks.append(args.stem)',
  'data["entries"] = ranks',
  'reg_path.write_text(json.dumps(data, indent=2) + "\\n", encoding="utf-8")',
  '',
].join('\n');

const PY_GATE_SCRIPT = [
  'import json, os, pathlib, sys',
  'root = pathlib.Path(os.environ.get("FORGE_ARTIFACT_ROOT", "."))',
  'gate_list = set(json.loads(pathlib.Path("tools/gate_list.json").read_text(encoding="utf-8")).get("modules", []))',
  'call_sites = set(json.loads(pathlib.Path("tools/call_sites.json").read_text(encoding="utf-8")).get("counts", {}).keys())',
  'rank_entries = set(json.loads(pathlib.Path("tools/rank_table.json").read_text(encoding="utf-8")).get("entries", []))',
  'lua_files = sorted(p.relative_to(root).as_posix() for p in root.rglob("*.lua") if "ui/addons/" in p.as_posix())',
  'for rel in lua_files:',
  '    base = pathlib.Path(rel).name',
  '    stem = pathlib.Path(rel).stem',
  '    if rel not in gate_list or base not in call_sites or stem not in rank_entries:',
  '        sys.stderr.write(f"unregistered module in gates: {rel}\\n")',
  '        sys.exit(1)',
  'print(f"All {len(lua_files)} Lua modules verified consistent across 3 registries")',
  '',
].join('\n');

function seedFixtureMod(root: string): void {
  writeFile(root, 'content.xml', CONTENT_XML);
  writeFile(root, 'ui.xml', UI_XML);
  writeFile(root, 'ui/addons/module_fixture_mod/core_menu.lua', CORE_LUA);
  writeFile(root, 'forge.registries.json', REGISTRIES_MANIFEST);
  writeFile(root, 'forge.checks.json', CHECKS_MANIFEST);
  writeFile(root, 'tools/gate_list.json', JSON.stringify({ modules: ['ui/addons/module_fixture_mod/core_menu.lua'] }, null, 2) + '\n');
  writeFile(root, 'tools/call_sites.json', JSON.stringify({ counts: { 'core_menu.lua': 0 } }, null, 2) + '\n');
  writeFile(root, 'tools/rank_table.json', JSON.stringify({ entries: ['core_menu'] }, null, 2) + '\n');
  writeFile(root, 'tools/register_gate_list.py', PY_HOOK_GATE_LIST);
  writeFile(root, 'tools/register_call_sites.py', PY_HOOK_CALL_SITES);
  writeFile(root, 'tools/register_rank_table.py', PY_HOOK_RANK_TABLE);
  writeFile(root, 'tools/check_registries.py', PY_GATE_SCRIPT);
}

const tempParent = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'x4forge-module-selftest-')));
try {
  // 1. Happy path: --add creates starter Lua, preserves ui.xml comments/dependency, updates forge.checks.json, runs 3 hooks, passes --run-gates
  {
    const modDir = path.join(tempParent, 'case1-add');
    const cliTemp = path.join(tempParent, 'tmp1');
    fs.mkdirSync(cliTemp, { recursive: true });
    seedFixtureMod(modDir);

    const res = runModuleCli([modDir, '--add', 'ui/addons/module_fixture_mod/fleet_panel.lua', '--run-gates', '--json'], cliTemp);
    assert.equal(res.status, 0, `case1 exit ${res.status}: stderr=${res.stderr} stdout=${res.stdout}`);
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean;
      hookResults: Array<{ registryId: string; ok: boolean }>;
      preflightAfter: { consistent: boolean };
      gates: { status: string; passedCount: number; plannedCount: number };
      committedFiles: Array<{ path: string; action: string }>;
    };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.hookResults.length, 3);
    assert.equal(parsed.hookResults.every(h => h.ok), true);
    assert.equal(parsed.preflightAfter.consistent, true);
    assert.equal(parsed.gates.status, 'passed');
    assert.equal(parsed.gates.passedCount, 1);

    const nextUi = fs.readFileSync(path.join(modDir, 'ui.xml'), 'utf8');
    assert.ok(nextUi.includes('<!-- keep this ui.xml comment -->'), 'ui.xml comment lost');
    assert.ok(nextUi.includes('<dependency name="ego_detailmonitor" />'), 'ui.xml dependency lost');
    assert.ok(nextUi.includes('<file name="ui/addons/module_fixture_mod/fleet_panel.lua" />'), 'new Lua missing from ui.xml');

    const gateList = JSON.parse(fs.readFileSync(path.join(modDir, 'tools/gate_list.json'), 'utf8')) as { modules: string[] };
    const callSites = JSON.parse(fs.readFileSync(path.join(modDir, 'tools/call_sites.json'), 'utf8')) as { counts: Record<string, number> };
    const rankTable = JSON.parse(fs.readFileSync(path.join(modDir, 'tools/rank_table.json'), 'utf8')) as { entries: string[] };
    const checksJson = JSON.parse(fs.readFileSync(path.join(modDir, 'forge.checks.json'), 'utf8')) as { checks: Array<{ covers: string[] }> };
    assert.ok(gateList.modules.includes('ui/addons/module_fixture_mod/fleet_panel.lua'));
    assert.ok(Object.hasOwn(callSites.counts, 'fleet_panel.lua'));
    assert.ok(rankTable.entries.includes('fleet_panel'));
    assert.ok(checksJson.checks[0].covers.includes('ui/addons/module_fixture_mod/fleet_panel.lua'));
    assert.ok(fs.existsSync(path.join(modDir, 'ui/addons/module_fixture_mod/fleet_panel.lua')));
  }

  // 2. Missing hook AND missing hook script: named in missingHooks BEFORE any gate runs (0 gate runs, 0 source edits)
  {
    const modDir = path.join(tempParent, 'case2-missing-hook');
    const cliTemp = path.join(tempParent, 'tmp2');
    const sentinel = path.join(tempParent, 'gate-ran-sentinel.txt');
    fs.mkdirSync(cliTemp, { recursive: true });
    seedFixtureMod(modDir);

    // Delete register_call_sites.py (missing-hook-script) AND declare a registry without a hook (missing-hook)
    fs.unlinkSync(path.join(modDir, 'tools/register_call_sites.py'));
    const updatedManifest = JSON.parse(REGISTRIES_MANIFEST) as {
      version: number;
      rules: Array<{ registries: Array<Record<string, unknown>> }>;
    };
    updatedManifest.rules[0].registries.push({
      id: 'no-hook-registry',
      registryFile: 'tools/no_hook_registry.txt',
      mustContain: 'path',
    });
    writeFile(modDir, 'tools/no_hook_registry.txt', 'ui/addons/module_fixture_mod/core_menu.lua\n');
    writeFile(modDir, 'forge.registries.json', JSON.stringify(updatedManifest, null, 2) + '\n');
    writeFile(modDir, 'tools/check_registries.py', [
      'import pathlib, sys',
      `pathlib.Path(${JSON.stringify(sentinel)}).write_text("GATE_RAN", encoding="utf-8")`,
      'sys.exit(0)',
      '',
    ].join('\n'));

    const before = snapshotTree(modDir);
    const res = runModuleCli([modDir, '--add', 'ui/addons/module_fixture_mod/new_tab.lua', '--run-gates', '--json'], cliTemp);
    assert.equal(res.status, 1, `expected exit 1 on missing hooks, got ${res.status}`);
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean;
      stage: string;
      missingHooks: Array<{ registryId: string; reason: string; hookScript?: string }>;
    };
    assert.equal(parsed.ok, false);
    assert.equal(parsed.stage, 'preflight');
    assert.ok(parsed.missingHooks.some(m => m.registryId === 'call-site-map' && m.reason === 'missing-hook-script'));
    assert.ok(parsed.missingHooks.some(m => m.registryId === 'no-hook-registry' && m.reason === 'missing-hook'));
    assert.equal(fs.existsSync(sentinel), false, 'Project gate executed despite missing hook in preflight!');
    assert.deepEqual(snapshotTree(modDir), before, 'Mod directory mutated despite preflight failure');
  }

  // 3. Mid-pipeline hook failure leaves the real mod directory 100% untouched (0 partial registry edits)
  {
    const modDir = path.join(tempParent, 'case3-rollback');
    const cliTemp = path.join(tempParent, 'tmp3');
    fs.mkdirSync(cliTemp, { recursive: true });
    seedFixtureMod(modDir);
    writeFile(modDir, 'tools/register_rank_table.py', 'import sys\nsys.stderr.write("boom in rank table\\n")\nsys.exit(3)\n');

    const before = snapshotTree(modDir);
    const res = runModuleCli([modDir, '--add', 'ui/addons/module_fixture_mod/broken_module.lua', '--json'], cliTemp);
    assert.equal(res.status, 1, `expected exit 1 on hook failure, got ${res.status}`);
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean;
      stage: string;
      hookResults: Array<{ registryId: string; ok: boolean; exitCode: number }>;
    };
    assert.equal(parsed.ok, false);
    assert.equal(parsed.stage, 'hook');
    assert.equal(parsed.hookResults.some(h => h.registryId === 'gate-list' && h.ok), true);
    assert.equal(parsed.hookResults.some(h => h.registryId === 'rank-table' && !h.ok && h.exitCode === 3), true);
    assert.deepEqual(snapshotTree(modDir), before, 'Mid-pipeline hook failure mutated real mod directory');
  }

  // 4. --register adopts an existing Lua file without overwriting its custom content, while --add rejects existing file
  {
    const modDir = path.join(tempParent, 'case4-register');
    const cliTemp = path.join(tempParent, 'tmp4');
    fs.mkdirSync(cliTemp, { recursive: true });
    seedFixtureMod(modDir);
    const customLua = '-- authored manually\nlocal custom = { marker = 42 }\nreturn custom\n';
    writeFile(modDir, 'ui/addons/module_fixture_mod/handwritten.lua', customLua);

    const addRefusal = runModuleCli([modDir, '--add', 'ui/addons/module_fixture_mod/handwritten.lua', '--json'], cliTemp);
    assert.equal(addRefusal.status, 1, '--add should refuse an already-existing file');
    assert.equal(fs.readFileSync(path.join(modDir, 'ui/addons/module_fixture_mod/handwritten.lua'), 'utf8'), customLua);

    const regOk = runModuleCli([modDir, '--register', 'ui/addons/module_fixture_mod/handwritten.lua', '--run-gates', '--json'], cliTemp);
    assert.equal(regOk.status, 0, `--register failed: stderr=${regOk.stderr} stdout=${regOk.stdout}`);
    assert.equal(fs.readFileSync(path.join(modDir, 'ui/addons/module_fixture_mod/handwritten.lua'), 'utf8'), customLua);
    const gateList = JSON.parse(fs.readFileSync(path.join(modDir, 'tools/gate_list.json'), 'utf8')) as { modules: string[] };
    assert.ok(gateList.modules.includes('ui/addons/module_fixture_mod/handwritten.lua'));
  }

  // 5. Read-only --preflight detects an unregistered Lua module on disk, names all registries & missing hook, zero mutations
  {
    const modDir = path.join(tempParent, 'case5-preflight');
    const cliTemp = path.join(tempParent, 'tmp5');
    fs.mkdirSync(cliTemp, { recursive: true });
    seedFixtureMod(modDir);
    writeFile(modDir, 'ui/addons/module_fixture_mod/unregistered_menu.lua', CORE_LUA);
    fs.unlinkSync(path.join(modDir, 'tools/register_rank_table.py'));

    const before = snapshotTree(modDir);
    const res = runModuleCli([modDir, '--preflight', '--json'], cliTemp);
    assert.equal(res.status, 1, 'expected exit 1 on inconsistent preflight');
    const parsed = JSON.parse(res.stdout) as {
      consistent: boolean;
      requirements: Array<{ modulePath: string; registryId: string; status: string }>;
      missingHooks: Array<{ registryId: string; reason: string }>;
    };
    assert.equal(parsed.consistent, false);
    const forUnreg = parsed.requirements.filter(r => r.modulePath === 'ui/addons/module_fixture_mod/unregistered_menu.lua');
    for (const expectedId of ['ui.xml', 'forge.checks:registry-consistency-gate', 'gate-list', 'call-site-map', 'rank-table']) {
      assert.ok(forUnreg.some(r => r.registryId === expectedId && r.status === 'missing-entry'),
        `expected missing-entry for ${expectedId}, got ${JSON.stringify(forUnreg)}`);
    }
    assert.ok(parsed.missingHooks.some(m => m.registryId === 'rank-table' && m.reason === 'missing-hook-script'));
    assert.deepEqual(snapshotTree(modDir), before, 'Read-only --preflight mutated mod tree');
  }

  // 6. Zero leftover x4forge-module-stage-* or x4forge-validate-gates-* temp directories inside cli temp dirs
  {
    for (const sub of ['tmp1', 'tmp2', 'tmp3', 'tmp4', 'tmp5']) {
      const entries = fs.readdirSync(path.join(tempParent, sub));
      const leaked = entries.filter(e => e.startsWith('x4forge-module-stage-') || e.startsWith('x4forge-validate-gates-'));
      assert.deepEqual(leaked, [], `Leaked staging/gate temp directories in ${sub}: ${leaked.join(', ')}`);
    }
  }

  console.log('Module scaffold & registry preflight selftest: 6/6 checks PASS (--add + 3 hooks + gates, missing-hook preflight gate guard, rollback on hook fail, --register existing file, read-only --preflight, clean temp cleanup)');
} finally {
  fs.rmSync(tempParent, { recursive: true, force: true });
}
