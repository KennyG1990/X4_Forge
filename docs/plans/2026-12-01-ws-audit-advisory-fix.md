# Unit 108 — Resolve `ws` High-Severity Advisory (`GHSA-37g9-w4hg-h9qr`) Lockfile Fix

Task: Update `package-lock.json` via `npm audit fix` so transitive `ws` upgrades out of vulnerable `8.0.0 - 8.22.2` (`GHSA-37g9-w4hg-h9qr`) and unblocks GitHub Actions `Quality` Step 7 (`npm audit --audit-level=high`) on `main`.
Lane: FULL | Status: VERIFIED

## PLAN
- **Bounded unit:** Run `npm audit fix` at repository root to update `package-lock.json` only (resolving `ws >=8.0.0 <8.23.0`), without changing `package.json` or touching `vscode-extension/`.
- **Authoritative references:**
  - Failed CI run `46739913162` Step 7 (`Reject high-severity dependency vulnerabilities`: `npm audit --audit-level=high`).
  - Advisory `GHSA-37g9-w4hg-h9qr` (`ws: Memory exhaustion DoS via unbounded automatic pong responses`).
  - `no capability-map delta`; `0` new raw `fs.*` writers; `0` schema/route changes.
- **Standing-hazard check (dependency/supply-chain surface):** Root dependency audit gate (`npm audit --audit-level=high`) enforces fail-closed high/critical vulnerability blocking in CI; extension audit (`npm audit --audit-level=high`) checked cleanly with `0` high/critical findings.
- **Out of scope:** Upgrading unrelated packages, running `--force`, touching `package.json`, or modifying pre-existing dirty `vscode-extension/` release metadata.
- **Risks & rollback:** Risk of unexpected lockfile churn; verify `git diff -- package.json` is empty and inspect `git diff -- package-lock.json`. Rollback target: `38b2d47cce4ebd98f629e04f35095909b97b81eb`.

## BASELINE
- **Revision:** `38b2d47cce4ebd98f629e04f35095909b97b81eb` (`main == origin/main`), preserving pre-existing dirty `vscode-extension/` files untouched.
- **Baseline failure:** `npm audit --audit-level=high` exited `1` locally and in CI `Quality` `46739913162` on `ws` (`GHSA-37g9-w4hg-h9qr`).

## RECONCILE
- **Resources searched:** `package.json`, `package-lock.json`, `vscode-extension/package-lock.json`, CI `Quality` job `142973908441`.
- **Capability-map delta:** `no capability-map delta`.

## IMPLEMENT
- `package-lock.json`: Ran `npm audit fix` (`changed 1 package`, upgrading transitive `ws` to `8.23.1` to remediate `GHSA-37g9-w4hg-h9qr`); verified `package.json` diff is empty (`0` bytes) and `vscode-extension/` lockfile unchanged.

## VALIDATE
- Root `npm audit --audit-level=high`: exit `0` (`found 0 vulnerabilities`).
- `vscode-extension` `npm audit --audit-level=high`: exit `0` (`6 moderate severity vulnerabilities`, `0` high/critical).
- `npm run typecheck`: exit `0`.
- `npm run test:routes`: exit `0` (`846/846 PASS`).
- `npm run precommit:check`: exit `0` (`[precommit] OK`).

## REVIEW
- Requirement check: remediate `GHSA-37g9-w4hg-h9qr` (`ws`) cleanly without `package.json` or unrelated package churn -> `done (evidenced)`.

## CLOSE
- **Status:** `VERIFIED`
- **Remaining risks / deferred work:** Push `main` and monitor GitHub Actions `Quality` through completion.
- **Suggested commit title:** `chore(deps): resolve ws high-severity advisory GHSA-37g9-w4hg-h9qr`

## AAR
- **Triggers:** Upstream npm advisory `GHSA-37g9-w4hg-h9qr` published after Unit 107 local validation, causing CI `Quality` run `46739913162` to fail at Step 7.
- **Sustain:** Keeping dependency lockfile fixes isolated to dedicated atomic commits with `package.json` untouched keeps `dist` diffs auditable.
- **Improve work/approach:** None beyond fast isolation and verification.
- **Improve tools:** Consider running `npm audit --audit-level=high` right before pushing long-running feature commits to catch newly published advisories immediately.
- **Highest-risk evidenced weakness:** External advisory timing between local precommit and CI run can block unrelated commits on `main`; mitigated cleanly by isolated `npm audit fix` commits (`0` risk delta).
- **Lessons banked:** Repository plan record added in `docs/plans/2026-12-01-ws-audit-advisory-fix.md`.
