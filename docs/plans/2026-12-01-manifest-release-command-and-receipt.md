# Unit 112 — Manifest-Driven Release Command, Secret Scanner, & SHA-Bound Receipt (`#166`)

Task: Implement a manifest-driven release pipeline (`forge.release.json`, `src/lib/releaseManifest.ts`, `scripts/x4release.ts`, `npm run release:mod`) that strips declared dev/test hooks and inline blocks read-only without mutating source, stamps `content.xml`, validates the stripped candidate + isolated `forge.checks.json` project gates, builds and reopen-verifies the release ZIP archive, refuses any planted secret before emitting artifacts, halts on the first failing stage, and prints a SHA-256 bound `ReleaseVerdictReceipt` (`#166`).
Lane: FULL | Status: VERIFIED

## PLAN
- **Bounded unit:**
  1. **`src/lib/releaseManifest.ts` (`0` raw `fs` calls — 100% pure in-memory):**
     - Strict `forge.release.json` (`v1`) parser (`parseReleaseManifest`) with unknown-key rejection, `releaseVersion`, optional `contentVersion` / `releaseDate`, `notesFile`, `strip` glob patterns + `BUILT_IN_RELEASE_STRIP_PATTERNS`, `stripBlocks`, `runGates`, and target metadata (`zip`, `github`, `nexus`, `steam`).
     - Fail-closed line-aware block stripper (`stripReleaseDevBlocks`), content manifest stamper (`stampReleaseContentXml`), binary/text secret scanner (`scanReleaseSecrets`, never echoing raw secrets), and `createReleaseVerdictReceipt` (`forge.release-receipt.v1`).
  2. **`scripts/x4release.ts`:**
     - Ordered fail-fast CLI (`--dry-run`, `--manifest`, `--out-dir`, `--receipt-out`, `--unpacked`, `--game`, `--python`, `--gates-parallel`, `--skip-gates`, `--publish-github`, `--json`) halting at the first failing stage (`manifest -> strip-and-stamp -> validate -> project-gates -> package-and-verify -> secret-scan -> targets`) and writing artifacts strictly outside the validated source tree.
  3. **`scripts/release-command.selftest.ts`, `AGENT-USING-THE-FORGE.md`, `package.json`, & `.github/workflows/quality.yml`:**
     - Add `"release:mod"` + `"test:release-command"` (`5` checks: dry-run receipt + strip parity + untouched source, archive write + disk reopen verification, planted-secret refusal in shipped file and release notes without leaking secret text, fail-fast stage ordering, and exit-2 unsafe output path refusal) and enforce in CI `Quality`.
- **Authoritative references:**
  - Owning issue: `https://github.com/KennyG1990/X4_Forge/issues/166` (related `#61`, `#167`).
  - Shared helpers reused: `buildZip` + `verifyZipArchive` + `setContentVersion` + `buildPlayerReadme` (`src/lib/modDistribution.ts`), `toContentVersion` (`src/lib/modCompiler.ts`), `validateReleaseManifest` + `inspectWorkshopPreview` (`src/lib/platformRelease.ts`), `canonicalJson` (`shared/actionReceipt.ts`), `isSameOrDescendant` (`src/lib/pathRoles.ts`), `runProjectValidation` + `flattenProjectValidation` (`src/server/projectValidation.ts`), `inspectProjectCheckProposal` (`src/server/projectCheckProposal.ts`), `runIsolatedCliProjectGates` (`scripts/x4validate-gates.ts`).
  - `no capability-map delta`; `0` raw `fs` calls in `src/**`; `config/durable-writers.json`, `config/action-receipt-coverage.json`, and `dist/` allowlist untouched.
- **Out of scope:** Adding new HTTP endpoints or MCP tools, live Nexus/Steam credential uploads in tests, or modifying pre-existing dirty `vscode-extension/` release metadata.
- **Risks & rollback:** Risk of false-positive secret matches on X4 `$var`/`{param}` expressions or zip path collisions on case-insensitive filesystems. Mitigated by excluding `$var`/`{param}` + safe placeholder tokens, reusing `buildZip`/`verifyZipArchive` case checks, and rollback target `69f20ef1cc9def17deafef3f708d7a7f223b0f4a`.

## BASELINE
- **Revision:** `69f20ef1cc9def17deafef3f708d7a7f223b0f4a` (`main == origin/main`), preserving pre-existing dirty `vscode-extension/` release metadata untouched.

## RECONCILE
- **Resources searched:** `src/lib/modDistribution.ts`, `src/lib/platformRelease.ts`, `src/lib/modCompiler.ts`, `shared/actionReceipt.ts`, `scripts/x4validate-gates.ts`, `scripts/x4validate.ts`, `package.json`, `.github/workflows/quality.yml`.
- **Capability-map delta:** `no capability-map delta`.

