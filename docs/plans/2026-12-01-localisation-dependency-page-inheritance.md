# Unit 110 — Automatic Vanilla & `<dependency>` Localisation Page Inheritance (`#169`)

Task: Wire automatic read-only inheritance of base-game vanilla `t/` pages and declared `<dependency>` extension `t/` pages (both loose XML and packed `.cat`/`.dat`) into `runProjectValidation`, `server.ts`, and `scripts/x4validate.ts` (`#169`), add an isolated CI-enforced selftest suite (`scripts/localisation-dependency-inheritance.selftest.ts`), and close `#169`.
Lane: FULL | Status: VERIFIED

## PLAN
- **Bounded unit:**
  1. **`src/server/projectValidation.ts`:** Add optional `sourceRoot?: string` to `runProjectValidation` options, add bounded LRU/size-bounded caches (`INHERITED_TEXT_PAGE_CACHE`, `EXTENSION_ID_DIR_CACHE`), resolve vanilla base `t/` (unpacked `x4ReferenceRoot/t` preferring English `l044` / `0001` or top-level base numbered `*.cat` archives in `x4GamePath` — never leaking undeclared `extensions/*`) and declared `<dependency id="..."/>` extensions across source parent, workspace, deployed extensions, reference extensions, and packed game extensions (both loose `t/*.xml` and `ext_*.cat`/`.dat`), intersect against `modOnlyTextIndex.ownedPages`, and pass inherited entries automatically to `lintTextReferences` when `opts.dependencyTextFiles` is omitted (read-only `fs` calls only — zero raw `fs` writes).
  2. **`server.ts` & `scripts/x4validate.ts`:** Pass `sourceRoot` into `runProjectValidation` at disk/workspace validation call sites (`server.ts:9666,14074,14780` and `scripts/x4validate.ts:367`).
  3. **`scripts/localisation-dependency-inheritance.selftest.ts`, `package.json`, & `.github/workflows/quality.yml`:** Add 5 deterministic checks in an isolated temp directory (`vanilla_unpacked_page_inheritance`, `declared_sibling_dependency_loose_tfile_and_custom_folder_id`, `undeclared_sibling_mod_never_leaks`, `packed_cat_dat_dependency_inheritance`, `base_game_packed_cat_never_leaks_undeclared_extensions`), expose `npm run test:localisation-deps`, and enforce it in CI `Quality`.
- **Authoritative references:**
  - Owning issue: `https://github.com/KennyG1990/X4_Forge/issues/169`.
  - Shared helpers reused: `parseModManifest` (`src/lib/modDependencyGraph.ts`), `parseCat` + `readEntryText` (`src/lib/x4CatDat.ts`), `buildModTextIndex` (`src/lib/tFileLint.ts`).
  - `no capability-map delta`; `0` new raw `fs` write calls; `config/durable-writers.json` and `config/action-receipt-coverage.json` untouched.
- **Out of scope:** Auto-loading undeclared sibling extensions, adding new HTTP routes/capabilities, or modifying pre-existing dirty `vscode-extension/` release metadata.
- **Risks & rollback:** Risk of slow uncached scans or leaking undeclared extension text IDs; mitigated via `stat`-keyed page caches, strict `<dependency id>` matching via `parseModManifest`, and top-level numbered base `.cat` filtering. Rollback target: `a730f025eb9b18b7ef18bcf225a4b69a6c7239a1`.

## BASELINE
- **Revision:** `a730f025eb9b18b7ef18bcf225a4b69a6c7239a1` (`main == origin/main`), preserving pre-existing dirty `vscode-extension/` release metadata untouched.

## RECONCILE
- **Resources searched:** `src/server/projectValidation.ts`, `src/lib/tFileLint.ts`, `src/lib/modDependencyGraph.ts`, `src/lib/x4CatDat.ts`, `server.ts`, `scripts/x4validate.ts`, `.github/workflows/quality.yml`, `package.json`.
- **Capability-map delta:** `no capability-map delta`.

## IMPLEMENT
- `src/server/projectValidation.ts`: Added bounded `INHERITED_TEXT_PAGE_CACHE` (`64` entries) and `EXTENSION_ID_DIR_CACHE` (`16` entries), `extractPageEntriesMap`, `cachedPageMapFromDiskFile`, `cachedPageMapFromCatArchive`, `collectLooseTFiles`, `resolveExtensionDirById`, and `resolveInheritedDependencyTextFiles`, resolving base-game vanilla `t/` (unpacked or top-level numbered `*.cat`/`.dat`) plus declared `<dependency id="..."/>` extensions across source parent, workspace, deployed, reference, and game extension roots (loose + `ext_*.cat`/`.dat`) intersected with mod-owned `<page id>` sets when `opts.dependencyTextFiles` is omitted, plus optional `sourceRoot?: string` on `runProjectValidation`. Zero raw `fs` write calls added.
- `server.ts` & `scripts/x4validate.ts`: Passed `sourceRoot` into `runProjectValidation` at disk/workspace validation call sites.
- `scripts/localisation-dependency-inheritance.selftest.ts`, `package.json`, & `.github/workflows/quality.yml`: Added isolated 5-check end-to-end selftest (`npm run test:localisation-deps`) and wired it into CI `Quality`.

## VALIDATE
- `npm run test:localisation-deps`: exit `0` (`5/5 PASS`: `vanilla_unpacked_page_inheritance`, `declared_sibling_dependency_loose_tfile_and_custom_folder_id`, `undeclared_sibling_mod_never_leaks`, `packed_cat_dat_dependency_inheritance`, `base_game_packed_cat_never_leaks_undeclared_extensions`).
- `npm run typecheck`: exit `0`.
- `npm run lint -- --max-warnings 600`: exit `0` (`0` errors, `573` pre-existing warnings).
- `npm run test:writers`: exit `0` (`31/31` audit selftest, `PASS`, `8/8` `durableWrite`).
- `npm run test:action-receipt-coverage`: exit `0` (`147` routes, `74` surfaces).
- `npm run test:capabilities`: exit `0` (`119` capabilities, `412` routes).
- `npm run test:routes`: exit `0` (`846/846 PASS`).
- `npm run precommit:check`: exit `0` (`[precommit] OK`).
- `npm run test:oracles`: exit `0` (`136/136 green`).

## REVIEW
- Point-by-point vs `#169` remaining follow-up:
  1. Automatic vanilla base `t/` page inheritance (unpacked + packed base `.cat`/`.dat` without leaking undeclared extensions) -> `done (evidenced)`
  2. Automatic declared `<dependency id="..."/>` `t/` page inheritance (loose XML + packed `ext_*.cat`/`.dat`, refusing undeclared siblings) -> `done (evidenced)`
  3. Validation caller wiring (`server.ts`, `scripts/x4validate.ts`) + CI gate (`test:localisation-deps`) -> `done (evidenced)`

## CLOSE
- **Status:** `VERIFIED`
- **Remaining risks / deferred work:** None (monitor CI `Quality` on `main`, then close `#169`).
- **Suggested commit title:** `feat(validation): auto-inherit vanilla and declared dependency t-file pages (#169)`

## AAR
- **Triggers:** None (clean execution on first attempt; FULL lane 4-part summary below).
- **Sustain:** Checking `resolveXsdConfig()` read behavior and verifying zero raw `fs` write calls kept `config/durable-writers.json` untouched and every gate green on the first run.
- **Improve work/approach:** None needed.
- **Improve tools:** None needed.
- **Highest-risk evidenced weakness:** `No evidenced risk delta`.
- **Lessons banked:** Repository plan record stored in `docs/plans/2026-12-01-localisation-dependency-page-inheritance.md`.
