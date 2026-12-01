# Unit 106 — Preserve `md.variable_initial_state` Across Cross-Cue Removals & Safe `<signal_cue_instantly>` (`#172`)

Task: Fix the remaining false `md.variable_initial_state` strict-read gaps in `src/lib/mdPitfallLints.ts` (`#172`) when unconditional local or inherited variables are followed by sibling/loop `<signal_cue_instantly>`, `<remove_mission>`, other-cue `<remove_value name="OtherCue.$x"/>`, or unrelated cues' local `<remove_value name="$x"/>`, while preserving `0` false `md_pitfall.variable_*` warnings across the `221`-file official X4 `9.00` MD corpus and the `50`-file consumer mod MD corpus.
Lane: FULL | Status: VERIFIED (packaged VSIX IDE verification deferred on `#172` until next release cut)

## PLAN
- **Bounded unit (`src/lib/mdPitfallLints.ts`):**
  1. **Scope `projectRemovals` away from bare local removals:** In `buildMdVariableAvailabilityContext`, skip `LOCAL_VARIABLE` (`$var`, `namespace.$var`) removals when populating `projectRemovals.variables` so a bare removal in one cue's private namespace cannot block ancestor-to-child inheritance in another cue's isolated namespace (`getOwnerSafety` already records all removals inside the owner subtree and its resolved `<include_actions>`, failing closed when unresolved). Keep qualified removals (`Cue.$var`, `this.$var`, `md.Script.Cue.$var`, `$ref.$var`) in `projectRemovals.variables` and dynamic/unrecognized removals in `hasDynamicOrOpaqueRemoval`.
  2. **Require explicit `projectRemovals` presence in `getOwnerSafety` & track cue owner/direct IDs:** Tighten `getOwnerSafety` (`safe = Boolean(projectAvailability?.projectRemovals && !projectAvailability.projectRemovals.hasDynamicOrOpaqueRemoval)`), and track `currentOwnerInfo` and `currentTargetIds` (including `cue`, `owner`, and `activeCue?.namespace`) across each `<cue>` iteration in `lintLocalVariableReads` (preserving caller context during inline `<include_actions>` simulation and clearing before standalone `<library>` passes).
  3. **Make cue-scope `<signal_cue_instantly>` & `<remove_value>` precise in `collectLoopInvalidations` & `initialAction`:**
     - Pass `actionsMap` into `collectLoopInvalidations` (updating recursively across resolved `<include_actions>`).
     - When `node.tagName === 'signal_cue_instantly'` (`!node.namespaceURI && !node.children.length` with `nodeFact?.knownDeclaration`): keep `0` local invalidations in `isolatedLibraryFrame`; if `currentOwnerInfo?.safe`, add `currentOwnerInfo.removedVars ∪ projectRemovedVars` to `removed` instead of clearing all present variables; otherwise set `clearAll = true`.
     - When `node.tagName === 'remove_value'` in `collectLoopInvalidations`: consult `nodeFact.destinations` for qualified single-destination removals (`dest.target && currentTargetIds.size > 0 && !currentTargetIds.has(dest.target)` -> no local invalidation; otherwise invalidate `dest.variable`), failing closed to `clearAll = true` on dynamic/ambiguous/foreign targets.
     - In `initialAction`, handle schema-resolved leaf `<signal_cue_instantly>` (`isolatedLibraryFrame` -> keep `present`; `currentOwnerInfo?.safe` -> delete only `currentOwnerInfo.removedVars ∪ projectRemovedVars`; otherwise `clearInitial`), and update `remove_value` own-target matching (`activeCue?.namespace || currentTargetIds.has(dest.target)`) so `this.$SelfCleared` still invalidates inside `instantiate="true"` cues while `OtherCue.$OtherVar` preserves local variables.
  4. **Update `signalXml` & add `unit106Xml` selftests in `runMdPitfallSelftest()`:** Verify `#172` reproducers (`<signal_cue_instantly>`, `<remove_mission>`, `<remove_value name="OtherCue.$Table.{$key}"/>`, `<remove_value name="OtherCue.$now"/>` across `<do_if>`/`<do_else>` and loops), cross-cue bare vs qualified `<remove_value>` inheritance, `this.$SelfCleared` in instantiated cues, and fail-closed `omissions` controls.
