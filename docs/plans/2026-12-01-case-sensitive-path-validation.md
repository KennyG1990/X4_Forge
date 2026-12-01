# Unit 105 — Cross-Platform Case-Sensitive Path, Reference, & Catalog Validation (`#168`)

Task: Audit existing case-sensitivity path checks against vanilla X4 `9.00` + official DLC corpora and implement deterministic cross-platform case-sensitive path validation covering (1) case-folded duplicate path collisions (`extensionProject.ts`), (2) project-wide reference/manifest/top-level-dir case mismatches (`pathCaseLint.ts` -> `projectValidation.ts` -> `/agent/path-case-lint-selftest`), and (3) mixed-case generated catalog warnings (`x4CatDat.ts` + `artifactPackager.ts`).
Lane: FULL | Status: VERIFIED (packaged VSIX IDE verification deferred on `#168` until next release cut)

## PLAN
- **Bounded unit:**
  1. **Duplicate path collision detection (`src/lib/extensionProject.ts`):**
     - Add `'case_collision_path'` to `ProjectIssue['code']`.
     - Group distinct `normPath(f.path)` spellings by lowercase key in `validateProjectStructure`; emit `case_collision_path` (`severity: 'error'`) when `>= 2` distinct case variants claim the same folded path. Keep exact duplicate same-case paths on `'duplicate_path'`.
     - Add positive and negative checks to `runExtensionProjectSelftest()`.
  2. **Pure case-sensitive path & reference lint (`src/lib/pathCaseLint.ts`):**
     - `lintPathCase({ files, modId, catalogPaths })`:
       - `manifest_case`: flag `content.xml` / `ui.xml` root casing mismatches (`Content.xml`, `UI.xml`) and standard X4 top-level directories with uppercase letters (`MD/`, `Libraries/`, etc.); keep valid loose mixed-case basenames such as `t/0001-L044.xml` clean (`#94`).
       - `reference_mismatch`: check `ui.xml` `<file name="..."/>`, `index/macros.xml` & `index/components.xml` `<entry value="..."/>` (including `extensions/<modId>/...` self-prefix checks while skipping other extensions), and `libraries/icons.xml` `<icon texture="..."/>` (including `.dds`/`.tga`/`.gz`/`.dds.gz`) against exact vs folded project file paths with exact `line` and `sourceRef`.
       - `catalog_mixed_case`: flag mixed-case entries in `catalogPaths`.
     - Export `runPathCaseLintSelftest()` covering positive, negative, and external-extension skip cases.
  3. **Wire validation & oracle registration (`src/server/projectValidation.ts`, `server.ts`):**
     - Add `pathCaseWarnings` summary count, `pathCase` field, `lintPathCase` invocation, and `flattenProjectValidationRaw` projection (`path_case.<kind>`, `warning`) in `src/server/projectValidation.ts`.
     - Register `"path-case-lint-selftest": runPathCaseLintSelftest` in `server.ts`.
  4. **Generated catalog mixed-case warnings (`src/lib/x4CatDat.ts`, `src/lib/artifactPackager.ts`):**
     - Add `warnings: string[]` to `CatDatLayout` and `CatDatPackResult`; emit non-blocking warnings when valid non-colliding catalog entries contain uppercase letters (`planCatDatCatalogs` -> `writeCatDatLayout` -> `forecastCatalogArtifact`).
     - Extend `runCatDatSelftest()` with positive mixed-case and clean lowercase checks.
- **Authoritative references:**
  - Owning issue: `https://github.com/KennyG1990/X4_Forge/issues/168`; `#94` loose translation filename compatibility.
  - Vanilla X4 `9.00` base (`2,464` files across `md`, `aiscripts`, `libraries`, `t`, `ui`, `maps`, `index`) + 6 official DLCs (`100,529` files): `0` mixed-case filenames, `0` case collisions.
  - `no capability-map delta`; `0` new raw `fs.*` writers; `0` capability contract schema mutations.
