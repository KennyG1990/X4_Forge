# Unit 99 — MD-to-Lua Registration Soundness: `pcall(RegisterEvent, ...)`, Isolated Runtime-Chunk `setfenv`, Transparent Global `RegisterEvent` Decorators, and Value-Escape Guards (`#101`)

Task: Eliminate remaining false `md_lua.registration_verification_gap` (`luaRegistrationUnavailable: 2 -> 0`) and masked `md_lua.missing_register` gaps in `src/lib/projectCrossFileValidation.ts` (`#101`) by verifying protected `pcall(RegisterEvent, ...)` calls, isolating `setfenv(fn, env)` on immutable `(loadstring or load)(code)` chunks, verifying transparent global `RegisterEvent` decorators (across both same-file and cross-file member writes), and closing registrar value-escape holes — while preserving `0` false-positive `md_lua.missing_register` errors and `0` regressions on all negative controls.
Lane: FULL | Status: VERIFIED

## PLAN
- **Bounded unit:**
  1. **Isolated Runtime-Chunk `setfenv` (`collectLuaLexicalScopes` & `parseLuaUiEmits` in `src/lib/projectCrossFileValidation.ts`):**
     - Add `hasNonChunkSetfenv: boolean` to `LuaLexicalScopeIndex`.
     - Collect `setfenv` and `pcall(setfenv, ...)` call sites plus non-local `setfenv` identifiers during `collectLuaLexicalScopes` walk instead of immediately setting `opaqueGlobals = true`.
     - After full-file bindings resolve, exempt only unshadowed direct `setfenv(fn, env)` calls whose first argument is a single-write local initialized before the call site to an unshadowed `loadstring(...)`, `load(...)`, or `(loadstring or load)(...)` call (`isLoadChunkCall`), plus pure boolean `type(setfenv)` / condition guards. Set `hasNonChunkSetfenv = true` and `opaqueGlobals = true` on any stack-level/pcall/`astFn`/rebound/reassigned/aliased `setfenv` use.
     - Wire `changesFunctionEnvironment = scopeIndex.hasNonChunkSetfenv` inside `parseLuaUiEmits` (moving `collectLuaLexicalScopes` above `rawgetAvailable` and `ambiguousProtectedCall`).
  2. **Transparent Global `RegisterEvent` Decorator (`detectTransparentGlobalRegisterDecorator` & `validateProjectCrossFile`):**
     - Extend `LuaRegistrationParseResult` with `rebindsGlobalRegister?: boolean` and `decoratorMember?: string`.
     - Add `detectTransparentGlobalRegisterDecorator(ast, scopeIndex)` for single-write global `RegisterEvent = function(name, fn, ...) ... end` wrappers preceded immediately in the same block by either `local orig = RegisterEvent` (`writes === 1`) or `H.origRegister = RegisterEvent` on a single-write local table `H` whose `.origRegister` member is written once across the file and never indexed dynamically (`H[k] = ...`) or passed to `rawset`/`setmetatable`.
     - Require non-shadowed parameters with `params.length >= 2`, immutable `name` (`params[0]`) forwarded unconditionally as argument `0` of the tail call (`return orig(name, ...)` or `orig(name, ...)`), no jumps/loops/`orig` calls/early returns in `prefix`, and no `reboundGlobals` conflicts on `pcall` or `type`.
     - Enforce cross-file soundness in `validateProjectCrossFile`: downgrade any decorator-bearing file to `md_lua.registration_verification_gap` if more than one file rebinds global `RegisterEvent` or if `decoratorMember` is written/mutated anywhere else across `emitAnalyses` (`members.get(decoratorMember) !== 1` or `!visibleBindings`).
  3. **Protected `pcall(RegisterEvent, ...)` Calls, Wrapper `return` Forwarding, & Value-Escape Guard (`parseLuaRegisteredEvents`):**
     - Support `pcall(RegisterEvent, ...)`, `pcall(alias, ...)`, `pcall(wrapper, ...)`, `return RegisterEvent(...)` / `return pcall(RegisterEvent, ...)` inside unconditional wrappers, and `pcall(RegisterEvent, ev, ...)` inside verified `ipairs` loops.
     - Add post-pass `checkRegistrarEscapes` rejecting non-call, non-`type()`, non-boolean-guard (`isPureLuaBooleanGuardExpr`) uses of `RegisterEvent`, registrar aliases, or `H.origRegister` (e.g., `Queue(RegisterEvent)`, `{ r = RegisterEvent }`, `return RegisterEvent`), and reject any file with `reboundGlobals.has('RegisterEvent')` when no verified decorator exists.
  4. **Positive & Negative Selftests (`scripts/event-coverage-selftest.ts`):**
     - Add dedicated checks covering `registration-protected-pcall-and-wrapper-returns`, `registration-and-emit-isolated-runtime-chunk-setfenv`, `registration-transparent-global-decorator-and-cross-file-member-guard`, and `registration-global-clobber-and-value-escape-without-calls`.
