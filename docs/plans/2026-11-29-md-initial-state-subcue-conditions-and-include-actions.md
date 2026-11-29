# Unit 98 — MD Initial-State Flow: Inherited Sub-Cues, `<conditions><check_value>`, and Resolved `<include_actions>` (`#129`)

Task: Reduce remaining `md.variable_initial_state` false coverage gaps in `src/lib/mdPitfallLints.ts` (`#129`) using authoritative X4 9.00 XSD semantics (`md.xsd`, `common.xsd`) across inherited sub-cues, `<conditions>` existence guards, and uniquely resolved `<include_actions>` calls, while preserving `0` false `md_pitfall.variable_*` warnings across both the `221`-file official X4 9.00 MD corpus and the `48`-file `x4_ai_influence` MD corpus.
Lane: FULL | Status: VERIFIED

## PLAN
- **Bounded unit:**
  1. **Index resolved `<library>` ASTs & project `<remove_value>` safety facts (`buildMdVariableAvailabilityContext`):**
     - Extend `MdVariableAvailabilityContext` with pure JSON-clonable `resolvedLibraries` (`Record<string, { file: string; script: string; actionsNodeKey: string }>`) for unambiguous, non-omitted, non-limited libraries with `1` `<actions>` block, `!purpose || purpose === 'include_actions'`, and no `<delay>`, `<conditions>`, `<cues>`, or `<params>`.
     - Extend `MdVariableAvailabilityContext` with pure JSON-clonable `projectRemovals` (`{ variables: string[]; hasDynamicOrOpaqueRemoval: boolean }`) tracking non-sub-member variable removals across analyzed scripts (failing closed to `hasDynamicOrOpaqueRemoval: true` when omitted/limited/foreign/unresolvable).
  2. **Cue `<conditions>` existence seeding (`extractConditionGuaranteedVars`):**
     - Seed `<actions>` entry flow with variables guaranteed by top-level `<conditions>` `<check_value value="..."/>` (and non-negated `<check_all>` subtrees, never `<check_any>` or `negate="true"` / `chance` / `min` / `max` / `exact`).
  3. **Resolved `<include_actions ref="..."/>` flow simulation (`lintLocalVariableReads`):**
     - Lazily parse and cache referenced library DOM `<actions>` per call via `actionsNodeKey` (`DOMParser` reuse for cross-file includes, `root` reuse for same-file includes).
     - Incorporate resolved `<include_actions>` into `collectLoopInvalidations`, and simulate `<library><actions>` variable flow silently (`emitReports = false`, `depth <= 4`, cycle-guarded) to propagate initialized variables back into caller scope while intersecting `[prePresent, simFacts]` when `@chance` is present and falling back cleanly to clear on unresolved/ambiguous/cyclic calls.
  4. **Ancestor-to-descendant cue namespace inheritance (`resolveCueNamespaceOwner`):**
     - Precompute per-namespace-owner safety (`@version` or `<patch>` descendants, foreign namespaces, or unresolved `<include_actions>` fail closed to `safe = false`; recursive `<remove_value>` tracked).
     - Seed inherited child/descendant cues with unconditional ancestor `postPresent` variables not cleared by namespace removals or `projectRemovals`, while keeping `namespace="this"` / `namespace="static"` fresh child cues isolated from parent variables.
  5. **Positive & negative unit controls (`unit98Xml` inside `runMdPitfallSelftest()`):**
     - Verify positive flows over JSON-cloned context (`namespace="this"` instantiated ancestor -> child -> grandchild, `<conditions>` `<check_value>`/`<check_all>`, same-file & cross-file `<include_actions>` sequentially and inside `<do_all>`) and negative guards (`namespace="this"` child isolation, `@version`/`<patch>`, `<remove_value>` across sibling cues, `<check_any>`/`negate="true"`, unresolved/`@chance` `<include_actions>`).
