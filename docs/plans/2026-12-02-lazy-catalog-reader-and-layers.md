# Unit 122: Lazy Indexed .cat/.dat Reader, Explicit Versioned/Substitution Layer Inspection & CI Gate (#154)

Task: Lazy Indexed .cat/.dat Reader, Explicit Versioned/Substitution Layer Inspection & CI Gate (#154)
Lane: FULL | Status: VERIFIED

## PLAN
- **Bounded unit:** Upgrade `src/lib/catReader.ts` with a lazy indexed catalog reader (`openLazyCatalogSet`), `.pck` gzip/zlib decoding (`readCatalogText`), explicit opt-in `gameVersion` (`ext_NN_diff_vNNN`, `ext_vNNN`, `subst_vNNN`) and `includeSubst` (`subst_NN`) layer resolution via `shared/x4CatalogManifest.ts` while keeping `planCorpusFromCatalogs` strictly `includeSubst: false` by default, update `scripts/x4cat.ts` CLI (`--tree`, `--game-version`, `--include-subst`, `--decode`), update Gap #1 in `docs/CAPABILITY-GAP.md`, and wire `npm run test:cat-reader && npm run test:install-corpus` into `.github/workflows/quality.yml`.
- **Assumptions & unresolved facts:** `shared/x4CatalogManifest.ts`, `src/lib/x4CatDat.ts` (`decodeEntryBuffer`), and `src/lib/installCorpus.ts` already exist on `main`.
- **Authoritative references:** `src/lib/catReader.ts`, `shared/x4CatalogManifest.ts`, `src/lib/x4CatDat.ts`, `src/lib/installCorpus.ts`, `scripts/x4cat.ts`, `docs/CAPABILITY-GAP.md`, and GitHub issue `#154`.
- **In scope:**
  - `src/lib/catReader.ts` (`loadBaseCatalogs`, `loadCatalogTree`, `planCorpusFromCatalogs`, `readCatalogText`, `openLazyCatalogSet`, and 16-check `runCatReaderSelftest`).
  - `scripts/x4cat.ts` (`--tree`, `--game-version`, `--include-subst`, `--decode` support).
  - `docs/CAPABILITY-GAP.md` (Gap #1 status update).
  - `.github/workflows/quality.yml` (`npm run test:cat-reader && npm run test:install-corpus`).
  - `config/durable-writers.json` (`sourceFingerprint` refresh only after expanding `runCatReaderSelftest` fixture calls in `src/lib/catReader.ts`; zero call-count changes).
- **Out of scope:** Changing `installCorpus.ts` vanilla reference isolation (`includeSubst` stays `false` by default) or modifying any protected release metadata files.
- **Affected surfaces & risks/auth bounds:** Read-only `.cat`/`.dat` reader, CLI, capability gap documentation, and CI workflow. Zero writes to any game install folder.
- **Rollback/checkpoint:** `git checkout -- <changed files>` back to baseline `5de202de0de8a69e9f916164d89861ccb20affab`.
- **Acceptance criteria:**
  1. `openLazyCatalogSet` indexes `.cat` entries in memory with zero disk materialization and reads exact verified byte ranges / decompressed `.pck` text on demand, rejecting traversal paths and hash/truncation corruption.
  2. Explicit `gameVersion` & `includeSubst` options apply versioned diff/substitution catalogs accurately via `shared/x4CatalogManifest.ts`, while `planCorpusFromCatalogs` continues excluding `subst_` by default.
  3. `npm run test:cat-reader` (`16/16`), `npm run test:install-corpus` (`ok`), `npm run typecheck`, `npm run lint -- --max-warnings 600`, `npm run test:writers`, `npm run test:action-receipt-coverage`, `npm run test:capabilities`, `npm run test:product-copy`, `npm run precommit:check`, `npm run test:oracles` (`136/136`), and packaged `stage-app` + `probe-app` (`33/33 PASS`) all pass.
- **Required validation and negative path:** `npm run test:cat-reader` (includes traversal path refusal, MD5 mismatch refusal, truncated `.dat` refusal, oversize refusal, versioned layer omission when `gameVersion` absent, and default vanilla isolation from `subst_`), `npm run test:install-corpus`, and full repo/oracle/build/probe gates.
- **Evidence locations:** `docs/plans/2026-12-02-lazy-catalog-reader-and-layers.md` and hosted CI run logs.

## BASELINE
- Revision: `5de202de0de8a69e9f916164d89861ccb20affab` (`origin/main`).
- Working tree dirty state: only 3 pre-existing protected release metadata files modified (`vscode-extension/CHANGELOG.md`, `vscode-extension/package.json`, `vscode-extension/release-notes.json`).

## RECONCILE
- **Resources & callers searched:** `src/lib/catReader.ts` (`loadBaseCatalogs`, `loadCatalogTree`, `planCorpusFromCatalogs`, `runCatReaderSelftest`), `shared/x4CatalogManifest.ts` (`orderedExtensionCatalogPairs`, `orderedSubstitutionCatalogPairs`, `parseCatManifest`), `src/lib/x4CatDat.ts` (`decodeEntryBuffer`), `src/lib/installCorpus.ts` (`materializeCorpusFromCatalogs`), `scripts/x4cat.ts`, `docs/CAPABILITY-GAP.md`, and `.github/workflows/quality.yml`.
- **Reused infrastructure:** Reused `shared/x4CatalogManifest.ts` ordering/parsing rules and `decodeEntryBuffer` in `src/lib/x4CatDat.ts` for `.pck` decompression rather than duplicating catalog manifest or decompression logic. Kept `planCorpusFromCatalogs` default `includeSubst: false` so `installCorpus.ts` vanilla corpus isolation holds.
- **Couplings checked:** `config/durable-writers.json` source fingerprint pinning for `src/lib/catReader.ts` (`tempCorpusTree` selftest fixture write helpers) and `.github/workflows/quality.yml` fast unit gate execution.
- **Capability-map delta:** No capability-map delta (`src/lib/forgeCapabilities.ts` unchanged in Unit 122); `docs/CAPABILITY-GAP.md` Gap #1 updated to reflect shipped `#154` lazy reader + layer inspection.
- **3-strike / hazard-sweep check:** Clean; read-only operations against X4 install directories with strict traversal, size, and MD5 verification bounds.

## IMPLEMENT
- `src/lib/catReader.ts`: Added `openLazyCatalogSet`, `readCatalogText`, opt-in `gameVersion` (`ext_NN_diff_vNNN`, `ext_vNNN`, `subst_vNNN`) and `includeSubst` (`subst_NN`) layer resolution in `loadBaseCatalogs` / `loadCatalogTree` while preserving `includeSubst: false` default in `planCorpusFromCatalogs`, and expanded `runCatReaderSelftest` to `16/16` checks.
- `scripts/x4cat.ts`: Added `--tree`, `--game-version` (with validation exit 2), `--include-subst`, and `--decode` flags for `list` and `read` subcommands.
- `docs/CAPABILITY-GAP.md`: Updated Gap #1 table row and summary for `#154`.
- `.github/workflows/quality.yml`: Added `npm run test:cat-reader && npm run test:install-corpus` to CI quality checks.
- `config/durable-writers.json`: Updated `sourceFingerprint` for `src/lib/catReader.ts` after expanding `runCatReaderSelftest` context lines (zero call-count changes).
- **Deliberately unchanged:** Protected release metadata (`vscode-extension/CHANGELOG.md`, `vscode-extension/package.json`, `vscode-extension/release-notes.json`), vanilla `subst_` exclusion in `installCorpus.ts`, and `src/lib/forgeCapabilities.ts`.

## VALIDATE
- `npm run test:cat-reader` -> exit `0` (`cat-reader selftest: 16/16`, includes negative checks for path traversal, MD5 mismatch, truncated `.dat`, oversize entry/index, unrequested versioned layer omission, and `subst_` isolation).
- `npm run test:install-corpus` -> exit `0` (`install-corpus selftest: ok`).
- CLI negative check (`npx tsx scripts/x4cat.ts list . --game-version bad`) -> exit `2` (`invalid --game-version`).
- CLI positive temp-catalog check (`npx tsx scripts/x4cat.ts` `list`/`read --tree --game-version 900 --include-subst`/`read --decode --verify` over synthetic `01`, `subst_01`, `extensions/my_dlc/ext_01`, `ext_01_diff_v900`, and gzip `.pck`) -> exit `0` (`CLI_POSITIVE_PASS`, temp dir removed).
- `npm run lint -- --max-warnings 600` -> exit `0` (`0 errors, 573 warnings`).
- `npm run precommit:check` -> exit `0` (`[precommit] OK`, including `test:writers`, `test:action-receipt-coverage` `147` routes / `75` surfaces, `typecheck`, `tripwires` `0` hits).
- `npm run test:oracles` -> exit `0` (`[oracle-sweep] 136/136 green`).
- `npm run build` + `npm --prefix vscode-extension run build` + `stage-app` + `probe-app` -> exit `0` (`[staged-app-probe] 33/33 PASS`).

## REVIEW
- Requirement 1 (`openLazyCatalogSet` zero-extraction reads, `.pck` decoding, integrity/traversal bounds) -> done (evidenced by `16/16` selftest + CLI positive/negative checks).
- Requirement 2 (opt-in `gameVersion` & `includeSubst` layer support with `planCorpusFromCatalogs` default `includeSubst: false`) -> done (evidenced by `test:cat-reader` + `test:install-corpus` + synthetic CLI test).
- Requirement 3 (CI wiring, `CAPABILITY-GAP.md` update, full repo/oracle/build/probe gates) -> done (evidenced above).
- Fresh-eyes diff check: verified only the 6 intended Unit 122 files are modified besides the 3 protected release metadata files.

## CLOSE
- **Status:** `VERIFIED`
- **Remaining risks / deferred work:** `#154` remains open pending next packaged VSIX verification; `#19`/`#91`/`#88` capability convergence and `#157` standalone npm CI checker / GUI migration & sector editor decisions remain open.
- **Suggested commit title:** `feat(cat): add lazy indexed catalog reader and explicit diff/subst layers (#154)`

## AAR
- **Triggers:** Initial `npm run test:writers` failed with `[REPRODUCED]` `writer source fingerprint changed` after expanding `runCatReaderSelftest` context lines in `src/lib/catReader.ts`. Also, initial synthetic CLI fixture used `ext_01_diff_v900` without an underlying `ext_01` catalog, triggering `shared/x4CatalogManifest.ts` rule requiring numbered base `ext_01` for diff layers.
- **Sustain:** Reusing `shared/x4CatalogManifest.ts` and `x4CatDat.ts` avoided duplicate parsing/decompression code and surfaced the real diff-layer base invariant immediately.
- **Improve work/approach:** Re-check `config/durable-writers.json` fingerprints whenever editing test helpers inside files tracked by `durable-writers.json`, and include base `ext_01` pairs in synthetic `ext_01_diff_v*` fixtures.
- **Improve tools:** No tool changes needed; `test:writers` caught the stale source fingerprint cleanly.
- **Highest-risk evidenced weakness:** No evidenced risk delta beyond tracked writer fingerprint sensitivity (deterministic audit caught it pre-commit).
- **Project/global lessons banked:** Synthetic X4 diff-layer tests must include the corresponding base `ext_NN` pair per `orderedExtensionCatalogPairs`.
