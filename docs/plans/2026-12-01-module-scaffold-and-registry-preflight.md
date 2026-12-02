# Unit 114 Plan & Record — Module Scaffold & Registry Preflight (#165)

Task: Add a `register a new module` scaffold (`npm run module:scaffold`) that atomically creates/adopts a module, updates `ui.xml` / `content.xml` / `forge.checks.json`, executes declared `forge.registries.json` project registry hooks inside isolated staging, and runs a read-only `--preflight` naming every required registry or missing hook before project gates execute (`KennyG1990/X4_Forge#165`).
Lane: FULL | Status: VERIFIED

## BASELINE
- Revision: `d7b4b076887d9ac189f17067cbf3dc873915fbda` (`origin/main`)
- Pre-existing unrelated dirty files preserved untouched: `vscode-extension/CHANGELOG.md`, `vscode-extension/package.json`, `vscode-extension/release-notes.json`.
- Rollback target: `git checkout -- package.json .github/workflows/quality.yml AGENT-USING-THE-FORGE.md scripts/x4validate-gates.ts` and remove newly added `src/lib/moduleScaffold.ts`, `scripts/x4module.ts`, `scripts/module-scaffold.selftest.ts`, and this record if reverted.

## RECONCILE
- Reused existing infrastructure:
  - `src/lib/x4UiSourceBundle.ts`: `buildX4UiSourceBundle`, `buildX4MenuLuaRuntimeInventory`, and `addX4UiSourceBundleRegistration` (byte-local `<file name="..." />` insertion into `ui.xml` preserving comments, `<dependency>`, `<savedvariable>`, and line endings).
  - `src/server/projectCheckProposal.ts`: `inspectProjectCheckProposal` and `isProjectCheckRelativeFile` for validating `forge.checks.json` and safe relative file paths.
  - `src/lib/validationEvidence.ts`: `readContentManifestIdentity` for `content.xml` manifest verification.
  - `src/lib/extensionProject.ts`: `buildContentXml` for deterministic root `content.xml` generation when missing, and `loadProjectFromDisk` in `src/server/projectValidation.ts`.
  - `scripts/x4validate-gates.ts`: `computeCliArtifactManifest`, `resolveCliPythonExecutable`, and `runIsolatedCliProjectGates` for isolated parallel execution of `forge.checks.json` project gates.
- Couplings checked:
  - `scripts/durable-writer-audit.mjs` (`npm run test:writers`) audits `src/**`, `vscode-extension/src/**`, `vscode-extension/mcp/**`, and `server.ts`. Keeping `src/lib/moduleScaffold.ts` 100% filesystem-free (`0` `fs` calls) and keeping all CLI staging/hook execution in `scripts/x4module.ts` preserved `config/durable-writers.json` and `config/action-receipt-coverage.json`.
  - `vscode-extension/scripts/stage-app.mjs` and `vscode-extension/scripts/inspect-vsix.mjs` enforce a fixed `dist/` file allowlist; exposing `module:scaffold` via `tsx scripts/x4module.ts` left `dist/` untouched.
- Capability-map delta: no capability-map delta (new CLI + pure library helper following existing CLI command conventions in `package.json`).
- 3-strike / hazard-sweep check: no 3-strike component touched; preflight and staged mutation enforce path containment, reject symlinks and traversal paths, and refuse missing hooks before executing gates or touching the real mod tree.

## PLAN
- **Bounded unit & authoritative references:**
  - Issue `#165` requirements:
    1. A `'new module'` / register-module action (`--add` for new starter stub, `--register` for adopting an existing file on disk) that updates `ui.xml`, `content.xml` (if absent), declared `forge.checks.json` `covers` lists, and runs an ordered list of declared project registry hooks from `forge.registries.json`.
    2. A preflight (`--preflight`, plus pre-mutation gating inside `--add` / `--register`) that names every registry a module change requires and names any missing hook (`missing-hook` / `missing-hook-script`) **before** any project gate runs.
    3. Validation guarantees: adding/registering a module through the action leaves declared registries consistent; a missing hook is named before any gate runs; any failing hook or gate leaves the real mod directory unchanged.
- **In scope:**
  - `src/lib/moduleScaffold.ts` (pure, `0` `fs` calls)
  - `scripts/x4module.ts` (staged atomic scaffold CLI + read-only `--preflight`)
  - `scripts/x4validate-gates.ts` (export `resolveCliPythonExecutable`)
  - `scripts/module-scaffold.selftest.ts`
  - `package.json` (`module:scaffold`, `test:module-scaffold`)
  - `.github/workflows/quality.yml`
  - `AGENT-USING-THE-FORGE.md`
- **Out of scope:**
  - New HTTP routes or Studio panel buttons in this slice.
  - Client-project-specific Python scripts outside declarative `forge.registries.json` manifests.

