# Unit 120: Diff-Aware Faction Starting Relations Matrix & Studio Knowledge Table View (#91)

Task: Diff-Aware Faction Starting Relations Matrix & Studio Knowledge Table View (#91)
Lane: FULL | Status: VERIFIED

## PLAN
- **Bounded unit:** Upgrade `shared/factionRelationMatrix.ts` to apply `<diff>` overlays in load order with provenance/override tracking and removal cleanup, extend `scripts/x4faction-matrix.ts` to resolve folder + `content.xml` dependency load order and run an optional live X4 corpus selftest, add an interactive directional Faction Relations table view to `src/components/WikiBrowser.tsx`, update `extension.support_commands.local` in `src/lib/forgeCapabilities.ts` (and its `summary.missing` pin in `src/lib/forgeCapabilities.selftest.ts`), add `npm run test:faction-matrix` to `.github/workflows/quality.yml`, and prove the UI flow with `tests/e2e/faction-matrix-ui.spec.ts`.
- **Assumptions & unresolved facts:** `shared/x4XmlDiff.ts` (`simulateXmlDiff` with `{ elementProvenance: true }`), `shared/contentManifestIdentity.ts`, `POST /api/reference/faction-matrix`, `GET /api/reference/effective-file`, `GET /api/reference/file`, and `compileDiffDocument` already exist on `main`. No MCP tool projections are added in this unit (`mcpTools` stays `[]` on `extension.support_commands.local`).
- **Authoritative references:** `shared/factionRelationMatrix.ts`, `shared/x4XmlDiff.ts`, `shared/contentManifestIdentity.ts`, `src/server/referenceRoutes.ts`, `src/components/WikiBrowser.tsx`, `src/lib/forgeCapabilities.ts`, `src/lib/forgeCapabilities.selftest.ts`, `config/forge-route-dispositions.json`, and GitHub issue `#91`.
- **In scope:**
  - `shared/factionRelationMatrix.ts` (`<diff>` simulation in load order, provenance attribution, `<remove>` cleanup, `appliedDiffDocuments`/`unappliedDiffDocuments`/`diffFindings` coverage fields, markdown diff findings rendering, expanded 13-check selftest suite).
  - `scripts/x4faction-matrix.ts` (directory arguments ordered base-first then extensions via `content.xml` dependencies, optional unpacked corpus check in `--selftest`).
  - `src/components/WikiBrowser.tsx` (`Faction Relations` tab, reference + workspace source loading, interactive matrix grid, asymmetric/overridden/markdown modes, cell provenance inspector, honest empty state).
  - `src/lib/forgeCapabilities.ts` & `src/lib/forgeCapabilities.selftest.ts` (`extension.support_commands.local` promoted from `missing` to `partial` with `uiAnchors`/`apiRoutes`, plus updating the `builtCensus.summary.missing` oracle pin from `7` to `6`).
  - `.github/workflows/quality.yml` (`npm run test:faction-matrix` CI step).
  - `tests/e2e/faction-matrix-ui.spec.ts` (Playwright E2E negative & positive checks).
- **Out of scope:** MCP tool projections for `#91`/`#88`, mutating `libraries/factions.xml` from the matrix viewer, runtime/save-game faction relation queries, and modifying any pre-existing release metadata files.
- **Affected surfaces & risks/auth bounds:** Pure browser/extension/server shared XML analyzer (`0` Node built-ins), read-only CLI, Studio knowledge tab (`WikiBrowser`, zero `localStorage`/filesystem/`download` writers), capability census (`FORGE_UI_ACTION_PARITY_CENSUS`), hosted CI workflow, and Playwright E2E suite.
- **Rollback/checkpoint:** `git checkout -- <changed files>` (leaving unrelated dirty release metadata untouched) back to baseline `ef4af783e357cc664727e556699c0d1ed18c7b19`.
- **Acceptance criteria:**
  1. `buildFactionRelationMatrix` applies `<diff>` overlays in load order, attributes cell changes to `<diff>` paths/lines, records overridden values, removes deleted relations/`referencedOnly` entries, and keeps `silent="1"` unmatched selectors `complete: true` while non-silent unmatched selectors or missing base mark `complete: false`.
  2. `scripts/x4faction-matrix.ts` accepts directory paths and passes `--selftest` both with an unpacked X4 corpus (`appliedDiffDocuments >= 5`, `complete === true`, `boron`/`terran`/`split` defined, `argon -> boron` attributed to `ego_dlc_boron`) and with corpus env unset.
  3. `WikiBrowser` renders the interactive Faction Relations matrix view, displays coverage honesty notes, supports cell provenance inspection, view modes, search filtering, workspace mod inclusion toggle, and clean empty state without `/api/` route leaks.
  4. `extension.support_commands.local` passes `test:capabilities` and `test:oracles` (`136/136`), and `npm run test:faction-matrix` runs in `.github/workflows/quality.yml`.

## BASELINE
- Revision: `ef4af783e357cc664727e556699c0d1ed18c7b19` (`origin/main`).
- Pre-existing unrelated dirty release metadata files preserved untouched throughout: `vscode-extension/CHANGELOG.md`, `vscode-extension/package.json`, `vscode-extension/release-notes.json`.

## RECONCILE
- Reused existing `shared/factionRelationMatrix.ts`, `shared/x4XmlDiff.ts` (`simulateXmlDiff(..., { elementProvenance: true })`), `shared/contentManifestIdentity.ts`, `POST /api/reference/faction-matrix`, `GET /api/reference/effective-file`, `GET /api/reference/file`, `compileDiffDocument` (`src/lib/modCompiler.ts`), and `WikiBrowser.tsx` (`src/App.tsx` already passed `workspace`).
- Couplings checked: `config/forge-route-dispositions.json` (already includes `shared/factionRelationMatrix.ts` and `shared/x4XmlDiff.ts`), `config/durable-writers.json` (no writer calls added), `src/lib/forgeCapabilities.ts` (`validateForgeUiActionParityCensus` + `FORGE_UI_ACTION_PARITY_CENSUS`), `src/lib/forgeCapabilities.selftest.ts` (`builtCensus.summary.missing`), `src/components/docs/DocsCodeBlock.tsx` (`lang` restricted to `'xml' | 'lua'`), and `.github/workflows/quality.yml`.
- Capability-map delta: updated `extension.support_commands.local` in `FORGE_UI_ACTION_PARITY_CENSUS` (`missing` -> `partial`) with `src/components/WikiBrowser.tsx::faction-matrix-panel`, `POST /api/reference/evidence-pack`, and `POST /api/reference/faction-matrix`.

## IMPLEMENT
- `shared/factionRelationMatrix.ts`: added running `<factions>` DOM state + `simulateXmlDiff(..., { elementProvenance: true })` load-order `<diff>` composition, cell provenance (`attributes` / `elements` line tracking), `<remove>` cleanup for cells and `referencedOnly`, `appliedDiffDocuments` / `unappliedDiffDocuments` / `diffFindings` coverage fields, `## Diff findings` markdown section, and expanded `runFactionRelationMatrixSelftest` to 13 checks.
- `scripts/x4faction-matrix.ts`: added directory input expansion (`libraries/factions.xml` followed by `extensions/<id>/libraries/factions.xml` ordered via `content.xml` dependencies) and optional unpacked X4 corpus selftest in `--selftest`.
- `src/components/WikiBrowser.tsx`: added `'factions'` section (`Faction Relations`, `docs-tab-factions`), load-order reference + workspace passthrough/XML-patch collector, interactive directional HTML grid (`faction-matrix-grid`), clickable cell provenance inspector (`faction-matrix-cell-inspector`), Asymmetric/Overridden/Markdown views, honest coverage banner (`faction-matrix-coverage`), and clean empty state (`faction-matrix-empty-state`).
- `src/lib/forgeCapabilities.ts` & `src/lib/forgeCapabilities.selftest.ts`: updated `extension.support_commands.local` to `partial` and updated post-lock pin `builtCensus.summary.missing === 6` (approved via plan review after `test:oracles` reported `135/136`).
- `.github/workflows/quality.yml` & `tests/e2e/faction-matrix-ui.spec.ts`: added `npm run test:faction-matrix` CI step and Playwright E2E spec covering empty state without route leaks + workspace base/`<diff>` composition, cell inspection, markdown view, and toggle-off negative check.

## VALIDATE
All final checks ran on 2026-12-02 after the last code edit:
- `npm run test:faction-matrix` (configured X4 reference corpus) -> exit `0` (`faction-relation-matrix selftest: 13/13`, `faction-relation-matrix corpus: docs=6 diffs=5 defined=32 cells=570 asymmetric=0`).
- `npm run test:faction-matrix` (unset corpus env, CI simulation) -> exit `0` (`faction-relation-matrix selftest: 13/13`, `faction-relation-matrix corpus: skipped (no local X4 reference corpus configured)`).
- `node scripts/run-e2e.mjs tests/e2e/faction-matrix-ui.spec.ts tests/e2e/docs-and-galaxy-views.spec.ts` -> exit `0` (`3 passed (50.2s)`, `VERDICT: PASS`).
- `npm run typecheck` -> exit `0`.
- `npm run lint -- --max-warnings 600` -> exit `0` (`0 errors, 573 warnings`).
- `npm run test:writers` -> exit `0` (`[durable-writer audit selftest] 31/31`, `[durable-writer audit] PASS`, `durableWrite selftest: 8/8`).
- `npm run test:action-receipt-coverage` -> exit `0` (`PASS`, `147` routes, `74` surfaces).
- `npm run test:capabilities` -> exit `0` (`119` capabilities, `412` disposed literal routes, `1` dynamic registrar, `120` MCP aliases, `54` UI-action parity rows).
- `npm run test:product-copy` -> exit `0` (`0` banned mentions across 7 roots).
- `npm run test:oracles` -> exit `0` (`136/136 green`).
- `npm run precommit:check` -> exit `0` (`[precommit] OK`).
- `npm run build` + `npm --prefix vscode-extension run build` + `stage-app` + `probe-app` -> exit `0` (`[staged-app-probe] 33/33 PASS`).

## REVIEW
- Requirement 1 (apply `<diff>` patches in load order with provenance & removal cleanup): **done (evidenced)** via `test:faction-matrix` (`13/13` + live X4 9.00 `6` docs / `5` diffs / `32` defined factions / `570` cells / `complete: true`).
- Requirement 2 (Studio table view in Docs & Knowledge surface): **done (evidenced)** via `WikiBrowser.tsx` + `faction-matrix-ui.spec.ts` + `docs-and-galaxy-views.spec.ts` (`3 passed`).
- Requirement 3 (negative checks & parity audits): **done (evidenced)** via orphan `<diff>` refusal, unconfigured corpus + unchecked workspace empty state, zero `/api/` copy leaks, `test:capabilities`, `test:writers`, `test:oracles` (`136/136`), `precommit:check`, and `probe-app` (`33/33`).
- Deferred / tracked outside this unit: MCP tool projections for `#91` (`extension.support_commands.local` remains `partial`).

## CLOSE
- **Status:** `VERIFIED`
- **Remaining risks / deferred work:** MCP tool projections for faction relation matrix and evidence pack remain tracked on `#91` and `#88`.
- **Suggested commit title:** `feat(factions): apply diff patches in load order and add Studio matrix table (#91)`

## AAR
- **Triggers:** Two post-lock fixes (`DocsCodeBlock` `lang` restriction in `WikiBrowser.tsx` caught by `typecheck`; `builtCensus.summary.missing === 7` oracle pin in `src/lib/forgeCapabilities.selftest.ts` caught by `test:oracles` `135/136`).
- **Sustain:** Reusing `simulateXmlDiff(..., { elementProvenance: true })` and running the full oracle sweep (`136` oracles) + Playwright E2E + staged app probe caught every contract coupling before commit.
- **Improve work/approach:** When promoting any `FORGE_UI_ACTION_PARITY_CENSUS` row status (`missing` -> `partial` -> `available`), grep `src/lib/forgeCapabilities.selftest.ts` during Reconciliation so the exact count pin is scoped into the initial Plan.
- **Improve tools:** `FORGE_UI_ACTION_PARITY_CENSUS` summary counts in `forgeCapabilities.selftest.ts` are strict manual integers; keeping them deterministic protects against accidental census status regressions.
- **Highest-risk evidenced weakness:** `extension.support_commands.local` census count coupling broke `/agent/forge-capabilities-selftest` (`135/136`) until updated; bounded fix applied (`builtCensus.summary.missing === 6`) and re-verified across all 136 oracles.
- **Lessons banked:** Project lesson recorded above; no workflow rule gaps identified.
