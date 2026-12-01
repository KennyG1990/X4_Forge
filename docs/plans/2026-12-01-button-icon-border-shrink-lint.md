# Unit 102 — Button Icon 4 px Border Shrink Lint (`#162`) & `#160` Reconciliation

Task: Add a deterministic X4 UI Lua lint rule (`x4-ui.button-icon-border-shrink`) in `src/lib/x4UiCallModel.ts`, `src/lib/x4UiLint.ts`, `src/lib/diagnosticExplain.ts`, and `src/lib/x4UiLint.selftest.ts` that flags literal button icon widths or heights `<= 4 px` (matching `2 * Helper.configButtonBorderSize` in X4 `9.00` `helper.lua`), treats non-literal dimensions or unresolved option tables as unverifiable gaps (`not-statically-verified`) rather than clean, and leaves all `B119` button-chain invariants intact. Also reconcile and close `#160` against the already-shipped `B81` `/api/fs/read` workspace-default contract and route tests.
Lane: FULL | Status: VERIFIED (engine/rule/projection/gates verified; packaged VSIX IDE check deferred on `#162` until next release build)

## PLAN
- **Bounded unit:**
  1. **Track button icon calls cleanly (`src/lib/x4UiCallModel.ts`):**
     - Export `X4UiButtonIconCallRecord` (`setIcon` | `setIcon2` on tracked button cells, plus legacy `Helper.createButtonIcon`) and expose `buttonIconCalls: readonly X4UiButtonIconCallRecord[]` on `X4UiCallModel` without altering `model.calls` or breaking `B119` button-chain selftests.
     - Read exact case-sensitive `width`, `height`, and `scaling` fields directly from `optionsArg.object.fields` and track unresolved/dynamic option tables accurately.
  2. **Implement `x4-ui.button-icon-border-shrink` (`src/lib/x4UiLint.ts`, `src/lib/diagnosticExplain.ts`):**
     - Enforce X4 `9.00` `helper.lua` shrink arithmetic (`width - 4`, `height - 4`):
       - Skip empty icon IDs (`""`) and unreachable branches.
       - For `button:setIcon` / `button:setIcon2`: when options are omitted/`nil` or rounded `height == 0`, skip shrink (auto-fit); when rounded `height ~= 0`, flag `helperRound(height) <= 4`, omitted/default `width` (`0 -> -4`), or `helperRound(width) <= 4` as blocking `error` at exact source coordinates; record `width`/`height` verification gaps whenever dimensions or option tables are non-literal/unresolved.
       - For `Helper.createButtonIcon`: when both `width` and `height` are present and non-`nil`, flag rounded `width <= 4` or `height <= 4` as blocking `error` and record non-literal sizes as verification gaps.
     - Register `'x4-ui.button-icon-border-shrink'` in `X4_UI_LAYOUT_RULE_CODES` (`src/lib/diagnosticExplain.ts`).
  3. **Positive, boundary, negative & integration tests (`src/lib/x4UiLint.selftest.ts`):**
     - Verify `4 px` fails (`error`), `5 px` passes (`clean`), omitted/`0 px` height and empty icon pass (`clean`), non-literal/dynamic dimensions or options become `not-statically-verified` with gaps, non-button receivers / unreachable branches stay clean, and `analyzeLuaFiles` projects the error with exact line/column.
- **Authoritative references:**
  - Owning issues: `https://github.com/KennyG1990/X4_Forge/issues/162`, `https://github.com/KennyG1990/X4_Forge/issues/160`.
  - X4 `9.00` engine oracle (`helper.lua` `configButtonBorderSize = 2`, `createIconPropertyInfo`, `createButtonIcon`).
  - `no capability-map delta`; `0` new raw `fs.*` writers, `0` route/capability schema changes.
- **Out of scope:** Modifying, reverting, or staging pre-existing dirty release files in `vscode-extension/`, modifying external mod/game files, or cutting an Open VSX release.
- **Risks & rollback:**
  - Risk: breaking `B119` tests that check `model.calls` has no `setIcon` entry, or false-positiving on vanilla UI icons (`menu_map`, `menu_diplomacy`, `frameborder:setIcon`); mitigated by using a separate `buttonIconCalls` collection on `X4UiCallModel`, restricting to `cellKind === 'button'` + `Helper.createButtonIcon`, and running vanilla `9.00` UI Lua files before committing.
  - Rollback target: `10fad8272f396fd2407a8f1d0eb44e0ac8016dc9`.

