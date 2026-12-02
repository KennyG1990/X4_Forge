# Unit 115 Plan & Record — Table & Grid Editor for Wares, Jobs, Macros & Balance Data (#170)

Task: Add a sortable, filterable table and grid editor (`BalanceTablePanel`) over X4 `wares.xml`, `jobs.xml`, and macro categories (Ships S/M/L/XL, Engines, Shields, Weapon Bullets) with inline validation, `<diff>` patch preview, guarded apply into the XML Patch Workbench with undo checkpointing, and stale/out-of-scope edit refusal (`KennyG1990/X4_Forge#170`).
Lane: FULL | Status: VERIFIED

## BASELINE
- Revision: `ad87d209e6ac26a5729e1a5e9825e35933482522` (`origin/main`)
- Pre-existing unrelated dirty files preserved untouched: `vscode-extension/CHANGELOG.md`, `vscode-extension/package.json`, `vscode-extension/release-notes.json`.
- Rollback target: `git checkout -- package.json .github/workflows/quality.yml src/App.tsx src/components/XMLPatchSystem.tsx src/components/LibraryConfigurator.tsx` and remove newly added `src/lib/balanceTableEditor.ts`, `src/components/BalanceTablePanel.tsx`, `scripts/balance-table.selftest.ts`, `tests/e2e/balance-table.spec.ts`, and this record if reverted.

## RECONCILE
- Reused existing infrastructure:
  - `src/lib/xpathSynth.ts` (`selectorFor`, `escapeXPathLiteral`): stable `@id` / `@name` XPath selectors matching manual and synthesized diff patches.
  - `src/lib/modCompiler.ts` (`compileDiffDocument`) and `src/lib/diffSimulator.ts` (`simulateXmlDiff`): deterministic RFC 5261 `<diff>` XML generation and round-trip simulation.
  - `src/lib/workspaceIdentity.ts` (`stableStringify`, `fnvHash`): browser+Node pure deterministic plan hashing with zero Node built-in dependencies.
  - `src/components/XMLPatchSystem.tsx` (`BulkWorkspaceBinding`, `saveCheckpoint`, `PatchBlock` state) and `src/components/LibraryConfigurator.tsx` header bar: existing guarded patch workbench, workspace undo checkpointing, and `/api/reference/effective-file` + `/api/reference/manifest` endpoints.
- Couplings checked:
  - Browser+Node split: `src/lib/balanceTableEditor.ts` imports zero Node built-ins (`node:fs`, `node:crypto`, `node:path`), bundling cleanly in Vite while Node selftests run directly via `tsx`.
  - Precommit tripwire `jsx-comment-before-root`: avoided JSX comments inside `return (` in `BalanceTablePanel.tsx`.
  - Existing `XMLPatchSystem`, `forgeCapabilities.ts`, and `studioLayout` contracts preserved (`119` capabilities, `846/846` routes).
- Capability-map delta: no capability-map delta (new pure table-edit engine and UI mode reusing existing reference read routes and XML Patch Workbench state).
- 3-strike / hazard-sweep check: no 3-strike component touched; stale source signatures, stale base values, stale workspace authority, out-of-scope targets/columns, invalid numeric/ordering values, and existing manual-patch conflicts are refused before any workspace mutation.

## PLAN
- **Bounded unit & authoritative references:**
  - Issue `#170` requirements:
    1. Sortable, filterable table view over `wares`, `jobs`, and selected `macros` properties (`ships_s`, `ships_m`, `ships_l`, `ships_xl`, `engines`, `shields`, `bullets`).
    2. Inline editing with deterministic validation and minimal `<diff>` patch preview before apply.
    3. Reuse the guarded XML Patch Workbench (`PatchBlock` state + `saveCheckpoint` undo), producing the exact same diff patch as equivalent manual patches (`compileDiffDocument` + `synthesizePatch`).
    4. Refuse stale (`sourceSignature`, `expectedBaseValue`, `authority`) and out-of-scope (`BALANCE_TARGET_OUT_OF_SCOPE`, `BALANCE_COLUMN_OUT_OF_SCOPE`) edits cleanly.
- **In scope:**
  - `src/lib/balanceTableEditor.ts`
  - `src/components/BalanceTablePanel.tsx`
  - `src/components/XMLPatchSystem.tsx`, `src/components/LibraryConfigurator.tsx`, `src/App.tsx`
  - `scripts/balance-table.selftest.ts`, `tests/e2e/balance-table.spec.ts`, `package.json`, `.github/workflows/quality.yml`
- **Out of scope:**
  - New Express HTTP routes or new MCP tools.
  - Direct writes into unpacked game folders.

