# Unit 96 — MD Initial-State Flow: Post-Block `<reset_cue>`/`<cancel_cue>`, Isolated `<library purpose="run_actions">`, Inline XSD Attribute Types, `<do_any>`, and XSD Local Initializers (`#129`)

Task: Reduce remaining `md.variable_initial_state` false coverage gaps in `src/lib/mdPitfallLints.ts` (`#129`) using authoritative X4 9.00 XSD semantics (`md.xsd`, `common.xsd`) while preserving `0` false `md_pitfall.variable_*` warnings across both the `221`-file official X4 9.00 MD corpus and the `46`-file `x4_ai_influence` MD corpus.
Lane: FULL | Status: VERIFIED

## PLAN
- **Bounded unit:**
  1. **Post-block `<reset_cue>` / `<cancel_cue>` & isolated `<library purpose="run_actions">` calls (`src/lib/mdPitfallLints.ts`):**
     - Per X4 9.00 `libraries/md.xsd:1971, 1983, 1995`, `<reset_cue>` and `<cancel_cue>` only take effect after the current cue actions complete (same post-block semantics as `<signal_cue>`), whereas `<include_actions>` executes inline in caller scope and `<signal_cue_instantly>` synchronously dispatches cue listeners.
     - Split `INLINE_CALLER_SCOPE_ACTIONS` (`opaque_effect`, `include_actions`) from `OPAQUE_OR_INLINE_ACTIONS` (`opaque_effect`, `include_actions`, `signal_cue_instantly`).
     - Give schema-resolved `<signal_cue_instantly>` `knownDeclaration: true` (while retaining `opaque: true`). Keep `OPAQUE_OR_INLINE_ACTIONS` invalidating caller-scope local flow inside `<cue>` and `<library purpose!="run_actions">`, while using `INLINE_CALLER_SCOPE_ACTIONS` inside isolated `<library purpose="run_actions">` call frames (`isolatedLibraryFrame`) and inside `doesLibraryGuaranteeReturnValue`.
  2. **Inline XSD `<xs:simpleType>` attribute restrictions (`buildMdVariableAvailabilityContext`):**
     - In `unresolvedSpec`, check `!role.type && !role.baseType && !role.enumValues?.length` instead of `!role.type` so attributes typed via inline `<xs:simpleType><xs:restriction base="...">` (such as `<remove_mission type="aborted"/>`) resolve cleanly without losing conservative rejection of genuinely untyped attributes.
  3. **`<do_any>` choice-arm flow modeling (`scanActionList`, `doesActionSliceGuaranteeReturnValue`, `groupChoiceArmSlices`):**
     - Group contiguous `<do_if>/<do_elseif>/<do_else>` sequences as single choice arms and other direct child elements as single arms inside `<do_any>`.
     - Intersect `armOutputs` when unconditional, attribute-clean (`comment` only), non-empty, and devoid of `@chance`/`@weight`; otherwise intersect `[prePresent, ...armOutputs]`. Extend `doesActionSliceGuaranteeReturnValue` analogously for unconditional unweighted `<do_any>`.
  4. **Authoritative XSD local initializers (`findGuaranteedLocalOutputs`):**
     - Under `fact?.knownDeclaration && !action.namespaceURI && !invalidatesLocalFlow(action.tagName) && !childUnsafe && !action.hasAttribute('chance')`:
       - Credit `LOCAL_VARIABLE` `@result` on `get_safe_pos` and `get_factions_by_tag` (`common.xsd`).
       - Credit `LOCAL_VARIABLE` `@resultammo` and `@resultunits` on `clamp_equipment_amount` (`common.xsd`).
       - Credit `LOCAL_VARIABLE` `@distances` on `find_cluster_in_range` (`common.xsd`).
- **Assumptions & authoritative references:**
  - Owning issue: `https://github.com/KennyG1990/X4_Forge/issues/129`.
  - X4 9.00 schemas: `libraries/md.xsd` (`reset_cue`, `cancel_cue`, `signal_cue`, `signal_cue_instantly`, `run_actions`, `include_actions`, `doany`) and `libraries/common.xsd` (`get_safe_pos`, `get_factions_by_tag`, `clamp_equipment_amount`, `find_cluster_in_range`, `weight`).
  - `no capability-map delta`; `0` new raw `fs.*` writers or route/capability schema changes.
