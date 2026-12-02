# Run the X4 Forge validator in CI (#155)

The validation engine behind the Studio, the editor Problems panel and the deploy verdict also runs as a
command-line program, so a mod repository can gate itself without installing the Studio.

## Build the checker

From a checkout of this repository:

```
npm ci
npm run build:cli          # writes dist/x4validate.cjs (one file, plain Node)
node dist/x4validate.cjs <mod folder> [options]
```

During development you can skip the build: `npm run validate:mod -- <mod folder> [options]`.

## Options

| Option | Meaning |
|---|---|
| `--format text\|json\|sarif\|github` | Output format. `github` prints workflow annotations; `sarif` suits code scanning. |
| `--fail-on error\|warning\|info\|hint` | Lowest severity that fails the run (default `error`). A failed validation always fails the run. |
| `--file <path>` (repeatable) | Check only the named files, in seconds. Paths are relative to the mod folder. Whole-mod checks (cross-file cues, MD/Lua coverage, project structure) are not judged on a subset; they are counted and never reported as a pass. |
| `--unpacked <dir>` or `X4_REFERENCE_ROOT` | Unpacked X4 game files. Without them, game-object reference checks and the MD schema do not run, and the report says so (`coverage=incomplete`). |
| `--additive-only` | Enforce that vanilla files are only extended by hooks. |
| `--read-only` | Guarantee the validated directory or git worktree is never written to during validation. |
| `--run-gates` | Run declared root `forge.checks.json` Python project gates in an isolated temporary directory. |
| `--gates-parallel <1-8>` | Override `forge.checks.json` `maxParallelChecks` when `--run-gates` is enabled. |
| `--receipt-out <file>` | Write the SHA-256 bound validation verdict receipt JSON to a path outside `<mod folder>`. |

Exit codes: `0` passed, `1` failed the gate, `2` usage or load failure.

## What CI needs

- The mod folder (the repository itself).
- Optionally an unpacked X4 corpus for full reference and schema checks. Game files are not distributed here;
  provide your own cache or artifact. Tracked: #154 (read catalogs in place) will expand catalog support further.

## Sample workflow

`docs/examples/x4-mod-validate.yml` checks out the validator, builds the CLI and runs it with GitHub annotations.
Pin `FORGE_REF` to a reviewed release tag or commit SHA.

## Composite Action (not published to a marketplace)

`.github/actions/x4-validate/action.yml` wraps the same CLI through `scripts/x4validate-action-runner.mjs` and is
exercised continuously in hosted GitHub Actions CI (`Quality`). Reference it by path and a pinned ref:

```yaml
- uses: actions/checkout@v4
- uses: KennyG1990/X4_Forge/.github/actions/x4-validate@<tag-or-sha>
  with:
    mod-path: .            # folder of the extension
    fail-on: error         # error | warning | info | hint
    read-only: 'true'      # default true in CI
    # files: |             # optional: only these files (relative to mod-path)
    #   md/my_script.xml
    # unpacked: ${{ github.workspace }}/x4-unpacked
    # additive-only: 'true'
    # run-gates: 'true'
    # gates-parallel: '2'
    # receipt-out: ${{ runner.temp }}/x4validate-receipt.json
```

The action checks out nothing itself: it builds the checker from the repository it lives in when needed and runs
`scripts/x4validate-action-runner.mjs` directly via `node`. Inputs reach the shell only as environment variables
(`INPUT_*`). Both `scripts/ci-checker.selftest.ts` and the hosted `Quality` workflow verify its execution end-to-end.

## Honest limits

- A green run without a corpus is a partial check. The summary line shows `coverage=incomplete` when parts did not run.
- The CLI checks files; it does not deploy or load anything into X4. The in-game proof loop is a Studio/agent feature.
