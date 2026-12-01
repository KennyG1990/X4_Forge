# Unit 111 — Read-Only Worktree/Directory Validation, Isolated Parallel Project Gates, & SHA-Bound Receipt (`#167`)

Task: Enable read-only directory/git-worktree validation parity in `src/server/projectValidation.ts` and `scripts/x4validate.ts` (plus `scripts/x4validate-gates.ts` and `scripts/x4validate-report.ts`) with isolated parallel `forge.checks.json` gate execution and a SHA-bound `ValidationVerdictReceipt` (`#167`), prove it via a real git-worktree CI selftest (`scripts/readonly-worktree-validate.selftest.ts`), and close `#167`.
Lane: FULL | Status: VERIFIED

## PLAN
- **Bounded unit:**
  1. **`src/server/projectValidation.ts` (`0` new raw `fs` write calls):**
     - Add `.worktrees`, `.venv`, and `.pytest_cache` to `LOAD_SKIP_DIRS`.
     - Resolve `canonicalModId` from unique root `content.xml` (`readContentManifestIdentity`) before falling back to `path.basename(root)` in `loadProjectFromDisk` and before falling back to `project.id` for `extension.id` and `lintPathCase` inside `runProjectValidation`, guaranteeing byte-for-byte identical `declaredProjectId`, `findingId`, and path-case verdicts between a main workspace checkout and an arbitrary-named git worktree.
  2. **`scripts/x4validate-gates.ts`:**
     - Implement `computeCliArtifactManifest`, `runIsolatedCliProjectGates`, `assertReceiptOutOutsideSource`, and `writeCliReceiptFile`.
     - Stage `forge.checks.json`, declared `script`/`dependencies`, and immutable artifact files into an isolated `os.tmpdir()` stage outside the source tree; run checks in parallel (bounded by `1..8`, defaulting to `forge.checks.json` `maxParallelChecks ?? 4`) with clean env + per-check scratch; verify post-run SHA-256 integrity of both staged artifact and source setup files (failing closed on `PROJECT_CHECK_ARTIFACT_MUTATED` or `PROJECT_CHECK_SOURCE_CHANGED`); always remove the temporary stage in `finally`; return deterministic suite/check hashes and `ProjectCheckVerification`.
  3. **`scripts/x4validate.ts` & `scripts/x4validate-report.ts`:**
     - Add `--read-only`, `--run-gates`, `--gates-parallel <n>`, `--python <exe>`, and `--receipt-out <file>` flags with strict fail-closed validation (exit `2` on conflicting/unsafe options such as `--read-only --fix`, `--run-gates --file`, `--receipt-out` inside the validated source directory, or out-of-range `--gates-parallel`).
     - Wire `COMMITTED_VANILLA_PROPERTY_PRECEDENT` into CLI validation, skip all cache writes when `--read-only` is set, apply `applyProjectCheckCoverage` when `--run-gates` passes, emit a SHA-bound `ValidationVerdictReceipt` (`sourceHash`, `artifactHash`, `bindingHash`, `receiptHash`) in JSON/SARIF/`--receipt-out` outputs, and preserve the capability anchor text (`game-object reference checks`).
  4. **`scripts/readonly-worktree-validate.selftest.ts`, `AGENT-USING-THE-FORGE.md`, `package.json`, & `.github/workflows/quality.yml`:**
     - Prove in a real `git init` + external `git worktree add` fixture that worktree validation + parallel Python gates passes, leaves worktree/main repo/mock active workspace byte-for-byte untouched and git-clean, matches main-checkout findings and `sourceHash` identically on planted errors, and rejects failing gates, artifact tampering, and unsafe `--receipt-out` paths cleanly.
- **Authoritative references:**
  - Owning issue: `https://github.com/KennyG1990/X4_Forge/issues/167` (and `#61`, `#150`).
  - Shared helpers reused: `createValidationVerdictReceipt` (`src/lib/validationDelta.ts`), `applyProjectCheckCoverage` + `readContentManifestIdentity` (`src/lib/validationEvidence.ts`), `inspectProjectCheckProposal` + `isProjectCheckRelativeFile` (`src/server/projectCheckProposal.ts`), `canonicalJson` + `redactReceiptText` (`shared/actionReceipt.ts`), `isSameOrDescendant` + `pathsOverlap` (`src/lib/pathRoles.ts`), `COMMITTED_VANILLA_PROPERTY_PRECEDENT` (`src/lib/vanillaPropertyPrecedent.ts`).
  - `no capability-map delta`; `0` new raw `fs` write calls in `src/**`; `config/durable-writers.json` and `config/action-receipt-coverage.json` untouched.