- **Out of scope:** Unsoundly crediting weighted/chance `<do_any>` uninitialized outputs, fallible single-match `find_*`, cue-scope `<signal_cue_instantly>` local preservation, or mutating any external mod/game files.
- **Risks & authorization boundaries:**
  - Risk: tightening `unresolvedSpec` must not cause previously skipped cues in vanilla or mod corpora to emit false `md_pitfall.variable_read_before_initialization` warnings; mitigated via per-file + project-wide 221-file vanilla MD and 46-file mod MD validation before completion.
  - Rollback target: `2e1b5df2de755248c08376791151e7af5885a179`.

## BASELINE
- **Revision:** `2e1b5df2de755248c08376791151e7af5885a179` (`main == origin/main`), clean working tree.
- **Baseline corpus measurements (`X4 9.00` schemas):** `221` vanilla MD files had `1,714` per-file `md.variable_initial_state` read gaps (`0` `md_pitfall.variable_*` warnings); `46` `x4_ai_influence` MD files had `29` `md.variable_initial_state` read gaps (`0` `md_pitfall.variable_*` warnings).

## RECONCILE
- **Resources searched:** `src/lib/mdPitfallLints.ts` (`OPAQUE_OR_INLINE_ACTIONS`, `findGuaranteedLocalOutputs`, `containsValuelessReturnOrInlineAction`, `doesLibraryGuaranteeReturnValue`, `buildMdVariableAvailabilityContext`, `lintLocalVariableReads`, `collectLoopInvalidations`, `initialAction`, `scanActions`, `runMdPitfallSelftest`), `src/lib/xsdValidate.ts` (`buildSchemaIndex`), `md.xsd`, `common.xsd`.
- **Capability-map delta:** `no capability-map delta`.

## IMPLEMENT
- **Actual bounded changes (`src/lib/mdPitfallLints.ts`, `+180/-23`):**
  1. Replaced `OPAQUE_OR_INLINE_ACTIONS` with `INLINE_CALLER_SCOPE_ACTIONS` (`opaque_effect`, `include_actions`) and `OPAQUE_OR_INLINE_ACTIONS` (`opaque_effect`, `include_actions`, `signal_cue_instantly`); set `knownDeclaration: true` for `!INLINE_CALLER_SCOPE_ACTIONS.has(tagName)`; added `isolatedLibraryFrame` (`library.getAttribute('purpose') === 'run_actions'`) and `invalidatesLocalFlow(tagName)` in `lintLocalVariableReads`, preserving local flow across post-block `<reset_cue>`/`<cancel_cue>` everywhere and across `<signal_cue_instantly>` only inside isolated `<library purpose="run_actions">` frames while keeping cue/include `<signal_cue_instantly>` and `<include_actions>` clearing caller flow.
  2. Tightened `unresolvedSpec` attribute check from `!role.type` to `!role.type && !role.baseType && !role.enumValues?.length`.
  3. Extracted `groupChoiceArmSlices` and refactored `scanActions` -> `scanActionList` + `doesLibraryGuaranteeReturnValue` -> `doesActionSliceGuaranteeReturnValue` to model `<do_any>` choice arms soundly across unconditional/unweighted vs weighted/chance/partial/`remove_value` branches.
  4. Extended `findGuaranteedLocalOutputs` for `get_safe_pos/@result`, `get_factions_by_tag/@result`, `clamp_equipment_amount/@resultammo` + `@resultunits`, and `find_cluster_in_range/@distances`.
  5. Updated Unit 56 `signalXml` selftest, added `libSigXml` (`purpose="run_actions"` vs `purpose="include_actions"`), and added `unit96Xml` positive + negative controls (`129` total checks).