## BASELINE
- **Revision:** `10fad8272f396fd2407a8f1d0eb44e0ac8016dc9` (`main == origin/main`), preserving pre-existing dirty `vscode-extension/` release files untouched.
- **Reconciliation findings:**
  - `#160` (`/api/fs/read` resolves to deployment vs workspace) is already resolved by `B81` in `server.ts` (`root` defaults to `'workspace'`, `FILE_NOT_FOUND_IN_ROOT` reports `alsoIn` without falling through, covered by `scripts/route-integration.mjs`).
  - `src/lib/x4UiCallModel.ts` models `SELF_RETURNING_BUTTON_METHODS` (`setIcon`, `setIcon2`) and preserves `button` cell identity, while `src/lib/x4UiLint.ts` has no border-shrink check yet (`X4_UI_LINT_RULES`).

## RECONCILE
- **Resources checked:** `src/lib/x4UiCallModel.ts`, `src/lib/x4UiLint.ts`, `src/lib/diagnosticExplain.ts`, `src/lib/luaStaticAnalysis.ts`, `src/lib/x4UiLint.selftest.ts`, `src/lib/x4UiCallModel.selftest.ts`, and `server.ts`.
- **Capability-map delta:** `no capability-map delta`.

## IMPLEMENT
- `src/lib/x4UiCallModel.ts`: Exported `X4UiButtonIconCallRecord` and added `readonly buttonIconCalls: readonly X4UiButtonIconCallRecord[]` to `X4UiCallModel` (leaving `model.calls` unchanged so `B119` button-chain invariants remain intact). Recorded tracked button `:setIcon`/`:setIcon2` calls (`width`, `height`, `scaling`, `optionsUnresolved`) and legacy `Helper.createButtonIcon(...)` calls (`width` arg 7, `height` arg 8).
- `src/lib/x4UiLint.ts`: Added `BUTTON_ICON_BORDER_SHRINK = 4`, registered `X4_UI_LINT_RULES.buttonIconBorderShrink` (`'x4-ui.button-icon-border-shrink'`), and implemented `X4UiLintEvaluator.checkButtonIconBorderShrink()` matching X4 `9.00` `helper.lua`.
- `src/lib/diagnosticExplain.ts`: Added `'x4-ui.button-icon-border-shrink'` to `X4_UI_LAYOUT_RULE_CODES`.
- `src/lib/x4UiLint.selftest.ts`: Added 18 selftest assertions covering `4 px`, `3 px`, omitted width with non-zero height, `:setIcon2`, `5 px`, omitted options, `0 px` height, empty icon `""`, dynamic width/height/options, legacy `Helper.createButtonIcon` (`4 px`, `5 px`, `nil`, dynamic), unreachable branch skipping, and non-button `frame.border:setIcon`.
- `vscode-extension/`: Preserved pre-existing uncommitted release files (`package.json`, `release-notes.json`, `CHANGELOG.md`) untouched.

## VALIDATE
- `npx tsx src/lib/x4UiCallModel.selftest.ts`: `104/104 PASS`.
- `runX4UiLintSelftest()`: `171/171 PASS` (`allPassed=true`).
- `runLuaStaticAnalysisSelftest()`: `75/75 PASS`.
- `analyzeLuaFiles` planted `4 px` fixture projection check: `PASS` (`2` blocking `error` findings on line 5 with `code: 'x4-ui.button-icon-border-shrink'`).
- `npx tsx src/server/x4UiIntegration.selftest.ts`: `21/21 PASS` (`allPassed=true`).
- Vanilla X4 `9.00` UI Lua corpus sweep (BOM-stripped matching `luaStaticAnalysis.ts` / `x4UiSourceBundle.ts`): `81` Lua files, `77` parsed (`4` unparsed due to pre-existing parser profile limits), `15` files with button icons, `139` `buttonIconCalls`, `54` verification gaps, `0` false-positive `x4-ui.button-icon-border-shrink` errors.
- Large UI mod corpus sweep: `253/253` parsed, `4` files with button icons, `14` `buttonIconCalls`, `10` verification gaps, `0` false-positive `x4-ui.button-icon-border-shrink` errors.
- `npx eslint src/lib/x4UiCallModel.ts src/lib/x4UiLint.ts src/lib/diagnosticExplain.ts src/lib/x4UiLint.selftest.ts`: `0` errors, `0` warnings.
- `npm run typecheck`: exit `0`.
- `npm run lint -- --max-warnings 600`: `0` errors (`573` warnings).
- `npm run test:writers`: `31/31` + `8/8` PASS.
- `npm run test:capabilities`: PASS (`119` capabilities, `411` disposed literal routes, `120` MCP aliases, `54` UI-action parity rows).
- `npm run test:action-receipt-coverage`: PASS (`147` routes, `74` surfaces).
- `npm run test:native-deploy-mcp`: `6/6` passed.
- `npm run test:routes`: `844/844` PASS (also re-verifies `B81` / `#160`).
- `npm run precommit:check`: `[precommit] OK`.
- Packaged VSIX / live IDE UI check: deferred pending next published VSIX release (`#162` remains open until then).

