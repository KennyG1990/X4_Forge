#!/usr/bin/env node
/**
 * Deterministic isolated selftest for #169 automatic vanilla & <dependency> t-file page inheritance:
 *  1. Unpacked reference vanilla t/ inheritance for mod-owned pages without leaking missing IDs.
 *  2. Declared sibling <dependency id="..."/> loose t/ inheritance across custom folder names.
 *  3. Undeclared sibling extension t/ pages NEVER leak into an unrelated mod.
 *  4. Packed .cat/.dat <dependency id="..."/> extension t/ inheritance under game/extensions/.
 *  5. Base-game numbered .cat/.dat inheritance NEVER leaks undeclared packed extensions.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeCatDatCatalogs } from "../src/lib/x4CatDat";
import { loadProjectFromDisk, runProjectValidation } from "../src/server/projectValidation";

function writeFile(target: string, content: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
}

function main(): void {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "x4-localisation-deps-"));
  const savedRef = process.env.X4_REFERENCE_ROOT;
  const savedCfg = process.env.X4_CONFIG_DIR;
  const savedState = process.env.X4_STATE_DIR;
  const savedGame = process.env.X4_GAME_PATH;
  const checks: string[] = [];
  const pass = (name: string) => {
    checks.push(name);
    console.log(`PASS ${name}`);
  };

  try {
    const cfgDir = path.join(scratch, "cfg");
    const stateDir = path.join(scratch, "state");
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    process.env.X4_CONFIG_DIR = cfgDir;
    process.env.X4_STATE_DIR = stateDir;
    delete process.env.X4_GAME_PATH;

    // 1. Unpacked vanilla t/ inheritance
    const refRoot = path.join(scratch, "unpacked-ref");
    writeFile(
      path.join(refRoot, "t", "0001-l044.xml"),
      `<language id="44"><page id="20101"><t id="10101">Argon Behemoth</t></page></language>`,
    );
    writeFile(path.join(cfgDir, "config.json"), JSON.stringify({ x4ReferenceRoot: refRoot }));
    process.env.X4_REFERENCE_ROOT = refRoot;

    const vanillaResult = runProjectValidation({
      id: "vanilla_extend_mod",
      name: "Vanilla Extend Mod",
      files: [
        { path: "content.xml", kind: "content", content: `<content id="vanilla_extend_mod" name="Vanilla Extend" author="QA" version="100" save="0" date="2026-12-01" description="QA"/>` },
        { path: "t/0001-l044.xml", kind: "t", content: `<language id="44"><page id="20101"><t id="990101">Custom Corvette</t></page></language>` },
        { path: "md/check.xml", kind: "md", content: `<mdscript name="VanillaExt">\n  <cues>\n    <cue name="C">\n      <actions>\n        <set_value name="$v" exact="{20101,10101}"/>\n        <set_value name="$m" exact="{20101,990101}"/>\n        <set_value name="$bad" exact="{20101,990102}"/>\n      </actions>\n    </cue>\n  </cues>\n</mdscript>` },
      ],
    });
    assert.deepEqual(
      vanillaResult.tFileRefs.findings.map(f => f.id),
      ["990102"],
      `Expected only {20101,990102} flagged, got ${JSON.stringify(vanillaResult.tFileRefs.findings)}`,
    );
    assert(vanillaResult.tFileRefs.findings[0]?.line === 7 && (vanillaResult.tFileRefs.findings[0]?.column ?? 0) > 1);
    pass("vanilla_unpacked_page_inheritance");

    // 2 & 3. Declared sibling <dependency> loose t/ with non-matching folder name vs undeclared sibling mod
    const modsRoot = path.join(scratch, "mods");
    writeFile(
      path.join(modsRoot, "custom_folder_alpha", "content.xml"),
      `<content id="dep_alpha" name="Alpha Dep" author="QA" version="100" save="0" date="2026-12-01" description="Alpha"/>`,
    );
    writeFile(
      path.join(modsRoot, "custom_folder_alpha", "t", "0001-l044.xml"),
      `<language id="44"><page id="55001"><t id="1">Base Entry</t></page></language>`,
    );
    writeFile(
      path.join(modsRoot, "unrelated_beta", "content.xml"),
      `<content id="other_beta" name="Beta" author="QA" version="100" save="0" date="2026-12-01" description="Beta"/>`,
    );
    writeFile(
      path.join(modsRoot, "unrelated_beta", "t", "0001-l044.xml"),
      `<language id="44"><page id="55001"><t id="3">Should Not Leak</t></page></language>`,
    );

    const addonDir = path.join(modsRoot, "my_addon");
    writeFile(
      path.join(addonDir, "content.xml"),
      `<content id="my_addon" name="My Addon" author="QA" version="100" save="0" date="2026-12-01" description="Addon"><dependency id="dep_alpha"/></content>`,
    );
    writeFile(
      path.join(addonDir, "t", "0001-l044.xml"),
      `<language id="44"><page id="55001"><t id="2">Addon Entry</t></page></language>`,
    );
    writeFile(
      path.join(addonDir, "md", "addon.xml"),
      `<mdscript name="Addon">\n  <cues>\n    <cue name="C">\n      <actions>\n        <set_value name="$a" exact="{55001,1}"/>\n        <set_value name="$b" exact="{55001,2}"/>\n        <set_value name="$c" exact="{55001,3}"/>\n      </actions>\n    </cue>\n  </cues>\n</mdscript>`,
    );
    const loadedAddon = loadProjectFromDisk(addonDir);
    const depResult = runProjectValidation(loadedAddon.project, { sourceRoot: loadedAddon.root });
    assert.deepEqual(
      depResult.tFileRefs.findings.map(f => f.id),
      ["3"],
      `Expected only {55001,3} flagged (dep_alpha inherited, unrelated_beta excluded), got ${JSON.stringify(depResult.tFileRefs.findings)}`,
    );
    pass("declared_sibling_dependency_loose_tfile_and_custom_folder_id");
    pass("undeclared_sibling_mod_never_leaks");

    // 4 & 5. Packed .cat/.dat <dependency> & base game numbered .cat without leaking undeclared extensions
    const gameDir = path.join(scratch, "game");
    const absentRef = path.join(scratch, "absent-ref");
    writeFile(path.join(cfgDir, "config.json"), JSON.stringify({
      x4GamePath: gameDir,
      x4ReferenceRoot: absentRef,
      readReferencesFromInstall: false,
    }));
    process.env.X4_REFERENCE_ROOT = absentRef;

    const baseXml = `<language id="44"><page id="77001"><t id="1">Vanilla Packed</t></page></language>`;
    const basePack = writeCatDatCatalogs(
      [{ name: "t/0001-l044.xml", content: baseXml, size: Buffer.byteLength(baseXml, "utf8") }],
      gameDir,
      { baseName: "01" },
    );
    assert(basePack.ok, `Expected base pack ok: ${basePack.errors.join("; ")}`);
    // Rename base archive from 01_01.* to 01.* matching X4's real layout.
    fs.renameSync(path.join(gameDir, "01_01.cat"), path.join(gameDir, "01.cat"));
    fs.renameSync(path.join(gameDir, "01_01.dat"), path.join(gameDir, "01.dat"));

    const depPackedDir = path.join(gameDir, "extensions", "dep_packed");
    writeFile(
      path.join(depPackedDir, "content.xml"),
      `<content id="dep_packed" name="Dep Packed" author="QA" version="100" save="0" date="2026-12-01" description="Packed"/>`,
    );
    const depPackedXml = `<language id="44"><page id="66001"><t id="10">Packed Dep Text</t></page></language>`;
    const depPack = writeCatDatCatalogs(
      [{ name: "t/0001-l044.xml", content: depPackedXml, size: Buffer.byteLength(depPackedXml, "utf8") }],
      depPackedDir,
      { baseName: "ext" },
    );
    assert(depPack.ok, `Expected ext pack ok: ${depPack.errors.join("; ")}`);

    const undeclaredPackedDir = path.join(gameDir, "extensions", "undeclared_ext");
    writeFile(
      path.join(undeclaredPackedDir, "content.xml"),
      `<content id="undeclared_ext" name="Undeclared" author="QA" version="100" save="0" date="2026-12-01" description="Undeclared"/>`,
    );
    const undeclaredXml = `<language id="44"><page id="77001"><t id="2">Undeclared Leak</t></page></language>`;
    const undeclaredPack = writeCatDatCatalogs(
      [{ name: "t/0001-l044.xml", content: undeclaredXml, size: Buffer.byteLength(undeclaredXml, "utf8") }],
      undeclaredPackedDir,
      { baseName: "ext" },
    );
    assert(undeclaredPack.ok, `Expected undeclared ext pack ok: ${undeclaredPack.errors.join("; ")}`);

    const packedConsumer = runProjectValidation({
      id: "consumer_packed_dep",
      name: "Consumer Packed Dep",
      files: [
        { path: "content.xml", kind: "content", content: `<content id="consumer_packed_dep" name="Consumer" author="QA" version="100" save="0" date="2026-12-01" description="QA"><dependency id="dep_packed"/></content>` },
        { path: "t/0001-l044.xml", kind: "t", content: `<language id="44"><page id="66001"><t id="20">Own</t></page></language>` },
        { path: "md/use.xml", kind: "md", content: `<mdscript name="Use"><cues><cue name="C"><actions><set_value name="$ok" exact="{66001,10}"/><set_value name="$own" exact="{66001,20}"/><set_value name="$miss" exact="{66001,99}"/></actions></cue></cues></mdscript>` },
      ],
    });
    assert.deepEqual(
      packedConsumer.tFileRefs.findings.map(f => f.id),
      ["99"],
      `Expected only {66001,99} flagged with packed dep inheritance, got ${JSON.stringify(packedConsumer.tFileRefs.findings)}`,
    );
    pass("packed_cat_dat_dependency_inheritance");

    const baseLeakCheck = runProjectValidation({
      id: "consumer_base_only",
      name: "Consumer Base Only",
      files: [
        { path: "content.xml", kind: "content", content: `<content id="consumer_base_only" name="Base Only" author="QA" version="100" save="0" date="2026-12-01" description="QA"/>` },
        { path: "t/0001-l044.xml", kind: "t", content: `<language id="44"><page id="77001"><t id="3">Own</t></page></language>` },
        { path: "md/base.xml", kind: "md", content: `<mdscript name="Base"><cues><cue name="C"><actions><set_value name="$v" exact="{77001,1}"/><set_value name="$leak" exact="{77001,2}"/></actions></cue></cues></mdscript>` },
      ],
    });
    assert.deepEqual(
      baseLeakCheck.tFileRefs.findings.map(f => f.id),
      ["2"],
      `Expected {77001,1} inherited from 01.cat and {77001,2} from undeclared ext flagged, got ${JSON.stringify(baseLeakCheck.tFileRefs.findings)}`,
    );
    pass("base_game_packed_cat_never_leaks_undeclared_extensions");

    console.log(`[localisation-dependency-inheritance-selftest] PASS (${checks.length}/5: ${checks.join(", ")})`);
  } finally {
    if (savedRef === undefined) delete process.env.X4_REFERENCE_ROOT; else process.env.X4_REFERENCE_ROOT = savedRef;
    if (savedCfg === undefined) delete process.env.X4_CONFIG_DIR; else process.env.X4_CONFIG_DIR = savedCfg;
    if (savedState === undefined) delete process.env.X4_STATE_DIR; else process.env.X4_STATE_DIR = savedState;
    if (savedGame === undefined) delete process.env.X4_GAME_PATH; else process.env.X4_GAME_PATH = savedGame;
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

main();