## VALIDATE (Strictly Post-Final-Edit)
- `runMdPitfallSelftest()`: **`129/129 PASS`** (`allPassed: true`).
- `node --import tsx scripts/diagnostic-source-navigation-selftest.ts`: exit `0` (`33/33` PASS).
- `node --import tsx scripts/claude-validation-matrix.selftest.ts`: exit `0` (`34/34` PASS).
- `node --import tsx scripts/validation-noise.selftest.ts`: exit `0` (`reference 29/29`, `properties`, `crossFile`, `42/42` assertions PASS).
- Official X4 `9.00` base MD corpus (`221` files):
  - Per-file `md.variable_initial_state` read gaps reduced **`1,714 -> 1,603` (`-111`)**, **`0`** `md_pitfall.variable_*` warnings, **`0`** errors/warnings.
  - Project-wide `221` MD + `178` AI (`399` files): `0` errors/warnings, `0` `md_pitfall.variable_*` warnings.
- Read-only `x4_ai_influence` MD corpus (`46` files): `md.variable_initial_state` read gaps reduced **`29 -> 16` (`-13`, `-44.8%`)**, **`0`** `md_pitfall.variable_*` warnings.
- `npx eslint src/lib/mdPitfallLints.ts`: exit `0` (`0` errors, `0` warnings).
- `npm run typecheck`: exit `0`.
- `npm run lint -- --max-warnings 600`: exit `0` (`0` errors, `566` pre-existing warnings).
- `npm run test:writers`: exit `0` (`31/31 + PASS + 8/8`).
- `npm run test:capabilities`: exit `0` (`119` capabilities, `408` disposed literal routes, `120` MCP aliases, `53` UI-action parity rows).
- `npm run test:action-receipt-coverage`: exit `0` (`145` routes, `71` surfaces).
- `npm run test:routes`: exit `0` (`816/816 PASS`).
- `npm run precommit:check`: exit `0` (`[precommit] OK`; attempt #1 hit transient Windows `native-performance-mcp` child EOF exit `3221226505`, passed cleanly on attempt #2 rerun).
- Production bundle build (`npm run build`), `npm run test:oracles`, isolated dev IDE reload/probe, and CI `Quality` run post-commit and are recorded on `#129`.

## REVIEW
- Post-block `<reset_cue>`/`<cancel_cue>` preservation + isolated `run_actions` `<signal_cue_instantly>` preservation/return proof + cue/include `<signal_cue_instantly>` clearing: **Done and evidenced**.
- Inline `<xs:simpleType>` attribute typing + genuinely untyped attribute `unresolved_schema` guard: **Done and evidenced**.
- `<do_any>` flow modeling (`scanActionList` + `doesActionSliceGuaranteeReturnValue`) across unweighted, weighted, partial, `chance`, and `remove_value` arms: **Done and evidenced**.
- XSD local initializers (`get_safe_pos`, `get_factions_by_tag`, `clamp_equipment_amount`, `find_cluster_in_range/@distances`): **Done and evidenced**.

## CLOSE
- **Status:** `VERIFIED` (local source, selftests, official X4 `9.00` + mod corpus sweeps, contracts, `816/816` routes, and `[precommit] OK`; `#129` stays open pending packaged release delivery and live mod readback).
- **Suggested commit title:** `feat(validation): model do_any flow, deferred reset/cancel_cue, isolated run_actions signals, and XSD initializers (#129)`

## AAR
- **Triggers:** Non-clean — (1) one-off probe initially guessed `./src/lib/schemaLoader.ts` / `aiPitfallLints.ts` before checking `xsdValidate.ts` (`buildSchemaIndex`) and `aiscriptLint.ts` (`lintAiscript`); (2) first `npm run precommit:check` run failed inside `native-performance-mcp` (`native_eof_aborts_owned_http_and_emits_no_late_result`, child exit `3221226505`) and passed cleanly on rerun.
- **Sustain:** Checking `md.xsd`/`common.xsd` attributes directly before coding prevented over-crediting weighted `<do_any>` and `find_cluster_in_range/@name` while capturing all provable gaps cleanly (`0` warnings across both corpora).
- **Improve approach:** Verify exact module export paths with `Select-String` before writing inline `tsx` evaluation scripts.
- **Improve tools:** `No evidenced risk delta` (`native_eof_aborts_owned_http_and_emits_no_late_result` child EOF exit `3221226505` remains an intermittent Windows process-exit timing sensitivity under heavy background CPU load).
