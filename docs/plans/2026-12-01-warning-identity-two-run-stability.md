# Unit 104 — Consecutive-Run Warning Identity Stability Verification (`#161`)

Task: Verify that warning identities do not churn between consecutive validation runs on unchanged bytes (`#161` / FF-9), and add explicit consecutive-run unchanged-bytes regression checks across both the oracle-executed warning delta suite (`src/lib/validationDelta.ts` -> `/agent/validation-delta-selftest`) and the live HTTP validation route suite (`scripts/route-integration.mjs`).
Lane: FULL | Status: VERIFIED

## PLAN
- **Bounded unit:**
  1. **Oracle-executed multi-warning regression checks (`src/lib/validationDelta.ts`):**
     - Inside `runValidationDeltaSelftest()` (`/agent/validation-delta-selftest`), build a 4-warning multi-domain set (line-bearing MD warning with string `sourceRef`, Lua warning with `{ label }` `sourceRef` object, unpositioned T-file coverage warning, and >500-char warning), record snapshot via `createValidationBaselineSnapshot`, and verify `compareValidationWarnings` on reversed/whitespace-normalized unchanged bytes returns `status: 'compared'`, `current: 4`, `baseline: 4`, `new: 0`, `resolved: 0`, `unchanged: 4`, empty `newWarnings`/`resolvedWarnings`.
     - Negative path: add one new missing text ID warning alongside those 4 warnings and assert `counts.new === 1`, `counts.resolved === 0`, `counts.unchanged === 4`.
  2. **Route-level regression checks (`scripts/route-integration.mjs`):**
     - Immediately after `deltaWarningRecord` (`POST /api/agent/project/validate` with `recordBaseline: true`), run an unchanged second request (`deltaUnchanged`) and assert `status: 'compared'`, `current === baseline > 0`, `new === 0`, `resolved === 0`, `unchanged === current`, matching `resultId`, and untouched baseline file bytes.
     - Run a multi-warning (`>= 3` warnings across 3 language files / 2 pages) `stabilityProbeProject` through two consecutive `POST /api/agent/project/validate` calls (`recordBaseline: true` then unchanged repeat) and assert `status: 'compared'`, `current: 3`, `baseline: 3`, `new: 0`, `resolved: 0`, `unchanged: 3`, and matching `resultId`.
- **Authoritative references:**
  - Owning issue: `https://github.com/KennyG1990/X4_Forge/issues/161`.
  - Existing warning identity implementation: `src/lib/validationDelta.ts` (`b49f1ab`) and `src/lib/validationEvidence.ts`.
  - `no capability-map delta`; `0` new raw `fs.*` writers, `0` schema/route contract changes.
- **In scope:** `src/lib/validationDelta.ts`, `scripts/route-integration.mjs`, and this plan/close document.
- **Out of scope:** Pre-existing dirty `vscode-extension/` release files, `src/server/projectValidation.ts` (including pre-existing `#122` staleness in non-oracle `runProjectValidationSelftest`), or altering warning-identity hashing semantics (since `#161` no longer reproduces on `main`).
- **Risks & rollback:**
  - Rollback target: `24653ec931c68fb5fa5dfbb170f714ce64775fa1` (`git checkout 24653ec -- src/lib/validationDelta.ts scripts/route-integration.mjs`).

## BASELINE
- **Revision:** `24653ec931c68fb5fa5dfbb170f714ce64775fa1` (`main == origin/main`), preserving pre-existing dirty `vscode-extension/` release files untouched.
- **Reconciliation findings:**
  - `#161` warning churn no longer reproduces on current `main` (resolved earlier by `b49f1ab`): running two consecutive `runProjectValidation` + `flattenProjectValidation` + `compareValidationWarnings` passes with X4 reference corpus and `COMMITTED_VANILLA_PROPERTY_PRECEDENT` on a 321-file consumer mod produced `569/569` identical `findingId`s, `sameContentHash: true`, and `4` warnings yielding `0 new, 0 resolved, 4 unchanged`.
  - During execution, reconciled that `runProjectValidationSelftest()` in `src/server/projectValidation.ts` is not wired into `server.ts` / `test:oracles` and currently fails check `65/70` due to pre-existing `#122` commit `84fb266` severity change; reverted `src/server/projectValidation.ts` cleanly and placed the Unit 104 regression tests into the actually executed `runValidationDeltaSelftest()` + `scripts/route-integration.mjs`.

