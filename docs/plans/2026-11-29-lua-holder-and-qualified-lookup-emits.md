# Unit 101 — Verify Module-Local Request-Holder `.control` and Immutable Namespace Lookup/Tuple `AddUITriggeredEvent` Calls (`#101`)

Task: Extend `parseLuaUiEmits` and `validateProjectCrossFile` (`src/lib/projectCrossFileValidation.ts`, `#101`) with sound, fail-closed static analysis for (1) module-local record holders and direct-call sender parameters dispatching `.control` (`resolveLocalHolderMemberControls`), and (2) cross-file immutable namespace lookup & tuple-row tables (`qualifiedLookupDefs` + `pendingQualifiedLookups`), reducing unverified dynamic `AddUITriggeredEvent` gaps across the 316-file consumer mod corpus from `4` to `1` (`539/540` exact) while failing closed on any mutation, alias escape, or multiple-writer ambiguity.
Lane: FULL | Status: VERIFIED

## PLAN
- **Bounded unit:**
  1. **Module-local record-holder and helper-param `.control` dispatch resolution (`resolveLocalHolderMemberControls`):**
     - When `AddUITriggeredEvent` (direct, `pcall`, or local alias) dispatches `rec.<field>` where `rec` is a local record variable/alias or single-write parameter of a direct-call-only local helper, trace back to the unique local holder binding (`holderBinding`).
     - Verify every write to `holderBinding` (accounting for declaration `writes = 1 + assignments` and failing closed on multi-return `CallExpression`/`VarargLiteral` trailing RHS expansion), verify each non-`nil` RHS is a `TableConstructorExpression` with no arbitrary non-string `TableKey`s and exactly one `<field>` entry whose value resolves statically via `resolveLuaRegistrationStrings` or direct-call local helper parameter sites (no prefix-only values, no omitted args).
     - Verify `.field` is never overwritten and the record table / aliases / sender parameter never escape via dynamic indexing, method colon calls, external calls, returns, table constructors, or non-guard logical expressions (reusing `isPureLuaBooleanGuardExpr`). Return `single: null` from `resolveEmitControl` so payload ownership is never spuriously claimed.
  2. **Cross-file immutable namespace lookup & tuple-row controls (`qualifiedLookupDefs` + `pendingQualifiedLookups`):**
     - Collect chunk-level single-write qualified table definitions `Root.Member = { ... }` (1–128 rows) representing direct string maps or tuple rows whose first positional string element (`[1]`) resolves deterministically via `resolveLuaRegistrationStrings` (failing closed if non-string `TableKey`s could shadow `[1]`).
     - Record all cross-file references to `Root.Member` across all Lua files (`recordQualifiedLookupUse`), tracking `unsafeQualifiedLookups` and `unsafeQualifiedTuple1Lookups` separately so primitive direct-string indexing stays allowed while any non-read-only escape/mutation of tuple rows or lookup tables fails closed.
     - Capture pending qualified lookup / tuple-1 emit candidates in `parseLuaUiEmits` (passing `controlNode` and `callScope` to `recordEmitResolution`), resolve them after aggregating `members`, `replacedRoots`, and `rawget` safety in `validateProjectCrossFile`, enforce declaration-before-top-level-call order when in the same file, preserve `source-encoding` gaps on tainted strings, and remove `'dynamic-arguments'` only when zero unresolved non-qualified or still-pending emits remain.
  3. **Positive & negative selftests (`scripts/event-coverage-selftest.ts`):**
     - Add `emit-local-record-holder-and-direct-call-sender-controls` and `emit-cross-file-qualified-lookup-and-tuple-tables` covering single-file, cross-file, missing-listener detection, and fail-closed mutation/escape/multi-writer controls.
- **Assumptions & authoritative references:**
  - Owning issue: `https://github.com/KennyG1990/X4_Forge/issues/101`.
  - Baseline: `04cc399bb75865f82afcf48df97dde25b61064de` (`main == origin/main`), isolated `FORGE DEVELOPMENT` IDE running cleanly on `04cc399`, `no capability-map delta` (`0` new writers/routes/capabilities).
- **Out of scope:** Weakening existing negative controls, resolving open cross-file mutable table fields, touching external mod or game directories, or running Open VSX release packaging.
- **Risks & rollback:**
  - Risk: claiming exact control names if a holder field is overwritten, a table leaks through a logical expression or callback, or a cross-file `Root.Member` table/row is mutated or overwritten elsewhere; mitigated by reusing `isPureLuaBooleanGuardExpr`, requiring exact static constructor field uniqueness, separate tuple/direct escape tracking, and negative selftests for every bypass path.
  - Rollback target: `04cc399bb75865f82afcf48df97dde25b61064de`.

## BASELINE
- **Revision:** `04cc399bb75865f82afcf48df97dde25b61064de` (`main == origin/main`), clean working tree.
- **Baseline corpus measurements:**
  - Consumer mod cross-file sweep had `emitCoverage.exact: 536`, `luaEmitUnverified: 4` (`1` remaining out-of-scope open-table fallback + `3` target calls in `2` files), `luaRegistrationUnavailable: 0`, `luaMdMissingListeners: 0`.
  - Selftests: `event-coverage-selftest` `55/55`, `claude-validation-matrix` `34/34`, `validation-noise` `42/42` (`crossFile 124/124`).

## RECONCILE
- **Resources checked:** `src/lib/projectCrossFileValidation.ts` (`isPureLuaBooleanGuardExpr`, `resolveLuaRegistrationStrings`, `collectLuaLexicalScopes`, `parseLuaUiEmits`, `recordEmitResolution`, `resolveEmitControl`, `validateProjectCrossFile`) and `scripts/event-coverage-selftest.ts`.
- **Capability-map delta:** `no capability-map delta`.

