# Unit 107 — Project-Wide Missing, Duplicate, & Untranslated Localisation Detection (`#169`)

Task: Upgrade `src/lib/tFileLint.ts`, `src/server/projectValidation.ts`, and `src/lib/agentHistory.ts` (`#169`) to deliver project-wide missing, duplicate, and cross-language localisation detection with exact source coordinates, symmetric-difference & missing-page translation coverage, optional dependency `t`-file inheritance, and `0` false positives across official X4 `9.00` (`32` `t/*.xml` files, `477` pages, `2,465` base files) and consumer mod corpora.
Lane: FULL | Status: VERIFIED

## PLAN
- **Bounded unit:**
  1. **`src/lib/tFileLint.ts`:**
     - `buildModTextIndex(tFiles, dependencyTFiles?)`: keep `ownedPages` scoped strictly to the mod's own `t/*.xml` `<page id>`, while merging inherited entries from optional `dependencyTFiles` for those owned pages so extending a vanilla/dependency page never false-positives on inherited IDs.
     - `lintTextReferences`: widen XML scanning cleanly to recursive `(^|\/)(md|aiscripts|libraries|assets|maps)\/.+\.xml$` + `content.xml` (keeping `t/*.xml` excluded per `tfiles_not_scanned_for_refs`), use offset-preserving comment/`comment="..."`/`<![CDATA[...]]>` masking (`maskXmlOpaqueMarkup`), report exact `line`/`column` via `createSourcePositionLocator`, and detect `{page, id}`, `<text|speak|add_npc_line|set_object_name|set_object_description|set_world_name|set_world_population|set_world_settlements page="..." line="..."/>`, and XML `readtext.{page}.{id}`.
     - `lintDuplicateTextEntries`: sort `t/*.xml` inputs by `path`, skip `<diff>` roots, group by normalized language (`languageOf(path, content) ?? 'default'`), locate each `<t id="...">` via `createXmlNodePositionLocator`, and flag same-file & cross-file same-language `(page, id)` collisions (`duplicate_text_entry`) with `firstDefinedAt`.
     - `lintTranslationCoverage`: skip `<diff>` roots, track all numbered project languages (`projectLanguages`), report `incomplete_translation` via set union across languages (catching symmetric differences such as `{1,2}` vs `{1,3}` and whole missing pages in a language), and attach `targetFilePath`, `line`, `column`, and `missingIds`.
     - `buildLocalisationInventory`: export unified project-wide inventory helper returning `languages`, `ownedPages`, `definedEntriesCount`, `refsChecked`, `danglingRefs`, `duplicateEntries`, and `incompleteTranslations`.
     - Extend `runTFileLintSelftest()` with positive, negative, coordinate, `dependencyTFiles`, `<diff>`-skip, and cross-language controls (`63/63` checks).
  2. **`src/server/projectValidation.ts` & `src/lib/agentHistory.ts`:**
     - Accept optional `dependencyTextFiles` in `runProjectValidation`, wire `lintDuplicateTextEntries` (`tFileDuplicateWarnings` summary field + `tFileDuplicates` result + `tfile.duplicate_text_entry` flat projection with `line`, `column`, and `target`), preserve `tfile.incomplete_translation` `filePath: 't/ (language N)'` and `sourceRef: 'page P'` while enriching `line`, `column`, and `target`, and add `'tFileDuplicateWarnings'` + `'pathCaseWarnings'` to `VALIDATION_WARNING_SUMMARY_FIELDS` in `src/lib/agentHistory.ts`.
- **Authoritative references:**
  - Owning issue: `https://github.com/KennyG1990/X4_Forge/issues/169` (related: `#78`, `#93`).
  - Official X4 `9.00` corpus (`32` `t/*.xml` across `16` languages, `477` pages, `71,546` entries; `6,005` XML/Lua files): `0` same-file/cross-file duplicates, `0` union/page translation gaps, `0` hard errors, `5` genuine Egosoft dangling `{page,id}` advisory warnings in `assets/fx` + `assets/legacy` (verified absent in vanilla `t/*.xml`).
  - Consumer mod corpus (`319` scanned XML/Lua/t files out of `535` total files, `70` checked refs): `0` dangling refs, `0` duplicate entries, `0` incomplete translations.
  - `no capability-map delta`; `0` new raw `fs.*` writers; `0` capability contract schema changes.
- **Out of scope:** Mutating external mod/game files, scanning `t/*.xml` bodies for `{page,id}` refs (`527` legacy vanilla refs), wiring external dependency folder auto-loading into `server.ts` callers (stays follow-up on `#169`), or touching pre-existing dirty `vscode-extension/` release metadata.
- **Risks & rollback:**
  - Risk: breaking `scripts/route-integration.mjs:5331,5384` `tfile.incomplete_translation` `filePath`/`sourceRef` contract or introducing false warnings on vanilla/mod corpora; mitigated by preserving the exact `filePath`/`sourceRef` shape and sweeping vanilla `9.00` + consumer-mod corpora + full `test:routes` (`846/846`).
  - Rollback target: `d0c3d0584cd9ad57784957c5fb66febbeb28e4b1`.

## BASELINE
- **Revision:** `d0c3d0584cd9ad57784957c5fb66febbeb28e4b1` (`main == origin/main`), preserving pre-existing dirty `vscode-extension/` files untouched.

## RECONCILE
- **Resources searched:** `src/lib/tFileLint.ts`, `src/lib/literalTextLookup.ts`, `src/lib/modDoctor.ts`, `src/server/projectValidation.ts`, `src/lib/agentHistory.ts`, `scripts/route-integration.mjs`, `scripts/rust-slice1-oracle.selftest.ts`.
- **Capability-map delta:** `no capability-map delta`.