- **In scope:** `src/lib/extensionProject.ts`, `src/lib/pathCaseLint.ts`, `src/lib/x4CatDat.ts`, `src/lib/artifactPackager.ts`, `src/server/projectValidation.ts`, `server.ts`, and this plan/close document.
- **Out of scope:** Pre-existing dirty `vscode-extension/` release files, altering `#94` loose filename acceptance, or external mod mutations.
- **Risks & rollback:**
  - Risk: False positives on vanilla/DLC `macros.xml` / `components.xml` / `icons.xml` references or existing `route-integration.mjs` fixtures; mitigated by requiring an exact folded match in project files (never guessing external missing targets) and sweeping all `2,464` vanilla + `100,529` DLC files + full repo gates before commit.
  - Rollback target: `76b1a0c54cf19d21fe000949c386031ea1af10a1`.

## BASELINE
- **Revision:** `76b1a0c54cf19d21fe000949c386031ea1af10a1` (`main == origin/main`), preserving pre-existing dirty `vscode-extension/` files untouched.

## RECONCILE
- **Existing checks found:**
  - `src/lib/artifactPipeline.ts`: rejects post-pack case collisions (`Generated/Artifact passthrough/Artifact source paths collide after case normalization`).
  - `src/lib/x4CatDat.ts`: `planCatDatCatalogs` rejects case-folded collisions (`Catalog entries collide after case normalization`) and `src/lib/artifactPackager.ts` checks root catalog conflicts.
  - `src/lib/modCompiler.ts` + `#94`: translation filename case preservation.
- **Gaps found:**
  - `validateProjectStructure` (`src/lib/extensionProject.ts`) only detected exact `duplicate_path`, missing case-folded collisions (`md/Main.xml` + `md/main.xml`).
  - No project-wide validation check inspected `ui.xml`, `index/macros.xml`, `index/components.xml`, or `libraries/icons.xml` references whose target exists only with a different case, nor `Content.xml` / `UI.xml` / `MD/` directory casing.
  - `planCatDatCatalogs` / `writeCatDatLayout` / `forecastCatalogArtifact` errored on collisions but emitted zero warning for mixed-case entries packed into `.cat`/`.dat`.
- **Capability-map delta:** `no capability-map delta`.

## IMPLEMENT
- `src/lib/extensionProject.ts`: Added `'case_collision_path'` (`severity: 'error'`) to `ProjectIssue['code']`, grouped distinct `normPath(f.path)` spellings by folded key in `validateProjectStructure`, and added 2 selftests (`33/33`).
- `src/lib/pathCaseLint.ts`: Created pure cross-platform case-sensitivity linter (`lintPathCase`, `manifest_case`, `reference_mismatch`, `catalog_mixed_case`) + `runPathCaseLintSelftest()` (`10/10`), scoping `index/macros.xml` and `index/components.xml` checks to resolved project target paths containing uppercase letters (`actual !== actual.toLowerCase()`).
- `src/lib/x4CatDat.ts`: Added `warnings: string[]` to `CatDatLayout` and `CatDatPackResult`, emitted non-blocking mixed-case catalog entry warnings in `planCatDatCatalogs` and forwarded them in `writeCatDatLayout`, plus 2 checks in `runCatDatSelftest()` (`17/17`).
- `src/lib/artifactPackager.ts`: Forwarded `warnings: catalogs.warnings` in `forecastCatalogArtifact` and added `warnings: []` to `emptyCatalogs`.
- `src/server/projectValidation.ts`: Wired `lintPathCase` (`pathCaseWarnings`, `pathCase`, `flattenProjectValidationRaw` projection under `path_case.<kind>` at `warning` severity).
- `server.ts`: Registered `"path-case-lint-selftest": runPathCaseLintSelftest`.
- `config/durable-writers.json` & `config/forge-route-dispositions.json`: Updated `sourceFingerprint` and registered `"src/lib/pathCaseLint.ts"` + `"GET /api/agent/path-case-lint-selftest"` (`public-selftest`).
- Pre-existing dirty `vscode-extension/` release metadata files were preserved untouched and unstaged.