## REVIEW
- Point-by-point check against locked plan: all 3 bounded implementation & selftest items plus `#160` reconciliation are `done (evidenced)`; packaged VSIX IDE verification is `deferred (#162)`.
- Fresh-eyes diff inspection (`git diff` across 4 edited source files): `257` insertions, `0` unintended edits, zero duplication, exact case-sensitive property lookup (`width`, `height`, `scaling`), exact `helperRound` rounding, untouched `model.calls` preserving `B119`.

## CLOSE
- Commit title: `feat(ui-lint): flag button icons at or under 4 px border shrink (#162)`
- Remaining risks / deferred work: `#162` awaits packaged VSIX + installed-extension verification on the next release cut; `test:native-deploy-mcp` CI timing remains monitored on push.

## AAR
- **Triggers:**
  1. `referenceValue()` produces `type: 'reference'` (not `'table'`), initially marking static literal option tables `optionsUnresolved: true` during selftest development.
  2. `globalValue('Helper')` stores its global reference on `receiver.publicValue.reference` rather than `receiver.object?.reference`, initially missing `Helper.createButtonIcon`.
  3. Clean test fixture used `table:addRow(nil, { height = 20 })`, introducing an unrelated `addRow` height gap until replaced with clean `table:addRow(nil, { borderBelow = false, scaling = false })`.
  4. Corpus verification harness initially required adding `LuaFileInput.extension` and invoking `x4UiCallModel.selftest.ts` directly.
  5. Calling `buildX4UiCallModel` directly on unpacked vanilla `9.00` UI `.lua` files initially yielded `0` parsed button icons because unpacked files carry a leading UTF-8 BOM (`\uFEFF`) which `luaStaticAnalysis.ts` and `x4UiSourceBundle.ts` strip before calling the parser; adding `parsedFiles` telemetry exposed the silent false-clean and led to BOM-stripped corpus verification covering `77/81` files (`139` button icon calls).
- **Sustain:** Pair synthetic unit/boundary/projection selftests with vanilla X4 `9.00` + real mod corpus sweeps and log `parsedFiles` counts in every sweep harness so unparsed files never masquerade as clean.
- **Improve work/approach:** Always inspect `publicValue` vs `object` structure in `x4UiCallModel.ts` helpers before writing new call matchers, and always strip `\uFEFF` (or invoke `analyzeLuaFiles`) when reading loose vanilla `.lua` files.
- **Improve tools:** Recording `parsedFiles` alongside `filesScanned` in standalone corpus scripts prevents BOM/parser failures from presenting as `0` findings.
- **Highest-risk evidenced weakness:** Direct callers of `buildX4UiCallModel` (outside `analyzeLuaFiles` and `x4UiSourceBundle`) fail with a `luaparse` `tokenValue` TypeError on UTF-8 BOM files unless the caller strips `\uFEFF` first (`parseX4Lua` in `src/lib/x4LuaParser.ts` does not normalize `\uFEFF`). Bounded future fix: normalize leading `\uFEFF` in `parseX4Lua` with column-preserving `' '` (matching `x4UiSourceBundle.ts`) if an issue targets loose BOM handling.
- **Lessons:** Banked in this unit AAR; no premature skill creation prior to final push/CI green.