- **Assumptions & authoritative references:**
  - Owning issue: `https://github.com/KennyG1990/X4_Forge/issues/129`.
  - X4 9.00 XSD: `libraries/md.xsd` (`cue`, `conditions`, `actions`, `include_actions`, `patch`) and `libraries/common.xsd` (`remove_value`).
  - `no capability-map delta`; `0` new raw `fs.*` writers, `0` route/capability schema changes.
- **Out of scope:** Unsoundly ignoring `<patch>`/`<remove_value>` across shared namespaces, inferring `event.param` types without guards, or modifying external mod/game files.
- **Risks & rollback:**
  - Risk: propagating variables across cues where `<patch>` migration or cross-file `remove_value` could unset them, corrupting JSON/structuredClone cacheability on `MdVariableAvailabilityContext`, or introducing false `md_pitfall.variable_*` warnings; mitigated via pure JSON context primitives, `@version`/`<patch>` refusal, project-wide + namespace `<remove_value>` exclusion, and full `221`-file vanilla + `48`-file mod corpus sweeps.
  - Rollback target: `1e59df4e3a375f60ee2c3fd0c455dcc066f5866b`.

## BASELINE
- **Revision:** `1e59df4e3a375f60ee2c3fd0c455dcc066f5866b` (`main == origin/main`), clean working tree.
- **Baseline corpus measurements (`X4 9.00` schemas):** `221` vanilla MD files had `1,603` per-file `md.variable_initial_state` read gaps (`0` `md_pitfall.variable_*` warnings); `48` `x4_ai_influence` MD files on disk had `16` read-level `md.variable_initial_state` gaps (`0` `md_pitfall.variable_*` warnings).

## RECONCILE
- **Resources checked:** `src/lib/mdPitfallLints.ts` (`MdVariableAvailabilityContext`, `directId`, `isPlainVariableCue`, `buildMdVariableAvailabilityContext`, `lintLocalVariableReads`, `collectLoopInvalidations`, `initialAction`, `scanActionList`, `runMdPitfallSelftest`), `libraries/md.xsd` (`include_actions`, `cue`, `conditions`), and live `<remove_value>` patterns across `48` mod MD files.
- **Capability-map delta:** `no capability-map delta` (`0` new writers/routes/capabilities).

## IMPLEMENT
- **Actual bounded changes (`src/lib/mdPitfallLints.ts`, `+337/-15`):**
  1. Exported pure JSON interfaces `MdResolvedIncludeLibrary` and `MdProjectRemovals` on `MdVariableAvailabilityContext`; moved `directId` to module scope; indexed eligible `!purpose || purpose === 'include_actions'` libraries and sorted `projectRemovals.variables` (`[]` + `hasDynamicOrOpaqueRemoval: true` on `limitResult()`).
  2. Added pure helpers `resolveCueNamespaceOwner` and `extractConditionGuaranteedVars`.
  3. Extended `lintLocalVariableReads` with per-call `libraryActionsCache`, silent resolved `<include_actions>` simulation (`emitReports = false`), loop invalidation traversal into resolved `<include_actions>`, `getOwnerSafety` subtree checks (`@version`/`<patch>`, unresolved `<include_actions>`, `<remove_value>`), and ancestor `exitPresentByCue` + `<conditions>` seeding across both plain and non-plain cues.
  4. Added `unit98Xml` + `unit98CrossXml` suite in `runMdPitfallSelftest()` (`130` total checks) tested over `JSON.parse(JSON.stringify(context))`.

## VALIDATE (Strictly Post-Final-Edit)
- `npm run typecheck`: exit `0`.
- `npx eslint src/lib/mdPitfallLints.ts`: exit `0` (`0` errors, `0` warnings).
- `runMdPitfallSelftest()`: **`130/130 PASS`** (`allPassed: true`).
- `scripts/diagnostic-source-navigation-selftest.ts`: exit `0` (`33/33` PASS).
- `scripts/claude-validation-matrix.selftest.ts`: exit `0` (`34/34` PASS).
- `scripts/validation-noise.selftest.ts`: exit `0` (`reference 29/29`, `properties 131/131`, `crossFile`, `42/42` PASS).
- Official X4 `9.00` base MD corpus (`221` files):
  - Per-file `md.variable_initial_state` read gaps reduced **`1,603 -> 1,456` (`-147`)**, **`0`** `md_pitfall.variable_*` warnings, **`0`** warnings.
  - Project-wide `221` MD files: **`0`** `md_pitfall.variable_initial_state` read gaps, **`0`** `md_pitfall.variable_*` warnings.