## IMPLEMENT
- `src/lib/releaseManifest.ts` (`0` raw `fs` calls): Implemented strict `forge.release.json` parser (`parseReleaseManifest`), basename/path-aware glob stripper (`BUILT_IN_RELEASE_STRIP_PATTERNS`, `matchesReleaseStripPattern`), fail-closed block marker stripper (`stripReleaseDevBlocks`), `content.xml` release metadata stamper (`stampReleaseContentXml`), binary/text secret scanner (`scanReleaseSecrets`, emitting `[REDACTED]` findings without raw secret values), and `createReleaseVerdictReceipt` (`forge.release-receipt.v1`).
- `scripts/x4release.ts`: Implemented the ordered fail-fast release command (`manifest -> strip-and-stamp -> validate -> project-gates -> package-and-verify -> secret-scan -> targets`) supporting `--dry-run`, `--out-dir`, `--receipt-out`, `--publish-github`, and `--json`, writing artifacts strictly outside the mod folder and verifying ZIP checksums after packaging and disk write.
- `scripts/release-command.selftest.ts`, `AGENT-USING-THE-FORGE.md`, `package.json`, & `.github/workflows/quality.yml`: Exposed `"release:mod"` and `"test:release-command"`, added the 5-check selftest suite (`dry_run_produces_receipt_strips_hooks_and_preserves_source`, `archive_build_writes_reopen_verified_zip_outside_source`, `planted_secret_in_mod_and_notes_refused_without_leaking`, `stops_on_first_failure_stage_ordering`, `unsafe_output_paths_inside_source_exit_2`), documented usage, and enforced the suite in CI `Quality`.

## VALIDATE
- `npm run test:release-command`: exit `0` (`5/5 PASS`).
- `npm run release:mod -- --help`: exit `0`.
- `npm run test:readonly-worktree-validate`: exit `0` (`5/5 PASS`).
- `npm run typecheck`: exit `0`.
- `npm run lint -- --max-warnings 600`: exit `0` (`0` errors, `573` pre-existing warnings).
- `npm run test:writers`: exit `0` (`31/31` audit selftest, `PASS`, `8/8` `durableWrite`).
- `npm run test:action-receipt-coverage`: exit `0` (`147` routes, `74` surfaces).
- `npm run test:capabilities`: exit `0` (`119` capabilities, `412` routes).
- `npm run test:product-copy`: exit `0` (`0` banned mentions).
- `npm run test:routes`: exit `0`.
- `npm run precommit:check`: exit `0`.
- `npm run test:oracles`: exit `0` (`136/136 green`).
- `npm --prefix vscode-extension run stage-app` + `probe-app`: exit `0` (`33/33 PASS`).

## REVIEW
- Point-by-point vs `KennyG1990/X4_Forge#166`:
  1. Manifest-driven release command (`forge.release.json` with version, notes file, strip globs + inline blocks, and targets) -> `done (evidenced)`
  2. Fail-fast stage ordering stopping on the first failure (`strip-and-stamp`, `validate`, `project-gates`, `package-and-verify`, `secret-scan`, `targets`) -> `done (evidenced)`
  3. Refuse planted secrets in shipped payload or release notes before emitting artifacts and without leaking raw secrets -> `done (evidenced)`
  4. SHA-256 bound verdict receipt (`zip.sha256`, `releaseUrl`, `storeVersions`, `receiptHash`) on dry-run and live runs without mutating source -> `done (evidenced)`

## CLOSE
- **Status:** `VERIFIED`
- **Remaining risks / deferred work:** None (`--publish-github` network upload path requires user `gh` auth and was not exercised live during offline tests).
- **Suggested commit title:** `feat(release): manifest-driven release command with secret scan and SHA-bound receipt (#166)`

## AAR
- **Triggers:** Initial `globToRegex` anchored separatorless patterns (`*_test.lua`) at the root instead of matching nested basenames, and Check 3 of the selftest initially appended `local token = ...` after a `return` statement in Lua (failing Lua syntax validation prior to `secret-scan`).
- **Sustain:** Keeping `src/lib/releaseManifest.ts` free of `fs` calls preserved `config/durable-writers.json` and `config/action-receipt-coverage.json` cleanly, while reusing `buildZip`, `verifyZipArchive`, `setContentVersion`, and `runIsolatedCliProjectGates` avoided any duplication.
- **Improve work/approach:** Match `.gitignore` glob semantics explicitly (root-anchored only when `/` appears, basename-suffix match otherwise) from the outset.
- **Improve tools:** None needed.
- **Highest-risk evidenced weakness:** `No evidenced risk delta`.
- **Lessons banked:** Repository plan record stored in `docs/plans/2026-12-01-manifest-release-command-and-receipt.md`.