- **Assumptions & authoritative references:**
  - Owning issue: `https://github.com/KennyG1990/X4_Forge/issues/101`.
  - Authoritative Lua 5.1 / X4 9.00 engine semantics: `setfenv(fn, env)` on a `loadstring`/`load` runtime closure (`nil` or new closure) cannot mutate the enclosing file's global table or AST scopes, whereas `RegisterEvent` registrations remain project-global unless checked across all project Lua files.
  - `no capability-map delta`; `0` new raw `fs.*` writers, `0` route/capability schema changes.
- **Out of scope:** Weakening existing negative controls in `event-coverage-selftest.ts` or `claude-validation-matrix.selftest.ts`, modifying external mod or vanilla game files, or performing release packaging while `X4.exe` is active.
- **Risks & rollback:**
  - Risk: allowing an unsafe global `RegisterEvent` override or missing a cross-file member overwrite could fabricate false registration certainty or fail to warn on genuine dynamic `RegisterEvent` calls. Mitigated by strict structural checks (`exact 1` global write, `exact 1` member write project-wide, immutable parameter `name` tail forwarding, registrar escape audit) and negative controls.
  - Rollback target: `5a79a30b68ef7fe14cbedd61d7d0e7490c2c281c`.

## BASELINE
- **Revision:** `5a79a30b68ef7fe14cbedd61d7d0e7490c2c281c` (`main == origin/main`), clean working tree.
- **Baseline corpus measurements:**
  - `315`-file consumer mod cross-file sweep had `luaRegistrationUnavailable: 2` (`md_lua.registration_verification_gap: 2`), `0` reported `md_lua.missing_register` (masked project-wide while `parseUnavailable.length > 0`), `luaEmitUnverified: 4` (`515` exact emits), and `1` `md_lua.payload_writer_unverified`.
  - `81`-file vanilla X4 `9.00` UI Lua sweep had `44` registered events and `6` unavailable (`4` LuaJIT syntax `menu_*.lua`/`helper.lua`, `2` registration gaps: `gameoptions.lua` dynamic `entry[1]` + `widget_fullscreen.lua` global `RegisterEvent` decl).

## RECONCILE
- **Resources checked:** `src/lib/projectCrossFileValidation.ts` (`LuaRegistrationParseResult`, `LuaLexicalScopeIndex`, `collectLuaLexicalScopes`, `parseLuaRegisteredEvents`, `parseLuaUiEmits`, `validateProjectCrossFile`, `runProjectCrossFileSelftest`), `scripts/event-coverage-selftest.ts`, `scripts/claude-validation-matrix.selftest.ts`, `scripts/validation-noise.selftest.ts`, and `luaparse` AST shapes for `(loadstring or load)(code)`.
- **Capability-map delta:** `no capability-map delta` (`0` new writers/routes/capabilities).

## IMPLEMENT
- **Actual bounded changes (`src/lib/projectCrossFileValidation.ts`, `+473/-35`; `scripts/event-coverage-selftest.ts`, `+145`):**
  1. Added `isLoadChunkCall` and `hasNonChunkSetfenv` to `collectLuaLexicalScopes` (`src/lib/projectCrossFileValidation.ts`), and moved `collectLuaLexicalScopes` above `rawgetAvailable` in `parseLuaUiEmits` so `changesFunctionEnvironment = scopeIndex.hasNonChunkSetfenv`.
  2. Added `isPureLuaBooleanGuardExpr`, `VerifiedGlobalRegisterDecorator`, and `detectTransparentGlobalRegisterDecorator`, extending `LuaRegistrationParseResult` with `rebindsGlobalRegister` and `decoratorMember`.
  3. Updated `parseLuaRegisteredEvents` to verify protected `pcall(RegisterEvent, ...)`, `pcall(alias, ...)`, `pcall(wrapper, ...)`, `return` tail forwarding inside wrappers, valid transparent global decorators, and `ipairs` protected calls while enforcing registrar escape checks and failing closed on global `RegisterEvent` clobbering.
  4. Updated `validateProjectCrossFile` to share `emitAnalyses` global member/opaque counts cleanly and downgrade decorator-bearing files when global `RegisterEvent` is rebound in multiple files or the saved member name is written/obscured elsewhere.
  5. Added `4` positive + negative `check(...)` suites in `scripts/event-coverage-selftest.ts`.

