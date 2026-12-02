/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pure X4 version migration advisor & deterministic repair preview engine (#157 gap #3).
 * Zero Node built-in imports — safe in both browser and CLI contexts.
 */

import { DOMParser } from "@xmldom/xmldom";
import {
  lintMigration,
  MIGRATION_RULES,
  type MigrationChangeClass,
  type MigrationFinding,
  type MigrationRule,
} from "./migrationLint";
import { fnvHash } from "./workspaceIdentity";

export interface MigrationManifestSummary {
  present: boolean;
  modId: string | null;
  name: string | null;
  version: string | null;
  date: string | null;
  dependencies: Array<{ id: string; version?: string; optional: boolean }>;
}

export interface MigrationRepairLineChange {
  line: number;
  before: string;
  after: string;
}

export interface PlannedMigrationRepair {
  filePath: string;
  ruleIds: string[];
  replacementsApplied: number;
  updatedContent: string;
  lineChanges: MigrationRepairLineChange[];
}

export interface RefusedMigrationRepair {
  filePath: string;
  ruleId: string;
  version: string;
  match: string;
  changeClass: MigrationChangeClass;
  count: number;
  reason: string;
}

export interface MigrationRepairPlan {
  repairs: PlannedMigrationRepair[];
  refused: RefusedMigrationRepair[];
  summary: {
    repairableFiles: number;
    totalReplacements: number;
    refusedFindings: number;
  };
}

export interface MigrationDiffBreakage {
  filePath: string;
  severity: "error" | "warning" | "info";
  code: string;
  message: string;
  selector?: string;
  line?: number;
}

export interface MigrationSchemaBreakage {
  filePath?: string;
  severity: "error" | "warning" | "info";
  code?: string;
  message: string;
  line?: number;
}

export interface MigrationScriptPropertyBreakage {
  filePath: string;
  chain: string;
  message: string;
  line: number;
  column: number;
}

export interface MigrationAdvisorReport {
  schemaVersion: "x4forge.migration-advisor.v1";
  targetGameVersion: "9.00";
  manifest: MigrationManifestSummary;
  migrationFindings: MigrationFinding[];
  diffBreakages: MigrationDiffBreakage[];
  schemaBreakages: MigrationSchemaBreakage[];
  scriptPropertyBreakages: MigrationScriptPropertyBreakage[];
  repairPlan: MigrationRepairPlan;
  coverage: {
    breakingRulesChecked: boolean;
    targetXsdChecked: boolean;
    effectiveDiffsChecked: boolean;
    scriptPropertiesChecked: boolean;
    notes: string[];
  };
  summary: {
    totalBreakages: number;
    breakingRuleHits: number;
    diffBreakageCount: number;
    schemaBreakageCount: number;
    scriptPropertyBreakageCount: number;
    repairableFiles: number;
    refusedFindings: number;
  };
  manifestHash: string;
}

export function inspectManifestMigration(contentXml: string | undefined): MigrationManifestSummary {
  if (!contentXml || !contentXml.trim()) {
    return { present: false, modId: null, name: null, version: null, date: null, dependencies: [] };
  }
  const normalized = contentXml.replace(/^\uFEFF/, "");
  let root: Element | null = null;
  try {
    const doc = new DOMParser({ onError: () => { /* tolerate */ } }).parseFromString(normalized, "text/xml") as unknown as Document;
    root = doc?.documentElement ?? null;
  } catch {
    root = null;
  }
  if (!root || root.nodeName !== "content") {
    return { present: true, modId: null, name: null, version: null, date: null, dependencies: [] };
  }
  const dependencies: Array<{ id: string; version?: string; optional: boolean }> = [];
  const depNodes = root.getElementsByTagName("dependency");
  for (let i = 0; i < depNodes.length; i++) {
    const dep = depNodes[i];
    const id = dep.getAttribute("id")?.trim();
    if (!id) continue;
    const version = dep.getAttribute("version")?.trim();
    const optional = /^(?:true|1)$/i.test(dep.getAttribute("optional") ?? "");
    dependencies.push({ id, ...(version ? { version } : {}), optional });
  }
  return {
    present: true,
    modId: root.getAttribute("id")?.trim() || null,
    name: root.getAttribute("name")?.trim() || null,
    version: root.getAttribute("version")?.trim() || null,
    date: root.getAttribute("date")?.trim() || null,
    dependencies,
  };
}

function replacePropertyTokenInValue(
  rawValue: string,
  fromName: string,
  toName: string,
): { value: string; count: number } {
  const lowerValue = rawValue.toLowerCase();
  const needle = `.${fromName.toLowerCase()}`;
  let idx = lowerValue.indexOf(needle);
  if (idx === -1) return { value: rawValue, count: 0 };
  let out = "";
  let cursor = 0;
  let count = 0;
  while (idx !== -1) {
    const prev = idx > 0 ? lowerValue[idx - 1] : "";
    const afterIdx = idx + needle.length;
    const next = afterIdx < lowerValue.length ? lowerValue[afterIdx] : "";
    const validBoundary = prev !== "." && !/[a-z0-9_]/.test(next);
    if (validBoundary) {
      out += rawValue.slice(cursor, idx) + `.${toName}`;
      cursor = afterIdx;
      count++;
    }
    idx = lowerValue.indexOf(needle, idx + 1);
  }
  if (count === 0) return { value: rawValue, count: 0 };
  out += rawValue.slice(cursor);
  return { value: out, count };
}

/**
 * Rewrites ONLY quoted attribute values inside live start/empty XML elements, passing comments,
 * CDATA sections, processing instructions, DOCTYPE/declarations, and text content through verbatim.
 */
function rewriteLiveXmlAttributeValues(
  xmlText: string,
  transformAttrValue: (rawValue: string) => { value: string; count: number },
): { content: string; count: number } {
  let out = "";
  let cursor = 0;
  let totalReplacements = 0;
  const len = xmlText.length;

  let i = 0;
  while (i < len) {
    if (xmlText[i] !== "<") {
      i++;
      continue;
    }
    if (xmlText.startsWith("<!--", i)) {
      const end = xmlText.indexOf("-->", i + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (xmlText.startsWith("<![CDATA[", i)) {
      const end = xmlText.indexOf("]]>", i + 9);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (xmlText.startsWith("<?", i)) {
      const end = xmlText.indexOf("?>", i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (xmlText.startsWith("</", i) || xmlText.startsWith("<!", i)) {
      const end = xmlText.indexOf(">", i + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }

    // Start or empty tag: scan attributes inside `<...>`
    let j = i + 1;
    while (j < len && xmlText[j] !== ">") {
      const ch = xmlText[j];
      if (ch === '"' || ch === "'") {
        const quote = ch;
        const valStart = j + 1;
        const valEnd = xmlText.indexOf(quote, valStart);
        if (valEnd === -1) {
          j = len;
          break;
        }
        const rawVal = xmlText.slice(valStart, valEnd);
        const rewritten = transformAttrValue(rawVal);
        if (rewritten.count > 0) {
          out += xmlText.slice(cursor, valStart) + rewritten.value;
          cursor = valEnd;
          totalReplacements += rewritten.count;
        }
        j = valEnd + 1;
      } else {
        j++;
      }
    }
    i = j < len ? j + 1 : len;
  }

  if (totalReplacements === 0) return { content: xmlText, count: 0 };
  out += xmlText.slice(cursor);
  return { content: out, count: totalReplacements };
}

function parsesWithoutFatalXmlError(xmlText: string): boolean {
  const normalized = xmlText.replace(/^\uFEFF/, "");
  let fatal = false;
  try {
    const doc = new DOMParser({
      onError: (level: string) => {
        if (level === "fatalError") fatal = true;
      },
    }).parseFromString(normalized, "text/xml") as unknown as Document;
    return !fatal && Boolean(doc?.documentElement);
  } catch {
    return false;
  }
}

function computeLineChanges(beforeText: string, afterText: string): MigrationRepairLineChange[] {
  const beforeLines = beforeText.replace(/\r\n/g, "\n").split("\n");
  const afterLines = afterText.replace(/\r\n/g, "\n").split("\n");
  const changes: MigrationRepairLineChange[] = [];
  const limit = Math.min(beforeLines.length, afterLines.length);
  for (let i = 0; i < limit; i++) {
    if (beforeLines[i] !== afterLines[i]) {
      changes.push({ line: i + 1, before: beforeLines[i], after: afterLines[i] });
    }
  }
  return changes;
}

export function previewMigrationRepairs(
  files: ReadonlyArray<{ path: string; content: string }>,
  rules: readonly MigrationRule[] = MIGRATION_RULES,
): MigrationRepairPlan {
  const ruleById = new Map(rules.map(r => [r.id, r]));
  const fileMap = new Map(files.map(f => [f.path, f.content]));
  const lint = lintMigration({ files, rules });

  const mechanicalByFile = new Map<string, MigrationFinding[]>();
  const refused: RefusedMigrationRepair[] = [];

  for (const finding of lint.findings) {
    const rule = ruleById.get(finding.ruleId);
    if (finding.changeClass !== "mechanical_rename" || !rule?.replacement || finding.kind !== "deprecated_property") {
      refused.push({
        filePath: finding.filePath,
        ruleId: finding.ruleId,
        version: finding.version,
        match: finding.match,
        changeClass: finding.changeClass,
        count: finding.count,
        reason: `Refused automatic rewrite for "${finding.match}" (${finding.changeClass}): review migration guidance manually.`,
      });
      continue;
    }
    const list = mechanicalByFile.get(finding.filePath) ?? [];
    list.push(finding);
    mechanicalByFile.set(finding.filePath, list);
  }

  const repairs: PlannedMigrationRepair[] = [];
  for (const [filePath, findings] of [...mechanicalByFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const original = fileMap.get(filePath);
    if (typeof original !== "string") continue;

    const activeRules = findings
      .map(f => ruleById.get(f.ruleId))
      .filter((r): r is MigrationRule => Boolean(r && r.replacement));
    if (!activeRules.length) continue;

    const rewritten = rewriteLiveXmlAttributeValues(original, rawVal => {
      let current = rawVal;
      let count = 0;
      for (const r of activeRules) {
        const res = replacePropertyTokenInValue(current, r.match, r.replacement!);
        current = res.value;
        count += res.count;
      }
      return { value: current, count };
    });

    if (rewritten.count === 0) {
      for (const f of findings) {
        refused.push({
          filePath,
          ruleId: f.ruleId,
          version: f.version,
          match: f.match,
          changeClass: f.changeClass,
          count: f.count,
          reason: `Detected outside quotable attribute literal; refused unsafe rewrite for "${f.match}".`,
        });
      }
      continue;
    }

    const validXml = parsesWithoutFatalXmlError(rewritten.content);
    const recheck = lintMigration({
      files: [{ path: filePath, content: rewritten.content }],
      rules: activeRules,
    });
    if (!validXml || recheck.findings.length > 0) {
      for (const f of findings) {
        refused.push({
          filePath,
          ruleId: f.ruleId,
          version: f.version,
          match: f.match,
          changeClass: f.changeClass,
          count: f.count,
          reason: !validXml
            ? `Refused rewrite for "${f.match}": post-edit XML validation failed.`
            : `Refused rewrite for "${f.match}": residual diagnostic remained after attribute rewrite.`,
        });
      }
      continue;
    }

    repairs.push({
      filePath,
      ruleIds: activeRules.map(r => r.id),
      replacementsApplied: rewritten.count,
      updatedContent: rewritten.content,
      lineChanges: computeLineChanges(original, rewritten.content),
    });
  }

  return {
    repairs,
    refused,
    summary: {
      repairableFiles: repairs.length,
      totalReplacements: repairs.reduce((sum, item) => sum + item.replacementsApplied, 0),
      refusedFindings: refused.length,
    },
  };
}

export interface BuildMigrationAdvisorInput {
  files: ReadonlyArray<{ path: string; content: string }>;
  contentXml?: string;
  diffBreakages?: readonly MigrationDiffBreakage[];
  schemaBreakages?: readonly MigrationSchemaBreakage[];
  scriptPropertyBreakages?: readonly MigrationScriptPropertyBreakage[];
  targetXsdChecked?: boolean;
  effectiveDiffsChecked?: boolean;
  scriptPropertiesChecked?: boolean;
  coverageNotes?: readonly string[];
  rules?: readonly MigrationRule[];
}

export function buildMigrationAdvisorReport(input: BuildMigrationAdvisorInput): MigrationAdvisorReport {
  const manifest = inspectManifestMigration(input.contentXml);
  const rules = input.rules ?? MIGRATION_RULES;
  const migrationFindings = lintMigration({ files: input.files, rules }).findings;
  const diffBreakages = [...(input.diffBreakages ?? [])];
  const schemaBreakages = [...(input.schemaBreakages ?? [])];
  const scriptPropertyBreakages = [...(input.scriptPropertyBreakages ?? [])];
  const repairPlan = previewMigrationRepairs(input.files, rules);

  const breakingRuleHits = migrationFindings.length;
  const diffBreakageCount = diffBreakages.length;
  const schemaBreakageCount = schemaBreakages.length;
  const scriptPropertyBreakageCount = scriptPropertyBreakages.length;
  const totalBreakages =
    breakingRuleHits + diffBreakageCount + schemaBreakageCount + scriptPropertyBreakageCount;

  const corePayload = {
    schemaVersion: "x4forge.migration-advisor.v1" as const,
    targetGameVersion: "9.00" as const,
    manifest,
    migrationFindings,
    diffBreakages,
    schemaBreakages,
    scriptPropertyBreakages,
    repairPlan: {
      repairs: repairPlan.repairs.map(r => ({
        filePath: r.filePath,
        ruleIds: r.ruleIds,
        replacementsApplied: r.replacementsApplied,
        lineChanges: r.lineChanges,
      })),
      refused: repairPlan.refused,
      summary: repairPlan.summary,
    },
  };

  return {
    schemaVersion: "x4forge.migration-advisor.v1",
    targetGameVersion: "9.00",
    manifest,
    migrationFindings,
    diffBreakages,
    schemaBreakages,
    scriptPropertyBreakages,
    repairPlan,
    coverage: {
      breakingRulesChecked: true,
      targetXsdChecked: input.targetXsdChecked === true,
      effectiveDiffsChecked: input.effectiveDiffsChecked === true,
      scriptPropertiesChecked: input.scriptPropertiesChecked === true,
      notes: [...(input.coverageNotes ?? [])],
    },
    summary: {
      totalBreakages,
      breakingRuleHits,
      diffBreakageCount,
      schemaBreakageCount,
      scriptPropertyBreakageCount,
      repairableFiles: repairPlan.summary.repairableFiles,
      refusedFindings: repairPlan.summary.refusedFindings,
    },
    manifestHash: fnvHash(JSON.stringify(corePayload)),
  };
}

export function renderMigrationAdvisorMarkdown(report: MigrationAdvisorReport): string {
  const lines: string[] = [];
  const label = report.manifest.modId || "unknown-mod";
  lines.push(`# X4 ${report.targetGameVersion} Migration Advisor Report — \`${label}\``);
  lines.push("");
  lines.push(`- **Schema Version:** \`${report.schemaVersion}\``);
  lines.push(`- **Manifest Hash:** \`${report.manifestHash}\``);
  lines.push(`- **Mod Version / Date:** ${report.manifest.version ?? "unknown"} / ${report.manifest.date ?? "unknown"}`);
  lines.push(`- **Total Breakages:** ${report.summary.totalBreakages} (breaking rules: ${report.summary.breakingRuleHits}, diff: ${report.summary.diffBreakageCount}, schema: ${report.summary.schemaBreakageCount}, scriptproperties: ${report.summary.scriptPropertyBreakageCount})`);
  lines.push(`- **Repair Preview:** ${report.summary.repairableFiles} file(s) safely repairable, ${report.summary.refusedFindings} finding(s) refused (manual review required)`);
  lines.push("");

  if (report.migrationFindings.length > 0) {
    lines.push("## Cited Version Breaking Rules");
    for (const f of report.migrationFindings) {
      const locs = f.occurrences.slice(0, 4).map(o => `L${o.line}:C${o.column}`).join(", ");
      lines.push(`- **${f.ruleId}** (X4 ${f.version}, \`${f.changeClass}\`) in \`${f.filePath}\` [${locs}]: ${f.message} _(Citation: ${f.citation})_`);
    }
    lines.push("");
  }

  if (report.diffBreakages.length > 0) {
    lines.push("## `<diff>` Overlay & Selector Breakages");
    for (const d of report.diffBreakages) {
      lines.push(`- \`${d.code}\` in \`${d.filePath}\`${d.line ? `:${d.line}` : ""}: ${d.message}`);
    }
    lines.push("");
  }

  if (report.schemaBreakages.length > 0) {
    lines.push("## Target Schema (`9.00`) Breakages");
    for (const s of report.schemaBreakages) {
      lines.push(`- \`${s.code || "XSD_ERROR"}\` in \`${s.filePath || "unknown"}\`${s.line ? `:${s.line}` : ""}: ${s.message}`);
    }
    lines.push("");
  }

  if (report.scriptPropertyBreakages.length > 0) {
    lines.push("## Unknown Script-Property Chains");
    for (const p of report.scriptPropertyBreakages) {
      lines.push(`- \`${p.chain}\` in \`${p.filePath}\` (L${p.line}:C${p.column}): ${p.message}`);
    }
    lines.push("");
  }

  if (report.repairPlan.repairs.length > 0) {
    lines.push("## Safe Mechanical Repair Preview");
    for (const repair of report.repairPlan.repairs) {
      lines.push(`- \`${repair.filePath}\` (${repair.replacementsApplied} replacement(s), rules: ${repair.ruleIds.join(", ")})`);
      for (const lc of repair.lineChanges.slice(0, 6)) {
        lines.push(`  - L${lc.line}: \`${lc.before.trim()}\` -> \`${lc.after.trim()}\``);
      }
    }
    lines.push("");
  }

  if (report.repairPlan.refused.length > 0) {
    lines.push("## Refused Automatic Rewrites");
    for (const ref of report.repairPlan.refused) {
      lines.push(`- \`${ref.filePath}\` (\`${ref.ruleId}\`): ${ref.reason}`);
    }
    lines.push("");
  }

  lines.push("## Coverage & Honest Limits");
  lines.push(`- Breaking rules: ${report.coverage.breakingRulesChecked ? "checked" : "skipped"}`);
  lines.push(`- Target 9.00 XSD schemas: ${report.coverage.targetXsdChecked ? "checked" : "unavailable"}`);
  lines.push(`- Effective \`<diff>\` composition: ${report.coverage.effectiveDiffsChecked ? "checked" : "unavailable"}`);
  lines.push(`- \`scriptproperties.xml\` vocabulary: ${report.coverage.scriptPropertiesChecked ? "checked" : "unavailable"}`);
  for (const note of report.coverage.notes) {
    lines.push(`- ${note}`);
  }
  return `${lines.join("\n")}\n`;
}