- **Out of scope:** Adding new HTTP endpoints or MCP tools, executing arbitrary shell commands outside `forge.checks.json` Python checks, or modifying pre-existing dirty `vscode-extension/` release metadata.
- **Risks & rollback:** Risk of worktree ID change affecting `loadProjectFromDisk` callers or stray scratch files in `os.tmpdir()`. Mitigated by `finally` cleanup, full `test:routes` + `test:oracles`, and rollback target `8b0d069c956acf4a44769b6acef36e789b4c5e89`.

## BASELINE
- **Revision:** `8b0d069c956acf4a44769b6acef36e789b4c5e89` (`main == origin/main`), preserving pre-existing dirty `vscode-extension/` release metadata untouched.

## RECONCILE
- **Resources searched:** `scripts/x4validate.ts`, `scripts/x4validate-report.ts`, `src/server/projectValidation.ts`, `src/server/projectCheckProposal.ts`, `src/server/projectCheckSuite.ts`, `src/server/projectCheckSetup.ts`, `src/server/projectCheckStaging.ts`, `src/lib/validationDelta.ts`, `src/lib/validationEvidence.ts`, `src/lib/pathRoles.ts`, `shared/actionReceipt.ts`, `AGENT-USING-THE-FORGE.md`, `.github/workflows/quality.yml`.
- **Reproduced gaps:** (1) `loadProjectFromDisk` used `path.basename(root)` when `id` was omitted, causing git worktree folders whose basenames differ from `content.xml` `@id` to produce different `declaredProjectId`, `findingId`, and path-case findings than the main checkout; (2) `scripts/x4validate.ts` omitted `COMMITTED_VANILLA_PROPERTY_PRECEDENT`; (3) `x4validate` lacked `--read-only`, isolated parallel `--run-gates`, and `--receipt-out`.
- **Capability-map delta:** `no capability-map delta`.

## IMPLEMENT
- `src/server/projectValidation.ts` (`0` new raw `fs` write calls): Added `.worktrees`, `.venv`, and `.pytest_cache` to `LOAD_SKIP_DIRS`, resolved `canonicalModId` from unique root `content.xml` (`readContentManifestIdentity`) in `loadProjectFromDisk` before falling back to `path.basename(root)`, and used `canonicalModId` inside `runProjectValidation` for Lua `extension.id` and `lintPathCase` parity regardless of worktree folder basename.
- `scripts/x4validate-gates.ts`: Implemented `computeCliArtifactManifest`, `runIsolatedCliProjectGates`, `assertReceiptOutOutsideSource`, and `writeCliReceiptFile` to materialize artifact + gate inputs into isolated `os.tmpdir()` staging, execute declared Python gates with bounded concurrency (`1..8`), verify post-run artifact and source setup integrity (`PROJECT_CHECK_ARTIFACT_MUTATED`, `PROJECT_CHECK_SOURCE_CHANGED`), clean up staging unconditionally in `finally`, and write deterministic SHA-bound receipt files outside the source tree.
- `scripts/x4validate-report.ts` & `scripts/x4validate.ts`: Added `--read-only`, `--run-gates`, `--gates-parallel`, `--python`, and `--receipt-out`, wired `COMMITTED_VANILLA_PROPERTY_PRECEDENT`, skipped corpus/overlay cache writes in `--read-only` mode, applied `applyProjectCheckCoverage` on passing gate runs, and emitted `ValidationVerdictReceipt` (`sourceHash`, `artifactHash`, `bindingHash`, `receiptHash`) in JSON, SARIF, human, and `--receipt-out` outputs while preserving the capability contract anchor (`game-object reference checks`).
- `scripts/readonly-worktree-validate.selftest.ts`, `AGENT-USING-THE-FORGE.md`, `package.json`, & `.github/workflows/quality.yml`: Added isolated 5-check external git-worktree selftest (`npm run test:readonly-worktree-validate`), CLI usage documentation, and CI enforcement.