- **Authoritative references:**
  - Owning issue: `https://github.com/KennyG1990/X4_Forge/issues/172` (related: `#129`, `#114`).
  - X4 `9.00` schemas: `libraries/md.xsd` (`signal_cue_instantly`, `remove_mission`, `cue/@namespace`, `include_actions`), `libraries/common.xsd` (`remove_value`, `do_if`, `do_else`).
  - `no capability-map delta`; `0` new raw `fs.*` writers; `0` capability contract schema changes.
- **Out of scope:** Inferring initialization across dynamic/unbounded `<remove_value>` targets, modifying external mod/game files, or touching pre-existing dirty `vscode-extension/` release metadata.
- **Risks & rollback:**
  - Risk: over-preserving local state if another cue removes a shared namespace variable via `<signal_cue_instantly>` or `md.Script.Cue.$var` or inside an `instantiate="true"` cue (`this.$var`); mitigated by intersecting against `currentOwnerInfo.removedVars ∪ projectRemovedVars` and tracking `currentTargetIds` (including non-plain `instantiate="true"` cue direct IDs) plus negative selftest controls and vanilla + mod corpus sweeps.
  - Rollback target: `cda4eb433b8820698b6d5aa58b023e8b58986887`.

## BASELINE
- **Revision:** `cda4eb433b8820698b6d5aa58b023e8b58986887` (`main == origin/main`), preserving pre-existing dirty `vscode-extension/` release metadata untouched.
- **Baseline reproduced (`[REPRODUCED]`):** Across the `50`-file consumer mod MD corpus under X4 `9.00` schemas, `4` read-level `md.variable_initial_state` gaps remain (`$fid` in contracts after bare cross-cue `<remove_value name="$fid"/>`, `$now` twice in diplomacy inside `<do_all>` after `<signal_cue_instantly>` in sibling `<do_if>`, `$bucket` in galaxy news after `<do_elseif>` `<signal_cue_instantly>`). Standalone `#172` reproducers confirm `<signal_cue_instantly>` triggers the false invalidation in both flat and `instantiate="true"` root -> grandchild `<do_else>` cases.

## RECONCILE
- **Resources searched:** `src/lib/mdPitfallLints.ts` (`buildMdVariableAvailabilityContext`, `projectRemovals`, `getOwnerSafety`, `lintLocalVariableReads`, `collectLoopInvalidations`, `initialAction`, `signalXml` & `libSigXml` in `runMdPitfallSelftest`), plus `scripts/claude-validation-matrix.selftest.ts` and `scripts/validation-noise.selftest.ts` (zero conflicting `SigFlow`/`DropInst` expectations outside `mdPitfallLints.ts`).
- **Capability-map delta:** `no capability-map delta`.

