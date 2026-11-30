# Run the X4 Forge validator in CI (#155)

The validation engine behind the Studio, the editor Problems panel and the deploy verdict also runs as a
command-line program, so a mod repository can gate itself without installing the Studio.

## Build the checker

From a checkout of this repository:

```
npm ci
npm run build:cli          # writes dist/x4validate.cjs (one file, plain Node, about 1.4 MB)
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

Exit codes: `0` passed, `1` failed the gate, `2` usage or load failure.

## What CI needs

- The mod folder (the repository itself).
- Optionally an unpacked X4 corpus for full reference and schema checks. Game files are not distributed here;
  provide your own cache or artifact. Tracked: #154 (read catalogs in place) will remove this step.

## Sample workflow

`docs/examples/x4-mod-validate.yml` checks out the validator, builds the CLI and runs it with GitHub annotations.
It has not yet been run in hosted CI by this repository; pin `FORGE_REF` to a reviewed tag or commit and treat the first
run as the verification.

## Composite Action (not published to a marketplace)

`.github/actions/x4-validate/action.yml` wraps the same CLI. Reference it by path and a pinned ref:

```yaml
- uses: actions/checkout@v4
- uses: KennyG1990/X4_Forge/.github/actions/x4-validate@<tag-or-sha>
  with:
    mod-path: .            # folder of the extension
    fail-on: error         # error | warning | info | hint
    # files: |             # optional: only these files (relative to mod-path)
    #   md/my_script.xml
    # unpacked: ${{ github.workspace }}/x4-unpacked
    # additive-only: 'true'
```

The action checks out nothing itself: it builds the checker from the repository it lives in (`npm ci`, `npm run build:cli`) and runs it. Inputs reach the shell only
as environment variables. Verified locally by running the same argument assembly against a planted fixture (annotations with file and line, exit 1); it has not yet run in
hosted CI, so treat the first run as the verification.

## Honest limits

- A green run without a corpus is a partial check. The summary line shows `coverage=incomplete` when parts did not run.
- The CLI checks files; it does not deploy or load anything into X4. The in-game proof loop is a Studio/agent feature.