## RECONCILE
- **Resources checked:** `src/lib/validationDelta.ts`, `src/lib/validationEvidence.ts`, `src/server/projectValidation.ts`, `server.ts`, `scripts/route-integration.mjs`, `scripts/warning-review-reuse.selftest.ts`, `src/components/PackageModDoctor.tsx`.
- **Capability-map delta:** `no capability-map delta`.

## IMPLEMENT
- `src/lib/validationDelta.ts`: Added 2 checks in `runValidationDeltaSelftest()` (`consecutive unchanged multi-warning runs preserve all warning identities regardless of input order` and `adding a new warning alongside unchanged warnings reports exact 1 new and N unchanged`).
- `scripts/route-integration.mjs`: Added `validation_delta_consecutive_unchanged_run_keeps_warning_identities` (`1` unchanged warning) and `validation_delta_multi_warning_consecutive_runs_zero_churn` (`3` unchanged multi-file/page warnings) against live `POST /api/agent/project/validate`.
- `src/server/projectValidation.ts`: Reverted initial edits so unrelated `#122` selftest staleness stays untouched in its own issue scope.

## VALIDATE
- `runValidationDeltaSelftest()`: `16/16` PASS (`pass=true`).
- `npx eslint src/lib/validationDelta.ts`: `0` errors, `0` warnings.
- `npm run typecheck`: exit `0`.
- `npm run lint -- --max-warnings 600`: `0` errors (`573` warnings).
- `npm run test:writers`: `31/31` + `8/8` PASS.
- `npm run test:capabilities`: PASS (`119` capabilities, `411` disposed literal routes, `120` MCP aliases, `54` UI-action parity rows).
- `npm run test:action-receipt-coverage`: PASS (`147` routes, `74` surfaces).
- `npm run test:native-deploy-mcp`: `6/6` passed.
- `npm run test:routes`: `846/846` PASS.
- `npm run precommit:check`: `[precommit] OK`.

## REVIEW
- Point-by-point check against revised plan: non-churn verified empirically across 321 consumer mod files (`569/569` findings, `4/4` warnings unchanged) plus deterministic multi-warning unchanged-bytes and `+1 new` regression assertions in both `/agent/validation-delta-selftest` and `scripts/route-integration.mjs`.
- Pre-existing `vscode-extension/` dirty files untouched; `src/server/projectValidation.ts` clean (`git diff` empty).

## CLOSE
- Commit title: `test(validation): verify warning identities stay unchanged across consecutive runs (#161)`
- Follow-up note: `runProjectValidationSelftest()` in `src/server/projectValidation.ts` has pre-existing check `65/70` staleness from commit `84fb266` (`#122`) and is not wired into `test:oracles` (outside Unit 104 scope).

## AAR
- **Triggers:**
  1. Initial plan assumed `runProjectValidationSelftest()` ran inside `test:oracles`; reconciliation against `server.ts` showed `/agent/extension-project-selftest` calls `runExtensionProjectSelftest` instead, and `runProjectValidationSelftest()` fails `69/70` on pre-existing `#122` (`84fb266`) severity expectation. Handed back cleanly to revise the plan onto `runValidationDeltaSelftest()` + `scripts/route-integration.mjs`.
  2. An intermediate test fixture in `scripts/route-integration.mjs` containing `md/*.xml` failed `recordBaseline: true` because omitting `X4_XSD_PATH` triggers `schema.md_unavailable` incomplete coverage; replaced with complete-coverage multi-file `t/*.xml` warnings (`846/846 PASS`).
- **Sustain:** Always verify selftest wiring (`server.ts` / `oracle-sweep`) before editing a test function, and hand back promptly when a plan assumption fails instead of masking pre-existing failures.
- **Improve work/approach:** Check both `oracle-sweep` routes and `route-integration` coverage requirements (`coverage.complete === true`) before drafting fixture edits.
- **Improve tools:** None identified beyond noting `runProjectValidationSelftest` is currently disconnected from CI/oracles.
- **Highest-risk evidenced weakness:** Unwired selftest `runProjectValidationSelftest()` silently drifted out of sync with `#122` (`84fb266`) because CI and `test:oracles` do not execute it.
- **Lessons:** Confirm test execution path in CI/`test:oracles` before placing new assertions.
