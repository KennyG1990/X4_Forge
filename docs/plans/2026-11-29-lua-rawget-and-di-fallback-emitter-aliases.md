# Unit 100 — Verify `rawget(_G, "AddUITriggeredEvent")` and DI-Fallback Local Emitter Aliases (`#101`)

Task: Eliminate blind spots in `parseLuaUiEmits` (`src/lib/projectCrossFileValidation.ts`, `#101`) where single-write local aliases (`local ev = rawget(_G, "AddUITriggeredEvent")`, `local ev = AddUITriggeredEvent`) and dependency-injected fallback local aliases (`local emit = (type(opts) == "table" and opts.emit) or rawget(_G, "AddUITriggeredEvent")`) exited early without checking MD `<event_ui_triggered>` listener coverage or emitting `lua_md.emit_verification_gap` on ambiguous/dynamic uses — while ensuring inline global decorators' `orig(...)` tail calls remain non-interfering and DI-fallback emitters never invent guaranteed indexed payload ownership.
Lane: FULL | Status: VERIFIED

## PLAN
- **Bounded unit:**
  1. **Track inline global-decorator `prevStmt` local bindings (`inlineDecoratorSavedBindings`):**
     - Inside `parseLuaUiEmits`, when recording `mutations.emitterWrappers.push({ kind: 'inline', prevName, ... })`, add `scopeIndex.declToBinding.get(prevVar)` to `inlineDecoratorSavedBindings` so an inline global `AddUITriggeredEvent` decorator's own tail `orig(screen, control, param, ...)` call is excluded from local emitter alias checks.
  2. **Collect verified & reassigned local emitter aliases (`localEmitterAliases` & `reassignedEmitterAliases`):**
     - Classify initializers / assignments matching global `AddUITriggeredEvent`, unshadowed `rawget(_G|_ENV, "AddUITriggeredEvent")` (untainted UTF-8), or optional table-member DI overrides `(type(opts) == "table" and opts.emit) or (AddUITriggeredEvent | rawget(_G|_ENV, "AddUITriggeredEvent"))`.
     - Single-write local bindings (`writes === 1`, excluding `inlineDecoratorSavedBindings`) go to `localEmitterAliases`; multiple writes go to `reassignedEmitterAliases`.
  3. **Respect local emitter aliases inside `collectLocalEmitWrappers` & `parseLuaUiEmits` (`walkLuaAst`):**
     - Compute `globalAddUiEmitterRebound = environmentRebound || dynamicGlobalWrite || changesFunctionEnvironment || reboundGlobals.has('AddUITriggeredEvent') || globalEmitterWrites.length > 0`.
     - Allow `collectLocalEmitWrappers` to wrap `localEmitterAliases` when `!globalAddUiEmitterRebound && (!spec.usesRawget || rawgetAvailable)`.
     - Handle both direct/global `AddUITriggeredEvent` calls and `localEmitterAliases` / `reassignedEmitterAliases` calls (direct or `pcall`), reporting `ambiguous-callee` when reassigned or when global/rawget availability is unsafe.
     - Preserve soundness: gate `payloadEmit` and `protectedSends` with `!hasOptionalInjectionFallback` so an overridable DI `opts.emit` hook never asserts guaranteed MD payload delivery.
  4. **Positive & negative selftests (`scripts/event-coverage-selftest.ts`):**
     - Add `emit-rawget-and-direct-local-emitter-aliases` and `emit-di-fallback-rawget-aliases-check-listeners-without-claiming-payload-proof`.
- **Assumptions & authoritative references:**
  - Owning issue: `https://github.com/KennyG1990/X4_Forge/issues/101`.
  - `no capability-map delta`; `0` new raw `fs.*` writers, `0` route/capability schema changes.
- **Out of scope:** Weakening existing negative controls (`local AddUITriggeredEvent = invoke`, reassigned locals, `opts.emit` payload non-attribution), modifying external mod or game files, or performing release builds while `X4.exe` is active.
- **Risks & rollback:**
  - Risk: treating an overridable `opts.emit` hook as guaranteed payload transport or breaking existing `local orig = AddUITriggeredEvent` decorator wrappers; mitigated by excluding `inlineDecoratorSavedBindings` and gating `payloadEmit`/`protectedSends` with `!hasOptionalInjectionFallback`.
  - Rollback target: `53933b0474579201636d1236671d266a6019012d`.

## BASELINE
- **Revision:** `53933b0474579201636d1236671d266a6019012d` (`main == origin/main`), clean working tree.
- **Baseline corpus measurements:**
  - `315`-file consumer mod cross-file sweep had `emitCoverage.exact: 515` (`unresolved: 4`, `luaEmitUnverified: 4`), skipping `20+` `rawget(_G, "AddUITriggeredEvent")` and `(type(opts) == "table" and opts.emit) or rawget(_G, "AddUITriggeredEvent")` call sites across `8` Lua files.

## RECONCILE
- **Resources checked:** `src/lib/projectCrossFileValidation.ts` (`LocalUiEmitterAliasSpec`, `collectLocalEmitWrappers`, `parseLuaUiEmits`, `recordEmitResolution`), `scripts/event-coverage-selftest.ts`, and all `rawget(_G, "AddUITriggeredEvent")` + `opts.emit` + inline `AddUITriggeredEvent` wrapper shapes across the consumer mod Lua corpus.
- **Capability-map delta:** `no capability-map delta` (`0` new writers/routes/capabilities).

