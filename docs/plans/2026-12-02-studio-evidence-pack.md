# Unit 121: Studio Troubleshooting Evidence Pack, Auto-Context Gathering, Symlink Guard & CI Gate (#88)

Task: Studio Troubleshooting Evidence Pack, Auto-Context Gathering, Symlink Guard & CI Gate (#88)
Lane: FULL | Status: VERIFIED

## PLAN
- **Bounded unit:** Add symlink refusal and CLI boundary selftests to `scripts/x4evidence-pack.ts`, wire read-only auto-context gathering + preview-before-download ZIP export inside `src/components/BugReportModal.tsx` (receiving mod metadata from `src/App.tsx`), promote `config/durable-writers.json`, `config/action-receipt-coverage.json`, and `src/lib/actionReceiptPolicyBundle.ts` / `src/lib/actionReceiptPolicyBundle.selftest.ts` for the single browser download in `BugReportModal.tsx`, register the UI anchor in `src/lib/forgeCapabilities.ts`, wire `npm run test:evidence-pack` into `.github/workflows/quality.yml`, and verify end-to-end with `tests/e2e/evidence-pack-ui.spec.ts`.
- **Assumptions & unresolved facts:** `shared/evidencePack.ts`, `POST /api/reference/evidence-pack`, `GET /api/agent/history`, `GET /api/agent/diagnostics`, and `GET /api/agent/runtime/game-log` already exist on `main`. Existing `BugReportModal` test IDs (`bug-report-modal`, `bug-title`, `bug-description`, `bug-open-github`, `bug-copy`) remain intact for `tests/e2e/modals-and-sidebar-shell.spec.ts`.
- **Authoritative references:** `shared/evidencePack.ts`, `scripts/x4evidence-pack.ts`, `src/components/BugReportModal.tsx`, `src/App.tsx`, `src/server/referenceRoutes.ts`, `config/durable-writers.json`, `config/action-receipt-coverage.json`, `src/lib/actionReceiptPolicyBundle.ts`, `src/lib/forgeCapabilities.ts`, and GitHub issue `#88`.
- **In scope:**
  - `scripts/x4evidence-pack.ts`: `readRegularFileUtf8`, `assertNonSymlinkOutput`, symlink-refusal enforcement on CLI reads/writes, and 3 additional CLI boundary checks in `--selftest` (`13/13` total).
  - `src/App.tsx` & `src/components/BugReportModal.tsx`: `modMetadata` prop + `Troubleshooting Evidence Pack (.zip)` section (`evidence-pack-section`) gathering deploy summary, diagnostics, and runtime log tail read-only, previewing via `POST /api/reference/evidence-pack` (`preview: true`), invalidating stale preview on input edit, and downloading sanitized `.zip` locally via one `.download =` call (`preview: false`).
  - `config/durable-writers.json`, `config/action-receipt-coverage.json`, `src/lib/actionReceiptPolicyBundle.ts`, `src/lib/actionReceiptPolicyBundle.selftest.ts`: register `BugReportModal.tsx` (`anchorDownload: 1`), update `sourceFingerprint`, promote action-receipt coverage manifest (`75` surfaces), and update SHA-256 + surface-count pins.
  - `src/lib/forgeCapabilities.ts`, `.github/workflows/quality.yml`, `tests/e2e/evidence-pack-ui.spec.ts`: register `BugReportModal.tsx::evidence-pack-section`, add `npm run test:evidence-pack` step to CI, and add Playwright E2E spec verifying preview, sanitized ZIP download (`PK\x03\x04`, zero secret/user-path leakage), and stale-preview invalidation.
- **Out of scope:** MCP tool projections (`#88`/`#91`), automatic remote uploads, profile/registry inspection, mutating source/game files, or touching pre-existing release metadata files.
- **Affected surfaces & risks/auth bounds:** Local CLI file reader/writer, Studio modal browser output (`anchorDownload` surface governed by `durable-writers.json` and `action-receipt-coverage.json`), read-only Studio fetches, UI parity census, hosted CI, and Playwright E2E suite.
- **Rollback/checkpoint:** `git checkout -- <changed files>` (leaving untouched files and protected release metadata intact) back to baseline `62c5d129d9bee7b9421815618f55aa3ca4c054f6`.

## BASELINE
- Revision: `62c5d129d9bee7b9421815618f55aa3ca4c054f6` (`origin/main`).
- Pre-existing unrelated dirty release metadata files preserved untouched throughout: `vscode-extension/CHANGELOG.md`, `vscode-extension/package.json`, `vscode-extension/release-notes.json`.

## RECONCILE
- Reused existing `shared/evidencePack.ts`, `POST /api/reference/evidence-pack`, `GET /api/agent/history`, `GET /api/agent/diagnostics`, `GET /api/agent/runtime/game-log`, and `src/components/BugReportModal.tsx`.
- Couplings checked: `scripts/durable-writer-audit.mjs` (`browserOutputs` `anchorDownload: 1` + `sourceFingerprint`), `config/action-receipt-coverage.json` (`--write-candidate` / `--promote-candidate`), `src/lib/actionReceiptPolicyBundle.ts` (`ACTION_RECEIPT_COVERAGE_REVIEWED_MANIFEST_SHA256`), `src/lib/actionReceiptPolicyBundle.selftest.ts` (both `positive.surfaceCount === 75` and `later.surfaceCount === 75` assertions), `src/lib/forgeCapabilities.ts` (`uiAnchors` token verification), and `.github/workflows/quality.yml`.
- Capability-map delta: updated `extension.support_commands.local` `uiAnchors` and `missingBehavior` in `FORGE_UI_ACTION_PARITY_CENSUS` (`src/lib/forgeCapabilities.ts`).

## IMPLEMENT
- `scripts/x4evidence-pack.ts`: added `readRegularFileUtf8` and `assertNonSymlinkOutput` refusing symbolic links and non-regular files cleanly, keeping missing optional inputs `undefined`, and expanded `--selftest` to `13/13` checks.
- `src/App.tsx` & `src/components/BugReportModal.tsx`: passed `modMetadata` into `BugReportModal` and added `evidence-pack-section` with read-only context gathering (`history`, `diagnostics`, `runtime/game-log`), optional anchor + local log file selector, reviewed `preview: true` file/unavailable list, stale-preview invalidation on edits, and single `.download =` `.zip` handoff.
- `config/durable-writers.json`, `config/action-receipt-coverage.json`, `src/lib/actionReceiptPolicyBundle.ts`, `src/lib/actionReceiptPolicyBundle.selftest.ts`: registered `src/components/BugReportModal.tsx` (`anchorDownload: 1`), updated `sourceFingerprint`, promoted the reviewed coverage manifest (`surfaceCount: 75`, SHA-256 `e66c4fb7953a16c04313c035956475ec73bd82ab5e80cbd232ddce67feaf713a`), and updated both surface-count pins (`75`) in `actionReceiptPolicyBundle.selftest.ts`.
- `src/lib/forgeCapabilities.ts`, `.github/workflows/quality.yml`, `tests/e2e/evidence-pack-ui.spec.ts`: registered `BugReportModal.tsx::evidence-pack-section`, added `npm run test:evidence-pack` to CI, and added Playwright E2E coverage.

## VALIDATE
All final checks ran on 2026-12-02 after the last code edit:
- `npm run test:evidence-pack` -> exit `0` (`evidence-pack selftest: 13/13`).
- `npm run test:writers` -> exit `0` (`[durable-writer audit selftest] 31/31`, `[durable-writer audit] PASS`, `5 browser-output source(s)`, `durableWrite selftest: 8/8`).
- `npm run test:action-receipt-coverage` -> exit `0` (`PASS`, `147` routes, `75` surfaces, `e66c4fb7953a16c04313c035956475ec73bd82ab5e80cbd232ddce67feaf713a`).
- `npm run test:action-receipt-coverage:selftest` -> exit `0` (candidate `79/79`, promotion `23/23`).
- `npm run test:capabilities` -> exit `0` (`119` capabilities, `412` disposed literal routes, `1` dynamic registrar, `120` MCP aliases, `54` parity rows).
- `npm run test:product-copy` -> exit `0` (`0` banned mentions across 7 roots).
- `npm run typecheck` -> exit `0`.
- `npm run lint -- --max-warnings 600` -> exit `0` (`0 errors, 573 warnings`).
- `node scripts/run-e2e.mjs tests/e2e/evidence-pack-ui.spec.ts tests/e2e/modals-and-sidebar-shell.spec.ts` -> exit `0` (`3 passed (42.9s)`, `VERDICT: PASS`).
- `npm run precommit:check` -> exit `0` (`[precommit] OK`).
- `npm run test:oracles` -> exit `0` (`[oracle-sweep] 136/136 green`).
- `npm run build` + `npm --prefix vscode-extension run build` + `stage-app` + `probe-app` -> exit `0` (`[staged-app-probe] 33/33 PASS`).

## REVIEW
- Requirement 1 (CLI symlink refusal & CI gate): **done (evidenced)** via `scripts/x4evidence-pack.ts` (`13/13` selftest pass) and `.github/workflows/quality.yml`.
- Requirement 2 (Studio Evidence Pack UI reusing `BugReportModal`): **done (evidenced)** via `BugReportModal.tsx`, `App.tsx`, `evidence-pack-ui.spec.ts`, and `modals-and-sidebar-shell.spec.ts` (`3 passed`, ZIP bytes verified `PK\x03\x04` and secret/user-path free, download disabled before preview and after edit).
- Requirement 3 (Writer & action-receipt coverage governance + parity): **done (evidenced)** via `test:writers`, `test:action-receipt-coverage`, `test:action-receipt-coverage:selftest`, `test:capabilities`, `precommit:check`, `test:oracles` (`136/136`), and `probe-app` (`33/33`).
- Deferred / tracked outside this unit: MCP tool projections (`extension.support_commands.local` stays `partial`), automatic profile/registry inspection, and installed-IDE command palette witness.

## CLOSE
- **Status:** `VERIFIED`
- **Remaining risks / deferred work:** MCP tool projections and installed-IDE command execution remain tracked on `#88`.
- **Suggested commit title:** `feat(evidence): add Studio troubleshooting pack export, symlink guard, and CI check (#88)`

## AAR
- **Triggers:** First run of `npm run test:action-receipt-coverage:selftest` failed `later_load_is_not_poisoned` (`78/79`) because `src/lib/actionReceiptPolicyBundle.selftest.ts` pinned `surfaceCount === 74` on both line 95 (`positive`) and line 185 (`later`), and our initial search missed line 185 until `test:action-receipt-coverage:selftest` ran.
- **Sustain:** Promoting `config/durable-writers.json` -> `--write-candidate` -> `--promote-candidate` -> updating both SHA-256 and `actionReceiptPolicyBundle.selftest.ts` pins kept every governance audit (`test:writers`, `test:action-receipt-coverage`, `test:action-receipt-coverage:selftest`, `precommit:check`, `test:oracles`) green.
- **Improve work/approach:** Always grep `74` (whole number) in `actionReceiptPolicyBundle.selftest.ts` when promoting new durable writers/browser outputs so both `positive` and `later` surfaceCount assertions are updated together.
- **Improve tools:** `actionReceiptPolicyBundle.selftest.ts` checks the surface count in two separate blocks; running `npm run test:action-receipt-coverage:selftest` immediately after updating `actionReceiptPolicyBundle.ts` catches every mismatch within seconds.
- **Highest-risk evidenced weakness:** Second surface count assertion (`later.surfaceCount`) caused a 1-check `policyBundle` failure until updated (`74 -> 75`) and re-verified across all 79 candidate checks and 136 oracles.
- **Lessons banked:** Project lesson recorded above; no workflow rule gaps identified.
