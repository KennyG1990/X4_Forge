# Execution Plan & Task Record — Unit 119: X4 Version Migration Advisor, Cited Rules & Deterministic Repair Preview (`KennyG1990/X4_Forge#157` Gap #3)

**Task:** Add cited version migration rules (including BOM fix + 7.50 `<holomap><radar>` restructure rule), a deterministic repair-preview/refusal engine (`migrationAdvisor.ts`), and a read-only-by-default migration CLI (`migrate:mod`) (`#157` gap #3)
**Lane:** FULL | **Status:** VERIFIED

---

## BASELINE
- **Revision:** `11bb4f98442977a780d2253ae964677699fce69c` (`main` on `KennyG1990/X4_Forge`, clean except protected release-metadata dirty files `vscode-extension/CHANGELOG.md`, `vscode-extension/package.json`, `vscode-extension/release-notes.json`).
- **Existing Behavior:** `src/lib/migrationLint.ts` embeds 11 advisory rules (`9.00` and `7.00`), wired into `src/server/projectValidation.ts:1436,1671`, without rule IDs, change classifications, citations, mechanical fix previews, UTF-8 BOM stripping, `<holomap><radar>` `7.50` structure detection, or a dedicated migration report + safe-repair CLI.
- **Rollback:** `git restore` touched files (`src/lib/migrationLint.ts`, `package.json`, `.github/workflows/quality.yml`, `docs/CAPABILITY-GAP.md`) and remove new untracked files (`src/lib/migrationAdvisor.ts`, `scripts/x4migrate.ts`, `scripts/migration-advisor.selftest.ts`, `docs/MIGRATION-ADVISOR.md`, `docs/plans/2026-12-01-migration-advisor.md`).

---

## RECONCILE
- **Resources searched:**
  - `src/lib/migrationLint.ts` (`lintMigration`, `MIGRATION_RULES`, `runMigrationLintSelftest`, `parseDoc`)
  - `src/server/projectValidation.ts:1436,1670-1673` (`migration.${f.kind}`, `sourceRef: "${f.version}:${f.match}"`)
  - `scripts/route-integration.mjs:7315`, `scripts/workspace-files-mcp.selftest.ts:936`, `src/lib/diagnosticExplain.ts:531`
  - `src/lib/validationEvidence.ts:226-231` (`findingId` hash stability)
  - `src/lib/pathRoles.ts` (`isSameOrDescendant`, `pathsOverlap`), `src/lib/xsdParser.ts` (`resolveXsdConfig`)
  - X4 `9.00` base + official DLC corpus (`892` `md/*.xml`, `aiscripts/*.xml`, `libraries/*.xml` files; `35` carry UTF-8 BOMs).
- **Reconciliation findings (`[REPRODUCED]`):**
  - `DOMParser` in `src/lib/migrationLint.ts:78` threw on leading UTF-8 BOM (`\uFEFF`), silently causing `parseDoc` to return `null` on BOM-prefixed XML files (35 such files in X4 `9.00`).
  - Stripping leading UTF-8 BOMs and scanning all `892` X4 `9.00` base + DLC files across both existing rules and the `7.50` `<holomap><radar>` rule produced `0` false positives (`existingFindings: []`, `radarHits: []`).
- **Existing infrastructure reused:** `lintMigration`, `runProjectValidation`, `loadProjectFromDisk`, `resolveXsdConfig`, `isSameOrDescendant`, `pathsOverlap`, `fnvHash`.
- **Couplings checked:**
  - `src/lib/migrationLint.ts` and `src/lib/migrationAdvisor.ts` keep `0` Node built-in imports and `0` `.download =` calls.
  - `src/server/projectValidation.ts` keeps exact `migration.${f.kind}`, `sourceRef`, `line: undefined`, and `message` shape so existing `route-integration.mjs:7315` and `validationEvidence.ts` hashes are unchanged.
  - `config/durable-writers.json`, `config/action-receipt-coverage.json`, `config/forge-route-dispositions.json`, and `src/lib/forgeCapabilities.ts` remain untouched.
- **Capability-map delta:** No capability-map delta (`src/lib/forgeCapabilities.ts` route/capability inventory unchanged).

---

## PLAN
- **Bounded Unit:** Fix BOM parsing and add cited `id` / `changeClass` / `citation` / `7.50` `<holomap><radar>` rule in `src/lib/migrationLint.ts`; create pure `src/lib/migrationAdvisor.ts` (manifest inspection, deterministic mechanical-only repair preview with DOM + re-lint self-verification, non-mechanical refusal ledger, full Markdown/JSON report); create `scripts/x4migrate.ts` (`npm run migrate:mod`); add `scripts/migration-advisor.selftest.ts` (`npm run test:migration-advisor`), CI step in `.github/workflows/quality.yml`, `docs/MIGRATION-ADVISOR.md`, and update `docs/CAPABILITY-GAP.md`.
- **Out of scope:** Multi-version GUI lab (`#13`), HTTP routes or MCP tools, rewriting semantic/removed constructs automatically, or modifying `projectValidation.ts` finding formats.
- **Acceptance criteria:**
  1. `runMigrationLintSelftest()` passes all checks including BOM-prefixed XML detection, `7.50` `<holomap><radar>` structure detection/negative controls, and rule citation uniqueness.
  2. `previewMigrationRepairs` rewrites `.isexceedingmadscore` / `.currentbestyield` in live XML attributes only (leaving comments and unrelated suffixes untouched), self-verifies via DOM + re-lint, and refuses non-mechanical constructs explicitly.
  3. `npm run migrate:mod` defaults to read-only dry-run, exits `1` under `--fail-on-findings` when breakages remain, refuses `--apply-fixes` without `content.xml` or overlapping corpus/mod dirs (`exit 2`), refuses `--out` inside mod or corpus dirs (`exit 2`), and writes verified mechanical fixes safely under `--apply-fixes`.
  4. All `892` unpacked X4 `9.00` base + DLC `md`/`aiscripts`/`libraries` XML files produce `0` migration findings.
- **Required validation & negative checks:**
  - `npm run test:migration-advisor` (both with live X4 `9.00` corpus and unset env CI mode)
  - `npm run typecheck`, `npm run lint -- --max-warnings 600`, `npm run test:writers`, `npm run test:action-receipt-coverage`, `npm run test:capabilities`, `npm run test:product-copy`, `npm run precommit:check`, `npm run test:oracles`, `npm run build`, `vscode-extension` `build` + `stage-app` + `probe-app`, and hosted CI `Quality`.
- **Evidence paths:** `docs/plans/2026-12-01-migration-advisor.md`, `docs/MIGRATION-ADVISOR.md`, `docs/CAPABILITY-GAP.md`.

---

## IMPLEMENT
- **`src/lib/migrationLint.ts`:** Stripped leading UTF-8 BOMs inside `parseDoc`, added stable `id`, `changeClass` (`mechanical_rename | semantic_replacement | removed_construct | schema_restructure`), `citation`, and `replacement` metadata to `MIGRATION_RULES`, added token-boundary property matching (`hasPropertyAccessToken`), added the `7.50` `x4-7.50-holomap-radar-mode` structure check on `libraries/*.xml`, recorded `occurrences: { line, column }[]`, kept `0` Node built-in imports, and expanded `runMigrationLintSelftest()` to `14/14` checks.
- **`src/lib/migrationAdvisor.ts`:** Implemented pure manifest inspection (`inspectManifestMigration`), live-attribute mechanical repair preview (`previewMigrationRepairs`) with DOM + re-lint self-verification and explicit non-mechanical refusal ledger, deterministic `buildMigrationAdvisorReport`, and `renderMigrationAdvisorMarkdown` (`0` Node built-in imports).
- **`scripts/x4migrate.ts` & `package.json`:** Added `npm run migrate:mod` CLI with read-only default dry-run, `--preview-fixes`, `--apply-fixes` (`content.xml` + corpus-overlap guards), `--fail-on-findings`, `--json`/`--markdown`, and external `--out` guard; added `npm run test:migration-advisor`.
- **`scripts/migration-advisor.selftest.ts`, `.github/workflows/quality.yml`, `docs/MIGRATION-ADVISOR.md`, `docs/CAPABILITY-GAP.md`:** Added 5-part selftest, CI gate (`Prove X4 version migration advisor, repair preview, and refusal guards`), CLI documentation, and updated Capability Gap row 3 & item 3 (`#157` gap #3).

---

## VALIDATE
- `npm run test:migration-advisor` (with local X4 9.00 corpus configured via `X4_REFERENCE_ROOT`): exit `0` — `5/5 checks PASS` (`corpus=892 files, 0 findings` including `35` BOM-prefixed XML files).
- `npm run test:migration-advisor` (CI unset env): exit `0` — `5/5 checks PASS` (`corpus=skipped (no local corpus)`).
- `npm run typecheck`: exit `0`.
- `npm run lint -- --max-warnings 600`: exit `0` (`0` errors, `573` warnings).
- `npm run test:writers`: exit `0` (`[durable-writer audit selftest] 31/31`, `[durable-writer audit] PASS`, `durableWrite selftest: 8/8`).
- `npm run test:action-receipt-coverage`: exit `0` (`147` routes, `74` surfaces).
- `npm run test:capabilities`: exit `0` (`119` capabilities, `412` routes).
- `npm run test:product-copy`: exit `0` (`7` shipped roots, `0` banned mentions).
- `npm run precommit:check`: exit `0`.
- `npm run test:oracles`: exit `0` (`PASS /agent/migration-lint-selftest 14/14`, `[oracle-sweep] 136/136 green`).
- `npm run build` + `vscode-extension` `build` + `stage-app` + `probe-app`: exit `0` (`[staged-app-probe] 33/33 PASS`).

---

## REVIEW
- UTF-8 BOM fix, rule citations, `7.50` `<holomap><radar>` detection, and `14/14` selftests -> **done (evidenced)** (`migration-lint-selftest 14/14` + `892` X4 `9.00` corpus files `0` findings).
- Mechanical repair preview/apply vs non-mechanical refusals -> **done (evidenced)** (`migration-advisor.selftest.ts` checks 2 & 3).
- CLI safety bounds & negative paths -> **done (evidenced)** (`migration-advisor.selftest.ts` checks 3 & 4).
- **Fresh-eyes check:** `src/lib/migrationLint.ts` and `src/lib/migrationAdvisor.ts` have `0` Node built-in imports; `src/server/projectValidation.ts:1672` and `config/durable-writers.json` unchanged; dirty extension release-metadata files untouched.

---

## CLOSE
- **Status:** `VERIFIED` (Unit 119 / `#157` gap #3 closed in v1; keeping `#157` open for remaining gap #1 `#154` lazy catalog reads & diff/subst layers; multi-version GUI lab remains tracked on `#13`).
- **Suggested commit title:** `Add X4 version migration advisor CLI and deterministic repair preview (#157)`

---

## AAR
- **Triggers:** Two unescaped markdown code backticks inside template literals in `src/lib/migrationAdvisor.ts:532-533` tripped `tsc --noEmit` on first validation pass; escaped immediately and re-verified cleanly across all gates.
- **Sustain:** Scanning all `892` real X4 `9.00` base + DLC `md`/`aiscripts`/`libraries` XMLs during reconciliation exposed the `35` UTF-8 BOM files that `parseDoc` previously dropped silently and confirmed `0` false positives before finalizing the plan.
- **Improve work/approach:** Escape backticks (`\`...\``) whenever emitting Markdown formatting inside JavaScript template strings.
- **Improve tools:** No tool changes required.
- **Highest-risk evidenced weakness:** `No evidenced risk delta` (`migrationLint.ts` and `migrationAdvisor.ts` both self-verify rewritten XML and lint clean across all `892` official files).
- **Lessons banked:** `migrationLint.ts` must strip leading UTF-8 BOMs (`\uFEFF`) before passing XML to `@xmldom/xmldom`, otherwise `DOMParser` fails on BOM-prefixed game or mod files and returns `null`.