## IMPLEMENT
- **Actual bounded changes (`src/lib/projectCrossFileValidation.ts`, `scripts/event-coverage-selftest.ts`):**
  1. Added `LocalUiEmitterAliasSpec` and extended `collectLocalEmitWrappers` (`src/lib/projectCrossFileValidation.ts`) to support `localEmitterAliases` when unshadowed and un-rebound without weakening global `AddUITriggeredEvent` wrapper negative controls.
  2. Recorded `inlineDecoratorSavedBindings` alongside `mutations.emitterWrappers` inline decorator detection so the saved global `AddUITriggeredEvent` tail call inside inline decorators stays excluded from alias analysis.
  3. Added `isRawgetGlobalAddUiEmit`, `isGlobalAddUiEmitIdent`, `isTableMemberOverrideExpr`, and `classifyEmitterAliasInit` in `parseLuaUiEmits`, building `localEmitterAliases`, `reassignedEmitterAliases`, and `globalAddUiEmitterRebound`, plus gating both `payloadEmit` and `protectedSends` inside `recordEmitResolution` via `allowPayloadOwnership` (`!hasOptionalInjectionFallback`).
  4. Added `emit-rawget-and-direct-local-emitter-aliases` and `emit-di-fallback-rawget-aliases-check-listeners-without-claiming-payload-proof` in `scripts/event-coverage-selftest.ts`.

## VALIDATE (Strictly Post-Final-Edit)
- `node --import tsx scripts/event-coverage-selftest.ts`: exit `0` (**`55/55 PASS`**, including `runProjectCrossFileSelftest`).
- `scripts/claude-validation-matrix.selftest.ts` (scoped `X4_REFERENCE_ROOT`): exit `0` (**`34/34 PASS`**).
- `scripts/validation-noise.selftest.ts` (scoped `X4_REFERENCE_ROOT`): exit `0` (`reference 29/29`, `properties 131/131`, `crossFile 124/124`, **`42/42 PASS`**).
- Consumer mod cross-file corpus (`315` files):
  - `emitCoverage.exact`: **`515 -> 536` (`+21`)** verified Lua-to-MD event emissions!
  - `luaEmitUnverified: 4` (unchanged), `luaMdMissingListeners: 0` (`0` false positives), `luaRegistrationUnavailable: 0`, `mdLuaMissingRegisters: 1`, `payloadContractErrors: 0`.
- Vanilla X4 `9.00` UI Lua corpus (`81` files): `exact: 3`, `unresolved: 58`, `registeredCount: 44`, `luaRegistrationUnavailable: 6` (`0` regressions).
- `npx eslint src/lib/projectCrossFileValidation.ts scripts/event-coverage-selftest.ts`: exit `0` (`0` errors, `0` warnings).
- `npm run typecheck`: exit `0`.
- `npm run lint -- --max-warnings 600`: exit `0` (`0` errors, `567` pre-existing warnings).
- `npm run test:writers`: exit `0` (`31/31 + PASS + 8/8`).
- `npm run test:capabilities`: exit `0` (`119` capabilities, `408` disposed literal routes, `120` MCP aliases, `53` UI-action parity rows).
- `npm run test:action-receipt-coverage`: exit `0` (`145` routes, `71` surfaces).
- `npm run test:routes`: exit `0` (**`835/835 PASS`**).
- `npm run precommit:check`: exit `0` (`[precommit] OK`).
- Post-commit build, `test:oracles`, isolated dev IDE reload/probe, `graphify update .`, and CI `Quality` follow before posting on `#101`.

## REVIEW
- Inline global-decorator `prevStmt` exclusion (`inlineDecoratorSavedBindings`): **Done and evidenced**.
- `rawget(_G, "AddUITriggeredEvent")` and direct local aliases verified in both calls and wrappers with fail-closed reassignment/global-rebind handling: **Done and evidenced**.
- DI-fallback local aliases check MD `<event_ui_triggered>` listeners while never asserting guaranteed payload delivery: **Done and evidenced**.
- Positive & negative selftest coverage across `2` new suites (`55/55` total): **Done and evidenced**.

## CLOSE
- **Status:** `VERIFIED` (selftests `55/55`, matrix `34/34`, noise `42/42`, consumer mod `315` files & vanilla X4 `9.00` `81` Lua UI files, contracts, `835/835` routes, and `[precommit] OK`; `#101` remains open pending `v0.0.99` Open VSX VSIX release and remaining dynamic emit/payload work).
- **Suggested commit title:** `fix(validation): verify rawget and DI-fallback AddUITriggeredEvent local aliases (#101)`

## AAR
- **Triggers:** None during implementation or validation (clean first-pass green across all selftests, corpora, `835/835` routes, and `[precommit] OK`).
- **Sustain:** Checking every `rawget(_G, "AddUITriggeredEvent")`, `opts.emit` fallback, and inline global decorator tail call in real consumer Lua before editing made the first pass clean, and gating `allowPayloadOwnership` inside `recordEmitResolution` prevented false payload certainty on overridable DI hooks.
- **Improve work/approach:** None evidenced beyond keeping local alias eligibility strictly separated from global-decorator saved bindings.
- **Improve tools:** `No evidenced risk delta`.