## IMPLEMENT
- **Actual bounded changes (`src/lib/projectCrossFileValidation.ts`, `scripts/event-coverage-selftest.ts`):**
  1. Added `LuaQualifiedLookupDef`, `LuaPendingQualifiedLookupEmit`, `resolveLocalHolderMemberControls`, and `isReadOnlyTupleRowAlias` in `src/lib/projectCrossFileValidation.ts`, reusing `isPureLuaBooleanGuardExpr` and `resolveLuaRegistrationStrings`.
  2. Extended `parseLuaUiEmits` to index chunk-level qualified lookup & tuple-1 definitions (`qualifiedLookupDefs`), audit every reference (`recordQualifiedLookupUse`) into separate `unsafeQualifiedLookups` and `unsafeQualifiedTuple1Lookups` sets, extract unresolved lookup candidates (`extractQualifiedLookupCandidate`), and wire `resolveLocalHolderMemberControls` cleanly into `resolveEmitControl`.
  3. Resolved `pendingQualifiedLookups` cross-file in `validateProjectCrossFile` with visibility, `rawget`, `replacedRoots`, unique-`members`, declaration-order, and `source-encoding` checks before computing `emitted` and `emitCoverage`.
  4. Added `emit-local-record-holder-and-direct-call-sender-controls` and `emit-cross-file-qualified-lookup-and-tuple-tables` in `scripts/event-coverage-selftest.ts`.

## VALIDATE (Strictly Post-Final-Edit)
- `npx tsx scripts/event-coverage-selftest.ts`: exit `0` (**`57/57 PASS`**).
- Consumer mod cross-file corpus (`316` files):
  - `emitCoverage.exact`: **`536 -> 539` (`+3`)** verified Lua-to-MD event emissions; `prefix: 0`, `unresolved: 1` (`luaEmitUnverified: 1`, down from `4`).
  - `luaMdMissingListeners: 0` (`0` false positives), `luaRegistrationUnavailable: 0`, `mdLuaMissingRegisters: 1`.
- Vanilla X4 `9.00` UI Lua corpus (`81` files): `exact: 3`, `unresolved: 58`, `registeredCount: 44`, `luaRegistrationUnavailable: 6` (`0` regressions).
- `claude-validation-matrix.selftest.ts` (scoped reference corpus): exit `0` (**`34/34 PASS`**).
- `validation-noise.selftest.ts` (scoped reference corpus): exit `0` (`reference 29/29`, `properties 131/131`, `crossFile 124/124`, **`42/42 PASS`**).
- `npx eslint src/lib/projectCrossFileValidation.ts scripts/event-coverage-selftest.ts`: exit `0` (`0` errors, `0` warnings).
- `npm run typecheck`: exit `0`.
- `npm run lint -- --max-warnings 600`: exit `0` (`0` errors, `567` pre-existing warnings).
- `npm run test:writers`: exit `0` (`31/31 + PASS + 8/8`).
- `npm run test:capabilities`: exit `0` (`119` capabilities, `408` disposed literal routes, `120` MCP aliases, `53` UI-action parity rows).
- `npm run test:action-receipt-coverage`: exit `0` (`145` routes, `71` surfaces).
- `npm run test:routes`: exit `0` (**`835/835 PASS`**).
- `npm run precommit:check`: exit `0` (`[precommit] OK`).
- Post-commit build, extension build, `test:oracles`, isolated `FORGE DEVELOPMENT` reload/probe, `graphify update .`, and CI `Quality` follow before posting final closeout on `#101`.

## REVIEW
- Module-local record-holder and direct-call sender `.control` dispatch resolution: **Done and evidenced**.
- Cross-file immutable namespace lookup & tuple-row (`row[1]`) resolution with strict escape/mutation/uniqueness fail-closed guards: **Done and evidenced**.
- Positive & negative selftests across `2` new suites (`57/57` total): **Done and evidenced**.

## CLOSE
- **Status:** `VERIFIED` (`57/57` event coverage selftests, `34/34` validation matrix, `42/42` noise gate, `316`-file consumer mod & `81`-file vanilla Lua corpora, contracts, `835/835` routes, and `[precommit] OK`; `#101` remains open pending remaining open-table emits / payload-writer coverage and `v0.0.99` release packaging).
- **Suggested commit title:** `fix(validation): verify local request-holder and immutable namespace-lookup UI emits (#101)`

## AAR
- **Triggers:**
  1. First run of `event-coverage-selftest.ts` threw `TypeError` on `scopeScan.nodeFnScope` (property lives on `scopeIndex.nodeFnScope`, not `scanLuaScope`).
  2. First `emit-local-record-holder-and-direct-call-sender-controls` missing-listener assertion expected `1` finding whereas `ncmSend` intentionally dispatches `.control` in both its `if request.tx` thunk and `else` `pcall` branch (`2` exact listener checks, `emitCoverage.exact === 2`).
- **Sustain:** Reusing existing `isPureLuaBooleanGuardExpr` and `resolveLuaRegistrationStrings` helpers avoided duplicating Lua AST safety logic while catching indirect logical-expression leaks (`local leaked = flag and holder`) cleanly.
- **Improve work/approach:** Double-check field ownership between `scanLuaScope` (`nodes`, `parents`) and `collectLuaLexicalScopes` (`nodeFnScope`) before referencing scope maps, and account for multi-branch callers when counting expected listener findings in tests.
- **Improve tools:** Avoid appending `| Out-Host` or `Remove-Item ... -ErrorAction SilentlyContinue` directly as the final PowerShell statement without explicit `$LASTEXITCODE` checks (a missing optional variable sets `$? = $false`). `No owned tool defect`.
- **Highest-risk evidenced weakness:** `No evidenced risk delta`.
