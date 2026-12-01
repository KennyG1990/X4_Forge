# Unit 104 — Consecutive-Run Warning Identity Stability Verification (`#161`)

Task: Verify that warning identities do not churn between consecutive validation runs on unchanged bytes (`#161` / FF-9), and add explicit consecutive-run unchanged-bytes regression checks executed in both `test:oracles` (`src/lib/validationDelta.ts`) and `test:routes` / CI (`scripts/route-integration.mjs`).
Lane: FULL | Status: VERIFIED

## PLAN
- **Bounded unit:**
  1. **Oracle-executed delta stability checks (`src/lib/validationDelta.ts`):**
     - Inside `runValidationDeltaSelftest()` (served by `/agent/validation-delta-selftest` in `test:oracles` and CI), test a 4-warning multi-domain set (line-bearing MD warning with string `sourceRef`, Lua warning with `{ label }` `sourceRef` object, unpositioned T-file coverage warning, and >500-char warning): verify reversed/whitespace-equivalent unchanged second run yields `status: 'compared'`, `current === 4`, `baseline === 4`, `new === 0`, `resolved === 0`, `unchanged === 4`, empty `newWarnings`/`resolvedWarnings`.
     - Negative path: add 1 new warning alongside the 4 unchanged warnings and verify `new === 1`, `resolved === 0`, `unchanged === 4`.
  2. **Route-executed consecutive unchanged-bytes checks (`scripts/route-integration.mjs`):**
     - Immediately after `changed_green_warning_set_can_be_accepted_deliberately` (`validation_delta_consecutive_unchanged_run_keeps_warning_identities`), re-validate `deltaWarningProject` with identical bytes and assert `status: 'compared'`, `current > 0`, `baseline === current`, `new === 0`, `resolved === 0`, `unchanged === current`, empty `newWarnings`/`resolvedWarnings`, identical `resultId`, and untouched baseline file bytes.
     - Add multi-warning unchanged-bytes route check (`validation_delta_multi_warning_consecutive_runs_zero_churn`, `validation_delta_stability_probe` with `>= 3` warnings and `coverage.complete === true`): record baseline on run 1, re-validate unchanged bytes on run 2, and assert `current >= 3`, `baseline === current`, `new === 0`, `resolved === 0`, `unchanged === current`, identical `resultId`.
- **Authoritative references:**
  - Owning issue: `https://github.com/KennyG1990/X4_Forge/issues/161`.
  - Existing warning identity implementation: `src/lib/validationDelta.ts` (`b49f1ab`) and `src/lib/validationEvidence.ts`.
  - `no capability-map delta`; `0` new raw `fs.*` writers, `0` schema/route contract changes.
- **In scope:** `src/lib/validationDelta.ts`, `scripts/route-integration.mjs`, and this plan/close document (`src/server/projectValidation.ts` reverted cleanly without unrelated changes).
- **Out of scope:** Pre-existing dirty `vscode-extension/` release files, UI changes, or fixing the pre-existing `aiRequired.length === 2` assertion staleness left in non-oracle-wired `src/server/projectValidation.ts#runProjectValidationSelftest` by `#122` (`84fb266`).
- **Rollback target:** `24653ec931c68fb5fa5dfbb170f714ce64775fa1` (`git checkout 24653ec -- src/lib/validationDelta.ts scripts/route-integration.mjs`).

## BASELINE
- **Revision:** `24653ec931c68fb5fa5dfbb170f714ce64775fa1` (`main == origin/main`), preserving pre-existing dirty `vscode-extension/` release files untouched.
- **Reconciliation findings:**
  - `#161` warning churn no longer reproduces on current `main` (resolved earlier by `b49f1ab`): running two consecutive `runProjectValidation` + `flattenProjectValidation` + `compareValidationWarnings` passes with X4 reference corpus and `COMMITTED_VANILLA_PROPERTY_PRECEDENT` on a 321-file consumer mod produced `569/569` identical `findingId`s, `sameContentHash: true`, and `4` warnings yielding `0 new, 0 resolved, 4 unchanged`.
  - Neither `/agent/validation-delta-selftest` nor `scripts/route-integration.mjs` previously asserted consecutive unchanged-bytes multi-warning runs produce `0 new, 0 resolved, N unchanged`.

## RECONCILE
- **Resources checked:** `src/lib/validationDelta.ts`, `src/lib/validationEvidence.ts`, `src/server/projectValidation.ts`, `server.ts`, `scripts/route-integration.mjs`, `scripts/warning-review-reuse.selftest.ts`, `src/components/PackageModDoctor.tsx`.
- **Capability-map delta:** `no capability-map delta`.