## IMPLEMENT
- `src/lib/mdPitfallLints.ts`:
  1. Added optional JSON-clonable `targets?: Readonly<Record<string, readonly string[]>>` and `unresolvedVariables?: readonly string[]` to `MdProjectRemovals`, skipped bare `LOCAL_VARIABLE` removals from `projectRemovals`, moved `destination` above `projectRemovals` compilation, and indexed qualified non-sub-member `<remove_value>` targets deterministically by resolved target cue (`targets[dest.target]`) vs unresolved targets (`unresolvedVariables`), updating `limitResult()` with empty sorted defaults.
  2. Tightened `getOwnerSafety` (`safe = Boolean(projectAvailability?.projectRemovals && !projectAvailability.projectRemovals.hasDynamicOrOpaqueRemoval)`), restricted `ownerInfo.removedVars` collection to `LOCAL_VARIABLE` targets while letting `collectTargetRemovals()` cover qualified/unresolved targets (`this.$var`, `parent.$var`, remote `md.Script.Cue.$var`, dynamic `$ref.$var`), and tracked `currentOwnerInfo` + `currentTargetIds` (cue + ancestor cues up to `owner`) per `<cue>` iteration in `lintLocalVariableReads`.
  3. Updated `<signal_cue_instantly>` and `<remove_value>` handling in `collectLoopInvalidations` (passing `actionsMap` across `<include_actions>`) and `initialAction`: schema-resolved leaf `<signal_cue_instantly>` preserves locals inside `isolatedLibraryFrame`, clears only `collectTargetRemovals()` inside safe `currentOwnerInfo` cues, and fails closed to full clear otherwise; qualified `<remove_value>` targeting another declared cue leaves local/loop state intact while `this.$SelfCleared` in an `instantiate="true"` cue still invalidates `$SelfCleared`.
  4. Updated `signalXml` (split `SigInclude` so `Sig`'s owner safety stays `true` while still covering `omissions`, child-cue `$DropSameNs`, and remote `$DropRemote`) and added `unit106Xml` (`#172`) in `runMdPitfallSelftest()` (`131/131`).
- Pre-existing dirty `vscode-extension/` release metadata files were preserved untouched and unstaged.

## VALIDATE
- `npx eslint src/lib/mdPitfallLints.ts` -> exit `0` (`0` errors, `0` warnings).
- `runMdPitfallSelftest()` -> **`131/131 PASS`** (`allPassed=true`).
- Corpus sweeps under X4 `9.00` `md.xsd` + `common.xsd`:
  - Vanilla X4 `9.00` base MD corpus (`221` files): per-file `md.variable_initial_state` gaps reduced **`1,456 -> 1,417` (`-39`)**, **`0`** `md_pitfall.variable_*` warnings, **`0` project-wide read gaps**, **`0`** project-wide warnings.
  - Consumer mod MD corpus (`50` files): read-level `md.variable_initial_state` gaps reduced **`4 -> 0` (`-100%`)**, **`0`** `md_pitfall.variable_*` warnings.
- Focused cross-check selftests: `diagnostic-source-navigation-selftest.ts` (`33/33`), `claude-validation-matrix.selftest.ts` (`34/34`), `validation-noise.selftest.ts` (`42/42` assertions + sub-suites).
- Repo gates (env overrides cleared):
  - `npm run lint -- --max-warnings 600` -> `0` errors (`573` warnings).
  - `npm run typecheck` -> exit `0`.
  - `npm run test:writers` -> PASS (`31/31` selftest, PASS audit, `8/8` `durableWrite`).
  - `npm run test:capabilities` -> PASS (`119` capabilities, `412` disposed routes, `120` MCP aliases, `54` UI-action rows).
  - `npm run test:action-receipt-coverage` -> PASS (`147` routes, `74` surfaces).
  - `npm run test:routes` -> **`846/846 PASS`**.
  - `npm run precommit:check` -> **`[precommit] OK`** (note: attempt #1 hit transient Windows child-exit `3221226505` inside `test:e2e-vite-server`; attempt #2 passed cleanly).
  - `npm run test:oracles` -> **`136/136 green`** (including `/agent/md-pitfall-selftest 131/131`).

## REVIEW
- Cross-cue `<signal_cue_instantly>` / sibling `do_if`/`do_else` false invalidations resolved: **done (evidenced)**.
- `<remove_mission>` and qualified other-cue `<remove_value name="OtherCue.$Table.{$key}"/>` / `OtherCue.$now` preserve caller state in both branches & loops: **done (evidenced)**.
- Same-namespace `<remove_value>`, `this.$SelfCleared` in `instantiate="true"` cues, qualified remote removals, and omitted-input fail-closed behavior preserved: **done (evidenced)**.
- Packaged VSIX IDE verification deferred on `#172` until next release cut.

## CLOSE
- **Status:** `VERIFIED` (selftests, vanilla & consumer-mod corpus sweeps, `846/846` routes, `[precommit] OK`, `136/136` oracles; `#172` stays open only for packaged VSIX check).
- **Suggested commit title:** `fix(validation): preserve MD initial-state across cross-cue removals and safe signal_cue_instantly (#172)`

## AAR
- **Triggers:**
  1. Initial `projectRemovals.variables` kept flat bare names for qualified removals (`Other.$now`), which leaked `Other.$now` into sibling cues' `<signal_cue_instantly>` cleanup; fixed by keying `MdProjectRemovals.targets` per resolved target cue ID while keeping `unresolvedVariables` fail-closed.
  2. `signalXml` placed an unresolved `<include_actions>` inside `Sig`, intentionally failing `getOwnerSafety(Sig)`; moved `SigInclude` into its own cue.
  3. Second test run hit `ReferenceError: Cannot access 'destination' before initialization` because `const destination` sat below `projectRemovals`; moved `destination` above `projectRemovals` (it depends only on `declarations`).
  4. First `precommit:check` hit Windows `3221226505` child-exit glitch in `test:e2e-vite-server`; passed cleanly on rerun.
- **Sustain:** Keeping `MdProjectRemovals` pure JSON-clonable and testing against both synthetic selftests and the full `221` vanilla + `50` mod MD corpora caught cross-cue target leakage immediately.
- **Improve work/approach:** Scope cross-cue effects by resolved target cue identity upfront instead of flattening qualified names into a project-global bag.
- **Improve tools:** `No evidenced risk delta` (intermittent Windows `3221226505` child-exit sensitivity in `test:e2e-vite-server` remains external to this change).
