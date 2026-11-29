/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * UI-P8C — Pure helpers for the VS Code / Antigravity
 * `X4 Forge: Save Selection to Pattern Library` command.
 * Zero `fs`, `sqlite`, or `child_process` side effects.
 */

import * as path from "node:path";

export type PatternCommandDomain =
  | "md"
  | "aiscript"
  | "lua"
  | "xmlpatch"
  | "wares"
  | "jobs";

export const PATTERN_COMMAND_DOMAINS: readonly PatternCommandDomain[] = [
  "md",
  "aiscript",
  "lua",
  "xmlpatch",
  "wares",
  "jobs",
];

const PATTERN_ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const MAX_SNIPPET_BYTES = 65_536;

export interface BuildPatternRecordCommandInput {
  id: string;
  domain: PatternCommandDomain;
  title: string;
  intentSignature: string;
  snippetBody: string;
  rationale?: string;
  filePath?: string;
  languageId?: string;
}

export type BuildPatternRecordCommandResult =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; error: string };

/**
 * Infer X4 pattern domain from the active editor's file path, VS Code language ID,
 * and selected XML/Lua text.
 */
export function inferPatternDomainFromEditor(
  filePath: string,
  languageId: string,
  selectedText: string,
): PatternCommandDomain {
  const normPath = String(filePath || "").replace(/\\/g, "/").toLowerCase();
  const lang = String(languageId || "").trim().toLowerCase();
  const text = String(selectedText || "");

  if (lang === "lua" || normPath.endsWith(".lua")) {
    return "lua";
  }
  if (/(^|\/)aiscripts\//.test(normPath) || /<aiscript\b/i.test(text)) {
    return "aiscript";
  }
  if (/(^|\/)libraries\/wares\.xml$/.test(normPath) || /<wares\b/i.test(text)) {
    return "wares";
  }
  if (/(^|\/)libraries\/jobs\.xml$/.test(normPath) || /<jobs\b/i.test(text)) {
    return "jobs";
  }
  if (/<diff\b/i.test(text)) {
    return "xmlpatch";
  }
  return "md";
}

/**
 * Normalize an arbitrary title/name into an ASCII `[A-Za-z0-9_.-]` pattern ID.
 */
export function slugifyPatternId(raw: string): string {
  const collapsed = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "");
  const trimmed = collapsed.slice(0, 128).replace(/^[._-]+|[._-]+$/g, "");
  return trimmed || "custom_pattern";
}

/**
 * Build a deterministic default intent signature from domain + slugified ID.
 */
export function defaultIntentSignature(
  domain: PatternCommandDomain,
  slug: string,
): string {
  const cleanSlug = slugifyPatternId(slug);
  return `${domain}.custom.${cleanSlug}`;
}

/**
 * Validate editor selection + user metadata and construct the closed JSON payload
 * accepted by `POST /api/agent/patterns/record`.
 */
export function buildPatternRecordPayload(
  input: BuildPatternRecordCommandInput,
): BuildPatternRecordCommandResult {
  const snippetBody = String(input.snippetBody ?? "");
  if (!snippetBody.trim()) {
    return { ok: false, error: "Select non-empty XML or Lua text before saving a pattern." };
  }
  if (snippetBody.length > MAX_SNIPPET_BYTES) {
    return {
      ok: false,
      error: `Selected snippet exceeds the ${MAX_SNIPPET_BYTES}-character limit (${snippetBody.length} characters).`,
    };
  }

  const id = String(input.id ?? "").trim();
  if (!PATTERN_ID_RE.test(id)) {
    return {
      ok: false,
      error: "Pattern ID must be 1..128 ASCII characters matching [A-Za-z0-9_.-].",
    };
  }

  if (!PATTERN_COMMAND_DOMAINS.includes(input.domain)) {
    return {
      ok: false,
      error: `Unsupported pattern domain '${String(input.domain)}'.`,
    };
  }

  const title = String(input.title ?? "").trim();
  if (!title) {
    return { ok: false, error: "Pattern title cannot be empty." };
  }

  const intentSignature = String(input.intentSignature ?? "").trim();
  if (!intentSignature) {
    return { ok: false, error: "Intent signature cannot be empty." };
  }

  const fileName = input.filePath ? path.basename(String(input.filePath)) : "";
  const provenance: Record<string, unknown> = {
    source: "vscode-extension",
    ...(fileName ? { file: fileName } : {}),
  };

  const payload: Record<string, unknown> = {
    id,
    domain: input.domain,
    title,
    intentSignature,
    snippetBody,
    provenance,
  };

  const rationale = String(input.rationale ?? "").trim();
  if (rationale) {
    payload.rationale = rationale;
  }

  return { ok: true, payload };
}