## VALIDATE
- Focused selftests: `runExtensionProjectSelftest()` -> `33/33` pass; `runPathCaseLintSelftest()` -> `10/10` pass; `runCatDatSelftest()` -> `17/17` pass.
- Negative-path check (planted `#168` fixture in project validation): `PASS` — emitted `project.case_collision_path` error and `path_case.reference_mismatch` warning.
- Real X4 corpus sweeps (0 false positives, 0 collisions):
  - Vanilla X4 `9.00` base: `2,465` files, `7,206` checked refs -> `0` findings, `0` collisions.
  - 6 official DLCs (`100,529` files total across `ego_dlc_boron`, `ego_dlc_mini_01`, `ego_dlc_pirate`, `ego_dlc_split`, `ego_dlc_terran`, `ego_dlc_timelines`) -> `0` findings, `0` collisions.
  - Consumer mod content directories: `535` files, `468` checked refs -> `0` findings, `0` collisions.
- Repo gates:
  - `npm run test:writers` -> `31/31` PASS (`durableWrite selftest: 8/8`).
  - `npm run test:capabilities` -> PASS (`119` capabilities, `412` disposed literal routes, `120` MCP aliases, `54` UI-action parity rows).
  - `npm run test:action-receipt-coverage` -> PASS (`147` routes, `74` surfaces).
  - `npm run test:native-deploy-mcp` -> PASS (`6/6`).
  - `npm run typecheck` -> exit `0`.
  - `npm run lint -- --max-warnings 600` -> `0` errors (`573` warnings).
  - `npm run test:routes` -> exit `0`.
  - `npm run precommit:check` -> PASS (`OK`).
  - `npm run test:oracles` -> PASS (`136/136 green`).

## REVIEW
- Requirement check:
  - Case-folded duplicate path collision error (`case_collision_path`) -> done (evidenced).
  - Project-wide manifest, top-level dir, `ui.xml`, `index/macros.xml`, `index/components.xml`, and `libraries/icons.xml` case mismatch detection while preserving `#94` loose translation filenames -> done (evidenced).
  - Mixed-case generated catalog warnings across `x4CatDat.ts` & `artifactPackager.ts` -> done (evidenced).
  - Packaged VSIX / installed IDE verification -> deferred on `#168` until next release cut.
- Fresh-eyes diff review: confirmed all `Empty` / default branches (`emptyCatalogs`), capability dispositions, and durable-writer fingerprints are synchronized, with zero changes outside Unit 105 scope.

## CLOSE
- **Status:** `VERIFIED` (repo/runtime/oracle gates complete; packaged VSIX IDE check tracked on `#168`).
- **Remaining risks / deferred work:** Packaged VSIX check upon release cut.
- **Suggested commit title:** `feat(validation): add cross-platform case-sensitive path, reference, and catalog checks (#168)`

## AAR
- **Triggers:** Plan adjustment during corpus sweep (initial `index/macros.xml` / `index/components.xml` check hit mixed-case vanilla/DLC entries targeting lowercase files), `emptyCatalogs` type update in `artifactPackager.ts`, and `durable-writers.json` + `forge-route-dispositions.json` registry updates.
- **Sustain:** Running vanilla X4 `9.00` + 6 official DLC corpus sweeps before finalizing rules uncovered X4's lowercasing index loader behavior and prevented false positives.
- **Improve work/approach:** Check all fallback `CatDatPackResult` literals and `config/forge-route-dispositions.json` entries upfront whenever adding result fields or a new `/api/agent/*-selftest` module.
- **Improve tools:** `scripts/durable-writer-audit.mjs --print-current` and `scripts/capability-contract-audit.ts` deterministically caught manifest drift.
- **Highest-risk evidenced weakness:** `No evidenced risk delta` after scoping index target warnings strictly to uppercase resolved project filenames.