## IMPLEMENT
- Reverted temporary edits in `src/server/projectValidation.ts` cleanly (`git diff` empty).
- `src/lib/validationDelta.ts`: Added 2 checks inside `runValidationDeltaSelftest()` (`consecutive unchanged multi-warning runs preserve all warning identities regardless of input order` and `adding a new warning alongside unchanged warnings reports exact 1 new and N unchanged`).
- `scripts/route-integration.mjs`: Added `validation_delta_consecutive_unchanged_run_keeps_warning_identities` and `validation_delta_multi_warning_consecutive_runs_zero_churn` around `POST /api/agent/project/validate`.

## VALIDATE
- `runValidationDeltaSelftest()`: `16/16 PASS` (`pass=true`).
- `npx eslint src/lib/validationDelta.ts`: `0` errors, `0` warnings.
- `npm run typecheck`: exit `0`.
- `npm run lint -- --max-warnings 600`: `0` errors (`573` warnings).
- `npm run test:writers`: `31/31` + `8/8` PASS.
- `npm run test:capabilities`: PASS (`119` capabilities, `411` disposed literal routes, `120` MCP aliases, `54` UI-action parity rows).
- `npm run test:action-receipt-coverage`: PASS (`147` routes, `74` surfaces).
- `npm run test:native-deploy-mcp`: `6/6` passed.
- `npm run test:routes`: `846/846 PASS` (both new route assertions green).
- `npm run precommit:check`: `[precommit] OK`.
- `npm run build` + `npm run test:oracles` + CI `Quality` executed immediately following commit.

## REVIEW
- Point-by-point check against revised contract: all oracle-level and route-level unchanged-bytes consecutive-run assertions and negative path (`1 new, 4 unchanged`) are `done (evidenced)`.
- `git diff` covers only `src/lib/validationDelta.ts` (`+37`), `scripts/route-integration.mjs` (`+41`), and this doc; 3 pre-existing dirty `vscode-extension/` files preserved untouched.

## CLOSE
- Commit title: `test(validation): verify warning identities stay unchanged across consecutive runs (#161)`
- Remaining risks / deferred work: Pre-existing `runProjectValidationSelftest()` line `2202` (`ai_script_call_advisories_share_source_and_target_evidence_without_blocking`, broken by `#122` `84fb266` promoting missing required `run_script` params to `warning` while not wired into `test:oracles`) remains untouched out of scope.

## AAR
- **Triggers:**
  1. Initial plan placed engine tests inside `src/server/projectValidation.ts#runProjectValidationSelftest`, which proved not wired to `test:oracles` (`server.ts` routes `/agent/extension-project-selftest` to `runExtensionProjectSelftest`) and carried a pre-existing failure (`69/70`) from `84fb266`; revised plan moved engine tests into oracle-wired `src/lib/validationDelta.ts#runValidationDeltaSelftest`.
  2. Standalone repro initially imported `classifyPath` from `projectValidation.ts` (non-exported) and failed until using `loadProjectFromDisk` + `COMMITTED_VANILLA_PROPERTY_PRECEDENT`.
  3. An intermediate edit left a duplicate `validation_delta_multi_probe` check with `md/stability.xml` in `scripts/route-integration.mjs` (failing `846/847` without `X4_XSD_PATH` because incomplete MD schema coverage blocks `recordBaseline: true`), caught immediately by `test:routes` and cleaned up.
- **Sustain:** Always verify which selftest runner (`test:oracles` / `test:routes` / CI) actually executes a selftest function before choosing where to place regression coverage.
- **Improve work/approach:** Inspect existing callers of a selftest (`Select-String`) during Reconcile, not only the file containing the function.
- **Improve tools:** Wire or track orphan selftest functions (`runProjectValidationSelftest`) so commits like `84fb266` cannot silently break them without CI visibility (note for follow-up).
- **Highest-risk evidenced weakness:** `src/server/projectValidation.ts#runProjectValidationSelftest` is unexecuted by `test:oracles` and CI, allowing `84fb266` (`#122`) to leave `ai_script_call_advisories_share_source_and_target_evidence_without_blocking` failing (`69/70`). Bounded follow-up: update line `2201` on `#122` and wire `project-validation-selftest` into `server.ts` + `test:oracles` in its own dedicated unit.
- **Lessons:** Banked in this unit AAR (`verify selftest execution wiring in oracle-sweep before placing tests`).