- Read-only `x4_ai_influence` MD corpus (`48` MD files):
  - Read-level `md.variable_initial_state` gaps reduced **`16 -> 9` (`-7`, `-43.8%`)**, **`0`** `md_pitfall.variable_*` warnings.
- `npm run lint -- --max-warnings 600`: exit `0` (`0` errors, `567` pre-existing warnings).
- `npm run test:writers`: exit `0` (`31/31 + PASS + 8/8`).
- `npm run test:capabilities`: exit `0` (`119` capabilities, `408` disposed literal routes, `120` MCP aliases, `53` UI-action parity rows).
- `npm run test:action-receipt-coverage`: exit `0` (`145` routes, `71` surfaces).
- `npm run test:routes`: exit `0` (**`835/835 PASS`**).
- `npm run precommit:check`: exit `0` (`[precommit] OK`).
- Post-commit `npm run build`, `npm run build --prefix vscode-extension`, `npm run test:oracles`, isolated dev IDE reload/probe, and CI `Quality` follow in Step 4 and are recorded on `#129`.

## REVIEW
- Index resolved `<library>` ASTs & `projectRemovals` as pure JSON primitives: **Done and evidenced**.
- Cue `<conditions>` `<check_value>` / `<check_all>` seeding (excluding `<check_any>` / negated / weighted attributes): **Done and evidenced**.
- Resolved `<include_actions>` simulation & loop invalidation traversal with fail-closed fallback: **Done and evidenced**.
- Ancestor-to-descendant cue namespace inheritance with `@version`/`<patch>`/`<remove_value>`/`namespace="this"` isolation: **Done and evidenced**.

## CLOSE
- **Status:** `VERIFIED` (unit selftests, official X4 `9.00` + mod corpus sweeps, contracts, `835/835` routes, and `[precommit] OK`; `#129` stays open pending `v0.0.99` Open VSX VSIX release & live readback).
- **Suggested commit title:** `feat(validation): propagate MD initial-state across inherited sub-cues, condition guards, and resolved include_actions (#129)`

## AAR
- **Triggers:** Non-clean —
  1. `directId` was initially inner-scoped inside `buildMdVariableAvailabilityContext`, throwing `ReferenceError` inside `resolveIncludedLibrary`; moved to module scope.
  2. Storing DOM `Element` (`actions`) and `Set<string>` on `MdVariableAvailabilityContext` failed the sealed `clone-compatible` (`structuredClone`/`JSON.stringify`) test; refactored to pure JSON primitives (`actionsNodeKey` + `readonly string[]`) with per-call `DOMParser` caching, and fixed `$ChanceOnlyCross` initialization order + `<event_game_started/>` conditions in `unit98Xml`.
  3. First `claude-validation-matrix.selftest.ts` run failed because `X4_REFERENCE_ROOT` had been unset; ran matrix/noise selftests with `X4_REFERENCE_ROOT` scoped before clearing `Env:X4_*` for `test:routes`.
- **Sustain:** Keeping `MdVariableAvailabilityContext` strictly JSON-clonable preserved full cross-surface caching invariants, and checking `<remove_value>` patterns against real mod/XSD usage prevented false unsafe exclusions.
- **Improve work/approach:** Never place live DOM objects or `Set`/`Map` instances onto cached availability contexts tested by `structuredClone`/`JSON.parse(JSON.stringify(...))`.
- **Improve tools:** `No evidenced risk delta` (`scripts/claude-validation-matrix.selftest.ts` cleanly fails fast when `X4_REFERENCE_ROOT` is unset).