## IMPLEMENT
- **Actual bounded changes:**
  - `src/lib/moduleScaffold.ts`: implemented strict `forge.registries.json` `v1` manifest parser (`parseModuleRegistriesManifest`), `.gitignore`-style relative glob matcher (`matchesModuleGlob`), starter stubs (`defaultModuleStarterStub` for `.lua`, `md/*.xml`, `aiscripts/*.xml`, generic `.xml`), `registerLuaInUiXml` (wrapping `buildX4MenuLuaRuntimeInventory` and `addX4UiSourceBundleRegistration` while preserving existing comments/dependencies), `ensureProjectCheckCoverageEntry`, read-only `preflightModuleRegistries`, and `planModuleScaffoldMutations`.
  - `scripts/x4validate-gates.ts`: exported existing `resolveCliPythonExecutable`.
  - `scripts/x4module.ts`: implemented `--preflight` (read-only, auto-discovering uncommitted/matching module files or explicit `--module` paths), `--add <path>`, `--register <path>`, `--dry-run`, `--run-gates`, isolated staging under `os.tmpdir()/x4forge-module-stage-*`, symlink/containment checks, ordered Python hook execution, post-hook `preflightAfter` verification, isolated `forge.checks.json` gates, and atomic commit-back only on full pass.
  - `scripts/module-scaffold.selftest.ts`, `package.json`, `.github/workflows/quality.yml`, and `AGENT-USING-THE-FORGE.md`.
- **Scope changes:** none.

## VALIDATE
- `npm run test:module-scaffold` -> exit `0` (`Module scaffold & registry preflight selftest: 6/6 checks PASS (--add + 3 hooks + gates, missing-hook preflight gate guard, rollback on hook fail, --register existing file, read-only --preflight, clean temp cleanup)`).
- `npm run typecheck` -> exit `0` (`tsc --noEmit`).
- `npm run lint -- --max-warnings 600` -> exit `0`.
- `npm run test:writers` -> exit `0`.
- `npm run test:action-receipt-coverage` -> exit `0`.
- `npm run test:capabilities` -> exit `0` (`Capability contract audit PASS: 119 capabilities, 412 disposed literal routes`).
- `npm run test:product-copy` -> exit `0` (`PRODUCT COPY CHECK PASS (7 shipped root(s), 0 banned mentions)`).
- `npm run test:routes` -> exit `0`.
- `npm run precommit:check` -> exit `0`.
- `npm run test:oracles` -> exit `0` (`[oracle-sweep] 136/136 green`).
- `npm run build && npm run build --prefix vscode-extension && npm run stage-app --prefix vscode-extension && npm run probe-app --prefix vscode-extension` -> exit `0` (`[staged-app-probe] 33/33 PASS`).

## REVIEW
- `#165` requirement breakdown:
  - New/register module action updating `ui.xml`, `content.xml`, `forge.checks.json`, and running declared project registry hooks -> `done (evidenced)` (`planModuleScaffoldMutations`, `scripts/x4module.ts`, selftest checks 1 & 4).
  - Preflight naming every required registry and any missing hook before gates run -> `done (evidenced)` (`preflightModuleRegistries`, `--preflight`, selftest checks 2 & 5).
  - Transactional rollback on failing hook/gate and temp cleanup -> `done (evidenced)` (`scripts/x4module.ts`, selftest checks 3 & 6).
- Fresh-eyes diff check: verified `src/lib/moduleScaffold.ts` has `0` `fs` calls; verified `addX4UiSourceBundleRegistration` receives `otherLuaFiles` excluding the target when registering an unregistered on-disk Lua file so duplicate-source checks never false-trigger; verified `manifestStatus === 'invalid'` matches `X4MenuLuaRuntimeInventory`.

## CLOSE
- Status: `VERIFIED`
- Remaining risks / deferred work: none within CLI/library scope; Studio panel wrapper remains optional future work if desired.
- Suggested commit title: `Add module scaffold CLI and registry preflight (#165)`

## AAR
- Trigger: `typecheck` failed on first run due to unnarrowed optional fields (`uiXml`, `contentXml`, `description`, `ParsedModuleRegistriesManifest.error`) and checking `'malformed'` instead of `'invalid'` on `uiInventory.manifestStatus`.
- **Sustain:** Staging all writes and Python hooks inside an isolated temporary directory and running post-hook preflight + `forge.checks.json` gates before committing back kept the fixture clean under all failure/rollback scenarios (`6/6 PASS` on first run).
- **Improve work/approach:** Verify discriminated union literal values directly against `x4UiSourceBundle.ts` (`'absent' | 'invalid' | 'known'`) before writing type comparisons rather than relying on memory from internal `xml.status`.
- **Improve tools:** `tsc --noEmit` caught the literal mismatch (`'malformed'` vs `'invalid'`) deterministically before runtime tests could silently misclassify invalid `ui.xml`.
- **Highest-risk evidenced weakness:** Projects declaring `mustContain: "none"` rely on their declared Python hook script's own exit code and idempotence because preflight cannot statically prove content membership without a token match; covered in staging by enforcing post-hook `preflightAfter` + optional `--run-gates` before commit.
- **Lessons banked:** Project lesson noted in this record (`manifestStatus` literal check + passing `otherLuaFiles` when registering existing Lua modules).