## VALIDATE (Strictly Post-Final-Edit)
- `node --import tsx scripts/event-coverage-selftest.ts`: exit `0` (**`53/53 PASS`**, including `runProjectCrossFileSelftest` regressions).
- `npx eslint src/lib/projectCrossFileValidation.ts scripts/event-coverage-selftest.ts`: exit `0` (`0` errors, `0` warnings).
- `scripts/claude-validation-matrix.selftest.ts` (scoped `X4_REFERENCE_ROOT`): exit `0` (**`34/34 PASS`**).
- `scripts/validation-noise.selftest.ts` (scoped `X4_REFERENCE_ROOT`): exit `0` (`reference 29/29`, `properties 131/131`, `crossFile`, **`42/42 PASS`**).
- Consumer mod cross-file corpus (`315` files):
  - `luaRegistrationUnavailable: 2 -> 0` (`md_lua.registration_verification_gap: 2 -> 0`).
  - `0` false-positive `md_lua.missing_register` errors across protected `pcall(RegisterEvent, ...)` sites (`AIChat.gov_seat`, `AIChat.voice`).
  - `1` genuine unregistered `<raise_lua_event>` unmasked (`md_lua.missing_register` error for `AIChat.supply_advance_read`).
  - `luaEmitUnverified: 4` (`515` exact emits), `unresolvedCueRefs: 0`.
- Vanilla X4 `9.00` UI Lua corpus (`81` files): `44` registered, `6` unavailable (`4` LuaJIT AST, `2` expected gaps: `gameoptions.lua`, `widget_fullscreen.lua`), `0` regressions.
- `npm run typecheck`: exit `0`.
- `npm run lint -- --max-warnings 600`: exit `0` (`0` errors, `567` pre-existing warnings).
- `npm run test:writers`: exit `0` (`31/31 + PASS + 8/8`).
- `npm run test:capabilities`: exit `0` (`119` capabilities, `408` disposed literal routes, `120` MCP aliases, `53` UI-action parity rows).
- `npm run test:action-receipt-coverage`: exit `0` (`145` routes, `71` surfaces).
- `npm run test:routes`: exit `0` (**`835/835 PASS`**).
- `npm run precommit:check`: exit `0` (`[precommit] OK`).
- Post-commit build (`npm run build`, `npm run build --prefix vscode-extension`), `npm run test:oracles`, isolated dev IDE reload/probe, `graphify update .`, and CI `Quality` are executed before closing on `#101`.

## REVIEW
- Isolated runtime-chunk `setfenv(fn, env)` exemption with fail-closed non-chunk/pcall/alias/rebind handling: **Done and evidenced**.
- Transparent global `RegisterEvent` decorator verification + cross-file member & global rebind checks: **Done and evidenced**.
- Protected `pcall(RegisterEvent, ...)`, wrapper `return` forwarding, and registrar value-escape + clobber guards: **Done and evidenced**.
- Positive & negative selftest coverage across `4` new check suites without weakening any existing negative control: **Done and evidenced**.

## CLOSE
- **Status:** `VERIFIED` (unit selftests `53/53`, matrix `34/34`, noise `42/42`, consumer mod `315` files & vanilla X4 `9.00` `81` Lua UI files, contracts, `835/835` routes, and `[precommit] OK`; `#101` stays open pending `v0.0.99` Open VSX VSIX release and remaining `lua_md.emit_verification_gap` / `md_lua.payload_writer_unverified` coverage work).
- **Suggested commit title:** `fix(validation): verify protected Lua registrations, runtime-chunk setfenv, and global RegisterEvent decorators (#101)`

## AAR
- **Triggers:** Non-clean —
  1. Initial `event-coverage-selftest.ts:1037` run failed (`luaRegistrationUnavailable: 1 !== 0`) because `local function wrap(fn) return fn end` was placed between `local orig = RegisterEvent` and `RegisterEvent = function(...)`, directly exercising our same-block adjacency guard; reordered `wrap` above `local orig = RegisterEvent`.
- **Sustain:** Checking `luaparse` AST nodes directly (`(loadstring or load)(code)` omits any `ParenthesizedExpression` wrapper) and checking `changesFunctionEnvironment` callers before refactoring prevented subtle AST/scope bugs and got the 315-file consumer corpus cleanly to `luaRegistrationUnavailable: 0` on the first implementation pass.
- **Improve work/approach:** When writing multi-statement decorator test fixtures, verify statement adjacency matches the exact precondition (`prevStmt = siblings[stmtIdx - 1]`).
- **Improve tools:** `No evidenced risk delta`.