## VALIDATE
- `npm run test:readonly-worktree-validate`: exit `0` (`5/5 PASS`: `readonly_worktree_gates_and_parallel`, `main_checkout_and_worktree_finding_parity`, `failing_project_gate_fails_closed_cleanly`, `artifact_mutation_by_gate_rejected`, `unsafe_flag_and_path_combinations_exit_2`).
- `npm run test:validate-named-files`: exit `0` (`ok`).
- `npm run test:localisation-deps`: exit `0` (`5/5 PASS`).
- `npm run typecheck`: exit `0`.
- `npm run lint -- --max-warnings 600`: exit `0` (`0` errors, `573` pre-existing warnings).
- `npm run test:writers`: exit `0` (`31/31` audit selftest, `PASS`, `8/8` `durableWrite`).
- `npm run test:action-receipt-coverage`: exit `0` (`147` routes, `74` surfaces).
- `npm run test:capabilities`: exit `0` (`119` capabilities, `412` routes).
- `npm run test:product-copy`: exit `0` (`0` banned mentions).
- `npm run test:routes`: exit `0` (`846/846 PASS`).
- `npm run precommit:check`: exit `0` (`[precommit] OK`).
- `npm run test:oracles`: exit `0` (`136/136 green`).
- `npm --prefix vscode-extension run stage-app` + `probe-app`: exit `0` (`33/33 PASS`).
- Standalone `dist/x4validate.cjs` read-only + `--receipt-out` smoke run on local extension checkout: git working tree remained clean and unchanged (`gitUnchanged: true`, `receiptWrittenOutside: true`, temporary receipt cleaned up afterward).

## REVIEW
- Point-by-point vs `KennyG1990/X4_Forge#167`:
  1. Read-only validation of an arbitrary directory / external git worktree without switching or mutating active workspace or source tree -> `done (evidenced)`
  2. Exact finding & `sourceHash` parity between an external git worktree (`wt-packet-check`) and a checkout folder named after `content.xml` `@id` -> `done (evidenced)`
  3. Isolated parallel execution of registered project gates (`forge.checks.json`) inside temporary staging with guaranteed cleanup and negative checks -> `done (evidenced)`
  4. SHA-256 bound verdict receipt (`sourceHash`, `artifactHash`, `bindingHash`, `receiptHash`) emitted to `--format json`, `--json`, SARIF, and outside `--receipt-out` -> `done (evidenced)`

## CLOSE
- **Status:** `VERIFIED`
- **Remaining risks / deferred work:** None (monitor CI `Quality` on `main`, reload dev IDE backend, then close `#167`).
- **Suggested commit title:** `feat(validate): read-only worktree validation, isolated parallel project gates, and SHA-bound receipt (#167)`

## AAR
- **Triggers:** First run of `assertReceiptOutOutsideSource` rejected valid sibling `--receipt-out` paths under a shared uncreated parent directory (`pathsOverlap` checked both directions against an ancestor dir), and Windows git `core.autocrlf` LF-to-CRLF checkout caused worktree vs main repo bytes to differ in the test fixture until `core.autocrlf=false` was set on the test repo.
- **Sustain:** Keeping raw `fs` temp/receipt writes isolated in `scripts/x4validate-gates.ts` while making `src/server/projectValidation.ts` purely read-only kept `config/durable-writers.json` and `config/action-receipt-coverage.json` completely stable.
- **Improve work/approach:** Distinguish directional containment (`isSameOrDescendant` on resolved `probeDir + suffix`) from symmetric `pathsOverlap` whenever validating output paths that may share an ancestor with the input root.
- **Improve tools:** Explicitly normalize `core.autocrlf=false` in git-worktree parity fixtures on Windows so checkout normalization does not mask byte-for-byte hash parity checks.
- **Highest-risk evidenced weakness:** `No evidenced risk delta`.
- **Lessons banked:** Repository plan record stored in `docs/plans/2026-12-01-readonly-worktree-validate-and-gates.md`.