## IMPLEMENT
- `src/lib/tFileLint.ts`:
  - Added `@xmldom/xmldom` `XmlDocument`/`XmlElement` typing on `parse()` and `directElementChildren()`, offset-preserving `stripComments()` via `maskXmlOpaqueMarkup()`, expanded XML reference detection (`{page,id}`, `readtext.{page}.{id}`, and X4 `<text|speak|add_npc_line|set_object_name|set_object_description|set_world_name|set_world_population|set_world_settlements page line/>`) across `(md|aiscripts|libraries|assets|maps)` + `content.xml` (with `t/*.xml` excluded).
  - Added `dependencyTFiles` inheritance to `buildModTextIndex()`, implemented `lintDuplicateTextEntries()` (`same_file` and `cross_file` same-language collision detection with `firstDefinedAt`), upgraded `lintTranslationCoverage()` to symmetric union + missing-page reporting with `targetFilePath`/`line`/`column`/`missingIds`, exported `buildLocalisationInventory()`, and added 5 new selftests (`63/63`).
- `src/server/projectValidation.ts`:
  - Added `dependencyTextFiles` option, `tFileDuplicateWarnings` summary count, `tFileDuplicates` result section, `tfile.duplicate_text_entry` flat projection, and enriched `tfile.incomplete_translation` coordinates/target while preserving `filePath`/`sourceRef`.
- `src/lib/agentHistory.ts`:
  - Added `'tFileDuplicateWarnings'` and `'pathCaseWarnings'` to `VALIDATION_WARNING_SUMMARY_FIELDS`.

## VALIDATE
- `npx eslint src/lib/tFileLint.ts`: exit `0` (`0` errors, `0` warnings).
- `npm run typecheck`: exit `0` (`tsc --noEmit` after fixing `XmlDocument`/`XmlElement` typing).
- `npm run lint -- --max-warnings 600`: exit `0` (`0` errors, `573` pre-existing warnings).
- `npm run test:writers`: exit `0` (`31/31` audit selftest, `PASS`, `8/8` `durableWrite`).
- `npm run test:capabilities`: exit `0` (`119` capabilities, `412` routes, `120` MCP aliases, `54` UI-action parity rows).
- `npm run test:action-receipt-coverage`: exit `0` (`147` routes, `74` surfaces).
- `npm run test:routes`: exit `0` (`846/846 PASS`).
- `npm run precommit:check`: exit `0` (`[precommit] OK`).
- `npm run test:oracles`: exit `0` (`136/136 green`, including `PASS /agent/tfile-lint-selftest 63/63` and `PASS /agent/agent-history-selftest`).
- Corpus checks (unmodified read-only):
  - Vanilla X4 `9.00` (`6,005` files, `32` `t/*.xml`, `16` languages, `477` pages, `71,546` entries, `17,394` refs): `0` duplicate entries, `0` translation gaps, `0` hard errors, `5` genuine Egosoft dead-ref advisory warnings in `assets/fx` + `assets/legacy` (verified absent in vanilla `t/*.xml`).
  - Consumer mod (`319` scanned files out of `535` total, `1` language, `1` owned page, `10` entries, `70` refs): `0` dangling refs, `0` duplicate entries, `0` translation gaps.
- Planted negative fixture via `runProjectValidation(..., { dependencyTextFiles })`: confirmed `tfile.duplicate_text_entry` and `tfile.incomplete_translation` emission with coordinates and inherited dependency suppression (`PASS`).

## REVIEW
- Point-by-point vs `#169`:
  - Missing text ID detection with source coordinates + dependency page inheritance at validation API layer -> `done (evidenced)`
  - Same-file and cross-file duplicate `<t id>` detection per language with coordinates -> `done (evidenced)`
  - Symmetric-union & missing-page translation coverage across languages -> `done (evidenced)`
  - Auto-loading `t/*.xml` from installed dependency directories in `server.ts` route callers -> `deferred` (open follow-up on `#169`)

## CLOSE
- **Status:** `VERIFIED` (for bounded Unit 107 scope; `#169` kept open for `server.ts` dependency auto-loading follow-up).
- **Remaining risks / deferred work:** `server.ts` callers of `runProjectValidation` do not yet automatically populate `dependencyTextFiles` from resolved mod `<dependency>` directories.
- **Suggested commit title:** `feat(validation): add project-wide duplicate, missing, and cross-language localisation checks (#169)`

## AAR
- **Triggers:** Targeted selftest failure #1 (`directElementChildren` `any` warnings + `<show_help>` vs `<text|speak|...>` tag coverage), vanilla `assets/` strict-0 assumption check (`5` genuine Egosoft dead refs in unused/legacy asset macros), and `typecheck` failure #1 (`Document`/`Element` vs `@xmldom/xmldom` `XmlDocument`/`XmlElement` mismatch).
- **Sustain:** Running vanilla `9.00` and consumer-mod corpus sweeps immediately caught the genuine Egosoft dead refs in `assets/` vs `t/` and confirmed `0` false positives.
- **Improve work/approach:** Align `@xmldom/xmldom` type aliases (`XmlDocument`/`XmlElement`) directly when adding DOM traversal helpers rather than casting to DOM `Document`.
- **Improve tools:** Shared XML DOM helpers in `src/lib/` can expose `@xmldom/xmldom` `Document`/`Element` aliases once to avoid DOM-vs-xmldom collisions.
- **Highest-risk evidenced weakness:** `server.ts` validation routes still call `runProjectValidation` without auto-loading `t/*.xml` from installed mod dependencies; bounded follow-up kept open on `#169`.
- **Lessons banked:** Repository plan record updated in `docs/plans/2026-12-01-project-localisation-inventory-and-lints.md`.
