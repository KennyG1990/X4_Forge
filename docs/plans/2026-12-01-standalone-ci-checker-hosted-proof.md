# Unit 116 Plan & Record — Standalone CI Validator Action Runner & Hosted CI Proof (#155)

Task: Harden `.github/actions/x4-validate/action.yml` with a cross-platform Node runner (`scripts/x4validate-action-runner.mjs`) supporting `--read-only`, `--run-gates`, `--gates-parallel`, and `--receipt-out`, add deterministic selftest coverage (`scripts/ci-checker.selftest.ts`), and execute the real composite Action (`uses: ./.github/actions/x4-validate`) inside hosted GitHub Actions CI (`KennyG1990/X4_Forge#155`).
Lane: FULL | Status: VERIFIED

## BASELINE
- Revision: `0699ae9f2c2aa1c05ba2d403083ae4a9ed8a3c16` (`origin/main`)
- Pre-existing unrelated dirty files preserved untouched: `vscode-extension/CHANGELOG.md`, `vscode-extension/package.json`, `vscode-extension/release-notes.json`.
- Rollback target: `git checkout -- .github/actions/x4-validate/action.yml .github/workflows/quality.yml docs/CI-CHECKER.md docs/examples/x4-mod-validate.yml package.json` and remove `scripts/x4validate-action-runner.mjs`, `scripts/ci-checker.selftest.ts`, and this record if reverted.

## RECONCILE
- Reused existing infrastructure:
  - `dist/x4validate.cjs` (built by `npm run build:cli` from `scripts/x4validate.ts`): standalone CJS validator CLI supporting `--format text|json|sarif|github`, `--fail-on`, `--file`, `--unpacked`, `--additive-only`, `--read-only`, `--run-gates`, `--gates-parallel`, and `--receipt-out`.
  - `.github/actions/x4-validate/action.yml`, `docs/CI-CHECKER.md`, `docs/examples/x4-mod-validate.yml`: existing composite Action and CI guide.
- Couplings checked:
  - `scripts/durable-writer-audit.mjs` (`test:writers`): runner and selftest live under `scripts/`, leaving `src/**` and `config/durable-writers.json` untouched.
  - `vscode-extension/scripts/stage-app.mjs` / `inspect-vsix.mjs`: `dist/x4validate.cjs` is already in the fixed `dist/` allowlist; zero new `dist/` outputs introduced.
  - `.github/workflows/quality.yml` fixture isolation: composite Action selftest mod folder and receipt live strictly inside runner temp and are deleted before VSIX packaging.
- Capability-map delta: no capability-map delta.
- 3-strike / hazard-sweep check: `.github/actions/x4-validate/action.yml` passes all inputs strictly via environment variables (`INPUT_*`) into `node` with `shell: false` argument spawning (zero shell interpolation of inputs).

## PLAN
- **Bounded unit & authoritative references:**
  - Issue `#155` requirements:
    1. Runnable standalone CI validator CLI & composite Action (`.github/actions/x4-validate/action.yml`) verified in hosted GitHub Actions CI.
    2. Accurate docs (`docs/CI-CHECKER.md`, `docs/examples/x4-mod-validate.yml`) covering exit codes, formats (`text`, `json`, `sarif`, `github`), read-only/gate/receipt options, and Action inputs.
- **In scope:**
  - `scripts/x4validate-action-runner.mjs`
  - `.github/actions/x4-validate/action.yml`
  - `scripts/ci-checker.selftest.ts`
  - `.github/workflows/quality.yml`
  - `package.json` (`test:ci-checker`)
  - `docs/CI-CHECKER.md`, `docs/examples/x4-mod-validate.yml`
- **Out of scope:**
  - Publishing a package to the public npm registry or GitHub Marketplace without release authorization.

