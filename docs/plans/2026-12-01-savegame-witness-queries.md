# Unit 113 — Streaming Read-Only Savegame Witness Queries (`#164`)

Task: Implement a pure streaming X4 savegame witness parser (`src/lib/savegameWitness.ts`, `0` filesystem calls) and strictly read-only CLI query tool (`scripts/x4save-witness.ts`, `npm run save:witness`) that extracts player-owned ships (id, name, purpose, pilot, crew counts, sector, current order, commander), player faction relations using Egosoft's exact `libraries/factions.xml` UI curve and bands, and known stations with buy offers — reporting any missing field explicitly as `unavailable` rather than guessing — and add an automated CI selftest (`scripts/save-witness.selftest.ts`).
Lane: FULL | Status: VERIFIED

## PLAN
- **Bounded unit:**
  1. **`src/lib/savegameWitness.ts` (`0` raw `fs` calls — `node:string_decoder` only):**
     - `computeX4UiRelation(rawRelation: number)`: implements Egosoft's documented `libraries/factions.xml` UI value mapping (linear below `0.0032` at `0.00064` per point, piecewise `log10` interpolation across `[0.0032, 0.01, 0.032, 0.1, 0.32, 0.5, 1.0]` knots), primary mutually-exclusive `band`, and `activeRanges`.
     - `parseSavegameWitnessStream(chunks: AsyncIterable<Buffer | string>, options?: SavegameWitnessParseOptions)` and `parseSavegameWitnessXml(xml: string, options?: SavegameWitnessParseOptions)`: bounded-memory streaming XML tag scanner handling XML comments, CDATA, character entities, self-closing tags, and nested `<component>` stacks (including ships docked inside stations/carriers).
     - Explicit `unavailable` status markers (`pilotStatus`, `crewStatus`, `purposeStatus`, `sectorStatus`, `orderStatus`, `commanderStatus`, `ownerRelationStatus`) whenever a section or macro mapping is absent (e.g., `<people fillpercent="..."/>` without materialized `<person>` entries returns `crew: null, crewStatus: 'unavailable'`).
     - `querySavegameWitness(snapshot, filter)`: deterministic witness filtering by ship state, relation band/UI score, station owner/relation band, and offered buy ware.
  2. **`scripts/x4save-witness.ts`:**
     - Opens `.xml` or `.xml.gz` savegames strictly read-only (`O_RDONLY`), streaming via `zlib.createGunzip()` when gzip-compressed, with optional lazy `<purpose primary="..."/>` macro lookup from `--unpacked` / configured corpus and full witness CLI filter flags.
  3. **`scripts/save-witness.selftest.ts`, `AGENT-USING-THE-FORGE.md`, `package.json`, & `.github/workflows/quality.yml`:**
     - Expose `"save:witness"` and `"test:save-witness"`, prove all 6 checks (`egosoft_ui_relation_curve_and_bands`, `player_ships_hierarchy_docked_crew_pilot_orders_and_commander`, `known_stations_and_buy_offers_exclude_unknown_and_sell_only`, `witness_filters_match_issue_164_scenarios`, `missing_fields_reported_unavailable_never_guessed`, `strict_readonly_save_immutability_and_invalid_input_exit_2`) in CI `Quality`, and document usage.
- **Authoritative references:**
  - Owning issue: `https://github.com/KennyG1990/X4_Forge/issues/164`.
  - X4 `9.00` `libraries/factions.xml` relation ranges and UI value formula, asset macro `<purpose primary="..."/>`, and observed savegame XML structure (`<info>`, `<factions><faction id="player"><relations>`, nested `<component>` hierarchy with `<control><post id="aipilot">`, `<people><person>`, `<orders><order>`, `<connection connection="subordinates"|"commander">`, `<trade><offers><trade buyer="...">`).
  - `no capability-map delta`; `0` raw `fs` write calls in `src/**`; `config/durable-writers.json`, `config/action-receipt-coverage.json`, and `dist/` allowlist untouched.
- **Out of scope:** Live in-game runtime memory/socket querying, modifying save files, adding HTTP routes/MCP tools, or modifying pre-existing dirty `vscode-extension/` release metadata.
- **Risks & rollback:** Risk of unbounded string allocation on huge compressed XML saves (500 MB–1.2 GB uncompressed) or nested carrier/docked-ship tags clobbering parent ship fields. Mitigated via chunked streaming tag scanning, open `<component>` frame stacks, and bounded rollback target `8691c4551e6d502500f87c7bb9e01fd329d1c2ad`.

## BASELINE
- **Revision:** `8691c4551e6d502500f87c7bb9e01fd329d1c2ad` (`main == origin/main`), preserving pre-existing dirty `vscode-extension/` release metadata untouched.

