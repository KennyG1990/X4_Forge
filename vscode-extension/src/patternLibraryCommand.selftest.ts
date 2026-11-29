/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from "node:assert/strict";
import {
  buildPatternRecordPayload,
  defaultIntentSignature,
  inferPatternDomainFromEditor,
  slugifyPatternId,
} from "./patternLibraryCommand";

function run(): void {
  // Domain inference checks across all 6 supported X4 domains
  assert.equal(inferPatternDomainFromEditor("C:\\mod\\ui\\menu.lua", "lua", "local x = 1"), "lua");
  assert.equal(inferPatternDomainFromEditor("C:\\mod\\untitled", "lua", "return {}"), "lua");
  assert.equal(inferPatternDomainFromEditor("G:\\mod\\aiscripts\\trade.find.xml", "xml", "<actions/>"), "aiscript");
  assert.equal(inferPatternDomainFromEditor("G:\\mod\\snippet.xml", "xml", "<aiscript name=\"x\"/>"), "aiscript");
  assert.equal(inferPatternDomainFromEditor("G:\\mod\\libraries\\wares.xml", "xml", "<ware id=\"w\"/>"), "wares");
  assert.equal(inferPatternDomainFromEditor("G:\\mod\\any.xml", "xml", "<wares><ware id=\"w\"/></wares>"), "wares");
  assert.equal(inferPatternDomainFromEditor("G:\\mod\\libraries\\jobs.xml", "xml", "<job id=\"j\"/>"), "jobs");
  assert.equal(inferPatternDomainFromEditor("G:\\mod\\any.xml", "xml", "<jobs><job id=\"j\"/></jobs>"), "jobs");
  assert.equal(inferPatternDomainFromEditor("G:\\mod\\extensions\\patch.xml", "xml", "<diff><replace sel=\"/x\">1</replace></diff>"), "xmlpatch");
  assert.equal(inferPatternDomainFromEditor("G:\\mod\\md\\setup.xml", "xml", "<cue name=\"Init\"/>"), "md");

  // Slugification + default intent signature
  assert.equal(slugifyPatternId("  Kill Capture Group (v2)! "), "kill_capture_group_v2");
  assert.equal(slugifyPatternId("...---"), "custom_pattern");
  assert.equal(defaultIntentSignature("lua", "Menu Registration!"), "lua.custom.menu_registration");

  // Positive payload build
  const built = buildPatternRecordPayload({
    id: "safe_listener",
    domain: "md",
    title: "Safe Kill Listener",
    intentSignature: "md.custom.safe_listener",
    snippetBody: "<cue name=\"Safe_Kill\"/>",
    rationale: "Avoid polling player target.",
    filePath: "G:\\mod\\md\\kill.xml",
    languageId: "xml",
  });
  assert.equal(built.ok, true);
  if (built.ok) {
    assert.equal(built.payload.id, "safe_listener");
    assert.equal(built.payload.domain, "md");
    assert.deepEqual(built.payload.provenance, { source: "vscode-extension", file: "kill.xml" });
    assert.equal(built.payload.rationale, "Avoid polling player target.");
  }

  // Negative validations
  const emptyBody = buildPatternRecordPayload({
    id: "ok_id",
    domain: "md",
    title: "Empty",
    intentSignature: "md.custom.empty",
    snippetBody: "   \r\n ",
  });
  assert.equal(emptyBody.ok, false);

  const badId = buildPatternRecordPayload({
    id: "bad id with spaces!",
    domain: "md",
    title: "Bad ID",
    intentSignature: "md.custom.bad",
    snippetBody: "<cue name=\"X\"/>",
  });
  assert.equal(badId.ok, false);

  const tooLarge = buildPatternRecordPayload({
    id: "huge_id",
    domain: "md",
    title: "Huge",
    intentSignature: "md.custom.huge",
    snippetBody: "x".repeat(65_537),
  });
  assert.equal(tooLarge.ok, false);

  console.log("patternLibraryCommand selftest PASS | domains=6 | checks=all");
}

run();
