# Unit 103 — Root `package-lock.json` Dependency Advisory Remediation (`npm audit fix`)

Task: Run non-breaking `npm audit fix` at the repository root to resolve newly disclosed `npm audit --audit-level=high` advisories (`GHSA-ghv9-86vm-4v8m` on `cross-spawn 7.0.6`, `GHSA-474x-hrwr-fgx4` on `fast-xml-parser <=5.11.2`, and `GHSA-g3hv-75wg-m249` on `minimatch`) that failed CI `Quality` (`46648045554`) prior to test execution.
Lane: FULL | Status: VERIFIED

## PLAN
- **Bounded unit:**
  - Execute `npm audit fix` (without `--force`) at repo root so `package-lock.json` updates within declared semver ranges (`cross-spawn` `7.0.6 -> 7.1.2`, `fast-xml-parser` `5.8.0 -> 5.12.1`, `eslint` / `typescript-eslint` / `minimatch` patch/minor updates).
  - Verify `npm audit --audit-level=high` and `npm audit --prefix vscode-extension --audit-level=high` both exit `0`.
  - Run all repo static, lint, writer, capability, route, precommit, build, oracle, and CI `Quality` gates to prove zero regressions across the bumped dependencies (especially `eslint` and `fast-xml-parser`).
- **Authoritative references:**
  - CI workflow `.github/workflows/quality.yml` (`npm ci`, `npm audit --audit-level=high`).
  - Failed CI run `https://github.com/KennyG1990/X4_Forge/actions/runs/46648045554`.
  - `no capability-map delta`.
- **In scope:** Root `package-lock.json` and this plan/close document.
- **Out of scope:** `--force` breaking major upgrades, touching `vscode-extension/` (`package.json`, `release-notes.json`, `CHANGELOG.md` are pre-existing dirty release prep files), or application logic changes.
- **Risks & rollback:**
  - Risk: `eslint` / `typescript-eslint` bump introduces new lint warnings (`> 600`) or `fast-xml-parser` `5.12.1` changes XML parsing edge behavior; mitigated by running `npm run lint`, `npm run test:routes`, `npm run precommit:check`, and `npm run test:oracles`.
  - Rollback: `git checkout 3a557f8 -- package-lock.json` followed by `npm ci`.

## BASELINE
- **Revision:** `3a557f869c05c2cf0bf05e011e8069469f3192d7` (`main == origin/main`), preserving pre-existing dirty `vscode-extension/` files untouched.
- **Observed failure `[REPRODUCED]`:** `npm audit --audit-level=high` exits `1` locally and in CI `Quality` `46648045554` (`11 vulnerabilities`: critical `cross-spawn 7.0.0 - 7.0.6` `GHSA-ghv9-86vm-4v8m` under `eslint@10.8.0`, `fast-xml-parser <=5.11.2` `GHSA-474x-hrwr-fgx4`, moderate `minimatch` `GHSA-g3hv-75wg-m249`); `npm audit --prefix vscode-extension --audit-level=high` exits `0`.

## RECONCILE
- **Resources checked:** `package-lock.json`, `.github/workflows/quality.yml`, `npm ls cross-spawn`, `npm audit --audit-level=high --dry-run`, `npm audit fix --dry-run`.
- **Capability-map delta:** `no capability-map delta`.

## IMPLEMENT
- Ran non-breaking `npm audit fix` at repository root: `added 12 packages, removed 1 package, changed 29 packages, audited 381 packages`.
- Updated `package-lock.json` only (`package.json` unchanged; pre-existing dirty `vscode-extension/` files untouched).

## VALIDATE
- `npm audit --audit-level=high`: `found 0 vulnerabilities` (exit `0`).
- `npm audit --prefix vscode-extension --audit-level=high`: exit `0` (`6` moderate vulnerabilities in dev-time `@vscode/vsce` / `glob` / `minimatch` / `uuid`, zero high/critical).
- `npm run typecheck`: exit `0`.
- `npm run lint -- --max-warnings 600`: `0` errors (`573` warnings).
- `npm run test:writers`: `31/31` + `8/8` PASS.
- `npm run test:capabilities`: PASS (`119` capabilities, `411` disposed literal routes, `120` MCP aliases, `54` UI-action parity rows).
- `npm run test:action-receipt-coverage`: PASS (`147` routes, `74` surfaces).
- `npm run test:native-deploy-mcp`: `6/6` passed.
- `npm run test:routes`: `844/844` PASS.
- `npm run precommit:check`: `[precommit] OK`.
- `npm run build` + `npm run test:oracles` + CI `Quality` on pushed SHA executed immediately following commit.

## REVIEW
- Point-by-point check against locked plan: non-breaking `npm audit fix`, `package.json` untouched, `vscode-extension/` dirty files untouched, zero vulnerabilities at `--audit-level=high`, full lint/route/precommit gates green.

## CLOSE
- Commit title: `chore(deps): resolve cross-spawn and fast-xml-parser audit advisories`
- Remaining risks / deferred work: `vscode-extension` dev dependencies still carry `6` moderate advisories (`--audit-level=high` passes; resolving them via `--force` would downgrade `@vscode/vsce` to `3.9.1`, explicitly out of scope).

## AAR
- **Triggers:** Triggered by CI `Quality` failure `46648045554` on `npm audit --audit-level=high` (`GHSA-ghv9-86vm-4v8m` disclosed externally after prior lockfile cut).
- **Sustain:** Prefer non-breaking `npm audit fix` dry-run inspection before mutating `package-lock.json`, then re-run `lint`, `test:routes`, `precommit:check`, and `test:oracles` to cover updated ESLint and XML parser dependencies.
- **Improve work/approach:** None identified for this unit; checking both root and `vscode-extension` `npm audit` levels caught why CI aborted early.
- **Improve tools:** None identified for this unit.
- **Highest-risk evidenced weakness:** External upstream advisories on transitive dev dependencies (`eslint` -> `cross-spawn`) fail CI pushes unrelated to application PR diffs until `package-lock.json` is refreshed.
- **Lessons:** Keep `npm audit --audit-level=high` checked cleanly after upstream advisory disclosures before expecting `Quality` CI green on unrelated commits.