## IMPLEMENT
- `src/lib/balanceTableEditor.ts`: implemented column schemas for `wares`, `jobs`, and 7 macro presets (`ships_s`, `ships_m`, `ships_l`, `ships_xl`, `engines`, `shields`, `bullets`), XML extraction via `@xmldom/xmldom` + `selectorFor`, deterministic multi-term search/modified filtering and numeric/string sorting, guarded plan builder (`buildBalanceTablePatchPlan` with scope, column, staleness, numeric/ordering, manual-conflict, and `simulateXmlDiff` verification), and authority-checked merge/revert (`mergeBalanceTablePatches`).
- `src/components/BalanceTablePanel.tsx`, `src/components/XMLPatchSystem.tsx`, `src/components/LibraryConfigurator.tsx`, `src/App.tsx`: implemented the sortable/filterable grid UI with inline diff preview and checkpointed apply, wired `Balance table` mode inside `XML Diff Workbench`, and added the `"Balance Table"` button in `Wares & Jobs`.
- `scripts/balance-table.selftest.ts`, `tests/e2e/balance-table.spec.ts`, `package.json`, `.github/workflows/quality.yml`.
- **Scope changes:** none.

## VALIDATE
- `npm run test:balance-table` -> exit `0` (`Balance table selftest: 7/7 checks PASS` including `1397 real wares, 604 real jobs` parsed from local unpacked corpus).
- `npm run typecheck` -> exit `0`.
- `npm run lint -- --max-warnings 600` -> exit `0`.
- `npm run test:studio-layout` -> exit `0`.
- `npm run test:writers` -> exit `0`.
- `npm run test:action-receipt-coverage` -> exit `0`.
- `npm run test:capabilities` -> exit `0`.
- `npm run test:product-copy` -> exit `0`.
- `npm run precommit:check` -> exit `0`.
- `node scripts/run-e2e.mjs tests/e2e/balance-table.spec.ts` -> exit `0` (`1 passed (17.9s)` in real Chromium: opens Balance Table from Wares & Jobs, blocks invalid `priceMin > priceAverage` with `BALANCE_VALUE_INVALID`, previews minimal `<replace>` diff for `energycells`, applies to server workspace, and verifies Undo restores empty `xmlPatches`).
- `npm run test:routes` -> exit `0` (`[route-integration] 846/846 PASS`).
- `npm run test:oracles` -> exit `0` (`136/136 green`).
- `npm run build && npm run build --prefix vscode-extension && npm run stage-app --prefix vscode-extension && npm run probe-app --prefix vscode-extension` -> exit `0` (`[staged-app-probe] 33/33 PASS`).

## REVIEW
- `#170` requirement breakdown:
  - Sortable, filterable table editor over wares, jobs, and macros properties -> `done (evidenced)` (`extractBalanceTableRows`, `queryBalanceTableRows`, `BalanceTablePanel.tsx`).
  - Inline edit with diff patch preview before apply & exact equivalence with manual patches -> `done (evidenced)` (selftest Checks 1-2 + Playwright E2E).
  - Reuse guarded patch workbench and undo -> `done (evidenced)` (`mergeBalanceTablePatches`, `saveCheckpoint`, Playwright E2E Undo check).
  - Stale and out-of-scope edits refused -> `done (evidenced)` (selftest Checks 4-5 + E2E invalid price check).
- Fresh-eyes diff check: verified zero Node built-ins imported in `src/lib/balanceTableEditor.ts`; verified existing `XMLPatchSystem` / `LibraryConfigurator` test anchors and dirty release files remained untouched.

## CLOSE
- Status: `VERIFIED`
- Remaining risks / deferred work: none within table-edit / XML-patch scope.
- Suggested commit title: `Add sortable balance table editor with diff preview (#170)`

## AAR
- Triggers:
  1. Initial selftest fixture set `priceAverage="64"` against `priceMax="22"`, triggering `BALANCE_VALUE_INVALID` (`Avg Price cannot exceed Max Price`) — updated test fixture `max="80"` so valid balance edits stay ordered.
  2. Initial Playwright E2E run blocked on `first-run-wizard` overlay and matched unescaped single quotes instead of `&apos;` XML-escaped attribute selectors emitted by `compileDiffDocument` — added `Dismiss setup` overlay helper and checked `&apos;` in `balance-table.spec.ts`.
- **Sustain:** Reusing `selectorFor`, `compileDiffDocument`, `simulateXmlDiff`, and `saveCheckpoint` guaranteed byte-for-byte parity with manual patches and zero route/capability churn.
- **Improve work/approach:** Assert XML-escaped attributes (`&apos;` / `&quot;`) explicitly in browser DOM expectations whenever `compileDiffDocument` renders inside `<pre>`.
- **Improve tools:** Extracting the shared E2E startup overlay dismissal helper into a reusable Playwright utility would avoid boilerplate across UI specs (out of scope here; tracked for future cleanup).
- **Highest-risk evidenced weakness:** No evidenced risk delta beyond corpus availability checks (`BalanceTablePanel` relies on `Directory Settings` unpacked/catalog reference corpus).
- **Lessons banked:** Recorded XML-escaped attribute assertion and ware price ordering invariant in this plan record.