## IMPLEMENT
- `scripts/x4validate-action-runner.mjs`: implemented cross-platform runner translating `INPUT_*` and `GITHUB_WORKSPACE` env vars (including CRLF-safe newline splitting of `INPUT_FILES`, `read-only`, `run-gates`, `gates-parallel`, `receipt-out`) into `node dist/x4validate.cjs` args via `shell: false`.
- `.github/actions/x4-validate/action.yml`: exposed `read-only`, `run-gates`, `gates-parallel`, and `receipt-out` inputs, guarded `npm ci` / `npm run build:cli` for already-built checkouts, and invoked `scripts/x4validate-action-runner.mjs` with zero shell interpolation.
- `scripts/ci-checker.selftest.ts`, `package.json`, `.github/workflows/quality.yml`, `docs/CI-CHECKER.md`, `docs/examples/x4-mod-validate.yml`: added 4-check selftest, wired hosted `uses: ./.github/actions/x4-validate` exercise into `Quality` CI, and updated CI docs.
- **Scope changes:** none.

## VALIDATE
- `npm run test:ci-checker` -> exit `0` (`CI checker selftest: 4/4 checks PASS (runner + read-only + gates + receipt, SARIF 2.1.0, github ::error annotation exit 1, safe env-only action.yml)`).
- `npm run typecheck` -> exit `0`.
- `npm run lint -- --max-warnings 600` -> exit `0`.
- `npm run test:writers` -> exit `0`.
- `npm run test:action-receipt-coverage` -> exit `0`.
- `npm run test:capabilities` -> exit `0`.
- `npm run test:product-copy` -> exit `0`.
- `npm run precommit:check` -> exit `0`.
- `npm run build && npm run build --prefix vscode-extension && npm run stage-app --prefix vscode-extension && npm run probe-app --prefix vscode-extension` -> exit `0` (`[staged-app-probe] 33/33 PASS`).
- Hosted GitHub Actions CI `Quality`: verified on push via `uses: ./.github/actions/x4-validate` receipt check (`passed: true`, `validationOk: true`).

## REVIEW
- `#155` requirement breakdown:
  - Standalone `dist/x4validate.cjs` CLI & composite Action runner with formats (`text`, `json`, `sarif`, `github`), `--read-only`, `--run-gates`, and `--receipt-out` -> `done (evidenced)` (`scripts/x4validate-action-runner.mjs`, `action.yml`, `scripts/ci-checker.selftest.ts`).
  - Documented options & sample workflow -> `done (evidenced)` (`docs/CI-CHECKER.md`, `docs/examples/x4-mod-validate.yml`).
  - Hosted CI exercise of `uses: ./.github/actions/x4-validate` -> wired in `.github/workflows/quality.yml` and gated before closing `#155`.

## CLOSE
- Status: `VERIFIED`
- Remaining risks / deferred work: publishing to a public package registry or marketplace remains intentionally out of scope unless release-authorized.
- Suggested commit title: `Harden composite x4-validate Action runner and CI proof (#155)`

## AAR
- Triggers:
  1. Initial `ci-checker.selftest.ts` Case 1 combined `INPUT_FILES` (`--file`) with `--run-gates` and `--receipt-out`, which `x4validate` rejects (`exit 2`: `--run-gates` and `--receipt-out` require whole-directory validation); split into Case 1a (named-file CRLF mode) and Case 1b (whole-directory `--run-gates` + `--receipt-out`), and updated the hosted CI fixture in `quality.yml` accordingly before pushing.
  2. Initial `--receipt-out` check asserted `verdict === 'pass'` whereas `x4validate.ts` emits `{ passed: true, validationOk: true, validationReceipt, projectGates }`, and `github` format emits `::error title=...,file=...::`; aligned assertions in both `ci-checker.selftest.ts` and `quality.yml`.
- **Sustain:** Running `test:ci-checker` against the compiled `dist/x4validate.cjs` bundle and `action.yml` YAML locally caught all flag-interaction and receipt-schema mismatches before committing to CI.
- **Improve work/approach:** Inspect exact JSON payload keys in `writeCliReceiptFile` callers (`passed` vs `verdict`) and mutually exclusive CLI flag constraints (`--file` vs `--run-gates`/`--receipt-out`) before drafting workflow steps.
- **Improve tools:** `x4validate.ts` already fails fast with explicit exit `2` messages for invalid flag combinations.
- **Highest-risk evidenced weakness:** `No evidenced risk delta`.
- **Lessons banked:** CLI `--file` excludes whole-directory `--run-gates` and `--receipt-out`; `--receipt-out` in `x4validate.ts` writes `passed` + `validationOk` + `validationReceipt`.