## RECONCILE
- **Resources searched:** `libraries/factions.xml`, `assets/units/**` ship macros, savegame XML structure (`<info>`, `<factions>`, `<component>`, `<trade><offers>`), `package.json`, `.github/workflows/quality.yml`.
- **Capability-map delta:** `no capability-map delta`.

## IMPLEMENT
- `src/lib/savegameWitness.ts` (`0` raw `fs` calls — `node:string_decoder` only): Implemented `computeX4UiRelation` matching Egosoft's documented `libraries/factions.xml` UI scale and bands, streaming `parseSavegameWitnessStream` + `parseSavegameWitnessXml` over chunked `<component>` hierarchies (handling docked ships inside carriers/stations, pilot NPCs, materialized vs unmaterialized crew counts, active vs default orders, commander/subordinates connection resolution, macro purposes, and known station buy offers excluding `seller`-only entries), explicit `unavailable` field statuses when absent, and `querySavegameWitness`.
- `scripts/x4save-witness.ts`: Implemented strictly read-only (`O_RDONLY`) CLI `npm run save:witness` supporting uncompressed `.xml` and gzip-compressed `.xml.gz` saves, optional `--unpacked` macro purpose lookup, and witness filters (`--query`, `--has-pilot`, `--min-crew`, `--max-crew`, `--purpose`, `--ship-class`, `--sector`, `--has-commander`, `--order`, `--faction`, `--band`, `--min-ui`, `--max-ui`, `--owner`, `--owner-band`, `--buys-ware`, `--has-buy-offers`, `--limit`, `--json`).
- `scripts/save-witness.selftest.ts`, `AGENT-USING-THE-FORGE.md`, `package.json`, & `.github/workflows/quality.yml`: Exposed `save:witness` + `test:save-witness`, added 6 deterministic checks covering Egosoft's relation curve, gzipped streaming extraction, missing-field `unavailable` behavior, canonical witness filters, and strict read-only immutability, and wired `test:save-witness` into CI `Quality`.

## VALIDATE
- `npm run test:save-witness`: exit `0` (`6/6 PASS`: `egosoft_ui_relation_curve_and_bands`, `player_ships_hierarchy_docked_crew_pilot_orders_and_commander`, `known_stations_and_buy_offers_exclude_unknown_and_sell_only`, `missing_fields_reported_unavailable_never_guessed`, `witness_filters_match_issue_164_scenarios`, `strict_readonly_save_immutability_and_invalid_input_exit_2`).
- `npm run save:witness -- --help`: exit `0`.
- Read-only streaming check against a real compressed `9.00` savegame: exited `0` in `6.17s` with source file bytes and timestamp unchanged (`42` player ships, `18` relations, `72` known stations extracted).
- `npm run typecheck`: exit `0`.
- `npm run lint -- --max-warnings 600`: exit `0` (`0` errors, `573` pre-existing warnings).
- `npm run test:writers`: exit `0` (`31/31` audit selftest, `PASS`, `8/8` `durableWrite`).
- `npm run test:action-receipt-coverage`: exit `0` (`147` routes, `74` surfaces).
- `npm run test:capabilities`: exit `0` (`119` capabilities, `412` routes).
- `npm run test:product-copy`: exit `0` (`0` banned mentions).
- `npm run test:routes`: exit `0`.
- `npm run precommit:check`: exit `0`.
- `npm run test:oracles`: exit `0` (`136/136 green`).
- `npm --prefix vscode-extension run stage-app` + `probe-app`: exit `0` (`33/33 PASS`).

## REVIEW
- Point-by-point vs `KennyG1990/X4_Forge#164`:
  1. Read-only offline query for player-owned ships (id, name, purpose, pilot, crew count, sector, current order, commander) -> `done (evidenced)`
  2. Read-only query for player faction relations (faction, raw value, UI value, band) -> `done (evidenced)`
  3. Read-only query for known stations by owner with buy offers -> `done (evidenced)`
  4. Missing fields reported `unavailable` rather than guessed, with zero save mutation -> `done (evidenced)`

## CLOSE
- **Status:** `VERIFIED`
- **Remaining risks / deferred work:** Optional live in-game companion channel remains deferred as noted in `#164`.
- **Suggested commit title:** `feat(witness): streaming read-only savegame witness queries for ships, relations, and stations (#164)`

## AAR
- **Triggers:** None (clean execution on first attempt; FULL lane 4-part summary below).
- **Sustain:** Sampling real compressed `9.00` save XML tag shapes (`<trade><offers><trade buyer="...">`, nested `<component>` frames, `<control><post id="aipilot">`, and `libraries/factions.xml` UI curve knots) during reconnaissance prevented any schema mismatch on the first pass.
- **Improve work/approach:** None needed.
- **Improve tools:** None needed.
- **Highest-risk evidenced weakness:** `No evidenced risk delta`.
- **Lessons banked:** Repository plan record stored in `docs/plans/2026-12-01-savegame-witness-queries.md`.
