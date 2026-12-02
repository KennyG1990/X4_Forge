# Execution Plan & Task Record — Unit 117: Named, Shareable, Re-Runnable Rebalance Recipes (`KennyG1990/X4_Forge#157`)

**Task:** Add shareable recipe metadata, built-in presets, and a simulation-first CLI runner (`recipe:run`) on top of the bulk corpus transform engine (`#157` gap #4)
**Lane:** FULL | **Status:** VERIFIED

---

## BASELINE
- **Revision:** `8d23de8cb4dee66b034b10e3a16ec3ab8a6c5544` (`main` on `KennyG1990/X4_Forge`, clean except protected release-metadata dirty files `vscode-extension/CHANGELOG.md`, `vscode-extension/package.json`, `vscode-extension/release-notes.json`).
- **Existing Behavior:** `src/lib/bulkTransformRecipe.ts` (`66` lines) validates/serializes unnamed `x4forge.bulk-transform-recipe.v1` JSON (`pathPrefix`, `maxFiles`, `operations`) for `BulkTransformPanel.tsx` save/load (`Save recipe` -> `x4-bulk-transform.recipe.json`), and `BulkTransformPanel.tsx` posts preview/apply rules to `/api/agent/bulk-transform/preview` and `/api/agent/bulk-transform/apply`. There are no shareable metadata fields (`name`, `description`, `tags`, `gameVersion`), no starter preset library, and no CLI runner to re-run recipes against an updated X4 corpus or mod directory.
- **Rollback:** `git restore` touched files and remove new untracked files (`scripts/x4recipe.ts`, `scripts/rebalance-recipes.selftest.ts`, `tests/e2e/rebalance-recipes.spec.ts`, `docs/REBALANCE-RECIPES.md`, `docs/plans/2026-12-01-rebalance-recipes.md`).

---

## RECONCILE
- **Resources searched:**
  - `src/lib/bulkTransformRecipe.ts` (`readBulkTransformRecipe`, `writeBulkTransformRecipe`, `BULK_RECIPE_MAX_BYTES`, `BULK_RECIPE_MAX_OPERATIONS`)
  - `src/lib/bulkCorpusTransform.ts` (`createBulkTransformPlan`, `logicalReferencePath`, `mergeBulkTransformPatches`)
  - `src/lib/referenceOverlay.ts` (`resolveEffectiveReferenceDocument`)
  - `src/lib/modCompiler.ts` (`compileDiffDocument`)
  - `shared/x4XmlDiff.ts` (`simulateXmlDiff`)
  - `src/lib/pathRoles.ts` (`isSameOrDescendant`)
  - `src/components/BulkTransformPanel.tsx` (`saveRecipe`, `openRecipe`, `runPreview`, `apply`)
  - `src/server/bulkTransformRoutes.ts` (`/api/agent/bulk-transform/preview`, `/apply`)
  - `tests/e2e/corpus-authoring.spec.ts:271-310` (existing pinned E2E expectations on `Save recipe` filename `x4-bulk-transform.recipe.json` and 4-key anonymous JSON)
- **Existing infrastructure reused:** `createBulkTransformPlan`, `resolveEffectiveReferenceDocument`, `simulateXmlDiff`, `compileDiffDocument`, `resolveXsdConfig`, `isSameOrDescendant`.
- **Couplings checked:**
  - `src/lib/bulkTransformRecipe.ts` is imported by React client code (`src/components/BulkTransformPanel.tsx`), so it MUST remain pure browser+Node TypeScript with zero Node built-in imports (`node:fs`, `node:crypto`, `node:path`).
  - `tests/e2e/corpus-authoring.spec.ts:271-276` asserts exact filename `x4-bulk-transform.recipe.json` and exact keys `['maxFiles', 'operations', 'pathPrefix', 'schemaVersion']` when no recipe name/description/tags/gameVersion are set; optional metadata keys MUST be omitted when unset/blank.
  - All CLI filesystem reads/writes live in `scripts/x4recipe.ts`, keeping `config/durable-writers.json` untouched.
- **Standing-hazard sweep check:** Recipe size bound (`BULK_RECIPE_MAX_BYTES = 2 MiB`), operation count bound (`<= 16`), safety file cap (`1 <= maxFiles <= 500`), path-traversal rejection on `pathPrefix`, corpus/mod overlap check (`isSameOrDescendant`), `content.xml` requirement before `--apply`, default read-only dry-run mode, `RECIPE_MOD_FILE_CONFLICT` refusal on non-owned target files, and post-compile `simulateXmlDiff` verification before writing any byte.
- **Capability-map delta:** No capability-map delta (`src/lib/forgeCapabilities.ts` route/capability inventory unchanged).

---

## PLAN
- **Bounded Unit:** Extend `src/lib/bulkTransformRecipe.ts` with optional validated metadata + 4 corpus-verified starter presets, wire preset/name/description controls into `src/components/BulkTransformPanel.tsx`, add simulation-first `scripts/x4recipe.ts` CLI runner (`npm run recipe:run`) supporting `--list-presets`, `--preset`, dry-run preview, and `--apply` with recipe ownership stamping + vanished-target pruning, add `scripts/rebalance-recipes.selftest.ts` + `tests/e2e/rebalance-recipes.spec.ts` + CI step, and document in `docs/REBALANCE-RECIPES.md` and `docs/CAPABILITY-GAP.md`.
- **Out of scope:** New server HTTP routes, new MCP tools, changing `bulkCorpusTransform.ts` numeric semantics or `maxFiles` cap (`500`), or auto-applying recipes without explicit `--apply` / user click.
- **Acceptance criteria:**
  1. Unnamed `writeBulkTransformRecipe` preserves exact 4-key JSON and `suggestBulkRecipeFilename()` returns `'x4-bulk-transform.recipe.json'`; named/described/tagged/versioned recipes round-trip and reject invalid metadata or path traversal.
  2. All 4 `BUILT_IN_BULK_RECIPES` pass schema validation, synthetic base+DLC simulation, and optional local X4 corpus smoke checks with zero errors.
  3. `BulkTransformPanel` exposes `bulk-preset-select`, `bulk-recipe-name`, and `bulk-recipe-description`, never auto-applies on preset/file load, keeps existing `corpus-authoring.spec.ts` green, and passes new `tests/e2e/rebalance-recipes.spec.ts`.
  4. `npm run recipe:run` defaults to read-only dry-run (0 disk writes), stamps recipe ownership on `--apply` only when simulation passes and no non-owned target conflicts exist, updates modified values and prunes vanished owned files across corpus upgrades (`v8 -> v9`), and refuses missing `content.xml`, corpus/mod overlap, or unowned target files with exit code `2` or `1` and zero disk writes.
- **Required validation & negative checks:**
  - `npm run test:rebalance-recipes` (`5/5 PASS`)
  - `node scripts/run-e2e.mjs tests/e2e/rebalance-recipes.spec.ts` (`1 passed`)
  - `node scripts/run-e2e.mjs tests/e2e/corpus-authoring.spec.ts` (`1 passed`)
  - `npm run typecheck`, `npm run lint`, `npm run test:writers`, `npm run test:action-receipt-coverage`, `npm run test:capabilities`, `npm run test:product-copy`, `npm run precommit:check`, `npm run test:oracles`, `npm run build`, `vscode-extension` `build` + `stage-app` + `probe-app`, and hosted CI `Quality`.
- **Evidence paths:** `docs/plans/2026-12-01-rebalance-recipes.md`, `docs/REBALANCE-RECIPES.md`, `docs/CAPABILITY-GAP.md`.

---

## IMPLEMENT
- **`src/lib/bulkTransformRecipe.ts`:** Extended `x4forge.bulk-transform-recipe.v1` schema with validated optional `name`, `description`, lowercase `tags` (`^[a-z0-9][a-z0-9_-]{0,31}$`), and `gameVersion` fields while omitting blank/unset metadata keys so unnamed recipes keep exact 4-key serialization. Added traversal/absolute rejection on `pathPrefix`, `suggestBulkRecipeFilename`, `recipeOwnershipId`, and 4 corpus-verified presets in `BUILT_IN_BULK_RECIPES` (`0` Node built-in imports).
- **`src/components/BulkTransformPanel.tsx`:** Wired `bulk-preset-select`, `bulk-recipe-name`, and `bulk-recipe-description` inputs into non-guided bulk transform authoring, restoring recipe metadata on `Open recipe` without auto-applying and using `suggestBulkRecipeFilename(recipeName)` on `Save recipe`.
- **`config/durable-writers.json`:** Updated `sourceFingerprint` to `7c89b807e32625f3c224bc7928e48603e7d218402a0ec0cb5ab4f361ab85f9d7` after `BulkTransformPanel.tsx` changed the snippet window around `link.download` (`"anchorDownload": 1` count and owners unchanged).
- **`scripts/x4recipe.ts` & `package.json`:** Added `npm run recipe:run` CLI supporting `--list-presets`, `--preset`, recipe file inputs, read-only default dry-run, `--apply` with `content.xml` and corpus-overlap guards, ownership marker stamping (`<!-- x4forge-recipe: id="..." rule="..." -->`), post-compile `simulateXmlDiff` verification, `RECIPE_MOD_FILE_CONFLICT` abort before any disk write, and vanished-target pruning across X4 corpus updates. Added `npm run test:rebalance-recipes`.
- **`scripts/rebalance-recipes.selftest.ts`, `tests/e2e/rebalance-recipes.spec.ts`, `.github/workflows/quality.yml`:** Added 5-part selftest, Chromium Playwright E2E test, and CI gate (`Prove shareable rebalance recipes and version rerun CLI`).
- **`docs/REBALANCE-RECIPES.md` & `docs/CAPABILITY-GAP.md`:** Documented recipe format, Studio preset workflow, CLI version re-run workflow, and updated Capability Gap row 2 (`#155`) and row 5 (`#157`).

---

## VALIDATE
- `npm run test:rebalance-recipes` (with local X4 9.00 corpus): exit `0` — `5/5 checks PASS` (`xl-capital-hull-boost:43`, `shield-capacity-and-recharge:109`, `projectile-speed-boost:177`, `engine-forward-thrust-boost:172` matched across real base + DLC files, `v8->v9` update+prune, conflict/overlap/cap refusals).
- `npm run test:rebalance-recipes` (CI-like unset corpus env): exit `0` — `5/5 checks PASS`.
- `node scripts/run-e2e.mjs tests/e2e/rebalance-recipes.spec.ts`: exit `0` — `1 passed (19.1s)` (`VERDICT: PASS`).
- `node scripts/run-e2e.mjs tests/e2e/corpus-authoring.spec.ts` (with `X4_XSD_PATH` pointed at local X4 `libraries/` so `FirstRunWizard` stays closed): exit `0` — `2 passed (32.6s)` (`VERDICT: PASS`).
- `npm run typecheck`: exit `0`.
- `npm run test:writers`: exit `0` (`31/31` selftest, `[durable-writer audit] PASS`, `durableWrite selftest: 8/8`).
- `npm run test:action-receipt-coverage`: exit `0` (`147` routes, `74` surfaces).
- `npm run test:capabilities`: exit `0` (`119` capabilities, `412` routes).
- `npm run test:product-copy`: exit `0` (`7` shipped roots, `0` banned mentions).
- `npm run lint -- --max-warnings 600`: exit `0` (`0` errors, `573` warnings).
- `npm run precommit:check`: exit `0`.
- `npm run test:oracles`: exit `0` (`136/136 green`).
- `npm run build` + `vscode-extension` `build` + `stage-app` + `probe-app`: exit `0` (`[staged-app-probe] 33/33 PASS`).

---

## REVIEW
- Schema/metadata backward compatibility & traversal guards -> **done (evidenced)** (`rebalance-recipes.selftest.ts` check 1 + `corpus-authoring.spec.ts`).
- 4 built-in presets verified against X4 9.00 corpus -> **done (evidenced)** (`rebalance-recipes.selftest.ts` check 2).
- Studio UI preset/name/description save/load/preview/apply -> **done (evidenced)** (`rebalance-recipes.spec.ts`).
- CLI dry-run, version upgrade re-run + prune, conflict/overlap/`content.xml` refusals -> **done (evidenced)** (`rebalance-recipes.selftest.ts` checks 3-5).
- **Fresh-eyes check:** `src/lib/bulkTransformRecipe.ts` has `0` Node built-in imports; `config/durable-writers.json` `sourceFingerprint` updated cleanly without altering writer counts; unrelated dirty extension release-metadata files untouched.

---

## CLOSE
- **Status:** `VERIFIED` (Unit 117 / gap #4 on `#157`; keeping `#157` open for remaining multi-gap tracker items 1, 3, and 5).
- **Suggested commit title:** `Add shareable rebalance recipes, presets, and CLI runner (#157)`

---

## AAR
- **Triggers:**
  1. Selftest check 1 initially expected `/lowercase/` instead of `/Recipe tags must match/` (`rebalance-recipes.selftest.ts:142`, fixed immediately).
  2. `npm run test:writers` drifted because editing `src/components/BulkTransformPanel.tsx` changed the `-40..+240` snippet window hashed into `config/durable-writers.json` `sourceFingerprint`; resolved after Plan Mode review by updating `sourceFingerprint`.
  3. `tests/e2e/rebalance-recipes.spec.ts` timed out on the bottom-right `Add 2 validated patches to workspace` button until dismissing `health-card`; `tests/e2e/corpus-authoring.spec.ts` required `X4_XSD_PATH` so `FirstRunWizard` does not intercept clicks on an unconfigured clone.
- **Sustain:** Keeping anonymous recipe JSON strictly 4-key preserved `corpus-authoring.spec.ts` byte-for-byte, and verifying preset XPaths against real X4 9.00 base + DLC XMLs before locking the plan yielded 0 simulation errors across all 501 matched corpus files.
- **Improve work/approach:** Always check `config/durable-writers.json` before modifying any React component with `link.download` or `showSaveFilePicker`, and dismiss both `first-run-wizard` and `health-card` in new Studio Playwright specs.
- **Improve tools:** No tool changes required; durable-writer audit caught the snippet fingerprint shift deterministically.
- **Highest-risk evidenced weakness:** `tests/e2e/corpus-authoring.spec.ts` does not dismiss `first-run-wizard` when booted without X4 schema paths, causing host-dependent E2E timeouts; mitigated here by supplying `X4_XSD_PATH` cleanly outside the diff (or adding a bounded dismissal in a separate E2E hygiene unit).
- **Lessons banked:** `durable-writer-audit.mjs` hashes a `-40..+240` window around registered `.download =` browser outputs, so any edit near `saveRecipe` in `BulkTransformPanel.tsx` requires a `config/durable-writers.json` `sourceFingerprint` update.

